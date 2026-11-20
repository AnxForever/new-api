#!/usr/bin/env python3
"""ElevenLabs-compatible facade in front of New API's OpenAI speech relay.

Clients that speak the ElevenLabs TTS API (POST /v1/text-to-speech/{voice_id},
POST /v1/text-to-dialogue, xi-api-key auth) are translated into OpenAI
/v1/audio/speech calls against the local New API instance, so quota and billing
stay in one place. Dialogue turns are synthesized one by one and joined into a
single MP3. Standard library only; ffmpeg is used for joining when available.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import shutil
import socket
import subprocess
import tempfile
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
    # Clients that read the site's own model list send the short public names.
    # They mean the same engines the ElevenLabs ids above do, so accept
    # them instead of answering "unknown model_id" to a name we advertise.
    "eleven": "eleven-v4",
    "eleven-turbo": "eleven-v4-turbo",
    "eleven-v3": "eleven-v3",
    "eleven-multilingual-v2": "eleven-multilingual-v2",
    "eleven-turbo-v2.5": "eleven-turbo-v2.5",
    "eleven-flash-v2.5": "eleven-flash-v2.5",
    "tts-1": "eleven-v4-turbo",
    "tts-1-hd": "eleven-v4",
    "gpt-4o-mini-tts": "eleven-v4-turbo",
    "eleven_monolingual_v1": "eleven-multilingual-v2",
}
DEFAULT_MODEL = "eleven-v4-turbo"
# Official voice ids are 20-character alphanumerics, but ElevenLabs's own
# route accepts the published name too ("Sarah", "Adam"), and every client
# picker offers the name. Refusing anything shorter than six characters turned
# those into a 400 that looked like a broken key.
VOICE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{2,64}$")
LEGACY_MODEL_IDS = {
    "eleven_monolingual_v1",
}
SUPPORTED_TTS_MODELS = {
    "eleven-v4",
    "eleven-v4-turbo",
    "eleven-v3",
    "eleven-v3-conversational",
    "eleven-multilingual-v2",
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
# Browser RP games ask for raw PCM first and only fall back to MP3 after
# two refusals per line. ElevenLabs' pcm_* is 16-bit little-endian mono
# with no header, which ffmpeg produces from the relay's MP3.
PCM_FORMATS = {
    "pcm_8000": 8000,
    "pcm_16000": 16000,
    "pcm_22050": 22050,
    "pcm_24000": 24000,
    "pcm_44100": 44100,
    "pcm_48000": 48000,
}
DEFAULT_DIALOGUE_MODEL = "eleven-v3"
MAX_DIALOGUE_INPUTS = 20
MAX_DIALOGUE_VOICES = 10
MAX_DIALOGUE_CHARS = 20000


CATALOG_DOWN = "音色列表暂时拉不到：请过一两分钟再刷新，一直不行请到 QQ 群找站长"
HAN_RE = re.compile(r"[\u4e00-\u9fff]")
RELAY_FALLBACK = {
    400: "这次请求没通过：请检查音色 ID、模型名和文字后再试",
    403: "这个令牌不能用语音：请到「令牌」页面把分组改成「语音-官方」，或新建一个语音令牌",
    404: "找不到这个音色或模型：请在「语音工作台 → 音色库」里复制音色 ID 再填",
    429: "请求太快了：请等几秒再试",
    504: "生成超时了：请稍后再试，或把文字分短一点",
}
UPSTREAM_FALLBACK = "语音服务暂时出错了：请稍后再试，一直不行请到 QQ 群找站长"


def plain_relay_message(status: int, detail: str) -> str:
    """Keep the relay's Chinese explanation; replace a raw English one."""
    if HAN_RE.search(detail):
        return detail
    if 400 <= status < 500:
        return RELAY_FALLBACK.get(status, RELAY_FALLBACK[400])
    return RELAY_FALLBACK.get(status, UPSTREAM_FALLBACK)


class InvalidQuery(ValueError):
    pass


class RelayError(Exception):
    """A /v1/audio/speech failure translated for the ElevenLabs client."""

    def __init__(self, status: int, message: str, kind: str):
        super().__init__(message)
        self.status = status
        self.message = message
        self.kind = kind


