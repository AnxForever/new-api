#!/usr/bin/env python3
"""Focused tests for the Vibi adapter's routing and library normalisation."""
import base64
import hashlib
import json
import io
import math
import os
import sqlite3
import sys
import tempfile
import threading
import unittest
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from unittest.mock import Mock, patch
import urllib.error
import urllib.parse
from urllib.request import Request, urlopen

import vibi_tts as mod


class FakeClient:
    def __init__(self, poll_results, audio=b"mp3-bytes"):
        self.poll_results = list(poll_results)
        self.audio_bytes = audio
        self.submits = []
        self.calls = []

    def submit(self, target, provider, model, voice, text, settings=None, language=None, **_kwargs):
        self.submits.append(target.base_url)
        self.calls.append(
            {
                "provider": provider,
                "model": model,
                "voice": voice,
                "language": language,
                "settings": settings,
            }
        )
        return f"task-{len(self.submits)}"

    def poll(self, target, task_id, **_kwargs):
        result = self.poll_results.pop(0) if self.poll_results else None
        if isinstance(result, Exception):
            raise result
        return "http://audio.example/task.mp3", 3

    def audio(self, audio_url, **_kwargs):
        return self.audio_bytes


def make_server(poll_results, retries=1):
    os.environ["VIBI_API_KEY"] = "test-key"
    os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
    cfg = mod.Config("127.0.0.1:0")
    cfg.task_retries = retries
    cfg.task_retry_delay = 0.001
    server = mod.Server(cfg)
    client = FakeClient(poll_results)
    server.client = client
    return server, client


