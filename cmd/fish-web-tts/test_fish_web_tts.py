from __future__ import annotations

import concurrent.futures
import http.client
import json
import os
import socket
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import fish_web_tts as fw

def mp3_frame(header=b"\xff\xfb\x90\x64", size=417):
    return header + b"\x00" * (size - len(header))


AUDIO = b"ID3\x04\x00\x00\x00\x00\x00\x00" + mp3_frame() + mp3_frame()


def http_result(status=200, body=AUDIO, headers=None, too_large=False):
    return fw.HTTPResult(
        status=status,
        body=body,
        headers=headers or {},
        elapsed=0.01,
        too_large=too_large,
    )


def make_config(**overrides):
    values = {
        "api_base": "https://api.fish.audio",
        "token": "token",
        "team": "team",
        "default_voice": fw.DEFAULT_VOICE,
        "default_backend": fw.DEFAULT_BACKEND,
        "proxies": (),
        "listen": "127.0.0.1",
        "port": 0,
        "concurrency": 4,
        "queue_timeout": 0.2,
        "upstream_timeout": 1.0,
        "health_timeout": 0.2,
        "health_success_ttl": 60.0,
        "health_failure_ttl": 10.0,
        "get_retries": 0,
        "max_text_chars": 15000,
        "max_request_bytes": 1024 * 1024,
        "max_audio_bytes": 1024 * 1024,
        "cache_ttl": 3600.0,
        "memory_cache_bytes": 1024 * 1024,
        "disk_cache_bytes": 0,
        "cache_dir": None,
        "circuit_failures": 3,
        "circuit_cooldown": 30.0,
        "auth_cooldown": 300.0,
        "quota_cooldown": 60.0,
        "credits_per_char": 3.0,
        "credit_reserve": 0,
        "service_token": "",
        "allow_unknown_model": False,
        "shutdown_timeout": 1.0,
        "log_level": "CRITICAL",
    }
    values.update(overrides)
    return fw.Config(**values)


class FakeClient:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def request(self, method, path, data=None, timeout=None, max_bytes=None, headers=None, deadline=None):
        self.calls.append((method, path, data, timeout, max_bytes, headers or {}, deadline))
        if not self.responses:
            raise AssertionError("unexpected upstream call")
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        if callable(response):
            return response()
        return response

    def get_with_retry(self, path, timeout, max_bytes, retries, deadline=None):
        return self.request("GET", path, timeout=timeout, max_bytes=max_bytes, deadline=deadline)


class ConfigTests(unittest.TestCase):
    def test_web_session_token_takes_precedence_over_api_token(self):
        with patch.dict(os.environ, {
            "FISH_WEB_TOKEN": "web-session",
            "FISH_TOKEN": "api-key",
            "FISH_TEAM": "team",
        }, clear=True):
            self.assertEqual(fw.Config.from_env().token, "web-session")
        with patch.dict(os.environ, {
            "FISH_TOKEN": "api-key",
            "FISH_TEAM": "team",
        }, clear=True):
            self.assertEqual(fw.Config.from_env().token, "api-key")