def concat_audio(parts: list[bytes]) -> bytes:
    """Join per-speaker MP3 segments into one playable file."""
    if len(parts) == 1:
        return parts[0]
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        for extra in (["-c", "copy"], ["-c:a", "libmp3lame", "-b:a", "128k"]):
            try:
                with tempfile.TemporaryDirectory() as tmp:
                    list_path = os.path.join(tmp, "inputs.txt")
                    with open(list_path, "w", encoding="utf-8") as handle:
                        for index, part in enumerate(parts):
                            path = os.path.join(tmp, f"part-{index:03d}.mp3")
                            with open(path, "wb") as audio:
                                audio.write(part)
                            handle.write("file '%s'\n" % path.replace("\\", "/"))
                    output = os.path.join(tmp, "dialogue.mp3")
                    result = subprocess.run(
                        [
                            ffmpeg, "-y", "-loglevel", "error",
                            "-f", "concat", "-safe", "0", "-i", list_path,
                            *extra, output,
                        ],
                        capture_output=True,
                        timeout=180,
                    )
                    if result.returncode == 0 and os.path.getsize(output) > 0:
                        with open(output, "rb") as audio:
                            return audio.read()
            except (OSError, subprocess.SubprocessError) as exc:
                LOG.warning("audio concat failed: %s", exc)
                break
    return b"".join(parts)


def pcm_available() -> bool:
    return shutil.which("ffmpeg") is not None


