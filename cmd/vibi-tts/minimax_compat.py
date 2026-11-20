"""Common MiniMax TTS request paths, billed through this New API gateway.

The gateway translates requests to its configured Vibi MiniMax provider. It
does not store or disclose a provider credential and does not proxy supplier
account-wide clone records.
"""

from __future__ import annotations

import json
import re
import logging
import os
import shutil
import socket
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from vibi_tts import MINIMAX_MODEL_IDS, VOICE_ID_RE

LOG = logging.getLogger("vibi-minimax-compat")
MAX_REQUEST_BYTES = 1 << 20
MAX_AUDIO_BYTES = 32 << 20
MAX_NATIVE_MODELS = tuple(sorted(MINIMAX_MODEL_IDS))
MAX_PAGE_SIZE = 100
MAX_PAGES = 1000
MAX_MP3_SAMPLE_RATE = 48000
MAX_MP3_BITRATE = 320000
FFMPEG_TIMEOUT_SECONDS = 30


class NativeRequestError(ValueError):
    pass


HAN_RE = re.compile(r"[\u4e00-\u9fff]")
# Users are beginners driving this from Operit or a chat client; an English
# refusal reads as "broken". Match the messages raised above by prefix and say
# what to change; anything else falls back to a Chinese line by status.
PLAIN_MESSAGES = (
    ("Bearer New API key is required", "没有填令牌：请在请求头写 Authorization: Bearer sk-你的令牌"),
    ("unknown MiniMax TTS model", "不认识这个模型：model 请填 speech-2.8-hd 或 speech-2.8-turbo"),
    ("text is required", "还没有填要读的文字：请在 text 里写上内容"),
    ("text exceeds", "文字太长了：一次最多 1 万字，请分几次生成"),
    ("voice_setting object is required", "缺少音色设置：请加上 voice_setting，例如 {\"voice_id\": \"音色ID\"}"),
    ("voice_setting.voice_id is required", "还没有选音色：请在 voice_setting.voice_id 里填音色 ID"),
    ("voice_setting.pitch", "音调 pitch 要填 -12 到 12 之间的整数"),
    ("voice_setting.vol", "音量 vol 要填 0.01 到 10 之间的数字"),
    ("voice_setting.", "voice_setting 里的数字填得不对：speed、vol、pitch 都要写数字，不确定就删掉"),
    ("unsupported voice_setting field", "voice_setting 里有不认识的设置：只保留 voice_id、speed、vol、pitch、emotion"),
    ("unsupported request field", "请求里有本站不支持的字段：请删掉它再试"),
    ("unsupported audio_setting field", "audio_setting 里有不认识的设置：请删掉它再试"),
    ("only MP3 output", "目前只能输出 MP3：audio_setting.format 请填 mp3"),
    ("unsupported MP3 sample rate", "采样率不支持：sample_rate 请删掉，或填 32000"),
    ("unsupported MP3 bitrate", "码率不支持：bitrate 请删掉，或填 128000"),
    ("audio_setting.channel", "声道 channel 只能填 1 或 2"),
    ("audio_setting", "audio_setting 格式不对：要用大括号写，例如 {\"format\": \"mp3\"}"),
    ("output_format must be hex or url", "output_format 请填 hex，或者删掉这一项"),
    ("URL output is unavailable", "本站不能返回音频链接：output_format 请填 hex"),
    ("language_boost", "language_boost 要写成文字，比如 \"Chinese\"，不确定就删掉"),
    ("stream must be boolean", "stream 只能填 true 或 false"),
    ("unsupported stream_options", "stream_options 本站不支持：请删掉这一项"),
    ("buffered streaming", "这种流式写法本站不支持：请把 stream 改成 false"),
    ("JSON object required", "请求格式不对：最外层要用大括号 { } 包起来"),
    ("JSON body is required", "请求内容是空的：请把要读的文字放进请求里再发"),
    ("invalid Content-Length", "请求内容是空的：请把要读的文字放进请求里再发"),
    ("request body exceeds", "一次发的内容太多了：请把文字分成几段，分几次生成"),
    ("invalid JSON body", "请求格式不对：请求内容要是 JSON，检查一下引号和逗号有没有漏"),
    ("voice_type must be", "voice_type 请填 system、voice_cloning 或 all"),
    ("unsupported voice query parameter", "查音色时带了不支持的参数：请删掉它再试"),
    ("only MiniMax system voices", "这里只能查系统音色：voice_type 请填 system"),
    ("MiniMax voice library is unavailable", "音色列表暂时拉不到：请过一两分钟再刷新"),
    ("route not found", "没有这个接口：配音请用 /v1/t2a_v2，查音色用 /v1/get_voice"),
    ("FFmpeg is unavailable", "语音服务暂时出错了：请稍后再试，一直不行请到 QQ 群找站长"),
    ("New API TTS request timed out", "生成超时了：请稍后再试，或把文字分短一点"),
    ("Requested MP3 output", "音频转换失败了：请把 audio_setting 删掉用默认设置再试"),
)
STATUS_FALLBACK = {
    400: "这次请求没通过：请检查音色 ID、模型名和文字后再试",
    401: "令牌不对或已失效：请到本站「令牌」页面复制 sk- 开头的令牌重新填",
    402: "余额不够了：请先到「钱包」充值再试",
    403: "这个令牌不能用语音：请到「令牌」页面把分组改成「语音-官方」，或新建一个语音令牌",
    404: "找不到这个音色或模型：请换一个音色 ID 再试",
    409: "这个操作和正在进行的任务冲突了：请等一会儿再试",
    413: "一次发的内容太多了：请把文字分成几段，分几次生成",
    429: "请求太快了：请等几秒再试",
    504: "生成超时了：请稍后再试，或把文字分短一点",
}
SERVER_FALLBACK = "语音服务暂时出错了：请稍后再试，一直不行请到 QQ 群找站长"