class UpstreamClientTests(unittest.TestCase):
    def test_dns_resolution_respects_absolute_deadline(self):
        finished = threading.Event()

        def slow_dns(*_args, **_kwargs):
            time.sleep(0.4)
            finished.set()
            raise socket.gaierror("delayed DNS failure")

        client = fw.UpstreamClient(make_config(api_base="https://example.invalid"))
        started = time.monotonic()
        try:
            with patch("socket.getaddrinfo", side_effect=slow_dns):
                with self.assertRaises(fw.TransportError):
                    client.request("GET", "/", timeout=5, deadline=started + 0.1)
            self.assertLess(time.monotonic() - started, 0.3)
        finally:
            finished.wait(1)

    def test_tls_handshake_respects_absolute_deadline(self):
        from unittest.mock import Mock

        handshake_done = threading.Event()
        raw = Mock()
        tls_sock = Mock()
        tls_sock.do_handshake.side_effect = lambda: handshake_done.wait(1)
        tls_sock.shutdown.side_effect = lambda _how: handshake_done.set()
        context = Mock()
        context.wrap_socket.return_value = tls_sock
        connection = fw.DeadlineHTTPSConnection(
            "example.com", deadline=time.monotonic() + 0.1,
            resolver_slots=threading.BoundedSemaphore(1), context=context,
        )
        started = time.monotonic()
        with patch.object(http.client.HTTPConnection, "connect", lambda self: setattr(self, "sock", raw)):
            try:
                connection.connect()
            except TimeoutError:
                pass
        self.assertLess(time.monotonic() - started, 0.6)
        connection.cancel_deadline()
        connection.close()

    def test_https_proxy_uses_tunnel_host_for_tls(self):
        from unittest.mock import Mock

        raw = Mock()
        tls_sock = Mock()
        context = Mock()
        context.wrap_socket.return_value = tls_sock
        connection = fw.DeadlineHTTPSConnection(
            "127.0.0.1", deadline=time.monotonic() + 1,
            resolver_slots=threading.BoundedSemaphore(1), context=context,
        )
        connection._tunnel_host = "fish.test"
        with patch.object(http.client.HTTPConnection, "connect", lambda self: setattr(self, "sock", raw)):
            connection.connect()
        context.wrap_socket.assert_called_once_with(
            raw, server_hostname="fish.test", do_handshake_on_connect=False
        )
        connection.cancel_deadline()
        connection.close()

    def test_trickling_proxy_connect_is_cut_off_at_deadline(self):
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        port = listener.getsockname()[1]

        def proxy() -> None:
            try:
                connection, _address = listener.accept()
                with connection:
                    connection.settimeout(1)
                    request = b""
                    while b"\r\n\r\n" not in request:
                        chunk = connection.recv(1024)
                        if not chunk:
                            return
                        request += chunk
                    for byte in b"HTTP/1.1 200 Connection established\r\n\r\n":
                        connection.sendall(bytes([byte]))
                        time.sleep(0.03)
            except OSError:
                pass

        thread = threading.Thread(target=proxy, daemon=True)
        thread.start()
        try:
            cfg = make_config(
                api_base="https://example.invalid",
                proxies=(f"http://127.0.0.1:{port}",),
            )
            client = fw.UpstreamClient(cfg)
            started = time.monotonic()
            with self.assertRaises(fw.TransportError):
                client.request("GET", "/", timeout=5, deadline=started + 0.12)
            self.assertLess(time.monotonic() - started, 0.6)
        finally:
            listener.close()
            thread.join(timeout=2)

    def test_retry_loop_respects_absolute_deadline(self):
        client = fw.UpstreamClient(make_config())

        def fail(*_args, **_kwargs):
            time.sleep(0.03)
            raise fw.TransportError("timeout")

        deadline = time.monotonic() + 0.08
        with patch.object(client, "request", side_effect=fail) as request:
            with self.assertRaises(fw.TransportError):
                client.get_with_retry("/task", timeout=1, max_bytes=1024, retries=5, deadline=deadline)
        self.assertLessEqual(request.call_count, 2)
        self.assertEqual(request.call_args.kwargs["deadline"], deadline)

    def test_trickling_response_is_cut_off_at_deadline(self):
        class TrickleHandler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Length", "1000")
                self.end_headers()
                try:
                    for _ in range(100):
                        self.wfile.write(b"x")
                        self.wfile.flush()
                        time.sleep(0.03)
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass

            def log_message(self, _format, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), TrickleHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            cfg = make_config(api_base=f"http://127.0.0.1:{server.server_address[1]}")
            client = fw.UpstreamClient(cfg)
            started = time.monotonic()
            with self.assertRaises(fw.TransportError):
                client.request("GET", "/", timeout=5, deadline=started + 0.12)
            self.assertLess(time.monotonic() - started, 0.6)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