def to_pcm(audio: bytes, rate: int) -> bytes:
    """Decode MP3 to the raw s16le mono stream ElevenLabs calls pcm_<rate>."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise OSError("ffmpeg is not installed")
    result = subprocess.run(
        [
            ffmpeg, "-loglevel", "error", "-i", "pipe:0",
            "-f", "s16le", "-acodec", "pcm_s16le", "-ac", "1", "-ar", str(rate),
            "pipe:1",
        ],
        input=audio,
        capture_output=True,
        timeout=120,
    )
    if result.returncode != 0 or not result.stdout:
        raise OSError(f"ffmpeg exited {result.returncode}")
    return result.stdout


def env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or default).strip()


def my_clone_voice() -> dict:
    """Describe a caller-scoped clone alias without exposing a real voice."""
    return {
        "voice_id": "my-clone",
        "id": "my-clone",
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
        # Forward the caller's key: the adapter filters the catalog by the
        # token's group, and without the key every caller got the full list.
        # An official-group key then offered Lulu in the picker, and the same
        # key was refused when it sent Lulu back — a 400 the user could not
        # clear from inside the client.
        headers = {}
        raw_token = self.token()
        if raw_token:
            headers["Authorization"] = "Bearer " + raw_token
        request = urllib.request.Request(self.adapter + "/v1/voices", headers=headers)
        with urllib.request.urlopen(request, timeout=10) as resp:
            data = json.load(resp)
        if not isinstance(data, dict) or not isinstance(data.get("voices"), list):
            raise ValueError("unexpected voice catalog")
        group = data.get("group") if isinstance(data.get("group"), str) else ""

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
                    "provider",
                    "official",
                )
                if key in voice
            }
            # Only the Chinese presets have a mirrored sample on this host.
            # Official premade voices already ship a public preview URL from
            # the provider; keep it so the picker can play them.
            preview_url = voice.get("preview_url")
            if voice.get("official") and isinstance(preview_url, str) and preview_url.startswith("https://"):
                public_voice["preview_url"] = preview_url
            else:
                public_voice["preview_url"] = (
                    f"/voices/previews/{voice_id}.mp3?v=2"
                )
            # OpenAI-shaped clients read `id`/`locale`/`gender` instead of
            # voice_id/labels. Operit drops every entry without an `id` and then
            # reports the whole endpoint as an empty voice list.
            public_voice["id"] = voice_id
            labels = voice.get("labels")
            if isinstance(labels, dict):
                public_voice["locale"] = str(labels.get("language") or "")
                public_voice["gender"] = str(labels.get("gender") or "")
            voices.append(public_voice)

        public_ids = {voice["voice_id"] for voice in voices}
        # A clone cannot be synthesized on the official route, so offering
        # "my-clone" to an official-group picker just moves the 400 later.
        if include_my_clone and group != "语音-官方":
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
                raise InvalidQuery(f"参数 {name} 只能写一次，请删掉重复的那个")
            return values[0]

        page_size_raw = single("page_size", "10")
        page_token = single("next_page_token", "0")
        search = single("search", "")
        try:
            page_size = int(page_size_raw)
        except ValueError as exc:
            raise InvalidQuery("page_size 要填 1 到 100 之间的整数") from exc
        if not 1 <= page_size <= 100:
            raise InvalidQuery("page_size 要填 1 到 100 之间的整数")
        if (
            not page_token.isascii()
            or not page_token.isdecimal()
            or len(page_token) > 10
        ):
            raise InvalidQuery("翻页标记 next_page_token 不对，请从第一页重新拉音色列表")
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
            raise InvalidQuery("翻页标记 next_page_token 不对，请从第一页重新拉音色列表")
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
                self.fail(503, CATALOG_DOWN, "service_unavailable")
            return
        if path == "/v2/voices":
            try:
                page = self.voice_page(parsed.query)
            except InvalidQuery as exc:
                self.fail(400, str(exc))
                return
            except (OSError, ValueError, RuntimeError) as exc:
                LOG.warning("voice catalog unavailable: %s", exc)
                self.fail(503, CATALOG_DOWN, "service_unavailable")
                return
            self.send_json(200, page)
            return
        if path.startswith("/v1/voices/"):
            voice_id = path.rsplit("/", 1)[-1]
            try:
                catalog = self.fetch_voices(include_my_clone=bool(self.token()))
            except (OSError, ValueError) as exc:
                LOG.warning("voice catalog unavailable: %s", exc)
                self.fail(503, CATALOG_DOWN, "service_unavailable")
                return
            for voice in catalog["voices"]:
                if voice["voice_id"] == voice_id or voice_id in voice.get("aliases", []):
                    self.send_json(200, voice)
                    return
            self.fail(404, "找不到这个音色：请在「语音工作台 → 音色库」里复制音色 ID 再填，或换一个音色", "not_found")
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
        self.fail(404, "没有这个接口：配音请用 /v1/text-to-speech/音色ID，多人对白用 /v1/text-to-dialogue", "not_found")

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.send_cors_headers()
        self.end_headers()

    def read_json_object(self) -> dict | None:
        raw_length = self.headers.get("Content-Length")
        try:
            length = int(raw_length or "")
        except ValueError:
            self.fail(400, "请求内容是空的：请把要读的文字放进请求里再发")
            return None
        if length <= 0:
            self.fail(400, "请求内容是空的：请把要读的文字放进请求里再发")
            return None
        if length > MAX_BODY:
            self.fail(413, "一次发的内容太多了：请把文字分成几段，分几次生成")
            return None
        try:
            request = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeDecodeError):
            self.fail(400, "请求格式不对：请求内容要是 JSON，检查一下引号和逗号有没有漏")
            return None
        if not isinstance(request, dict):
            self.fail(400, "请求格式不对：最外层要用大括号 { } 包起来")
            return None
        return request

    def check_output_format(self, parsed) -> str | None:
        query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
        formats = query.get("output_format", [DEFAULT_MP3_FORMAT])
        if len(formats) == 1 and formats[0] in SUPPORTED_MP3_FORMATS:
            return formats[0]
        if len(formats) == 1 and formats[0] in PCM_FORMATS and pcm_available():
            return formats[0]
        self.fail(400, "不支持这个音频格式：output_format 请删掉，或填 mp3_44100_128 / pcm_44100")
        return None

    def send_audio(self, audio: bytes, output_format: str = DEFAULT_MP3_FORMAT) -> None:
        content_type = "audio/mpeg"
        rate = PCM_FORMATS.get(output_format)
        if rate:
            try:
                audio = to_pcm(audio, rate)
            except (OSError, subprocess.SubprocessError) as exc:
                LOG.warning("pcm conversion failed: %s", exc)
                self.fail(502, "音频转换失败：请把 output_format 改成 mp3_44100_128 再试", "upstream_error")
                return
            content_type = "audio/pcm"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(audio)))
        self.send_cors_headers()
        self.end_headers()
        try:
            self.wfile.write(audio)
        except (BrokenPipeError, ConnectionResetError):
            # The game gave up waiting (it retries on its own); a traceback
            # per abandoned line only buried the real warnings.
            LOG.info("client left before the audio was sent")

    def relay_speech(self, token: str, payload: dict) -> bytes:
        relay = self.newapi.rstrip("/") + "/v1/audio/speech"
        req = urllib.request.Request(
            relay, data=json.dumps(payload).encode(), method="POST",
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
        )
        try:
            with urllib.request.urlopen(req, timeout=180) as resp:
                return resp.read(MAX_AUDIO)
        except urllib.error.HTTPError as exc:
            body = exc.read(4096)
            LOG.warning("relay status=%s", exc.code)
            if exc.code == 401:
                raise RelayError(401, "令牌不对或已失效：请到本站「令牌」页面复制 sk- 开头的令牌重新填", "invalid_api_key") from exc
            try:
                error_payload = json.loads(body)
            except ValueError:
                error_payload = {}
            error = error_payload.get("error") if isinstance(error_payload, dict) else None
            detail = error.get("message") if isinstance(error, dict) else None
            if not isinstance(detail, str) or not detail:
                detail = body.decode("utf-8", "replace") or "upstream request failed"
            detail = plain_relay_message(exc.code, str(detail))
            if exc.code == 403:
                raise RelayError(403, detail[:300], "forbidden") from exc
            if exc.code == 404:
                raise RelayError(404, detail[:300], "not_found") from exc
            if exc.code == 429:
                raise RelayError(429, detail[:300], "rate_limit") from exc
            if exc.code == 504:
                raise RelayError(504, detail[:300], "timeout") from exc
            if 400 <= exc.code < 500:
                raise RelayError(exc.code, detail[:300], "invalid_request") from exc
            raise RelayError(502, detail[:300], "upstream_error") from exc
        except (urllib.error.URLError, socket.timeout) as exc:
            LOG.warning("relay unreachable: %s", exc)
            raise RelayError(504, RELAY_FALLBACK[504], "timeout") from exc

    def handle_dialogue(self, parsed) -> None:
        token = self.token()
        if not token:
            self.fail(401, "没有填令牌：请在客户端的 API Key 里填本站的 sk- 开头的令牌", "invalid_api_key")
            return
        request = self.read_json_object()
        if request is None:
            return
        output_format = self.check_output_format(parsed)
        if output_format is None:
            return

        model_id = request.get("model_id")
        if model_id is None:
            model = DEFAULT_DIALOGUE_MODEL
        else:
            if not isinstance(model_id, str) or not model_id.strip():
                self.fail(400, "模型名不对：model_id 请填 eleven_v4、eleven_turbo_v2_5 或 eleven_flash_v2_5（下划线写法），不填就用默认模型")
                return
            model = SUPPORTED_MODEL_MAP.get(model_id.strip())
            if model is None:
                self.fail(400, "不认识这个模型：model_id 请填 eleven_v4、eleven_turbo_v2_5 或 eleven_flash_v2_5（下划线写法），不填就用默认模型")
                return

        language = request.get("language_code")
        if language is not None and not isinstance(language, str):
            self.fail(400, "语言代码要写成文字，比如 \"zh\"、\"en\"、\"ja\"，不确定就删掉这一项")
            return

        inputs = request.get("inputs")
        if not isinstance(inputs, list) or not inputs:
            self.fail(400, "多人对白里还没有台词：inputs 里至少要放一句")
            return
        if len(inputs) > MAX_DIALOGUE_INPUTS:
            self.fail(400, f"台词太多了：一次最多 {MAX_DIALOGUE_INPUTS} 句，请分几次生成")
            return

        segments = []
        voices = set()
        total_chars = 0
        for item in inputs:
            if not isinstance(item, dict):
                self.fail(400, "台词格式不对：每一句都要写成 {\"text\": \"台词\", \"voice_id\": \"音色ID\"}")
                return
            text = item.get("text")
            if not isinstance(text, str) or not text.strip():
                self.fail(400, "有一句台词是空的：请给每一句都填上文字")
                return
            voice_id = item.get("voice_id")
            if not isinstance(voice_id, str) or not VOICE_ID_RE.match(voice_id):
                self.fail(400, "音色 ID 不对：请在「语音工作台 → 音色库」里点「复制 ID」再粘贴，别带空格")
                return
            voices.add(voice_id)
            total_chars += len(text)
            segments.append({"text": text, "voice_id": voice_id})

        if len(voices) > MAX_DIALOGUE_VOICES:
            self.fail(400, f"角色太多了：一次对白最多 {MAX_DIALOGUE_VOICES} 个不同音色")
            return
        if total_chars > MAX_DIALOGUE_CHARS:
            self.fail(400, f"对白太长了：一次最多 {MAX_DIALOGUE_CHARS} 字，请分几次生成")
            return

        parts = []
        for segment in segments:
            translated = {
                "model": model,
                "input": segment["text"],
                "voice": segment["voice_id"],
            }
            if language:
                translated["language"] = language
            try:
                parts.append(self.relay_speech(token, translated))
            except RelayError as exc:
                self.fail(exc.status, exc.message, exc.kind)
                return

        audio = concat_audio(parts)
        if len(audio) > MAX_AUDIO:
            self.fail(502, "生成的音频太大了：请把文字分成几段，分几次生成", "upstream_error")
            return
        self.send_audio(audio, output_format)

    def do_POST(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        if path in ("/v1/text-to-dialogue", "/v1/text-to-dialogue/stream"):
            self.handle_dialogue(parsed)
            return
        if not path.startswith("/v1/text-to-speech/"):
            self.fail(404, "没有这个接口：配音请用 /v1/text-to-speech/音色ID，多人对白用 /v1/text-to-dialogue", "not_found")
            return
        rest = path[len("/v1/text-to-speech/") :].strip("/")
        if rest.endswith("/stream"):
            rest = rest[: -len("/stream")]
        voice_id = rest
        if not VOICE_ID_RE.match(voice_id):
            self.fail(400, "音色 ID 不对：请在「语音工作台 → 音色库」里点「复制 ID」再粘贴，别带空格")
            return

        token = self.token()
        if not token:
            self.fail(401, "没有填令牌：请在客户端的 API Key 里填本站的 sk- 开头的令牌", "invalid_api_key")
            return

        request = self.read_json_object()
        if request is None:
            return

        text = request.get("text")
        if not isinstance(text, str) or not text.strip():
            self.fail(400, "还没有填要读的文字：请在 text 里写上内容")
            return
        if "model_id" not in request:
            model = DEFAULT_MODEL
        else:
            model_id = request.get("model_id")
            if not isinstance(model_id, str) or not model_id.strip():
                self.fail(400, "模型名不对：model_id 请填 eleven_v4、eleven_turbo_v2_5 或 eleven_flash_v2_5（下划线写法），不填就用默认模型")
                return
            model = SUPPORTED_MODEL_MAP.get(model_id.strip())
            if model is None:
                self.fail(400, "不认识这个模型：model_id 请填 eleven_v4、eleven_turbo_v2_5 或 eleven_flash_v2_5（下划线写法），不填就用默认模型")
                return

        settings = request.get("voice_settings")
        if settings is not None and not isinstance(settings, dict):
            self.fail(400, "voice_settings 格式不对：要用大括号写，比如 {\"stability\": 0.5}，不确定就删掉这一项")
            return
        language = request.get("language_code")
        if language is not None and not isinstance(language, str):
            self.fail(400, "语言代码要写成文字，比如 \"zh\"、\"en\"、\"ja\"，不确定就删掉这一项")
            return
        output_format = self.check_output_format(parsed)
        if output_format is None:
            return

        translated = {"model": model, "input": text, "voice": voice_id}
        if settings is not None:
            translated["voice_settings"] = settings
        if language:
            # New API's AudioRequest uses `language`; the adapter translates it
            # to the provider's `language_code` field.
            translated["language"] = language
        try:
            audio = self.relay_speech(token, translated)
        except RelayError as exc:
            self.fail(exc.status, exc.message, exc.kind)
            return
        self.send_audio(audio, output_format)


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
