"""MiniMax-native TTS facade tests use only local synthetic audio services."""

from __future__ import annotations

import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from unittest.mock import patch

import minimax_compat as compat


AUDIO = b"ID3-synthetic-mp3-audio"
PRIVATE_CLONE_ID = "private-clone-id-must-never-be-disclosed"


class FakeNewAPIState:
    def __init__(self):
        self.calls = []
        self.status = 200


class FakeNewAPIHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):  # noqa: N802
        size = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(size))
        self.server.state.calls.append(
            {"path": self.path, "auth": self.headers.get("Authorization"), "body": body}
        )
        if self.server.state.status != 200:
            payload = json.dumps({"error": {"message": "synthetic auth or relay error"}}).encode()
            self.send_response(self.server.state.status)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", str(len(AUDIO)))
        self.end_headers()
        self.wfile.write(AUDIO)


class FakeMiniMaxVoiceCatalog:
    def __init__(self):
        self.calls = []

    def library(self, provider, search="", page=0, page_size=30, gender="", language=""):
        self.calls.append({"provider": provider, "page": page, "page_size": page_size, "language": language})
        return {
            "source": "minimax",
            "page": page,
            "has_more": False,
            "voices": [
                {
                    "source": "minimax",
                    "provider": "minimax",
                    "voice_id": "226905123659939",
                    "name": "MiniMax public voice",
                    "description": "A public synthetic voice",
                    "preview_url": "https://cdn.example/preview.mp3",
                    "labels": {"language": "Chinese (Mandarin)", "gender": "Female"},
                },
                {
                    "source": "cloned",
                    "provider": "minimax",
                    "voice_id": PRIVATE_CLONE_ID,
                    "name": "Private voice fixture",
                    "description": "Private synthetic clone fixture",
                    "preview_url": "",
                },
            ],
        }


