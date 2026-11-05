#!/usr/bin/env python3
"""Focused HTTP contract tests for the ElevenLabs-compatible facade."""

import json
import socket
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, urlopen

import eleven_compat as compat


LEGACY_MODEL_IDS = {
    "eleven_monolingual_v1",
}
PRIVATE_ID = "synthetic-private-id-0001"
PRIVATE_NAME = "synthetic-private-name-0001"


class FakeState:
    def __init__(self):
        self.catalog = {
            "default_voice_id": "preset-00",
            "voices": [
                {
                    "voice_id": f"preset-{index:02d}",
                    "name": f"Preset Voice {index:02d}",
                    "description": f"Public sample {index:02d}",
                    "labels": {"language": "en"},
                    "aliases": [f"preset-alias-{index:02d}"],
                    "source": "preset",
                }
                for index in range(12)
            ]
            + [
                {
                    "voice_id": PRIVATE_ID,
                    "name": PRIVATE_NAME,
                    "description": "private synthetic test data",
                    "labels": {"owner": "private-owner"},
                    "aliases": ["private-synthetic-alias"],
                    "source": "cloned",
                    "visibility": "private",
                }
            ],
        }
        self.status = 200
        self.message = "synthetic downstream error"
        self.speech_calls = []


class FakeBackend(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        pass

    def json(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        path = urlsplit(self.path).path
        if path == "/v1/voices":
            self.json(200, self.server.state.catalog)
        else:
            self.json(404, {"error": {"message": "not found"}})

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)
        self.server.state.speech_calls.append(
            {
                "path": self.path,
                "authorization": self.headers.get("Authorization"),
                "xi_api_key": self.headers.get("xi-api-key"),
                "body": json.loads(body) if body else None,
            }
        )
        if self.server.state.status == 200:
            audio = b"ID3-synthetic-mp3"
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Content-Length", str(len(audio)))
            self.end_headers()
            self.wfile.write(audio)
        else:
            self.json(
                self.server.state.status,
                {"error": {"message": self.server.state.message}},
            )


def start_server(test, handler, state=None):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.state = state
    thread = threading.Thread(
        target=lambda: server.serve_forever(poll_interval=0.01), daemon=True
    )
    thread.start()
    test.addCleanup(server.server_close)
    test.addCleanup(thread.join, 2)
    test.addCleanup(server.shutdown)
    return f"http://127.0.0.1:{server.server_port}", server


class ElevenCompatHTTPTests(unittest.TestCase):
    def setUp(self):
        self.state = FakeState()
        backend, _ = start_server(self, FakeBackend, self.state)
        self.facade = compat.AppServer(("127.0.0.1", 0), backend, backend)
        self.thread = threading.Thread(
            target=lambda: self.facade.serve_forever(poll_interval=0.01),
            daemon=True,
        )
        self.thread.start()
        self.addCleanup(self.facade.server_close)
        self.addCleanup(self.thread.join, 2)
        self.addCleanup(self.facade.shutdown)
        self.base_url = f"http://127.0.0.1:{self.facade.server_port}"

    def request(self, method, path, body=None, headers=None, raw=None):
        data = raw if raw is not None else (
            json.dumps(body).encode() if body is not None else None
        )
        request = Request(
            self.base_url + path,
            data=data,
            method=method,
            headers=headers or {},
        )
        try:
            with urlopen(request, timeout=3) as response:
                return response.status, response.headers, response.read()
        except HTTPError as error:
            return error.code, error.headers, error.read()

    def request_json(self, method, path, body=None, headers=None):
        status, response_headers, body = self.request(method, path, body, headers)
        return status, response_headers, json.loads(body)

    def assert_no_private_catalog_data(self, payload):
        serialized = json.dumps(payload)
        for private_value in (
            PRIVATE_ID,
            PRIVATE_NAME,
            "private synthetic test data",
            "private-owner",
            "private-synthetic-alias",
        ):
            self.assertNotIn(private_value, serialized)

    def test_models_advertise_all_ten_supported_tts_models(self):
        status, _headers, body = self.request_json("GET", "/v1/models")
        ids = {item["model_id"] for item in body}
        self.assertEqual(status, 200)
        self.assertEqual(len(ids), 10)
        self.assertEqual(ids, set(compat.SUPPORTED_MODEL_MAP))
        self.assertFalse(ids & LEGACY_MODEL_IDS)

    def test_v1_and_v2_voice_catalogs_hide_private_clones(self):
        status, _headers, anonymous = self.request_json("GET", "/v1/voices")
        self.assertEqual(status, 200)
        self.assertEqual(len(anonymous["voices"]), 12)
        self.assertNotIn("my-clone", {item["voice_id"] for item in anonymous["voices"]})
        self.assert_no_private_catalog_data(anonymous)

        status, _headers, audio_alias = self.request_json("GET", "/v1/audio/voices")
        self.assertEqual(status, 200)
        self.assertEqual(audio_alias, anonymous)
        self.assert_no_private_catalog_data(audio_alias)

        keyed = {"xi-api-key": "synthetic-client-key"}
        status, _headers, catalog = self.request_json(
            "GET", "/v1/voices", headers=keyed
        )
        self.assertEqual(status, 200)
        self.assertEqual(len(catalog["voices"]), 13)
        self.assertEqual(catalog["voices"][-1]["voice_id"], "my-clone")
        self.assert_no_private_catalog_data(catalog)

        for headers in (None, keyed):
            status, _headers, _detail = self.request_json(
                "GET", f"/v1/voices/{quote(PRIVATE_ID)}", headers=headers
            )
            self.assertEqual(status, 404)
        status, _headers, alias = self.request_json(
            "GET", "/v1/voices/my-clone", headers=keyed
        )
        self.assertEqual(status, 200)
        self.assertEqual(alias["voice_id"], "my-clone")
        self.assert_no_private_catalog_data(alias)

        status, _headers, first = self.request_json(
            "GET", "/v2/voices?page_size=5", headers=keyed
        )
        self.assertEqual(status, 200)
        self.assertEqual(first["total_count"], 13)
        self.assertTrue(first["has_more"])
        self.assertEqual(first["next_page_token"], "5")
        status, _headers, second = self.request_json(
            "GET",
            "/v2/voices?" + urlencode(
                {"page_size": 5, "next_page_token": first["next_page_token"]}
            ),
            headers=keyed,
        )
        self.assertEqual(status, 200)
        self.assertFalse(
            {item["voice_id"] for item in first["voices"]}
            & {item["voice_id"] for item in second["voices"]}
        )
        self.assert_no_private_catalog_data(first)
        self.assert_no_private_catalog_data(second)

        status, _headers, matched = self.request_json(
            "GET", "/v2/voices?search=public+sample+00", headers=keyed
        )
        self.assertEqual(status, 200)
        self.assertEqual([item["voice_id"] for item in matched["voices"]], ["preset-00"])
        self.assert_no_private_catalog_data(matched)

    def test_v2_voice_pagination_rejects_bad_parameters(self):
        for query in (
            "page_size=0",
            "page_size=101",
            "page_size=bad",
            "next_page_token=bad",
            "next_page_token=-1",
            "next_page_token=999999999999999999999999",
        ):
            with self.subTest(query=query):
                status, _headers, _body = self.request(
                    "GET", "/v2/voices?" + query
                )
                self.assertEqual(status, 400)

    def test_speech_translates_headers_fields_and_my_clone_without_modifying_voice(self):
        status, headers, audio = self.request(
            "POST",
            "/v1/text-to-speech/my-clone?output_format=mp3_44100_128",
            {
                "text": "hello",
                "model_id": "eleven_multilingual_v2",
                "voice_settings": {"stability": 0.4},
                "language_code": "en",
            },
            {"xi-api-key": "synthetic-client-key", "Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers.get_content_type(), "audio/mpeg")
        self.assertEqual(headers.get("Access-Control-Allow-Origin"), "*")
        self.assertEqual(audio, b"ID3-synthetic-mp3")
        call = self.state.speech_calls[-1]
        self.assertEqual(call["authorization"], "Bearer synthetic-client-key")
        self.assertIsNone(call["xi_api_key"])
        self.assertEqual(call["body"]["voice"], "my-clone")
        self.assertEqual(call["body"]["voice_settings"], {"stability": 0.4})
        self.assertEqual(call["body"]["language"], "en")
        self.assertNotIn("~s~", call["body"]["voice"])

        status, _headers, _audio = self.request(
            "POST",
            "/v1/text-to-speech/synthetic-private-id-0001/stream",
            {"text": "hello"},
            {"Authorization": "Bearer synthetic-client-key", "Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(
            self.state.speech_calls[-1]["body"]["voice"],
            "synthetic-private-id-0001",
        )

        self.state.status = 403
        status, _headers, body = self.request_json(
            "POST",
            "/v1/text-to-speech/synthetic-private-id-0001",
            {"text": "hello"},
            {"xi-api-key": "synthetic-client-key", "Content-Type": "application/json"},
        )
        self.assertEqual(status, 403)
        self.assert_no_private_catalog_data(body)

    def test_auth_downstream_status_format_errors_and_preflight(self):
        headers = {"xi-api-key": "synthetic-client-key", "Content-Type": "application/json"}
        status, _headers, body = self.request_json(
            "POST", "/v1/text-to-speech/voice-123456", {"text": "hello"},
            {"Content-Type": "application/json"},
        )
        self.assertEqual(status, 401)
        self.assertEqual(body["detail"]["status"], "invalid_api_key")

        for upstream_status, expected in ((401, 401), (403, 403), (404, 404), (429, 429), (500, 502), (504, 504)):
            with self.subTest(upstream_status=upstream_status):
                self.state.status = upstream_status
                status, _headers, _body = self.request(
                    "POST", "/v1/text-to-speech/voice-123456", {"text": "hello"}, headers
                )
                self.assertEqual(status, expected)
        self.state.status = 200

        for output_format in ("pcm_16000", "mp3_44100_777", "unknown"):
            with self.subTest(output_format=output_format):
                status, _headers, _body = self.request(
                    "POST",
                    "/v1/text-to-speech/voice-123456?" + urlencode({"output_format": output_format}),
                    {"text": "hello"},
                    headers,
                )
                self.assertEqual(status, 400)

        status, headers, _body = self.request(
            "OPTIONS",
            "/v1/models",
            headers={
                "Origin": "https://client.example",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "xi-api-key,authorization,content-type",
            },
        )
        self.assertEqual(status, 204)
        self.assertEqual(headers.get("Access-Control-Allow-Origin"), "*")
        allowed = (headers.get("Access-Control-Allow-Headers") or "").lower()
        self.assertTrue(all(name in allowed for name in ("xi-api-key", "authorization", "content-type")))

    def test_invalid_content_length_json_shape_types_and_unknown_model_are_400(self):
        with socket.create_connection(("127.0.0.1", self.facade.server_port), timeout=3) as connection:
            connection.settimeout(3)
            connection.sendall(
                b"POST /v1/text-to-speech/voice-123456 HTTP/1.1\r\n"
                b"Host: localhost\r\nContent-Length: invalid\r\n"
                b"xi-api-key: synthetic-client-key\r\n\r\n"
            )
            received = bytearray()
            while b"\r\n\r\n" not in received:
                chunk = connection.recv(4096)
                if not chunk:
                    break
                received.extend(chunk)
            response = bytes(received)
        self.assertIn(b"400", response.split(b"\r\n", 1)[0])
        self.assertIn(b"Connection: close", response)

        headers = {"xi-api-key": "synthetic-client-key", "Content-Type": "application/json"}
        for body in (
            [], None, {"text": 12}, {"text": ["hello"]}, {"text": "  "},
            {"text": "hello", "model_id": 12}, {"text": "hello", "model_id": None},
            {"text": "hello", "model_id": "not-a-model"},
            {"text": "hello", "voice_settings": "not-an-object"},
        ):
            with self.subTest(body=body):
                status, _headers, _payload = self.request(
                    "POST", "/v1/text-to-speech/voice-123456", body, headers
                )
                self.assertEqual(status, 400)

        status, _headers, _audio = self.request(
            "POST", "/v1/text-to-speech/voice-123456",
            {"text": "hello"}, headers,
        )
        self.assertEqual(status, 200)
        self.assertEqual(self.state.speech_calls[-1]["body"]["model"], compat.DEFAULT_MODEL)


if __name__ == "__main__":
    unittest.main()
