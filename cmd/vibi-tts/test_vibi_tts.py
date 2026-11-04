#!/usr/bin/env python3
"""Focused tests for the Vibi adapter's routing and library normalisation."""
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from unittest.mock import patch
import urllib.error
from urllib.request import Request, urlopen

import vibi_tts as mod


class FakeClient:
    def __init__(self, poll_results, audio=b"mp3-bytes"):
        self.poll_results = list(poll_results)
        self.audio_bytes = audio
        self.submits = []
        self.calls = []

    def submit(self, target, provider, model, voice, text, settings=None, language=None):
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

    def poll(self, target, task_id):
        result = self.poll_results.pop(0) if self.poll_results else None
        if isinstance(result, Exception):
            raise result
        return "http://audio.example/task.mp3", 3

    def audio(self, audio_url):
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
            [mod.TaskFailed("Generation failed, please try again."), None]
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
                mod.TaskFailed("Generation failed, please try again."),
                mod.TaskFailed("Generation failed, please try again."),
                None,
            ]
        )
        server.cfg.fallback = mod.Upstream("http://fallback.example", "fallback-key")
        data, _ = server.generate("elevenlabs", "eleven_v4", "testvoice", "hello")
        self.assertEqual(data, b"mp3-bytes")
        self.assertEqual(client.submits[-1], "http://fallback.example")
        self.assertEqual(len(client.submits), 3)

    def test_timeout_is_not_retried(self):
        server, client = make_server([TimeoutError("timed out after 120s")])
        with self.assertRaises(TimeoutError):
            server.generate("elevenlabs", "eleven_v4", "testvoice", "hello")
        self.assertEqual(len(client.submits), 1)

    def test_synthesize_uses_retry_path_and_caches(self):
        server, client = make_server(
            [mod.TaskFailed("Generation failed, please try again."), None]
        )
        data, source = server.synthesize("eleven-v4", "testvoice", "same line")
        self.assertEqual(data, b"mp3-bytes")
        self.assertNotEqual(source, "cache")
        cached, cached_source = server.synthesize("eleven-v4", "testvoice", "same line")
        self.assertEqual(cached, b"mp3-bytes")
        self.assertEqual(cached_source, "cache")
        self.assertEqual(len(client.submits), 2)


class PollDetailErrorTests(unittest.TestCase):
    def poll_failure(self, payload):
        client = object.__new__(mod.Client)
        client.cfg = SimpleNamespace(poll_timeout=1, poll_interval=0.001)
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
        self.send_json(202, {"id": f"task-{len(self.server.state.submissions)}"})

    def do_GET(self):  # noqa: N802
        if self.path.startswith("/v1/history/"):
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
                        "result": {"audio_url": self.server.state.audio_url},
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

    def request_speech(self, adapter_url, payload):
        request = Request(
            adapter_url + "/v1/audio/speech",
            data=json.dumps(payload).encode(),
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        try:
            with urlopen(request, timeout=3) as response:
                return response.status, response.headers, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.headers, error.read()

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

    def test_http_missing_voice_is_a_nonretryable_400(self):
        adapter_url, upstream = self.make_adapter("missing_voice")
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


if __name__ == "__main__":
    unittest.main()