class GenerateRetryTests(unittest.TestCase):
    def tearDown(self):
        for key in ("VIBI_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def test_transient_task_failure_is_retried(self):
        server, client = make_server(
            [mod.TaskFailed("Generation failed, please try again.", retry_safe=True), None]
        )
        data, source = server.generate(
            "elevenlabs", "eleven_v4", "testvoice", "hello"
        )
        self.assertEqual(data, b"mp3-bytes")
        self.assertEqual(len(client.submits), 2)
        self.assertIn("provider=elevenlabs", source)

    def test_deterministic_task_failure_is_not_retried(self):
        server, client = make_server([mod.TaskFailed("voice not found")])
        with self.assertRaises(mod.TaskFailed):
            server.generate("elevenlabs", "eleven_v4", "testvoice", "hello")
        self.assertEqual(len(client.submits), 1)

    def test_falls_back_after_primary_retries_are_exhausted(self):
        server, client = make_server(
            [
                mod.TaskFailed("Generation failed, please try again.", retry_safe=True),
                mod.TaskFailed("Generation failed, please try again.", retry_safe=True),
                None,
            ]
        )
        server.cfg.fallback = mod.Upstream("http://fallback.example", "fallback-key")
        data, _ = server.generate("elevenlabs", "eleven_v4", "testvoice", "hello")
        self.assertEqual(data, b"mp3-bytes")
        self.assertEqual(client.submits[-1], "http://fallback.example")
        self.assertEqual(len(client.submits), 3)

    def test_timeout_is_not_retried(self):
        server, client = make_server([TimeoutError("timed out after 120s")], retries=0)
        with self.assertRaises(mod.SpeechResultUnknown):
            server.generate("elevenlabs", "eleven_v4", "testvoice", "hello")
        self.assertEqual(len(client.submits), 1)

    def test_synthesize_uses_retry_path_and_caches(self):
        server, client = make_server(
            [mod.TaskFailed("Generation failed, please try again.", retry_safe=True), None]
        )
        data, source = server.synthesize("eleven-v4", "testvoice", "same line")
        self.assertEqual(data, b"mp3-bytes")
        self.assertNotEqual(source, "cache")
        cached, cached_source = server.synthesize("eleven-v4", "testvoice", "same line")
        self.assertEqual(cached, b"mp3-bytes")
        self.assertEqual(cached_source, "cache")
        self.assertEqual(len(client.submits), 2)


class PaidGenerationBoundaryTests(unittest.TestCase):
    def make_server(self, responses, retries=1):
        cache = tempfile.TemporaryDirectory(prefix="vibi-retry-test-")
        self.addCleanup(cache.cleanup)
        values = {
            "VIBI_API_KEY": "synthetic-key",
            "VIBI_BASE_URL": "http://upstream.invalid",
            "VIBI_FALLBACK_API_KEY": "synthetic-fallback-key",
            "VIBI_FALLBACK_BASE_URL": "http://fallback.invalid",
            "VIBI_CACHE_DIR": cache.name,
            "VIBI_PROXY_URL": "", "HTTPS_PROXY": "",
        }
        with patch.dict(os.environ, values):
            server = mod.Server(mod.Config("127.0.0.1:0"))
        server.cfg.task_retries = retries
        server.cfg.task_retry_delay = 0
        server.cfg.poll_interval = 0
        server.cfg.poll_timeout = 1
        server.client.opener.open = Mock(side_effect=responses)
        return server, server.client.opener.open

    def response(self, status=200, body=None, audio=False):
        payload = body if audio else json.dumps(body).encode()
        response = io.BytesIO(payload)
        response.status = status
        response.headers = {"Content-Type": "audio/mpeg" if audio else "application/json"}
        return response

    def completed(self):
        return self.response(body={"status": "completed", "credits_deducted": 3,
                                   "result": {"audio_url": "http://upstream.invalid/audio.mp3"}})

    def generate(self, server):
        return server.generate("elevenlabs", "eleven_v4", "testvoice", "hello")

    def calls(self, opened):
        return [(call.args[0].get_method(), call.args[0].full_url)
                for call in opened.call_args_list]

    def test_poll_503_recovers_same_task_without_another_paid_post(self):
        server, opened = self.make_server([
            self.response(202, {"id": "original-task"}),
            self.response(503, {"error": "busy"}), self.completed(),
            self.response(body=b"mp3-bytes", audio=True),
        ])
        audio, _ = self.generate(server)
        self.assertEqual(audio, b"mp3-bytes")
        self.assertEqual(self.calls(opened), [
            ("POST", "http://upstream.invalid/v1/text-to-speech/testvoice"),
            ("GET", "http://upstream.invalid/v1/history/original-task"),
            ("GET", "http://upstream.invalid/v1/history/original-task"),
            ("GET", "http://upstream.invalid/audio.mp3"),
        ])

    def test_download_transport_error_retries_only_the_original_url(self):
        server, opened = self.make_server([
            self.response(202, {"id": "original-task"}), self.completed(),
            urllib.error.URLError("read failed"),
            self.response(body=b"mp3-bytes", audio=True),
        ])
        audio, _ = self.generate(server)
        self.assertEqual(audio, b"mp3-bytes")
        self.assertEqual([method for method, _ in self.calls(opened)], ["POST", "GET", "GET", "GET"])
        self.assertEqual(self.calls(opened)[-1], self.calls(opened)[-2])

    def test_ambiguous_submit_never_retries_or_switches_target(self):
        for result in (urllib.error.URLError("connection dropped"), TimeoutError("timed out"),
                       self.response(503, {"error": "unknown"}), self.response(202, {}),
                       self.response(202, ["unexpected"])):
            with self.subTest(result=type(result).__name__):
                server, opened = self.make_server([result])
                with self.assertRaises(RuntimeError) as raised:
                    self.generate(server)
                self.assertEqual(getattr(raised.exception, "code", None), "speech_result_unknown")
                self.assertEqual(len(opened.call_args_list), 1)

    def test_terminal_failure_without_zero_charge_evidence_never_resubmits(self):
        for state in ("failed", "cancelled", "canceled"):
            for credits in ((None, 1, "0", False) if state == "failed" else (None, 0, 1, "0", False)):
                with self.subTest(state=state, credits=credits):
                    task = {"status": state, "error": "Generation failed, please try again."}
                    if credits is not None:
                        task["credits_deducted"] = credits
                    server, opened = self.make_server([
                        self.response(202, {"id": "original-task"}), self.response(body=task),
                    ])
                    with self.assertRaises(Exception) as raised:
                        self.generate(server)
                    self.assertEqual(getattr(raised.exception, "code", None), "speech_result_unknown")
                    self.assertEqual(len(opened.call_args_list), 2)

    def test_proven_connect_failure_still_allows_bounded_submit_retry(self):
        server, opened = self.make_server([
            urllib.error.URLError(ConnectionRefusedError("connection refused")),
            self.response(202, {"id": "accepted-task"}), self.completed(),
            self.response(body=b"mp3-bytes", audio=True),
        ])
        audio, _ = self.generate(server)
        self.assertEqual(audio, b"mp3-bytes")
        self.assertEqual([method for method, _ in self.calls(opened)], ["POST", "POST", "GET", "GET"])

    def test_explicit_429_rejection_still_allows_bounded_submit_retry(self):
        server, opened = self.make_server([
            self.response(429, {"error": "busy"}),
            self.response(202, {"id": "accepted-task"}), self.completed(),
            self.response(body=b"mp3-bytes", audio=True),
        ])
        audio, _ = self.generate(server)
        self.assertEqual(audio, b"mp3-bytes")
        self.assertEqual([method for method, _ in self.calls(opened)], ["POST", "POST", "GET", "GET"])

    def test_zero_charge_terminal_failure_allows_same_model_resubmit(self):
        server, opened = self.make_server([
            self.response(202, {"id": "failed-task"}),
            self.response(body={"status": "failed", "credits_deducted": 0,
                                "error": "Generation failed, please try again."}),
            self.response(202, {"id": "replacement-task"}), self.completed(),
            self.response(body=b"mp3-bytes", audio=True),
        ])
        audio, _ = self.generate(server)
        self.assertEqual(audio, b"mp3-bytes")
        posts = [call.args[0] for call in opened.call_args_list
                 if call.args[0].get_method() == "POST"]
        self.assertEqual(len(posts), 2)
        self.assertEqual(posts[0].data, posts[1].data)
        self.assertEqual(posts[0].full_url, posts[1].full_url)

    def test_safe_retry_still_allows_fallback_without_model_downgrade(self):
        server, opened = self.make_server([
            self.response(429, {}), self.response(429, {}),
            self.response(202, {"id": "fallback-task"}), self.completed(),
            self.response(body=b"mp3-bytes", audio=True),
        ])
        audio, _ = self.generate(server)
        self.assertEqual(audio, b"mp3-bytes")
        posts = [call.args[0] for call in opened.call_args_list
                 if call.args[0].get_method() == "POST"]
        self.assertEqual(posts[-1].full_url, "http://fallback.invalid/v1/text-to-speech/testvoice")
        self.assertEqual(posts[0].data, posts[-1].data)

    def test_deadline_is_shared_across_submit_poll_retry_and_download(self):
        server, opened = self.make_server([
            self.response(202, {"id": "original-task"}),
            self.response(503, {}), self.completed(),
        ])
        clock = [0.0]
        responses = opened.side_effect

        def open_with_time(_request, **_kwargs):
            clock[0] += 0.4
            return next(responses)

        opened.side_effect = open_with_time
        with patch.object(mod.time, "monotonic", side_effect=lambda: clock[0]):
            with self.assertRaises(mod.SpeechResultUnknown):
                self.generate(server)
        self.assertEqual([method for method, _ in self.calls(opened)], ["POST", "GET", "GET"])
        self.assertEqual([round(call.kwargs["timeout"], 2) for call in opened.call_args_list],
                         [1.0, 0.6, 0.2])

    def test_expired_budget_cannot_start_fallback_after_safe_rejection(self):
        server, opened = self.make_server([self.response(429, {})], retries=0)
        with patch.object(mod.time, "monotonic", side_effect=[0, 0, 0, 2, 2]):
            with self.assertRaises(mod.SubmitRejected):
                self.generate(server)
        self.assertEqual(len(opened.call_args_list), 1)

    def test_exhausted_poll_failures_cannot_fall_back_to_a_new_paid_task(self):
        server, opened = self.make_server([
            self.response(202, {"id": "original-task"}),
            self.response(503, {}), self.response(503, {}),
        ])
        with self.assertRaises(RuntimeError) as raised:
            self.generate(server)
        self.assertEqual(getattr(raised.exception, "code", None), "speech_result_unknown")
        self.assertEqual([method for method, _ in self.calls(opened)], ["POST", "GET", "GET"])


class PollDetailErrorTests(unittest.TestCase):
    def poll_failure(self, payload):
        client = object.__new__(mod.Client)
        client.cfg = SimpleNamespace(poll_timeout=1, poll_interval=0.001, request_timeout=1)
        client.request = lambda *_args, **_kwargs: (200, json.dumps(payload).encode())
        with self.assertRaises(mod.TaskFailed) as raised:
            client.poll(mod.Upstream("http://upstream.invalid", "synthetic-key"), "task-1")
        return str(raised.exception)

    def test_detail_error_takes_priority_over_generic_error(self):
        message = self.poll_failure(
            {
                "status": "failed",
                "error": "Generation failed, please try again.",
                "detail_error": "The selected voice was not found.",
            }
        )
        self.assertEqual(message, "The selected voice was not found.")

    def test_missing_detail_error_falls_back_to_error_then_unknown(self):
        self.assertEqual(
            self.poll_failure(
                {"status": "failed", "error": "Generation failed, please try again."}
            ),
            "Generation failed, please try again.",
        )
        self.assertEqual(
            self.poll_failure({"status": "failed", "detail_error": " ", "error": 12}),
            "unknown error",
        )


class VoicePackageSpeechTests(unittest.TestCase):
    def handler(self, token="internal-secret"):
        payload = {
            "team": "team-7", "key_id": "abcd1234", "member_id": 3,
            "request_id": "request-1", "model": "eleven-v4",
            "voice": "upstream-voice", "text": "hello",
        }
        body = json.dumps(payload).encode()
        handler = object.__new__(mod.Handler)
        handler.path = "/v1/internal/voice-package/speech"
        handler.command = "POST"
        handler.headers = {
            "Content-Length": str(len(body)),
            "X-Voice-Package-Internal-Token": token,
        }
        handler.rfile = io.BytesIO(body)
        handler.send_json = Mock()
        handler.send_error_json = Mock()
        handler.send_header = Mock()
        handler.send_bytes = Mock()
        app = Mock()
        app.cfg.voice_package_internal_token = "internal-secret"
        app.official_package_key.return_value = "key-a"
        app.client.official_speech.return_value = b"ID3-package"
        handler.server = SimpleNamespace(app=app)
        return handler, app

    def test_package_speech_is_internally_authenticated_and_key_only(self):
        handler, app = self.handler()

        self.assertTrue(handler.handle_voice_package_speech(handler.path))

        app.official_package_key.assert_called_once_with("abcd1234", "team-7")
        app.client.official_speech.assert_called_once_with(
            "eleven_v4", "upstream-voice", "hello", {}, "",
            key="key-a", key_only=True,
        )
        handler.send_bytes.assert_called_once_with(200, "audio/mpeg", b"ID3-package", extra_headers={"X-Character-Count": "5"})

    def test_package_speech_fails_closed_without_the_internal_secret(self):
        handler, app = self.handler(token="wrong")

        self.assertTrue(handler.handle_voice_package_speech(handler.path))

        app.official_package_key.assert_not_called()
        app.client.official_speech.assert_not_called()
        handler.send_error_json.assert_called_once_with(
            503, "voice package speech is not configured"
        )


class SpeechErrorClassificationTests(unittest.TestCase):
    def handler(self, error=None, payload=None, route="auto"):
        handler = object.__new__(mod.Handler)
        handler.path = "/v1/audio/speech"
        handler.command = "POST"
        body = json.dumps(payload if payload is not None else {
            "model": "eleven-v4", "input": "hello", "voice": "syntheticvoiceid",
        }).encode()
        handler.headers = {"Content-Length": str(len(body)), "X-TTS-Route": route}
        handler.rfile = io.BytesIO(body)
        handler.send_json = Mock()
        app = Mock()
        app.resolve_voice.return_value = "syntheticvoiceid"
        app.synthesize.side_effect = error
        app.cfg.paused_features = frozenset()
        handler.server = SimpleNamespace(app=app)
        return handler

    def test_official_speech_errors_use_semantics_not_http_status(self):
        cases = [
            (mod.OfficialAPIError(401, generation_request=True), 400, "upstream_auth_failed"),
            (mod.OfficialAPIError(403, generation_request=True), 400, "upstream_auth_failed"),
            (mod.OfficialAPIError(400, generation_request=True), 400, "speech_upstream_failed"),
            (mod.OfficialAPIError(404, generation_request=True), 400, "speech_upstream_failed"),
            (mod.OfficialAPIError(404, generation_request=True, detail="resource not found"),
             400, "speech_upstream_failed"),
            (mod.OfficialAPIError(404, generation_request=True, detail="voice_not_found"),
             400, "speech_input_invalid"),
            (mod.OfficialAPIError(400, generation_request=True,
                                  detail="A voice with the voice_id syntheticvoiceid was not found."),
             400, "speech_input_invalid"),
            (mod.OfficialAPIError(404, generation_request=True,
                                  detail="A voice for the voice_id syntheticvoiceid was not found."),
             400, "speech_input_invalid"),
            (mod.OfficialAPIError(404, generation_request=True,
                                  detail="voice service was not found"),
             400, "speech_upstream_failed"),
            (mod.OfficialAPIError(429, generation_request=True), 429, "speech_upstream_failed"),
            (mod.OfficialAPIError(503), 502, "speech_upstream_failed"),
            (mod.OfficialAPIError(503, generation_request=True), 504, "speech_result_unknown"),
            (mod.OfficialAPIError(0, generation_request=True), 502, "speech_result_unknown"),
            (mod.OfficialAPIError(404, generation_request=True, submit_unknown=True),
             504, "speech_result_unknown"),
            (mod.OfficialAPIError(502, generation_request=True, submit_unknown=True),
             504, "speech_result_unknown"),
            (mod.OfficialAPIError(0, generation_request=True, submit_unknown=True),
             504, "speech_result_unknown"),
        ]
        for exception, status, code in cases:
            with self.subTest(status=exception.status, detail=exception.detail):
                handler = self.handler(exception)
                handler.do_POST()
                actual_status, response = handler.send_json.call_args.args
                self.assertEqual(actual_status, status)
                self.assertEqual(response["error"]["code"], code)
                self.assertEqual(response["error"]["type"], "upstream_error")
                handler.app.synthesize.assert_called_once()

    def test_an_empty_account_pool_says_the_official_route_is_in_maintenance(self):
        handler = self.handler(mod.OfficialMaintenance())
        handler.do_POST()
        status, response = handler.send_json.call_args.args
        self.assertEqual(status, 503)
        self.assertEqual(response["error"]["code"], "speech_upstream_failed")
        self.assertIn("维护", response["error"]["message"])
        self.assertIn("不用重新克隆", response["error"]["message"])
        self.assertIn("语音-第三方", response["error"]["message"])

    def test_a_resting_voice_account_asks_the_user_to_wait(self):
        handler = self.handler(mod.OfficialVoiceAccountResting())
        handler.do_POST()
        status, response = handler.send_json.call_args.args
        self.assertEqual(status, 429)
        self.assertEqual(response["error"]["code"], "speech_upstream_failed")
        self.assertIn("恢复", response["error"]["message"])
        self.assertIn("不用换音色", response["error"]["message"])
        handler.app.synthesize.assert_called_once()

    def test_auth_failure_never_echoes_provider_payload_or_credentials(self):
        secret_detail = "xi-api-key: synthetic-secret Authorization: Bearer synthetic-token"
        for status in (401, 403):
            for exception in (
                mod.OfficialAPIError(status, generation_request=True, detail=secret_detail),
                mod.SubmitRejected(status, secret_detail.encode()),
            ):
                with self.subTest(exception=type(exception).__name__, status=status):
                    handler = self.handler(exception)
                    with self.assertLogs(mod.LOG, level="WARNING") as logs:
                        handler.do_POST()
                    _, response = handler.send_json.call_args.args
                    error = response["error"]
                    self.assertEqual(error["code"], "upstream_auth_failed")
                    self.assertIn("认证", error["message"])
                    self.assertIn("不是", error["message"])
                    for secret in ("synthetic-secret", "synthetic-token", "xi-api-key", "Authorization"):
                        self.assertNotIn(secret, json.dumps(response))
                        self.assertNotIn(secret, "\n".join(logs.output))

    def test_task_and_submission_errors_keep_unknown_results_distinct(self):
        cases = [
            (mod.SpeechInputError("请选择可用音色"), 400, "speech_input_invalid"),
            (mod.TaskFailed("The selected voice was not found."), 400, "speech_input_invalid"),
            (mod.TaskFailed("voice not found"), 502, "speech_result_unknown"),
            (mod.TaskFailed("Generation failed", retry_safe=True), 502, "speech_upstream_failed"),
            (mod.SpeechResultUnknown(), 502, "speech_result_unknown"),
            (mod.SubmitRejected(429, b"busy"), 502, "speech_upstream_failed"),
            (mod.SubmitRejected(400, b"unknown rejection"), 400, "speech_upstream_failed"),
            (mod.SubmitRejected(404, b"unknown rejection"), 400, "speech_upstream_failed"),
            (mod.Busy("busy"), 429, "speech_upstream_failed"),
            (TimeoutError("timeout"), 504, "speech_upstream_failed"),
            (RuntimeError("upstream unavailable"), 502, "speech_upstream_failed"),
        ]
        for exception, status, code in cases:
            with self.subTest(exception=type(exception).__name__, message=str(exception)):
                handler = self.handler(exception)
                handler.do_POST()
                actual_status, response = handler.send_json.call_args.args
                self.assertEqual(actual_status, status)
                self.assertEqual(response["error"]["code"], code)
                handler.app.synthesize.assert_called_once()

    def test_local_input_errors_are_classified_before_generation(self):
        for payload, route in (
            ({"model": "missing", "input": "hello"}, "auto"),
            ({"model": "eleven-v4", "input": ""}, "auto"),
            ({"model": "eleven-v4", "input": "hello", "metadata": []}, "auto"),
            ({"model": "eleven-v4", "input": "hello"}, "invalid"),
        ):
            with self.subTest(payload=payload, route=route):
                handler = self.handler(payload=payload, route=route)
                handler.do_POST()
                status, response = handler.send_json.call_args.args
                self.assertEqual(status, 400)
                self.assertEqual(response["error"]["code"], "speech_input_invalid")
                handler.app.synthesize.assert_not_called()
        handler = self.handler()
        handler.app.resolve_voice.side_effect = mod.SpeechInputError("请选择可用音色")
        handler.do_POST()
        status, response = handler.send_json.call_args.args
        self.assertEqual(status, 400)
        self.assertEqual(response["error"]["code"], "speech_input_invalid")
        handler.app.synthesize.assert_not_called()


class FakeSpeechUpstreamState:
    def __init__(self, mode):
        self.mode = mode
        self.submissions = []
        self.audio_url = ""


class FakeSpeechUpstreamHandler(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        pass

    def send_json(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        self.server.state.submissions.append(
            json.loads(self.rfile.read(length))
        )
        if self.server.state.mode == "submit_unknown":
            self.send_json(503, {"error": "unknown"})
            return
        self.send_json(202, {"id": f"task-{len(self.server.state.submissions)}"})

    def do_GET(self):  # noqa: N802
        if self.path.startswith("/v1/speech-to-text/"):
            self.send_json(200, {"status": "completed", "result": {
                "text": getattr(self.server.state, "transcript_text", "synthetic transcript"),
                "additional_formats": [{"file_extension": "srt", "content": "1\n00:00:00,000 --> 00:00:01,000\nHello\n"}],
            }})
            return
        if self.path.startswith("/v1/history/"):
            if self.server.state.mode == "poll_unavailable":
                self.send_json(503, {"error": "busy"})
                return
            if self.server.state.mode == "terminal_unknown":
                self.send_json(200, {"status": "failed", "error": "Generation failed, please try again."})
                return
            if self.server.state.mode == "missing_voice":
                self.send_json(
                    200,
                    {
                        "status": "failed",
                        "error": "Generation failed, please try again.",
                        "detail_error": "The selected voice was not found.",
                    },
                )
            else:
                self.send_json(
                    200,
                    {
                        "status": "completed",
                        "result": {
                            "audio_url": self.server.state.audio_url,
                            "srt_url": self.server.state.audio_url.replace("/audio.mp3", "/transcript.srt"),
                        },
                        "credits_deducted": 1,
                    },
                )
            return
        if self.path == "/audio.mp3":
            body = b"ID3-synthetic-mp3"
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == "/transcript.srt":
            body = b"1\n00:00:00,000 --> 00:00:01,000\nHello\n"
            self.send_response(200)
            self.send_header("Content-Type", "application/x-subrip")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_json(404, {"error": "not found"})


def start_http_server(test, handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(
        target=lambda: server.serve_forever(poll_interval=0.01), daemon=True
    )
    thread.start()
    test.addCleanup(server.server_close)
    test.addCleanup(thread.join, 2)
    test.addCleanup(server.shutdown)
    return server


class SpeechHttpContractTests(unittest.TestCase):
    def make_adapter(self, mode):
        upstream = start_http_server(self, FakeSpeechUpstreamHandler)
        upstream.state = FakeSpeechUpstreamState(mode)
        upstream.state.audio_url = f"http://127.0.0.1:{upstream.server_port}/audio.mp3"
        cache = tempfile.TemporaryDirectory(
            prefix="vibi-http-test-", dir=os.environ.get("TEMP")
        )
        self.addCleanup(cache.cleanup)
        values = {
            "VIBI_BASE_URL": f"http://127.0.0.1:{upstream.server_port}",
            "VIBI_API_KEY": "synthetic-upstream-key",
            "VIBI_VOICE_ID": "synthetic-default-voice",
            "VIBI_CACHE_DIR": cache.name,
            "VIBI_FALLBACK_BASE_URL": "",
            "VIBI_FALLBACK_API_KEY": "",
            "VIBI_PROXY_URL": "",
            "HTTPS_PROXY": "",
            "https_proxy": "",
            "VIBI_POLL_INTERVAL": "0.001",
            "VIBI_POLL_TIMEOUT": "1",
            "VIBI_TASK_RETRIES": "1",
            "VIBI_TASK_RETRY_DELAY": "0.001",
        }
        patcher = patch.dict(os.environ, values)
        patcher.start()
        self.addCleanup(patcher.stop)
        app = mod.Server(mod.Config("127.0.0.1:0"))
        adapter = mod.AppServer(("127.0.0.1", 0), app)
        thread = threading.Thread(
            target=lambda: adapter.serve_forever(poll_interval=0.01), daemon=True
        )
        thread.start()
        self.addCleanup(adapter.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(adapter.shutdown)
        return f"http://127.0.0.1:{adapter.server_port}", upstream.state

    def request_speech(self, adapter_url, payload, route=None):
        headers = {"Content-Type": "application/json"}
        if route:
            headers["X-TTS-Route"] = route
        request = Request(
            adapter_url + "/v1/audio/speech",
            data=json.dumps(payload).encode(),
            method="POST",
            headers=headers,
        )
        try:
            with urlopen(request, timeout=3) as response:
                return response.status, response.headers, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.headers, error.read()

    def test_ambiguous_paid_result_carries_a_gateway_no_retry_code(self):
        for mode in ("submit_unknown", "poll_unavailable", "terminal_unknown"):
            with self.subTest(mode=mode):
                adapter_url, upstream = self.make_adapter(mode)
                status, _headers, body = self.request_speech(adapter_url, {
                    "model": "eleven-v4", "input": "hello", "voice": "syntheticvoiceid",
                })
                self.assertEqual(status, 502)
                error = json.loads(body)["error"]
                self.assertEqual(error["code"], "speech_result_unknown")
                self.assertEqual(error["type"], "upstream_error")
                self.assertIn("避免重复扣费", error["message"])
                self.assertEqual(len(upstream.submissions), 1)

    def test_http_language_field_reaches_upstream_as_language_code(self):
        adapter_url, upstream = self.make_adapter("complete")
        status, headers, audio = self.request_speech(
            adapter_url,
            {
                "model": "eleven-v4",
                "input": "hello",
                "voice": "syntheticvoiceid",
                "language": "en",
            },
        )

        self.assertEqual(status, 200)
        self.assertEqual(headers.get_content_type(), "audio/mpeg")
        self.assertEqual(audio, b"ID3-synthetic-mp3")
        self.assertEqual(len(upstream.submissions), 1)
        self.assertEqual(upstream.submissions[0]["language_code"], "en")

    def test_minimax_reads_chinese_text_in_chinese_whatever_language_is_asked(self):
        adapter_url, upstream = self.make_adapter("complete")
        status, _headers, _audio = self.request_speech(
            adapter_url,
            {
                "model": "speech-2.8-hd",
                "input": "今天下班路上看到晚霞特别好看",
                "voice": "1234567890123",
                "language": "en",
            },
        )

        self.assertEqual(status, 200)
        self.assertEqual(len(upstream.submissions), 1)
        self.assertEqual(upstream.submissions[0]["language_code"], "zh")

    def test_http_missing_voice_is_a_nonretryable_400(self):
        adapter_url, upstream = self.make_adapter("missing_voice")
        with self.assertLogs(mod.LOG, level="WARNING") as logs:
            status, _headers, body = self.request_speech(
                adapter_url,
                {
                    "model": "eleven-v4",
                    "input": "hello",
                    "voice": "syntheticvoiceid",
                },
            )

        self.assertEqual(status, 400)
        self.assertIn(b"The selected voice was not found.", body)
        self.assertEqual(len(upstream.submissions), 1)
        self.assertTrue(
            any("voice=syntheticvoiceid" in line for line in logs.output),
            logs.output,
        )

    def test_chinese_brackets_are_text_not_tags(self):
        # A Chinese script labels speakers with brackets; those are words to
        # read, not delivery instructions, so the request must not be rejected
        # for asking a Chinese voice to perform a tag.
        adapter_url, upstream = self.make_adapter("complete")
        status, _headers, audio = self.request_speech(
            adapter_url,
            {
                "model": "eleven-v4",
                "input": "他说[旁白]这件事很复杂",
                "voice": "syntheticvoiceid",
            },
        )

        self.assertEqual(status, 200)
        self.assertEqual(audio, b"ID3-synthetic-mp3")
        self.assertEqual(upstream.submissions[0]["text"], "他说[旁白]这件事很复杂")

    def test_delivery_tag_on_a_chinese_voice_speaks_without_the_tag(self):
        # A Chinese voice cannot act on a delivery tag, but dropping the tag
        # keeps the words. Failing the request costs the user the whole message.
        adapter_url, upstream = self.make_adapter("complete")
        status, _headers, audio = self.request_speech(
            adapter_url,
            {
                "model": "eleven-v4",
                "input": "[laughs]你好呀",
                "voice": "syntheticvoiceid",
            },
        )

        self.assertEqual(status, 200)
        self.assertEqual(audio, b"ID3-synthetic-mp3")
        self.assertEqual(upstream.submissions[0]["text"].strip(), "你好呀")

    def test_third_party_route_drops_tags_instead_of_failing(self):
        adapter_url, upstream = self.make_adapter("complete")
        status, _headers, audio = self.request_speech(
            adapter_url,
            {
                "model": "eleven-v4",
                "input": "你好[sighs]呀",
                "voice": "syntheticvoiceid",
            },
            route="vibi",
        )

        self.assertEqual(status, 200)
        self.assertEqual(audio, b"ID3-synthetic-mp3")
        self.assertEqual(upstream.submissions[0]["text"].strip(), "你好呀")

    def test_async_tts_returns_a_task_before_polling_or_downloading_audio(self):
        adapter_url, upstream = self.make_adapter("complete")
        request = Request(adapter_url + "/v1/voice-jobs/tts", data=json.dumps({
            "text": "synthetic job", "voice_id": "syntheticvoiceid",
            "provider": "elevenlabs", "model_id": "eleven_multilingual_v2",
            "language_code": "en", "export_transcript": True,
        }).encode(), headers={"Content-Type": "application/json"})
        with urlopen(request, timeout=3) as response:
            self.assertEqual(response.status, 202)
            self.assertEqual(json.load(response)["id"], "task-1")
        self.assertEqual(len(upstream.submissions), 1)
        self.assertTrue(upstream.submissions[0]["export_transcript"])
        self.assertNotIn("voice_id", upstream.submissions[0])

    def test_long_transcription_json_is_not_silently_truncated_at_one_megabyte(self):
        adapter_url, upstream = self.make_adapter("complete")
        upstream.transcript_text = "测" * 400_000
        with urlopen(adapter_url + "/v1/speech-to-text/synthetic-task-123", timeout=3) as response:
            result = json.load(response)
        self.assertEqual(result["result"]["text"], upstream.transcript_text)

    def test_async_tts_srt_attachment_is_served_through_the_adapter(self):
        adapter_url, _upstream = self.make_adapter("complete")
        with urlopen(adapter_url + "/v1/history/synthetic-task-123/srt", timeout=3) as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers.get_content_type(), "application/x-subrip")
            self.assertIn(b"00:00:00,000 -->", response.read())

    def test_oversized_sync_audio_is_rejected_instead_of_returning_partial_mp3(self):
        adapter_url, _upstream = self.make_adapter("complete")
        with patch.object(mod, "MAX_AUDIO", 8):
            status, _headers, body = self.request_speech(adapter_url, {
                "model": "eleven-v4", "input": "hello", "voice": "syntheticvoiceid",
            })
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(body)["error"]["code"], "speech_result_unknown")

    def test_stt_inline_attachment_supports_get_and_head(self):
        adapter_url, _ = self.make_adapter("complete")
        url = adapter_url + "/v1/voice-jobs/stt/task-123456/additional/srt"
        with urlopen(url, timeout=3) as response:
            content = response.read()
            self.assertEqual(response.headers.get_content_type(), "application/x-subrip")
            self.assertIn(b"Hello", content)
        with urlopen(Request(url, method="HEAD"), timeout=3) as response:
            self.assertEqual(response.read(), b"")
            self.assertEqual(int(response.headers["Content-Length"]), len(content))

    def test_dubbing_http_hook_passes_one_file_without_submitting_the_supplier(self):
        adapter_url, upstream = self.make_adapter("complete")
        captured = []

        def submit(fileobj, **metadata):
            captured.append((fileobj.read(), metadata))
            return {"id": "a" * 32, "status": "pending"}

        manager = SimpleNamespace(submit=submit)
        boundary = "synthetic-job-boundary"
        fields = {"source_language": "en", "target_language": "zh", "provider": "minimax", "voice_id": "Wise_Woman"}
        chunks = []
        for name, value in fields.items():
            chunks.append((f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n').encode())
        chunks.append((f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\nContent-Type: audio/wav\r\n\r\n').encode() + b"synthetic-file" + (f'\r\n--{boundary}--\r\n').encode())
        request = Request(adapter_url + "/v1/voice-jobs/dubbing", data=b"".join(chunks), headers={"Content-Type": "multipart/form-data; boundary=" + boundary})
        with patch.object(mod.Handler, "dubbing_jobs", return_value=manager):
            with urlopen(request, timeout=3) as response:
                self.assertEqual(response.status, 202)
                self.assertEqual(json.load(response)["id"], "a" * 32)
        self.assertEqual(len(captured), 1)
        self.assertEqual(captured[0][0], b"synthetic-file")
        self.assertEqual(captured[0][1]["target_language"], "zh")
        self.assertEqual(upstream.submissions, [])


class FakeLibraryClient:
    """Stands in for Client.request for library calls."""

    def __init__(self, payload):
        self.payload = payload
        self.urls = []

    def request(self, method, url, api_key, body=None, timeout=None):
        self.urls.append(url)
        return 200, json.dumps(self.payload).encode()


def make_library_server(payload):
    os.environ["VIBI_API_KEY"] = "test-key"
    os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
    cfg = mod.Config("127.0.0.1:0")
    server = mod.Server(cfg)
    client = FakeLibraryClient(payload)
    server.client = client
    return server, client


SYSTEM_VOICE = {
    "voice_id": "423614631592154",
    "voice_name": "Soothing Host - Soft,Breathy,Soothing",
    "tag_list": [
        "Chinese (Mandarin)",
        "Standard",
        "Female",
        "Young",
        "Podcast & Social Media",
        "Audiobooks & Novels",
    ],
    "sample_audio": "https://cdn.example/voice.mp3",
    "description": "A soft late-night female broadcast tone.",
    "uniq_id": "Chinese_wenrounvxing",
}


class MinimaxLibraryTests(unittest.TestCase):
    def tearDown(self):
        for key in ("VIBI_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def test_system_voices_are_normalised(self):
        server, client = make_library_server(
            {"voice_list": [SYSTEM_VOICE], "total": 1, "has_more": False}
        )
        payload = server.library("minimax")
        self.assertEqual(payload["source"], "minimax")
        self.assertFalse(payload["has_more"])
        self.assertIn("/v1/minimax/system-voices", client.urls[0])
        voice = payload["voices"][0]
        self.assertEqual(voice["source"], "minimax")
        self.assertEqual(voice["voice_id"], "423614631592154")
        self.assertEqual(voice["name"], SYSTEM_VOICE["voice_name"])
        self.assertEqual(voice["preview_url"], "https://cdn.example/voice.mp3")
        self.assertEqual(voice["labels"]["language"], "Chinese (Mandarin)")
        self.assertEqual(voice["labels"]["gender"], "Female")
        self.assertEqual(voice["labels"]["accent"], "Standard")
        self.assertEqual(voice["labels"]["age"], "Young")
        self.assertIn("Podcast & Social Media", voice["labels"]["use_case"])

    def test_language_filter_is_forwarded_and_gender_is_local(self):
        server, client = make_library_server(
            {
                "voice_list": [
                    SYSTEM_VOICE,
                    {
                        "voice_id": "380426458095854",
                        "voice_name": "Deep Storyteller",
                        "tag_list": ["English", "US (General)", "Male"],
                    },
                ],
                "total": 2,
                "has_more": True,
            }
        )
        payload = server.library(
            "minimax", page=1, gender="female", language="Chinese (Mandarin)"
        )
        self.assertIn("language=Chinese+%28Mandarin%29", client.urls[0])
        self.assertIn("page=1", client.urls[0])
        self.assertTrue(payload["has_more"])
        self.assertEqual([v["voice_id"] for v in payload["voices"]], ["423614631592154"])


class MinimaxRoutingTests(unittest.TestCase):
    def tearDown(self):
        for key in ("VIBI_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def test_numeric_voice_routes_to_minimax(self):
        server, client = make_server([None])
        server.synthesize("eleven-v4", "423614631592154", "hello")
        call = client.calls[0]
        self.assertEqual(call["provider"], "minimax")
        self.assertEqual(call["model"], mod.MINIMAX_MODEL)
        self.assertEqual(call["language"], "zh")

    def test_language_label_becomes_a_code(self):
        self.assertEqual(mod.normalize_language("Chinese (Mandarin)"), "zh")
        self.assertEqual(mod.normalize_language("English"), "en")
        self.assertEqual(mod.normalize_language("zh-CN"), "zh-CN")
        self.assertEqual(mod.normalize_language(""), "")
        with self.assertRaises(ValueError):
            mod.normalize_language("not a language")


class CapcutLibraryTests(unittest.TestCase):
    def tearDown(self):
        for key in ("VIBI_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def test_capcut_voices_are_normalised_and_preview_is_proxied(self):
        server, client = make_library_server(
            {
                "voice_list": [
                    {
                        "voice_id": "7102355709945188865",
                        "name": "Cute Female",
                        "language": "vi",
                        "gender": "",
                        "platform": "sami",
                        "tags": ["越南语"],
                        "preview_url": "https://api.vibi.pro/v1/capcut/voices/1/preview",
                    }
                ],
                "total": 1,
                "has_more": False,
            }
        )
        payload = server.library("capcut", page=0, gender="Female", language="vi")
        self.assertIn("page=1", client.urls[0])
        self.assertIn("language=vi", client.urls[0])
        self.assertIn("gender=Female", client.urls[0])
        voice = payload["voices"][0]
        self.assertEqual(voice["provider"], "capcut")
        self.assertEqual(voice["labels"]["language"], "Vietnamese")
        self.assertTrue(voice["preview_proxied"])
        self.assertEqual(voice["preview_url"], "")


class TaskRouteTests(unittest.TestCase):
    def test_routes_are_mapped(self):
        route = mod.Handler.task_route
        self.assertEqual(route("/v1/history"), ("tts", "", "list"))
        self.assertEqual(
            route("/v1/history/abc"), ("tts", "abc", "detail")
        )
        self.assertEqual(
            route("/v1/history/abc/audio"), ("tts", "abc", "audio")
        )
        self.assertEqual(
            route("/v1/speech-to-text/abc"), ("stt", "abc", "detail")
        )
        self.assertEqual(
            route("/v1/aidubbing/history/abc/srt"), ("dubbing", "abc", "srt")
        )
        self.assertEqual(
            route("/v1/voice-changer/history/abc/retry"),
            ("changer", "abc", "retry"),
        )
        self.assertIsNone(route("/v1/voices/library"))

    def test_task_ids_are_validated(self):
        self.assertTrue(mod.Handler.valid_task_id("a3a91c39-b886-42b4-a84c-26dbdc12e648"))
        self.assertFalse(mod.Handler.valid_task_id("../../etc/passwd"))
        self.assertFalse(mod.Handler.valid_task_id("short"))


class ModelCatalogTests(unittest.TestCase):
    def tearDown(self):
        for key in ("VIBI_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def test_models_proxies_upstream_catalog(self):
        server, _ = make_server([])
        calls = []

        def fake_get(method, path):
            calls.append((method, path))
            return 200, b"[]"

        server.proxy_json = fake_get
        self.assertEqual(server.models(), (200, b"[]"))
        self.assertEqual(calls, [("GET", "/v1/models")])

    def test_provider_model_catalog_is_requested_from_vibi(self):
        server, _ = make_server([])
        calls = []

        def fake_get(method, path):
            calls.append((method, path))
            return 200, b'[{"model_id":"speech-2.8-hd"}]'

        server.proxy_json = fake_get
        status, body = server.models("minimax")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)[0]["model_id"], "speech-2.8-hd")
        self.assertEqual(calls, [("GET", "/v1/models?provider=minimax")])

    def test_invalid_provider_model_catalog_is_rejected_without_upstream_call(self):
        server, _ = make_server([])
        calls = []

        def fake_get(method, path):
            calls.append((method, path))
            return 200, b'[]'

        server.proxy_json = fake_get
        with self.assertRaises(ValueError):
            server.models("not-a-provider")
        self.assertEqual(calls, [])

    def test_each_supported_minimax_model_keeps_its_selected_provider_model(self):
        for model in sorted(mod.MINIMAX_MODEL_IDS):
            with self.subTest(model=model):
                server, client = make_server([None])
                data, _ = server.synthesize(
                    model, "226905123659939", f"test {model}", provider_hint="minimax"
                )
                self.assertEqual(data, b"mp3-bytes")
                self.assertEqual(client.calls[0]["provider"], "minimax")
                self.assertEqual(client.calls[0]["model"], model)

    def test_minimax_voice_keeps_legacy_default_for_existing_eleven_aliases(self):
        server, client = make_server([None])
        data, _ = server.synthesize(
            "eleven-v4", "226905123659939", "legacy mini voice"
        )
        self.assertEqual(data, b"mp3-bytes")
        self.assertEqual(client.calls[0]["provider"], "minimax")
        self.assertEqual(client.calls[0]["model"], mod.MINIMAX_MODEL)

    def test_speed_outside_the_supplier_range_is_clamped_instead_of_rejected(self):
        self.assertEqual(mod.normalize_voice_settings({"speed": 0.5}, "minimax")["speed"], 0.5)
        self.assertEqual(mod.normalize_voice_settings({"speed": 2}, "minimax")["speed"], 2)
        self.assertEqual(mod.normalize_voice_settings({"speed": 1.2})["speed"], 1.2)
        # Clamp, never 400: clients write whatever the official 0.25-4.0 window allows.
        self.assertEqual(mod.normalize_voice_settings({"speed": 2.1}, "minimax")["speed"], 2.0)
        self.assertEqual(mod.normalize_voice_settings({"speed": 0.3}, "minimax")["speed"], 0.5)
        self.assertEqual(mod.normalize_voice_settings({"speed": 4}, "capcut")["speed"], 2.0)
        self.assertEqual(mod.normalize_voice_settings({"speed": 0.25})["speed"], 0.7)
        self.assertEqual(mod.normalize_voice_settings({"speed": 3})["speed"], 1.2)
        self.assertEqual(mod.clamp_speed(0.3, "minimax"), 0.5)
        self.assertEqual(mod.clamp_speed(2.5, "minimax"), 2.0)
        with self.assertRaisesRegex(ValueError, "speed must be a number"):
            mod.normalize_voice_settings({"speed": "fast"}, "minimax")

    def test_normalize_audio_effects_keeps_known_fields_only(self):
        effects = mod.normalize_audio_effects(
            {"filter_preset_id": " phone ", "distance": 0.4, "pan": -0.25}
        )
        self.assertEqual(
            effects,
            {"filter_preset_id": "phone", "distance": 0.4, "pan": -0.25},
        )
        # send_level without an environment is meaningless upstream.
        self.assertEqual(mod.normalize_audio_effects({"send_level": 0.5}), {})
        self.assertEqual(mod.normalize_audio_effects(None), {})
        with self.assertRaisesRegex(ValueError, "distance"):
            mod.normalize_audio_effects({"distance": 1.4})
        with self.assertRaisesRegex(ValueError, "pan"):
            mod.normalize_audio_effects({"pan": -1.4})
        with self.assertRaisesRegex(ValueError, "send_level"):
            mod.normalize_audio_effects({"environment_id": "hall", "send_level": 1.4})
        with self.assertRaisesRegex(ValueError, "environment_id"):
            mod.normalize_audio_effects({"environment_id": ""})
        with self.assertRaisesRegex(ValueError, "audio_effects"):
            mod.normalize_audio_effects(["hall"])

    def test_minimax_provider_metadata_selects_model_for_legacy_voice_ids(self):
        server, client = make_server([None])
        audio, _ = server.synthesize(
            "eleven-v4", "English_ManWithDeepVoice", "metadata provider fixture",
            settings={"speed": 0.5}, provider_hint="minimax",
        )
        self.assertEqual(audio, b"mp3-bytes")
        self.assertEqual(client.calls[0]["provider"], "minimax")
        self.assertEqual(client.calls[0]["model"], mod.MINIMAX_MODEL)
        self.assertEqual(client.calls[0]["settings"]["speed"], 0.5)

    def test_explicit_elevenlabs_provider_rejects_minimax_model(self):
        server, client = make_server([None])
        with self.assertRaisesRegex(ValueError, "MiniMax models require the MiniMax provider"):
            server.synthesize(
                "speech-2.8-hd",
                "226905123659939",
                "incompatible provider fixture",
                provider_hint="elevenlabs",
            )
        self.assertEqual(client.calls, [])


class ProxyRetryTests(unittest.TestCase):
    def tearDown(self):
        for key in ("VIBI_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def _server(self, outcomes):
        server, _ = make_server([])
        calls = {"count": 0}
        queue = list(outcomes)

        def fake_request(method, url, key, body, timeout):
            calls["count"] += 1
            outcome = queue.pop(0)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

        server.client.request = fake_request
        return server, calls

    def test_get_retries_transport_errors(self):
        server, calls = self._server(
            [urllib.error.URLError("boom"), (503, b""), (200, b"{}")]
        )
        self.assertEqual(server.proxy_json("GET", "/v1/history"), (200, b"{}"))
        self.assertEqual(calls["count"], 3)

    def test_post_is_not_retried(self):
        server, calls = self._server([(500, b"{}")])
        self.assertEqual(server.proxy_json("POST", "/v1/dialogue", {}), (500, b"{}"))
        self.assertEqual(calls["count"], 1)


class FullProviderSelectionTests(unittest.TestCase):
    def tearDown(self):
        for key in ("VIBI_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def test_explicit_capcut_model_selects_capcut_without_a_hidden_hint(self):
        server, client = make_server([None])
        server.voice_profile = lambda _voice: None
        server.synthesize("capcut", "123456789012345", "provider fixture")
        self.assertEqual(client.calls[0]["provider"], "capcut")
        self.assertEqual(client.calls[0]["model"], "capcut")

    def test_english_only_model_uses_english_and_rejects_explicit_chinese(self):
        server, client = make_server([None])
        server.voice_profile = lambda _voice: None
        server.synthesize("eleven-turbo-v2", "publicvoicefixture", "hello")
        self.assertEqual(client.calls[0]["language"], "en")
        with self.assertRaisesRegex(mod.SpeechInputError, "English only"):
            server.synthesize("eleven-flash-v2", "publicvoicefixture", "hello", language="zh")
        self.assertEqual(len(client.calls), 1)


class FakeOfficialState:
    def __init__(self):
        self.subscription = {
            "voice_slots_used": 1,
            "voice_limit": 30,
            "voice_add_edit_counter": 2,
            "max_voice_add_edits": 95,
            "next_character_count_reset_unix": 1797243291,
        }
        self.voices = {
            "premadevoice0001": {
                "voice_id": "premadevoice0001",
                "name": "Synthetic Premade",
                "category": "premade",
            },
        }
        self.adds = []
        self.deletes = []
        self.edits = []
        self.label_edits = []
        self.label_status = 200
        self.add_status = 200
        self.requires_verification = False
        self.delete_status = 0


class FakeOfficialHandler(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        pass

    def send_json(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        state = self.server.state
        if self.path == "/v1/user/subscription":
            self.send_json(200, state.subscription)
        elif self.path == "/v1/voices":
            self.send_json(200, {"voices": list(state.voices.values())})
        elif self.path.startswith("/v1/voices/") and self.path[11:] in state.voices:
            self.send_json(200, state.voices[self.path[11:]])
        else:
            self.send_json(404, {"detail": {"status": "voice_not_found"}})

    def do_POST(self):  # noqa: N802
        state = self.server.state
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        message = BytesParser(policy=policy.default).parsebytes(
            b"Content-Type: " + self.headers["Content-Type"].encode() + b"\r\n\r\n" + body
        )
        fields = {}
        for part in message.iter_parts():
            name = part.get_param("name", header="content-disposition")
            value = (
                part.get_filename(),
                part.get_content_type(),
                part.get_payload(decode=True),
            )
            if name == "files":
                # A voice rebuilt from several takes sends them all as
                # repeated "files" parts in one request.
                fields.setdefault("files", []).append(value)
            else:
                fields[name] = value
        if self.path.startswith("/v1/voices/") and self.path.endswith("/edit"):
            voice_id = self.path[len("/v1/voices/"):-len("/edit")]
            if state.label_status != 200:
                self.send_json(state.label_status, {"detail": "labels rejected"})
                return
            labels = json.loads(fields["labels"][2].decode() or "{}")
            state.label_edits.append(
                {
                    "voice_id": voice_id,
                    "name": fields["name"][2].decode(),
                    "labels": labels,
                }
            )
            self.send_json(200, {"status": "ok"})
            return
        state.adds.append(fields)
        if state.add_status != 200:
            self.send_json(state.add_status, {"detail": "synthetic sample rejected"})
            return
        voice_id = f"ivcclone{len(state.adds):04d}"
        state.voices[voice_id] = {
            "voice_id": voice_id,
            "name": fields["name"][2].decode(),
            "category": "cloned",
        }
        self.send_json(
            200, {"voice_id": voice_id, "requires_verification": state.requires_verification}
        )

    def do_DELETE(self):  # noqa: N802
        state = self.server.state
        voice_id = self.path[len("/v1/voices/"):]
        state.deletes.append(voice_id)
        if state.delete_status or voice_id not in state.voices:
            self.send_json(state.delete_status or 404, {"detail": "gone"})
            return
        del state.voices[voice_id]
        self.send_json(200, {"status": "ok"})

    def do_PATCH(self):  # noqa: N802
        state = self.server.state
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        voice_id = self.path[len("/v1/voices/"):]
        payload = json.loads(body or b"{}")
        if voice_id not in state.voices:
            self.send_json(404, {"detail": {"status": "voice_not_found"}})
            return
        state.edits.append({"voice_id": voice_id, "name": payload.get("name")})
        state.voices[voice_id]["name"] = payload.get("name")
        self.send_json(200, {"status": "ok"})


class OfficialCloneTests(unittest.TestCase):
    def setUp(self):
        upstream = start_http_server(self, FakeOfficialHandler)
        upstream.state = FakeOfficialState()
        self.upstream = upstream.state
        work = tempfile.TemporaryDirectory(
            prefix="vibi-clone-test-", dir=os.environ.get("TEMP")
        )
        self.addCleanup(work.cleanup)
        self.root = os.path.join(work.name, "clones")
        values = {
            "VIBI_API_KEY": "synthetic-upstream-key",
            "VIBI_CACHE_DIR": os.path.join(work.name, "cache"),
            "ELEVENLABS_API_KEY": "synthetic-official-key",
            "ELEVENLABS_DIRECT_VOICE_IDS": "",
            "OFFICIAL_CLONE_DIR": self.root,
            "VIBI_PROXY_URL": "",
            "HTTPS_PROXY": "",
            "https_proxy": "",
            "HTTP_PROXY": "",
            "http_proxy": "",
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        }
        patcher = patch.dict(os.environ, values)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.app = mod.Server(mod.Config("127.0.0.1:0"))
        self.app.cfg.official = mod.Upstream(
            f"http://127.0.0.1:{upstream.server_port}", "synthetic-official-key"
        )
        adapter = mod.AppServer(("127.0.0.1", 0), self.app)
        thread = threading.Thread(
            target=lambda: adapter.serve_forever(poll_interval=0.01), daemon=True
        )
        thread.start()
        self.addCleanup(adapter.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(adapter.shutdown)
        self.base = f"http://127.0.0.1:{adapter.server_port}"

    def call(self, method, path, data=None, content_type="application/json"):
        if isinstance(data, dict):
            data = json.dumps(data).encode()
        headers = {"Content-Type": content_type} if data is not None else {}
        request = Request(self.base + path, data=data, method=method, headers=headers)
        try:
            with urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def create(self, sample=b"ID3-synthetic-sample", name="我的声音", labels=None):
        query = {"name": name, "filename": "录音 \"1\".mp3"}
        if labels:
            query.update(labels)
        return self.call(
            "POST",
            "/v1/official-clones?" + mod.urllib.parse.urlencode(query),
            sample,
            "audio/mpeg",
        )

    def test_created_clone_is_flagged_when_upstream_requires_verification(self):
        self.upstream.requires_verification = True

        status, result = self.create()

        self.assertEqual(status, 200)
        self.assertIn(result["voice_id"], self.app.client.voice_verification_flags())
        self.assertEqual(len(self.upstream.adds), 1)

    def test_create_attaches_display_labels_upstream(self):
        status, payload = self.create(
            name="带标签",
            labels={
                "language": "Chinese (Mandarin)",
                "gender": "Male",
                "accent": "mandarin",
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(
            self.upstream.label_edits,
            [
                {
                    "voice_id": payload["voice_id"],
                    "name": "带标签",
                    "labels": {
                        "language": "Chinese (Mandarin)",
                        "gender": "Male",
                        "accent": "mandarin",
                    },
                }
            ],
        )

    def test_create_survives_a_rejected_label_edit(self):
        self.upstream.label_status = 422
        status, payload = self.create(labels={"accent": "british"})
        self.assertEqual(status, 200)
        self.assertTrue(payload["voice_id"])
        self.assertEqual(self.upstream.label_edits, [])
        self.assertEqual(len(self.upstream.adds), 1)

    def test_rename_edits_the_upstream_name_and_the_stored_meta(self):
        self.create()
        status, payload = self.call(
            "POST",
            "/v1/official-clones/ivcclone0001/rename",
            {"upstream_voice_id": "ivcclone0001", "name": "改好的名字"},
        )
        self.assertEqual((status, payload), (200, {"ok": True, "name": "改好的名字"}))
        self.assertEqual(
            self.upstream.edits,
            [{"voice_id": "ivcclone0001", "name": "改好的名字"}],
        )
        self.assertEqual(self.upstream.voices["ivcclone0001"]["name"], "改好的名字")
        with open(
            os.path.join(self.root, "ivcclone0001", "meta.json"), encoding="utf-8"
        ) as stream:
            self.assertEqual(json.load(stream)["name"], "改好的名字")

    def test_rename_refuses_a_voice_that_is_not_a_clone(self):
        status, payload = self.call(
            "POST",
            "/v1/official-clones/premadevoice0001/rename",
            {"upstream_voice_id": "premadevoice0001", "name": "不该改"},
        )
        self.assertEqual((status, payload["error"]["code"]), (400, "bad_request"))
        self.assertEqual(self.upstream.edits, [])

    def test_quota_maps_subscription_fields(self):
        status, payload = self.call("GET", "/v1/official-clones/quota")
        self.assertEqual(status, 200)
        self.assertEqual(
            payload,
            {
                "slots_used": 1,
                "slot_limit": 30,
                "edits_used": 2,
                "edit_limit": 95,
                "reset_unix": 1797243291,
            },
        )

    def test_create_is_refused_before_upload_when_the_account_is_full(self):
        self.upstream.subscription["voice_slots_used"] = 30
        status, payload = self.create()
        self.assertEqual((status, payload["error"]["code"]), (409, "slots_full"))
        self.upstream.subscription["voice_add_edit_counter"] = 95
        status, payload = self.create()
        self.assertEqual((status, payload["error"]["code"]), (429, "edits_exhausted"))
        self.assertEqual(self.upstream.adds, [])
        self.assertFalse(os.path.exists(self.root) and os.listdir(self.root))

    def test_create_stores_sample_under_the_upstream_id(self):
        # Warm the listing so the test proves create refreshes it.
        self.app.official_voice_map()
        status, payload = self.create()
        self.assertEqual(status, 200)
        self.assertEqual(payload, {"voice_id": "ivcclone0001", "name": "我的声音"})
        sent = self.upstream.adds[0]
        self.assertEqual(sent["name"][2].decode(), "我的声音")
        self.assertEqual(sent["files"], [("sample1.mp3", "audio/mpeg", b"ID3-synthetic-sample")])
        self.assertEqual(os.listdir(self.root), ["ivcclone0001"])
        directory = os.path.join(self.root, "ivcclone0001")
        with open(os.path.join(directory, "sample.bin"), "rb") as stream:
            self.assertEqual(stream.read(), b"ID3-synthetic-sample")
        with open(os.path.join(directory, "samples", "01.bin"), "rb") as stream:
            self.assertEqual(stream.read(), b"ID3-synthetic-sample")
        with open(os.path.join(directory, "meta.json"), encoding="utf-8") as stream:
            meta = json.load(stream)
        self.assertEqual(meta["name"], "我的声音")
        self.assertEqual(meta["content_type"], "audio/mpeg")
        self.assertEqual(meta["samples"], [{
            "file": "01.bin", "filename": "录音 \"1\".mp3", "content_type": "audio/mpeg",
        }])
        self.assertEqual(self.app.official_voice_state("ivcclone0001"), "official")
        self.assertTrue(self.app.official_only_voice("ivcclone0001"))

    def test_official_route_only_suggests_the_third_party_group_for_its_presets(self):
        preset = self.app.cfg.voice_catalog()[0]["voice_id"]
        with patch.object(self.app, "official_voice_state", return_value="not_official"),              patch.object(
                 self.app, "official_shared_voice_state", return_value=("missing", {})
             ):
            with self.assertRaises(mod.SpeechInputError) as raised:
                self.app.synthesize("eleven-v3", preset, "你好", route_mode="official")
            self.assertIn("语音-第三方", str(raised.exception))
            # An id pasted from the ElevenLabs website fails on the third-party
            # route too, so the advice must not send the user there.
            with self.assertRaises(mod.SpeechInputError) as raised:
                self.app.synthesize("eleven-v3", "9BQwvrYHTX4rWMBcoHBH", "你好", route_mode="official")
            self.assertIn("官方音色库里也找不到", str(raised.exception))
            self.assertNotIn("语音-第三方", str(raised.exception))

    def test_a_library_voice_pasted_from_the_official_site_is_accepted(self):
        # ElevenLabs speaks shared-library voices without adding them to the
        # account: the account listing cannot see this id, but the official key
        # can still synthesize it. The gate must stay open.
        shared = {"voice_id": "9BQwvrYHTX4rWMBcoHBH", "name": "Viraj", "rate": 1.0}
        with patch.object(
            self.app, "official_voice_state", return_value="not_official"
        ), patch.object(
            self.app, "official_shared_voice_state", return_value=("library", shared)
        ):
            with self.assertRaises(mod.OfficialQuotaError):
                # Past the voice gate: the request moved on to the official
                # speech call and stopped only at the fixture's empty credits.
                self.app.synthesize("eleven-v3", "9BQwvrYHTX4rWMBcoHBH", "你好", route_mode="official")

    def test_a_commercial_library_voice_names_its_extra_price(self):
        shared = {"voice_id": "9BQwvrYHTX4rWMBcoHBH", "name": "Amy", "rate": 3.0}
        with patch.object(
            self.app, "official_voice_state", return_value="not_official"
        ), patch.object(
            self.app, "official_shared_voice_state", return_value=("commercial", shared)
        ):
            with self.assertRaises(mod.SpeechInputError) as raised:
                self.app.synthesize("eleven-v3", "9BQwvrYHTX4rWMBcoHBH", "你好", route_mode="official")
        message = str(raised.exception)
        self.assertIn("「Amy」", message)
        self.assertIn("商用额外收费", message)
        self.assertIn("3 倍", message)
        # The user can act on this: the site sells the voice under a model
        # priced at the creator's markup.
        self.assertIn(mod.OFFICIAL_COMMERCIAL_MODEL, message)

    def test_the_commercial_model_sells_a_commercial_voice(self):
        shared = {"voice_id": "9BQwvrYHTX4rWMBcoHBH", "name": "Amy", "rate": 3.0}
        with patch.object(
            self.app, "official_voice_state", return_value="not_official"
        ), patch.object(
            self.app, "official_shared_voice_state", return_value=("commercial", shared)
        ):
            with self.assertRaises(mod.OfficialQuotaError):
                # Past the voice gate: the request moved on to the official
                # speech call and stopped only at the fixture's empty credits.
                self.app.synthesize(
                    mod.OFFICIAL_COMMERCIAL_MODEL,
                    "9BQwvrYHTX4rWMBcoHBH",
                    "你好",
                    route_mode="official",
                )

    def test_the_commercial_model_refuses_a_voice_above_its_price(self):
        # Selling a 5x voice on a 3x model loses money on every character.
        shared = {"voice_id": "9BQwvrYHTX4rWMBcoHBH", "name": "Amy", "rate": 5.0}
        with patch.object(
            self.app, "official_voice_state", return_value="not_official"
        ), patch.object(
            self.app, "official_shared_voice_state", return_value=("commercial", shared)
        ):
            with self.assertRaises(mod.SpeechInputError) as raised:
                self.app.synthesize(
                    mod.OFFICIAL_COMMERCIAL_MODEL,
                    "9BQwvrYHTX4rWMBcoHBH",
                    "你好",
                    route_mode="official",
                )
        message = str(raised.exception)
        self.assertIn("「Amy」", message)
        self.assertIn("5 倍", message)
        self.assertIn("所以这个音色用不了", message)

    def test_a_typed_name_does_not_pay_for_a_library_round_trip(self):
        with patch.object(
            self.app, "official_voice_state", return_value="not_official"
        ), patch.object(self.app, "official_shared_voice_state") as lookup:
            with self.assertRaises(mod.SpeechInputError) as raised:
                self.app.synthesize("eleven-v3", "Krueger", "你好", route_mode="official")
            lookup.assert_not_called()
        self.assertIn("本站音色列表里也没有这个编号", str(raised.exception))

    def test_an_unreadable_library_reaches_the_speech_call_instead_of_a_400(self):
        # An outage must not be read as "this voice does not exist".
        with patch.object(
            self.app, "official_voice_state", return_value="not_official"
        ), patch.object(
            self.app, "official_shared_voice_state", return_value=("unknown", {})
        ):
            with self.assertRaises(mod.OfficialQuotaError):
                self.app.synthesize("eleven-v3", "9BQwvrYHTX4rWMBcoHBH", "你好", route_mode="official")

    def test_a_given_name_reaches_the_one_official_voice_it_names(self):
        index = {
            "evanzhao00001": {"voice_id": "evanzhao00001", "name": "Evan Zhao - Warm, Calm and Trustworthy", "category": "professional"},
            "adamli0000001": {"voice_id": "adamli0000001", "name": "Adam Li -  Deep, Steady and Calm", "category": "professional"},
            "adamfirm00001": {"voice_id": "adamfirm00001", "name": "Adam - Dominant, Firm", "category": "premade"},
            "kaili00000001": {"voice_id": "kaili00000001", "name": "Kai Li", "category": "professional"},
            "kaiwang000001": {"voice_id": "kaiwang000001", "name": "Kai Wang", "category": "professional"},
            "evanclone0001": {"voice_id": "evanclone0001", "name": "Evan", "category": "cloned"},
        }
        with patch.object(self.app, "official_voice_map", return_value=(index, None)):
            # The picker shows "Evan · 男声 …"; copying "Evan" must work.
            self.assertEqual(self.app.resolve_voice("Evan"), "evanzhao00001")
            self.assertEqual(self.app.resolve_voice("evan"), "evanzhao00001")
            # A full name still picks that voice, not the other "Adam".
            self.assertEqual(self.app.resolve_voice("Adam Li"), "adamli0000001")
            # Two voices share "Kai": guessing would pick a stranger's voice.
            with self.assertRaises(mod.SpeechInputError):
                self.app.resolve_voice("Kai Zhang")
            self.assertEqual(self.app.resolve_voice("Kai"), "Kai")
            # The site's own Chinese preset keeps its name.
            preset = self.app.cfg.voice_catalog()[0]
            alias = preset["aliases"][0]
            self.assertEqual(self.app.resolve_voice(alias), preset["voice_id"])

    def test_names_typed_from_the_picker_reach_renamed_account_voices(self):
        index = {
            "jamesgao0001": {"voice_id": "jamesgao0001", "name": "James ", "category": "professional"},
            "adamli000001": {"voice_id": "adamli000001", "name": "Adam Li – Deep, Steady and Calm", "category": "professional"},
            "yunelegant01": {"voice_id": "yunelegant01", "name": "Yun Elegant", "category": "professional",
                             "alt_names": ["Yun - Elegant, Sweet and Gentle"]},
        }
        with patch.object(self.app, "official_voice_map", return_value=(index, None)):
            self.assertEqual(self.app.resolve_voice("James Gao"), "jamesgao0001")
            self.assertEqual(self.app.resolve_voice("Adam Li"), "adamli000001")
            self.assertEqual(self.app.resolve_voice("Yun"), "yunelegant01")
            item = self.app.official_voice_item(index["adamli000001"], "preset")
            self.assertTrue(item["name"].startswith("Adam Li ·"))

    def test_a_name_typed_without_its_space_reaches_the_same_voice(self):
        # Some RP clients will not take a space in the voice field, so users
        # send "AdamLi"; that used to be refused as "not an official voice".
        index = {
            "jamesgao0001": {"voice_id": "jamesgao0001", "name": "James ", "category": "professional"},
            "adamli000001": {"voice_id": "adamli000001", "name": "Adam Li – Deep, Steady and Calm", "category": "professional"},
            "adam00000001": {"voice_id": "adam00000001", "name": "Adam - Dominant, Firm", "category": "premade"},
            "adamlicln001": {"voice_id": "adamlicln001", "name": "Adam_Li", "category": "cloned"},
        }
        with patch.object(self.app, "official_voice_map", return_value=(index, None)):
            for typed in ("AdamLi", "adamli", "Adam-Li", "Adam_Li"):
                self.assertEqual(self.app.resolve_voice(typed), "adamli000001", typed)
            self.assertEqual(self.app.resolve_voice("JamesGao"), "jamesgao0001")
            # The exact name still wins, and a bare id passes through untouched.
            self.assertEqual(self.app.resolve_voice("Adam"), mod.OFFICIAL_VOICE_ALIAS_LOWER["adam"])
            self.assertEqual(self.app.resolve_voice("adamli000001"), "adamli000001")

    def test_rejected_sample_leaves_no_staging_directory(self):
        self.upstream.add_status = 400
        status, payload = self.create()
        self.assertEqual((status, payload["error"]["code"]), (400, "bad_request"))
        self.assertEqual(os.listdir(self.root), [])

    def test_restore_reuploads_the_stored_sample(self):
        self.create()
        status, payload = self.call(
            "POST", "/v1/official-clones/ivcclone0001/stow",
            {"upstream_voice_id": "ivcclone0001"},
        )
        self.assertEqual((status, payload), (200, {"ok": True}))
        self.assertNotIn("ivcclone0001", self.upstream.voices)
        status, payload = self.call(
            "POST", "/v1/official-clones/ivcclone0001/restore", {"name": "改个名"}
        )
        self.assertEqual(
            (status, payload),
            (
                200,
                {
                    "voice_id": "ivcclone0002",
                    "voiceprint": {
                        "status": "unchecked",
                        "reason": "voiceprint is not configured",
                    },
                },
            ),
        )
        resent = self.upstream.adds[1]
        self.assertEqual(resent["name"][2].decode(), "改个名")
        self.assertEqual([part[2] for part in resent["files"]], [b"ID3-synthetic-sample"])
        # The site id is permanent, so the sample stays where it was, and the
        # bundle learns the id the account answers to now.
        self.assertEqual(os.listdir(self.root), ["ivcclone0001"])
        with open(os.path.join(self.root, "ivcclone0001", "meta.json"), encoding="utf-8") as stream:
            self.assertEqual(json.load(stream)["upstream_voice_id"], "ivcclone0002")

    def test_restore_resends_every_kept_take(self):
        # A voice cloned on the provider's own site keeps all its takes; the
        # rebuild must not quietly hand back a worse voice built from one.
        self.create()
        directory = os.path.join(self.root, "ivcclone0001")
        with open(os.path.join(directory, "samples", "02.bin"), "wb") as stream:
            stream.write(b"ID3-second-take")
        with open(os.path.join(directory, "meta.json"), encoding="utf-8") as stream:
            meta = json.load(stream)
        meta["samples"].append({
            "file": "02.bin", "filename": "第二段.mp3", "content_type": "audio/mpeg",
        })
        with open(os.path.join(directory, "meta.json"), "w", encoding="utf-8") as stream:
            json.dump(meta, stream, ensure_ascii=False)
        status, payload = self.call(
            "POST", "/v1/official-clones/ivcclone0001/restore",
        )
        self.assertEqual((status, payload["voice_id"]), (200, "ivcclone0002"))
        self.assertEqual(
            [part[2] for part in self.upstream.adds[1]["files"]],
            [b"ID3-synthetic-sample", b"ID3-second-take"],
        )

    def test_a_bundle_without_meta_samples_still_restores_the_legacy_bin(self):
        # seed-local and older builds only ever wrote sample.bin.
        os.makedirs(os.path.join(self.root, "legacyvoice1"))
        with open(os.path.join(self.root, "legacyvoice1", "sample.bin"), "wb") as stream:
            stream.write(b"ID3-legacy")
        with open(
            os.path.join(self.root, "legacyvoice1", "meta.json"), "w", encoding="utf-8"
        ) as stream:
            json.dump({"name": "老音色", "filename": "a.wav", "content_type": "audio/wav"}, stream)
        status, payload = self.call("POST", "/v1/official-clones/legacyvoice1/restore")
        self.assertEqual(status, 200)
        self.assertEqual(
            self.upstream.adds[0]["files"], [("sample1.wav", "audio/wav", b"ID3-legacy")]
        )

    def test_restore_without_a_sample_is_sample_missing(self):
        status, payload = self.call("POST", "/v1/official-clones/ivcclone0009/restore")
        self.assertEqual((status, payload["error"]["code"]), (404, "sample_missing"))
        self.assertEqual(self.upstream.adds, [])

    def test_stow_and_delete_treat_a_missing_upstream_voice_as_success(self):
        self.create()
        # Listed, but already gone by the time DELETE lands.
        self.upstream.delete_status = 404
        status, payload = self.call(
            "POST", "/v1/official-clones/ivcclone0001/stow",
            {"upstream_voice_id": "ivcclone0001"},
        )
        self.assertEqual((status, payload), (200, {"ok": True}))
        self.assertTrue(os.path.isfile(os.path.join(self.root, "ivcclone0001", "sample.bin")))
        # Not listed at all: no DELETE is even attempted.
        status, payload = self.call(
            "DELETE", "/v1/official-clones/ivcclone0001?upstream_voice_id=ivcgone00001"
        )
        self.assertEqual((status, payload), (200, {"ok": True}))
        self.assertNotIn("ivcgone00001", self.upstream.deletes)
        self.assertEqual(os.listdir(self.root), [])

    def test_shared_voices_are_never_deleted(self):
        self.create()
        status, payload = self.call(
            "POST", "/v1/official-clones/ivcclone0001/stow",
            {"upstream_voice_id": "premadevoice0001"},
        )
        self.assertEqual((status, payload["error"]["code"]), (400, "bad_request"))
        self.assertEqual(self.upstream.deletes, [])
        status, payload = self.call("DELETE", "/v1/official-clones/..%2Fetc")
        self.assertEqual((status, payload["error"]["code"]), (400, "bad_request"))

    def test_catalog_hides_instant_clones_but_routes_them_officially(self):
        # Listed first, so a name lookup that ignored the category would hit it.
        self.upstream.voices = {
            "ivcprivate001": {
                "voice_id": "ivcprivate001",
                "name": "Synthetic Premade",
                "category": "cloned",
            },
            **self.upstream.voices,
        }
        with patch.object(self.app, "cloned_voices", return_value=([], "")):
            ids = {item["voice_id"] for item in self.app.catalog()["voices"]}
        self.assertIn("premadevoice0001", ids)
        self.assertNotIn("ivcprivate001", ids)
        self.assertEqual(self.app.official_voice_state("ivcprivate001"), "official")
        self.assertTrue(self.app.official_only_voice("ivcprivate001"))
        # A private clone sharing a public name must not capture that name.
        self.assertEqual(self.app.resolve_voice("Synthetic Premade"), "premadevoice0001")


class FakeUploadState:
    def __init__(self):
        self.uploads = []
        self.isolation_status = 200
        self.account_calls = 0


class FakeUploadHandler(BaseHTTPRequestHandler):
    """Official stand-in for the two upload-only routes.

    Both endpoints are multipart; the handler records the forwarded body and
    the Content-Type so the test can prove the adapter forwards it verbatim.
    """

    def log_message(self, _format, *_args):
        pass

    def do_GET(self):  # noqa: N802
        state = self.server.state
        if self.path == "/v1/user":
            state.account_calls += 1
            body = json.dumps(
                {"subscription": {"character_count": 100, "character_limit": 900000}}
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):  # noqa: N802
        state = self.server.state
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        state.uploads.append((self.path, self.headers.get("Content-Type"), body))
        if self.path == "/v1/audio-isolation":
            if state.isolation_status != 200:
                error = json.dumps({"detail": {"status": "audio_too_short"}}).encode()
                self.send_response(state.isolation_status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(error)))
                self.end_headers()
                self.wfile.write(error)
                return
            audio = b"ID3-isolated-audio"
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Content-Length", str(len(audio)))
            self.end_headers()
            self.wfile.write(audio)
            return
        if self.path == "/v1/content-provenance/watermark":
            payload = json.dumps(
                {
                    "is_detected": True,
                    "details": {
                        "product": "text_to_speech",
                        "model": "eleven_v4",
                        "generated_at": "2026-11-21T00:00:00Z",
                        "unique_id": "gen-synthetic",
                    },
                }
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        payload = json.dumps(
            {"characters": [{"text": "a", "start": 0, "end": 0.2}]}
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


class OfficialUploadTests(unittest.TestCase):
    def setUp(self):
        upstream = start_http_server(self, FakeUploadHandler)
        upstream.state = FakeUploadState()
        self.upstream = upstream.state
        work = tempfile.TemporaryDirectory(
            prefix="vibi-upload-test-", dir=os.environ.get("TEMP")
        )
        self.addCleanup(work.cleanup)
        values = {
            "VIBI_API_KEY": "synthetic-upstream-key",
            "VIBI_CACHE_DIR": os.path.join(work.name, "cache"),
            "ELEVENLABS_API_KEY": "synthetic-official-key",
            "ELEVENLABS_DIRECT_VOICE_IDS": "",
            "VIBI_PROXY_URL": "",
            "HTTPS_PROXY": "",
            "https_proxy": "",
            "HTTP_PROXY": "",
            "http_proxy": "",
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        }
        patcher = patch.dict(os.environ, values)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.app = mod.Server(mod.Config("127.0.0.1:0"))
        self.app.cfg.official = mod.Upstream(
            f"http://127.0.0.1:{upstream.server_port}", "synthetic-official-key"
        )
        adapter = mod.AppServer(("127.0.0.1", 0), self.app)
        thread = threading.Thread(
            target=lambda: adapter.serve_forever(poll_interval=0.01), daemon=True
        )
        thread.start()
        self.addCleanup(adapter.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(adapter.shutdown)
        self.base = f"http://127.0.0.1:{adapter.server_port}"

    def upload(self, path, field, filename, content):
        boundary = "testboundary"
        body = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{field}"; filename="{filename}"\r\n'
            "Content-Type: audio/mpeg\r\n\r\n"
        ).encode() + content + f"\r\n--{boundary}--\r\n".encode()
        request = Request(
            self.base + path,
            data=body,
            method="POST",
            headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        )
        try:
            with urlopen(request, timeout=10) as response:
                return response.status, response.headers.get("Content-Type"), response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.headers.get("Content-Type"), error.read()

    def test_isolation_returns_the_official_audio(self):
        status, content_type, body = self.upload(
            "/v1/audio-isolation", "audio", "clip.mp3", b"ID3-synthetic-clip"
        )
        self.assertEqual(status, 200)
        self.assertEqual(content_type, "audio/mpeg")
        self.assertEqual(body, b"ID3-isolated-audio")
        path, sent_type, sent_body = self.upstream.uploads[0]
        self.assertEqual(path, "/v1/audio-isolation")
        self.assertIn("multipart/form-data; boundary=testboundary", sent_type)
        self.assertIn(b"ID3-synthetic-clip", sent_body)

    def test_alignment_passes_the_json_result_through(self):
        status, content_type, body = self.upload(
            "/v1/forced-alignment", "file", "clip.mp3", b"ID3-synthetic-clip"
        )
        self.assertEqual(status, 200)
        self.assertEqual(content_type, "application/json")
        self.assertEqual(
            json.loads(body),
            {"characters": [{"text": "a", "start": 0, "end": 0.2}]},
        )

    def test_watermark_check_passes_the_official_verdict_through(self):
        status, content_type, body = self.upload(
            "/v1/content-provenance/watermark",
            "file",
            "clip.mp3",
            b"ID3-synthetic-clip",
        )
        self.assertEqual(status, 200)
        self.assertEqual(content_type, "application/json")
        self.assertEqual(json.loads(body)["is_detected"], True)
        self.assertEqual(json.loads(body)["details"]["model"], "eleven_v4")
        path, sent_type, _sent_body = self.upstream.uploads[0]
        self.assertEqual(path, "/v1/content-provenance/watermark")
        self.assertIn("multipart/form-data; boundary=testboundary", sent_type)

    def test_upstream_validation_errors_reach_the_client_as_400(self):
        self.upstream.isolation_status = 400
        status, _content_type, body = self.upload(
            "/v1/audio-isolation", "audio", "clip.mp3", b"ID3-synthetic-clip"
        )
        self.assertEqual(status, 400)
        self.assertIn("audio_too_short", json.loads(body)["error"]["message"])

    def test_a_non_multipart_body_is_refused_before_the_upstream(self):
        # No body on purpose: the adapter answers 400 before reading it, and a
        # body left in flight would race the socket teardown on Windows.
        request = Request(
            self.base + "/v1/audio-isolation",
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        with self.assertRaises(urllib.error.HTTPError) as raised:
            urlopen(request, timeout=5)
        self.assertEqual(raised.exception.code, 400)
        self.assertEqual(self.upstream.uploads, [])

    def test_a_paused_feature_answers_503_without_calling_the_upstream(self):
        self.app.cfg.paused_features = frozenset({"audio-isolation", "music"})
        status, _content_type, body = self.upload(
            "/v1/audio-isolation", "audio", "clip.mp3", b"ID3-synthetic-clip"
        )
        self.assertEqual(status, 503)
        error = json.loads(body)["error"]
        self.assertEqual(error["code"], "feature_paused")
        self.assertIn("人声分离", error["message"])
        self.assertEqual(self.upstream.uploads, [])
        # Music sub-routes (stream, plan, stem separation) are paused too.
        status, _content_type, body = self.upload(
            "/v1/music/stem-separation", "file", "song.mp3", b"ID3-synthetic-song"
        )
        self.assertEqual(status, 503)
        self.assertIn("音乐生成", json.loads(body)["error"]["message"])
        # Alignment is not pausable and keeps working.
        status, _content_type, _body = self.upload(
            "/v1/forced-alignment", "file", "clip.mp3", b"ID3-synthetic-clip"
        )
        self.assertEqual(status, 200)

    def test_paused_features_are_read_from_the_environment(self):
        with patch.dict(
            os.environ, {"OFFICIAL_PAUSED_FEATURES": "music, audio-isolation,typo"}
        ):
            cfg = mod.Config("127.0.0.1:0")
        self.assertEqual(cfg.paused_features, {"music", "audio-isolation"})


class DeadOpener:
    """An opener that behaves like a stalled upstream: no bytes, ever."""

    def __init__(self, error=None):
        self.error = error or urllib.error.URLError("timed out")
        self.attempts = 0

    def open(self, request, timeout=None):
        self.attempts += 1
        raise self.error


class OfficialReadBreakerTests(unittest.TestCase):
    def setUp(self):
        os.environ["ELEVENLABS_API_KEY"] = "test-key"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self.client = mod.Client(mod.Config("127.0.0.1:0"))

    def tearDown(self):
        for key in ("ELEVENLABS_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def test_two_stalled_reads_open_the_breaker_and_stop_the_socket(self):
        opener = DeadOpener()
        self.client.official_opener = opener
        for _ in range(mod.OFFICIAL_READ_BREAKER_FAILURES):
            with self.assertRaises(mod.OfficialAPIError):
                self.client.official_models()
        self.assertEqual(opener.attempts, mod.OFFICIAL_READ_BREAKER_FAILURES)
        self.assertFalse(self.client.official_read_available())
        with self.assertRaises(mod.OfficialAPIError):
            self.client.official_models()
        # The third call must not touch the network at all.
        self.assertEqual(opener.attempts, mod.OFFICIAL_READ_BREAKER_FAILURES)

    def test_a_real_answer_closes_the_breaker(self):
        opener = DeadOpener()
        self.client.official_opener = opener
        for _ in range(mod.OFFICIAL_READ_BREAKER_FAILURES):
            with self.assertRaises(mod.OfficialAPIError):
                self.client.official_models()
        self.client._official_read_result(True)
        self.assertTrue(self.client.official_read_available())
        # An HTTP error still means the endpoint answered, so it counts as alive.
        self.client.official_opener = DeadOpener(
            urllib.error.HTTPError("http://x", 401, "unauthorized", {}, io.BytesIO(b"{}"))
        )
        with self.assertRaises(mod.OfficialAPIError):
            self.client.official_models()
        self.assertTrue(self.client.official_read_available())

    def test_posts_are_not_blocked_by_an_open_breaker(self):
        opener = DeadOpener()
        self.client.official_opener = opener
        for _ in range(mod.OFFICIAL_READ_BREAKER_FAILURES):
            with self.assertRaises(mod.OfficialAPIError):
                self.client.official_models()
        self.assertFalse(self.client.official_read_available())
        # Synthesis rides POST; it must still reach the opener.
        before = opener.attempts
        with self.assertRaises(mod.OfficialAPIError):
            self.client.official_json_post("/v1/sound-generation", {}, 5)
        self.assertEqual(opener.attempts, before + 1)


class OfficialModelsCacheTests(unittest.TestCase):
    def setUp(self):
        os.environ["ELEVENLABS_API_KEY"] = "test-key"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self.server = mod.Server(mod.Config("127.0.0.1:0"))

    def tearDown(self):
        for key in ("ELEVENLABS_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def test_a_failed_listing_is_negative_cached_instead_of_retried(self):
        calls = []

        def broken():
            calls.append(1)
            raise mod.OfficialAPIError()

        self.server.client.official_models = broken
        self.assertEqual(self.server.official_models(), frozenset())
        self.assertEqual(self.server.official_models(), frozenset())
        self.assertEqual(len(calls), 1)

    def test_the_last_good_listing_survives_a_later_failure(self):
        self.server.client.official_models = lambda: frozenset({"eleven_v4"})
        self.assertEqual(self.server.official_models(), frozenset({"eleven_v4"}))
        self.server.official_models_at = 0.0
        self.server.client.official_models = lambda: (_ for _ in ()).throw(
            mod.OfficialAPIError()
        )
        self.assertEqual(self.server.official_models(), frozenset({"eleven_v4"}))


class OfficialEffectsCatalogCacheTests(unittest.TestCase):
    def setUp(self):
        os.environ["ELEVENLABS_API_KEY"] = "test-key"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self.server = mod.Server(mod.Config("127.0.0.1:0"))

    def tearDown(self):
        for key in ("ELEVENLABS_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def test_a_failed_catalog_is_negative_cached_instead_of_retried(self):
        calls = []

        def broken():
            calls.append(1)
            raise mod.OfficialAPIError()

        self.server.client.official_audio_effects_catalog = broken
        self.assertEqual(self.server.official_audio_effects_catalog(), {})
        self.assertEqual(self.server.official_audio_effects_catalog(), {})
        self.assertEqual(len(calls), 1)

    def test_the_last_good_catalog_survives_a_later_failure(self):
        good = {"filter_presets": [{"id": "phone", "name": "Phone", "description": ""}]}
        self.server.client.official_audio_effects_catalog = lambda: good
        self.assertEqual(self.server.official_audio_effects_catalog(), good)
        self.server.official_effects_at = 0.0
        self.server.client.official_audio_effects_catalog = lambda: (
            _ for _ in ()
        ).throw(mod.OfficialAPIError())
        self.assertEqual(self.server.official_audio_effects_catalog(), good)


class AudioEffectsTests(unittest.TestCase):
    def setUp(self):
        for name in (
            "ELEVENLABS_API_KEY",
            "ELEVENLABS_API_KEY_FILE",
            "ELEVENLABS_API_KEYS_FILE",
        ):
            os.environ.pop(name, None)
        os.environ["ELEVENLABS_API_KEYS"] = "key-a"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self.server = mod.Server(mod.Config("127.0.0.1:0"))
        self.client = self.server.client

    def tearDown(self):
        for name in ("ELEVENLABS_API_KEYS", "VIBI_CACHE_DIR"):
            os.environ.pop(name, None)

    def test_speech_forwards_the_audio_effects_spec(self):
        opener = RuledOpener(
            {
                ("key-a", "POST", "/v1/text-to-speech/voice-1"): (
                    b"ID3-audio",
                    "audio/mpeg",
                )
            }
        )
        self.client.official_opener = opener
        audio = self.client.official_speech(
            "eleven_v4",
            "voice-1",
            "hi",
            None,
            None,
            None,
            None,
            {"environment_id": "hall", "send_level": 0.5, "pan": -0.5},
        )
        self.assertEqual(audio, b"ID3-audio")
        body = json.loads(opener.calls[0][3])
        self.assertEqual(
            body["audio_effects"],
            {"environment_id": "hall", "send_level": 0.5, "pan": -0.5},
        )

    def test_effects_split_the_official_cache_key(self):
        base = ("eleven_v4", "voice-1", "hi", {}, None, "rev", "", "")
        plain = self.server._official_cache_key(*base)
        with_effects = self.server._official_cache_key(
            *base[:-1] + ('{"environment_id":"hall"}',)
        )
        self.assertNotEqual(plain, with_effects)
        self.assertEqual(
            self.server._official_cache_key(*base),
            self.server._official_cache_key(*base),
        )


class OfficialVoiceIndexCacheTests(unittest.TestCase):
    def setUp(self):
        self.cache_dir = tempfile.mkdtemp()
        os.environ["ELEVENLABS_API_KEY"] = "test-key"
        os.environ["VIBI_CACHE_DIR"] = self.cache_dir

    def tearDown(self):
        for key in ("ELEVENLABS_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def test_the_listing_is_restored_after_a_restart(self):
        server = mod.Server(mod.Config("127.0.0.1:0"))
        server._store_official_voice_index({"voice-1": {"voice_id": "voice-1", "name": "A"}})
        restarted = mod.Server(mod.Config("127.0.0.1:0"))
        self.assertEqual(restarted.official_voice_index["voice-1"]["name"], "A")

    def test_a_stale_file_is_ignored(self):
        server = mod.Server(mod.Config("127.0.0.1:0"))
        path = server._official_voice_index_path()
        path.write_text(
            json.dumps(
                {
                    "saved_at": 0,
                    "voices": {"voice-1": {"voice_id": "voice-1"}},
                    "holders": {"voice-1": ["abc"]},
                }
            ),
            "utf-8",
        )
        restarted = mod.Server(mod.Config("127.0.0.1:0"))
        self.assertEqual(restarted.official_voice_index, {})
        self.assertIsNone(restarted.client.official_voice_holders_of("voice-1"))

    def test_the_holder_map_survives_a_restart(self):
        server = mod.Server(mod.Config("127.0.0.1:0"))
        server.client.remember_official_voice_holder("voice-1", "test-key")
        server._store_official_voice_index(
            {"voice-1": {"voice_id": "voice-1", "name": "A"}}
        )
        restarted = mod.Server(mod.Config("127.0.0.1:0"))
        self.assertEqual(
            restarted.client.official_voice_holders_of("voice-1"),
            frozenset({restarted.client.official_key_id("test-key")}),
        )


class V3StabilityTests(unittest.TestCase):
    def test_v3_snaps_to_the_nearest_supported_step(self):
        self.assertEqual(mod.snap_v3_stability("eleven_v3", {"stability": 0.7}), {"stability": 0.5})
        self.assertEqual(mod.snap_v3_stability("eleven_v3", {"stability": 0.9}), {"stability": 1.0})
        self.assertEqual(mod.snap_v3_stability("eleven_v3", {"stability": 0.2}), {"stability": 0.0})

    def test_supported_values_and_other_models_are_untouched(self):
        settings = {"stability": 0.5, "speed": 1.0}
        self.assertIs(mod.snap_v3_stability("eleven_v3", settings), settings)
        other = {"stability": 0.7}
        self.assertIs(mod.snap_v3_stability("eleven_v4", other), other)


class FakeResponse:
    def __init__(self, payload, content_type="application/json"):
        self.payload = payload
        self.headers = {"Content-Type": content_type}
        self.status = 200

    def read(self, size=-1):
        return self.payload

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False


class PooledOpener:
    """An opener that answers per API key, so pool routing is observable."""

    def __init__(self, answers):
        self.answers = answers
        self.used = []
        self.urls = []

    def open(self, request, timeout=None):
        key = next(
            value
            for name, value in request.headers.items()
            if name.lower() == "xi-api-key"
        )
        self.used.append(key)
        self.urls.append(request.full_url)
        answer = self.answers[key]
        if isinstance(answer, list):
            answer = answer.pop(0) if len(answer) > 1 else answer[0]
        if isinstance(answer, int):
            raise urllib.error.HTTPError(
                request.full_url, answer, "refused", {}, io.BytesIO(b"{}")
            )
        if isinstance(answer, tuple):
            payload, content_type = answer
            return FakeResponse(payload, content_type)
        return FakeResponse(answer)


class VoiceAccessDeniedOpener:
    """Every account refuses a flagged voice with a voice-scoped 401."""

    def __init__(self, answers=None):
        self.body = json.dumps(
            {
                "detail": {
                    "type": "authorization_error",
                    "code": "voice_access_denied",
                    "message": "This voice requires verification. Please verify your voice to continue.",
                    "status": "detected_captcha_voice",
                }
            }
        ).encode()
        self.answers = answers or {}
        self.used = []

    def open(self, request, timeout=None):
        key = next(
            value
            for name, value in request.headers.items()
            if name.lower() == "xi-api-key"
        )
        self.used.append(key)
        status = self.answers.get(key, 401)
        raise urllib.error.HTTPError(
            request.full_url, status, "denied", {}, io.BytesIO(self.body)
        )


class VoiceNotFoundOpener:
    """Every account answers voice_not_found, as they do for another's clone."""

    def __init__(self):
        self.used = []

    def open(self, request, timeout=None):
        key = next(
            value
            for name, value in request.headers.items()
            if name.lower() == "xi-api-key"
        )
        self.used.append(key)
        raise urllib.error.HTTPError(
            request.full_url,
            404,
            "not found",
            {},
            io.BytesIO(b'{"detail": {"status": "voice_not_found"}}'),
        )


class OfficialKeyPoolTests(unittest.TestCase):
    def setUp(self):
        for name in ("ELEVENLABS_API_KEY", "ELEVENLABS_API_KEY_FILE", "ELEVENLABS_API_KEYS_FILE"):
            os.environ.pop(name, None)
        os.environ["ELEVENLABS_API_KEYS"] = "key-a,key-b"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self.cfg = mod.Config("127.0.0.1:0")
        self.client = mod.Client(self.cfg)

    def tearDown(self):
        for name in ("ELEVENLABS_API_KEYS", "VIBI_CACHE_DIR"):
            os.environ.pop(name, None)

    def test_the_pool_round_robins(self):
        self.assertEqual(self.cfg.official_keys, ("key-a", "key-b"))
        self.assertEqual(
            [self.client.pick_official_key() for _ in range(4)],
            ["key-a", "key-b", "key-a", "key-b"],
        )

    def test_a_pool_with_every_account_out_of_service_is_in_maintenance(self):
        self.client.official_keys = ()
        with self.assertRaises(mod.OfficialMaintenance):
            self.client.pick_official_key()
        self.client.official_keys = ("key-a",)
        self.client.official_blocked = {self.client.official_key_id("key-a"): mod.time.time() + 60}
        with self.assertRaises(mod.OfficialAPIError) as caught:
            self.client.pick_official_key()
        self.assertNotIsInstance(caught.exception, mod.OfficialMaintenance)

    def test_a_refused_key_rests_and_the_next_one_serves(self):
        opener = PooledOpener({"key-a": 401, "key-b": b'{"ok": 1}'})
        self.client.official_opener = opener
        self.assertEqual(self.client._official_json("GET", "/v1/user"), {"ok": 1})
        self.assertEqual(opener.used, ["key-a", "key-b"])
        self.assertEqual(self.client.official_keys_available(), ["key-b"])

    def test_a_workspace_permission_refusal_does_not_rest_the_account(self):
        opener = PooledOpener({"key-a": 403, "key-b": 403})
        self.client.official_opener = opener
        with self.assertRaises(mod.OfficialAPIError) as raised:
            self.client.official_workspace_invite("member@example.com", key="key-a")
        self.assertEqual(raised.exception.status, 403)
        self.assertEqual(self.client.official_keys_available(), ["key-a", "key-b"])

    def test_a_voice_that_lives_on_the_other_account_does_not_rest_the_key(self):
        opener = PooledOpener(
            {"key-a": 404, "key-b": b'{"voice_id": "voice-1", "name": "Mine"}'}
        )
        self.client.official_opener = opener
        voice = self.client.official_voice("voice-1")
        self.assertEqual(voice["voice_id"], "voice-1")
        self.assertEqual(opener.used, ["key-a", "key-b"])
        self.assertEqual(self.client.official_keys_available(), ["key-a", "key-b"])

    def test_a_flagged_voice_does_not_rest_the_pool(self):
        # ElevenLabs marks some clones "requires verification" with a 401.
        # The key is healthy and every other voice still works, so the pool
        # must neither rest an account nor report an account-auth failure.
        opener = VoiceAccessDeniedOpener()
        self.client.official_opener = opener
        with self.assertRaises(mod.OfficialAPIError) as raised:
            self.client.official_speech("eleven_v3", "flagged-voice", "你好")
        self.assertEqual(raised.exception.status, 401)
        self.assertTrue(
            mod.is_voice_access_denied_detail(raised.exception.detail)
        )
        self.assertEqual(opener.used, ["key-a", "key-b"])
        self.assertEqual(self.client.official_keys_available(), ["key-a", "key-b"])

    def test_the_verification_reason_survives_the_later_voice_not_found(self):
        # The owner account says "requires verification"; the other account
        # only knows voice_not_found. The user still needs the first answer.
        opener = VoiceAccessDeniedOpener()
        opener.answers = {"key-a": 401, "key-b": 404}
        self.client.official_opener = opener
        with self.assertRaises(mod.OfficialAPIError) as raised:
            self.client.official_speech("eleven_v3", "flagged-voice", "你好")
        self.assertEqual(raised.exception.status, 401)
        self.assertIn("verification", raised.exception.detail)

    def test_a_refused_voice_is_flagged_until_a_later_success(self):
        self.client.official_opener = VoiceAccessDeniedOpener()
        with self.assertRaises(mod.OfficialAPIError):
            self.client.official_speech("eleven_v3", "flagged-voice", "你好")
        self.assertIn("flagged-voice", self.client.voice_verification_flags())

        self.client.official_opener = PooledOpener(
            {
                "key-a": (b"ID3-audio", "audio/mpeg"),
                "key-b": (b"ID3-audio", "audio/mpeg"),
            }
        )
        self.client.official_speech("eleven_v3", "flagged-voice", "你好")
        self.assertNotIn("flagged-voice", self.client.voice_verification_flags())

    def test_a_busy_account_hands_the_call_to_the_other_without_resting(self):
        opener = PooledOpener({"key-a": 429, "key-b": b'{"ok": 1}'})
        self.client.official_opener = opener
        self.assertEqual(self.client._official_json("GET", "/v1/user"), {"ok": 1})
        self.assertEqual(opener.used, ["key-a", "key-b"])
        self.assertEqual(self.client.official_keys_available(), ["key-a", "key-b"])

    def test_a_resting_account_reads_as_recovering_not_missing(self):
        self.client.remember_official_voice_key("clone-1", "key-a")
        self.client.block_official_key("key-a")
        self.client.official_opener = VoiceNotFoundOpener()
        with self.assertRaises(mod.OfficialVoiceAccountResting):
            self.client.official_speech("eleven_v3", "clone-1", "你好")

    def test_a_missing_voice_without_a_resting_account_still_reads_as_missing(self):
        self.client.official_opener = VoiceNotFoundOpener()
        with self.assertRaises(mod.OfficialAPIError) as raised:
            self.client.official_speech("eleven_v3", "gone-1", "你好")
        self.assertEqual(raised.exception.status, 404)

    def test_when_every_account_is_resting_the_caller_is_told_to_wait(self):
        self.client.block_official_key("key-a")
        self.client.block_official_key("key-b")
        with self.assertRaises(mod.OfficialVoiceAccountResting):
            self.client.official_speech("eleven_v3", "any-voice", "你好")

    def test_affinity_says_whether_the_voice_account_is_resting(self):
        self.assertFalse(self.client.official_voice_account_resting("clone-1"))
        self.client.remember_official_voice_key("clone-1", "key-a")
        self.assertFalse(self.client.official_voice_account_resting("clone-1"))
        self.client.block_official_key("key-a")
        self.assertTrue(self.client.official_voice_account_resting("clone-1"))
        self.assertFalse(self.client.official_voice_account_resting("gone-1"))

    def test_voice_not_found_details_are_recognised(self):
        for detail in (
            "voice_not_found",
            "Voice Not Found",
            "voice was not found.",
            "A voice with the voice_id syntheticvoiceid was not found.",
            "A voice for the voice_id syntheticvoiceid was not found.",
        ):
            with self.subTest(detail=detail):
                self.assertTrue(mod.is_voice_not_found_detail(detail))
        for detail in ("", "resource not found", "voice service was not found"):
            with self.subTest(detail=detail):
                self.assertFalse(mod.is_voice_not_found_detail(detail))

    def test_voice_access_denied_details_are_recognised(self):
        for detail in (
            "This voice requires verification. Please verify your voice to continue.",
            '{"type": "authorization_error", "code": "voice_access_denied"}',
            "detected_captcha_voice",
        ):
            with self.subTest(detail=detail):
                self.assertTrue(mod.is_voice_access_denied_detail(detail))
        for detail in ("", "voice_not_found", "invalid_api_key"):
            with self.subTest(detail=detail):
                self.assertFalse(mod.is_voice_access_denied_detail(detail))

    def test_when_every_account_is_busy_it_waits_and_tries_once_more(self):
        opener = PooledOpener({"key-a": [429, b'{"ok": 2}'], "key-b": 429})
        self.client.official_opener = opener
        with patch.object(mod, "OFFICIAL_BUSY_RETRY_DELAY", 0):
            self.assertEqual(self.client._official_json("GET", "/v1/user"), {"ok": 2})
        self.assertEqual(len(opener.used), 3)

    def test_a_lasting_overload_is_explained_in_chinese(self):
        self.client.official_opener = PooledOpener({"key-a": 429, "key-b": 429})
        with patch.object(mod, "OFFICIAL_BUSY_RETRY_DELAY", 0):
            with self.assertRaises(mod.OfficialAPIError) as raised:
                self.client._official_json("GET", "/v1/user")
        self.assertEqual(raised.exception.status, 429)
        self.assertIn("官方语音这会儿太忙了", str(raised.exception))
        self.assertIn("语音-第三方", str(raised.exception))
        self.assertNotIn("heavy traffic", str(raised.exception))

    def test_a_voice_renamed_on_the_second_account_keeps_its_first_name(self):
        opener = PooledOpener({
            "key-a": b'{"voices": [{"voice_id": "jamesgao0001", "name": "James Gao - Calm, Friendly and Warm"}]}',
            "key-b": b'{"voices": [{"voice_id": "jamesgao0001", "name": "James "}, {"voice_id": "onlyb0000001", "name": "Only B"}]}',
        })
        self.client.official_opener = opener
        merged = self.client.official_voice_list()
        self.assertEqual(merged["jamesgao0001"]["name"], "James Gao - Calm, Friendly and Warm")
        self.assertEqual(merged["jamesgao0001"]["alt_names"], ["James"])
        self.assertIn("onlyb0000001", merged)

    def test_curated_names_survive_odd_account_names(self):
        self.assertEqual(mod.official_base_name("Adam Li – Deep, Steady and Calm"), "Adam Li")
        self.assertEqual(mod.official_base_name("Evan Zhao - Warm"), "Evan Zhao")
        # Renamed to a bare first name or a different suffix: the curated
        # label is still found when that first word is unambiguous.
        self.assertTrue(mod.official_display_name({"name": "James "}).startswith("James Gao ·"))
        self.assertTrue(mod.official_display_name({"name": "Yun Elegant"}).startswith("Yun ·"))
        self.assertTrue(mod.official_display_name({"name": "Adam Li – Deep"}).startswith("Adam Li ·"))
        self.assertTrue(
            mod.official_display_name({"name": "James ", "alt_names": ["James Gao - Calm"]}).startswith("James Gao ·")
        )
        # "Adam" alone is ambiguous between Adam and Adam Li only by first word;
        # the exact key still wins.
        self.assertTrue(mod.official_display_name({"name": "Adam - Dominant, Firm"}).startswith("Adam ·"))
        self.assertEqual(mod.official_display_name({"name": "Nobody Known"}), "")

    def test_a_404_with_a_single_key_is_still_an_error(self):
        os.environ["ELEVENLABS_API_KEYS"] = "key-a"
        client = mod.Client(mod.Config("127.0.0.1:0"))
        client.official_opener = PooledOpener({"key-a": 404})
        with self.assertRaises(mod.OfficialAPIError) as raised:
            client.official_voice("missing")
        self.assertEqual(raised.exception.status, 404)

    def test_speech_remembers_which_account_owns_the_voice(self):
        opener = PooledOpener(
            {
                "key-a": 404,
                "key-b": (b"ID3-audio", "audio/mpeg"),
            }
        )
        self.client.official_opener = opener
        audio = self.client.official_speech(
            "eleven_v4", "voice-only-on-b", "hi", None, None
        )
        self.assertEqual(audio, b"ID3-audio")
        self.assertEqual(self.client.official_voice_key("voice-only-on-b"), "key-b")
        # The next request for that voice starts on its owner, no 404 first.
        opener.used.clear()
        self.client.official_speech("eleven_v4", "voice-only-on-b", "hi", None, None)
        self.assertEqual(opener.used, ["key-b"])

    def test_a_ranked_pool_starts_on_the_richest_account(self):
        opener = PooledOpener(
            {
                "key-a": (b"ID3-audio", "audio/mpeg"),
                "key-b": (b"ID3-audio", "audio/mpeg"),
            }
        )
        self.client.official_opener = opener
        # key-a is the remembered owner but is out of credit, so the caller's
        # balance ranking must win over affinity.
        self.client.remember_official_voice_key("shared-1", "key-a")
        self.client.official_speech(
            "eleven_v4",
            "shared-1",
            "hi",
            None,
            None,
            None,
            None,
            None,
            order=("key-b", "key-a"),
        )
        self.assertEqual(opener.used, ["key-b"])

    def test_a_mirrored_voice_is_synthesized_under_the_copy_id(self):
        opener = PooledOpener(
            {
                "key-a": (b"ID3-audio", "audio/mpeg"),
                "key-b": (b"ID3-audio", "audio/mpeg"),
            }
        )
        self.client.official_opener = opener
        self.client.remember_official_mirror("site-1", "key-b", "copy-b1")
        self.client.official_speech(
            "eleven_v4",
            "site-1",
            "hi",
            None,
            None,
            None,
            None,
            None,
            order=("key-b", "key-a"),
        )
        # The account that holds a copy answers to its own id, not the site id.
        self.assertEqual(opener.used, ["key-b"])
        self.assertIn("/v1/text-to-speech/copy-b1", opener.urls[0])

    def test_a_voice_listing_keeps_the_accounts_that_hold_a_copy(self):
        self.client.remember_official_mirror("site-1", "key-b", "copy-b1")
        self.client.forget_official_voice_holder("site-1")
        self.client.official_opener = PooledOpener(
            {
                "key-a": b'{"voices": [{"voice_id": "site-1", "name": "Site"}]}',
                "key-b": b'{"voices": [{"voice_id": "copy-b1", "name": "Site"}]}',
            }
        )
        self.client.official_voice_list()
        # The listing knows the copy only under its own id; the registry is
        # what says the site voice is reachable on that account too.
        self.assertEqual(
            self.client.official_voice_holders_of("site-1"),
            frozenset(
                {
                    self.client.official_key_id("key-a"),
                    self.client.official_key_id("key-b"),
                }
            ),
        )

    def test_deleting_a_voice_takes_its_copies_down(self):
        self.client.remember_official_mirror("site-1", "key-b", "copy-b1")
        opener = PooledOpener(
            {
                "key-a": b"{}",
                "key-b": b"{}",
            }
        )
        self.client.official_opener = opener
        self.client.official_voice_delete("site-1")
        deleted = [url.rsplit("/", 1)[-1] for url in opener.urls]
        self.assertEqual(sorted(deleted), ["copy-b1", "copy-b1", "site-1", "site-1"])
        self.assertEqual(self.client.official_mirror_ids(), frozenset())
        self.assertIsNone(self.client.official_voice_holders_of("site-1"))

    def test_the_listing_records_which_accounts_hold_a_voice(self):
        opener = PooledOpener(
            {
                "key-a": b'{"voices": [{"voice_id": "shared-1", "name": "Shared"}, {"voice_id": "onlya000001", "name": "A"}]}',
                "key-b": b'{"voices": [{"voice_id": "shared-1", "name": "Shared"}]}',
            }
        )
        self.client.official_opener = opener
        self.client.official_voice_list()
        key_a = self.client.official_key_id("key-a")
        key_b = self.client.official_key_id("key-b")
        self.assertEqual(
            self.client.official_voice_holders_of("shared-1"), frozenset({key_a, key_b})
        )
        self.assertEqual(
            self.client.official_voice_holders_of("onlya000001"), frozenset({key_a})
        )
        self.assertIsNone(self.client.official_voice_holders_of("never-seen"))

    def test_a_partial_listing_keeps_the_holder_map_it_could_not_refresh(self):
        self.client.remember_official_voice_holder("voice-1", "key-a")
        self.client.remember_official_voice_holder("voice-1", "key-b")
        opener = PooledOpener(
            {
                "key-a": b'{"voices": [{"voice_id": "voice-1", "name": "One"}]}',
                "key-b": 500,
            }
        )
        self.client.official_opener = opener
        self.client.official_voice_list()
        # An account that did not answer is not an account that lost its
        # voices, so the two-account map must survive the one-account listing.
        self.assertEqual(
            self.client.official_voice_holders_of("voice-1"),
            frozenset(
                {
                    self.client.official_key_id("key-a"),
                    self.client.official_key_id("key-b"),
                }
            ),
        )


class OfficialCreditPoolTests(unittest.TestCase):
    def setUp(self):
        for name in ("ELEVENLABS_API_KEY", "ELEVENLABS_API_KEY_FILE", "ELEVENLABS_API_KEYS_FILE"):
            os.environ.pop(name, None)
        os.environ["ELEVENLABS_API_KEYS"] = "key-a,key-b"
        os.environ["ELEVENLABS_CREDIT_RESERVE"] = "0"
        os.environ.pop("ELEVENLABS_ALLOW_UNVERIFIED_QUOTA", None)
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self.server = mod.Server(mod.Config("127.0.0.1:0"))

    def tearDown(self):
        for name in (
            "ELEVENLABS_API_KEYS",
            "ELEVENLABS_CREDIT_RESERVE",
            "ELEVENLABS_ALLOW_UNVERIFIED_QUOTA",
            "VIBI_CACHE_DIR",
        ):
            os.environ.pop(name, None)

    def test_the_account_with_the_most_headroom_serves(self):
        balances = {
            "key-a": {"used": 900, "limit": 1000},
            "key-b": {"used": 100, "limit": 1000},
        }
        self.server.official_account = lambda key=None: balances.get(key)
        self.assertEqual(self.server.official_credit_check(10), "key-b")

    def test_an_unreadable_account_is_skipped_not_fatal(self):
        balances = {"key-a": None, "key-b": {"used": 0, "limit": 1000}}
        self.server.official_account = lambda key=None: balances.get(key)
        self.assertEqual(self.server.official_credit_check(10), "key-b")

    def test_fail_closed_when_no_account_can_be_read(self):
        self.server.official_account = lambda key=None: None
        with self.assertRaises(mod.OfficialQuotaError):
            self.server.official_credit_check(10)

    def test_the_operator_can_let_the_upstream_enforce_the_limit(self):
        self.server.official_account = lambda key=None: None
        self.server.cfg.official_allow_unverified_quota = True
        self.assertIn(self.server.official_credit_check(10), ("key-a", "key-b"))

    def _hold(self, voice: str, *keys: str) -> None:
        for key in keys:
            self.server.client.remember_official_voice_holder(voice, key)

    def _balances(self, balances: dict) -> None:
        self.server.official_account = lambda key=None: balances.get(key)

    def test_a_voice_on_both_accounts_follows_the_balance(self):
        self._hold("shared-1", "key-a", "key-b")
        self._balances(
            {
                "key-a": {"used": 900, "limit": 1000},
                "key-b": {"used": 100, "limit": 1000},
            }
        )
        self.assertEqual(
            self.server.official_budget_check(10, "shared-1"), ["key-b", "key-a"]
        )

    def test_a_voice_on_one_account_is_planned_only_there(self):
        self._hold("only-a", "key-a")
        self._balances(
            {
                "key-a": {"used": 900, "limit": 1000},
                "key-b": {"used": 0, "limit": 1000},
            }
        )
        # key-b has the credit but not the voice, so it is not a candidate.
        self.assertEqual(
            self.server.official_budget_check(10, "only-a"), ["key-a"]
        )

    def test_an_unknown_voice_keeps_the_whole_pool(self):
        self._balances(
            {
                "key-a": {"used": 0, "limit": 1000},
                "key-b": {"used": 0, "limit": 1000},
            }
        )
        self.assertEqual(
            self.server.official_budget_check(10, "never-seen"), ["key-a", "key-b"]
        )

    def test_a_voice_nobody_holding_it_can_afford_is_refused(self):
        self._hold("only-a", "key-a")
        self._balances(
            {
                "key-a": {"used": 999, "limit": 1000},
                "key-b": {"used": 0, "limit": 1000},
            }
        )
        with self.assertRaises(mod.OfficialQuotaError):
            self.server.official_budget_check(10, "only-a")

    def test_a_voice_whose_account_is_resting_is_not_reported_as_out_of_credit(self):
        self._hold("only-a", "key-a")
        self.server.client.block_official_key("key-a")
        self._balances({k: {"used": 0, "limit": 1000} for k in ("key-a", "key-b")})
        with self.assertRaises(mod.OfficialVoiceAccountResting):
            self.server.official_budget_check(10, "only-a")

    def test_a_new_clone_lands_on_the_richest_account_with_room(self):
        self.server.client.official_voice_slots = lambda key: {
            "key-a": (10, 30),
            "key-b": (25, 30),
        }[key]
        self._balances(
            {
                "key-a": {"used": 100, "limit": 1000},
                "key-b": {"used": 800, "limit": 1000},
            }
        )
        self.assertEqual(self.server.official_clone_key(), "key-a")

    def test_a_clone_skips_only_a_full_account(self):
        self._balances(
            {
                "key-a": {"used": 100, "limit": 1000},
                "key-b": {"used": 900, "limit": 1000},
            }
        )
        slots = {"key-a": (30, 30), "key-b": (10, 30)}
        self.server.client.official_voice_slots = lambda key: slots[key]
        self.assertEqual(self.server.official_clone_key(), "key-b")
        # The library reserve does not hold clones back: one free slot is enough.
        slots["key-a"] = (29, 30)
        self.assertEqual(self.server.official_clone_key(), "key-a")


class OfficialMirrorTests(unittest.TestCase):
    def setUp(self):
        for name in ("ELEVENLABS_API_KEY", "ELEVENLABS_API_KEY_FILE", "ELEVENLABS_API_KEYS_FILE"):
            os.environ.pop(name, None)
        os.environ["ELEVENLABS_API_KEYS"] = "key-a,key-b"
        os.environ["ELEVENLABS_CREDIT_RESERVE"] = "0"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self.clone_dir = tempfile.mkdtemp()
        os.environ["OFFICIAL_CLONE_DIR"] = self.clone_dir
        self.server = mod.Server(mod.Config("127.0.0.1:0"))
        self.client = self.server.client
        self.index = {
            "site-1": {"voice_id": "site-1", "name": "Site", "category": "cloned"},
            "site-2": {"voice_id": "site-2", "name": "Premade", "category": "premade"},
        }
        self.server.official_voice_map = lambda: (self.index, None)
        self.server.official_account = lambda key=None: {"used": 100, "limit": 1000}
        self.client.official_voice_slots = lambda key: (10, 30)
        self.subscription = {
            "voice_slots_used": 10,
            "voice_limit": 30,
            "voice_add_edit_counter": 2,
            "max_voice_add_edits": 95,
        }
        self.client.official_subscription = lambda key=None, key_only=False: dict(
            self.subscription
        )
        self.client.remember_official_voice_holder("site-1", "key-a")

    def tearDown(self):
        for name in (
            "ELEVENLABS_API_KEYS",
            "ELEVENLABS_CREDIT_RESERVE",
            "VIBI_CACHE_DIR",
            "OFFICIAL_CLONE_DIR",
        ):
            os.environ.pop(name, None)

    def key_id(self, key: str) -> str:
        return self.client.official_key_id(key)

    @staticmethod
    def _quota(slots_used: int, edits_used: int) -> dict:
        return {
            "voice_slots_used": slots_used,
            "voice_limit": 30,
            "voice_add_edit_counter": edits_used,
            "max_voice_add_edits": 95,
        }

    def test_the_report_lists_a_voice_that_only_one_account_holds(self):
        report = self.server.official_mirror_report()
        self.assertEqual(
            [voice["voice_id"] for voice in report["voices"]], ["site-1"]
        )
        voice = report["voices"][0]
        self.assertEqual(voice["holder"], self.key_id("key-a")[:8])
        self.assertTrue(voice["mirrorable"])
        self.assertEqual(voice["mirrored"], [])
        self.assertEqual(
            {account["key_id"]: account["remaining"] for account in report["accounts"]},
            {self.key_id("key-a")[:8]: 900, self.key_id("key-b")[:8]: 900},
        )

    def test_a_mirrored_voice_stays_in_the_report_until_the_copy_is_removed(self):
        self.client.remember_official_mirror("site-1", "key-b", "copy-b1")
        report = self.server.official_mirror_report()
        # The copy puts the site id on key-b, but the original still lives on
        # key-a, so the row must keep its mirror state instead of vanishing.
        self.assertEqual(
            [voice["voice_id"] for voice in report["voices"]], ["site-1"]
        )
        self.assertEqual(
            report["voices"][0]["mirrored"], [self.key_id("key-b")[:8]]
        )

    def test_creating_a_mirror_maps_the_site_id_to_the_copy(self):
        added = {}

        def add(name, samples, key=None):
            added["name"] = name
            added["samples"] = samples
            added["key"] = key
            return "copy-b1"

        self.client.official_voice_add = add
        self.server._official_mirror_samples = lambda voice_id, source_keys: (
            "Site",
            [("take.mp3", "audio/mpeg", b"ID3-take")],
        )
        result = self.server.official_mirror_create("site-1")
        self.assertEqual(
            result,
            {
                "voice_id": "site-1",
                "mirrored": True,
                "mirror_voice_id": "copy-b1",
                "key_id": self.key_id("key-b")[:8],
                "voiceprint": {
                    "status": "unchecked",
                    "reason": "voiceprint is not configured",
                },
            },
        )
        self.assertEqual(added["key"], "key-b")
        self.assertEqual(added["samples"], [("take.mp3", "audio/mpeg", b"ID3-take")])
        self.assertEqual(self.client.official_voice_for("key-b", "site-1"), "copy-b1")
        self.assertEqual(
            self.client.official_voice_holders_of("site-1"),
            frozenset({self.key_id("key-a"), self.key_id("key-b")}),
        )
        with open(self.server._official_mirror_path(), encoding="utf-8") as stream:
            saved = json.load(stream)
        self.assertEqual(
            saved["mirrors"],
            {"site-1": {self.key_id("key-b"): "copy-b1"}},
        )

    def test_mirrors_survive_a_restart(self):
        self.client.official_voice_add = lambda name, samples, key=None: "copy-b1"
        self.server._official_mirror_samples = lambda voice_id, source_keys: (
            "Site",
            [("take.mp3", "audio/mpeg", b"ID3-take")],
        )
        self.server.official_mirror_create("site-1")
        again = mod.Server(mod.Config("127.0.0.1:0"))
        self.assertEqual(again.client.official_voice_for("key-b", "site-1"), "copy-b1")
        self.assertIn(
            again.client.official_key_id("key-b"),
            again.client.official_voice_holders_of("site-1"),
        )

    def test_creating_again_reports_the_existing_copy_without_claiming_a_new_one(self):
        self.client.remember_official_mirror("site-1", "key-b", "copy-b1")
        self.server._official_mirror_samples = Mock(
            side_effect=AssertionError("must not rebuild an existing copy")
        )
        result = self.server.official_mirror_create("site-1")
        self.assertEqual(result["mirrored"], False)
        self.assertEqual(result["reason"], "另一个可用账号都已有副本")

    def test_an_account_without_a_free_slot_cannot_take_a_copy(self):
        self.client.official_voice_slots = lambda key: (27, 30)
        self.server._official_mirror_samples = Mock(
            side_effect=AssertionError("must not upload without a slot")
        )
        result = self.server.official_mirror_create("site-1")
        self.assertEqual(
            result,
            {
                "voice_id": "site-1",
                "mirrored": False,
                "reason": "另一个账号没有空闲音色位",
            },
        )

    def test_removing_a_mirror_deletes_the_copy_and_restores_one_holder(self):
        self.client.remember_official_mirror("site-1", "key-b", "copy-b1")
        deleted = []
        self.client.official_voice_delete = lambda voice_id: (
            deleted.append(voice_id) or {"removed": True}
        )
        result = self.server.official_mirror_remove("site-1")
        self.assertEqual(result, {"voice_id": "site-1", "removed": [self.key_id("key-b")[:8]]})
        self.assertEqual(deleted, ["copy-b1"])
        self.assertEqual(self.client.official_mirror_snapshot(), {})
        self.assertEqual(
            self.client.official_voice_holders_of("site-1"),
            frozenset({self.key_id("key-a")}),
        )

    def start_adapter(self):
        adapter = mod.AppServer(("127.0.0.1", 0), self.server)
        thread = threading.Thread(
            target=lambda: adapter.serve_forever(poll_interval=0.01), daemon=True
        )
        thread.start()
        self.addCleanup(adapter.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(adapter.shutdown)
        return f"http://127.0.0.1:{adapter.server_port}"

    def request(self, base, method, path, payload=None):
        data = None if payload is None else json.dumps(payload).encode()
        headers = {"Content-Type": "application/json"} if data is not None else {}
        request = Request(base + path, data=data, method=method, headers=headers)
        try:
            with urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def test_a_failed_listing_is_exposed_instead_of_an_empty_report(self):
        self.server.official_voice_map = lambda: ({}, 503)
        report = self.server.official_mirror_report()
        self.assertEqual(report["voices"], [])
        self.assertEqual(report["official_error"], "503")
        self.assertEqual(
            {account["key_id"] for account in report["accounts"]},
            {self.key_id("key-a")[:8], self.key_id("key-b")[:8]},
        )

    def test_a_working_listing_reports_no_error(self):
        self.assertEqual(self.server.official_mirror_report()["official_error"], "")

    def test_a_copy_is_refused_before_any_upload_when_the_target_has_no_slot(self):
        added = Mock(side_effect=AssertionError("must not upload without an edit"))
        self.client.official_voice_add = added
        # The slot cache says there is room, but the account itself is full:
        # the last word belongs to the account, and it arrives before upload.
        self.subscription["voice_slots_used"] = 30
        with self.assertRaises(mod.OfficialCloneError) as caught:
            self.server.official_mirror_create("site-1")
        self.assertEqual((caught.exception.status, caught.exception.code), (409, "slots_full"))
        added.assert_not_called()

    def test_the_admission_reads_the_account_the_copy_will_land_on(self):
        quotas = {
            "key-a": self._quota(slots_used=10, edits_used=95),
            "key-b": self._quota(slots_used=10, edits_used=2),
        }
        self.client.official_subscription = lambda key=None, key_only=False: dict(
            quotas[key or "key-a"]
        )
        added = []
        self.client.official_voice_add = (
            lambda name, samples, key=None: added.append(key) or "copy-b1"
        )
        self.server._official_mirror_samples = lambda voice_id, source_keys: (
            "Site",
            [("take.mp3", "audio/mpeg", b"ID3-take")],
        )
        # The account holding the voice is out of creates; the target has
        # room, so the copy must go out instead of being refused for the
        # holder's exhausted counter.
        result = self.server.official_mirror_create("site-1")
        self.assertTrue(result["mirrored"])
        self.assertEqual(added, ["key-b"])

    def test_a_target_out_of_creates_is_refused_before_any_upload(self):
        quotas = {
            "key-a": self._quota(slots_used=10, edits_used=2),
            "key-b": self._quota(slots_used=10, edits_used=95),
        }
        self.client.official_subscription = lambda key=None, key_only=False: dict(
            quotas[key or "key-a"]
        )
        added = Mock(side_effect=AssertionError("must not upload without an edit"))
        self.client.official_voice_add = added
        with self.assertRaises(mod.OfficialCloneError) as caught:
            self.server.official_mirror_create("site-1")
        self.assertEqual(
            (caught.exception.status, caught.exception.code), (429, "edits_exhausted")
        )
        added.assert_not_called()

    def test_an_unreadable_admission_does_not_block_a_rebuild_from_kept_takes(self):
        self.client.official_subscription = Mock(side_effect=mod.OfficialAPIError(503))
        added = []
        self.client.official_voice_add = (
            lambda name, samples, key=None: added.append(key) or "copy-b1"
        )
        self.server._official_mirror_samples = lambda voice_id, source_keys: (
            "Site",
            [("take.mp3", "audio/mpeg", b"ID3-take")],
        )
        result = self.server.official_mirror_create("site-1")
        self.assertTrue(result["mirrored"])
        self.assertEqual(added, ["key-b"])

    def test_the_http_route_surfaces_the_clone_admission_refusal(self):
        base = self.start_adapter()
        added = Mock(side_effect=AssertionError("must not upload without an edit"))
        self.client.official_voice_add = added
        self.subscription["voice_add_edit_counter"] = 95
        status, payload = self.request(
            base, "POST", "/v1/official-voices/mirrors", {"voice_id": "site-1"}
        )
        # The machine code travels next to the sentence so a gateway can
        # branch on it; the status is the refusal, not a transport failure.
        self.assertEqual((status, payload["error"]["code"]), (429, "edits_exhausted"))
        added.assert_not_called()

    def test_the_mirror_routes_dispatch_create_report_and_remove(self):
        base = self.start_adapter()
        added = []

        def add(name, samples, key=None):
            added.append((name, samples, key))
            return "copy-b1"

        self.client.official_voice_add = add
        self.server._official_mirror_samples = lambda voice_id, source_keys: (
            "Site",
            [("take.mp3", "audio/mpeg", b"ID3-take")],
        )
        status, payload = self.request(
            base, "POST", "/v1/official-voices/mirrors", {"voice_id": "site-1"}
        )
        self.assertEqual(
            (status, payload["mirror_voice_id"], payload["key_id"]),
            (200, "copy-b1", self.key_id("key-b")[:8]),
        )
        self.assertEqual(added, [("Site", [("take.mp3", "audio/mpeg", b"ID3-take")], "key-b")])

        status, payload = self.request(base, "GET", "/v1/official-voices/mirrors")
        self.assertEqual(status, 200)
        self.assertEqual(payload["official_error"], "")
        self.assertEqual([voice["voice_id"] for voice in payload["voices"]], ["site-1"])

        # A method the path does not accept, and a voice id that never reaches
        # the app, are both refused by the route itself.
        status, _ = self.request(base, "DELETE", "/v1/official-voices/mirrors")
        self.assertEqual(status, 404)
        for body in ({"voice_id": "../etc"}, {}):
            status, _ = self.request(base, "POST", "/v1/official-voices/mirrors", body)
            self.assertEqual(status, 400)
        self.assertEqual(len(added), 1)

        self.client.official_voice_delete = lambda voice_id: {"removed": True}
        status, payload = self.request(
            base, "DELETE", "/v1/official-voices/mirrors/remove", {"voice_id": "site-1"}
        )
        self.assertEqual((status, payload["voice_id"]), (200, "site-1"))
        self.assertEqual(payload["removed"], [self.key_id("key-b")[:8]])

    def test_kept_takes_rebuild_the_copy_without_any_upstream_call(self):
        directory = os.path.join(self.clone_dir, "site-1")
        os.makedirs(os.path.join(directory, "samples"))
        for name, data in (("take-1.mp3", b"ID3-one"), ("take-2.mp3", b"ID3-two")):
            with open(os.path.join(directory, "samples", name), "wb") as stream:
                stream.write(data)
        meta = {
            "name": "我的声音",
            "samples": [
                {"file": "take-1.mp3", "filename": "录音1.mp3", "content_type": "audio/mpeg"},
                {"file": "take-2.mp3", "filename": "录音2.mp3", "content_type": "audio/mpeg"},
            ],
        }
        with open(os.path.join(directory, "meta.json"), "w", encoding="utf-8") as stream:
            json.dump(meta, stream)
        self.client.official_voice = Mock(
            side_effect=AssertionError("kept takes need no upstream read")
        )
        name, samples = self.server._official_mirror_samples("site-1", ["key-a"])
        self.assertEqual(name, "我的声音")
        self.assertEqual(
            samples,
            [
                ("录音1.mp3", "audio/mpeg", b"ID3-one"),
                ("录音2.mp3", "audio/mpeg", b"ID3-two"),
            ],
        )

    def test_a_voice_without_kept_takes_downloads_the_upstream_samples(self):
        opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/voices/site-1"): {
                    "voice_id": "site-1",
                    "name": "上游音色",
                    "samples": [
                        {
                            "sample_id": "sample-1",
                            "file_name": "upstream.mp3",
                            "mime_type": "audio/mpeg",
                        }
                    ],
                }
            }
        )
        self.client.official_opener = opener
        download = Mock(return_value=b"ID3-upstream")
        self.client.official_sample_audio = download
        name, samples = self.server._official_mirror_samples("site-1", ["key-a"])
        self.assertEqual(name, "上游音色")
        self.assertEqual(samples, [("upstream.mp3", "audio/mpeg", b"ID3-upstream")])
        download.assert_called_once_with("site-1", "sample-1", "key-a")

    def test_keep_all_keeps_each_unkept_voice_once(self):
        self.index["copy-b1"] = {"voice_id": "copy-b1", "name": "Copy", "category": "cloned"}
        self.client.remember_official_mirror("site-1", "key-b", "copy-b1")
        self.client.official_voice = Mock(
            return_value={
                "voice_id": "site-1",
                "name": "设计音色",
                "samples": [
                    {
                        "sample_id": "sample-1",
                        "file_name": "preview.mp3",
                        "mime_type": "audio/mpeg",
                        "hash": "md5-of-the-upload",
                        "size_bytes": 12,
                    }
                ],
            }
        )
        self.client.official_sample_audio = Mock(return_value=b"ID3-take")
        result = self.server.official_clone_keep_all()
        # Premade voices and mirror copies are not ours to keep.
        self.assertEqual(
            result,
            {"kept": 1, "failed": 0, "voices": [{"voice_id": "site-1", "kept": True, "takes": 1}]},
        )
        self.client.official_voice.assert_called_once_with("site-1", key="key-a")
        with open(os.path.join(self.clone_dir, "site-1", "meta.json"), encoding="utf-8") as stream:
            meta = json.load(stream)
        self.assertEqual((meta["name"], meta["source"]), ("设计音色", "download"))
        self.assertEqual(
            meta["samples"],
            [
                {
                    "file": "01.bin",
                    "filename": "preview.mp3",
                    "content_type": "audio/mpeg",
                    "md5": hashlib.md5(b"ID3-take").hexdigest(),
                    "upstream_hash": "md5-of-the-upload",
                    "upstream_size": 12,
                }
            ],
        )
        self.assertEqual(
            self.server._official_mirror_samples("site-1", ["key-a"]),
            ("设计音色", [("preview.mp3", "audio/mpeg", b"ID3-take")]),
        )
        self.assertEqual(self.server.official_clone_keep_all(), {"kept": 0, "failed": 0, "voices": []})
        self.assertEqual(self.client.official_sample_audio.call_count, 1)

    def test_a_restored_clone_is_found_by_the_id_the_account_answers_to(self):
        directory = os.path.join(self.clone_dir, "site-1")
        os.makedirs(os.path.join(directory, "samples"))
        with open(os.path.join(directory, "samples", "01.bin"), "wb") as stream:
            stream.write(b"ID3-original")
        with open(os.path.join(directory, "meta.json"), "w", encoding="utf-8") as stream:
            json.dump({"name": "我的声音", "samples": [{"file": "01.bin"}]}, stream)
        self.client.official_voice = Mock(
            side_effect=AssertionError("the original upload needs no download")
        )
        self.assertEqual(
            self.server.official_clone_keep("site-1", "restored-1"),
            {"voice_id": "site-1", "kept": False, "linked": "restored-1"},
        )
        name, samples = self.server._official_mirror_samples("restored-1", ["key-a"])
        self.assertEqual(
            (name, [audio for _, _, audio in samples]), ("我的声音", [b"ID3-original"])
        )


def voiceprint_takes(*angles):
    """Takes whose embeddings sit at the given angles on the unit circle."""
    return [
        {
            "file": f"{line}-{index}.mp3",
            "line": line,
            "embedding": [math.cos(angle), math.sin(angle)],
            "audio": b"ID3-" + line.encode(),
        }
        for line, _ in mod.VOICEPRINT_LINES
        for index, angle in enumerate(angles, 1)
    ]


class VoiceprintTests(unittest.TestCase):
    def setUp(self):
        for name in ("ELEVENLABS_API_KEY", "ELEVENLABS_API_KEY_FILE", "ELEVENLABS_API_KEYS_FILE"):
            os.environ.pop(name, None)
        os.environ["ELEVENLABS_API_KEYS"] = "key-a,key-b"
        os.environ["ELEVENLABS_CREDIT_RESERVE"] = "0"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self.clone_dir = tempfile.mkdtemp()
        os.environ["OFFICIAL_CLONE_DIR"] = self.clone_dir
        self.server = mod.Server(mod.Config("127.0.0.1:0"))
        self.server.cfg.voiceprint_cmd = ("voiceprint",)
        self.client = self.server.client
        self.index = {"site-1": {"voice_id": "site-1", "name": "Site", "category": "cloned"}}
        self.server.official_voice_map = lambda: (self.index, None)
        self.server.official_account = lambda key=None: {"used": 100, "limit": 1000}
        self.client.official_voice_slots = lambda key: (10, 30)
        self.client.official_subscription = lambda key=None, key_only=False: {
            "voice_slots_used": 10,
            "voice_limit": 30,
            "voice_add_edit_counter": 2,
            "max_voice_add_edits": 95,
        }
        self.client.remember_official_voice_holder("site-1", "key-a")
        self.bundle = os.path.join(self.clone_dir, "site-1")
        os.makedirs(os.path.join(self.bundle, "samples"))
        with open(os.path.join(self.bundle, "samples", "01.bin"), "wb") as stream:
            stream.write(b"ID3-original")
        with open(os.path.join(self.bundle, "meta.json"), "w", encoding="utf-8") as stream:
            json.dump({"name": "我的声音", "samples": [{"file": "01.bin"}]}, stream)

    def tearDown(self):
        for name in ("ELEVENLABS_API_KEYS", "ELEVENLABS_CREDIT_RESERVE", "VIBI_CACHE_DIR", "OFFICIAL_CLONE_DIR"):
            os.environ.pop(name, None)

    def record_baseline(self):
        self.server.voiceprint_measure = Mock(return_value=voiceprint_takes(0.0, 0.1))
        return self.server.official_fingerprint("site-1")

    def test_a_fingerprint_keeps_the_takes_and_their_embeddings(self):
        result = self.record_baseline()
        self.assertEqual(result["fingerprinted"], True)
        self.assertAlmostEqual(result["consistency"], math.cos(0.1), places=4)
        self.server.voiceprint_measure.assert_called_once_with("site-1", "key-a")
        folder = os.path.join(self.bundle, mod.VOICEPRINT_DIR)
        with open(os.path.join(folder, "print.json"), encoding="utf-8") as stream:
            saved = json.load(stream)
        self.assertEqual(saved["texts"], dict(mod.VOICEPRINT_LINES))
        self.assertEqual(len(saved["takes"]), 2 * len(mod.VOICEPRINT_LINES))
        self.assertNotIn("audio", saved["takes"][0])
        with open(os.path.join(folder, "daily-1.mp3"), "rb") as stream:
            self.assertEqual(stream.read(), b"ID3-daily")
        # A recorded voiceprint is the bar; recording again needs force.
        self.assertEqual(
            self.server.official_fingerprint("site-1"),
            {"voice_id": "site-1", "fingerprinted": False},
        )

    def test_a_rebuild_as_close_as_two_takes_of_the_original_passes(self):
        self.record_baseline()
        baseline = self.server.official_voiceprint(mod.Path(self.bundle))
        self.assertTrue(
            self.server.voiceprint_compare(baseline, voiceprint_takes(0.05, 0.15))["passed"]
        )
        drifted = self.server.voiceprint_compare(baseline, voiceprint_takes(0.4, 0.5))
        self.assertFalse(drifted["passed"])
        self.assertLess(drifted["score"], drifted["bar"])

    def test_a_drifted_mirror_is_rebuilt_and_the_closest_attempt_kept(self):
        self.record_baseline()
        ids = iter(["copy-1", "copy-2", "copy-3"])
        self.client.official_voice_add = Mock(side_effect=lambda name, samples, key=None: next(ids))
        attempts = {"copy-1": (0.5, 0.6), "copy-2": (0.3, 0.4), "copy-3": (0.6, 0.7)}
        self.server.voiceprint_measure = lambda voice_id, key: voiceprint_takes(*attempts[voice_id])
        deleted = []
        self.client.official_voice_delete = lambda voice_id: deleted.append(voice_id) or {}
        result = self.server.official_mirror_create("site-1")
        self.assertEqual(result["mirror_voice_id"], "copy-2")
        self.assertEqual(result["voiceprint"]["status"], "review")
        self.assertEqual(result["voiceprint"]["attempt"], 2)
        self.assertEqual(sorted(deleted), ["copy-1", "copy-3"])
        self.assertEqual(self.client.official_voice_for("key-b", "site-1"), "copy-2")
        with open(os.path.join(self.bundle, "voiceprint-checks.json"), encoding="utf-8") as stream:
            checks = json.load(stream)
        self.assertEqual([(c["kind"], c["voice_id"]) for c in checks], [("mirror", "copy-2")])

    def test_a_passing_rebuild_stops_retrying(self):
        self.record_baseline()
        self.client.official_voice_add = Mock(return_value="copy-1")
        self.server.voiceprint_measure = lambda voice_id, key: voiceprint_takes(0.05, 0.15)
        result = self.server.official_mirror_create("site-1")
        self.assertEqual(result["voiceprint"]["status"], "passed")
        self.assertEqual(self.client.official_voice_add.call_count, 1)

    def test_a_voice_without_a_voiceprint_is_left_unchecked(self):
        self.client.official_voice_add = Mock(return_value="copy-1")
        self.server.voiceprint_measure = Mock(side_effect=AssertionError("nothing to compare to"))
        result = self.server.official_mirror_create("site-1")
        self.assertEqual(
            result["voiceprint"], {"status": "unchecked", "reason": "no voiceprint recorded"}
        )

    def test_fingerprint_all_skips_voices_that_are_not_on_any_account(self):
        stowed = os.path.join(self.clone_dir, "stowed-1")
        os.makedirs(os.path.join(stowed, "samples"))
        with open(os.path.join(stowed, "samples", "01.bin"), "wb") as stream:
            stream.write(b"ID3-stowed")
        with open(os.path.join(stowed, "meta.json"), "w", encoding="utf-8") as stream:
            json.dump({"name": "收起的", "samples": [{"file": "01.bin"}]}, stream)
        self.server.voiceprint_measure = Mock(return_value=voiceprint_takes(0.0, 0.1))
        self.assertEqual(
            self.server.official_fingerprint_all(),
            {"fingerprinted": 1, "failed": 0, "waiting": 0, "voices": []},
        )
        self.assertEqual(
            self.server.official_fingerprint_all(),
            {"fingerprinted": 0, "failed": 0, "waiting": 0, "voices": []},
        )
        self.assertFalse(os.path.exists(os.path.join(stowed, mod.VOICEPRINT_DIR)))

    def test_embeddings_come_from_the_configured_command(self):
        self.server.cfg.voiceprint_cmd = (
            sys.executable,
            "-c",
            "import json, sys; print(json.dumps({'embeddings': "
            "[[float(len(open(p, 'rb').read()))] for p in sys.argv[1:]]}))",
        )
        self.assertEqual(self.server.voiceprint_embed([b"abc", b"abcdef"]), [[3.0], [6.0]])
        self.server.cfg.voiceprint_cmd = (sys.executable, "-c", "import sys; sys.exit(3)")
        with self.assertRaises(RuntimeError):
            self.server.voiceprint_embed([b"abc"])


class SecretListTests(unittest.TestCase):
    def tearDown(self):
        for name in ("POOL_KEYS", "POOL_KEYS_FILE"):
            os.environ.pop(name, None)

    def test_env_and_file_are_merged_ignoring_comments(self):
        handle, path = tempfile.mkstemp()
        with os.fdopen(handle, "w", encoding="utf-8") as stream:
            stream.write("# first account\nkey-b\n\nkey-c\n")
        os.environ["POOL_KEYS"] = "key-a, key-b"
        os.environ["POOL_KEYS_FILE"] = path
        self.assertEqual(mod.secret_env_list("POOL_KEYS"), ["key-a", "key-b", "key-c"])
        os.unlink(path)


class RuledOpener:
    """Answers per (api key, method, path) and records each request body."""

    def __init__(self, answers):
        self.answers = answers
        self.calls = []

    def open(self, request, timeout=None):
        key = next(
            value
            for name, value in request.headers.items()
            if name.lower() == "xi-api-key"
        )
        path = urllib.parse.urlsplit(request.full_url).path
        method = request.get_method()
        self.calls.append((key, method, path, request.data or b""))
        answer = self.answers.get((key, method, path))
        if answer is None:
            raise AssertionError(f"unexpected upstream call {key} {method} {path}")
        if isinstance(answer, int):
            raise urllib.error.HTTPError(
                request.full_url, answer, "refused", {}, io.BytesIO(b"{}")
            )
        if isinstance(answer, tuple) and answer and isinstance(answer[0], int):
            # (status, body) models an error the provider explains, such as the
            # 400 voice_not_found that means "this account does not hold it".
            status, body = answer
            raise urllib.error.HTTPError(
                request.full_url,
                status,
                "refused",
                {},
                io.BytesIO(json.dumps(body).encode()),
            )
        if isinstance(answer, tuple):
            payload, content_type = answer
            return FakeResponse(payload, content_type)
        if isinstance(answer, (dict, list)):
            return FakeResponse(json.dumps(answer).encode())
        return FakeResponse(answer)


class PronunciationDictionaryTests(unittest.TestCase):
    RULES = [
        {"string_to_replace": "GPT", "type": "alias", "alias": "G P T"},
        {
            "string_to_replace": "tomato",
            "type": "phoneme",
            "phoneme": "təˈmɑːtoʊ",
            "alphabet": "ipa",
        },
    ]

    def setUp(self):
        for name in ("ELEVENLABS_API_KEY", "ELEVENLABS_API_KEY_FILE", "ELEVENLABS_API_KEYS_FILE"):
            os.environ.pop(name, None)
        os.environ["ELEVENLABS_API_KEYS"] = "key-a,key-b"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self.cfg = mod.Config("127.0.0.1:0")
        self.client = mod.Client(self.cfg)

    def tearDown(self):
        for name in ("ELEVENLABS_API_KEYS", "VIBI_CACHE_DIR"):
            os.environ.pop(name, None)

    def create_answers(self, suffix=""):
        return {
            ("key-a", "POST", "/v1/pronunciation-dictionaries/add-from-file"): {
                "id": "pd-a" + suffix,
                "version_id": "v-a0",
            },
            ("key-b", "POST", "/v1/pronunciation-dictionaries/add-from-file"): {
                "id": "pd-b" + suffix,
                "version_id": "v-b0",
            },
            ("key-a", "POST", "/v1/pronunciation-dictionaries/pd-a" + suffix + "/add-rules"): {
                "id": "pd-a" + suffix,
                "version_id": "v-a1",
            },
            ("key-b", "POST", "/v1/pronunciation-dictionaries/pd-b" + suffix + "/add-rules"): {
                "id": "pd-b" + suffix,
                "version_id": "v-b1",
            },
        }

    def create(self):
        opener = RuledOpener(self.create_answers())
        self.client.official_opener = opener
        result = self.client.official_dictionary_create("dic-1", "我的读音", self.RULES)
        return opener, result

    def test_create_writes_the_dictionary_to_every_pooled_account(self):
        opener, result = self.create()
        self.assertEqual(result["accounts"], 2)
        self.assertEqual(result["rules_num"], 2)
        uploads = [call for call in opener.calls if call[2].endswith("add-from-file")]
        self.assertEqual({call[0] for call in uploads}, {"key-a", "key-b"})
        # The lexicon seeds the dictionary with the caller's first rule, XML
        # escaped, so no account ever holds a placeholder rule.
        self.assertIn(b"<grapheme>GPT</grapheme>", uploads[0][3])
        self.assertIn(b"<alias>G P T</alias>", uploads[0][3])
        registry = self.client._load_official_dictionaries()
        key_a = mod.Client.official_key_id("key-a")
        key_b = mod.Client.official_key_id("key-b")
        self.assertEqual(registry["dic-1"]["upstream"][key_a]["id"], "pd-a")
        self.assertEqual(registry["dic-1"]["upstream"][key_b]["version_id"], "v-b1")

    def test_locators_follow_the_account_that_will_speak(self):
        self.create()
        self.assertEqual(
            self.client.official_dictionary_locators(["dic-1"], "key-a"),
            [{"pronunciation_dictionary_id": "pd-a", "version_id": "v-a1"}],
        )
        self.assertEqual(
            self.client.official_dictionary_locators(["dic-1"], "key-b"),
            [{"pronunciation_dictionary_id": "pd-b", "version_id": "v-b1"}],
        )

    def test_speech_sends_the_locator_of_the_serving_account(self):
        self.create()
        opener = RuledOpener(
            {
                (
                    "key-a",
                    "POST",
                    "/v1/text-to-speech/voice-1",
                ): (b"ID3-audio", "audio/mpeg")
            }
        )
        self.client.official_opener = opener
        self.client.official_voice_keys["voice-1"] = "key-a"
        audio = self.client.official_speech(
            "eleven_v4", "voice-1", "hi", None, None, None, ["dic-1"]
        )
        self.assertEqual(audio, b"ID3-audio")
        body = json.loads(opener.calls[0][3])
        self.assertEqual(
            body["pronunciation_dictionary_locators"],
            [{"pronunciation_dictionary_id": "pd-a", "version_id": "v-a1"}],
        )

    def test_an_account_without_the_dictionary_hands_the_speech_over(self):
        self.create()
        with self.client.official_dictionary_lock:
            registry = self.client._dictionary_entries_locked()
            del registry["dic-1"]["upstream"][mod.Client.official_key_id("key-a")]
            self.client._store_official_dictionaries(registry)
        opener = RuledOpener(
            {
                (
                    "key-b",
                    "POST",
                    "/v1/text-to-speech/voice-1",
                ): (b"ID3-from-b", "audio/mpeg")
            }
        )
        self.client.official_opener = opener
        self.client.official_voice_keys["voice-1"] = "key-a"
        audio = self.client.official_speech(
            "eleven_v4", "voice-1", "hi", None, None, None, ["dic-1"]
        )
        self.assertEqual(audio, b"ID3-from-b")
        self.assertEqual({call[0] for call in opener.calls}, {"key-b"})

    def test_update_replaces_the_rules_and_changes_the_fingerprint(self):
        self.create()
        before = self.client.official_dictionary_fingerprint(["dic-1"])
        answers = self.create_answers()
        answers[
            ("key-a", "POST", "/v1/pronunciation-dictionaries/pd-a/add-rules")
        ] = {"id": "pd-a", "version_id": "v-a2"}
        answers[
            ("key-b", "POST", "/v1/pronunciation-dictionaries/pd-b/add-rules")
        ] = {"id": "pd-b", "version_id": "v-b2"}
        answers[("key-a", "PATCH", "/v1/pronunciation-dictionaries/pd-a")] = {}
        answers[("key-b", "PATCH", "/v1/pronunciation-dictionaries/pd-b")] = {}
        self.client.official_opener = RuledOpener(answers)
        result = self.client.official_dictionary_update(
            "dic-1", "新名字", [{"string_to_replace": "SQL", "type": "alias", "alias": "sequel"}]
        )
        self.assertEqual(result["rules_num"], 1)
        self.assertEqual(
            self.client.official_dictionary_locators(["dic-1"], "key-a"),
            [{"pronunciation_dictionary_id": "pd-a", "version_id": "v-a2"}],
        )
        after = self.client.official_dictionary_fingerprint(["dic-1"])
        self.assertNotEqual(before, after)

    def test_archive_patches_every_account_and_forgets_the_entry(self):
        self.create()
        opener = RuledOpener(
            {
                ("key-a", "PATCH", "/v1/pronunciation-dictionaries/pd-a"): {},
                ("key-b", "PATCH", "/v1/pronunciation-dictionaries/pd-b"): {},
            }
        )
        self.client.official_opener = opener
        self.client.official_dictionary_archive("dic-1")
        self.assertEqual(
            {(call[0], json.loads(call[3])["archived"]) for call in opener.calls},
            {("key-a", True), ("key-b", True)},
        )
        self.assertEqual(self.client._load_official_dictionaries(), {})

    def test_a_bad_rule_is_refused_before_any_account_is_touched(self):
        opener = RuledOpener({})
        self.client.official_opener = opener
        for rules in (
            [],
            [{"string_to_replace": "", "type": "alias", "alias": "x"}],
            [{"string_to_replace": "a", "type": "alias"}],
            [{"string_to_replace": "a", "type": "phoneme", "phoneme": "x", "alphabet": "arpabet"}],
            [{"string_to_replace": "a", "type": "unknown"}],
        ):
            with self.assertRaises(ValueError):
                self.client.official_dictionary_create("dic-2", "n", rules)
        self.assertEqual(opener.calls, [])

    def test_an_unknown_dictionary_is_reported(self):
        with self.assertRaises(mod.OfficialDictionaryUnknown):
            self.client.official_dictionary_locators(["nope"], "key-a")

    def test_dictionary_ids_are_validated(self):
        self.assertEqual(mod.normalize_dictionary_ids(None), [])
        self.assertEqual(mod.normalize_dictionary_ids(["a1b2c3d4"]), ["a1b2c3d4"])
        for bad in (["short"], "a1b2c3d4", [1, 2], ["a1b2c3d4", "b1c2d3e4", "c1d2e3f4", "d1e2f3a4"]):
            with self.assertRaises(ValueError):
                mod.normalize_dictionary_ids(bad)


class OfficialLibraryTests(unittest.TestCase):
    def setUp(self):
        for name in ("ELEVENLABS_API_KEY", "ELEVENLABS_API_KEY_FILE", "ELEVENLABS_API_KEYS_FILE"):
            os.environ.pop(name, None)
        os.environ["ELEVENLABS_API_KEYS"] = "key-a,key-b"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self.client = mod.Client(mod.Config("127.0.0.1:0"))

    def tearDown(self):
        for name in ("ELEVENLABS_API_KEYS", "VIBI_CACHE_DIR"):
            os.environ.pop(name, None)

    @staticmethod
    def subscription(used: int, limit: int = 30) -> dict:
        return {"voice_slots_used": used, "voice_limit": limit}

    def test_quota_counts_accounts_that_keep_the_clone_reserve(self):
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/user/subscription"): self.subscription(6),
                ("key-b", "GET", "/v1/user/subscription"): self.subscription(28),
            }
        )
        quota = self.client.official_library_quota()
        self.assertEqual([item["used"] for item in quota["accounts"]], [6, 28])
        # key-b has two slots left, which the reserve keeps for user clones.
        self.assertEqual(quota["accounts_with_room"], 1)

    def test_quota_reports_each_accounts_monthly_edit_budget(self):
        first = self.subscription(27)
        first.update(
            {
                "voice_add_edit_counter": 60,
                "max_voice_add_edits": 95,
                "next_character_count_reset_unix": 1797243291,
            }
        )
        second = self.subscription(3)
        second.update({"voice_add_edit_counter": 95, "max_voice_add_edits": 95})
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/user/subscription"): first,
                ("key-b", "GET", "/v1/user/subscription"): second,
            }
        )
        quota = self.client.official_library_quota()
        self.assertEqual([item["edits_used"] for item in quota["accounts"]], [60, 95])
        self.assertEqual([item["edits_limit"] for item in quota["accounts"]], [95, 95])
        self.assertEqual(quota["accounts"][0]["edits_reset_unix"], 1797243291)
        self.assertEqual(quota["accounts"][1]["edits_reset_unix"], 0)
        self.assertEqual(
            [item["key"] for item in quota["accounts"]],
            [
                self.client.official_key_id("key-a")[:8],
                self.client.official_key_id("key-b")[:8],
            ],
        )

    def test_quota_does_not_label_one_account_with_the_others_numbers(self):
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/user/subscription"): self.subscription(6),
                ("key-b", "GET", "/v1/user/subscription"): 401,
            }
        )
        quota = self.client.official_library_quota()
        self.assertEqual(quota["accounts"][0]["used"], 6)
        self.assertIsNone(quota["accounts"][1]["used"])
        self.assertIsNone(quota["accounts"][1]["edits_used"])

    def test_search_normalizes_the_library_payload(self):
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/shared-voices"): {
                    "voices": [
                        {
                            "public_owner_id": "owner-1",
                            "voice_id": "voice-1",
                            "name": "Viraj",
                            "language": "hi",
                            "gender": "male",
                            "accent": "standard",
                            "age": "middle_aged",
                            "use_case": "narration",
                            "description": "Rich and confident",
                            "preview_url": "https://example.test/p.mp3",
                            "image_url": "https://example.test/i.png",
                            "verified_languages": [{"language": "hi"}],
                            "is_added_by_user": True,
                        }
                    ],
                    "has_more": True,
                }
            }
        )
        result = self.client.official_library_search("viraj")
        self.assertEqual(result["has_more"], True)
        voice = result["voices"][0]
        self.assertEqual(voice["public_owner_id"], "owner-1")
        self.assertEqual(voice["language"], "hi")
        self.assertEqual(voice["languages"], ["hi"])
        self.assertTrue(voice["added"])

    def test_add_picks_the_account_with_the_most_room(self):
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/user/subscription"): self.subscription(25),
                ("key-b", "GET", "/v1/user/subscription"): self.subscription(8),
                ("key-a", "GET", "/v1/shared-voices"): {"voices": []},
                ("key-b", "GET", "/v1/shared-voices"): {"voices": []},
                ("key-b", "POST", "/v1/voices/add/owner-1/voice-1"): {"voice_id": "voice-1"},
            }
        )
        result = self.client.official_voice_from_library("owner-1", "voice-1", "Viraj")
        self.assertEqual(result["key_id"], mod.Client.official_key_id("key-b"))
        # The voice is remembered as living on that account, so the next
        # synthesis starts there instead of learning it through a 404.
        self.assertEqual(self.client.official_voice_key("voice-1"), "key-b")

    def test_add_falls_back_when_one_account_refuses(self):
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/user/subscription"): self.subscription(6),
                ("key-b", "GET", "/v1/user/subscription"): self.subscription(7),
                ("key-a", "GET", "/v1/shared-voices"): {"voices": []},
                ("key-b", "GET", "/v1/shared-voices"): {"voices": []},
                ("key-a", "POST", "/v1/voices/add/owner-1/voice-1"): 422,
                ("key-b", "POST", "/v1/voices/add/owner-1/voice-1"): {"voice_id": "voice-1"},
            }
        )
        result = self.client.official_voice_from_library("owner-1", "voice-1", "Viraj")
        self.assertEqual(result["key_id"], mod.Client.official_key_id("key-b"))

    def test_a_refusal_that_is_not_about_room_does_not_look_like_a_409(self):
        # 409 tells the gateway to evict an idle voice; an unrelated refusal
        # must not cost someone their slot.
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/user/subscription"): self.subscription(6),
                ("key-b", "GET", "/v1/user/subscription"): self.subscription(7),
                ("key-a", "GET", "/v1/shared-voices"): {"voices": []},
                ("key-b", "GET", "/v1/shared-voices"): {"voices": []},
                ("key-a", "POST", "/v1/voices/add/owner-1/voice-1"): 422,
                ("key-b", "POST", "/v1/voices/add/owner-1/voice-1"): 422,
            }
        )
        with self.assertRaises(mod.OfficialAPIError) as raised:
            self.client.official_voice_from_library("owner-1", "voice-1", "Viraj")
        self.assertEqual(raised.exception.status, 400)

    def test_add_refuses_when_only_the_clone_reserve_is_left(self):
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/user/subscription"): self.subscription(27),
                ("key-b", "GET", "/v1/user/subscription"): self.subscription(28),
                ("key-a", "GET", "/v1/shared-voices"): {"voices": []},
                ("key-b", "GET", "/v1/shared-voices"): {"voices": []},
            }
        )
        with self.assertRaises(mod.OfficialAPIError) as raised:
            self.client.official_voice_from_library("owner-1", "voice-1", "Viraj")
        self.assertEqual(raised.exception.status, 409)
        self.assertIn("音色位", raised.exception.detail)

    def test_add_refuses_a_commercial_library_voice(self):
        # Added to the account, the voice would speak at the flat price while
        # its creator still charges the account the extra rate. The 3x model
        # serves it without a slot, so the pool must point there instead.
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/user/subscription"): self.subscription(6),
                ("key-b", "GET", "/v1/user/subscription"): self.subscription(7),
                ("key-a", "GET", "/v1/shared-voices"): {
                    "voices": [
                        {
                            "public_owner_id": "owner-1",
                            "voice_id": "voice-1",
                            "name": "Amy",
                            "rate": 3.0,
                            "fiat_rate": 0.25,
                        }
                    ]
                },
            }
        )
        with self.assertRaises(mod.OfficialAPIError) as raised:
            self.client.official_voice_from_library("owner-1", "voice-1", "Amy")
        self.assertEqual(raised.exception.status, 400)
        self.assertIn("「Amy」", raised.exception.detail)
        self.assertIn(mod.OFFICIAL_COMMERCIAL_MODEL, raised.exception.detail)
        # No slot was spent: the add endpoint was never called.
        self.assertFalse(
            [
                call
                for call in self.client.official_opener.calls
                if call[1] == "POST" and call[2].startswith("/v1/voices/add")
            ]
        )

    def test_the_catalogue_merges_every_account(self):
        # A cloned or curated voice lives on one account only; the picker must
        # still show both halves of the pool.
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/voices"): {"voices": [{"voice_id": "voice-a", "name": "A"}]},
                ("key-b", "GET", "/v1/voices"): {"voices": [{"voice_id": "voice-b", "name": "B"}]},
            }
        )
        listing = self.client.official_voice_list()
        self.assertEqual(sorted(listing), ["voice-a", "voice-b"])

    def test_one_silent_account_does_not_empty_the_catalogue(self):
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/voices"): 500,
                ("key-b", "GET", "/v1/voices"): {"voices": [{"voice_id": "voice-b", "name": "B"}]},
            }
        )
        listing = self.client.official_voice_list()
        self.assertEqual(sorted(listing), ["voice-b"])

    def test_delete_skips_the_account_that_does_not_hold_the_voice(self):
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "DELETE", "/v1/voices/voice-1"): 404,
                ("key-b", "DELETE", "/v1/voices/voice-1"): {"status": "ok"},
            }
        )
        self.assertEqual(
            self.client.official_voice_delete("voice-1"),
            {"voice_id": "voice-1", "removed": True},
        )

    def test_voice_lookup_walks_past_the_account_that_says_400_not_found(self):
        # ElevenLabs answers 400 voice_not_found (not 404) on the account that
        # does not hold a clone. A lookup that trusted the first key made every
        # clone that landed on the second account impossible to rename or
        # delete.
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/voices/voice-1"): (
                    400,
                    {
                        "detail": {
                            "code": "voice_not_found",
                            "status": "voice_not_found",
                            "message": "A voice with ID 'voice-1' was not found.",
                        }
                    },
                ),
                ("key-b", "GET", "/v1/voices/voice-1"): {
                    "voice_id": "voice-1",
                    "category": "cloned",
                },
            }
        )
        self.assertEqual(
            self.client.official_voice("voice-1")["voice_id"], "voice-1"
        )

    def test_voice_lookup_keeps_a_400_that_is_not_voice_not_found(self):
        # Only "voice not found" means "ask the other account". A real
        # validation failure must surface instead of being retried away, and
        # the second account must not be called at all.
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/voices/voice-1"): (
                    400,
                    {"detail": {"status": "invalid_voice_id", "message": "bad id"}},
                ),
            }
        )
        with self.assertRaises(mod.OfficialAPIError) as raised:
            self.client.official_voice("voice-1")
        self.assertEqual(raised.exception.status, 400)

    def test_delete_reports_a_voice_no_account_has(self):
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "DELETE", "/v1/voices/voice-1"): 404,
                ("key-b", "DELETE", "/v1/voices/voice-1"): 404,
            }
        )
        with self.assertRaises(mod.OfficialAPIError) as raised:
            self.client.official_voice_delete("voice-1")
        self.assertEqual(raised.exception.status, 404)

    def test_shared_voice_lookup_wants_an_exact_id_match(self):
        # `search` is a text query: near matches are normal and must not be
        # mistaken for the voice the caller named.
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/shared-voices"): {
                    "voices": [
                        {"public_owner_id": "owner-1", "voice_id": "BWN0mOtkGHghA3CYFzFY", "name": "BWN"},
                        {
                            "public_owner_id": "owner-2",
                            "voice_id": "BWN0mOtkGHghA3CYFzFK",
                            "name": "Viraj",
                            "rate": 1.0,
                            "fiat_rate": 0,
                            "free_users_allowed": True,
                        },
                    ]
                }
            }
        )
        voice = self.client.official_shared_voice("BWN0mOtkGHghA3CYFzFK")
        self.assertEqual(voice["name"], "Viraj")

    def test_shared_voice_lookup_reports_a_miss_as_none(self):
        self.client.official_opener = RuledOpener(
            {("key-a", "GET", "/v1/shared-voices"): {"voices": []}}
        )
        self.assertIsNone(self.client.official_shared_voice("9BQwvrYHTX4rWMBcoHBH"))

    def test_shared_voice_lookup_asks_once_and_remembers_the_answer(self):
        opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/shared-voices"): {
                    "voices": [
                        {
                            "public_owner_id": "owner-2",
                            "voice_id": "BWN0mOtkGHghA3CYFzFK",
                            "name": "Viraj",
                            "rate": 3.0,
                            "fiat_rate": 0.25,
                        }
                    ]
                }
            }
        )
        self.client.official_opener = opener
        server = mod.Server(mod.Config("127.0.0.1:0"))
        server.client = self.client
        state, info = server.official_shared_voice_state("BWN0mOtkGHghA3CYFzFK")
        self.assertEqual(state, "commercial")
        self.assertEqual(info["name"], "Viraj")
        self.assertAlmostEqual(info["rate"], 3.0)
        state, _ = server.official_shared_voice_state("BWN0mOtkGHghA3CYFzFK")
        self.assertEqual(state, "commercial")
        self.assertEqual(len(opener.calls), 1)

    def test_the_shared_library_lists_voices_the_site_can_price(self):
        opener = RuledOpener(
            {
                ("key-a", "GET", "/v1/shared-voices"): {
                    "voices": [
                        {
                            "public_owner_id": "owner-1",
                            "voice_id": "sharednormal0001",
                            "name": "Normal",
                            "gender": "female",
                            "language": "zh",
                            "rate": 1.0,
                        },
                        {
                            "public_owner_id": "owner-2",
                            "voice_id": "sharedpaid000001",
                            "name": "Paid",
                            "rate": 3.0,
                            "fiat_rate": 0.25,
                        },
                        {
                            "public_owner_id": "owner-3",
                            "voice_id": "sharedgreedy0001",
                            "name": "Greedy",
                            "rate": 5.0,
                        },
                    ],
                    "has_more": True,
                }
            }
        )
        self.client.official_opener = opener
        server = mod.Server(mod.Config("127.0.0.1:0"))
        server.client = self.client
        result = server.library("shared", search="", page=0, page_size=30)
        # A 5x voice costs more than the commercial model pays, so offering it
        # would only end in a refusal.
        self.assertEqual(
            [item["voice_id"] for item in result["voices"]],
            ["sharednormal0001", "sharedpaid000001"],
        )
        normal, paid = result["voices"]
        self.assertTrue(normal["official"])
        self.assertEqual(normal["labels"]["language"], "zh")
        self.assertNotIn("commercial", normal)
        # The paid voice names the model that covers its rate.
        self.assertTrue(paid["commercial"])
        self.assertEqual(paid["commercial_rate"], 3.0)
        self.assertEqual(paid["commercial_model"], mod.OFFICIAL_COMMERCIAL_MODEL)
        self.assertTrue(result["has_more"])
        # Picking a listed voice must not cost another lookup when it speaks,
        # and the remembered state must keep the flat-price model refusing the
        # paid one.
        self.assertEqual(server.official_shared_voice_state("sharednormal0001")[0], "library")
        self.assertEqual(server.official_shared_voice_state("sharedpaid000001")[0], "commercial")
        self.assertEqual(len(opener.calls), 1)
        # The same page is served from cache.
        server.library("shared", search="", page=0, page_size=30)
        self.assertEqual(len(opener.calls), 1)


