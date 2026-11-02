#!/usr/bin/env python3
"""ElevenLabs-compatible facade in front of New API's OpenAI speech relay.

Clients that speak the ElevenLabs TTS API (POST /v1/text-to-speech/{voice_id},
xi-api-key auth) are translated into an OpenAI /v1/audio/speech call against the
local New API instance, so quota and billing stay in one place. Standard library
only.
"""

from __future__ import annotations

import argparse
import base64
import json
import logging
import os
import re
import socket
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOG = logging.getLogger("vibi-eleven")

MAX_BODY = 1 << 20
MAX_AUDIO = 32 << 20

MODEL_MAP = {
    "eleven_v4": "eleven-v4",
    "eleven_v4_turbo": "eleven-v4-turbo",
    "eleven_v3": "eleven-v3",
    "eleven_v3_conversational": "eleven-v3-conversational",
    "eleven_multilingual_v2": "eleven-multilingual-v2",
    "eleven_turbo_v2_5": "eleven-turbo-v2.5",
    "eleven_turbo_v2": "eleven-turbo-v2",
    "eleven_flash_v2_5": "eleven-flash-v2.5",
    "eleven_flash_v2": "eleven-flash-v2",
    "eleven_storytel_v2": "eleven-storytel-v2",
    "eleven_monolingual_v1": "eleven-multilingual-v2",
}
DEFAULT_MODEL = "eleven-v4-turbo"
VOICE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$")


def env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or default).strip()


class Handler(BaseHTTPRequestHandler):
    server_version = "vibi-eleven"
    protocol_version = "HTTP/1.1"

    @property
    def newapi(self) -> str:
        return self.server.newapi  # type: ignore[attr-defined]

    @property
    def adapter(self) -> str:
        return self.server.adapter  # type: ignore[attr-defined]

    def log_message(self, fmt: str, *args) -> None:  # noqa: A003
        LOG.info("%s - %s", self.address_string(), fmt % args)

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode()
        if status >= 400:
            self.close_connection = True
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def fail(self, status: int, message: str, kind: str = "invalid_request") -> None:
        self.send_json(status, {"detail": {"status": kind, "message": message}})

    def token(self) -> str:
        raw = self.headers.get("xi-api-key") or ""
        if not raw:
            auth = self.headers.get("Authorization") or ""
            if auth.lower().startswith("bearer "):
                raw = auth[7:]
        return raw.strip()

    def fetch_voices(self) -> dict:
        with urllib.request.urlopen(self.adapter + "/v1/voices", timeout=10) as resp:
            data = json.load(resp)
        for voice in data.get("voices", []):
            # Cloned voices have no static preview file; only presets do.
            if voice.get("source") != "cloned":
                voice["preview_url"] = (
                    f"/voices/previews/{voice['voice_id']}.mp3?v=2"
                )
        return data

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?")[0].rstrip("/")
        if path == "/v1/voices":
            try:
                self.send_json(200, self.fetch_voices())
            except (OSError, ValueError) as exc:
                LOG.warning("voice catalog unavailable: %s", exc)
                self.fail(503, "voice catalog unavailable", "service_unavailable")
            return
        if path.startswith("/v1/voices/"):
            voice_id = path.rsplit("/", 1)[-1]
            try:
                catalog = self.fetch_voices()
            except (OSError, ValueError) as exc:
                self.fail(503, f"voice catalog unavailable: {exc}", "service_unavailable")
                return
            for voice in catalog["voices"]:
                if voice["voice_id"] == voice_id or voice_id in voice.get("aliases", []):
                    self.send_json(200, voice)
                    return
            self.fail(404, "voice not found", "not_found")
            return
        if path == "/v1/models":
            self.send_json(
                200,
                [
                    {"model_id": key, "name": key, "can_do_text_to_speech": True}
                    for key in sorted(MODEL_MAP)
                ],
            )
            return
        if path.startswith("/healthz"):
            self.send_json(200, {"ok": True})
            return
        self.fail(404, "not found", "not_found")

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?")[0]
        if not path.startswith("/v1/text-to-speech/"):
            self.fail(404, "not found", "not_found")
            return
        rest = path[len("/v1/text-to-speech/") :].strip("/")
        if rest.endswith("/stream"):
            rest = rest[: -len("/stream")]
        voice_id = rest
        if not VOICE_ID_RE.match(voice_id):
            self.fail(400, "invalid voice id")
            return

        token = self.token()
        if not token:
            self.fail(401, "missing xi-api-key", "invalid_api_key")
            return

        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            self.fail(400, "invalid request body length")
            return
        if length <= 0 or length > MAX_BODY:
            self.fail(400, "invalid request body")
            return
        try:
            request = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeDecodeError):
            self.fail(400, "invalid JSON body")
            return

        text = str(request.get("text") or "")
        if not text.strip():
            self.fail(400, "text is required")
            return
        model = MODEL_MAP.get(str(request.get("model_id") or "").strip(), DEFAULT_MODEL)
        translated = {"model": model, "input": text, "voice": voice_id}
        settings = request.get("voice_settings") if isinstance(request.get("voice_settings"), dict) else None
        language = str(request.get("language_code") or "").strip()
        extra = {}
        if settings:
            translated["voice_settings"] = settings
            extra["settings"] = settings
        if language:
            translated["language_code"] = language
            extra["language"] = language
        if extra:
            blob = base64.urlsafe_b64encode(
                json.dumps(extra, separators=(",", ":"), ensure_ascii=False).encode()
            ).decode().rstrip("=")
            translated["voice"] = f"{voice_id}~s~{blob}"
        payload = json.dumps(translated).encode()

        relay = self.newapi.rstrip("/") + "/v1/audio/speech"
        req = urllib.request.Request(
            relay, data=payload, method="POST",
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
        )
        try:
            with urllib.request.urlopen(req, timeout=180) as resp:
                audio = resp.read(MAX_AUDIO)
        except urllib.error.HTTPError as exc:
            body = exc.read(4096)
            LOG.warning("relay status=%s body=%s", exc.code, body[:200])
            if exc.code == 401:
                self.fail(401, "invalid API key", "invalid_api_key")
                return
            try:
                detail = json.loads(body).get("error", {}).get("message") or body.decode("utf-8", "replace")
            except ValueError:
                detail = body.decode("utf-8", "replace")
            status = 400 if exc.code in (400, 422) else 429 if exc.code == 429 else 502
            self.fail(status, detail[:300], "invalid_request" if status == 400 else "upstream_error")
            return
        except (urllib.error.URLError, socket.timeout) as exc:
            self.fail(504, str(exc), "timeout")
            return

        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", str(len(audio)))
        self.end_headers()
        self.wfile.write(audio)


class AppServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, newapi: str, adapter: str):
        super().__init__(address, Handler)
        self.newapi = newapi
        self.adapter = adapter


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--listen", default=env("LISTEN_ADDR", "127.0.0.1:8091"))
    parser.add_argument("--newapi", default=env("NEWAPI_BASE", "http://127.0.0.1:3000"))
    parser.add_argument("--adapter", default=env("ADAPTER_BASE", "http://127.0.0.1:8090"))
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    host, _, port = args.listen.rpartition(":")
    server = AppServer((host or "127.0.0.1", int(port)), args.newapi, args.adapter)
    LOG.info("listening on %s newapi=%s adapter=%s", args.listen, args.newapi, args.adapter)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
