#!/usr/bin/env python3
"""Vibi TTS adapter for New API (Python port of cmd/vibi-tts).

New API posts an OpenAI speech request and expects HTTP 200 with audio bytes.
Vibi answers 202 with a task id, so this service submits, polls the history and
streams the finished MP3 back. It keeps a content-addressed cache, caps the
number of in-flight upstream jobs, and can fail over to a second upstream.

Only the standard library is used so the file can be dropped onto a host with a
plain python3 install.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

LOG = logging.getLogger("vibi-tts")

MODEL_ALIASES = {
    "eleven-v4": "eleven_v4",
    "eleven-v4-turbo": "eleven_v4_turbo",
    "eleven-v3": "eleven_v3",
    "eleven-v3-conversational": "eleven_v3_conversational",
    "eleven-multilingual-v2": "eleven_multilingual_v2",
    "eleven-flash-v2.5": "eleven_flash_v2_5",
    "eleven-turbo-v2.5": "eleven_turbo_v2_5",
    "eleven-turbo-v2": "eleven_turbo_v2",
    "eleven-flash-v2": "eleven_flash_v2",
    "eleven-storytel-v2": "eleven_storytel_v2",
}
# Clients that hardcode the OpenAI TTS model names still reach v4.
MODEL_ALIASES.update(
    {
        "tts-1": "eleven_v4_turbo",
        "tts-1-hd": "eleven_v4",
        "gpt-4o-mini-tts": "eleven_v4_turbo",
    }
)
# Text-to-speech only: the upstream's *_sts_v2 models are voice changers.
MODEL_ALIASES.update({value: value for value in list(MODEL_ALIASES.values())})

MODEL_LIMITS = {
    "eleven_v4": 10000,
    "eleven_v4_turbo": 10000,
    "eleven_v3": 5000,
    "eleven_v3_conversational": 5000,
    "eleven_multilingual_v2": 10000,
    "eleven_flash_v2_5": 40000,
    "eleven_turbo_v2_5": 40000,
    "eleven_turbo_v2": 30000,
    "eleven_flash_v2": 30000,
    "eleven_storytel_v2": 10000,
}
# OpenAI voice names mapped to curated ElevenLabs voices (Mandarin-first).
VOICE_PRESETS = {
    "alloy": {"id": "El018FmI047NtSsCfyrY", "name": "Nina · 甜系少女", "gender": "female"},
    "echo": {"id": "TOqw2KMUcZIpRjRBCzgG", "name": "小凡 · 温柔少年", "gender": "male"},
    "fable": {"id": "4AfodMgwXps9oZFhHzoj", "name": "Yun · 播音女声", "gender": "female"},
    "onyx": {"id": "DowyQ68vDpgFYdWVGjc3", "name": "Jason · 低沉磁性", "gender": "male"},
    "nova": {"id": "ByhETIclHirOlWnWKhHc", "name": "珊珊 · 活力少女", "gender": "female"},
    "shimmer": {"id": "gU2KtIu9OZWy3KqiqNj6", "name": "婷婷 · 温柔甜美", "gender": "female"},
    "ash": {"id": "lt7GBaCoAHWbT7JSZ5Xs", "name": "星河 · 温暖磁性", "gender": "male"},
    "ballad": {"id": "hZTuv9Zqrq4yHYrEmF1r", "name": "Adam · 沉稳旁白", "gender": "male"},
    "coral": {"id": "NIqnuIdrAT3LLSSxN05L", "name": "Yoko · 治愈女声", "gender": "female"},
    "sage": {"id": "4NQthjVhIGGVfL3Si000", "name": "小宸 · 温柔台腔", "gender": "female"},
    "verse": {"id": "Z5oklYidFFuqcVQNGzYK", "name": "阿曼 · 轻柔 ASMR", "gender": "male"},
    "girlfriend": {"id": "El018FmI047NtSsCfyrY", "name": "女友 · 甜系少女", "gender": "female"},
    "boyfriend": {"id": "TOqw2KMUcZIpRjRBCzgG", "name": "男友 · 温柔少年", "gender": "male"},
    "asmr": {"id": "Z5oklYidFFuqcVQNGzYK", "name": "ASMR · 耳语男声", "gender": "male"},
    "anime": {"id": "BT0SH7Hb8NRPpT5xbCgg", "name": "Lulu · 活泼动漫", "gender": "female"},
}
VOICE_ID_RE = re.compile(r"^[A-Za-z0-9]{12,}$")



USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
MAX_BODY = 1 << 20
MAX_AUDIO = 32 << 20


VOICE_BLOB_SEP = "~s~"


def split_voice_param(raw: str) -> tuple[str, dict]:
    """New API drops unknown body fields, so settings ride inside `voice`."""
    if VOICE_BLOB_SEP not in raw:
        return raw, {}
    token, blob = raw.split(VOICE_BLOB_SEP, 1)
    if not token or len(blob) > 1024:
        raise ValueError("invalid voice settings blob")
    try:
        padded = blob + "=" * (-len(blob) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded.encode()))
    except (ValueError, TypeError):
        raise ValueError("invalid voice settings blob")
    if not isinstance(data, dict):
        raise ValueError("invalid voice settings blob")
    return token, data


def normalize_voice_settings(raw) -> dict:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("voice_settings must be an object")
    out = {}
    for key in ("stability", "similarity_boost", "style"):
        if key in raw:
            try:
                value = float(raw[key])
            except (TypeError, ValueError):
                raise ValueError(f"{key} must be a number")
            if not 0.0 <= value <= 1.0:
                raise ValueError(f"{key} must be between 0 and 1")
            out[key] = round(value, 3)
    if "use_speaker_boost" in raw:
        out["use_speaker_boost"] = bool(raw["use_speaker_boost"])
    if raw.get("speed") is not None:
        try:
            speed = float(raw["speed"])
        except (TypeError, ValueError):
            raise ValueError("speed must be a number")
        if not 0.7 <= speed <= 1.2:
            raise ValueError("speed must be between 0.7 and 1.2")
        out["speed"] = round(speed, 3)
    return out


def clamp_speed(raw) -> float:
    try:
        speed = float(raw)
    except (TypeError, ValueError):
        raise ValueError("speed must be a number")
    return round(min(1.2, max(0.7, speed)), 3)


class TaskFailed(Exception):
    """The upstream reported a failed task; it refunds credits for those."""


def env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or default).strip()


def env_int(name: str, default: int) -> int:
    raw = env(name)
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        LOG.warning("ignoring invalid %s=%r", name, raw)
        return default
    return value if value >= 1 else default


def env_seconds(name: str, default: float) -> float:
    raw = env(name)
    if not raw:
        return default
    units = {"ms": 0.001, "s": 1.0, "m": 60.0, "h": 3600.0}
    for suffix, factor in units.items():
        if raw.endswith(suffix):
            try:
                return max(float(raw[: -len(suffix)]) * factor, 0.001)
            except ValueError:
                break
    try:
        return max(float(raw), 0.001)
    except ValueError:
        LOG.warning("ignoring invalid %s=%r", name, raw)
        return default


class Upstream:
    def __init__(self, base_url: str, api_key: str):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.api_key)


class Config:
    def __init__(self, listen: str):
        self.listen = listen
        self.primary = Upstream(
            env("VIBI_BASE_URL", "https://api.vibi.pro"), env("VIBI_API_KEY")
        )
        self.fallback = Upstream(
            env("VIBI_FALLBACK_BASE_URL"), env("VIBI_FALLBACK_API_KEY")
        )
        self.voice = env("VIBI_VOICE_ID")
        self.voice_map = dict(VOICE_PRESETS)
        map_path = env("VIBI_VOICE_MAP_FILE")
        if map_path:
            try:
                extra = json.loads(Path(map_path).read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                LOG.warning("ignoring voice map %s: %s", map_path, exc)
            else:
                for alias, entry in extra.items():
                    if isinstance(entry, str):
                        entry = {"id": entry, "name": alias, "gender": ""}
                    if isinstance(entry, dict) and entry.get("id"):
                        self.voice_map[str(alias).lower()] = entry
                LOG.info("loaded %d extra voice aliases from %s", len(extra), map_path)
        self.language = env("VIBI_LANGUAGE_CODE", "zh")
        self.cache_dir = Path(env("VIBI_CACHE_DIR", "cache"))
        self.cache_ttl = env_seconds("VIBI_CACHE_TTL", 168 * 3600)
        self.max_in_flight = env_int("VIBI_MAX_IN_FLIGHT", 4)
        self.queue_wait = env_seconds("VIBI_QUEUE_TIMEOUT", 10)
        self.poll_interval = env_seconds("VIBI_POLL_INTERVAL", 0.4)
        self.poll_timeout = env_seconds("VIBI_POLL_TIMEOUT", 120)
        self.request_timeout = env_seconds("VIBI_REQUEST_TIMEOUT", 20)
        self.proxy = env("VIBI_PROXY_URL") or env("HTTPS_PROXY")
        if self.fallback.base_url and not self.fallback.api_key:
            raise SystemExit("VIBI_FALLBACK_BASE_URL requires VIBI_FALLBACK_API_KEY")

    def resolve_voice(self, raw: str) -> str:
        name = (raw or "").strip()
        if not name:
            return self.voice
        entry = self.voice_map.get(name.lower())
        if entry:
            return str(entry["id"])
        if VOICE_ID_RE.match(name):
            return name
        LOG.warning("unknown voice %r, falling back to the default", name)
        return self.voice

    def voice_catalog(self) -> list[dict]:
        aliases: dict[str, list[str]] = {}
        for alias, entry in self.voice_map.items():
            aliases.setdefault(str(entry["id"]), []).append(alias)
        out = []
        for voice_id, names in aliases.items():
            entry = self.voice_map[names[0]]
            out.append(
                {
                    "voice_id": voice_id,
                    "name": entry.get("name") or names[0],
                    "labels": {"gender": entry.get("gender", ""), "language": "zh"},
                    "aliases": sorted(names),
                }
            )
        out.sort(key=lambda item: item["aliases"][0])
        return out


class Client:
    def __init__(self, cfg: Config):
        handlers = []
        if cfg.proxy:
            handlers.append(
                urllib.request.ProxyHandler({"http": cfg.proxy, "https": cfg.proxy})
            )
            LOG.info("routing upstream through proxy %s", redact(cfg.proxy))
        self.opener = urllib.request.build_opener(*handlers)
        self.cfg = cfg

    def request(self, method: str, url: str, api_key: str, body: dict | None = None) -> tuple[int, bytes]:
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("xi-api-key", api_key)
        req.add_header("Accept", "application/json")
        req.add_header("User-Agent", USER_AGENT)
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with self.opener.open(req, timeout=self.cfg.request_timeout) as resp:
                return resp.status, resp.read(MAX_BODY)
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read(MAX_BODY)
        except (urllib.error.URLError, socket.timeout) as exc:
            raise RuntimeError(str(exc)) from exc

    def submit(self, target: Upstream, model: str, voice: str, text: str, settings: dict | None = None, language: str | None = None) -> str:
        url = f"{target.base_url}/v1/text-to-speech/{urllib.parse.quote(voice)}"
        body = {
            "text": text,
            "model_id": model,
            "provider": "elevenlabs",
            "language_code": language or self.cfg.language,
        }
        if settings:
            body["voice_settings"] = settings
        status, payload = self.request("POST", url, target.api_key, body)
        if status != 202:
            raise RuntimeError(f"status {status}: {trim(payload)}")
        task_id = json.loads(payload or b"{}").get("id")
        if not task_id:
            raise RuntimeError("submit response lacks a task id")
        return task_id

    def poll(self, target: Upstream, task_id: str) -> tuple[str, int]:
        url = f"{target.base_url}/v1/history/{urllib.parse.quote(task_id)}"
        deadline = time.time() + self.cfg.poll_timeout
        interval = self.cfg.poll_interval
        while True:
            status, payload = self.request("GET", url, target.api_key)
            if status != 200:
                raise RuntimeError(f"status {status}: {trim(payload)}")
            task = json.loads(payload or b"{}")
            state = task.get("status")
            if state == "completed":
                audio_url = (task.get("result") or {}).get("audio_url")
                if not audio_url:
                    raise RuntimeError("completed without audio_url")
                return audio_url, int(task.get("credits_deducted") or 0)
            if state == "failed":
                raise TaskFailed(task.get("error") or "unknown error")
            if time.time() > deadline:
                raise TimeoutError(f"timed out after {self.cfg.poll_timeout}s (status {state!r})")
            time.sleep(interval)
            interval = min(interval * 1.5, 2.0)

    def audio(self, audio_url: str) -> bytes:
        req = urllib.request.Request(audio_url)
        req.add_header("User-Agent", USER_AGENT)
        with self.opener.open(req, timeout=self.cfg.request_timeout) as resp:
            content_type = resp.headers.get("Content-Type", "")
            if not content_type.startswith("audio/"):
                raise RuntimeError(f"unexpected content type {content_type!r}")
            data = resp.read(MAX_AUDIO)
        if not data:
            raise RuntimeError("empty audio body")
        return data


def trim(payload: bytes) -> str:
    text = (payload or b"").decode("utf-8", "replace").strip()
    return text[:300] + "…" if len(text) > 300 else text


def redact(url: str) -> str:
    parsed = urllib.parse.urlsplit(url)
    if parsed.username:
        host = parsed.hostname or ""
        port = f":{parsed.port}" if parsed.port else ""
        return f"{parsed.scheme}://***@{host}{port}"
    return url


class Server:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.client = Client(cfg)
        self.slots = threading.BoundedSemaphore(cfg.max_in_flight)
        self.health_lock = threading.Lock()
        self.health_at = 0.0
        self.health_ok = False
        self.health_detail = ""
        cfg.cache_dir.mkdir(parents=True, exist_ok=True)

    # ---- cache -----------------------------------------------------------
    def cache_path(self, key: str) -> Path:
        return self.cfg.cache_dir / key[:2] / f"{key}.mp3"

    def cache_get(self, key: str) -> bytes | None:
        path = self.cache_path(key)
        try:
            if time.time() - path.stat().st_mtime > self.cfg.cache_ttl:
                return None
            data = path.read_bytes()
        except OSError:
            return None
        return data or None

    def cache_put(self, key: str, data: bytes) -> None:
        path = self.cache_path(key)
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            tmp.write_bytes(data)
            tmp.replace(path)
        except OSError as exc:
            LOG.warning("cache write failed: %s", exc)

    # ---- upstream --------------------------------------------------------
    def health(self) -> tuple[bool, str]:
        with self.health_lock:
            if time.time() - self.health_at < 30:
                return self.health_ok, self.health_detail
            try:
                status, _ = self.client.request(
                    "GET", f"{self.cfg.primary.base_url}/v1/auth/me", self.cfg.primary.api_key
                )
                self.health_ok = status == 200
                self.health_detail = "" if self.health_ok else f"status {status}"
            except RuntimeError as exc:
                self.health_ok, self.health_detail = False, str(exc)
            self.health_at = time.time()
            return self.health_ok, self.health_detail

    def submit_with_failover(self, model: str, voice: str, text: str, settings: dict | None = None, language: str | None = None) -> tuple[str, Upstream]:
        try:
            return self.client.submit(self.cfg.primary, model, voice, text, settings, language), self.cfg.primary
        except (RuntimeError, ValueError) as exc:
            if not self.cfg.fallback.configured:
                raise
            LOG.warning("primary submit failed (%s), trying fallback", exc)
            return self.client.submit(self.cfg.fallback, model, voice, text, settings, language), self.cfg.fallback

    # ---- request path ----------------------------------------------------
    def synthesize(self, model_alias: str, voice: str, text: str, settings: dict | None = None, language: str | None = None) -> tuple[bytes, str]:
        model = MODEL_ALIASES[model_alias.lower().strip()]
        settings = settings or {}
        lang = language or self.cfg.language
        key = hashlib.sha256(
            "\x00".join(
                [model, voice, lang, text, json.dumps(settings, sort_keys=True, separators=(",", ":"))]
            ).encode()
        ).hexdigest()

        cached = self.cache_get(key)
        if cached:
            return cached, "cache"

        if not self.slots.acquire(timeout=self.cfg.queue_wait):
            raise Busy("server busy: too many pending speech requests")
        try:
            cached = self.cache_get(key)  # another request may have filled it
            if cached:
                return cached, "cache"
            task_id, target = self.submit_with_failover(model, voice, text, settings, language)
            audio_url, credits = self.client.poll(target, task_id)
            data = self.client.audio(audio_url)
            self.cache_put(key, data)
            return data, f"upstream credits={credits}"
        finally:
            self.slots.release()


class Busy(Exception):
    pass


class Handler(BaseHTTPRequestHandler):
    server_version = "vibi-tts"
    protocol_version = "HTTP/1.1"

    @property
    def app(self) -> Server:
        return self.server.app  # type: ignore[attr-defined]

    def log_message(self, fmt: str, *args) -> None:  # noqa: A003
        LOG.info("%s - %s", self.address_string(), fmt % args)

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_error_json(self, status: int, message: str) -> None:
        self.send_json(status, {"error": {"message": message, "type": "upstream_error"}})

    def do_GET(self) -> None:  # noqa: N802
        if self.path.split("?")[0].rstrip("/") in ("/v1/voices", "/v1/audio/voices"):
            self.send_json(
                200,
                {
                    "voices": self.app.cfg.voice_catalog(),
                    "default_voice_id": self.app.cfg.voice,
                },
            )
            return
        if self.path.startswith("/healthz"):
            payload = {
                "ok": True,
                "upstream": self.app.cfg.primary.base_url,
                "fallback": self.app.cfg.fallback.configured,
            }
            if "deep=1" in self.path or "deep=true" in self.path:
                ok, detail = self.app.health()
                payload["upstream_ok"] = ok
                payload["upstream_detail"] = detail
                self.send_json(200 if ok else 503, payload)
                return
            self.send_json(200, payload)
            return
        self.send_error_json(404, "not found")

    def do_POST(self) -> None:  # noqa: N802
        if not self.path.startswith("/v1/audio/speech"):
            self.send_error_json(404, "not found")
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            self.send_error_json(400, "invalid request body")
            return
        try:
            req = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeDecodeError):
            self.send_error_json(400, "invalid JSON body")
            return

        alias = str(req.get("model") or "")
        model = MODEL_ALIASES.get(alias.lower().strip())
        if not model:
            self.send_error_json(400, f"unknown model {alias!r}")
            return
        text = str(req.get("input") or "")
        if not text.strip():
            self.send_error_json(400, "input is required")
            return
        if len(text) > MODEL_LIMITS.get(model, 10000):
            self.send_error_json(400, f"input exceeds {MODEL_LIMITS[model]} characters for {model}")
            return
        raw_voice = str(req.get("voice") or "")
        try:
            voice_token, embedded = split_voice_param(raw_voice)
            settings = normalize_voice_settings(embedded.get("settings"))
            explicit = normalize_voice_settings(req.get("voice_settings"))
            settings.update(explicit)
            if req.get("speed") is not None:
                settings["speed"] = clamp_speed(req.get("speed"))
            language = str(embedded.get("language") or req.get("language_code") or "").strip()
            if language and not re.fullmatch(r"[A-Za-z][A-Za-z-]{1,9}", language):
                raise ValueError("invalid language_code")
        except ValueError as exc:
            self.send_error_json(400, str(exc))
            return
        voice = self.app.cfg.resolve_voice(voice_token)

        started = time.time()
        try:
            audio, source = self.app.synthesize(alias, voice, text, settings, language or None)

        except Busy as exc:
            self.send_error_json(429, str(exc))
            return
        except TaskFailed as exc:
            LOG.warning("task failed model=%s err=%s", model, exc)
            self.send_error_json(502, f"upstream generation failed: {exc}")
            return
        except TimeoutError as exc:
            LOG.warning("task timed out model=%s err=%s", model, exc)
            self.send_error_json(504, f"upstream generation did not finish: {exc}")
            return
        except (RuntimeError, ValueError, urllib.error.URLError) as exc:
            LOG.warning("speech failed model=%s err=%s", model, exc)
            self.send_error_json(502, str(exc))
            return

        LOG.info(
            "speech ok model=%s chars=%d bytes=%d source=%s settings=%s ms=%d",
            model, len(text), len(audio), source,
            json.dumps(settings, sort_keys=True) if settings else "-",
            int((time.time() - started) * 1000),
        )
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", str(len(audio)))
        self.end_headers()
        self.wfile.write(audio)


class AppServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, app: Server):
        super().__init__(address, Handler)
        self.app = app


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--listen", default=env("LISTEN_ADDR", "127.0.0.1:8090"))
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s"
    )
    cfg = Config(args.listen)
    if not cfg.primary.api_key:
        raise SystemExit("VIBI_API_KEY is required")
    if not cfg.voice:
        raise SystemExit("VIBI_VOICE_ID is required")

    host, _, port = args.listen.rpartition(":")
    app = Server(cfg)
    httpd = AppServer((host or "127.0.0.1", int(port)), app)
    LOG.info(
        "listening on %s upstream=%s fallback=%s cache=%s inflight=%d",
        args.listen, cfg.primary.base_url, cfg.fallback.configured, cfg.cache_dir, cfg.max_in_flight,
    )
    httpd.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