class VoiceBlobErrorTests(unittest.TestCase):
    def test_broken_settings_blob_is_explained_in_chinese(self):
        for raw in ("Sarah~s~", "Sarah~s~!!!", "Sarah~s~" + "W10"):
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError) as ctx:
                    mod.split_voice_param(raw)
                self.assertIn("音色", str(ctx.exception))
                self.assertNotIn("blob", str(ctx.exception))


class SequencedOpener:
    """Answers with a queued sequence of statuses or responses."""

    def __init__(self, answers):
        self.answers = list(answers)
        self.calls = []

    def open(self, request, timeout=None):
        self.calls.append((request.get_method(), request.full_url, timeout))
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, Exception):
            raise answer
        if isinstance(answer, int):
            raise urllib.error.HTTPError(
                request.full_url, answer, "refused", {}, io.BytesIO(b"{}")
            )
        return FakeResponse(answer)


class UpstreamAuthRetryTests(unittest.TestCase):
    """api.vibi.pro intermittently 401s a key it just accepted.

    Only idempotent reads are replayed; a paid submission must never be sent
    twice, so POST/PUT/DELETE pass the 401 straight back to the caller.
    """

    def setUp(self):
        os.environ["VIBI_API_KEY"] = "test-key"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        sleep = patch("vibi_tts.time.sleep")
        sleep.start()
        self.addCleanup(sleep.stop)
        self.cfg = mod.Config("127.0.0.1:0")
        self.client = mod.Client(self.cfg)

    def tearDown(self):
        for key in ("VIBI_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def test_a_get_replays_the_401_once(self):
        opener = SequencedOpener([401, b"{}"])
        self.client.opener = opener
        status, _ = self.client.request("GET", "https://api.example/v1/auth/me", "k")
        self.assertEqual(status, 200)
        self.assertEqual(len(opener.calls), 2)

    def test_a_second_401_is_returned_not_looped(self):
        opener = SequencedOpener([401])
        self.client.opener = opener
        status, _ = self.client.request("GET", "https://api.example/v1/auth/me", "k")
        self.assertEqual(status, 401)
        self.assertEqual(len(opener.calls), 2)

    def test_a_post_is_never_replayed(self):
        opener = SequencedOpener([401])
        self.client.opener = opener
        status, _ = self.client.request(
            "POST", "https://api.example/v1/text-to-speech/v", "k", {"text": "hi"}
        )
        self.assertEqual(status, 401)
        self.assertEqual(len(opener.calls), 1)

    def test_a_delete_is_never_replayed(self):
        opener = SequencedOpener([401])
        self.client.opener = opener
        status, _ = self.client.raw("DELETE", "https://api.example/v1/voices/v", "k")
        self.assertEqual(status, 401)
        self.assertEqual(len(opener.calls), 1)

    def test_retry_auth_false_leaves_the_401_alone(self):
        opener = SequencedOpener([401])
        self.client.opener = opener
        status, _ = self.client.request(
            "GET", "https://api.example/v1/auth/me", "k", retry_auth=False
        )
        self.assertEqual(status, 401)
        self.assertEqual(len(opener.calls), 1)

    def test_the_replay_stays_inside_the_callers_timeout(self):
        opener = SequencedOpener([401, b"{}"])
        self.client.opener = opener
        self.client.request("GET", "https://api.example/v1/auth/me", "k", timeout=4)
        for _method, _url, timeout in opener.calls:
            self.assertLessEqual(timeout, 4)
            self.assertGreater(timeout, 0)


class FakeHealthClient:
    def __init__(self, statuses):
        self.statuses = list(statuses)
        self.calls = []

    def request(self, method, url, key, body=None, timeout=None, *, retry_auth=True):
        self.calls.append({"method": method, "url": url, "timeout": timeout,
                           "retry_auth": retry_auth})
        # The last queued answer repeats, so a test can say "always 401".
        answer = self.statuses.pop(0) if len(self.statuses) > 1 else self.statuses[0]
        if isinstance(answer, Exception):
            raise answer
        return answer, b"{}"


class HealthProbeTests(unittest.TestCase):
    """A single 401 must not become an alert: the supplier flaps."""

    def setUp(self):
        os.environ["VIBI_API_KEY"] = "test-key"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self.server = mod.Server(mod.Config("127.0.0.1:0"))

    def tearDown(self):
        for key in ("VIBI_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def _with(self, statuses):
        client = FakeHealthClient(statuses)
        self.server.client = client
        return client

    def test_one_401_then_success_reads_healthy(self):
        client = self._with([401, 401, 200])
        self.assertEqual(self.server.health(), (True, ""))
        self.assertEqual(len(client.calls), 3)

    @patch("vibi_tts.time.sleep")
    def test_every_attempt_failing_reports_the_last_status(self, _sleep):
        client = self._with([401])
        ok, detail = self.server.health()
        self.assertFalse(ok)
        self.assertEqual(detail, "status 401")
        self.assertEqual(len(client.calls), mod.HEALTH_ATTEMPTS)

    @patch("vibi_tts.time.sleep")
    def test_the_probe_never_asks_for_a_retry_of_its_own(self, _sleep):
        client = self._with([401, 200])
        self.server.health()
        self.assertTrue(all(call["retry_auth"] is False for call in client.calls))

    @patch("vibi_tts.time.sleep")
    def test_a_failure_is_cached_only_briefly(self, _sleep):
        client = self._with([401])
        self.server.health()
        first = len(client.calls)
        # Still inside the short failure window: no new upstream call.
        self.server.health()
        self.assertEqual(len(client.calls), first)
        self.server.health_at -= mod.HEALTH_FAILURE_CACHE_SECONDS + 1
        self.server.health()
        self.assertGreater(len(client.calls), first)

    def test_a_success_is_cached_for_the_long_window(self):
        client = self._with([200])
        self.assertEqual(self.server.health(), (True, ""))
        first = len(client.calls)
        self.server.health_at -= mod.HEALTH_FAILURE_CACHE_SECONDS + 1
        self.assertEqual(self.server.health(), (True, ""))
        self.assertEqual(len(client.calls), first)

    def test_the_probe_budget_stays_under_the_monitor_timeout(self):
        self.assertLess(mod.HEALTH_BUDGET_SECONDS, 25)


class OfficialHealthTests(unittest.TestCase):
    """The deep probe reports the account path paid traffic actually uses.

    The Vibi primary only backs the 第三方 group; probing it turned an outage
    users never saw into repeating alerts on 2026-11-20. The probe is a read:
    it never submits a generation and never charges.
    """

    def setUp(self):
        os.environ["VIBI_API_KEY"] = "test-key"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self._keys = os.environ.get("ELEVENLABS_API_KEYS")
        os.environ["ELEVENLABS_API_KEYS"] = "key-a,key-b"
        self.server = mod.Server(mod.Config("127.0.0.1:0"))
        self.calls = []

    def tearDown(self):
        for key in ("VIBI_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)
        if self._keys is None:
            os.environ.pop("ELEVENLABS_API_KEYS", None)
        else:
            os.environ["ELEVENLABS_API_KEYS"] = self._keys

    def _answers(self, *answers):
        def official_user(key=None):
            self.calls.append(key)
            index = min(len(self.calls), len(answers)) - 1
            answer = answers[index]
            if isinstance(answer, Exception):
                raise answer
            return answer

        self.server.client.official_user = official_user

    def test_a_readable_subscription_is_healthy(self):
        self._answers({"subscription": {"character_count": 1, "character_limit": 131000}})
        self.assertEqual(self.server.official_health(), (True, ""))

    def test_a_refused_key_moves_to_the_next_before_the_verdict(self):
        self._answers(mod.OfficialAPIError(401), {"subscription": {"character_limit": 131000}})
        self.assertEqual(self.server.official_health(), (True, ""))
        self.assertEqual(len(self.calls), 2)

    def test_every_key_refused_reports_the_status(self):
        self._answers(mod.OfficialAPIError(401))
        self.assertEqual(self.server.official_health(), (False, "status 401"))

    def test_a_transport_failure_is_named_not_echoed(self):
        self._answers(mod.OfficialAPIError())
        self.assertEqual(self.server.official_health(), (False, "transport"))

    def test_a_response_without_a_subscription_is_not_healthy(self):
        self._answers({"detail": "something"})
        self.assertEqual(
            self.server.official_health(),
            (False, "no subscription in account response"),
        )

    def test_a_failure_is_cached_only_briefly(self):
        self._answers(mod.OfficialAPIError(503))
        self.server.official_health_cached()
        first = len(self.calls)
        self.server.official_health_cached()
        self.assertEqual(len(self.calls), first)
        self.server.official_health_at -= mod.HEALTH_FAILURE_CACHE_SECONDS + 1
        self.server.official_health_cached()
        self.assertGreater(len(self.calls), first)

    def test_a_success_is_cached_for_the_long_window(self):
        self._answers({"subscription": {"character_limit": 131000}})
        self.server.official_health_cached()
        first = len(self.calls)
        self.server.official_health_at -= mod.HEALTH_FAILURE_CACHE_SECONDS + 1
        self.assertEqual(self.server.official_health_cached(), (True, ""))
        self.assertEqual(len(self.calls), first)

    def test_an_empty_pool_is_unhealthy_not_silently_ok(self):
        os.environ.pop("ELEVENLABS_API_KEYS", None)
        os.environ.pop("ELEVENLABS_API_KEY", None)
        server = mod.Server(mod.Config("127.0.0.1:0"))
        self.assertEqual(server.official_health(), (False, "official key pool is empty"))


if __name__ == "__main__":
    unittest.main()


class VoiceRemixTests(unittest.TestCase):
    def setUp(self):
        for name in ("ELEVENLABS_API_KEY", "ELEVENLABS_API_KEY_FILE", "ELEVENLABS_API_KEYS_FILE"):
            os.environ.pop(name, None)
        os.environ["ELEVENLABS_API_KEYS"] = "key-a"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self.app = mod.Server(mod.Config("127.0.0.1:0"))
        self.app.official_credit_check = lambda credits: "key-a"
        self.app.official_credit_spent = lambda key: None
        self.client = self.app.client

    def tearDown(self):
        for name in ("ELEVENLABS_API_KEYS", "VIBI_CACHE_DIR"):
            os.environ.pop(name, None)

    def test_remix_asks_for_previews_on_the_source_voice(self):
        self.client.official_opener = RuledOpener(
            {
                ("key-a", "POST", "/v1/text-to-voice/source-voice-1/remix"): {
                    "previews": [
                        {"generated_voice_id": "gen-1", "audio_base_64": "AAA"}
                    ]
                }
            }
        )
        payload = self.app.voice_remix_previews(
            "source-voice-1", "更年轻、更温柔一点，语速慢一些，适合睡前电台"
        )
        self.assertEqual(payload["previews"][0]["generated_voice_id"], "gen-1")
        body = json.loads(self.client.official_opener.calls[0][3])
        self.assertTrue(body.get("auto_generate_text"))
        self.assertEqual(body["voice_description"], "更年轻、更温柔一点，语速慢一些，适合睡前电台")
        # The create call must come back to the account that made the preview.
        self.assertEqual(self.client.official_voice_key("gen-1"), "key-a")

    def test_remix_refuses_bad_input_before_spending_credits(self):
        with self.assertRaises(mod.SpeechInputError):
            self.app.voice_remix_previews("../etc/passwd", "更年轻、更温柔一点，语速慢一些，适合睡前电台")
        with self.assertRaises(mod.SpeechInputError):
            self.app.voice_remix_previews("source-voice-1", "太短")

class StreamingFakeResponse:
    """A fake upstream 200 that answers read(size) with payload slices."""

    def __init__(self, payload, content_type="audio/mpeg"):
        self.payload = payload
        self.headers = {"Content-Type": content_type}
        self.status = 200
        self.closed = False

    def read(self, size=-1):
        if not self.payload:
            return b""
        chunk, self.payload = self.payload[:size], self.payload[size:]
        return chunk

    def close(self):
        self.closed = True


class StreamOpener:
    """Answers per API key, recording the URL and body of every attempt."""

    def __init__(self, answers):
        self.answers = answers
        self.requests = []

    def open(self, request, timeout=None):
        key = next(
            value
            for name, value in request.headers.items()
            if name.lower() == "xi-api-key"
        )
        self.requests.append((key, request.full_url, request.data))
        answer = self.answers[key]
        if isinstance(answer, int):
            raise urllib.error.HTTPError(
                request.full_url, answer, "refused", {}, io.BytesIO(b"{}")
            )
        return StreamingFakeResponse(answer)


class OfficialSpeechStreamTests(unittest.TestCase):
    def setUp(self):
        for name in ("ELEVENLABS_API_KEY", "ELEVENLABS_API_KEY_FILE", "ELEVENLABS_API_KEYS_FILE"):
            os.environ.pop(name, None)
        os.environ["ELEVENLABS_API_KEYS"] = "key-a,key-b"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self.cfg = mod.Config("127.0.0.1:0")
        self.client = mod.Client(self.cfg)

    def tearDown(self):
        for name in ("ELEVENLABS_API_KEYS", "VIBI_CACHE_DIR"):
            os.environ.pop(name, None)

    def test_the_stream_variant_opens_without_draining_the_body(self):
        opener = StreamOpener({"key-a": b"ID3-streamed"})
        self.client.official_opener = opener
        response, key = self.client.official_speech_stream(
            "eleven_v4",
            "voice-1",
            "你好",
            {"stability": 0.5},
            "zh",
            "key-a",
            None,
            {"environment_id": "hall"},
        )
        self.assertEqual(key, "key-a")
        url, body = opener.requests[0][1], json.loads(opener.requests[0][2])
        self.assertIn("/v1/text-to-speech/voice-1/stream", url)
        self.assertIn("output_format=mp3_44100_128", url)
        self.assertEqual(body["text"], "你好")
        self.assertEqual(body["model_id"], "eleven_v4")
        self.assertEqual(body["voice_settings"], {"stability": 0.5})
        self.assertEqual(body["audio_effects"], {"environment_id": "hall"})
        # The body must still be available to the caller: open, not drained.
        self.assertEqual(response.read(4), b"ID3-")
        self.assertEqual(response.read(8192), b"streamed")
        self.assertEqual(response.read(8192), b"")

    def test_a_refused_stream_switches_keys_before_the_first_byte(self):
        opener = StreamOpener({"key-a": 401, "key-b": b"ID3-from-b"})
        self.client.official_opener = opener
        response, key = self.client.official_speech_stream(
            "eleven_v4", "voice-1", "hi"
        )
        self.assertEqual(opener.requests[0][0], "key-a")
        self.assertEqual(key, "key-b")
        self.assertEqual(response.read(8192), b"ID3-from-b")
        self.assertEqual(self.client.official_keys_available(), ["key-b"])

    def test_synthesize_official_stream_declines_every_non_official_route(self):
        server = mod.Server(mod.Config("127.0.0.1:0"))
        # No official keys configured: the third-party fallback answers.
        self.assertIsNone(
            server.synthesize_official_stream(
                "eleven-v4", "voice-1", "hi", None, None, None, "vibi", None, None
            )
        )
        self.assertIsNone(
            server.synthesize_official_stream(
                "eleven-v4", "voice-1", "hi", None, None, "minimax", "auto", None, None
            )
        )


class FakeStreamUpstreamState:
    def __init__(self):
        self.stream_requests = []
        self.plain_requests = []
        self.timestamp_requests = []


class FakeStreamUpstreamHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def _json(self, payload):
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/v1/models":
            self._json([
                {"model_id": model, "can_do_text_to_speech": True}
                for model in ("eleven_v3", "eleven_v4", "eleven_multilingual_v2")
            ])
            return
        if self.path == "/v1/voices":
            self._json({"voices": [{"voice_id": "voice-1", "name": "One"}]})
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        state = self.server.state
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length)) if length else {}
        if self.path.startswith("/v1/text-to-speech/voice-1/stream"):
            state.stream_requests.append((self.headers.get("xi-api-key"), body))
            audio = b"ID3-stream-part-one" + b"x" * 40 + b"-end"
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            self.wfile.write(b"%x\r\n" % len(audio) + audio + b"\r\n")
            self.wfile.write(b"0\r\n\r\n")
            return
        if self.path.startswith("/v1/text-to-speech/voice-1/with-timestamps"):
            state.timestamp_requests.append((self.path, body))
            self._json({
                "audio_base64": "SUQz",
                "alignment": {
                    "characters": ["你", "好"],
                    "character_start_times_seconds": [0.0, 0.1],
                    "character_end_times_seconds": [0.1, 0.3],
                },
            })
            return
        if self.path.startswith("/v1/text-to-speech/voice-1"):
            state.plain_requests.append((self.headers.get("xi-api-key"), body))
            audio = b"ID3-buffered-audio"
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Content-Length", str(len(audio)))
            self.end_headers()
            self.wfile.write(audio)
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()


class OfficialSpeechStreamHttpTests(unittest.TestCase):
    def setUp(self):
        upstream = start_http_server(self, FakeStreamUpstreamHandler)
        upstream.state = FakeStreamUpstreamState()
        self.upstream = upstream.state
        work = tempfile.TemporaryDirectory(
            prefix="vibi-stream-test-", dir=os.environ.get("TEMP")
        )
        self.addCleanup(work.cleanup)
        values = {
            "VIBI_API_KEY": "synthetic-upstream-key",
            "VIBI_CACHE_DIR": os.path.join(work.name, "cache"),
            "ELEVENLABS_API_KEY": "synthetic-official-key",
            "ELEVENLABS_DIRECT_VOICE_IDS": "",
            "VIBI_PROXY_URL": "",
            "HTTPS_PROXY": "",
            "https_proxy": "",
            "HTTP_PROXY": "",
            "http_proxy": "",
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        }
        patcher = patch.dict(os.environ, values)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.app = mod.Server(mod.Config("127.0.0.1:0"))
        # The synthetic upstream has no subscription endpoint to read.
        self.app.cfg.official_allow_unverified_quota = True
        self.app.cfg.official = mod.Upstream(
            f"http://127.0.0.1:{upstream.server_port}", "synthetic-official-key"
        )
        adapter = mod.AppServer(("127.0.0.1", 0), self.app)
        thread = threading.Thread(
            target=lambda: adapter.serve_forever(poll_interval=0.01), daemon=True
        )
        thread.start()
        self.addCleanup(adapter.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(adapter.shutdown)
        self.base = f"http://127.0.0.1:{adapter.server_port}"

    def speech(self, payload, path="/v1/audio/speech"):
        request = Request(
            self.base + path,
            data=json.dumps(payload).encode(),
            method="POST",
            headers={"Content-Type": "application/json", "X-TTS-Route": "official"},
        )
        with urlopen(request, timeout=15) as response:
            return response.status, response.headers, response.read()

    def test_a_chunked_request_streams_transfer_encoded_audio(self):
        status, headers, body = self.speech(
            {
                "model": "eleven-v3",
                "input": "[低语][sighs]你好",
                "voice": "voice-1",
                "stream_format": "chunked",
                "voice_settings": {"stability": 0, "use_speaker_boost": False},
            }
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Transfer-Encoding"), "chunked")
        self.assertTrue(headers.get("Content-Type", "").startswith("audio/"))
        self.assertEqual(
            body, b"ID3-stream-part-one" + b"x" * 40 + b"-end"
        )
        key, upstream_body = self.upstream.stream_requests[0]
        self.assertEqual(key, "synthetic-official-key")
        self.assertEqual(upstream_body["text"], "[whispers][sighs]你好")
        self.assertEqual(upstream_body["voice_settings"]["stability"], 0)
        self.assertIs(upstream_body["voice_settings"]["use_speaker_boost"], False)
        self.assertEqual(self.upstream.plain_requests, [])

    def test_without_stream_format_the_buffered_answer_is_unchanged(self):
        status, headers, body = self.speech(
            {"model": "eleven-multilingual-v2", "input": "[旁白]你好", "voice": "voice-1"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Length"), str(len(b"ID3-buffered-audio")))
        self.assertEqual(body, b"ID3-buffered-audio")
        key, upstream_body = self.upstream.plain_requests[0]
        self.assertEqual(key, "synthetic-official-key")
        self.assertEqual(upstream_body["text"], "[旁白]你好")
        self.assertEqual(self.upstream.stream_requests, [])

    def test_timestamps_normalizes_tags_and_returns_alignment(self):
        status, _, body = self.speech(
            {
                "model": "eleven-v4",
                "input": "【低语】[sighs]你好",
                "voice": "voice-1",
            },
            "/v1/audio/speech/with-timestamps?output_format=mp3_22050_32",
        )
        self.assertEqual(status, 200)
        result = json.loads(body)
        self.assertEqual(result["audio_base64"], "SUQz")
        self.assertEqual(result["alignment"]["characters"], ["你", "好"])
        self.assertEqual(len(self.upstream.timestamp_requests), 1)
        upstream_path, upstream_body = self.upstream.timestamp_requests[0]
        self.assertIn("output_format=mp3_22050_32", upstream_path)
        self.assertEqual(upstream_body["text"], "[whispers][sighs]你好")

    def test_official_audio_tags_require_a_supported_model_and_spoken_text(self):
        routes = (
            ("/v1/audio/speech", {}),
            ("/v1/audio/speech", {"stream_format": "chunked"}),
            ("/v1/audio/speech/with-timestamps", {}),
        )
        cases = (
            ("eleven-multilingual-v2", "[whispers]你好", "音频标签只支持"),
            ("eleven-v3", "【低语】 [sighs]", "只有标签"),
        )
        for path, options in routes:
            for model, text, message in cases:
                with self.subTest(path=path, options=options, model=model):
                    with self.assertRaises(urllib.error.HTTPError) as raised:
                        self.speech(
                            {"model": model, "input": text, "voice": "voice-1", **options},
                            path,
                        )
                    with raised.exception as response:
                        self.assertEqual(response.code, 400)
                        error = json.load(response)["error"]
                    self.assertEqual(error["code"], "speech_input_invalid")
                    self.assertIn(message, error["message"])
        self.assertEqual(self.upstream.plain_requests, [])
        self.assertEqual(self.upstream.stream_requests, [])
        self.assertEqual(self.upstream.timestamp_requests, [])


class FakeTokenUpstreamState:
    def __init__(self):
        self.requests = []


class FakeTokenUpstreamHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        state = self.server.state
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        if self.path.startswith("/v1/single-use-token/realtime_scribe"):
            state.requests.append((self.headers.get("xi-api-key"), self.path))
            payload = json.dumps({"token": "sutkn_1234567890"}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()


class OfficialRealtimeTokenTests(unittest.TestCase):
    def setUp(self):
        upstream = start_http_server(self, FakeTokenUpstreamHandler)
        upstream.state = FakeTokenUpstreamState()
        self.upstream = upstream.state
        work = tempfile.TemporaryDirectory(
            prefix="vibi-token-test-", dir=os.environ.get("TEMP")
        )
        self.addCleanup(work.cleanup)
        values = {
            "VIBI_API_KEY": "synthetic-upstream-key",
            "VIBI_CACHE_DIR": os.path.join(work.name, "cache"),
            "ELEVENLABS_API_KEY": "synthetic-official-key",
            "ELEVENLABS_DIRECT_VOICE_IDS": "",
            "VIBI_PROXY_URL": "",
            "HTTPS_PROXY": "",
            "https_proxy": "",
            "HTTP_PROXY": "",
            "http_proxy": "",
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        }
        patcher = patch.dict(os.environ, values)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.app = mod.Server(mod.Config("127.0.0.1:0"))
        # The synthetic upstream has no subscription endpoint to read.
        self.app.cfg.official_allow_unverified_quota = True
        self.app.cfg.official = mod.Upstream(
            f"http://127.0.0.1:{upstream.server_port}", "synthetic-official-key"
        )

    def test_the_token_is_minted_with_the_requested_duration_cap(self):
        result = self.app.official_realtime_token(600)
        self.assertEqual(result, {"token": "sutkn_1234567890"})
        key, path = self.upstream.requests[0]
        self.assertEqual(key, "synthetic-official-key")
        self.assertIn("/v1/single-use-token/realtime_scribe", path)
        self.assertIn("max_session_duration_seconds=600", path)

    def test_an_unreadable_duration_falls_back_to_the_default_cap(self):
        self.app.official_realtime_token("not-a-number")
        _key, path = self.upstream.requests[0]
        self.assertIn("max_session_duration_seconds=900", path)

    def test_an_out_of_range_duration_is_clamped(self):
        self.app.official_realtime_token(99999)
        _key, path = self.upstream.requests[0]
        self.assertIn("max_session_duration_seconds=1800", path)


class OfficialCreditReportTests(unittest.TestCase):
    """The admin panel reads each pooled key's own character credits.

    Each key is its own account: one refused or unreadable key must not hide
    the others, and a resting key must not be probed at all.
    """

    SUBSCRIPTION = "/v1/user/subscription"

    def setUp(self):
        for name in ("ELEVENLABS_API_KEY", "ELEVENLABS_API_KEY_FILE", "ELEVENLABS_API_KEYS_FILE"):
            os.environ.pop(name, None)
        os.environ["ELEVENLABS_API_KEYS"] = "key-a,key-b"
        os.environ["ELEVENLABS_CREDIT_RESERVE"] = "0"
        os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
        self.server = mod.Server(mod.Config("127.0.0.1:0"))
        # The paired health verdict has its own tests; keeping it off the
        # opener makes the per-key call log exact.
        self.server.official_health_cached = lambda: (True, "")

    def tearDown(self):
        for name in ("ELEVENLABS_API_KEYS", "ELEVENLABS_CREDIT_RESERVE", "VIBI_CACHE_DIR"):
            os.environ.pop(name, None)

    @staticmethod
    def subscription(used: int, limit: int = 500000, reset: int = 1797243291) -> dict:
        return {
            "character_count": used,
            "character_limit": limit,
            "next_character_count_reset_unix": reset,
        }

    @staticmethod
    def key_id(key: str) -> str:
        return mod.Client.official_key_id(key)[:8]

    def test_each_key_reports_its_own_balance(self):
        self.server.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", self.SUBSCRIPTION): self.subscription(123456, 500000),
                ("key-b", "GET", self.SUBSCRIPTION): self.subscription(900, 10000),
            }
        )
        report = self.server.official_credit_report()
        accounts = {item["key_id"]: item for item in report["accounts"]}
        self.assertEqual(
            set(accounts), {self.key_id("key-a"), self.key_id("key-b")}
        )
        self.assertEqual(len(self.key_id("key-a")), 8)
        self.assertEqual(accounts[self.key_id("key-a")]["used"], 123456)
        self.assertEqual(accounts[self.key_id("key-a")]["limit"], 500000)
        self.assertEqual(accounts[self.key_id("key-a")]["remaining"], 376544)
        self.assertEqual(accounts[self.key_id("key-b")]["used"], 900)
        self.assertEqual(accounts[self.key_id("key-b")]["limit"], 10000)
        self.assertEqual(accounts[self.key_id("key-b")]["remaining"], 9100)
        self.assertEqual(report["pool"], {"total": 2, "available": 2, "resting": 0})

    def test_a_refused_key_is_reported_without_hiding_the_other(self):
        self.server.client.official_opener = RuledOpener(
            {
                ("key-a", "GET", self.SUBSCRIPTION): 401,
                ("key-b", "GET", self.SUBSCRIPTION): self.subscription(10, 100),
            }
        )
        report = self.server.official_credit_report()
        accounts = {item["key_id"]: item for item in report["accounts"]}
        refused = accounts[self.key_id("key-a")]
        self.assertEqual(refused["error"], "status 401")
        self.assertIsNone(refused["used"])
        self.assertIsNone(refused["limit"])
        self.assertIsNone(refused["remaining"])
        self.assertEqual(accounts[self.key_id("key-b")]["remaining"], 90)
        self.assertEqual(len(report["accounts"]), 2)

    def test_a_resting_key_is_not_probed(self):
        self.server.client.block_official_key("key-a")
        self.server.client.official_opener = RuledOpener(
            {("key-b", "GET", self.SUBSCRIPTION): self.subscription(1, 100)}
        )
        report = self.server.official_credit_report()
        accounts = {item["key_id"]: item for item in report["accounts"]}
        resting = accounts[self.key_id("key-a")]
        self.assertFalse(resting["available"])
        self.assertTrue(resting["resting"])
        calls = self.server.client.official_opener.calls
        self.assertFalse([call for call in calls if call[0] == "key-a"])
        self.assertEqual(
            [(call[0], call[1], call[2]) for call in calls],
            [("key-b", "GET", self.SUBSCRIPTION)],
        )
        self.assertEqual(report["pool"], {"total": 2, "available": 1, "resting": 1})

    def test_a_success_is_reused_for_the_ttl_window(self):
        opener = RuledOpener(
            {
                ("key-a", "GET", self.SUBSCRIPTION): self.subscription(1, 100),
                ("key-b", "GET", self.SUBSCRIPTION): self.subscription(2, 100),
            }
        )
        self.server.client.official_opener = opener
        first = self.server.official_credit_report()
        calls = len(opener.calls)
        second = self.server.official_credit_report()
        self.assertEqual(len(opener.calls), calls)
        self.assertEqual(
            [item["remaining"] for item in second["accounts"]],
            [item["remaining"] for item in first["accounts"]],
        )

    def test_a_cached_failure_keeps_its_reason_and_skips_the_request(self):
        opener = RuledOpener(
            {
                ("key-a", "GET", self.SUBSCRIPTION): 500,
                ("key-b", "GET", self.SUBSCRIPTION): self.subscription(10, 100),
            }
        )
        self.server.client.official_opener = opener
        first = self.server.official_credit_report()
        calls = len(opener.calls)
        second = self.server.official_credit_report()
        self.assertEqual(len(opener.calls), calls)
        accounts = {item["key_id"]: item for item in second["accounts"]}
        self.assertEqual(accounts[self.key_id("key-a")]["error"], "status 500")
        self.assertIsNone(accounts[self.key_id("key-a")]["used"])
        self.assertEqual(
            [item["remaining"] for item in second["accounts"]],
            [item["remaining"] for item in first["accounts"]],
        )


class OfficialAccountRegistryTests(unittest.TestCase):
    """Bought accounts come and go; the voices on them must not."""

    def setUp(self):
        work = tempfile.TemporaryDirectory(prefix="official-accounts-", dir=os.environ.get("TEMP"))
        self.addCleanup(work.cleanup)
        self.work = work.name
        self.clone_dir = os.path.join(self.work, "clones")
        values = {
            "ELEVENLABS_API_KEYS": "key-a,key-b,key-c",
            "ELEVENLABS_CREDIT_RESERVE": "0",
            "VIBI_CACHE_DIR": os.path.join(self.work, "cache"),
            "OFFICIAL_CLONE_DIR": self.clone_dir,
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        }
        for name in ("ELEVENLABS_API_KEY", "ELEVENLABS_API_KEY_FILE", "ELEVENLABS_API_KEYS_FILE"):
            patcher = patch.dict(os.environ, {name: ""})
            patcher.start()
            self.addCleanup(patcher.stop)
        patcher = patch.dict(os.environ, values)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.server = mod.Server(mod.Config("127.0.0.1:0"))
        self.client = self.server.client
        self.slots = {"key-a": (10, 30), "key-b": (10, 30), "key-c": (10, 30)}
        self.used = {"key-a": 500, "key-b": 300, "key-c": 100}
        self.client.official_voice_slots = lambda key: self.slots.get(key)
        self.server.official_account = lambda key=None: {"used": self.used.get(key, 0), "limit": 1000}
        self.index = {
            "v-1": {"voice_id": "v-1", "name": "她的声音", "category": "cloned"},
            "premade-1": {"voice_id": "premade-1", "name": "Rachel", "category": "premade"},
        }
        self.server.official_voice_index = self.index
        self.server.official_voice_map = lambda: (self.index, None)
        self.client.official_subscription = lambda key=None, key_only=False: {
            "tier": "creator",
            "status": "active",
            "voice_limit": 30,
            "character_limit": 131000,
            "can_use_instant_voice_cloning": True,
        }
        self.client.remember_official_voice_holder("v-1", "key-a")
        for key in ("key-a", "key-b", "key-c"):
            self.client.remember_official_voice_holder("premade-1", key)
        self.bundle = os.path.join(self.clone_dir, "v-1")
        os.makedirs(os.path.join(self.bundle, "samples"))
        with open(os.path.join(self.bundle, "samples", "01.bin"), "wb") as stream:
            stream.write(b"ID3-original")
        with open(os.path.join(self.bundle, "meta.json"), "w", encoding="utf-8") as stream:
            json.dump({"name": "她的声音", "samples": [{"file": "01.bin"}]}, stream)
        self.copies = iter(["copy-1", "copy-2", "copy-3"])
        self.client.official_voice_add = Mock(side_effect=lambda name, samples, key=None: next(self.copies))

    def key_id(self, key):
        return self.client.official_key_id(key)

    def test_a_dead_account_leaves_the_pool_and_its_voices_are_rebuilt_elsewhere(self):
        self.slots["key-b"] = (30, 30)
        self.server.official_account_set(self.key_id("key-a"), state="dead")
        self.assertEqual(self.server.cfg.official_keys, ("key-b", "key-c"))
        self.assertEqual(self.server.official_account_entry(self.key_id("key-a"))["rescue"], ["v-1"])
        self.assertFalse(self.client.official_voice_holders_of("v-1"))

        results = self.server.official_account_rescue()

        self.assertEqual([item["status"] for item in results], ["rescued"])
        self.assertEqual(self.client.official_voice_add.call_args.args[2], "key-c")
        self.assertEqual(self.client.official_voice_for("key-c", "v-1"), "copy-1")
        self.assertEqual(self.server.official_account_entry(self.key_id("key-a"))["rescue"], [])
        with open(os.path.join(self.bundle, "voiceprint-checks.json"), encoding="utf-8") as stream:
            self.assertEqual([check["kind"] for check in json.load(stream)], ["rescue"])

    def test_an_account_near_its_end_drains_and_takes_no_new_voices(self):
        self.used["key-a"] = 0
        self.server.official_account_set(self.key_id("key-a"), expires=int(mod.time.time()) + 3 * 86400)
        self.assertEqual(self.server.official_account_state(self.key_id("key-a")), "draining")
        self.assertEqual(self.server.official_clone_key(), "key-c")

        results = self.server.official_account_drain()

        self.assertEqual([item["status"] for item in results], ["drained"])
        self.assertEqual(self.client.official_voice_for("key-c", "v-1"), "copy-1")
        # The old account still holds the voice, as the fallback.
        keys, _, _ = self.server._official_credit_plan(1, "v-1")
        self.assertEqual(keys, ["key-c", "key-a"])
        self.assertEqual(self.server.official_account_drain(), [])

    def test_a_drifted_drain_copy_is_retried_until_the_end_is_close(self):
        self.server.official_voice_add_checked = Mock(
            side_effect=lambda name, samples, key, directory: (
                next(self.copies),
                {"status": "review", "score": 0.8, "bar": 0.9, "passed": False},
            )
        )
        discarded = []
        self.server.official_voice_discard = discarded.append
        self.server.official_account_set(self.key_id("key-a"), expires=int(mod.time.time()) + 5 * 86400)

        self.assertEqual([item["status"] for item in self.server.official_account_drain()], ["retry"])
        self.assertEqual(discarded, ["copy-1"])
        self.assertEqual(self.client.official_voice_for("key-c", "v-1"), "v-1")

        self.server.official_account_set(self.key_id("key-a"), expires=int(mod.time.time()) + 86400)
        self.assertEqual([item["status"] for item in self.server.official_account_drain()], ["drained"])
        self.assertEqual(self.client.official_voice_for("key-c", "v-1"), "copy-2")

    def test_spare_and_team_accounts_stay_out_of_the_public_pool(self):
        self.server.official_account_set(self.key_id("key-b"), state="spare")
        self.server.official_account_set(self.key_id("key-c"), team="team-1")
        self.assertEqual(self.server.official_clone_key(), "key-a")
        keys, _, _ = self.server._official_credit_plan(1)
        self.assertEqual(keys, ["key-a"])
        self.assertEqual({self.client.pick_official_key() for _ in range(3)}, {"key-a"})
        self.assertNotIn("key-c", self.server.cfg.official_keys)
        self.assertNotIn("key-c", self.client.official_keys_available())
        self.assertEqual(self.server.official_clone_key("team-1"), "key-c")
        self.assertEqual(
            self.server.official_package_key(self.key_id("key-c")[:8], "team-1"),
            "key-c",
        )
        opener = PooledOpener({"key-c": (b"ID3-package", "audio/mpeg")})
        self.client.official_opener = opener
        public_keys = self.server.cfg.official_keys
        self.server.cfg.official_keys = ()
        self.client.official_keys = ()
        self.assertEqual(
            self.client.official_speech(
                "eleven_v4", "package-voice", "hi", key="key-c", key_only=True
            ),
            b"ID3-package",
        )
        self.assertEqual(opener.used, ["key-c"])
        self.server.cfg.official_keys = public_keys
        self.client.official_keys = public_keys

        self.assertEqual(self.server.official_move_target("team-1"), "key-c")
        self.slots["key-a"] = (30, 30)
        # The public pool is full, so the spare is put into service.
        self.assertEqual(self.server.official_move_target(""), "key-b")
        self.assertEqual(self.server.official_account_state(self.key_id("key-b")), "active")

    def test_a_cloning_disabled_account_stays_available_but_cannot_take_new_clones(self):
        self.client.official_subscription = lambda key=None, key_only=False: {
            "tier": "payg",
            "status": "active",
            "voice_limit": 3,
            "character_limit": 10000,
            "can_use_instant_voice_cloning": False,
        }

        self.server.official_account_probe("key-a")
        self.server.official_account_probe("key-a")

        self.assertEqual(self.server.official_account_state(self.key_id("key-a")), "active")
        self.assertIn("key-a", self.client.official_keys_available())
        self.assertFalse(self.server.official_account_entry(self.key_id("key-a"))["health"]["can_clone"])
        self.slots["key-a"] = (0, 30)
        self.slots["key-b"] = (30, 30)
        self.slots["key-c"] = (30, 30)
        self.assertNotEqual(self.server.official_clone_key(), "key-a")
        self.assertIsNone(self.server.official_move_target(""))

    def test_team_account_quota_checks_do_not_depend_on_the_public_pool(self):
        self.server.official_account_set(self.key_id("key-c"), team="team-1")
        self.server.cfg.official_keys = ()
        self.client.official_keys = ()
        self.client.official_slots_cache.clear()
        self.server.official_accounts.clear()
        subscription = {
            "tier": "creator",
            "status": "active",
            "voice_limit": 30,
            "voice_slots_used": 10,
            "character_limit": 1000,
            "can_use_instant_voice_cloning": True,
        }
        self.client.official_subscription = lambda key=None, key_only=False: dict(subscription)
        self.client.official_user = lambda key=None: {
            "subscription": {"character_count": 100, "character_limit": 1000}
        }
        slots = mod.Client.official_voice_slots.__get__(self.client)
        account = mod.Server.official_account.__get__(self.server)
        self.client.official_voice_slots = slots
        self.server.official_account = account

        self.assertEqual(slots("key-c"), (10, 30))
        self.assertEqual(account("key-c"), {"used": 100, "limit": 1000})
        self.assertEqual(self.server.official_move_target("team-1"), "key-c")

        subscription["voice_slots_used"] = 30
        self.client.official_slots_cache.clear()
        self.assertIsNone(self.server.official_move_target("team-1"))

    def test_reactivating_an_account_invalidates_the_voice_catalogue(self):
        self.server.invalidate_official_voices = Mock()
        self.server.official_account_set(self.key_id("key-a"), state="dead")
        self.server.invalidate_official_voices.reset_mock()
        self.server.official_account_set(self.key_id("key-a"), state="active")
        self.server.invalidate_official_voices.assert_called_once_with()

    def test_two_refusals_in_a_row_mark_the_account_dead_and_rescue_its_voices(self):
        healthy = self.client.official_subscription

        def subscription(key=None, key_only=False):
            if key == "key-a":
                raise mod.OfficialAPIError(401)
            if key == "key-b":
                raise mod.OfficialAPIError(0)
            return healthy(key, key_only)

        self.client.official_subscription = subscription
        first = self.server.official_account_sweep()
        self.assertEqual(first["accounts"][self.key_id("key-a")[:8]]["strikes"], 1)
        # A transport failure says nothing about the account.
        self.assertEqual(first["accounts"][self.key_id("key-b")[:8]], {})
        self.assertIn("key-a", self.server.cfg.official_keys)

        second = self.server.official_account_sweep()
        entry = self.server.official_account_entry(self.key_id("key-a"))
        self.assertEqual((entry["state"], entry["dead_reason"]), ("dead", "status 401"))
        self.assertNotIn("key-a", self.server.cfg.official_keys)
        self.assertEqual([item["status"] for item in second["rescued"]], ["rescued"])

    def test_an_added_key_is_written_to_the_keys_file_and_never_echoed(self):
        keys_file = os.path.join(self.work, "elevenlabs.keys")
        with open(keys_file, "w", encoding="utf-8") as stream:
            stream.write("key-a\nkey-b\nkey-c")
        self.server.cfg.official_keys_file = keys_file
        new_key = "sk_" + "n" * 40
        adapter = mod.AppServer(("127.0.0.1", 0), self.server)
        thread = threading.Thread(target=lambda: adapter.serve_forever(poll_interval=0.01), daemon=True)
        thread.start()
        self.addCleanup(adapter.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(adapter.shutdown)
        base = f"http://127.0.0.1:{adapter.server_port}/v1/official-accounts"

        def post(path, payload):
            request = Request(
                base + path,
                data=json.dumps(payload).encode(),
                method="POST",
                headers={"Content-Type": "application/json"},
            )
            try:
                with urlopen(request, timeout=5) as response:
                    return response.status, response.read().decode()
            except urllib.error.HTTPError as exc:
                return exc.code, exc.read().decode()

        status, body = post("/add", {"key": new_key, "label": "四号", "expires": "2027-03-01", "state": "spare"})
        self.assertEqual(status, 200)
        self.assertNotIn(new_key, body)
        new_id = self.key_id(new_key)[:8]
        self.assertEqual(json.loads(body)["key_id"], new_id)
        with open(keys_file, encoding="utf-8") as stream:
            self.assertEqual(stream.read().splitlines(), ["key-a", "key-b", "key-c", new_key])
        self.assertIn(new_key, self.server.cfg.official_keys)
        self.assertEqual(json.loads(post("/add", {"key": new_key})[1])["added"], False)

        status, body = post("/" + new_id, {"state": "active", "note": "拼团备用"})
        self.assertEqual(status, 200)
        row = json.loads(body)
        self.assertEqual((row["state"], row["note"], row["label"]), ("active", "拼团备用", "四号"))
        self.assertEqual(row["expires"], mod.official_expiry_unix("2027-03-01"))
        self.assertEqual(mod.official_expiry_unix("2027-03-01"), 1803830400)

        with urlopen(base, timeout=5) as response:
            listed = json.loads(response.read())
        self.assertNotIn(new_key, json.dumps(listed))
        self.assertEqual([row["key_id"] for row in listed["accounts"]][-1], new_id)

        self.client.official_subscription = Mock(side_effect=mod.OfficialAPIError(401))
        status, body = post("/add", {"key": "sk_" + "r" * 40})
        self.assertEqual(status, 400)
        self.assertNotIn("r" * 40, body)
        self.assertEqual(post("/unknown1", {"note": "x"})[0], 404)

    def test_a_package_claims_a_spare_and_its_clones_land_there_first(self):
        spare = self.key_id("key-b")
        self.server.official_account_set(spare, state="spare")

        claim = self.server.official_account_claim({"team": "team-7"})

        self.assertEqual(claim, {"team": "team-7", "key_id": spare[:8], "claimed": True})
        self.assertEqual(self.server.official_account_claim({"team": "team-7"})["claimed"], False)
        self.assertEqual(self.server.official_clone_key("team-7"), "key-b")
        # Everyone else still lands on the public pool.
        self.assertEqual(self.server.official_clone_key(), "key-c")
        self.slots["key-b"] = (30, 30)
        with self.assertRaises(mod.OfficialAPIError):
            self.server.official_clone_key("team-7")
        self.assertIsNone(self.server.official_account_claim({"team": "team-8"})["key_id"])
        with self.assertRaises(mod.OfficialAPIError):
            self.server.official_clone_key("team-8")

        self.assertEqual(
            self.server.official_package_key(spare[:8], "team-7"), "key-b"
        )
        with self.assertRaises(mod.OfficialAPIError):
            self.server.official_package_key(spare[:8], "team-8")
        with self.assertRaises(mod.OfficialAPIError):
            self.server.official_package_key("deadbeef", "team-7")

        released = self.server.official_account_release({"team": "team-7"})

        self.assertEqual(released["released"], [spare[:8]])
        self.assertNotIn(spare, self.client.official_reserved)
        self.assertEqual(self.server.official_account_state(spare), "active")
        with self.assertRaises(ValueError):
            self.server.official_account_claim({"team": "bad team!"})

    def test_a_package_invites_a_member_with_its_own_account_key(self):
        spare = self.key_id("key-b")
        self.server.official_account_set(spare, state="spare")
        self.server.official_account_claim({"team": "team-7"})
        calls = []
        self.client.official_workspace_invite = lambda email, key=None: calls.append((email, key)) or {"status": "ok"}

        result = self.server.official_account_invite({"team": "team-7", "email": "  Member@Example.COM "})

        self.assertEqual(result, {"team": "team-7", "email": "member@example.com", "status": "invited"})
        self.assertEqual(calls, [("member@example.com", "key-b")])
        with self.assertRaises(ValueError):
            self.server.official_account_invite({"team": "team-7", "email": "not-an-email"})
        # An unbound team must not borrow another package's account.
        with self.assertRaises(mod.OfficialAPIError) as unbound:
            self.server.official_account_invite({"team": "team-8", "email": "member@example.com"})
        self.assertEqual(unbound.exception.status, 409)

    def test_an_address_already_in_the_workspace_is_not_a_failure(self):
        self.server.official_account_set(self.key_id("key-a"), state="active", team="team-7")
        self.client.official_workspace_invite = Mock(
            side_effect=mod.OfficialAPIError(400, detail="User already exists in workspace")
        )

        result = self.server.official_account_invite({"team": "team-7", "email": "member@example.com"})

        self.assertEqual(result["status"], "already_member")

    def test_workspace_cleanup_removes_both_invite_and_member(self):
        self.server.official_account_set(self.key_id("key-b"), state="active", team="team-7")
        self.client._official_json = Mock(side_effect=[mod.OfficialAPIError(404), {"status": "ok"}])

        result = self.server.official_account_revoke_invite({"team": "team-7", "email": "member@example.com"})

        self.assertEqual(result["status"], "revoked")
        self.assertEqual(
            [(call.args[0], call.args[1], call.kwargs["key"]) for call in self.client._official_json.call_args_list],
            [("DELETE", "/v1/workspace/invites", "key-b"), ("DELETE", "/v1/workspace/members", "key-b")],
        )

    def test_workspace_cleanup_is_idempotent_without_a_bound_account(self):
        self.client.official_workspace_revoke = Mock()
        result = self.server.official_account_revoke_invite({"team": "team-7", "email": "member@example.com"})
        self.assertEqual(result["status"], "revoked")
        self.client.official_workspace_revoke.assert_not_called()

    def test_workspace_cleanup_failure_keeps_the_account_bound(self):
        self.server.official_account_set(self.key_id("key-b"), state="active", team="team-7")
        self.client._official_json = Mock(side_effect=mod.OfficialAPIError(403))

        with self.assertRaises(mod.OfficialAPIError):
            self.server.official_account_revoke_invite({"team": "team-7", "email": "member@example.com"})

        self.assertEqual(self.server.official_account_entry(self.key_id("key-b"))["team"], "team-7")

    def test_package_speech_http_response_has_valid_headers_and_audio(self):
        self.server.official_account_set(self.key_id("key-b"), state="active", team="team-7")
        self.server.cfg.voice_package_internal_token = "internal-secret"
        self.client.official_speech = Mock(return_value=b"ID3-package")
        adapter = mod.AppServer(("127.0.0.1", 0), self.server)
        thread = threading.Thread(target=lambda: adapter.serve_forever(poll_interval=0.01), daemon=True)
        thread.start()
        self.addCleanup(adapter.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(adapter.shutdown)
        request = Request(
            f"http://127.0.0.1:{adapter.server_port}/v1/internal/voice-package/speech",
            data=json.dumps({"team": "team-7", "key_id": self.key_id("key-b")[:8], "member_id": 1,
                             "request_id": "package-http", "model": "eleven-v4", "voice": "voice-1",
                             "text": "你好"}).encode(),
            method="POST",
            headers={"Content-Type": "application/json", "X-Voice-Package-Internal-Token": "internal-secret"},
        )
        with urlopen(request, timeout=5) as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers["X-Character-Count"], "2")
            self.assertEqual(response.read(), b"ID3-package")

    def test_the_http_revoke_route_removes_invite_and_member(self):
        self.server.official_account_set(self.key_id("key-b"), state="active", team="team-7")
        self.client._official_json = Mock(return_value={"status": "ok"})
        adapter = mod.AppServer(("127.0.0.1", 0), self.server)
        thread = threading.Thread(target=lambda: adapter.serve_forever(poll_interval=0.01), daemon=True)
        thread.start()
        self.addCleanup(adapter.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(adapter.shutdown)
        request = Request(
            f"http://127.0.0.1:{adapter.server_port}/v1/official-accounts/revoke-invite",
            data=json.dumps({"team": "team-7", "email": "member@example.com"}).encode(),
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        with urlopen(request, timeout=5) as response:
            result = json.load(response)
        self.assertEqual(result["status"], "revoked")
        self.assertEqual(
            [(call.args[0], call.args[1], call.kwargs["key"]) for call in self.client._official_json.call_args_list],
            [("DELETE", "/v1/workspace/invites", "key-b"), ("DELETE", "/v1/workspace/members", "key-b")],
        )

    def test_the_http_invite_route_uses_the_bound_account(self):
        self.server.official_account_set(self.key_id("key-b"), state="active", team="team-7")
        self.client.official_workspace_invite = Mock(return_value={"status": "ok"})
        adapter = mod.AppServer(("127.0.0.1", 0), self.server)
        thread = threading.Thread(target=lambda: adapter.serve_forever(poll_interval=0.01), daemon=True)
        thread.start()
        self.addCleanup(adapter.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(adapter.shutdown)
        request = Request(
            f"http://127.0.0.1:{adapter.server_port}/v1/official-accounts/invite",
            data=json.dumps({"team": "team-7", "email": "member@example.com"}).encode(),
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        with urlopen(request, timeout=5) as response:
            result = json.load(response)
        self.assertEqual(result["status"], "invited")
        self.client.official_workspace_invite.assert_called_once_with("member@example.com", key="key-b")


    def test_cancelled_team_cannot_claim_after_restart_or_release_another_team(self):
        spare = self.key_id("key-b")
        self.server.official_account_set(spare, state="spare")
        self.server.official_account_claim({"team": "team-7"})

        result = self.server.official_account_release({"team": "team-7", "cancelled": True})
        self.assertEqual(result["released"], [spare[:8]])
        restarted = mod.Server(mod.Config("127.0.0.1:0"))
        restarted.official_account_set(spare, state="spare")
        with self.assertRaises(mod.OfficialAPIError) as caught:
            restarted.official_account_claim({"team": "team-7"})
        self.assertEqual(caught.exception.status, 409)

        self.assertEqual(restarted.official_account_claim({"team": "team-8"})["key_id"], spare[:8])
        self.assertEqual(
            restarted.official_account_release({"team": "team-7", "cancelled": True})["released"], []
        )
        self.assertEqual(restarted.official_account_entry(spare)["team"], "team-8")

    def test_cancellation_before_delayed_claim_is_durable_without_an_account(self):
        spare = self.key_id("key-b")
        self.server.official_account_set(spare, state="spare")
        self.server.official_account_release({"team": "team-7", "cancelled": True})

        restarted = mod.Server(mod.Config("127.0.0.1:0"))
        with self.assertRaises(mod.OfficialAPIError) as caught:
            restarted.official_account_claim({"team": "team-7"})
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(restarted.official_account_state(spare), "spare")
        self.assertFalse(restarted.official_account_entry(spare).get("team"))

    def test_concurrent_teams_cannot_claim_the_same_spare(self):
        spare = self.key_id("key-b")
        self.server.official_account_set(spare, state="spare")
        start = threading.Barrier(3)
        results = []

        def claim(team):
            start.wait(timeout=5)
            results.append(self.server.official_account_claim({"team": team}))

        threads = [threading.Thread(target=claim, args=(team,)) for team in ("team-7", "team-8")]
        for thread in threads:
            thread.start()
        start.wait(timeout=5)
        for thread in threads:
            thread.join(timeout=5)
            self.assertFalse(thread.is_alive())
        self.assertEqual(len(results), 2)
        winners = [result for result in results if result["key_id"]]
        self.assertEqual(len(winners), 1)
        restarted = mod.Server(mod.Config("127.0.0.1:0"))
        self.assertEqual(restarted.official_account_entry(spare)["team"], winners[0]["team"])

    def test_failed_registry_write_cannot_report_successful_claim_or_cancellation(self):
        spare = self.key_id("key-b")
        self.server.official_account_set(spare, state="spare")
        with patch.object(mod.Path, "replace", side_effect=OSError("disk unavailable")):
            with self.assertRaises(mod.OfficialAPIError):
                self.server.official_account_claim({"team": "team-7"})
        self.assertIn(spare, self.client.official_reserved)
        self.assertEqual(self.server.official_account_claim({"team": "team-7"})["key_id"], spare[:8])

        with patch.object(mod.Path, "replace", side_effect=OSError("disk unavailable")):
            with self.assertRaises(mod.OfficialAPIError):
                self.server.official_account_release({"team": "team-7", "cancelled": True})
        self.assertIn(spare, self.client.official_reserved)
        with self.assertRaises(mod.OfficialAPIError):
            self.server.official_account_claim({"team": "team-7"})
        self.server.official_account_release({"team": "team-7", "cancelled": True})
        restarted = mod.Server(mod.Config("127.0.0.1:0"))
        with self.assertRaises(mod.OfficialAPIError):
            restarted.official_account_claim({"team": "team-7"})

    def test_corrupted_registry_does_not_forget_package_ownership(self):
        self.server._official_registry_path().write_text("{", encoding="utf-8")
        with self.assertRaises(RuntimeError):
            mod.Server(mod.Config("127.0.0.1:0"))

    def test_legacy_registry_and_regular_release_keep_team_reusable(self):
        spare = self.key_id("key-b")
        self.server._official_registry_path().write_text(
            json.dumps({"accounts": {spare: {"state": "active", "team": "team-7"}}}),
            encoding="utf-8",
        )
        restarted = mod.Server(mod.Config("127.0.0.1:0"))
        self.assertEqual(restarted.official_account_claim({"team": "team-7"})["key_id"], spare[:8])
        restarted.official_account_release({"team": "team-7"})
        restarted.official_account_set(spare, state="spare")
        self.assertEqual(restarted.official_account_claim({"team": "team-7"})["key_id"], spare[:8])

    def test_public_migration_cannot_take_a_spare_claimed_while_choosing(self):
        spare = self.key_id("key-b")
        self.server.official_account_set(spare, state="spare")
        self.slots["key-a"] = (30, 30)
        self.slots["key-c"] = (30, 30)
        choose = self.server.official_copy_target

        def claim_before_return(keys, required_slots):
            picked = choose(keys, required_slots)
            if picked == "key-b":
                self.server.official_account_claim({"team": "team-7"})
            return picked

        with patch.object(self.server, "official_copy_target", side_effect=claim_before_return):
            self.assertIsNone(self.server.official_move_target(""))
        self.assertEqual(self.server.official_account_entry(spare)["team"], "team-7")

    def test_cancel_endpoint_rejects_delayed_claim_and_invalid_cancel_flag(self):
        spare = self.key_id("key-b")
        self.server.official_account_set(spare, state="spare")
        adapter = mod.AppServer(("127.0.0.1", 0), self.server)
        thread = threading.Thread(target=lambda: adapter.serve_forever(poll_interval=0.01), daemon=True)
        thread.start()
        self.addCleanup(adapter.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(adapter.shutdown)
        base = f"http://127.0.0.1:{adapter.server_port}/v1/official-accounts"

        def post(path, payload):
            request = Request(base + path, data=json.dumps(payload).encode(), method="POST",
                              headers={"Content-Type": "application/json"})
            try:
                with urlopen(request, timeout=5) as response:
                    return response.status, json.loads(response.read())
            except urllib.error.HTTPError as exc:
                return exc.code, json.loads(exc.read())

        self.assertEqual(post("/release", {"team": "team-7", "cancelled": "false"})[0], 400)
        self.assertEqual(post("/release", {"team": "team-7", "cancelled": True})[0], 200)
        self.assertEqual(post("/claim", {"team": "team-7"})[0], 409)
        self.assertEqual(post("/claim", {"team": "team-8"})[1]["key_id"], spare[:8])
class FakeFishState:
    def __init__(self):
        self.clones = []
        self.clone_auths = []
        self.clone_status = 201
        self.clone_updates = []
        self.deletes = []
        self.metadata = {
            "fishclone0001": {"_id": "fishclone0001", "tags": [], "languages": ["ja"]}
        }
        self.speeches = []
        self.speech_auths = []
        self.designs = []
        self.library_items = []
        self.library_requests = []


class FakeFishHandler(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        pass

    def send_json(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        if self.path.startswith("/model?"):
            self.server.state.library_requests.append(self.path)
            self.send_json(200, {"items": self.server.state.library_items, "has_more": False})
            return
        reference_id = self.path.rsplit("/", 1)[-1]
        payload = self.server.state.metadata.get(reference_id)
        if payload is None:
            self.send_json(404, {"detail": "not found"})
            return
        self.send_json(200, payload)

    def do_PATCH(self):  # noqa: N802
        state = self.server.state
        reference_id = self.path.rsplit("/", 1)[-1]
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        message = BytesParser(policy=policy.default).parsebytes(
            b"Content-Type: " + self.headers["Content-Type"].encode() + b"\r\n\r\n" + body
        )
        tags = []
        title = ""
        for part in message.iter_parts():
            name = part.get_param("name", header="content-disposition")
            if name == "tags":
                tags.append(part.get_payload(decode=True).decode())
            elif name == "title":
                title = part.get_payload(decode=True).decode()
        state.clone_updates.append({"reference_id": reference_id, "tags": tags, "title": title})
        metadata = state.metadata.setdefault(reference_id, {"_id": reference_id})
        metadata["tags"] = tags
        if title:
            metadata["title"] = title
        self.send_json(200, {})

    def do_DELETE(self):  # noqa: N802
        state = self.server.state
        reference_id = self.path.rsplit("/", 1)[-1]
        state.deletes.append(reference_id)
        state.metadata.pop(reference_id, None)
        self.send_json(200, {})

    def do_POST(self):  # noqa: N802
        state = self.server.state
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.path == "/v1/voice-design":
            state.designs.append(
                {"model": self.headers.get("model"), "body": json.loads(body.decode())}
            )
            self.send_json(
                200,
                {
                    "candidates": [
                        {
                            "id": "fish-design-candidate-1",
                            "signature": "v1:fish-signature",
                            "index": 0,
                            "audio_base64": base64.b64encode(b"RIFFdesigned").decode(),
                            "sample_rate": 44100,
                            "duration_ms": 1500,
                            "text": "你好，这是我的新音色。",
                            "language": "zh",
                        }
                    ]
                },
            )
            return
        if self.path == "/model":
            message = BytesParser(policy=policy.default).parsebytes(
                b"Content-Type: " + self.headers["Content-Type"].encode() + b"\r\n\r\n" + body
            )
            fields = {}
            for part in message.iter_parts():
                name = part.get_param("name", header="content-disposition")
                value = part.get_payload(decode=True)
                if name in ("tags", "texts", "voice_design_signatures"):
                    fields.setdefault(name, []).append(value.decode())
                else:
                    fields[name] = value
            state.clones.append(fields)
            state.clone_auths.append(self.headers.get("Authorization"))
            if state.clone_status != 201:
                self.send_json(state.clone_status, {"detail": "clone failed"})
                return
            self.send_json(201, {"_id": f"fishclone{len(state.clones):04d}", "state": "trained", "tags": [], "languages": ["ja"]})
            return
        if self.path == "/v1/tts/stream/with-timestamp":
            state.speeches.append(
                {"model": self.headers.get("model"), "body": json.loads(body.decode())}
            )
            state.speech_auths.append(self.headers.get("Authorization"))
            events = [
                {
                    "audio_base64": base64.b64encode(b"ID3first").decode(),
                    "content": "晚安",
                    "alignment": {"segments": [{"text": "晚安", "start": 0.0, "end": 0.4}], "audio_duration": 0.4},
                    "chunk_seq": 0,
                    "chunk_audio_offset_sec": 0.0,
                },
                {
                    "audio_base64": base64.b64encode(b"second").decode(),
                    "content": "你好",
                    "alignment": {"segments": [{"text": "你好", "start": 0.0, "end": 0.4}], "audio_duration": 0.4},
                    "chunk_seq": 1,
                    "chunk_audio_offset_sec": 0.4,
                },
            ]
            payload = "".join("data: " + json.dumps(event) + "\n\n" for event in events).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        if self.path == "/v1/tts":
            state.speeches.append(
                {"model": self.headers.get("model"), "body": json.loads(body.decode())}
            )
            state.speech_auths.append(self.headers.get("Authorization"))
            data = b"ID3" + b"\x00" * 64
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        self.send_json(404, {"detail": "not found"})


class FishOfficialRouteTests(unittest.TestCase):
    """语音-官方 speaks on Fish Audio while the ElevenLabs pool is empty."""

    def setUp(self):
        upstream = start_http_server(self, FakeFishHandler)
        upstream.state = FakeFishState()
        self.fish = upstream.state
        work = tempfile.TemporaryDirectory(
            prefix="vibi-fish-test-", dir=os.environ.get("TEMP")
        )
        self.addCleanup(work.cleanup)
        self.root = os.path.join(work.name, "clones")
        sample_dir = os.path.join(self.root, "officialvoice0001")
        os.makedirs(sample_dir)
        with open(os.path.join(sample_dir, "sample.bin"), "wb") as handle:
            handle.write(b"ID3" + b"\x00" * 32)
        with open(os.path.join(sample_dir, "meta.json"), "w", encoding="utf-8") as handle:
            json.dump({"upstream_voice_id": "upstreamvoice0001"}, handle)
        values = {
            "VIBI_API_KEY": "synthetic-upstream-key",
            "VIBI_CACHE_DIR": os.path.join(work.name, "cache"),
            "FISH_BASE_URL": f"http://127.0.0.1:{upstream.server_port}",
            "FISH_API_KEY": "synthetic-fish-key",
            "FISH_MODEL": "s3-pro-free",
            "OFFICIAL_CLONE_DIR": self.root,
            "VIBI_PROXY_URL": "",
            "HTTPS_PROXY": "",
            "https_proxy": "",
            "HTTP_PROXY": "",
            "http_proxy": "",
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        }
        patcher = patch.dict(os.environ, values)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.app = mod.Server(mod.Config("127.0.0.1:0"))
        adapter = mod.AppServer(("127.0.0.1", 0), self.app)
        thread = threading.Thread(
            target=lambda: adapter.serve_forever(poll_interval=0.01), daemon=True
        )
        thread.start()
        self.addCleanup(adapter.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(adapter.shutdown)
        self.base = f"http://127.0.0.1:{adapter.server_port}"

    def request(self, payload, route):
        request = Request(
            self.base + "/v1/audio/speech",
            data=json.dumps(payload).encode(),
            method="POST",
            headers={"Content-Type": "application/json", "X-TTS-Route": route},
        )
        try:
            with urlopen(request, timeout=5) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.read()

    def clone_request(self, name="测试音色", language="Chinese", gender="Male"):
        request = Request(
            self.base + "/v1/official-clones?"
            + urllib.parse.urlencode(
                {
                    "name": name,
                    "filename": "sample.mp3",
                    "language": language,
                    "gender": gender,
                }
            ),
            data=b"ID3" + b"\x00" * 64,
            method="POST",
            headers={"Content-Type": "audio/mpeg"},
        )
        try:
            with urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def lifecycle_request(self, voice_id, action, payload=None, method="POST"):
        request = Request(
            self.base + "/v1/official-clones/" + voice_id + ("/" + action if action else ""),
            data=json.dumps(payload).encode() if payload is not None else None,
            method=method,
            headers={"Content-Type": "application/json"},
        )
        try:
            with urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def quota(self):
        request = Request(
            self.base + "/v1/official-clones/quota",
            method="GET",
        )
        try:
            with urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def test_fish_only_quota_uses_managed_clone_count_without_elevenlabs(self):
        self.app.client.official_subscription = Mock(
            side_effect=AssertionError("Fish quota must not probe ElevenLabs")
        )
        self.app.fish_clones["officialvoice0001"] = {
            "a": self.app.cfg.fish_accounts[0].account_id,
            "r": "fishclone0001",
        }

        status, payload = self.quota()

        self.assertEqual(status, 200)
        self.assertEqual(
            payload,
            {
                "provider": "fish",
                "slots_used": 1,
                "slot_limit": -1,
                "edits_used": 0,
                "edit_limit": -1,
                "reset_unix": 0,
            },
        )
        self.app.official_clone_admit()

    def test_fish_credit_report_uses_the_fish_account_summary(self):
        report = self.app.official_credit_report()
        self.assertEqual(report['provider'], 'fish')
        self.assertEqual(len(report['accounts']), 1)
        self.assertEqual(report['clone_count'], 0)
        self.assertTrue(report['health']['ok'])
        self.assertEqual(report['pool']['total'], 1)
        self.assertEqual(report['pool']['available'], 1)

    def test_elevenlabs_quota_and_edit_gate_remain_when_keys_are_configured(self):
        self.app.cfg.official_keys = ("key-a",)
        self.app.client.official_subscription = Mock(
            return_value={
                "voice_slots_used": 10,
                "voice_limit": 30,
                "voice_add_edit_counter": 95,
                "max_voice_add_edits": 95,
                "next_character_count_reset_unix": 123456,
            }
        )

        status, payload = self.quota()

        self.assertEqual(status, 200)
        self.assertEqual(
            payload,
            {
                "slots_used": 10,
                "slot_limit": 30,
                "edits_used": 95,
                "edit_limit": 95,
                "reset_unix": 123456,
            },
        )
        self.app.client.official_subscription.assert_called_once_with(
            key=None, key_only=False
        )
        with self.assertRaises(mod.OfficialCloneError) as caught:
            self.app.official_clone_admit()
        self.assertEqual(
            (caught.exception.status, caught.exception.code), (429, "edits_exhausted")
        )

    def test_elevenlabs_speech_remains_available_when_fish_is_configured(self):
        self.app.cfg.official_keys = ("key-a",)
        self.app.fish_reference = Mock(
            side_effect=AssertionError("ElevenLabs speech must not select Fish")
        )
        self.app.official_voice_state = lambda _voice: "official"
        self.app.official_models = lambda: {"eleven_v4"}
        self.app.official_voice = lambda _voice: {}
        self.app.official_budget_check = lambda *_args: []
        self.app.official_budget_add = lambda *_args: None
        self.app.client.official_dictionary_fingerprint = lambda _ids: ""
        self.app.client.official_speech = Mock(return_value=b"ID3official")

        data, source = self.app.synthesize(
            "eleven-v4", "officialvoice0001", "hello", route_mode="official"
        )

        self.assertEqual((data, source), (b"ID3official", "official-elevenlabs"))
        self.app.client.official_speech.assert_called_once()
        self.app.fish_reference.assert_not_called()

    def test_elevenlabs_stream_remains_available_when_fish_is_configured(self):
        self.app.cfg.official_keys = ("key-a",)
        self.app.official_voice_state = lambda _voice: "official"
        self.app.official_models = lambda: {"eleven_v4"}
        self.app.official_budget_check = lambda *_args: []
        self.app.official_budget_add = lambda *_args: None
        self.app.client.clear_voice_verification = lambda _voice: None
        response = FakeResponse(b"ID3official", "audio/mpeg")
        self.app.client.official_speech_stream = Mock(return_value=(response, "key-a"))

        stream = self.app.synthesize_official_stream(
            "eleven-v4", "officialvoice0001", "hello", route_mode="official"
        )

        self.assertIsNotNone(stream)
        opened, mime, finish = stream
        self.assertIs(opened, response)
        self.assertEqual(mime, "audio/mpeg")
        finish()
        self.app.client.official_speech_stream.assert_called_once()

    def test_elevenlabs_timestamps_remain_available_when_fish_is_configured(self):
        self.app.cfg.official_keys = ("key-a",)
        self.app.official_voice_state = lambda _voice: "official"
        self.app.official_models = lambda: {"eleven_v4"}
        self.app.official_budget_check = lambda *_args: []
        self.app.official_budget_add = lambda *_args: None
        self.app.client.official_speech_with_timestamps = Mock(
            return_value=({"audio_base64": "SUQz"}, "key-a")
        )

        result = self.app.synthesize_official_with_timestamps(
            "eleven-v4", "officialvoice0001", "hello"
        )

        self.assertEqual(result, {"audio_base64": "SUQz"})
        self.app.client.official_speech_with_timestamps.assert_called_once()

    def test_official_route_clones_once_and_speaks_on_fish(self):
        payload = {
            "model": "eleven-v4",
            "input": "[轻笑]你回来了。",
            "voice": "officialvoice0001",
        }
        status, audio = self.request(payload, "official")
        self.assertEqual(status, 200)
        self.assertTrue(audio.startswith(b"ID3"))
        self.assertEqual(len(self.fish.clones), 1)
        self.assertEqual(self.fish.clones[0]["train_mode"], b"fast")
        self.assertEqual(self.fish.speeches[0]["model"], "s3-pro-free")
        self.assertEqual(self.fish.speeches[0]["body"]["reference_id"], "fishclone0001")
        # The tags reach Fish instead of being stripped for the MiniMax path.
        self.assertIn("[轻笑]", self.fish.speeches[0]["body"]["text"])

        status, _audio = self.request(
            {"model": "eleven-v4", "input": "再说一句别的。", "voice": "officialvoice0001"},
            "official",
        )
        self.assertEqual(status, 200)
        self.assertEqual(len(self.fish.clones), 1)
        self.assertEqual(self.fish.speeches[1]["body"]["reference_id"], "fishclone0001")

    def test_fish_speech_detects_the_text_language(self):
        cases = (
            ("你好，今天过得怎么样？", "zh"),
            ("おかえりなさい。今日はどうでしたか。", "ja"),
            ("어서 와. 오늘 하루는 어땠어?", "ko"),
        )
        for text, expected in cases:
            with self.subTest(text=text):
                status, _audio = self.request(
                    {"model": "eleven-v4", "input": text, "voice": "officialvoice0001"},
                    "official",
                )
                self.assertEqual(status, 200)
                self.assertEqual(self.fish.speeches[-1]["body"]["language"], expected)

    def test_fish_speech_text_script_wins_over_a_wrong_language_hint(self):
        status, _audio = self.request(
            {
                "model": "eleven-v4",
                "input": "你回来啦。",
                "voice": "officialvoice0001",
                "language": "en",
            },
            "official",
        )
        self.assertEqual(status, 200)
        self.assertEqual(self.fish.speeches[-1]["body"]["language"], "zh")

    def test_fish_speech_keeps_a_matching_regional_language_hint(self):
        status, _audio = self.request(
            {
                "model": "eleven-v4",
                "input": "你回来啦。",
                "voice": "officialvoice0001",
                "language": "zh-TW",
            },
            "official",
        )
        self.assertEqual(status, 200)
        self.assertEqual(self.fish.speeches[-1]["body"]["language"], "zh-TW")

    def test_fish_clone_tags_use_site_gender_and_inferred_language(self):
        meta_path = os.path.join(self.root, "officialvoice0001", "meta.json")
        with open(meta_path, "w", encoding="utf-8") as handle:
            json.dump(
                {
                    "upstream_voice_id": "upstreamvoice0001",
                    "labels": {"language": "Chinese", "gender": "Female"},
                },
                handle,
            )

        status, _audio = self.request(
            {"model": "eleven-v4", "input": "你好。", "voice": "officialvoice0001"},
            "official",
        )

        self.assertEqual(status, 200)
        self.assertEqual(self.fish.clones[0]["tags"], ["chinese", "female"])
        self.assertEqual(
            self.fish.clone_updates,
            [{"reference_id": "fishclone0001", "tags": ["japanese", "female"], "title": ""}],
        )
        self.assertEqual(
            self.app.fish_clones["officialvoice0001"]["t"], ["japanese", "female"]
        )

    def test_existing_fish_clone_gets_its_inferred_language_tag_once(self):
        self.app.fish_clones["officialvoice0001"] = {
            "a": self.app.cfg.fish_accounts[0].account_id,
            "r": "fishclone0001",
        }

        for text in ("你好。", "再说一句。"):
            status, _audio = self.request(
                {"model": "eleven-v4", "input": text, "voice": "officialvoice0001"},
                "official",
            )
            self.assertEqual(status, 200)

        self.assertEqual(
            self.fish.clone_updates,
            [{"reference_id": "fishclone0001", "tags": ["japanese"], "title": ""}],
        )
        self.assertEqual(self.app.fish_clones["officialvoice0001"]["t"], ["japanese"])

    def test_upstream_id_uses_the_permanent_site_bundle_and_fish_clone(self):
        status, audio = self.request(
            {"model": "eleven-v4", "input": "hello", "voice": "upstreamvoice0001"},
            "official",
        )
        self.assertEqual(status, 200)
        self.assertTrue(audio.startswith(b"ID3"))
        self.assertEqual(len(self.fish.clones), 1)
        self.assertIn("officialvoice0001", self.app.fish_clones)
        self.assertNotIn("upstreamvoice0001", self.app.fish_clones)

    def test_fish_voice_availability_is_pure_and_checks_existing_routes(self):
        self.assertFalse(self.app.fish_voice_available("nosamplevoice0001"))
        self.assertTrue(self.app.fish_voice_available("officialvoice0001"))
        self.assertTrue(self.app.fish_voice_available("fish_direct0001"))

        self.app.fish_clones["mappedvoice0001"] = {
            "a": self.app.cfg.fish_accounts[0].account_id,
            "r": "fishclone0001",
        }
        self.app.fish_clones["orphanvoice0001"] = {
            "a": "retired-account",
            "r": "fishclone0002",
        }
        self.assertTrue(self.app.fish_voice_available("mappedvoice0001"))
        self.assertFalse(self.app.fish_voice_available("orphanvoice0001"))
        self.assertEqual(self.fish.clones, [])
        self.assertEqual(self.fish.speeches, [])

    def test_voice_without_a_sample_fails_instead_of_using_third_party(self):
        payload = {"model": "eleven-v4", "input": "hello", "voice": "nosamplevoice0001"}
        for _attempt in range(2):
            status, body = self.request(payload, "official")
            self.assertEqual(status, 400)
            error = json.loads(body)["error"]
            self.assertEqual(error["code"], "speech_input_invalid")
            self.assertIn("刷新音色列表", error["message"])
        # The timestamps route answers the same way instead of dropping the
        # connection, which is what an uncaught Fish error used to do.
        request = Request(
            self.base + "/v1/audio/speech/with-timestamps",
            data=json.dumps(payload).encode(),
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urlopen(request, timeout=5)
        self.assertEqual(caught.exception.code, 400)
        # A missing take is permanent, so it must never enter the retryable
        # clone-failure cooldown that used to answer these calls with 502.
        self.assertEqual(self.app.fish_failures, {})
        self.assertEqual(self.fish.clones, [])
        self.assertEqual(self.fish.speeches, [])

    def test_fish_clone_failure_does_not_fall_back(self):
        self.fish.clone_status = 503
        payload = {"model": "eleven-v4", "input": "hello", "voice": "officialvoice0001"}
        for _attempt in range(2):
            status, _body = self.request(payload, "official")
            self.assertEqual(status, 502)
        self.assertEqual(len(self.fish.clones), 1)
        self.assertEqual(self.fish.speeches, [])

    def test_fish_only_clone_create_keeps_sample_and_returns_site_id(self):
        self.app.client.official_voice_add = Mock(
            side_effect=AssertionError("Fish-only clone must not call ElevenLabs")
        )

        status, payload = self.clone_request()

        self.assertEqual(status, 200)
        voice_id = payload["voice_id"]
        self.assertTrue(voice_id.startswith("a"))
        self.assertTrue(os.path.isfile(os.path.join(self.root, voice_id, "sample.bin")))
        self.assertEqual(self.fish.clones[0]["title"], "测试音色".encode())
        self.assertIn(voice_id, self.app.fish_clones)
        self.app.client.official_voice_add.assert_not_called()
        status, audio = self.request(
            {"model": "eleven-v4", "input": "你好。", "voice": voice_id},
            "official",
        )
        self.assertEqual(status, 200)
        self.assertTrue(audio.startswith(b"ID3"))

    def test_fish_only_clone_lifecycle_renames_stows_restores_and_deletes(self):
        status, payload = self.clone_request(name="生命周期")
        self.assertEqual(status, 200)
        voice_id = payload["voice_id"]

        status, _ = self.lifecycle_request(
            voice_id,
            "rename",
            {"upstream_voice_id": voice_id, "name": "新名字"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(self.fish.clone_updates[-1]["title"], "新名字")

        status, _ = self.lifecycle_request(
            voice_id, "stow", {"upstream_voice_id": voice_id}
        )
        self.assertEqual(status, 200)
        self.assertNotIn(voice_id, self.app.fish_clones)
        self.assertEqual(len(self.fish.deletes), 1)
        self.assertTrue(os.path.isfile(os.path.join(self.root, voice_id, "sample.bin")))

        status, restored = self.lifecycle_request(
            voice_id, "restore", {"name": "新名字"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(restored["voice_id"], voice_id)
        self.assertIn(voice_id, self.app.fish_clones)
        self.assertEqual(len(self.fish.clones), 2)

        status, _ = self.lifecycle_request(voice_id, "", method="DELETE")
        self.assertEqual(status, 200)
        self.assertNotIn(voice_id, self.app.fish_clones)
        self.assertFalse(os.path.exists(os.path.join(self.root, voice_id)))
        self.assertEqual(len(self.fish.deletes), 2)

    def test_fish_stream_returns_open_audio_and_finishes_once(self):
        stream = self.app.synthesize_official_stream(
            "eleven-v4", "officialvoice0001", "你好。", route_mode="official"
        )
        self.assertIsNotNone(stream)
        response, mime, finish = stream
        self.assertEqual(mime, "audio/mpeg")
        self.assertTrue(response.read().startswith(b"ID3"))
        finish()
        finish()

    def test_fish_timestamps_return_audio_and_absolute_alignment(self):
        request = Request(
            self.base + "/v1/audio/speech/with-timestamps",
            data=json.dumps(
                {"model": "eleven-v4", "input": "晚安你好。", "voice": "officialvoice0001"}
            ).encode(),
            method="POST",
            headers={"Content-Type": "application/json", "X-TTS-Route": "official"},
        )
        with urlopen(request, timeout=10) as response:
            self.assertEqual(response.status, 200)
            payload = json.loads(response.read())
        self.assertEqual(base64.b64decode(payload["audio_base64"]), b"ID3firstsecond")
        self.assertEqual(payload["alignment"]["characters"], ["晚", "安", "你", "好"])
        self.assertEqual(payload["alignment"]["character_start_times_seconds"][-1], 0.6)
        self.assertEqual(payload["normalized_alignment"], payload["alignment"])

    def test_fish_speech_maps_speed_and_stability(self):
        status, _ = self.request(
            {
                "model": "eleven-v4",
                "input": "你好。",
                "voice": "officialvoice0001",
                "voice_settings": {"speed": 1.5, "stability": 0.3},
            },
            "official",
        )
        self.assertEqual(status, 200)
        body = self.fish.speeches[-1]["body"]
        self.assertEqual(body["prosody"], {"speed": 1.5})
        self.assertAlmostEqual(body["temperature"], 0.7)

    def test_fish_speech_applies_site_dictionary_inline(self):
        db_path = os.path.join(os.path.dirname(self.root), "new-api.db")
        db = sqlite3.connect(db_path)
        db.execute(
            "create table user_pronunciation_dicts (dict_id text, rules text)"
        )
        db.execute(
            "insert into user_pronunciation_dicts values (?, ?)",
            (
                "dict-0001",
                json.dumps(
                    [{"string_to_replace": "k8s", "alias": "Kubernetes", "type": "alias"}]
                ),
            ),
        )
        db.commit()
        db.close()
        with patch.object(mod, "NEWAPI_DB_PATH", db_path):
            status, _ = self.request(
                {
                    "model": "eleven-v4",
                    "input": "请看 k8s。",
                    "voice": "officialvoice0001",
                    "pronunciation_dictionary_ids": ["dict-0001"],
                },
                "official",
            )
        self.assertEqual(status, 200)
        self.assertEqual(
            self.fish.speeches[-1]["body"]["pronunciation_dictionary"],
            [{"items": [{"key": "k8s", "value": "Kubernetes", "type": "alias"}]}],
        )

    def test_fish_only_unsupported_media_fails_before_upstream(self):
        with self.assertRaises(mod.SpeechInputError):
            self.app.sound_generation("雨声")
        with self.assertRaises(mod.SpeechInputError):
            self.app.music("轻音乐")
        self.assertEqual(self.fish.clones, [])
        self.assertEqual(self.fish.speeches, [])

    def test_fish_voice_design_generates_and_saves_candidates(self):
        previews = self.app.voice_design_previews(
            "一个温和的中文男声",
            "你好，这是我的新音色。",
            guidance_scale=2.5,
            language="zh",
            n=2,
            speed=1.1,
            num_step=24,
            seed=42,
        )
        self.assertEqual(len(previews["previews"]), 1)
        preview = previews["previews"][0]
        self.assertEqual(preview["generated_voice_id"], "fish-design-candidate-1")
        self.assertEqual(preview["media_type"], "audio/wav")
        self.assertEqual(preview["duration_secs"], 1.5)
        self.assertEqual(preview["account_id"], self.app.cfg.fish_design_accounts[0].account_id)
        self.assertEqual(self.fish.designs[0]["model"], "voice-design-1")
        self.assertEqual(self.fish.designs[0]["body"]["instruction"], "一个温和的中文男声")
        self.assertEqual(self.fish.designs[0]["body"]["language"], "zh")
        self.assertEqual(self.fish.designs[0]["body"]["n"], 2)

        created = self.app.voice_design_create(
            "设计音色",
            "一个温和的中文男声",
            preview["generated_voice_id"],
            preview["audio_base_64"],
            preview["text"],
            preview["language"],
            preview["signature"],
            preview["account_id"],
        )
        self.assertTrue(created["voice_id"].startswith("a"))
        clone = self.fish.clones[0]
        self.assertEqual(clone["title"], "设计音色".encode())
        self.assertEqual(clone["texts"], ["你好，这是我的新音色。"])
        self.assertEqual(clone["voice_design_signatures"], ["v1:fish-signature"])
        self.assertIn(created["voice_id"], self.app.fish_clones)

    def test_fish_voice_design_rejects_reference_text_over_upstream_limit(self):
        with self.assertRaises(mod.SpeechInputError):
            self.app.voice_design_previews("一个温和的中文男声", "音" * 151)
        self.assertEqual(self.fish.designs, [])

        self.app.voice_design_previews("一个温和的中文男声", "音" * 150)
        self.assertEqual(len(self.fish.designs), 1)

    def test_fish_voice_design_rejects_non_finite_parameters(self):
        for field in ("speed", "guidance_scale", "instruct_guidance_scale"):
            for value in (math.nan, math.inf, -math.inf):
                with self.subTest(field=field, value=value):
                    with self.assertRaises(mod.SpeechInputError):
                        self.app.voice_design_previews(
                            "一个温和的中文男声", **{field: value}
                        )
        self.assertEqual(self.fish.designs, [])

    def test_fish_voice_design_422_is_logged_and_returned_as_bad_request(self):
        secret = self.app.cfg.fish_design_accounts[0].api_key
        error = urllib.error.HTTPError(
            "http://fish.test/v1/voice-design",
            422,
            "Unprocessable Entity",
            {},
            io.BytesIO(
                json.dumps(
                    [
                        {
                            "loc": ["body", "reference_text"],
                            "msg": f"too long for {secret}",
                        }
                    ]
                ).encode()
            ),
        )
        with patch.object(self.app.client.opener, "open", side_effect=error):
            with self.assertLogs(mod.LOG, level="WARNING") as logs:
                with self.assertRaises(mod.FishAPIError) as raised:
                    self.app.voice_design_previews("一个温和的中文男声")

        self.assertEqual(raised.exception.status, 422)
        self.assertEqual(raised.exception.client_status, 400)
        self.assertIn("参考文本", str(raised.exception))
        self.assertIn("reference_text", logs.output[0])
        self.assertNotIn(secret, logs.output[0])

    def test_fish_library_lists_public_trained_voices(self):
        self.fish.library_items = [
            {
                "_id": "a" * 32,
                "type": "tts",
                "title": "Fish Library Voice",
                "description": "Public voice",
                "state": "trained",
                "visibility": "public",
                "licensed": True,
                "languages": ["en"],
                "tags": ["english", "male"],
            },
            {
                "_id": "b" * 32,
                "type": "tts",
                "title": "Private voice",
                "state": "trained",
                "visibility": "private",
                "languages": ["en"],
                "tags": ["english", "male"],
            },
            {
                "_id": "c" * 32,
                "type": "tts",
                "title": "Unlicensed voice",
                "state": "trained",
                "visibility": "public",
                "licensed": False,
                "languages": ["en"],
                "tags": ["english", "male"],
            },
            {
                "_id": "d" * 32,
                "type": "tts",
                "title": "Unlicensed voice",
                "state": "trained",
                "visibility": "public",
                "languages": ["en"],
                "tags": ["english", "male"],
            },
        ]
        payload = self.app.library(
            "shared", search="Fish", page=0, page_size=10, gender="male", language="en"
        )
        self.assertEqual(payload["provider"], "fish")
        self.assertEqual([v["voice_id"] for v in payload["voices"]], ["a" * 32])
        self.assertIn("licensed=true", self.fish.library_requests[0])
        voice = payload["voices"][0]
        self.assertTrue(voice["official"])
        self.assertEqual(voice["provider"], "fish")
        self.assertTrue(voice["licensed"])
        self.assertTrue(voice["preview_proxied"])
        self.assertEqual(voice["preview_url"], "")
        self.assertEqual(voice["source"], "fish")

    def test_fish_default_library_returns_ready_site_presets_not_public_models(self):
        self.app.cloned_voices = Mock(return_value=([], ""))
        payload = self.app.library("default")
        ids = {voice["voice_id"] for voice in payload["voices"]}
        self.assertEqual(ids, {"officialvoice0001"})
        self.assertEqual(payload["source"], "fish")
        self.assertFalse(payload["has_more"])
        voice = payload["voices"][0]
        self.assertEqual(voice["source"], "fish")
        self.assertEqual(voice["provider"], "fish")
        self.assertTrue(voice["official"])
        self.assertTrue(voice["licensed"])
        self.assertTrue(voice["preview_proxied"])
        self.assertEqual(self.fish.library_items, [])

    def test_fish_preview_synthesizes_and_caches_by_reference_model_and_language(self):
        self.fish.metadata["a" * 32] = {"_id": "a" * 32, "licensed": True}
        self.fish.library_items = [
            {
                "_id": "a" * 32,
                "type": "tts",
                "title": "Chinese Fish Voice",
                "state": "trained",
                "visibility": "public",
                "languages": ["zh"],
            }
        ]

        def preview(language="zh"):
            with urlopen(
                self.base + "/v1/voices/preview?"
                + urllib.parse.urlencode(
                    {"source": "fish", "voice_id": "a" * 32, "model": "s3-pro-free", "language": language}
                ),
                timeout=5,
            ) as response:
                return response.headers.get_content_type(), response.read()

        content_type, audio = preview()
        self.assertEqual(content_type, "audio/mpeg")
        self.assertTrue(audio.startswith(b"ID3"))
        self.assertEqual(self.fish.speeches[-1]["body"]["reference_id"], "a" * 32)
        self.assertEqual(self.fish.speeches[-1]["body"]["text"], "你好，这是我的声音。")
        self.assertEqual(self.fish.speeches[-1]["body"]["language"], "zh")
        preview()
        self.assertEqual(len(self.fish.speeches), 1)
        preview("en")
        self.assertEqual(len(self.fish.speeches), 2)
        self.assertEqual(self.fish.speeches[-1]["body"]["language"], "en")
        self.assertIn("Hello", self.fish.speeches[-1]["body"]["text"])

    def test_fish_preview_rejects_a_reference_without_an_explicit_license(self):
        self.fish.metadata["a" * 32] = {"_id": "a" * 32}
        request = Request(
            self.base + "/v1/voices/preview?"
            + urllib.parse.urlencode({"source": "fish", "voice_id": "a" * 32}),
            method="GET",
        )
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urlopen(request, timeout=5)
        self.assertEqual(caught.exception.code, 400)
        self.assertEqual(self.fish.speeches, [])

    def test_fish_account_report_has_no_elevenlabs_slot_semantics(self):
        self.app.fish_clones = {
            "site-1": {"a": self.app.cfg.fish_accounts[0].account_id, "r": "reference-1"}
        }
        report = self.app.official_account_report()
        self.assertEqual(report["provider"], "fish")
        self.assertEqual(report["clone_count"], 1)
        self.assertEqual(report["official_error"], "")
        self.assertEqual(len(report["accounts"]), 1)
        self.assertEqual(report["accounts"][0]["clones"], 1)
        self.assertRegex(report["accounts"][0]["account_id"], r"^[0-9a-f]{8}$")
        self.assertEqual(report["accounts"][0]["label"], "Fish 1")
        self.assertEqual(report["accounts"][0]["state"], "active")
        self.assertNotIn("key_id", report["accounts"][0])
        self.assertNotIn("synthetic-fish-key", json.dumps(report))

    def test_fish_library_reference_id_synthesizes_directly(self):
        status, audio = self.request(
            {"model": "eleven-v4", "input": "Hello.", "voice": "a" * 32},
            "official",
        )
        self.assertEqual(status, 200)
        self.assertTrue(audio.startswith(b"ID3"))
        self.assertEqual(self.fish.speeches[-1]["body"]["reference_id"], "a" * 32)

    def test_fish_catalog_lists_only_ready_official_voices(self):
        self.app.cloned_voices = Mock(return_value=([], ""))
        self.app.cfg.voice_catalog = Mock(
            return_value=[
                {
                    "voice_id": "thirdpartyvoice1",
                    "name": "Third-party preset",
                    "labels": {"language": "zh", "gender": "Female"},
                    "aliases": [],
                }
            ]
        )
        payload = self.app.catalog()
        ids = {item["voice_id"] for item in payload["voices"]}
        self.assertIn("officialvoice0001", ids)
        self.assertIn("thirdpartyvoice1", ids)
        self.assertNotIn("nosamplevoice0001", ids)
        self.assertEqual(payload["official_provider"], "fish")
        self.assertTrue(payload["official_capabilities"]["timestamps"])
        self.assertTrue(payload["official_capabilities"]["voice_design"])
        for capability in (
            "music", "sound_generation", "audio_isolation",
            "voice_changer", "realtime_stt",
        ):
            self.assertIs(payload["official_capabilities"][capability], False)
        official = next(
            item for item in payload["voices"] if item["voice_id"] == "officialvoice0001"
        )
        self.assertTrue(official["official"])
        self.assertEqual(official["provider"], "fish")


class FishAccountPoolTests(unittest.TestCase):
    """Several free Fish accounts share the work; a clone stays on its owner."""

    def setUp(self):
        upstream = start_http_server(self, FakeFishHandler)
        upstream.state = FakeFishState()
        self.fish = upstream.state
        work = tempfile.TemporaryDirectory(
            prefix="vibi-fish-pool-", dir=os.environ.get("TEMP")
        )
        self.addCleanup(work.cleanup)
        self.root = os.path.join(work.name, "clones")
        for voice in ("voiceA", "voiceB"):
            os.makedirs(os.path.join(self.root, voice))
            with open(os.path.join(self.root, voice, "sample.bin"), "wb") as handle:
                handle.write(b"ID3" + b"\x00" * 32)
        values = {
            "VIBI_API_KEY": "synthetic-upstream-key",
            "VIBI_CACHE_DIR": os.path.join(work.name, "cache"),
            "FISH_BASE_URL": f"http://127.0.0.1:{upstream.server_port}",
            "FISH_API_KEY": "",
            "FISH_API_KEYS": "fish-key-one,fish-key-two",
            "FISH_MODEL": "s3-pro-free",
            "FISH_USAGE_FILE": os.path.join(work.name, "usage.json"),
            "OFFICIAL_CLONE_DIR": self.root,
            "VIBI_PROXY_URL": "",
            "HTTPS_PROXY": "",
            "https_proxy": "",
            "HTTP_PROXY": "",
            "http_proxy": "",
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        }
        patcher = patch.dict(os.environ, values)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.app = mod.Server(mod.Config("127.0.0.1:0"))
        adapter = mod.AppServer(("127.0.0.1", 0), self.app)
        thread = threading.Thread(
            target=lambda: adapter.serve_forever(poll_interval=0.01), daemon=True
        )
        thread.start()
        self.addCleanup(adapter.server_close)
        self.addCleanup(thread.join, 2)
        self.addCleanup(adapter.shutdown)
        self.base = f"http://127.0.0.1:{adapter.server_port}"

    def speak(self, voice, text):
        request = Request(
            self.base + "/v1/audio/speech",
            data=json.dumps(
                {"model": "eleven-v4", "input": text, "voice": voice}
            ).encode(),
            method="POST",
            headers={"Content-Type": "application/json", "X-TTS-Route": "official"},
        )
        with urlopen(request, timeout=5) as response:
            return response.status

    def test_clones_spread_and_speech_uses_the_owner(self):
        self.assertEqual(self.speak("voiceA", "第一句。"), 200)
        self.assertEqual(self.speak("voiceB", "第二句。"), 200)
        # Round one: A goes on the first account, B on the idle second one.
        self.assertEqual(
            self.fish.clone_auths,
            ["Bearer fish-key-one", "Bearer fish-key-two"],
        )
        # A's second line is spoken by the account that made A's clone.
        self.assertEqual(self.speak("voiceA", "第三句。"), 200)
        self.assertEqual(self.fish.speech_auths[2], "Bearer fish-key-one")

    def test_hot_voices_are_weighed_when_picking_an_account(self):
        first, second = self.app.cfg.fish_accounts
        self.app.fish_clones = {
            "hot1": {"a": first.account_id, "r": "r1"},
            "hot2": {"a": first.account_id, "r": "r2"},
            "cold": {"a": second.account_id, "r": "r3"},
        }
        self.app.fish_usage = {"hot1": 30, "hot2": 20, "cold": 0}
        # The second account holds more clones but less real load.
        self.assertEqual(self.app._fish_pick_account().account_id, second.account_id)
        self.app.fish_usage = {"cold": 80}
        self.assertEqual(self.app._fish_pick_account().account_id, first.account_id)

    def test_paid_speech_account_uses_its_low_latency_model(self):
        paid_file = os.path.join(os.path.dirname(self.app.cfg.cache_dir), "paid.keys")
        with open(paid_file, "w", encoding="utf-8") as handle:
            handle.write("fish-key-paid\n")
        with patch.dict(
            os.environ,
            {
                "FISH_SPEECH_PAID_KEYS_FILE": paid_file,
                "FISH_SPEECH_MODEL": "s3-pro",
                "FISH_SPEECH_LATENCY": "low",
            },
        ):
            cfg = mod.Config("127.0.0.1:0")
        paid = cfg.fish_accounts[0]
        self.assertEqual((paid.model, paid.latency), ("s3-pro", "low"))
        body = self.app.client.fish_speech_body(
            "reference-1", "测试。", latency=paid.latency
        )
        self.assertEqual(body["latency"], "low")

    def test_existing_clone_moves_to_the_low_latency_account(self):
        free = self.app.cfg.fish_accounts[0]
        paid = mod.FishAccount(free.base_url, "fish-key-paid", "s3-pro", "low")
        self.app.cfg.fish_accounts = (paid, *self.app.cfg.fish_accounts)
        self.app.fish_clones = {"voiceA": {"a": free.account_id, "r": "old-reference"}}

        self.assertEqual(self.speak("voiceA", "第一句。"), 200)

        self.assertEqual(self.fish.clone_auths[-1], "Bearer fish-key-paid")
        self.assertEqual(self.fish.speech_auths[-1], "Bearer fish-key-paid")
        self.assertEqual(self.fish.speeches[-1]["model"], "s3-pro")
        self.assertEqual(self.fish.speeches[-1]["body"]["latency"], "low")
        self.assertEqual(
            self.app.fish_clones["voiceA"]["a"], paid.account_id
        )

    def test_paid_credit_exhaustion_rehomes_the_voice_on_free_accounts(self):
        paid = mod.FishAccount(self.app.cfg.fish_accounts[0].base_url, "fish-key-paid", "s3-pro", "low")
        free = self.app.cfg.fish_accounts[0]
        self.app.cfg.fish_accounts = (paid, free)
        self.app.fish_clones = {"voiceA": {"a": paid.account_id, "r": "paid-reference"}}
        self.app.client.fish_speech = Mock(side_effect=[mod.FishAPIError(402), b"ID3ok"])

        audio = self.app.fish_speak("voiceA", paid, "paid-reference", "测试。", "zh")

        self.assertEqual(audio, b"ID3ok")
        self.assertEqual(self.app.client.fish_speech.call_count, 2)
        self.assertNotEqual(self.app.client.fish_speech.call_args.args[0].account_id, paid.account_id)

    def test_public_fish_reference_falls_back_after_paid_credit_runs_out(self):
        free = self.app.cfg.fish_accounts[0]
        paid = mod.FishAccount(free.base_url, "fish-key-paid", "s3-pro", "low")
        self.app.cfg.fish_accounts = (paid, free)
        self.app.client.fish_speech = Mock(side_effect=[mod.FishAPIError(402), b"ID3ok"])
        voice = mod.FISH_VOICE_PREFIX + "a" * 32

        audio = self.app.fish_speak(voice, paid, "a" * 32, "测试。", "zh")

        self.assertEqual(audio, b"ID3ok")
        self.assertEqual(
            self.app.client.fish_speech.call_args.args[0].account_id, free.account_id
        )

    def test_missing_sample_keeps_the_existing_clone_available(self):
        free = self.app.cfg.fish_accounts[0]
        paid = mod.FishAccount(free.base_url, "fish-key-paid", "s3-pro", "low")
        self.app.cfg.fish_accounts = (paid, free)
        self.app.fish_clones = {"voiceA": {"a": free.account_id, "r": "old-reference"}}
        os.remove(os.path.join(self.root, "voiceA", "sample.bin"))
        self.app.client.fish_clone = Mock()

        account, reference = self.app.fish_reference("voiceA")

        self.assertEqual((account.account_id, reference), (free.account_id, "old-reference"))
        self.app.client.fish_clone.assert_not_called()

    def test_failed_migration_keeps_the_existing_clone_available(self):
        free = self.app.cfg.fish_accounts[0]
        paid = mod.FishAccount(free.base_url, "fish-key-paid", "s3-pro", "low")
        self.app.cfg.fish_accounts = (paid, free)
        self.app.fish_clones = {"voiceA": {"a": free.account_id, "r": "old-reference"}}
        self.app.client.fish_clone = Mock(side_effect=mod.FishAPIError(402))

        with self.assertRaises(mod.FishAPIError):
            self.app.fish_reference("voiceA")

        self.assertEqual(self.app.fish_clones["voiceA"]["r"], "old-reference")

    def test_failed_sample_conversion_keeps_the_existing_clone_mapping(self):
        free = self.app.cfg.fish_accounts[0]
        paid = mod.FishAccount(free.base_url, "fish-key-paid", "s3-pro", "low")
        self.app.cfg.fish_accounts = (paid, free)
        self.app.fish_clones = {"voiceA": {"a": free.account_id, "r": "old-reference"}}
        with open(os.path.join(self.root, "voiceA", "sample.bin"), "wb") as handle:
            handle.write(b"\x00\x00\x00\x18ftypM4A ")
        self.app._fish_convert_sample = Mock(return_value=b"")

        with self.assertRaises(mod.FishAPIError):
            self.app.fish_reference("voiceA")

        self.assertEqual(self.app.fish_clones["voiceA"]["r"], "old-reference")

    def test_fish_preview_falls_back_after_paid_credit_runs_out(self):
        free = self.app.cfg.fish_accounts[0]
        paid = mod.FishAccount(free.base_url, "fish-key-paid", "s3-pro", "low")
        self.app.cfg.fish_accounts = (paid, free)
        self.app.client.fish_speech = Mock(side_effect=[mod.FishAPIError(402), b"ID3ok"])
        voice = mod.FISH_VOICE_PREFIX + "a" * 32

        mime, audio = self.app.fish_preview(voice, "eleven-v4", "zh")

        self.assertEqual((mime, audio), ("audio/mpeg", b"ID3ok"))
        self.assertEqual(
            self.app.client.fish_speech.call_args.args[0].account_id, free.account_id
        )

    def test_fish_stream_falls_back_after_paid_credit_runs_out(self):
        free = self.app.cfg.fish_accounts[0]
        paid = mod.FishAccount(free.base_url, "fish-key-paid", "s3-pro", "low")
        self.app.cfg.fish_accounts = (paid, free)
        self.app.fish_clones = {"voiceA": {"a": paid.account_id, "r": "paid-reference"}}
        response = Mock(headers={"Content-Type": "audio/mpeg"})
        self.app.client.fish_open_speech = Mock(
            side_effect=[mod.FishAPIError(402), response]
        )

        opened, mime, finish = self.app.synthesize_official_stream(
            "eleven-v4", "voiceA", "测试。"
        )
        finish()

        self.assertIs(opened, response)
        self.assertEqual(mime, "audio/mpeg")
        self.assertEqual(
            self.app.client.fish_open_speech.call_args.args[0].account_id,
            free.account_id,
        )

    def test_fish_timestamps_fall_back_after_paid_credit_runs_out(self):
        free = self.app.cfg.fish_accounts[0]
        paid = mod.FishAccount(free.base_url, "fish-key-paid", "s3-pro", "low")
        self.app.cfg.fish_accounts = (paid, free)
        self.app.fish_clones = {"voiceA": {"a": paid.account_id, "r": "paid-reference"}}
        self.app.client.fish_speech_with_timestamps = Mock(
            side_effect=[mod.FishAPIError(402), {"audio_base64": "SUQz"}]
        )

        result = self.app.synthesize_official_with_timestamps(
            "eleven-v4", "voiceA", "测试。"
        )

        self.assertEqual(result, {"audio_base64": "SUQz"})
        self.assertEqual(
            self.app.client.fish_speech_with_timestamps.call_args.args[0].account_id,
            free.account_id,
        )
