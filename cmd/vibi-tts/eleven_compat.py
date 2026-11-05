#!/usr/bin/env python3
"""ElevenLabs-compatible facade in front of New API's OpenAI speech relay.

Clients that speak the ElevenLabs TTS API (POST /v1/text-to-speech/{voice_id},
xi-api-key auth) are translated into an OpenAI /v1/audio/speech call against the
local New API instance, so quota and billing stay in one place. Standard library
only.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import socket
import urllib.error
import urllib.parse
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
LEGACY_MODEL_IDS = {
    "eleven_monolingual_v1",
}
SUPPORTED_TTS_MODELS = {
    "eleven-v4",
    "eleven-v4-turbo",
    "eleven-v3",
    "eleven-v3-conversational",
    "eleven-multilingual-v2",
    "eleven-storytel-v2",
    "eleven-flash-v2.5",
    "eleven-turbo-v2.5",
    "eleven-turbo-v2",
    "eleven-flash-v2",
}
SUPPORTED_MODEL_MAP = {
    model_id: model
    for model_id, model in MODEL_MAP.items()
    if model_id not in LEGACY_MODEL_IDS and model in SUPPORTED_TTS_MODELS
}
SUPPORTED_MP3_FORMATS = {
    "mp3_22050_32",
    "mp3_44100_32",
    "mp3_44100_64",
    "mp3_44100_96",
    "mp3_44100_128",
    "mp3_44100_192",
}
DEFAULT_MP3_FORMAT = "mp3_44100_128"


class InvalidQuery(ValueError):
    pass


def env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or default).strip()


def my_clone_voice() -> dict:
    """Describe a caller-scoped clone alias without exposing a real voice."""
    return {
        "voice_id": "my-clone",
        "name": "我的最新克隆音色（需先在本站完成克隆）",
        "description": "New API 会根据当前请求的 API Key 解析该账户可用的克隆音色。",
    }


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
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        if status >= 400:
            self.close_connection = True
            self.send_header("Connection", "close")
        self.send_cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def send_cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header(
            "Access-Control-Allow-Headers",
            "xi-api-key, Authorization, Content-Type, Accept",
        )
        self.send_header("Access-Control-Max-Age", "86400")

    def fail(self, status: int, message: str, kind: str = "invalid_request") -> None:
        self.send_json(status, {"detail": {"status": kind, "message": message}})

    def token(self) -> str:
        raw = self.headers.get("xi-api-key") or ""
        if not raw:
            auth = self.headers.get("Authorization") or ""
            if auth.lower().startswith("bearer "):
                raw = auth[7:]
        return raw.strip()

    def fetch_voices(self, include_my_clone: bool = False) -> dict:
        with urllib.request.urlopen(self.adapter + "/v1/voices", timeout=10) as resp:
            data = json.load(resp)
        if not isinstance(data, dict) or not isinstance(data.get("voices"), list):
            raise ValueError("unexpected voice catalog")

        voices = []
        for voice in data["voices"]:
            if not isinstance(voice, dict) or voice.get("source") != "preset":
                continue
            voice_id = voice.get("voice_id")
            name = voice.get("name")
            if not isinstance(voice_id, str) or not isinstance(name, str):
                continue
            public_voice = {
                key: voice[key]
                for key in (
                    "voice_id",
                    "name",
                    "description",
                    "labels",
                    "aliases",
                    "source",
                    "status",
                )
                if key in voice
            }
            public_voice["preview_url"] = (
                f"/voices/previews/{voice_id}.mp3?v=2"
            )
            voices.append(public_voice)

        public_ids = {voice["voice_id"] for voice in voices}
        if include_my_clone:
            voices.append(my_clone_voice())
        result = {"voices": voices}
        default_voice_id = data.get("default_voice_id")
        if isinstance(default_voice_id, str) and default_voice_id in public_ids:
            result["default_voice_id"] = default_voice_id
        return result

    def voice_page(self, query: str) -> dict:
        params = urllib.parse.parse_qs(query, keep_blank_values=True)

        def single(name: str, default: str) -> str:
            values = params.get(name)
            if values is None:
                return default
            if len(values) != 1:
                raise InvalidQuery(f"invalid {name}")
            return values[0]

        page_size_raw = single("page_size", "10")
        page_token = single("next_page_token", "0")
        search = single("search", "")
        try:
            page_size = int(page_size_raw)
        except ValueError as exc:
            raise InvalidQuery("page_size must be an integer from 1 to 100") from exc
        if not 1 <= page_size <= 100:
            raise InvalidQuery("page_size must be an integer from 1 to 100")
        if (
            not page_token.isascii()
            or not page_token.isdecimal()
            or len(page_token) > 10
        ):
            raise InvalidQuery("invalid next_page_token")
        offset = int(page_token)

        voices = self.fetch_voices(include_my_clone=bool(self.token()))["voices"]
        if search:
            term = search.casefold()

            def matches(voice: dict) -> bool:
                values = [voice.get("name", ""), voice.get("description", "")]
                values.extend(voice.get("aliases", []))
                values.extend((voice.get("labels") or {}).values())
                searchable = " ".join(
                    value for value in values if isinstance(value, str)
                )
                return term in searchable.casefold()

            voices = [voice for voice in voices if matches(voice)]

        total_count = len(voices)
        if offset > total_count:
            raise InvalidQuery("invalid next_page_token")
        page = voices[offset : offset + page_size]
        has_more = offset + len(page) < total_count
        return {
            "voices": page,
            "has_more": has_more,
            "total_count": total_count,
            "next_page_token": str(offset + len(page)) if has_more else None,
        }

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path.rstrip("/")
        if path in ("/v1/voices", "/v1/audio/voices"):
            try:
                self.send_json(200, self.fetch_voices(include_my_clone=bool(self.token())))
            except (OSError, ValueError) as exc:
                LOG.warning("voice catalog unavailable: %s", exc)
                self.fail(503, "voice catalog unavailable", "service_unavailable")
            return
        if path == "/v2/voices":
            try:
                page = self.voice_page(parsed.query)
            except InvalidQuery as exc:
                self.fail(400, str(exc))
                return
            except (OSError, ValueError, RuntimeError) as exc:
                LOG.warning("voice catalog unavailable: %s", exc)
                self.fail(503, "voice catalog unavailable", "service_unavailable")
                return
            self.send_json(200, page)
            return
        if path.startswith("/v1/voices/"):
            voice_id = path.rsplit("/", 1)[-1]
            try:
                catalog = self.fetch_voices(include_my_clone=bool(self.token()))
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
                    for key in sorted(SUPPORTED_MODEL_MAP)
                ],
            )
            return
        if path.startswith("/healthz"):
            self.send_json(200, {"ok": True})
            return
        self.fail(404, "not found", "not_found")

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.send_cors_headers()
        self.end_headers()

    def do_POST(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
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

        raw_length = self.headers.get("Content-Length")
        try:
            length = int(raw_length or "")
        except ValueError:
            self.fail(400, "invalid request body length")
            return
        if length <= 0:
            self.fail(400, "invalid request body length")
            return
        if length > MAX_BODY:
            self.fail(413, "request body is too large")
            return
        try:
            request = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeDecodeError):
            self.fail(400, "invalid JSON body")
            return
        if not isinstance(request, dict):
            self.fail(400, "request body must be a JSON object")
            return

        text = request.get("text")
        if not isinstance(text, str) or not text.strip():
            self.fail(400, "text is required")
            return
        if "model_id" not in request:
            model = DEFAULT_MODEL
        else:
            model_id = request.get("model_id")
            if not isinstance(model_id, str) or not model_id.strip():
                self.fail(400, "invalid model_id")
                return
            model = SUPPORTED_MODEL_MAP.get(model_id.strip())
            if model is None:
                self.fail(400, "unknown model_id")
                return

        settings = request.get("voice_settings")
        if settings is not None and not isinstance(settings, dict):
            self.fail(400, "voice_settings must be an object")
            return
        language = request.get("language_code")
        if language is not None and not isinstance(language, str):
            self.fail(400, "language_code must be a string")
            return

        query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
        formats = query.get("output_format", [DEFAULT_MP3_FORMAT])
        if len(formats) != 1 or formats[0] not in SUPPORTED_MP3_FORMATS:
            self.fail(400, "only supported MP3 output formats are available")
            return

        translated = {"model": model, "input": text, "voice": voice_id}
        if settings is not None:
            translated["voice_settings"] = settings
        if language:
            # New API's AudioRequest uses `language`; the adapter translates it
            # to the provider's `language_code` field.
            translated["language"] = language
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
            LOG.warning("relay status=%s", exc.code)
            if exc.code == 401:
                self.fail(401, "invalid API key", "invalid_api_key")
                return
            try:
                payload = json.loads(body)
            except ValueError:
                payload = {}
            error = payload.get("error") if isinstance(payload, dict) else None
            detail = error.get("message") if isinstance(error, dict) else None
            if not isinstance(detail, str) or not detail:
                detail = body.decode("utf-8", "replace") or "upstream request failed"
            detail = str(detail)
            if exc.code == 403:
                self.fail(403, detail[:300], "forbidden")
                return
            if exc.code == 404:
                self.fail(404, detail[:300], "not_found")
                return
            if exc.code == 429:
                self.fail(429, detail[:300], "rate_limit")
                return
            if exc.code == 504:
                self.fail(504, detail[:300], "timeout")
                return
            if 400 <= exc.code < 500:
                self.fail(exc.code, detail[:300], "invalid_request")
                return
            self.fail(502, detail[:300], "upstream_error")
            return
        except (urllib.error.URLError, socket.timeout) as exc:
            self.fail(504, str(exc), "timeout")
            return

        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", str(len(audio)))
        self.send_cors_headers()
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
