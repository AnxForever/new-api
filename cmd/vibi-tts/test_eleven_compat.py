#!/usr/bin/env python3
"""Focused HTTP contract tests for the ElevenLabs-compatible facade."""

import json
import socket
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock
from urllib.error import HTTPError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, urlopen

import eleven_compat as compat

HAN = r"[\u4e00-\u9fff]"


LEGACY_MODEL_IDS = {
    "eleven_monolingual_v1",
}
PRIVATE_ID = "synthetic-private-id-0001"
PRIVATE_NAME = "synthetic-private-name-0001"
OFFICIAL_ID = "officialvoice0001"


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
                    "voice_id": OFFICIAL_ID,
                    "name": "Official Voice 01",
                    "description": "Official premade sample",
                    "labels": {"language": "en"},
                    "aliases": [],
                    "source": "preset",
                    "provider": "elevenlabs",
                    "official": True,
                    "preview_url": "https://example.invalid/official-preview.mp3",
                }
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
        self.catalog_auth = []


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
            self.server.state.catalog_auth.append(self.headers.get("Authorization"))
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

    def test_models_advertise_every_accepted_tts_model(self):
        status, _headers, body = self.request_json("GET", "/v1/models")
        ids = {item["model_id"] for item in body}
        self.assertEqual(status, 200)
        self.assertEqual(ids, set(compat.SUPPORTED_MODEL_MAP))
        self.assertFalse(ids & LEGACY_MODEL_IDS)
        # The site's own short names are accepted too, so a client that read
        # them from the site never has to translate them back.
        for short_name in ("eleven", "eleven-turbo", "tts-1", "tts-1-hd", "gpt-4o-mini-tts"):
            self.assertIn(short_name, ids)

    def test_v1_and_v2_voice_catalogs_hide_private_clones(self):
        status, _headers, anonymous = self.request_json("GET", "/v1/voices")
        self.assertEqual(status, 200)
        self.assertEqual(len(anonymous["voices"]), 13)
        self.assertNotIn("my-clone", {item["voice_id"] for item in anonymous["voices"]})
        self.assert_no_private_catalog_data(anonymous)

        official = next(
            item for item in anonymous["voices"] if item["voice_id"] == OFFICIAL_ID
        )
        self.assertTrue(official["official"])
        self.assertEqual(official["provider"], "elevenlabs")
        self.assertEqual(
            official["preview_url"], "https://example.invalid/official-preview.mp3"
        )
        self.assertEqual(
            anonymous["voices"][0]["preview_url"],
            "/voices/previews/preset-00.mp3?v=2",
        )
        # OpenAI-shaped readers (Operit) skip entries without `id`; a catalog of
        # voice_id-only objects shows up as an empty voice list to them.
        for item in anonymous["voices"]:
            self.assertEqual(item["id"], item["voice_id"])
            self.assertEqual(item["locale"], item["labels"].get("language", ""))
            self.assertIn("gender", item)

        status, _headers, audio_alias = self.request_json("GET", "/v1/audio/voices")
        self.assertEqual(status, 200)
        self.assertEqual(audio_alias, anonymous)
        self.assert_no_private_catalog_data(audio_alias)

        keyed = {"xi-api-key": "synthetic-client-key"}
        status, _headers, catalog = self.request_json(
            "GET", "/v1/voices", headers=keyed
        )
        self.assertEqual(status, 200)
        self.assertEqual(len(catalog["voices"]), 14)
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
        self.assertEqual(first["total_count"], 14)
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

    def test_voice_catalog_forwards_the_caller_key_and_respects_its_group(self):
        keyed = {"xi-api-key": "synthetic-client-key"}
        self.request_json("GET", "/v1/voices", headers=keyed)
        self.assertEqual(
            self.state.catalog_auth[-1], "Bearer synthetic-client-key"
        )

        # The adapter cuts the list by the token's group and reports which
        # group it used. A clone cannot be synthesized on the official route,
        # so listing "my-clone" there only moves the 400 to the next request.
        self.state.catalog["group"] = "语音-官方"
        status, _headers, catalog = self.request_json(
            "GET", "/v1/voices", headers=keyed
        )
        self.assertEqual(status, 200)
        self.assertNotIn(
            "my-clone", {item["voice_id"] for item in catalog["voices"]}
        )

        self.state.catalog["group"] = "语音-第三方"
        status, _headers, catalog = self.request_json(
            "GET", "/v1/voices", headers=keyed
        )
        self.assertEqual(status, 200)
        self.assertEqual(catalog["voices"][-1]["voice_id"], "my-clone")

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

    def test_dialogue_synthesizes_each_input_and_returns_one_audio_stream(self):
        headers = {"xi-api-key": "synthetic-client-key", "Content-Type": "application/json"}
        body = {
            "inputs": [
                {"text": "Hello there", "voice_id": "preset-00"},
                {"text": "Hi, how are you?", "voice_id": "preset-01"},
            ],
            "language_code": "en",
        }
        with mock.patch.object(compat, "concat_audio", return_value=b"joined-audio"):
            status, response_headers, audio = self.request(
                "POST",
                "/v1/text-to-dialogue?output_format=mp3_44100_128",
                body,
                headers,
            )
        self.assertEqual(status, 200)
        self.assertEqual(response_headers.get_content_type(), "audio/mpeg")
        self.assertEqual(audio, b"joined-audio")
        self.assertEqual(len(self.state.speech_calls), 2)
        self.assertEqual(
            self.state.speech_calls[0]["body"],
            {"model": "eleven-v3", "input": "Hello there", "voice": "preset-00", "language": "en"},
        )
        self.assertEqual(
            self.state.speech_calls[1]["body"],
            {"model": "eleven-v3", "input": "Hi, how are you?", "voice": "preset-01", "language": "en"},
        )
        self.assertEqual(
            self.state.speech_calls[0]["authorization"], "Bearer synthetic-client-key"
        )

        status, _headers, audio = self.request(
            "POST",
            "/v1/text-to-dialogue/stream",
            {"inputs": [{"text": "Solo", "voice_id": "preset-02"}], "model_id": "eleven_v3"},
            headers,
        )
        self.assertEqual(status, 200)
        self.assertEqual(audio, b"ID3-synthetic-mp3")
        self.assertEqual(self.state.speech_calls[-1]["body"]["model"], "eleven-v3")

    def test_dialogue_rejects_invalid_requests_and_relays_upstream_errors(self):
        headers = {"xi-api-key": "synthetic-client-key", "Content-Type": "application/json"}
        for body in (
            {},
            {"inputs": []},
            {"inputs": "not-a-list"},
            {"inputs": ["not-an-object"]},
            {"inputs": [{"voice_id": "preset-00"}]},
            {"inputs": [{"text": "  ", "voice_id": "preset-00"}]},
            {"inputs": [{"text": 12, "voice_id": "preset-00"}]},
            {"inputs": [{"text": "hi", "voice_id": "bad voice!"}]},
            {"inputs": [{"text": "hi"}], "model_id": "not-a-model"},
            {"inputs": [{"text": "hi"}], "language_code": 12},
            {"inputs": [{"text": "x" * 20001, "voice_id": "preset-00"}]},
            {"inputs": [{"text": "hi", "voice_id": f"voice-{index:06d}"} for index in range(11)]},
            {"inputs": [{"text": "hi", "voice_id": "preset-00"}] * 21},
        ):
            with self.subTest(body=str(body)[:80]):
                status, _headers, payload = self.request_json(
                    "POST", "/v1/text-to-dialogue", body, headers
                )
                self.assertEqual(status, 400)
                # Users are beginners; every refusal explains itself in Chinese.
                self.assertRegex(payload["detail"]["message"], HAN)

        status, _headers, _payload = self.request(
            "POST", "/v1/text-to-dialogue",
            {"inputs": [{"text": "hi", "voice_id": "preset-00"}]},
            {"Content-Type": "application/json"},
        )
        self.assertEqual(status, 401)

        status, _headers, _payload = self.request(
            "POST", "/v1/text-to-dialogue?output_format=ulaw_8000",
            {"inputs": [{"text": "hi", "voice_id": "preset-00"}]},
            headers,
        )
        self.assertEqual(status, 400)

        self.state.status = 400
        self.state.message = "upstream rejected the voice"
        status, _headers, payload = self.request_json(
            "POST", "/v1/text-to-dialogue",
            {"inputs": [{"text": "hi", "voice_id": "preset-00"}]},
            headers,
        )
        self.assertEqual(status, 400)
        # Raw English from the relay is replaced, the relay's Chinese is kept.
        self.assertRegex(payload["detail"]["message"], HAN)
        self.assertNotIn("upstream", payload["detail"]["message"])

        self.state.message = "音色不在你的分组里"
        status, _headers, payload = self.request_json(
            "POST", "/v1/text-to-dialogue",
            {"inputs": [{"text": "hi", "voice_id": "preset-00"}]},
            headers,
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["detail"]["message"], "音色不在你的分组里")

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
                status, _headers, body = self.request_json(
                    "POST", "/v1/text-to-speech/voice-123456", {"text": "hello"}, headers
                )
                self.assertEqual(status, expected)
                self.assertRegex(body["detail"]["message"], HAN)
        self.state.status = 200

        for output_format in ("pcm_12345", "mp3_44100_777", "unknown"):
            with self.subTest(output_format=output_format):
                status, _headers, _body = self.request(
                    "POST",
                    "/v1/text-to-speech/voice-123456?" + urlencode({"output_format": output_format}),
                    {"text": "hello"},
                    headers,
                )
                self.assertEqual(status, 400)

        # A browser game asks for raw PCM first; it gets PCM, not a 400.
        with mock.patch.object(compat, "pcm_available", return_value=True), mock.patch.object(
            compat, "to_pcm", return_value=b"\x00\x01" * 8
        ) as convert:
            status, pcm_headers, body = self.request(
                "POST", "/v1/text-to-speech/voice-123456?output_format=pcm_48000",
                {"text": "hello"}, headers,
            )
        self.assertEqual((status, body), (200, b"\x00\x01" * 8))
        self.assertEqual(pcm_headers.get("Content-Type"), "audio/pcm")
        self.assertEqual(convert.call_args.args[1], 48000)
        # Without ffmpeg the refusal still says what to send instead.
        with mock.patch.object(compat, "pcm_available", return_value=False):
            status, _headers, body = self.request_json(
                "POST", "/v1/text-to-speech/voice-123456?output_format=pcm_48000",
                {"text": "hello"}, headers,
            )
        self.assertEqual(status, 400)
        self.assertIn("mp3_44100_128", body["detail"]["message"])
        with mock.patch.object(compat, "pcm_available", return_value=True), mock.patch.object(
            compat, "to_pcm", side_effect=OSError("bad mp3")
        ):
            status, _headers, body = self.request_json(
                "POST", "/v1/text-to-speech/voice-123456?output_format=pcm_44100",
                {"text": "hello"}, headers,
            )
        self.assertEqual(status, 502)
        self.assertRegex(body["detail"]["message"], HAN)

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