def plain_message(status: int, message: str) -> str:
    if HAN_RE.search(message):
        return message
    for prefix, plain in PLAIN_MESSAGES:
        if message.startswith(prefix):
            return plain
    return STATUS_FALLBACK.get(status, SERVER_FALLBACK if status >= 500 else STATUS_FALLBACK[400])


def native_error(message: str) -> dict:
    return {
        "base_resp": {"status_code": 1000, "status_msg": message},
        "error": {"type": "invalid_request_error", "message": message},
    }


def _number(value, name: str, default: float) -> float:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise NativeRequestError(f"voice_setting.{name} must be numeric")
    try:
        import math
        if not math.isfinite(value):
            raise NativeRequestError(f"voice_setting.{name} must be finite")
    except (TypeError, OverflowError) as exc:
        raise NativeRequestError(f"voice_setting.{name} must be finite") from exc
    return float(value)


def parse_tts_request(body: object) -> dict:
    if not isinstance(body, dict):
        raise NativeRequestError("JSON object required")
    allowed = {"model", "text", "stream", "stream_options", "voice_setting", "audio_setting", "language_boost", "output_format"}
    unknown = sorted(set(body) - allowed)
    if unknown:
        raise NativeRequestError("unsupported request field: " + unknown[0])

    model = body.get("model")
    if not isinstance(model, str) or model not in MINIMAX_MODEL_IDS:
        raise NativeRequestError("unknown MiniMax TTS model")
    text = body.get("text")
    if not isinstance(text, str) or not text.strip():
        raise NativeRequestError("text is required")
    if len(text) > 10000:
        raise NativeRequestError("text exceeds the configured 10,000-character limit")

    voice_setting = body.get("voice_setting")
    if not isinstance(voice_setting, dict):
        raise NativeRequestError("voice_setting object is required")
    allowed_voice_settings = {"voice_id", "speed", "pitch", "vol"}
    extra_voice_settings = sorted(set(voice_setting) - allowed_voice_settings)
    if extra_voice_settings:
        raise NativeRequestError("unsupported voice_setting field: " + extra_voice_settings[0])
    voice = voice_setting.get("voice_id")
    if (
        not isinstance(voice, str)
        or not VOICE_ID_RE.fullmatch(voice.strip())
        or len(voice) > 64
    ):
        raise NativeRequestError("voice_setting.voice_id is required")
    speed = _number(voice_setting.get("speed"), "speed", 1.0)
    # Clamp rather than reject: clients pick speeds outside MiniMax's 0.5-2 window
    # and speaking at the limit is a better answer than a 400.
    speed = round(min(2.0, max(0.5, speed)), 3)
    pitch = voice_setting.get("pitch", 0)
    if isinstance(pitch, bool) or not isinstance(pitch, int) or not -12 <= pitch <= 12:
        raise NativeRequestError("voice_setting.pitch must be an integer from -12 to 12")
    volume = _number(voice_setting.get("vol"), "vol", 1.0)
    if not 0.01 <= volume <= 10.0:
        raise NativeRequestError("voice_setting.vol must be between 0.01 and 10")

    language = body.get("language_boost")
    if language is not None and (not isinstance(language, str) or not language.strip()):
        raise NativeRequestError("language_boost must be a non-empty string")
    if isinstance(language, str) and len(language) > 32:
        raise NativeRequestError("language_boost is too long")

    stream = body.get("stream", False)
    if not isinstance(stream, bool):
        raise NativeRequestError("stream must be boolean")
    stream_options = body.get("stream_options")
    if stream_options is not None:
        if not isinstance(stream_options, dict) or set(stream_options) - {"exclude_aggregated_audio"}:
            raise NativeRequestError("unsupported stream_options")
        if stream_options.get("exclude_aggregated_audio") is True:
            raise NativeRequestError("buffered streaming requires the completed audio result")
    output_format = body.get("output_format", "hex")
    if output_format not in ("hex", "url"):
        raise NativeRequestError("output_format must be hex or url")
    if output_format == "url":
        raise NativeRequestError("URL output is unavailable through this gateway")

    audio = body.get("audio_setting") or {}
    if not isinstance(audio, dict):
        raise NativeRequestError("audio_setting must be an object")
    unknown_audio_settings = sorted(set(audio) - {"format", "sample_rate", "bitrate", "channel", "force_cbr"})
    if unknown_audio_settings:
        raise NativeRequestError("unsupported audio_setting field: " + unknown_audio_settings[0])
    if audio.get("format", "mp3") != "mp3":
        raise NativeRequestError("only MP3 output is available through this supplier")
    sample_rate = audio.get("sample_rate")
    if sample_rate is not None and (
        isinstance(sample_rate, bool) or not isinstance(sample_rate, int)
        or sample_rate not in (16000, 22050, 24000, 32000, 44100, 48000)
    ):
        raise NativeRequestError("unsupported MP3 sample rate")
    bitrate = audio.get("bitrate")
    if bitrate is not None and (
        isinstance(bitrate, bool) or not isinstance(bitrate, int)
        or bitrate not in (32000, 48000, 64000, 96000, 128000, 192000, 256000, MAX_MP3_BITRATE)
    ):
        raise NativeRequestError("unsupported MP3 bitrate")
    channels = audio.get("channel")
    if channels is not None and (isinstance(channels, bool) or not isinstance(channels, int) or channels not in (1, 2)):
        raise NativeRequestError("audio_setting.channel must be 1 or 2")
    force_cbr = audio.get("force_cbr", False)
    if not isinstance(force_cbr, bool):
        raise NativeRequestError("audio_setting.force_cbr must be boolean")

    return {
        "model": model,
        "text": text,
        "voice": voice.strip(),
        "speed": speed,
        "pitch": pitch,
        "vol": volume,
        "language": language.strip() if isinstance(language, str) else None,
        "stream": stream,
        "output_format": output_format,
        "sample_rate": sample_rate,
        "bitrate": bitrate,
        "channels": channels,
        "force_cbr": force_cbr,
    }


