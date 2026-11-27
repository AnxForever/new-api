from __future__ import annotations

import base64
import json
import os
import pathlib
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import server  # noqa: E402


class FakeGatewayState:
    calls: list[dict] = []


class FakeGatewayHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return

    def do_GET(self) -> None:
        FakeGatewayState.calls.append({"method": "GET", "path": self.path, "auth": self.headers.get("Authorization")})
        body = json.dumps(
            {
                "voices": [
                    {"voice_id": "fvyMHYPSW5LVgsl7bx57", "name": "予淮", "category": "cloned", "labels": {"gender": "male", "language": "zh"}},
                    {"voice_id": "EXAVITQu4vr4xnSDxMaL", "name": "Sarah", "category": "premade", "labels": {"gender": "female", "language": "en"}},
                ]
            }
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length)
        FakeGatewayState.calls.append({"method": "POST", "path": self.path, "content_type": self.headers.get("Content-Type"), "body": raw})
        if self.path.endswith("/with-timestamps"):
            payload = json.dumps(
                {
                    "audio_base64": base64.b64encode(b"ID3FAKE").decode("ascii"),
                    "alignment": {"characters": ["你", "好"], "character_start_times_seconds": [0.0, 0.2]},
                }
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        audio = b"ID3MP3BYTES"
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", str(len(audio)))
        self.end_headers()
        self.wfile.write(audio)


class MCPServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.httpd = HTTPServer(("127.0.0.1", 0), FakeGatewayHandler)
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.base_url = f"http://127.0.0.1:{cls.httpd.server_port}"

    @classmethod
    def tearDownClass(cls) -> None:
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def setUp(self) -> None:
        FakeGatewayState.calls.clear()
        self.tmpdir = tempfile.TemporaryDirectory()
        self.old_env = {
            "ANX_API_KEY": os.environ.get("ANX_API_KEY"),
            "ANX_BASE_URL": os.environ.get("ANX_BASE_URL"),
            "ANX_OUTPUT_DIR": os.environ.get("ANX_OUTPUT_DIR"),
        }
        os.environ["ANX_API_KEY"] = "sk-test-token"
        os.environ["ANX_BASE_URL"] = self.base_url
        os.environ["ANX_OUTPUT_DIR"] = self.tmpdir.name

    def tearDown(self) -> None:
        for k, v in self.old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmpdir.cleanup()

    def test_initialize_and_list_tools(self) -> None:
        init = server.handle_message({"jsonrpc": "2.0", "id": 1, "method": "initialize"})
        self.assertEqual(init["result"]["serverInfo"]["name"], "anx-voice-mcp")
        tools_res = server.handle_message({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        names = [item["name"] for item in tools_res["result"]["tools"]]
        self.assertEqual(names, ["list_voices", "text_to_speech", "sound_effect", "isolate_audio"])

    def test_list_voices_filter(self) -> None:
        res = server.handle_message({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {"name": "list_voices", "arguments": {"gender": "male", "language": "zh"}},
        })
        payload = json.loads(res["result"]["content"][0]["text"])
        self.assertEqual(payload["count"], 1)
        self.assertEqual(payload["voices"][0]["name"], "予淮")

    def test_tts_timestamps_and_sfx(self) -> None:
        ts_res = server.handle_message({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "text_to_speech",
                "arguments": {"text": "你好", "voice": "fvyMHYPSW5LVgsl7bx57", "with_timestamps": True},
            },
        })
        ts_payload = json.loads(ts_res["result"]["content"][0]["text"])
        self.assertTrue(pathlib.Path(ts_payload["audio_path"]).is_file())
        self.assertEqual(ts_payload["alignment"]["characters"], ["你", "好"])

        sfx_res = server.handle_message({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "sound_effect",
                "arguments": {"text": "soft rain", "duration_seconds": 3.0},
            },
        })
        sfx_payload = json.loads(sfx_res["result"]["content"][0]["text"])
        self.assertTrue(pathlib.Path(sfx_payload["audio_path"]).is_file())

    def test_isolate_audio_upload(self) -> None:
        noisy = pathlib.Path(self.tmpdir.name) / "noisy.mp3"
        noisy.write_bytes(b"NOISYMP3")
        res = server.handle_message({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {"name": "isolate_audio", "arguments": {"input_path": str(noisy)}},
        })
        payload = json.loads(res["result"]["content"][0]["text"])
        self.assertTrue(pathlib.Path(payload["audio_path"]).read_bytes() == b"ID3MP3BYTES")
        self.assertEqual(FakeGatewayState.calls[-1]["path"], "/v1/audio-isolation")


if __name__ == "__main__":
    unittest.main()
