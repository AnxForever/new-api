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
import weakref
from email.utils import formatdate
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


def account_config(account_id="fish-a", **overrides):
    values = {
        "id": account_id, "name": account_id, "token": "fake-token-" + account_id,
        "team": "team-" + account_id, "enabled": True, "max_concurrency": 2,
        "credit_reserve": 0, "proxies": (),
    }
    values.update(overrides)
    return fw.AccountConfig(**values)


def make_pool_app(configs=None, clients=None, **overrides):
    configs = configs or [account_config()]
    if "state_file" not in overrides:
        state_dir = tempfile.TemporaryDirectory()
        overrides["state_file"] = Path(state_dir.name) / "state.json"
    else:
        state_dir = None
    with patch.object(fw, "load_account_configs", return_value=configs):
        app = fw.FishApp(make_config(accounts_file=Path("accounts.json"), **overrides))
    if state_dir is not None:
        app._test_state_dir = weakref.finalize(app, state_dir.cleanup)
    clients = clients or [FakeClient([]) for _ in configs]
    for account, client in zip(app.pool.accounts, clients):
        account.client = client
    return app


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


class AccountConfigTests(unittest.TestCase):
    def write_accounts(self, tmp, accounts, version=1):
        path = Path(tmp) / "accounts.json"
        path.write_text(json.dumps({"version": version, "accounts": accounts}), encoding="utf-8")
        return path

    def test_accounts_file_is_authoritative_and_resolves_credentials(self):
        with tempfile.TemporaryDirectory() as tmp:
            token_file = Path(tmp) / "token.txt"
            token_file.write_text("file-token\n", encoding="utf-8")
            path = self.write_accounts(tmp, [
                {"id": "a", "token_env": "TEST_FISH_TOKEN", "team_env": "TEST_FISH_TEAM", "max_concurrency": 2},
                {"id": "b", "token_file": str(token_file), "team": "literal-team", "credit_reserve": 7,
                 "enabled": False, "proxies": ["http://proxy:8080"]},
            ])
            with patch.dict(os.environ, {"TEST_FISH_TOKEN": "env-token", "TEST_FISH_TEAM": "env-team"}, clear=True):
                cfg = make_config(token="ignored", team="ignored", accounts_file=path,
                                  state_file=Path(tmp) / "state.json")
                accounts = fw.load_account_configs(cfg)
                fw.validate_config(cfg)
            self.assertEqual([(a.id, a.token, a.team) for a in accounts], [
                ("a", "env-token", "env-team"), ("b", "file-token", "literal-team"),
            ])
            self.assertEqual(accounts[1].credit_reserve, 7)
            self.assertFalse(accounts[1].enabled)
            self.assertEqual(accounts[1].proxies, ("http://proxy:8080",))

    def test_invalid_account_files_are_rejected(self):
        cases = [
            ({"version": 2, "accounts": [{"id": "a", "token": "t", "team": "x"}]}, 2),
            ([{"id": "a", "token": "t", "team": "x"}] * 2, 1),
            ([{"id": "../bad", "token": "t", "team": "x"}], 1),
            ([{"id": "a" * 65, "token": "t", "team": "x"}], 1),
            ([{"id": "a", "token": "", "team": "x"}], 1),
            ([{"id": "a", "token": "t", "team": "x", "max_concurrency": 0}], 1),
            ([{"id": "a", "token": "t", "team": "x", "max_concurrency": True}], 1),
            ([{"id": "a", "token": "t", "team": "x", "credit_reserve": -1}], 1),
            ([], 1),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            for accounts, version in cases:
                with self.subTest(accounts=accounts, version=version):
                    path = self.write_accounts(tmp, accounts, version)
                    with self.assertRaises(ValueError):
                        fw.load_account_configs(make_config(accounts_file=path))

    def test_reload_changes_accounts_and_keeps_last_good_on_invalid_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self.write_accounts(tmp, [{"id": "a", "token": "t", "team": "x"}])
            app = fw.FishApp(make_config(accounts_file=path, state_file=Path(tmp) / "state.json"))
            self.addCleanup(app.stop_pool)
            self.assertFalse(app.pool.reload())
            old = app.pool.accounts[0]
            old.balance = 42
            old_mtime = path.stat().st_mtime
            self.write_accounts(tmp, [{"id": "a", "token": "t2", "team": "x", "max_concurrency": 3},
                                      {"id": "b", "token": "t3", "team": "y"}])
            os.utime(path, (old_mtime + 2, old_mtime + 2))
            self.assertTrue(app.pool.reload())
            self.assertEqual([a.config.id for a in app.pool.accounts], ["a", "b"])
            self.assertIsNone(app.pool.accounts[0].balance)  # token identity changed
            self.assertEqual(app.pool.accounts[0].health_status, "unknown")
            self.assertEqual(app.pool.accounts[0].config.max_concurrency, 3)
            path.write_text("not json", encoding="utf-8")
            self.assertFalse(app.pool.reload())
            self.assertEqual([a.config.id for a in app.pool.accounts], ["a", "b"])

    def test_reload_preserves_balance_for_same_identity_but_rejects_active_leases(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self.write_accounts(tmp, [{"id": "a", "token": "t", "team": "x"}])
            app = fw.FishApp(make_config(accounts_file=path, state_file=Path(tmp) / "state.json"))
            self.addCleanup(app.stop_pool)
            account = app.pool.accounts[0]
            app.pool.set_balance(account, 42, 100)
            lease = app.pool.acquire("four", set())
            old_client = account.client
            old_mtime = path.stat().st_mtime
            self.write_accounts(tmp, [{"id": "a", "token": "t", "team": "x", "max_concurrency": 3}])
            os.utime(path, (old_mtime + 2, old_mtime + 2))
            self.assertFalse(app.pool.reload())
            self.assertIs(account.client, old_client)
            app.pool.release(lease)
            self.assertTrue(app.pool.reload())
            self.assertEqual(account.balance, 42)
            self.assertEqual(account.config.max_concurrency, 3)
            account.balance = 99
            account.cooldown_until = time.time() + 30
            account.health_status = "old"
            old_mtime = path.stat().st_mtime
            self.write_accounts(tmp, [{"id": "a", "token": "rotated", "team": "x"}])
            os.utime(path, (old_mtime + 2, old_mtime + 2))
            self.assertTrue(app.pool.reload())
            replacement = app.pool.accounts[0]
            self.assertIsNot(replacement, account)
            self.assertIsNot(replacement.client, old_client)
            self.assertEqual((replacement.balance, replacement.reserved_credits, replacement.cooldown_until), (None, 0, 0))
            self.assertEqual(replacement.health_status, "unknown")
            self.assertIs(old_client, lease.account.client)
            account.circuit.failure(401)
            self.assertEqual(account.circuit.state()[0], "open")
            self.assertIs(app.circuit, replacement.circuit)
            self.assertIs(app.wallet_circuit, replacement.wallet_circuit)
            _status, payload = app._health_response()
            self.assertEqual(payload["circuit"], "closed")
            self.assertIn(b"fish_tts_circuit_open 0", app.metrics_payload())

    def test_rotate_then_immediate_restart_rejects_old_identity_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self.write_accounts(tmp, [{"id": "a", "token": "old-secret", "team": "x"}])
            state_file = Path(tmp) / "state.json"
            cfg = make_config(accounts_file=path, state_file=state_file)
            app = fw.FishApp(cfg)
            app.pool.set_balance(app.pool.accounts[0], 42, 100)
            app.pool.flush()
            self.assertNotIn("old-secret", state_file.read_text(encoding="utf-8"))
            old_mtime = path.stat().st_mtime
            self.write_accounts(tmp, [{"id": "a", "token": "new-secret", "team": "x"}])
            os.utime(path, (old_mtime + 2, old_mtime + 2))
            self.assertTrue(app.pool.reload())
            # Simulate an immediate crash before the debounced replacement flush.
            if app.pool._flush_timer is not None:
                app.pool._flush_timer.cancel()
                app.pool._flush_timer = None
            restarted = fw.FishApp(cfg)
            account = restarted.pool.accounts[0]
            self.assertTrue(account.state_corrupt)
            self.assertEqual(account.health_status, "state_error")
            self.assertIsNone(account.balance)
            self.assertIsNone(restarted.pool.acquire("x", set()))
            app.stop_pool()

    def test_legacy_defaults_for_new_pool_settings(self):
        with patch.dict(os.environ, {"FISH_WEB_TOKEN": "fake", "FISH_TEAM": "team"}, clear=True):
            cfg = fw.Config.from_env()
        self.assertEqual(cfg.pool_health_interval, 30)
        self.assertEqual(cfg.max_pending_submissions, 1024)
        self.assertEqual(fw.load_account_configs(cfg)[0].id, "legacy")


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

    def test_submission_sends_stable_idempotency_key_and_blocks_ambiguous_replay(self):
        client = FakeClient([fw.TransportError("timeout")])
        app = fw.FishApp(make_config(), client=client)
        with self.assertRaises(fw.AdapterError):
            app.speech({"model": "drama-3", "input": "hello"})
        key = app._cache_key("hello", fw.DEFAULT_VOICE, 1.0, "drama-3")
        self.assertEqual(client.calls[0][5].get("Idempotency-Key"), key)
        with self.assertRaises(fw.AdapterError) as caught:
            app.speech({"model": "drama-3", "input": "hello"})
        self.assertEqual(caught.exception.status, 409)
        self.assertTrue(caught.exception.submit_unknown)
        self.assertEqual(len(client.calls), 1)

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
        for index in range(2):
            with self.assertRaises(fw.AdapterError):
                app.speech({"model": "drama-3", "input": f"hello {index}"})
        with self.assertRaises(fw.CircuitOpenError):
            app.speech({"model": "drama-3", "input": "next"})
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
            app.speech({"model": "drama-3", "input": "next"})
        time.sleep(0.08)
        data, source = app.speech({"model": "drama-3", "input": "after cooldown"})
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
            app.speech({"model": "drama-3", "input": "after cooldown"})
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


class AccountPoolTests(unittest.TestCase):
    def test_selection_reserves_credits_and_enforces_account_capacity(self):
        configs = [account_config("a", max_concurrency=1, credit_reserve=10),
                   account_config("b", max_concurrency=2)]
        app = make_pool_app(configs)
        a, b = app.pool.accounts
        app.pool.set_balance(a, 30, 100)
        app.pool.set_balance(b, 100, 200)
        first = app.pool.acquire("four", set())
        self.assertEqual(first.account.config.id, "a")
        self.assertEqual(a.active, 1)
        self.assertEqual(a.reserved_credits, 12)
        self.assertEqual(app.pool._available(a), 8)
        self.assertIsNone(app.pool.acquire("four", set(), "a"))
        second = app.pool.acquire("four", set())
        self.assertEqual(second.account.config.id, "b")
        app.pool.release(first)
        app.pool.release(second)
        self.assertEqual((a.active, a.reserved_credits), (0, 0))
        self.assertEqual((b.active, b.reserved_credits), (0, 0))

    def test_strategies_and_disabled_accounts(self):
        configs = [account_config("a", max_concurrency=2), account_config("b", max_concurrency=1),
                   account_config("off", enabled=False)]
        app = make_pool_app(configs)
        for account in app.pool.accounts:
            app.pool.set_balance(account, 100, 200)
        app.pool.accounts[0].active = 1

        def choose():
            lease = app.pool.acquire("x", set())
            self.assertIsNotNone(lease)
            account_id = lease.account.config.id
            app.pool.release(lease)
            return account_id

        self.assertEqual(choose(), "b")  # least_load
        app.cfg = fw.replace(app.cfg, pool_strategy="highest_credit")
        app.pool.cfg = app.cfg
        app.pool.set_balance(app.pool.accounts[1], 200, 300)
        self.assertEqual(choose(), "b")
        app.cfg = fw.replace(app.cfg, pool_strategy="priority")
        app.pool.cfg = app.cfg
        self.assertEqual(choose(), "a")
        app.cfg = fw.replace(app.cfg, pool_strategy="round_robin")
        app.pool.cfg = app.cfg
        self.assertEqual([choose() for _ in range(4)], ["a", "b", "a", "b"])
        self.assertNotIn("off", [a.config.id for a in app.pool.dispatchable()])

    def test_concurrent_reservations_cannot_oversubscribe_credits(self):
        app = make_pool_app([account_config("a", max_concurrency=8)])
        app.pool.set_balance(app.pool.accounts[0], 12, 100)
        barrier = threading.Barrier(8)

        def reserve(_):
            barrier.wait(timeout=2)
            return app.pool.acquire("four", set())

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            leases = list(pool.map(reserve, range(8)))
        self.assertEqual(sum(lease is not None for lease in leases), 1)
        self.assertEqual(app.pool.accounts[0].reserved_credits, 12)

    def test_safe_rejections_fail_over_once_per_account(self):
        for status in (401, 402, 403, 429):
            with self.subTest(status=status):
                clients = [FakeClient([http_result(status, b'{"message":"rejected"}')]), FakeClient([http_result()])]
                app = make_pool_app([account_config("a"), account_config("b")], clients)
                data, _source = app.speech({"input": "hello"})
                self.assertEqual(data, AUDIO)
                self.assertEqual([len(c.calls) for c in clients], [1, 1])
                self.assertEqual(app.pool.accounts[0].active, 0)
                self.assertEqual(app.pool.accounts[1].active, 0)

    def test_ambiguous_and_client_rejections_never_fail_over(self):
        cases = [
            fw.TransportError("timeout"), http_result(500, b'{"message":"boom"}'),
            http_result(408, b"timeout"), http_result(409, b"conflict"),
            http_result(200, b"short"), http_result(200, AUDIO, too_large=True),
            RuntimeError("unexpected"),
            http_result(200, b'<html>reCAPTCHA challenge-platform</html>', headers={"content-type": "text/html"}),
            http_result(403, b'<html>reCAPTCHA challenge-platform</html>', headers={"content-type": "text/html"}),
            http_result(400, b'{"message":"bad input"}'),
        ]
        for response in cases:
            with self.subTest(response=response):
                clients = [FakeClient([response]), FakeClient([http_result()])]
                app = make_pool_app([account_config("a"), account_config("b")], clients)
                with self.assertRaises(fw.AdapterError) as caught:
                    app.speech({"input": "hello"})
                if not isinstance(response, RuntimeError) and not (
                    isinstance(response, fw.HTTPResult) and (
                        is_challenge(response) or response.status in (400, 404, 413, 415, 422)
                    )
                ):
                    self.assertTrue(caught.exception.submit_unknown)
                self.assertEqual([len(c.calls) for c in clients], [1, 0])

    def test_failed_recovery_does_not_fail_over(self):
        first = FakeClient([
            http_result(200, b"short", headers={"task-id": "task-123"}),
            http_result(200, b'{"result":"https://platform.r2.fish.audio/tasks/a.mp3"}'),
            http_result(200, b"short"),
        ])
        second = FakeClient([http_result()])
        app = make_pool_app([account_config("a"), account_config("b")], [first, second])
        with self.assertRaises(fw.AdapterError) as caught:
            app.speech({"input": "hello"})
        self.assertTrue(caught.exception.submit_unknown)
        self.assertEqual(sum(call[0] == "POST" for call in first.calls), 1)
        self.assertEqual(len(second.calls), 0)

    def test_task_recovery_uses_submission_account(self):
        first = FakeClient([
            http_result(200, b"short", headers={"task-id": "task-123"}),
            http_result(200, b'{"result":"https://platform.r2.fish.audio/tasks/a.mp3"}'),
            http_result(200, AUDIO),
        ])
        second = FakeClient([])
        app = make_pool_app([account_config("a"), account_config("b")], [first, second])
        data, source = app.speech({"input": "hello"})
        self.assertEqual((data, source), (AUDIO, "recovered"))
        self.assertEqual([call[0] for call in first.calls], ["POST", "GET", "GET"])
        self.assertEqual(len(second.calls), 0)

    def test_ambiguous_retry_is_rejected_and_successful_retry_can_fail_over(self):
        first = FakeClient([fw.TransportError("timeout")])
        app = make_pool_app([account_config("a")], [first])
        with self.assertRaises(fw.AdapterError):
            app.speech({"input": "hello"})
        with self.assertRaises(fw.AdapterError) as caught:
            app.speech({"input": "hello"})
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(len(first.calls), 1)
        clients = [FakeClient([http_result(429, b"slow")]), FakeClient([http_result()])]
        app = make_pool_app([account_config("a"), account_config("b")], clients)
        app.speech({"input": "retryable"})
        self.assertEqual([len(c.calls) for c in clients], [1, 1])

    def test_pending_cache_is_bounded_without_evicting_ambiguous_keys(self):
        app = make_pool_app([account_config("a")], max_pending_submissions=1)
        app.pool.pin("a" * 64, "a")
        with self.assertRaises(fw.AdapterError):
            app.pool.pin("b" * 64, "a")
        self.assertIsNotNone(app.pool.affinity("a" * 64))


    def test_orphaned_ambiguous_affinity_survives_account_removal_and_replacement(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "accounts.json"
            state_file = Path(tmp) / "state.json"
            path.write_text(json.dumps({"version": 1, "accounts": [
                {"id": "a", "token": "t", "team": "x"}]}), encoding="utf-8")
            app = fw.FishApp(make_config(accounts_file=path, state_file=state_file))
            key = "a" * 64
            app.pool.pin(key, "a", 12)
            old_mtime = path.stat().st_mtime
            path.write_text(json.dumps({"version": 1, "accounts": [
                {"id": "b", "token": "t2", "team": "y"}]}), encoding="utf-8")
            os.utime(path, (old_mtime + 2, old_mtime + 2))
            self.assertTrue(app.pool.reload())
            self.assertEqual(app.pool.affinity(key).account_id, "a")
            app.pool.flush()
            restarted = fw.FishApp(make_config(accounts_file=path, state_file=state_file))
            self.assertEqual(restarted.pool.affinity(key).account_id, "a")
            self.assertEqual(restarted.pool.affinity(key).credits, 12)

    def test_affinity_is_durable_before_post_and_survives_crash_window(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            key = "a" * 64
            observed = []

            def crash_after_post():
                observed.append(json.loads(state_file.read_text(encoding="utf-8")))
                raise fw.TransportError("connection lost after POST")

            client = FakeClient([crash_after_post])
            app = make_pool_app([account_config("a")], [client], state_file=state_file)
            app.pool.set_balance(app.pool.accounts[0], 100, 200)
            with self.assertRaises(fw.AdapterError):
                app.speech({"input": "hello"})
            actual_key = app._cache_key("hello", fw.DEFAULT_VOICE, 1.0, "drama-3")
            self.assertEqual(observed[0]["pending_submissions"][actual_key]["account_id"], "a")
            restarted = make_pool_app([account_config("a")], state_file=state_file)
            with self.assertRaises(fw.AdapterError) as caught:
                restarted.speech({"input": "hello"})
            self.assertEqual(caught.exception.status, 409)

    def test_failed_affinity_persistence_prevents_paid_post(self):
        with tempfile.TemporaryDirectory() as tmp:
            client = FakeClient([http_result()])
            app = make_pool_app([account_config("a")], [client], state_file=Path(tmp) / "state.json")
            with patch.object(fw.os, "replace", side_effect=OSError("disk failure")):
                with self.assertRaises(fw.AdapterError) as caught:
                    app.speech({"input": "hello"})
            self.assertEqual(caught.exception.status, 503)
            self.assertEqual(len(client.calls), 0)
            self.assertEqual(app.pool.accounts[0].active, 0)

    def test_ambiguous_estimate_remains_reserved_until_wallet_reconciliation(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            client = FakeClient([fw.TransportError("timeout"), http_result(200, b'{"balance":0,"total":100}')])
            app = make_pool_app([account_config("a")], [client], state_file=state_file)
            account = app.pool.accounts[0]
            app.pool.set_balance(account, 12, 100)
            with self.assertRaises(fw.AdapterError):
                app.speech({"input": "four"})
            self.assertEqual((account.active, account.reserved_credits), (0, 12))
            with self.assertRaises(fw.AdapterError):
                app.speech({"input": "other"})
            self.assertEqual(sum(call[0] == "POST" for call in client.calls), 1)
            restarted = make_pool_app([account_config("a")], state_file=state_file)
            self.assertEqual(restarted.pool.accounts[0].reserved_credits, 12)
            self.assertIsNone(restarted.pool.acquire("four", set()))
            app.pool.refresh(account, force=True)
            self.assertEqual(account.reserved_credits, 0)
            self.assertIsNotNone(app.pool.affinity(app._cache_key("four", fw.DEFAULT_VOICE, 1.0, "drama-3")))

    def test_wallet_observation_started_before_success_cannot_restore_precharge_balance(self):
        entered = threading.Event()
        release = threading.Event()

        def stale_wallet(*_args, **_kwargs):
            entered.set()
            release.wait(2)
            return http_result(200, b'{"balance":100,"total":200}')

        client = FakeClient([stale_wallet, http_result(),
                             http_result(200, b'{"balance":85,"total":200}')])
        app = make_pool_app([account_config("a")], [client])
        account = app.pool.accounts[0]
        app.pool.set_balance(account, 100, 200)
        refresh = threading.Thread(target=lambda: app.pool.refresh(account, force=True))
        refresh.start()
        self.assertTrue(entered.wait(1))
        app.speech({"input": "hello"})
        release.set()
        refresh.join(timeout=2)
        self.assertEqual(account.balance, 85)
        app.pool.refresh(account, force=True)
        self.assertEqual(account.balance, 85)

    def test_completion_generation_advances_before_estimate_is_published(self):
        wallet_entered = threading.Event()
        wallet_release = threading.Event()
        completion_entered = threading.Event()
        completion_release = threading.Event()

        def stale_wallet(*_args, **_kwargs):
            wallet_entered.set()
            wallet_release.wait(2)
            return http_result(200, b'{"balance":100,"total":200}')

        client = FakeClient([stale_wallet, http_result()])
        app = make_pool_app([account_config("a")], [client])
        account = app.pool.accounts[0]
        app.pool.set_balance(account, 100, 200)
        refresh = threading.Thread(target=lambda: app.pool.refresh(account, force=True))
        refresh.start()
        self.assertTrue(wallet_entered.wait(1))
        original_unpin = app.pool.unpin
        result = []

        def blocked_unpin(key):
            completion_entered.set()
            completion_release.wait(2)
            return original_unpin(key)

        def speak():
            result.append(app.speech({"input": "hello"}))

        worker = threading.Thread(target=speak)
        with patch.object(app.pool, "unpin", side_effect=blocked_unpin):
            worker.start()
            self.assertTrue(completion_entered.wait(1))
            wallet_release.set()
            refresh.join(timeout=2)
            self.assertEqual(account.balance, 85)
            completion_release.set()
            worker.join(timeout=2)
        self.assertEqual(result[0][0], AUDIO)

    def test_wallet_freshness_reconciliation_and_install_are_atomic(self):
        entered = threading.Event()
        release = threading.Event()
        completion_done = threading.Event()
        client = FakeClient([http_result(200, b'{"balance":100,"total":200}')])
        app = make_pool_app([account_config("a")], [client])
        account = app.pool.accounts[0]
        app.pool.set_balance(account, 100, 200)
        lease = app.pool.acquire("hello", set())
        original_reconcile = app.pool.reconcile_wallet

        def blocked_reconcile(account, seq):
            entered.set()
            release.wait(2)
            return original_reconcile(account, seq)

        def complete():
            app.pool.begin_completion(lease)
            app.pool.consume_estimate(account, lease.credits)
            completion_done.set()

        refresh = threading.Thread(target=lambda: app.pool.refresh(account, force=True))
        with patch.object(app.pool, "reconcile_wallet", side_effect=blocked_reconcile):
            refresh.start()
            self.assertTrue(entered.wait(1))
            worker = threading.Thread(target=complete)
            worker.start()
            self.assertFalse(completion_done.wait(0.05))
            release.set()
            refresh.join(timeout=2)
            worker.join(timeout=2)
        self.assertEqual(account.balance, 85)
        app.pool.release(lease)

    def test_wallet_observation_started_before_ambiguity_cannot_settle_it(self):
        entered = threading.Event()
        release = threading.Event()

        def stale_wallet(*_args, **_kwargs):
            entered.set()
            release.wait(2)
            return http_result(200, b'{"balance":12,"total":100}')

        client = FakeClient([stale_wallet, fw.TransportError("timeout"),
                             http_result(200, b'{"balance":100,"total":200}')])
        app = make_pool_app([account_config("a")], [client])
        account = app.pool.accounts[0]
        app.pool.set_balance(account, 100, 200)
        refresh = threading.Thread(target=lambda: app.pool.refresh(account, force=True))
        refresh.start()
        self.assertTrue(entered.wait(1))
        with self.assertRaises(fw.AdapterError):
            app.speech({"input": "hello"})
        release.set()
        refresh.join(timeout=2)
        self.assertEqual((account.balance, account.reserved_credits), (100, 15))
        app.pool.refresh(account, force=True)
        self.assertEqual((account.balance, account.reserved_credits), (100, 0))
        self.assertIsNotNone(app.pool.affinity(app._cache_key("hello", fw.DEFAULT_VOICE, 1.0, "drama-3")))

    def test_half_open_busy_account_fails_over_to_eligible_peer(self):
        clients = [FakeClient([]), FakeClient([http_result()])]
        app = make_pool_app([account_config("a"), account_config("b")], clients)
        first, second = app.pool.accounts
        first.circuit._opened_until = time.monotonic() - 1
        lease = app.pool.acquire("first", set(), "a")
        self.assertIsNotNone(lease)
        self.assertTrue(lease.circuit_checked)
        data, _source = app.speech({"input": "second"})
        self.assertEqual(data, AUDIO)
        self.assertEqual(len(clients[0].calls), 0)
        self.assertEqual(len(clients[1].calls), 1)
        first.circuit.success()
        app.pool.release(lease)


def is_challenge(response):
    return isinstance(response, fw.HTTPResult) and fw.is_challenge_response(response)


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
        for index in range(2):
            with self.assertRaises(fw.AdapterError):
                app.speech({"model": "drama-3", "input": f"wallet isolation {index}"})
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


class RetryAfterTests(unittest.TestCase):
    def test_retry_after_is_finite_bounded_and_supports_http_dates(self):
        future = formatdate(time.time() + 30, usegmt=True)
        past = formatdate(time.time() - 30, usegmt=True)
        cases = [("2", 2.0), ("nan", None), ("inf", None), ("1e309", None),
                 ("999999999", fw.MAX_RETRY_AFTER), ("-5", 0.0), (future, 30.0),
                 (past, 0.0), ("not-a-date", None)]
        for raw, expected in cases:
            with self.subTest(raw=raw):
                value = fw.retry_after_seconds({"retry-after": raw})
                if expected is None:
                    self.assertIsNone(value)
                else:
                    self.assertAlmostEqual(value, expected, delta=1.0)

    def test_non_finite_retry_after_cannot_poison_circuit(self):
        circuit = fw.CircuitBreaker(3, 30, 300, 60)
        circuit.failure(429, float("nan"))
        self.assertLessEqual(circuit.state()[1], 30)
        circuit.failure(429, float("inf"))
        self.assertLessEqual(circuit.state()[1], fw.MAX_RETRY_AFTER)

    def test_persisted_circuit_deadlines_are_validated_and_bounded(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            state_file.write_text(json.dumps({"version": 1, "accounts": {
                "a": {"identity_fingerprint": fw.credential_fingerprint(account_config("a")),
                      "synthesis_open_until": float("nan")},
                "b": {"identity_fingerprint": fw.credential_fingerprint(account_config("b")),
                      "synthesis_open_until": time.time() + 10**12},
            }, "pending_submissions": {}}), encoding="utf-8")
            app = make_pool_app([account_config("a"), account_config("b")], state_file=state_file)
            self.assertTrue(app.pool.accounts[0].state_corrupt)
            self.assertFalse(app.pool.accounts[1].state_corrupt)
            self.assertLessEqual(app.pool.accounts[1].circuit.state()[1], fw.MAX_RETRY_AFTER + 0.001)
            self.assertGreater(app.pool.accounts[1].circuit.state()[1], fw.MAX_RETRY_AFTER - 1)


class PoolHealthAndPersistenceTests(unittest.TestCase):
    def test_health_refresh_is_single_flight_and_isolated_from_synthesis(self):
        entered = threading.Event()
        release = threading.Event()
        calls = []

        def wallet(*_args, **_kwargs):
            calls.append(1)
            entered.set()
            release.wait(2)
            return http_result(200, b'{"balance":100,"total":200}')

        client = FakeClient([wallet])
        app = make_pool_app([account_config("a")], [client])
        app.pool.accounts[0].circuit.failure(0)
        results = []
        threads = [threading.Thread(target=lambda: results.append(app.pool.refresh(app.pool.accounts[0]))) for _ in range(2)]
        for thread in threads:
            thread.start()
        self.assertTrue(entered.wait(1))
        release.set()
        for thread in threads:
            thread.join(timeout=2)
        self.assertEqual(len(calls), 1)
        self.assertEqual(app.pool.accounts[0].circuit.state()[0], "closed")
        self.assertTrue(all(call[0] == "GET" for call in client.calls))

    def test_health_and_metrics_keep_aggregates_without_secrets(self):
        clients = [FakeClient([http_result(), http_result(200, b'{"balance":10,"total":20}')]),
                   FakeClient([http_result(200, b'{"balance":30,"total":40}')])]
        app = make_pool_app([account_config("a"), account_config("b")], clients)
        app.speech({"input": "hello"})
        status, payload = app.health(force=True)
        self.assertEqual(status, 200)
        self.assertEqual((payload["balance"], payload["total"], payload["inflight"]), (40, 60, 0))
        self.assertEqual(payload["eligible_accounts"], 2)
        self.assertEqual({a["id"] for a in payload["accounts"]}, {"a", "b"})
        metrics = app.metrics_payload()
        self.assertIn(b"fish_tts_balance 40", metrics)
        self.assertIn(b'fish_tts_balance_per_account{account="a"}', metrics)
        self.assertIn(b"fish_tts_accounts_eligible 2", metrics)
        self.assertIn(b"fish_tts_inflight 0", metrics)
        serialized = json.dumps(payload).encode() + metrics
        for secret in (b"fake-token-a", b"team-a", b"http://proxy"):
            self.assertNotIn(secret, serialized)

    def test_health_reports_earliest_cooldown_when_all_accounts_unavailable(self):
        app = make_pool_app([account_config("a"), account_config("b")])
        now = time.time()
        app.pool.accounts[0].cooldown_until = now + 5
        app.pool.accounts[1].cooldown_until = now + 9
        for account in app.pool.accounts:
            account.credit_ok = True
            account.observed_mono = time.monotonic()
        status, payload = app.health(force=False)
        self.assertEqual(status, 503)
        self.assertGreaterEqual(payload["retry_after"], 4.9)
        self.assertLessEqual(payload["retry_after"], 5.1)

    def test_state_round_trip_restores_affinity_and_estimate_but_not_active_count(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            app = make_pool_app([account_config("a")], state_file=state_file)
            account = app.pool.accounts[0]
            app.pool.set_balance(account, 80, 100)
            lease = app.pool.acquire("four", set())
            key = app._cache_key("hello", fw.DEFAULT_VOICE, 1.0, "drama-3")
            app.pool.pin(key, "a", lease.credits)
            app.pool.flush()
            stored = json.loads(state_file.read_text(encoding="utf-8"))
            self.assertNotIn("active", stored["accounts"]["a"])
            self.assertNotIn("reserved_credits", stored["accounts"]["a"])
            self.assertNotIn("token", state_file.read_text(encoding="utf-8"))
            self.assertNotIn("team-a", state_file.read_text(encoding="utf-8"))
            restarted = make_pool_app([account_config("a")], state_file=state_file)
            restored = restarted.pool.accounts[0]
            self.assertEqual(restored.balance, 80)
            self.assertEqual((restored.active, restored.reserved_credits), (0, 12))
            self.assertEqual(restarted.pool.affinity(key).account_id, "a")
            with self.assertRaises(fw.AdapterError) as caught:
                restarted.speech({"input": "hello"})
            self.assertEqual(caught.exception.status, 409)
            app.pool.release(lease)

    def test_pre_fingerprint_state_migrates_without_losing_pending_affinity(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            key = "a" * 64
            state_file.write_text(json.dumps({"version": 1, "accounts": {
                "a": {"balance": 999, "total": 1000, "credit_ok": True,
                      "cooldown_until": time.time() + 300, "synthesis_open_until": time.time() + 300},
            }, "pending_submissions": {
                key: {"account_id": "a", "ambiguous": True, "credits": 12},
            }}), encoding="utf-8")
            app = make_pool_app([account_config("a")], state_file=state_file)
            account = app.pool.accounts[0]
            self.assertFalse(account.state_corrupt)
            self.assertEqual((account.balance, account.total, account.credit_ok), (None, None, False))
            self.assertEqual(account.cooldown_until, 0)
            self.assertEqual(account.circuit.state()[0], "closed")
            self.assertEqual(account.reserved_credits, 12)
            self.assertEqual(app.pool.affinity(key).account_id, "a")
            upgraded = json.loads(state_file.read_text(encoding="utf-8"))
            self.assertEqual(upgraded["accounts"]["a"]["identity_fingerprint"],
                             fw.credential_fingerprint(account_config("a")))
            self.assertIn(key, upgraded["pending_submissions"])
            restarted = make_pool_app([account_config("a")], state_file=state_file)
            self.assertEqual(restarted.pool.affinity(key).credits, 12)
            self.assertIsNone(restarted.pool.accounts[0].balance)

    def test_corrupt_account_state_fails_safe_without_blocking_other_accounts(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            state_file.write_text(json.dumps({"version": 1, "accounts": {
                "a": {"identity_fingerprint": fw.credential_fingerprint(account_config("a")),
                      "balance": "not-a-number"},
                "b": {"identity_fingerprint": fw.credential_fingerprint(account_config("b")),
                      "balance": 50, "total": 100, "credit_ok": True},
            }, "pending_submissions": {}}), encoding="utf-8")
            app = make_pool_app([account_config("a"), account_config("b")], state_file=state_file)
            a, b = app.pool.accounts
            self.assertTrue(a.state_corrupt)
            self.assertEqual(a.health_status, "state_error")
            self.assertFalse(b.state_corrupt)
            self.assertEqual(b.balance, 50)
            self.assertEqual(app.pool.acquire("x", set()).account.config.id, "b")

    def test_shutdown_drains_paid_request_before_final_flush_and_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            entered = threading.Event()
            release = threading.Event()
            closed = threading.Event()

            def blocking():
                entered.set()
                release.wait(3)
                return http_result()

            cfg = make_config(state_file=state_file, service_token="secret")
            app = fw.FishApp(cfg, client=FakeClient([blocking]))
            server = fw.AppServer(("127.0.0.1", 0), app)
            serving = threading.Thread(target=server.serve_forever, daemon=True)
            serving.start()
            base = f"http://127.0.0.1:{server.server_address[1]}"
            response = []

            def post():
                request = urllib.request.Request(base + "/v1/audio/speech",
                    data=b'{"input":"hello"}', headers={"Authorization": "Bearer secret"}, method="POST")
                with urllib.request.urlopen(request, timeout=4) as result:
                    response.append(result.status)

            worker = threading.Thread(target=post)
            worker.start()
            self.assertTrue(entered.wait(1))
            key = app._cache_key("hello", fw.DEFAULT_VOICE, 1.0, "drama-3")
            self.assertIn(key, json.loads(state_file.read_text(encoding="utf-8"))["pending_submissions"])
            app.begin_shutdown()
            server.shutdown()

            def close():
                server.server_close()
                closed.set()

            closer = threading.Thread(target=close)
            closer.start()
            try:
                self.assertFalse(closed.wait(0.05))
            finally:
                release.set()
            worker.join(timeout=3)
            closer.join(timeout=3)
            serving.join(timeout=2)
            self.assertEqual(response, [200])
            self.assertTrue(closed.is_set())
            app.wait_for_shutdown(1)
            app.stop_pool()
            self.assertEqual(json.loads(state_file.read_text(encoding="utf-8"))["pending_submissions"], {})
            restarted = fw.FishApp(cfg, client=FakeClient([http_result()]))
            data, source = restarted.speech({"input": "hello"})
            self.assertEqual((data, source), (AUDIO, "upstream"))

    def test_malformed_or_oversized_pending_map_fails_closed_without_truncation(self):
        valid = {"account_id": "a", "credits": 12, "ambiguous": True}
        cases = [
            ({"a" * 64: valid, "b" * 64: {"account_id": "a", "credits": "bad"}}, 2),
            ({"a" * 64: valid, "b" * 64: valid}, 1),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            for pending, limit in cases:
                with self.subTest(pending=pending, limit=limit):
                    state_file = Path(tmp) / "state.json"
                    state_file.write_text(json.dumps({"version": 1, "accounts": {}, "pending_submissions": pending}),
                                          encoding="utf-8")
                    app = make_pool_app([account_config("a")], state_file=state_file,
                                        max_pending_submissions=limit)
                    self.assertTrue(app.pool.accounts[0].state_corrupt)
                    self.assertIsNone(app.pool.acquire("x", set()))

    def test_posix_directory_fsync_failure_rolls_back_pin_and_blocks_post(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            client = FakeClient([http_result()])
            app = make_pool_app([account_config("a")], [client], state_file=state_file)
            app.pool.flush()
            real_open, real_fsync, real_close = os.open, os.fsync, os.close
            directory_calls = []

            def open_file(path, *args, **kwargs):
                if Path(path) == state_file.parent:
                    directory_calls.append(1)
                    if len(directory_calls) == 1:
                        raise OSError("directory fsync failed")
                    return 123456
                return real_open(path, *args, **kwargs)

            def fsync(fd):
                return None if fd == 123456 else real_fsync(fd)

            def close(fd):
                return None if fd == 123456 else real_close(fd)

            with patch.object(fw, "DIRECTORY_FSYNC_SUPPORTED", True), \
                    patch.object(fw.os, "open", side_effect=open_file), \
                    patch.object(fw.os, "fsync", side_effect=fsync), \
                    patch.object(fw.os, "close", side_effect=close):
                with self.assertRaises(fw.AdapterError) as caught:
                    app.speech({"input": "hello"})
            self.assertEqual(caught.exception.status, 503)
            self.assertEqual(len(client.calls), 0)
            self.assertEqual(json.loads(state_file.read_text(encoding="utf-8"))["pending_submissions"], {})
            restarted = make_pool_app([account_config("a")], [FakeClient([http_result()])], state_file=state_file)
            data, source = restarted.speech({"input": "hello"})
            self.assertEqual((data, source), (AUDIO, "upstream"))

    def test_successful_completion_is_persisted_before_return(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            app = make_pool_app([account_config("a")], [FakeClient([http_result()])], state_file=state_file)
            app.speech({"input": "hello"})
            key = app._cache_key("hello", fw.DEFAULT_VOICE, 1.0, "drama-3")
            self.assertEqual(json.loads(state_file.read_text(encoding="utf-8"))["pending_submissions"], {})
            self.assertIsNone(app.pool.affinity(key))
            restarted = make_pool_app([account_config("a")], [FakeClient([http_result()])], state_file=state_file)
            data, source = restarted.speech({"input": "hello"})
            self.assertEqual((data, source), (AUDIO, "upstream"))

    def test_completion_persistence_failure_keeps_replay_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            client = FakeClient([http_result()])
            app = make_pool_app([account_config("a")], [client], state_file=state_file)
            real_replace = os.replace
            calls = []

            def replace(source, destination):
                calls.append(1)
                if len(calls) == 2:
                    raise OSError("completion persist failed")
                return real_replace(source, destination)

            with patch.object(fw.os, "replace", side_effect=replace):
                with self.assertRaises(fw.AdapterError) as caught:
                    app.speech({"input": "hello"})
            self.assertEqual(caught.exception.code, "completion_persist_failed")
            self.assertTrue(caught.exception.submit_unknown)
            self.assertEqual(sum(call[0] == "POST" for call in client.calls), 1)
            restarted = make_pool_app([account_config("a")], state_file=state_file)
            self.assertTrue(restarted.pool.accounts[0].state_corrupt)
            self.assertEqual(restarted.pool.accounts[0].health_status, "reconciliation_required")
            self.assertIsNone(restarted.pool.acquire("x", set()))

    def test_reconciliation_marker_precedes_completion_replacement(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            app = make_pool_app([account_config("a")], [FakeClient([http_result()])], state_file=state_file)
            original_flush = app.pool.flush
            flush_calls = []
            marker_seen = []

            def observed_flush(strict=False):
                flush_calls.append(1)
                if len(flush_calls) == 2:
                    marker_seen.append(bool(app.pool._reconcile_marker.read_bytes()))
                return original_flush(strict=strict)

            with patch.object(app.pool, "flush", side_effect=observed_flush):
                app.speech({"input": "hello"})
            self.assertEqual(marker_seen, [True])
            self.assertEqual(app.pool._reconcile_marker.read_bytes(), b"")

    def test_reconciliation_marker_failure_keeps_old_pin_across_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            client = FakeClient([http_result()])
            app = make_pool_app([account_config("a")], [client], state_file=state_file)
            with patch.object(app.pool, "_record_reconcile", return_value=False):
                with self.assertRaises(fw.AdapterError) as caught:
                    app.speech({"input": "hello"})
            self.assertEqual(caught.exception.code, "completion_persist_failed")
            self.assertEqual(sum(call[0] == "POST" for call in client.calls), 1)
            restarted = make_pool_app([account_config("a")], state_file=state_file)
            with self.assertRaises(fw.AdapterError) as replay:
                restarted.speech({"input": "hello"})
            self.assertEqual(replay.exception.status, 409)

    def test_abort_marker_is_cleared_only_after_clean_map_is_durable(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            app = make_pool_app([account_config("a")], state_file=state_file)
            key = "a" * 64
            app.pool.pin(key, "a", 12)
            app.pool._write_marker(app.pool._abort_marker, {"aborted": [key]})
            original_write_marker = fw.AccountPool._write_marker

            def fail_clear(pool, path, value):
                if path == pool._abort_marker and value is None:
                    raise OSError("simulated crash before marker clear")
                return original_write_marker(pool, path, value)

            with patch.object(fw.AccountPool, "_write_marker", new=fail_clear):
                crashed = make_pool_app([account_config("a")], state_file=state_file)
            self.assertTrue(crashed.pool.accounts[0].state_corrupt)
            self.assertTrue(app.pool._abort_marker.read_bytes())
            self.assertEqual(json.loads(state_file.read_text(encoding="utf-8"))["pending_submissions"], {})
            restarted = make_pool_app([account_config("a")], [FakeClient([http_result()])], state_file=state_file)
            data, source = restarted.speech({"input": "hello"})
            self.assertEqual((data, source), (AUDIO, "upstream"))
            self.assertEqual(restarted.pool._abort_marker.read_bytes(), b"")

    def test_completion_rollback_failure_retains_guard_and_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            client = FakeClient([http_result()])
            app = make_pool_app([account_config("a")], [client], state_file=state_file)
            key = app._cache_key("hello", fw.DEFAULT_VOICE, 1.0, "drama-3")
            sync_calls = []

            def sync_directory():
                sync_calls.append(1)
                if len(sync_calls) > 1:
                    raise OSError("sync failed")

            with patch.object(app.pool, "_sync_directory", side_effect=sync_directory):
                with self.assertRaises(fw.AdapterError) as caught:
                    app.speech({"input": "hello"})
            self.assertEqual(caught.exception.code, "completion_persist_failed")
            self.assertIsNotNone(app.pool.affinity(key))
            self.assertTrue(app.pool.accounts[0].state_corrupt)
            with patch.object(app.cache, "get", return_value=None):
                with self.assertRaises(fw.AdapterError) as replay:
                    app.speech({"input": "hello"})
            self.assertEqual(replay.exception.status, 409)
            self.assertEqual(sum(call[0] == "POST" for call in client.calls), 1)
            restarted_after_failure = make_pool_app([account_config("a")], state_file=state_file)
            self.assertTrue(restarted_after_failure.pool.accounts[0].state_corrupt)
            self.assertEqual(restarted_after_failure.pool.accounts[0].health_status, "reconciliation_required")
            self.assertIsNone(restarted_after_failure.pool.acquire("x", set()))

    def test_first_pin_rollback_failure_discards_guard_when_no_post_happened(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            client = FakeClient([http_result()])
            app = make_pool_app([account_config("a")], [client], state_file=state_file)
            key = app._cache_key("hello", fw.DEFAULT_VOICE, 1.0, "drama-3")
            with patch.object(app.pool, "_sync_directory", side_effect=OSError("sync failed")):
                with self.assertRaises(fw.AdapterError) as caught:
                    app.speech({"input": "hello"})
            self.assertEqual(caught.exception.status, 503)
            self.assertIsNone(app.pool.affinity(key))
            self.assertFalse(state_file.exists())
            self.assertEqual(len(client.calls), 0)
            restarted = make_pool_app([account_config("a")], [FakeClient([http_result()])], state_file=state_file)
            data, source = restarted.speech({"input": "hello"})
            self.assertEqual((data, source), (AUDIO, "upstream"))

    def test_first_pin_cleanup_failure_keeps_guard_and_fails_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            client = FakeClient([http_result()])
            app = make_pool_app([account_config("a")], [client], state_file=Path(tmp) / "state.json")
            key = app._cache_key("hello", fw.DEFAULT_VOICE, 1.0, "drama-3")
            with patch.object(app.pool, "_sync_directory", side_effect=OSError("sync failed")), \
                    patch.object(app.pool, "_record_abort", return_value=False):
                with self.assertRaises(fw.AdapterError):
                    app.speech({"input": "hello"})
            self.assertIsNotNone(app.pool.affinity(key))
            self.assertTrue(app.pool.accounts[0].state_corrupt)
            self.assertEqual(len(client.calls), 0)

    def test_pre_post_pin_failure_records_failed_half_open_probe(self):
        with tempfile.TemporaryDirectory() as tmp:
            client = FakeClient([http_result()])
            app = make_pool_app([account_config("a")], [client], state_file=Path(tmp) / "state.json")
            app.pool.accounts[0].circuit._opened_until = time.monotonic() - 1
            with patch.object(fw.os, "replace", side_effect=OSError("disk failure")):
                with self.assertRaises(fw.AdapterError) as caught:
                    app.speech({"input": "hello"})
            self.assertEqual(caught.exception.status, 503)
            self.assertEqual(len(client.calls), 0)
            self.assertEqual(app.circuit.state()[0], "open")

    def test_wholly_corrupt_state_does_not_prevent_startup(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "state.json"
            state_file.write_text("broken", encoding="utf-8")
            app = make_pool_app([account_config("a")], state_file=state_file)
            self.assertTrue(app.pool.accounts[0].state_corrupt)
            self.assertIsNone(app.pool.acquire("x", set()))
            app.stop_pool()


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