class SynthesisTests(unittest.TestCase):
    def test_paid_post_is_never_retried_on_5xx(self):
        client = FakeClient([http_result(500, b'{"message":"boom"}')])
        app = fw.FishApp(make_config(), client=client)
        with self.assertRaises(fw.AdapterError) as caught:
            app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(caught.exception.status, 502)
        self.assertTrue(caught.exception.submit_unknown)
        self.assertEqual(len(client.calls), 1)

    def test_paid_post_is_never_retried_on_transport_error(self):
        client = FakeClient([fw.TransportError("timeout")])
        app = fw.FishApp(make_config(), client=client)
        with self.assertRaises(fw.AdapterError) as caught:
            app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(caught.exception.status, 502)
        self.assertTrue(caught.exception.submit_unknown)
        self.assertEqual(len(client.calls), 1)

    def test_200_invalid_audio_is_not_cached_or_retried(self):
        client = FakeClient([http_result(200, b"short")])
        app = fw.FishApp(make_config(), client=client)
        with self.assertRaises(fw.AdapterError) as caught:
            app.speech({"model": "drama-3", "input": "hello"})
        self.assertTrue(caught.exception.submit_unknown)
        self.assertEqual(len(client.calls), 1)
        self.assertEqual(app.cache.stats()["memory_entries"], 0)

    def test_invalid_200_with_task_id_is_recovered_without_resubmit(self):
        task_id = "a" * 32
        broken = b"ID3\x04\x00\x00\x00\x00\x00\x00fish.audio task\x00" + task_id.encode() + b"broken"
        client = FakeClient([
            http_result(200, broken),
            http_result(200, json.dumps({"result": "https://platform.r2.fish.audio/tasks/test.mp3"}).encode()),
            http_result(200, AUDIO),
        ])
        app = fw.FishApp(make_config(), client=client)
        data, source = app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(data, AUDIO)
        self.assertEqual(source, "recovered")
        self.assertEqual(sum(1 for call in client.calls if call[0] == "POST"), 1)
        self.assertEqual(len(client.calls), 3)

    def test_transient_audio_fetch_failure_is_retried_within_deadline(self):
        task_url = "https://platform.r2.fish.audio/tasks/test.mp3"
        client = FakeClient([
            http_result(200, b"short", headers={"task-id": "task-123"}),
            http_result(200, json.dumps({"result": task_url}).encode()),
            fw.TransportError("temporary R2 failure"),
            http_result(200, b"short"),
            http_result(200, AUDIO),
        ])
        app = fw.FishApp(make_config(upstream_timeout=3.5), client=client)
        data, source = app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(data, AUDIO)
        self.assertEqual(source, "recovered")
        self.assertEqual(sum(1 for call in client.calls if call[0] == "POST"), 1)
        self.assertEqual(sum(1 for call in client.calls if call[1] == task_url), 3)

    def test_content_type_mismatch_is_not_accepted_as_audio(self):
        client = FakeClient([http_result(200, AUDIO, headers={"content-type": "text/html"})])
        app = fw.FishApp(make_config(), client=client)
        with self.assertRaises(fw.AdapterError) as caught:
            app.speech({"model": "drama-3", "input": "hello"})
        self.assertTrue(caught.exception.submit_unknown)
        self.assertEqual(len(client.calls), 1)

    def test_truncated_mp3_is_not_cached_as_success(self):
        for audio in (b"\xff\xfb\x90\x64", mp3_frame()[:-1]):
            with self.subTest(size=len(audio)):
                client = FakeClient([http_result(200, audio)])
                app = fw.FishApp(make_config(), client=client)
                with self.assertRaises(fw.AdapterError) as caught:
                    app.speech({"model": "drama-3", "input": "hello"})
                self.assertTrue(caught.exception.submit_unknown)
                self.assertEqual(app.cache.stats()["memory_entries"], 0)

    def test_header_task_id_recovers_invalid_audio(self):
        broken = b"ID3\x04\x00\x00\x00\x00\x00\x00fish.audio task\x00broken"
        client = FakeClient([
            http_result(200, broken, headers={"task-id": "task-123"}),
            http_result(200, json.dumps({"result": "https://platform.r2.fish.audio/tasks/test.mp3"}).encode()),
            http_result(200, AUDIO),
        ])
        app = fw.FishApp(make_config(), client=client)
        data, source = app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(data, AUDIO)
        self.assertEqual(source, "recovered")
        self.assertEqual(client.calls[1][1], "/task/task-123/public")
        self.assertEqual(sum(1 for call in client.calls if call[0] == "POST"), 1)

    def test_task_recovery_does_not_extend_submission_deadline(self):
        client = FakeClient([])
        app = fw.FishApp(make_config(), client=client)
        self.assertIsNone(app._recover_task("task-123", time.monotonic() - 1))
        self.assertEqual(len(client.calls), 0)

    def test_malformed_task_url_is_terminal(self):
        client = FakeClient([
            http_result(200, json.dumps({"result": "https://["}).encode()),
        ])
        app = fw.FishApp(make_config(), client=client)
        self.assertIsNone(app._recover_task("task-123", time.monotonic() + 1))
        self.assertEqual(len(client.calls), 1)

    def test_unsafe_header_task_id_is_not_used_in_url(self):
        client = FakeClient([http_result(200, b"short", headers={"task-id": "../../wallet"})])
        app = fw.FishApp(make_config(), client=client)
        with self.assertRaises(fw.AdapterError):
            app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(len(client.calls), 1)

    def test_submission_sends_stable_idempotency_key(self):
        client = FakeClient([fw.TransportError("timeout"), http_result()])
        app = fw.FishApp(make_config(circuit_cooldown=0.01), client=client)
        with self.assertRaises(fw.AdapterError):
            app.speech({"model": "drama-3", "input": "hello"})
        time.sleep(0.02)
        app.speech({"model": "drama-3", "input": "hello"})
        keys = [call[5].get("Idempotency-Key") for call in client.calls]
        self.assertTrue(keys[0])
        self.assertEqual(keys[0], keys[1])

    def test_unknown_model_is_rejected_even_with_valid_voice(self):
        client = FakeClient([])
        app = fw.FishApp(make_config(), client=client)
        with self.assertRaises(fw.InputError):
            app.speech({"model": "not-allowed", "voice": "wangye", "input": "hello"})
        self.assertEqual(len(client.calls), 0)

    def test_credit_guard_rejects_before_paid_submit(self):
        client = FakeClient([])
        app = fw.FishApp(make_config(), client=client)
        app._set_balance(10, 250000)
        with self.assertRaises(fw.AdapterError) as caught:
            app.speech({"model": "drama-3", "input": "four"})
        self.assertEqual(caught.exception.status, 402)
        self.assertEqual(len(client.calls), 0)

    def test_success_decrements_local_credit_estimate(self):
        client = FakeClient([http_result()])
        app = fw.FishApp(make_config(), client=client)
        app._set_balance(100, 250000)
        app.speech({"model": "drama-3", "input": "four"})
        self.assertEqual(app._balance, 88)

    def test_cache_hit_avoids_upstream(self):
        client = FakeClient([http_result()])
        app = fw.FishApp(make_config(), client=client)
        first, source1 = app.speech({"model": "drama-3", "input": "hello"})
        second, source2 = app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(first, second)
        self.assertEqual(source1, "upstream")
        self.assertEqual(source2, "cache")
        self.assertEqual(len(client.calls), 1)

    def test_singleflight_charges_identical_concurrent_requests_once(self):
        started = threading.Event()
        release = threading.Event()

        def blocking():
            started.set()
            release.wait(2)
            return http_result()

        client = FakeClient([blocking])
        app = fw.FishApp(make_config(concurrency=4), client=client)

        def call(_):
            return app.speech({"model": "drama-3", "input": "same text"})

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            futures = [pool.submit(call, i) for i in range(8)]
            self.assertTrue(started.wait(1))
            time.sleep(0.1)
            release.set()
            results = [future.result(timeout=3) for future in futures]

        self.assertEqual(len(client.calls), 1)
        self.assertTrue(all(item[0] == AUDIO for item in results))
        self.assertEqual(sum(1 for item in results if item[1] == "singleflight"), 7)

    def test_queue_timeout_rejects_before_second_upstream_call(self):
        started = threading.Event()
        release = threading.Event()

        def blocking():
            started.set()
            release.wait(2)
            return http_result()

        client = FakeClient([blocking])
        app = fw.FishApp(make_config(concurrency=1, queue_timeout=0.05), client=client)
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            first = pool.submit(app.speech, {"model": "drama-3", "input": "first"})
            self.assertTrue(started.wait(1))
            with self.assertRaises(fw.BusyError) as caught:
                app.speech({"model": "drama-3", "input": "second"})
            self.assertEqual(caught.exception.status, 429)
            release.set()
            first.result(timeout=3)
        self.assertEqual(len(client.calls), 1)

    def test_circuit_opens_after_transport_failures(self):
        client = FakeClient([fw.TransportError("timeout"), fw.TransportError("timeout")])
        app = fw.FishApp(make_config(circuit_failures=2), client=client)
        for _ in range(2):
            with self.assertRaises(fw.AdapterError):
                app.speech({"model": "drama-3", "input": "hello"})
        with self.assertRaises(fw.CircuitOpenError):
            app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(len(client.calls), 2)

    def test_auth_error_opens_circuit_immediately(self):
        client = FakeClient([http_result(401, b'{"message":"Invalid token"}')])
        app = fw.FishApp(make_config(circuit_failures=3), client=client)
        with self.assertRaises(fw.AdapterError) as caught:
            app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(caught.exception.status, 503)
        with self.assertRaises(fw.CircuitOpenError):
            app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(len(client.calls), 1)

    def test_circuit_half_open_recovers_after_cooldown(self):
        client = FakeClient([fw.TransportError("timeout"), http_result()])
        app = fw.FishApp(make_config(circuit_failures=1, circuit_cooldown=0.05), client=client)
        with self.assertRaises(fw.AdapterError):
            app.speech({"model": "drama-3", "input": "hello"})
        with self.assertRaises(fw.CircuitOpenError):
            app.speech({"model": "drama-3", "input": "hello"})
        time.sleep(0.08)
        data, source = app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(data, AUDIO)
        self.assertEqual(source, "upstream")
        self.assertEqual(app.circuit.state()[0], "closed")

    def test_rate_limit_respects_retry_after_and_opens_circuit(self):
        client = FakeClient([http_result(429, b'{"message":"slow down"}', headers={"retry-after": "2"})])
        app = fw.FishApp(make_config(circuit_failures=3), client=client)
        with self.assertRaises(fw.BusyError) as caught:
            app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(caught.exception.status, 429)
        self.assertGreaterEqual(caught.exception.retry_after, 2)
        self.assertEqual(app.circuit.state()[0], "open")
        self.assertEqual(len(client.calls), 1)

    def test_quota_error_opens_circuit(self):
        client = FakeClient([http_result(402, b'{"message":"no credits"}')])
        app = fw.FishApp(make_config(circuit_failures=3), client=client)
        with self.assertRaises(fw.AdapterError) as caught:
            app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(caught.exception.status, 402)
        self.assertEqual(app.circuit.state()[0], "open")

    def test_challenge_is_classified_as_risk_control(self):
        for status in (200, 403):
            client = FakeClient([http_result(status, b'<html>reCAPTCHA challenge-platform</html>', headers={"content-type": "text/html"})])
            app = fw.FishApp(make_config(), client=client)
            with self.assertRaises(fw.AdapterError) as caught:
                app.speech({"model": "drama-3", "input": "hello"})
            self.assertEqual(caught.exception.code, "upstream_risk_control")
            self.assertEqual(app.circuit.state()[0], "open")

    def test_half_open_request_error_resets_circuit(self):
        client = FakeClient([fw.TransportError("timeout"), http_result(400, b'{"message":"bad input"}')])
        app = fw.FishApp(make_config(circuit_failures=1, circuit_cooldown=0.05), client=client)
        with self.assertRaises(fw.AdapterError):
            app.speech({"model": "drama-3", "input": "hello"})
        time.sleep(0.08)
        with self.assertRaises(fw.AdapterError) as caught:
            app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(caught.exception.status, 400)
        self.assertEqual(app.circuit.state()[0], "closed")

    def test_unknown_model_and_voice_are_rejected(self):
        client = FakeClient([])
        app = fw.FishApp(make_config(), client=client)
        with self.assertRaises(fw.InputError):
            app.speech({"model": "unknown", "input": "hello"})
        with self.assertRaises(fw.InputError):
            app.speech({"model": "drama-3", "voice": "not-a-voice", "input": "hello"})
        self.assertEqual(len(client.calls), 0)

    def test_voice_aliases_and_hex_ids(self):
        app = fw.FishApp(make_config(), client=FakeClient([]))
        self.assertEqual(app._resolve("drama-3", "wangye")[1], "a1cbac6e954b4d5cab4023bd03475b68")
        self.assertEqual(app._resolve("drama-3", "alloy")[1], fw.DEFAULT_VOICE)
        self.assertEqual(app._resolve("d34e9fc49df146f5aaf9c23c87d7b15b", "")[1], "d34e9fc49df146f5aaf9c23c87d7b15b")

    def test_request_limits(self):
        app = fw.FishApp(make_config(max_text_chars=10), client=FakeClient([]))
        with self.assertRaises(fw.InputError) as caught:
            app.speech({"model": "drama-3", "input": "x" * 11})
        self.assertEqual(caught.exception.status, 413)
        with self.assertRaises(fw.InputError):
            app.speech({"model": "drama-3", "input": "hello", "response_format": "wav"})

    def test_metrics_include_success_counter(self):
        client = FakeClient([http_result()])
        app = fw.FishApp(make_config(), client=client)
        app.speech({"model": "drama-3", "input": "hello"})
        self.assertIn(b'fish_tts_requests_total{result="success"} 1', app.metrics_payload())