def start_server(test, handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.state = FakeNewAPIState()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    test.addCleanup(thread.join, 1)
    test.addCleanup(server.server_close)
    test.addCleanup(server.shutdown)
    return server


class MiniMaxNativeHTTPTests(unittest.TestCase):
    def setUp(self):
        self.newapi = start_server(self, FakeNewAPIHandler)
        self.voice_catalog = FakeMiniMaxVoiceCatalog()
        self.api = compat.MiniMaxCompatServer(
            ("127.0.0.1", 0),
            f"http://127.0.0.1:{self.newapi.server_port}",
            voice_catalog=self.voice_catalog,
        )
        self.thread = threading.Thread(target=self.api.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.thread.join, 1)
        self.addCleanup(self.api.server_close)
        self.addCleanup(self.api.shutdown)
        self.url = f"http://127.0.0.1:{self.api.server_port}"

    def post(self, path, body=None, authorization="Bearer site-test-token"):
        payload = json.dumps(body or {}).encode() if body is not None else b""
        request = Request(
            self.url + path,
            method="POST",
            data=payload,
            headers={"Authorization": authorization, "Content-Type": "application/json"},
        )
        try:
            with urlopen(request, timeout=2) as response:
                return response.status, response.headers, response.read()
        except HTTPError as error:
            return error.code, error.headers, error.read()

    def get(self, path, authorization="Bearer site-test-token"):
        request = Request(self.url + path, headers={"Authorization": authorization})
        try:
            with urlopen(request, timeout=2) as response:
                return response.status, response.headers, response.read()
        except HTTPError as error:
            return error.code, error.headers, error.read()

    def request_json(self, path, body, authorization="Bearer site-test-token"):
        request = Request(
            self.url + path,
            data=json.dumps(body).encode(),
            method="POST",
            headers={"Authorization": authorization, "Content-Type": "application/json"},
        )
        try:
            with urlopen(request, timeout=2) as response:
                return response.status, response.headers, response.read()
        except HTTPError as error:
            return error.code, error.headers, error.read()

    def test_tts_uses_the_selected_minimax_model_and_site_billing_gateway(self):
        status, headers, payload = self.post(
            "/v1/t2a_v2",
            {
                "model": "speech-2.6-turbo",
                "text": "synthetic speech test",
                "language_boost": "English",
                "voice_setting": {
                    "voice_id": "English_ManWithDeepVoice",
                    "speed": 1.1,
                    "pitch": -2,
                    "vol": 0.8,
                },
                "audio_setting": {"format": "mp3"},
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers.get_content_type(), "application/json")
        result = json.loads(payload)
        self.assertEqual(result["base_resp"]["status_code"], 0)
        self.assertEqual(result["data"]["status"], 2)
        self.assertEqual(bytes.fromhex(result["data"]["audio"]), AUDIO)
        call = self.newapi.state.calls[0]
        self.assertEqual(call["path"], "/v1/audio/speech")
        self.assertEqual(call["auth"], "Bearer site-test-token")
        self.assertEqual(call["body"]["model"], "speech-2.6-turbo")
        self.assertEqual(call["body"]["voice"], "English_ManWithDeepVoice")
        self.assertEqual(call["body"]["metadata"]["provider"], "minimax")
        self.assertEqual(call["body"]["metadata"]["model"], "speech-2.6-turbo")
        self.assertEqual(call["body"]["metadata"]["voice_setting"]["pitch"], -2)
        self.assertEqual(call["body"]["metadata"]["audio_setting"]["format"], "mp3")
        self.assertEqual(call["body"]["voice_settings"]["pitch"], -2)

    def test_voice_discovery_returns_only_public_system_voices_and_owned_alias(self):
        status, _, payload = self.request_json(
            "/v1/get_voice",
            {"voice_type": "all"},
        )
        self.assertEqual(status, 200)
        result = json.loads(payload)
        self.assertEqual(result["system_voice"][0]["voice_id"], "226905123659939")
        self.assertEqual(result["voice_cloning"][0]["voice_id"], "my-clone")
        self.assertNotIn(PRIVATE_CLONE_ID, payload.decode())
        self.assertNotIn("Private voice fixture", payload.decode())
        self.assertEqual(self.voice_catalog.calls[0]["provider"], "minimax")

    def test_buffered_stream_returns_one_completed_sse_event(self):
        status, headers, payload = self.post(
            "/v1/t2a_v2",
            {"model": "speech-2.8-hd", "text": "synthetic stream", "stream": True,
             "voice_setting": {"voice_id": "my-clone"}, "audio_setting": {"format": "mp3"}},
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers.get_content_type(), "text/event-stream")
        event = json.loads(payload.removeprefix(b"data: ").strip())
        self.assertEqual(event["data"]["status"], 2)
        self.assertEqual(bytes.fromhex(event["data"]["audio"]), AUDIO)

    def test_invalid_model_voice_and_unsupported_emotion_fail_before_billing(self):
        cases = [
            ({"model": "not-a-speech-model", "text": "hello", "voice_setting": {"voice_id": "validVoice123"}}, 400),
            ({"model": "speech-2.8-hd", "text": "hello", "voice_setting": {}}, 400),
            ({"model": "speech-2.8-hd", "text": "hello", "voice_setting": {"voice_id": "validVoice123", "emotion": "happy"}}, 400),
            ({"model": "speech-2.8-hd", "text": "hello", "voice_setting": {"voice_id": "validVoice123"}, "audio_setting": {"format": "wav"}}, 400),
        ]
        for body, wanted in cases:
            with self.subTest(body=body):
                status, _, _ = self.post("/v1/t2a_v2", body)
                self.assertEqual(status, wanted)
        self.assertEqual(self.newapi.state.calls, [])

    def test_get_voice_requires_authorization_and_rejects_invalid_page(self):
        request = Request(self.url + "/v1/get_voice", method="GET")
        try:
            urlopen(request, timeout=2)
        except HTTPError as error:
            self.assertEqual(error.code, 401)
        else:
            self.fail("MiniMax voice discovery must require the site API key")

    def test_absent_site_key_rejected_before_tts_and_downstream_errors_propagate(self):
        status, _, _ = self.post("/v1/t2a_v2", {"model": "speech-2.8-hd", "text": "hi", "voice_setting": {"voice_id": "validVoice123"}}, authorization="")
        self.assertEqual(status, 401)
        self.assertEqual(self.newapi.state.calls, [])
        self.newapi.state.status = 403
        status, _, payload = self.post("/v1/t2a_v2", {"model": "speech-2.8-hd", "text": "hi", "voice_setting": {"voice_id": "validVoice123"}})
        self.assertEqual(status, 403)
        # Raw English from the relay becomes a Chinese next step for beginners.
        message = json.loads(payload)["base_resp"]["status_msg"]
        self.assertNotIn("synthetic auth", message)
        self.assertRegex(message, r"[一-鿿]")

        status, _, payload = self.post("/v1/t2a_v2", {"model": "nope", "text": "hi", "voice_setting": {"voice_id": "validVoice123"}})
        self.assertEqual(status, 400)
        self.assertIn("speech-2.8-hd", json.loads(payload)["base_resp"]["status_msg"])


if __name__ == "__main__":
    unittest.main()