def transcode_mp3(audio: bytes, sample_rate: int, bitrate: int, channels: int, force_cbr: bool) -> bytes:
    executable = shutil.which("ffmpeg")
    if not executable:
        raise RuntimeError("MP3 transcoding requires ffmpeg")
    command = [
        executable, "-hide_banner", "-loglevel", "error", "-nostdin",
        "-i", "pipe:0", "-map", "0:a:0", "-vn", "-codec:a", "libmp3lame",
        "-ar", str(sample_rate), "-b:a", str(bitrate), "-ac", str(channels),
    ]
    if force_cbr:
        command.extend(("-abr", "0"))
    command.extend(("-f", "mp3", "pipe:1"))
    try:
        result = subprocess.run(command, input=audio, capture_output=True, timeout=FFMPEG_TIMEOUT_SECONDS, check=False)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError("MP3 transcoding timed out") from exc
    if result.returncode or not result.stdout or len(result.stdout) > MAX_AUDIO_BYTES:
        raise RuntimeError("MP3 transcoding failed or exceeded the response limit")
    return result.stdout


class MiniMaxVoiceCatalog:
    """Expose the configured Vibi MiniMax system catalog to this facade."""

    def __init__(self, adapter_base: str):
        self.adapter_base = adapter_base.rstrip("/")

    def library(
        self, provider: str, search: str = "", page: int = 0,
        page_size: int = 30, gender: str = "", language: str = "",
    ) -> dict:
        if provider != "minimax":
            raise ValueError("only MiniMax system voices are exposed")
        params = {"source": "minimax", "page": str(page), "page_size": str(page_size)}
        for name, value in (("search", search), ("gender", gender), ("language", language)):
            if value:
                params[name] = value
        req = urllib.request.Request(
            self.adapter_base + "/v1/voices/library?" + urllib.parse.urlencode(params),
            headers={"Accept": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as response:
                payload = json.load(response)
        except (OSError, ValueError) as exc:
            raise RuntimeError("upstream MiniMax system voice list is unavailable") from exc
        if not isinstance(payload, dict) or not isinstance(payload.get("voices"), list):
            raise RuntimeError("unexpected MiniMax system voice response")
        return payload


class MiniMaxCompatHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "new-api-vibi-minimax"

    @property
    def new_api_base(self) -> str:
        return self.server.new_api_base  # type: ignore[attr-defined]

    @property
    def adapter(self):
        return self.server.adapter  # type: ignore[attr-defined]

    @property
    def adapter_base(self) -> str:
        return self.server.adapter_base  # type: ignore[attr-defined]

    def log_message(self, fmt: str, *args) -> None:
        # Access logs omit the Authorization header and body.
        LOG.info("%s - %s", self.address_string(), fmt % args)

    def respond(self, status: int, body: bytes, content_type: str = "application/json; charset=utf-8") -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept")
        if status >= 400:
            self.close_connection = True
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def fail(self, status: int, message: str) -> None:
        message = plain_message(status, message)
        self.respond(status, json.dumps(native_error(message), ensure_ascii=False).encode())

    def bearer_token(self) -> str:
        value = self.headers.get("Authorization", "")
        if not value.lower().startswith("bearer "):
            return ""
        return value[7:].strip()

    def body_json(self):
        try:
            size = int(self.headers.get("Content-Length", ""))
        except ValueError as exc:
            raise NativeRequestError("invalid Content-Length") from exc
        if size <= 0:
            raise NativeRequestError("JSON body is required")
        if size > MAX_REQUEST_BYTES:
            raise NativeRequestError("request body exceeds 1 MiB")
        try:
            return json.loads(self.rfile.read(size))
        except (ValueError, UnicodeDecodeError) as exc:
            raise NativeRequestError("invalid JSON body") from exc

    def do_OPTIONS(self):  # noqa: N802
        self.respond(204, b"")

    def mini_voice_list(self, query_string: str, body: dict | None = None) -> dict:
        query = urllib.parse.parse_qs(query_string, keep_blank_values=True)

        def value(name: str, default: str = "") -> str:
            if body is not None and name in body:
                result = body[name]
                if not isinstance(result, str):
                    raise NativeRequestError(f"{name} must be a string")
                return result.strip()
            values = query.get(name)
            if not values:
                return default
            if len(values) != 1:
                raise NativeRequestError(f"{name} must be specified once")
            return values[0].strip()

        voice_type = value("voice_type", "system").lower()
        if voice_type not in ("system", "voice_cloning", "all"):
            raise NativeRequestError("voice_type must be system, voice_cloning or all")
        allowed_query = {"voice_type", "page", "page_no", "page_size", "search", "language", "gender", "accent", "age", "use_cases"}
        unknown = sorted(set(query) - allowed_query)
        if unknown:
            raise NativeRequestError("unsupported voice query parameter: " + unknown[0])
        if body is not None:
            unknown_body = sorted(set(body) - {"voice_type"})
            if unknown_body:
                raise NativeRequestError("unsupported get_voice body field: " + unknown_body[0])
        try:
            page = int(value("page_no", value("page", "1")))
            page_size = int(value("page_size", "100"))
        except ValueError as exc:
            raise NativeRequestError("page and page_size must be integers") from exc
        if not 1 <= page <= MAX_PAGES or not 1 <= page_size <= MAX_PAGE_SIZE:
            raise NativeRequestError("page must be 1-1000 and page_size must be 1-100")

        system_voice: list[dict] = []
        if voice_type in ("system", "all"):
            library = self.adapter.library(
                "minimax", search=value("search"), page=page - 1, page_size=page_size,
                gender=value("gender"), language=value("language"),
            )
            for voice in library.get("voices", []):
                if (
                    not isinstance(voice, dict)
                    or voice.get("provider") != "minimax"
                    or voice.get("source") != "minimax"
                ):
                    continue
                voice_id, name = voice.get("voice_id"), voice.get("name")
                if not isinstance(voice_id, str) or not isinstance(name, str):
                    continue
                # Vibi's system-library IDs are the only supplier IDs this
                # facade returns; no shared-account clone catalog is queried.
                item = {"voice_id": voice_id, "voice_name": name}
                if isinstance(voice.get("description"), str) and voice["description"]:
                    item["description"] = voice["description"][:1000]
                labels = voice.get("labels")
                if isinstance(labels, dict):
                    item["labels"] = {
                        key: item_value[:100]
                        for key, item_value in labels.items()
                        if key in ("gender", "language", "accent", "age", "use_case")
                        and isinstance(item_value, str)
                    }
                preview = voice.get("preview_url")
                if isinstance(preview, str) and preview.startswith("https://"):
                    item["preview_audio"] = preview
                system_voice.append(item)

        clone_voice = []
        if voice_type in ("voice_cloning", "all") and self.bearer_token():
            # The alias is resolved to this New API caller's clone only after
            # authentication. Never expose another user's real upstream UUID.
            clone_voice.append({"voice_id": "my-clone", "voice_name": "My latest clone"})
        return {"system_voice": system_voice, "voice_cloning": clone_voice, "base_resp": {"status_code": 0, "status_msg": "success"}}

    def do_GET(self):  # noqa: N802
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path.rstrip("/")
        if path == "/healthz":
            self.respond(200, b'{"ok":true}')
            return
        if path == "/v1/get_voice":
            if not self.bearer_token():
                self.fail(401, "Bearer New API key is required")
                return
            try:
                payload = self.mini_voice_list(parsed.query)
            except NativeRequestError as exc:
                self.fail(400, str(exc))
                return
            except (OSError, RuntimeError, ValueError) as exc:
                LOG.warning("MiniMax voice library request failed: %s", type(exc).__name__)
                self.fail(502, "MiniMax voice library is unavailable")
                return
            self.respond(200, json.dumps(payload, ensure_ascii=False).encode())
            return
        self.fail(404, "route not found")

    def do_POST(self):  # noqa: N802
        path = urllib.parse.urlsplit(self.path).path.rstrip("/")
        if path == "/v1/get_voice":
            if not self.bearer_token():
                self.fail(401, "Bearer New API key is required")
                return
            try:
                body = self.body_json()
                if not isinstance(body, dict):
                    raise NativeRequestError("JSON object required")
                payload = self.mini_voice_list(urllib.parse.urlsplit(self.path).query, body)
            except NativeRequestError as exc:
                self.fail(400, str(exc))
                return
            except (OSError, RuntimeError, ValueError) as exc:
                LOG.warning("MiniMax voice library request failed: %s", type(exc).__name__)
                self.fail(502, "MiniMax voice library is unavailable")
                return
            self.respond(200, json.dumps(payload, ensure_ascii=False).encode())
            return
        self.post_tts(path)

    def post_tts(self, path: str) -> None:
        if path != "/v1/t2a_v2":
            self.fail(404, "route not found")
            return
        token = self.bearer_token()
        if not token:
            self.fail(401, "Bearer New API key is required")
            return
        try:
            request = parse_tts_request(self.body_json())
        except NativeRequestError as exc:
            self.fail(400, str(exc))
            return
        transcode = any(request[name] is not None for name in ("sample_rate", "bitrate", "channels")) or request["force_cbr"]
        if transcode and not shutil.which("ffmpeg"):
            self.fail(503, "FFmpeg is unavailable; synthesis was not started")
            return
        settings = {key: request[key] for key in ("speed", "pitch", "vol")}
        metadata = {
            "provider": "minimax",
            "model": request["model"],
            # The MiniMax New API adaptor reads provider-specific fields from
            # AudioRequest.metadata. OpenAI and Vibi channels ignore these
            # MiniMax extensions and continue using voice_settings normally.
            "voice_setting": {
                "voice_id": request["voice"],
                "speed": request["speed"],
                "pitch": request["pitch"],
                "vol": request["vol"],
            },
            "audio_setting": {
                key: value for key, value in {
                    "format": "mp3",
                    "sample_rate": request["sample_rate"],
                    "bitrate": request["bitrate"],
                    "channel": request["channels"],
                    "force_cbr": request["force_cbr"],
                }.items() if value is not None
            },
        }
        if request["language"]:
            metadata["language_boost"] = request["language"]
        payload = {
            "model": request["model"],
            "input": request["text"],
            "voice": request["voice"],
            "voice_settings": settings,
            "metadata": metadata,
        }
        if request["language"]:
            payload["language"] = request["language"]
            metadata["language"] = request["language"]
        outgoing = urllib.request.Request(
            self.new_api_base.rstrip("/") + "/v1/audio/speech",
            data=json.dumps(payload, ensure_ascii=False).encode(),
            method="POST",
            headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(outgoing, timeout=180) as response:
                if response.status != 200 or not response.headers.get("Content-Type", "").lower().startswith("audio/"):
                    self.fail(502, "New API did not return audio")
                    return
                audio = response.read(MAX_AUDIO_BYTES + 1)
        except urllib.error.HTTPError as exc:
            detail = "New API rejected the MiniMax TTS request"
            if exc.code in (400, 401, 402, 403, 404, 409, 413, 429):
                try:
                    error = json.loads(exc.read(4096))
                    if isinstance(error, dict):
                        detail = (error.get("error") or {}).get("message") or detail
                except (ValueError, TypeError, AttributeError):
                    pass
            self.fail(exc.code if exc.code in (400, 401, 402, 403, 404, 409, 413, 429) else 502, str(detail)[:300])
            return
        except (urllib.error.URLError, socket.timeout) as exc:
            LOG.warning("New API speech request failed: %s", type(exc).__name__)
            self.fail(504, "New API TTS request timed out")
            return
        if not audio or len(audio) > MAX_AUDIO_BYTES:
            self.fail(502, "New API returned empty audio or exceeded the transfer limit")
            return
        try:
            if transcode:
                audio = transcode_mp3(
                    audio, request["sample_rate"] or 32000, request["bitrate"] or 128000,
                    request["channels"] or 1, request["force_cbr"],
                )
        except RuntimeError:
            LOG.warning("MiniMax MP3 output conversion failed")
            self.fail(502, "Requested MP3 output could not be produced")
            return
        body = json.dumps(
            {
                "data": {"audio": audio.hex(), "status": 2},
                "extra_info": {"audio_size": len(audio), "audio_format": "mp3", "usage_characters": len(request["text"])},
                "base_resp": {"status_code": 0, "status_msg": "success"},
            },
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode()
        if request["stream"]:
            # Vibi waits for its task to complete before returning a byte body.
            # This is protocol compatible SSE, not low-latency upstream streaming.
            body = b"data: " + body + b"\n\n"
            self.respond(200, body, "text/event-stream; charset=utf-8")
            return
        self.respond(200, body)


class MiniMaxCompatServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        address,
        new_api_base: str,
        adapter_base: str = "http://127.0.0.1:8090",
        voice_catalog=None,
    ):
        super().__init__(address, MiniMaxCompatHandler)
        self.new_api_base = new_api_base
        self.adapter = voice_catalog or MiniMaxVoiceCatalog(adapter_base)


def main() -> int:
    import argparse

    parser = argparse.ArgumentParser(description="MiniMax TTS compatibility facade through Vibi and New API")
    parser.add_argument("--listen", default=os.environ.get("MINIMAX_LISTEN_ADDR", "127.0.0.1:8092"))
    parser.add_argument("--newapi", default=os.environ.get("NEWAPI_BASE", "http://127.0.0.1:3000"))
    parser.add_argument("--adapter", default=os.environ.get("ADAPTER_BASE", "http://127.0.0.1:8090"))
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    host, _, port = args.listen.rpartition(":")
    server = MiniMaxCompatServer((host or "127.0.0.1", int(port)), args.newapi, args.adapter)
    LOG.info("listening on %s; New API continues to authorize and charge TTS", args.listen)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