class HealthAndCacheTests(unittest.TestCase):
    def test_shutdown_waits_for_active_request(self):
        app = fw.FishApp(make_config(), client=FakeClient([]))
        app.begin_request()
        finished = threading.Event()
        elapsed = []

        def wait():
            started = time.monotonic()
            app.wait_for_shutdown(1.0)
            elapsed.append(time.monotonic() - started)
            finished.set()

        thread = threading.Thread(target=wait, daemon=True)
        thread.start()
        time.sleep(0.05)
        self.assertFalse(finished.is_set())
        app.end_request(time.monotonic())
        self.assertTrue(finished.wait(1))
        self.assertGreaterEqual(elapsed[0], 0.04)

    def test_redirects_are_not_followed(self):
        handler = fw.NoRedirect()
        self.assertIsNone(handler.redirect_request(None, None, 302, "found", {}, "https://example.com"))

    def test_health_caches_success_and_reports_balance(self):
        client = FakeClient([http_result(200, b'{"balance":123,"total":250000}')])
        app = fw.FishApp(make_config(), client=client)
        status1, payload1 = app.health(force=True)
        status2, _payload2 = app.health(force=False)
        self.assertEqual(status1, 200)
        self.assertEqual(status2, 200)
        self.assertEqual(payload1["balance"], 123)
        self.assertGreater(payload1["checked_at"], 0)
        self.assertEqual(len(client.calls), 1)

    def test_health_failure_returns_503(self):
        client = FakeClient([fw.TransportError("timeout")])
        app = fw.FishApp(make_config(), client=client)
        status, payload = app.health(force=True)
        self.assertEqual(status, 503)
        self.assertFalse(payload["ok"])

    def test_wallet_health_does_not_mutate_synthesis_circuit(self):
        client = FakeClient([
            http_result(500, b'{"message":"boom"}'),
            http_result(500, b'{"message":"boom"}'),
            http_result(200, b'{"balance":123,"total":250000}'),
            http_result(500, b'{"message":"boom"}'),
        ])
        app = fw.FishApp(make_config(circuit_failures=3), client=client)
        for _ in range(2):
            with self.assertRaises(fw.AdapterError):
                app.speech({"model": "drama-3", "input": "hello"})
        status, _payload = app.health(force=True)
        self.assertEqual(status, 200)
        self.assertEqual(app.circuit.state()[0], "closed")
        with self.assertRaises(fw.AdapterError):
            app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(app.circuit.state()[0], "open")
        self.assertEqual(app.wallet_circuit.state()[0], "closed")

    def test_wallet_outage_does_not_open_synthesis_circuit(self):
        client = FakeClient([fw.TransportError("timeout")])
        app = fw.FishApp(make_config(circuit_failures=1), client=client)
        status, _payload = app.health(force=True)
        self.assertEqual(status, 503)
        self.assertEqual(app.wallet_circuit.state()[0], "open")
        self.assertEqual(app.circuit.state()[0], "closed")

    def test_non_loopback_listener_requires_service_token(self):
        with self.assertRaises(ValueError):
            fw.validate_config(make_config(listen="0.0.0.0"))
        with self.assertRaises(ValueError):
            fw.validate_config(make_config(listen="::"))
        fw.validate_config(make_config(listen="127.0.0.1"))
        fw.validate_config(make_config(listen="::1"))
        fw.validate_config(make_config(listen="0.0.0.0", service_token="strong-secret"))

    def test_remote_http_upstream_is_rejected(self):
        with self.assertRaises(ValueError):
            fw.validate_config(make_config(api_base="http://api.example.com"))
        fw.validate_config(make_config(api_base="http://127.0.0.1:8080"))

    def test_health_auth_error_returns_503_and_opens_wallet_circuit(self):
        client = FakeClient([http_result(401, b'{"message":"Invalid token"}')])
        app = fw.FishApp(make_config(), client=client)
        status, payload = app.health(force=True)
        self.assertEqual(status, 503)
        self.assertEqual(payload["status"], "auth_error")
        self.assertEqual(app.wallet_circuit.state()[0], "open")
        self.assertEqual(app.circuit.state()[0], "closed")

    def test_zero_balance_health_returns_503_and_opens_wallet_circuit(self):
        client = FakeClient([http_result(200, b'{"balance":0,"total":250000}')])
        app = fw.FishApp(make_config(), client=client)
        status, payload = app.health(force=True)
        self.assertEqual(status, 503)
        self.assertEqual(payload["status"], "quota_exhausted")
        self.assertFalse(payload["ok"])
        self.assertEqual(app.wallet_circuit.state()[0], "open")
        self.assertEqual(app.circuit.state()[0], "closed")

    def test_health_cache_does_not_mask_open_circuit(self):
        client = FakeClient([http_result(200, b'{"balance":123,"total":250000}')])
        app = fw.FishApp(make_config(circuit_failures=1), client=client)
        status, _payload = app.health(force=True)
        self.assertEqual(status, 200)
        app.circuit.failure(0)
        status, payload = app.health(force=False)
        self.assertEqual(status, 503)
        self.assertEqual(payload["status"], "circuit_open")
        self.assertEqual(len(client.calls), 1)

    def test_valid_mp3_frame_variants(self):
        for header, size in (
            (b"\xff\xfb\x90\x64", 417),  # MPEG-1 layer III, 128 kbps
            (b"\xff\xf3\x80\x64", 208),  # MPEG-2 layer III, 64 kbps
            (b"\xff\xff\x90\x64", 312),  # MPEG-1 layer I, 288 kbps
            (b"\xff\xfd\x90\x64", 417),  # MPEG-1 layer II, 128 kbps
        ):
            with self.subTest(header=header.hex()):
                audio = mp3_frame(header, size) + mp3_frame(header, size)
                self.assertTrue(fw.valid_audio(audio))
                self.assertTrue(fw.valid_audio(audio + b"TAG" + b"\x00" * 125))

    def test_invalid_mp3_headers_are_rejected(self):
        for header in (
            b"\xff\xfb\x00\x64",  # free bitrate
            b"\xff\xfb\xf0\x64",  # invalid bitrate index
            b"\xff\xfb\x9c\x64",  # invalid sample rate
            b"\xff\xfb\x40\x64",  # invalid MPEG version
        ):
            with self.subTest(header=header.hex()):
                self.assertFalse(fw.valid_audio(mp3_frame(header) + mp3_frame(header)))

    def test_truncated_id3_without_audio_frame_is_invalid(self):
        self.assertFalse(fw.valid_audio(b"ID3\x04\x00\x00\x00\x00\x00\x00" + b"\x00" * 100))
        self.assertTrue(fw.valid_audio(AUDIO))

    def test_disk_cache_survives_app_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = make_config(cache_dir=Path(tmp), disk_cache_bytes=1024 * 1024)
            client1 = FakeClient([http_result()])
            app1 = fw.FishApp(cfg, client=client1)
            app1.speech({"model": "drama-3", "input": "persistent"})
            client2 = FakeClient([])
            app2 = fw.FishApp(cfg, client=client2)
            data, source = app2.speech({"model": "drama-3", "input": "persistent"})
            self.assertEqual(data, AUDIO)
            self.assertEqual(source, "cache")
            self.assertEqual(len(client2.calls), 0)

    def test_truncated_disk_cache_entry_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = make_config(cache_dir=Path(tmp), disk_cache_bytes=1024 * 1024)
            app = fw.FishApp(cfg, client=FakeClient([]))
            key = app._cache_key("hello", fw.DEFAULT_VOICE, 1.0, "drama-3")
            (Path(tmp) / (key + ".mp3")).write_bytes(b"\xff\xfb\x90\x64")
            restarted = fw.FishApp(cfg, client=FakeClient([http_result()]))
            data, source = restarted.speech({"model": "drama-3", "input": "hello"})
            self.assertEqual(data, AUDIO)
            self.assertEqual(source, "upstream")

    def test_memory_cache_respects_byte_budget(self):
        cfg = make_config(memory_cache_bytes=1024)
        app = fw.FishApp(cfg, client=FakeClient([]))
        app.cache.put("a" * 64, b"x" * 4096)
        stats = app.cache.stats()
        self.assertEqual(stats["memory_entries"], 0)
        self.assertLessEqual(stats["memory_bytes"], 1024)


class HTTPIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.cfg = make_config(service_token="secret", port=0)
        self.client = FakeClient([http_result()])
        self.app = fw.FishApp(self.cfg, client=self.client)
        self.server = fw.AppServer(("127.0.0.1", 0), self.app)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def post(self, payload, token="secret"):
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        req = urllib.request.Request(self.base + "/v1/audio/speech", data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=3) as resp:
                return resp.status, dict(resp.headers), resp.read()
        except urllib.error.HTTPError as exc:
            return exc.code, dict(exc.headers), exc.read()

    def test_authorized_speech_returns_audio_and_request_id(self):
        status, headers, body = self.post({"model": "drama-3", "input": "hello"})
        self.assertEqual(status, 200)
        self.assertEqual(body, AUDIO)
        self.assertEqual(headers.get("Content-Type"), "audio/mpeg")
        self.assertTrue(headers.get("X-Request-ID"))
        self.assertEqual(headers.get("X-Fish-Cache"), "upstream")

    def test_missing_service_token_is_rejected(self):
        status, _headers, _body = self.post({"model": "drama-3", "input": "hello"}, token="wrong")
        self.assertEqual(status, 401)
        self.assertEqual(len(self.client.calls), 0)

    def test_invalid_json_is_rejected(self):
        status, _headers, _body = self.post(b"{bad")
        self.assertEqual(status, 400)
        self.assertEqual(len(self.client.calls), 0)

    def test_shutdown_waits_for_paid_submission_without_killing_it(self):
        started = threading.Event()
        release = threading.Event()
        finished = threading.Event()

        def blocking():
            started.set()
            release.wait(3)
            return http_result()

        self.client.responses = [blocking]
        response = []
        worker = threading.Thread(target=lambda: response.append(self.post({"model": "drama-3", "input": "hello"})))
        worker.start()
        self.assertTrue(started.wait(1))
        self.app.begin_shutdown()
        self.server.shutdown()
        closer = threading.Thread(target=self._close_and_signal, args=(finished,))
        closer.start()
        try:
            self.assertFalse(finished.wait(0.1))
            self.assertTrue(worker.is_alive())
        finally:
            release.set()
        worker.join(timeout=2)
        closer.join(timeout=2)
        self.assertEqual(response[0][0], 200)
        self.assertTrue(finished.is_set())

    def _close_and_signal(self, finished):
        self.server.server_close()
        finished.set()

    def test_non_object_json_is_rejected(self):
        status, _headers, _body = self.post(b"[]")
        self.assertEqual(status, 400)
        self.assertEqual(len(self.client.calls), 0)


if __name__ == "__main__":
    unittest.main()
