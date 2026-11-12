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
from email import policy
from email.parser import BytesParser
import hashlib
import io
import json
import logging
import os
import re
import socket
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
# Vibi's current MiniMax models are selected independently from ElevenLabs
# models. Keep their identifiers exact for the upstream protocol.
MINIMAX_MODEL_IDS = frozenset(
    {
        "speech-2.8-hd",
        "speech-2.8-turbo",
        "speech-2.6-hd",
        "speech-2.6-turbo",
        "speech-2.5-hd-preview",
        "speech-2.5-turbo-preview",
        "speech-02-hd",
        "speech-02-turbo",
        "speech-01-hd",
        "speech-01-turbo",
    }
)
ENGLISH_ONLY_MODELS = frozenset({"eleven_turbo_v2", "eleven_flash_v2"})
MODEL_ALIASES.update({model_id: model_id for model_id in MINIMAX_MODEL_IDS})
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
# Vibi has not published per-MiniMax-model character caps; apply the existing
# conservative default until those limits are documented.
MODEL_LIMITS.update({model_id: 10000 for model_id in MINIMAX_MODEL_IDS})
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
# ElevenLabs voice ids are short alphanumeric strings; MiniMax clones are
# UUIDs, so hyphens have to be accepted here or a cloned voice silently falls
# back to the default one.
VOICE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$")
CLONE_ID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I
)
# Vibi reports most queue-side failures with a generic "please try again"
# message; those are worth retrying. Errors such as an unknown voice or text
# over the model limit are deterministic, and resubmitting only burns time.
TRANSIENT_TASK_ERROR_RE = re.compile(
    r"try again|temporar|timed? out|timeout|rate.?limit|too many|busy|"
    r"internal|unavailable|overload|upstream",
    re.I,
)
TRANSIENT_STATUS_RE = re.compile(r"status (?:429|5\d\d)\b")

# Cloned voices live in the upstream's MiniMax provider, which needs its own
# model id and provider flag; the ElevenLabs model aliases do not apply.
MINIMAX_PROVIDER = "minimax"
MINIMAX_MODEL = "speech-2.8-hd"
# MiniMax rejects the ElevenLabs tuning keys but supports these instead.
MINIMAX_SETTINGS = ("speed", "pitch", "vol")
# CapCut understands speed and pitch; volume is not part of its API.
CAPCUT_SETTINGS = ("speed", "pitch")
CAPCUT_MODEL = "capcut"
MODEL_ALIASES[CAPCUT_MODEL] = CAPCUT_MODEL
MODEL_LIMITS[CAPCUT_MODEL] = 10000

# Upstream returns language names (the web UI's language tags) rather than
# codes. MiniMax accepts short codes, so translate the common ones and fall
# back to the adapter-wide default when the tag is unknown.
LANGUAGE_CODES = {
    "english": "en",
    "american english": "en",
    "british english": "en",
    "chinese": "zh",
    "chinese (mandarin)": "zh",
    "mandarin": "zh",
    "cantonese": "yue",
    "japanese": "ja",
    "korean": "ko",
    "vietnamese": "vi",
    "thai": "th",
    "indonesian": "id",
    "malay": "ms",
    "filipino": "fil",
    "spanish": "es",
    "french": "fr",
    "german": "de",
    "italian": "it",
    "portuguese": "pt",
    "russian": "ru",
    "ukrainian": "uk",
    "polish": "pl",
    "dutch": "nl",
    "turkish": "tr",
    "arabic": "ar",
    "persian": "fa",
    "hebrew": "he",
    "hindi": "hi",
    "tamil": "ta",
    "urdu": "ur",
    "greek": "el",
    "czech": "cs",
    "slovak": "sk",
    "slovenian": "sl",
    "croatian": "hr",
    "bulgarian": "bg",
    "romanian": "ro",
    "hungarian": "hu",
    "swedish": "sv",
    "danish": "da",
    "finnish": "fi",
    "norwegian": "no",
    "nynorsk": "no",
    "catalan": "ca",
    "afrikaans": "af",
    "chinese (cantonese)": "yue",
}


def language_code_for(tag: str, default: str) -> str:
    name = (tag or "").strip().lower()
    if not name:
        return default
    code = LANGUAGE_CODES.get(name)
    if code:
        return code
    first = name.split(" (", 1)[0].strip()
    return LANGUAGE_CODES.get(first, default)


def normalize_language(raw: str) -> str:
    """Accept a short code or an upstream language label, return a short code."""
    value = (raw or "").strip()
    if not value:
        return ""
    # Labels such as "English" are short enough to look like codes, so consult
    # the name map first; otherwise the upstream would receive a label where it
    # expects a code.
    code = LANGUAGE_CODES.get(value.lower())
    if code:
        return code
    if re.fullmatch(r"[A-Za-z][A-Za-z-]{1,9}", value):
        return value
    raise ValueError("invalid language_code")


def minimax_library_voice(item: dict) -> dict | None:
    """Normalise an upstream MiniMax system voice to the library shape.

    MiniMax tags everything into one ordered list: language, region, gender,
    age and use cases. Split it so the studio's label formatter can render the
    same fields it already shows for ElevenLabs voices.
    """
    voice_id = str(item.get("voice_id") or "").strip()
    if not voice_id:
        return None
    tags = [str(tag).strip() for tag in (item.get("tag_list") or []) if str(tag).strip()]
    language = tags[0] if tags else ""
    gender = age = accent = ""
    use_cases: list[str] = []
    for index, tag in enumerate(tags[1:], start=1):
        lowered = tag.lower()
        if lowered in MINIMAX_GENDERS and not gender:
            gender = tag
        elif lowered in MINIMAX_AGES and not age:
            age = tag
        elif index == 1 and not accent:
            accent = tag
        else:
            use_cases.append(tag)
    return {
        "voice_id": voice_id,
        "name": str(item.get("voice_name") or voice_id),
        "description": str(item.get("description") or ""),
        "preview_url": str(item.get("sample_audio") or ""),
        "labels": {
            "gender": gender,
            "language": language,
            "accent": accent,
            "age": age,
            "use_case": " / ".join(use_cases),
        },
        "source": "minimax",
        "provider": "minimax",
    }


CAPCUT_LANGUAGE_NAMES = {
    "zh": "Chinese",
    "en": "English",
    "id": "Indonesian",
    "ja": "Japanese",
    "pt": "Portuguese",
    "es": "Spanish",
    "th": "Thai",
    "vi": "Vietnamese",
}


def capcut_library_voice(item: dict) -> dict | None:
    """Normalise a CapCut system voice.

    CapCut previews are served by the upstream with the account key, so they
    cannot be played in the browser directly. The adapter serves them through
    its own preview route and flags the item so New API can point at the
    authenticated proxy.
    """
    voice_id = str(item.get("voice_id") or "").strip()
    if not voice_id:
        return None
    code = str(item.get("language") or "").strip().lower()
    tags = [str(tag).strip() for tag in (item.get("tags") or []) if str(tag).strip()]
    return {
        "voice_id": voice_id,
        "name": str(item.get("name") or voice_id),
        "description": str(item.get("platform") or ""),
        "preview_url": "",
        "preview_proxied": True,
        "labels": {
            "gender": str(item.get("gender") or ""),
            "language": CAPCUT_LANGUAGE_NAMES.get(code, code),
            "accent": str(item.get("accent") or ""),
            "age": str(item.get("age") or ""),
            "use_case": " / ".join(tags),
        },
        "source": "capcut",
        "provider": "capcut",
    }



USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
MAX_BODY = 1 << 20
MAX_UPSTREAM_JSON = 16 << 20
MAX_AUDIO = 32 << 20
MAX_VOICE_UPLOAD = 20 << 20
# Dubbing accepts uploads up to 2 GB in 50 MB chunks; streaming a whole chunk
# through the adapter is fine, but anything larger is rejected outright.
MAX_UPLOAD = 64 << 20
MAX_RESULT_FILE = 512 << 20
# The cloned-voice list is optional decoration for the catalog; never let a
# slow upstream (or the egress proxy) hold /v1/voices past this deadline.
VOICE_LIST_TIMEOUT = 8
# Browsing the ElevenLabs libraries is optional as well: the shared catalog can
# take 10s+ through the egress proxy, so allow a longer deadline and keep
# results for an hour. The studio reuses these lists across sessions.
LIBRARY_TIMEOUT = 25
LIBRARY_CACHE_TTL = 3600
LIBRARY_CACHE_MAX = 64
LIBRARY_SOURCES = {
    "default": "/v1/default-voices",
    "shared": "/v1/shared-voices",
    "minimax": "/v1/minimax/system-voices",
    "capcut": "/v1/capcut/system-voices",
}
# MiniMax system voices are numeric (15 digits), while ElevenLabs ids and
# cloned MiniMax UUIDs are alphanumeric; the shape tells the providers apart.
SYSTEM_VOICE_RE = re.compile(r"^\d{10,20}$")
MINIMAX_GENDERS = {"female", "male"}
MINIMAX_AGES = {"young", "middle-aged", "old", "child"}

# Async task families exposed by the upstream. Each owns a detail endpoint, an
# optional retry endpoint and a delete endpoint; the adapter proxies all three
# so New API never talks to the provider directly.
TASK_ROUTES = {
    "tts": {
        "list": "/v1/history",
        "detail": "/v1/history/{id}",
        "retry": "/v1/history/{id}/retry",
        "delete": "/v1/history/{id}",
        "files": {"audio": "audio_url", "srt": "srt_url"},
    },
    "stt": {
        "list": "/v1/speech-to-text",
        "detail": "/v1/speech-to-text/{id}",
        "retry": None,
        "delete": "/v1/speech-to-text/{id}",
        "files": {},
    },
    "dubbing": {
        "list": "/v1/aidubbing/history",
        "detail": "/v1/aidubbing/history/{id}",
        "retry": "/v1/aidubbing/history/{id}/retry",
        "delete": "/v1/aidubbing/history/{id}",
        "files": {"audio": "audio_url", "srt": "srt_url"},
    },
    "changer": {
        "list": "/v1/voice-changer/history",
        "detail": "/v1/voice-changer/history/{id}",
        "retry": "/v1/voice-changer/history/{id}/retry",
        "delete": "/v1/voice-changer/history/{id}",
        "files": {"audio": "audio_url"},
    },
}
# Unary POST proxies: the body is either JSON or raw multipart.
PROXY_ROUTES = {
    "dialogue": ("/v1/dialogue", "json"),
    "speech-to-text": ("/v1/speech-to-text", "multipart"),
    "aidubbing/upload/init": ("/v1/aidubbing/upload/init", "json"),
    "aidubbing/upload/chunk": ("/v1/aidubbing/upload/chunk", "multipart"),
    "aidubbing/upload/complete": ("/v1/aidubbing/upload/complete", "multipart"),
    "voice-changer": ("/v1/voice-changer", "multipart"),
}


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


def normalize_voice_settings(raw, provider: str = "elevenlabs") -> dict:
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
        speed_limits = (0.5, 2.0) if provider in ("minimax", "capcut") else (0.7, 1.2)
        if not speed_limits[0] <= speed <= speed_limits[1]:
            raise ValueError(
                f"speed must be between {speed_limits[0]} and {speed_limits[1]}"
            )
        out["speed"] = round(speed, 3)
    # MiniMax/CapCut accept pitch and volume; ElevenLabs ignores them, so they
    # are validated here and only forwarded for the MiniMax provider.
    if raw.get("pitch") is not None:
        try:
            pitch = int(raw["pitch"])
        except (TypeError, ValueError):
            raise ValueError("pitch must be an integer")
        if not -12 <= pitch <= 12:
            raise ValueError("pitch must be between -12 and 12")
        out["pitch"] = pitch
    if raw.get("vol") is not None:
        try:
            vol = float(raw["vol"])
        except (TypeError, ValueError):
            raise ValueError("vol must be a number")
        if not 0.01 <= vol <= 10.0:
            raise ValueError("vol must be between 0.01 and 10")
        out["vol"] = round(vol, 3)
    return out


def clamp_speed(raw, provider: str = "elevenlabs") -> float:
    try:
        speed = float(raw)
    except (TypeError, ValueError):
        raise ValueError("speed must be a number")
    minimum, maximum = (0.5, 2.0) if provider in ("minimax", "capcut") else (0.7, 1.2)
    if provider in ("minimax", "capcut") and not minimum <= speed <= maximum:
        raise ValueError(f"speed must be between {minimum} and {maximum}")
    return round(min(maximum, max(minimum, speed)), 3)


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
        self.minimax_model = env("VIBI_MINIMAX_MODEL", MINIMAX_MODEL)
        self.cache_dir = Path(env("VIBI_CACHE_DIR", "cache"))
        self.cache_ttl = env_seconds("VIBI_CACHE_TTL", 168 * 3600)
        self.max_in_flight = env_int("VIBI_MAX_IN_FLIGHT", 4)
        self.queue_wait = env_seconds("VIBI_QUEUE_TIMEOUT", 10)
        self.poll_interval = env_seconds("VIBI_POLL_INTERVAL", 0.4)
        self.poll_timeout = env_seconds("VIBI_POLL_TIMEOUT", 120)
        self.request_timeout = env_seconds("VIBI_REQUEST_TIMEOUT", 20)
        # Failed tasks are refunded by the upstream, so a bounded resubmit is
        # safe. Timeouts are never retried: the task may still finish and bill.
        self.task_retries = min(env_int("VIBI_TASK_RETRIES", 1), 5)
        self.task_retry_delay = env_seconds("VIBI_TASK_RETRY_DELAY", 1)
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

    def request(self, method: str, url: str, api_key: str, body: dict | None = None,
                timeout: float | None = None) -> tuple[int, bytes]:
        data = json.dumps(body).encode() if body is not None else None
        return self.raw(
            method, url, api_key, data,
            "application/json" if data is not None else None,
            timeout,
        )

    def raw(
        self,
        method: str,
        url: str,
        api_key: str,
        body: bytes | None = None,
        content_type: str | None = None,
        timeout: float | None = None,
    ) -> tuple[int, bytes]:
        req = urllib.request.Request(url, data=body, method=method)
        req.add_header("xi-api-key", api_key)
        req.add_header("Accept", "application/json")
        req.add_header("User-Agent", USER_AGENT)
        if body is not None and content_type:
            req.add_header("Content-Type", content_type)
        try:
            with self.opener.open(req, timeout=timeout or self.cfg.request_timeout) as resp:
                payload = resp.read(MAX_UPSTREAM_JSON + 1)
                if len(payload) > MAX_UPSTREAM_JSON:
                    raise RuntimeError("upstream JSON response exceeds the adapter limit")
                return resp.status, payload
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read(MAX_BODY)
        except (urllib.error.URLError, socket.timeout) as exc:
            raise RuntimeError(str(exc)) from exc

    def submit(self, target: Upstream, provider: str, model: str, voice: str, text: str, settings: dict | None = None, language: str | None = None) -> str:
        url = f"{target.base_url}/v1/text-to-speech/{urllib.parse.quote(voice)}"
        body = {
            "text": text,
            "model_id": model,
            "provider": provider,
            "language_code": language or self.cfg.language,
        }
        # voice_settings are an ElevenLabs concept; MiniMax uses speed/pitch/vol
        # and rejects the ElevenLabs keys, so only forward what each provider
        # understands.
        if settings:
            if provider == "elevenlabs":
                body["voice_settings"] = settings
            else:
                allowed = (
                    CAPCUT_SETTINGS if provider == "capcut" else MINIMAX_SETTINGS
                )
                tuning = {key: settings[key] for key in allowed if key in settings}
                if tuning:
                    body["voice_settings"] = tuning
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
                detail_error = task.get("detail_error")
                if not isinstance(detail_error, str) or not detail_error.strip():
                    detail_error = task.get("error")
                if not isinstance(detail_error, str) or not detail_error.strip():
                    detail_error = "unknown error"
                raise TaskFailed(detail_error.strip())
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
            data = resp.read(MAX_AUDIO + 1)
        if len(data) > MAX_AUDIO:
            raise RuntimeError("synchronous audio exceeds 32 MiB; use an asynchronous voice job")
        if not data:
            raise RuntimeError("empty audio body")
        return data

    def fetch_file(self, url: str, max_bytes: int = MAX_RESULT_FILE) -> tuple[str, bytes]:
        """Download a result file (audio, video or subtitle) verbatim."""
        req = urllib.request.Request(url)
        req.add_header("User-Agent", USER_AGENT)
        with self.opener.open(
            req, timeout=max(self.cfg.request_timeout, 60)
        ) as resp:
            content_type = resp.headers.get("Content-Type", "application/octet-stream")
            data = resp.read(max_bytes + 1)
        if len(data) > max_bytes:
            raise RuntimeError("result file exceeds the adapter limit")
        if not data:
            raise RuntimeError("empty result body")
        return content_type, data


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
        self.voice_lock = threading.Lock()
        self.voice_at = 0.0
        self.voice_cache: list[dict] = []
        self.voice_error = ""
        self.library_lock = threading.Lock()
        self.library_cache: dict[str, tuple[float, dict]] = {}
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

    # ---- cloned voices ---------------------------------------------------
    def cloned_voices(self, force: bool = False) -> tuple[list[dict], str]:
        """Return the account's cloned MiniMax voices, cached briefly.

        The list changes while a clone is processing, so it is cached for a
        short window rather than indefinitely.
        """
        with self.voice_lock:
            if not force and time.time() - self.voice_at < 15:
                return self.voice_cache, self.voice_error

        target = self.cfg.primary
        error = ""
        voices: list[dict] = []
        try:
            status, payload = self.client.request(
                "GET",
                f"{target.base_url}/v1/minimax/voices/",
                target.api_key,
                timeout=VOICE_LIST_TIMEOUT,
            )
            if status != 200:
                raise RuntimeError(f"status {status}")
            data = json.loads(payload or b"{}")
            raw = data.get("voices") if isinstance(data, dict) else None
            if not isinstance(raw, list):
                raise RuntimeError("unexpected voice list payload")
            for item in raw:
                if isinstance(item, dict) and item.get("id"):
                    voices.append(item)
        except (RuntimeError, ValueError) as exc:
            error = str(exc)
            LOG.warning("cloned voice list unavailable: %s", error)

        with self.voice_lock:
            # A successful refresh always wins, including an empty list: the
            # last cloned voice being deleted has to disappear from the
            # catalog. Only a failed refresh keeps the previous good list, so
            # a transient upstream hiccup does not hide existing voices.
            if not error:
                self.voice_cache = voices
                self.voice_error = ""
            else:
                error = error or self.voice_error
                self.voice_error = error
            self.voice_at = time.time()
            return self.voice_cache, self.voice_error

    def voice_profile(self, voice_id: str) -> dict | None:
        if "-" not in voice_id:
            return None
        voices, _ = self.cloned_voices()
        for item in voices:
            if str(item.get("id")) == voice_id:
                return item
        return None

    def invalidate_voices(self) -> None:
        with self.voice_lock:
            self.voice_at = 0.0

    def catalog(self) -> dict:
        presets = self.cfg.voice_catalog()
        for item in presets:
            item["source"] = "preset"
            item["status"] = "ready"
        cloned, error = self.cloned_voices()
        for item in cloned:
            presets.append(
                {
                    "voice_id": str(item.get("id")),
                    "name": str(item.get("voice_name") or item.get("id")),
                    "labels": {
                        "gender": str(item.get("gender") or ""),
                        "language": str(item.get("language_tag") or ""),
                    },
                    "aliases": [],
                    "source": "cloned",
                    "status": str(item.get("status") or ""),
                }
            )
        payload = {"voices": presets, "default_voice_id": self.cfg.voice}
        if error:
            payload["cloned_error"] = error
        return payload

    def library(
        self,
        source: str,
        search: str = "",
        page: int = 0,
        page_size: int = 30,
        gender: str = "",
        language: str = "",
    ) -> dict:
        """Browse the ElevenLabs default/shared voice libraries.

        The upstream returns many fields the studio does not use; normalise to
        the same shape as the local catalog so the frontend has one renderer.
        A short cache keeps search keystrokes from turning into upstream calls.
        """
        base = LIBRARY_SOURCES[source]
        params = {"page_size": str(page_size)}
        if search:
            params["search"] = search
        if source == "shared":
            params["page"] = str(page)
            params["sort"] = "trending"
            if gender:
                params["gender"] = gender
            if language:
                params["required_languages"] = language
        elif source == "minimax":
            # MiniMax filters by the exact language label ("Chinese
            # (Mandarin)"), ignores `gender`, and pages with `page`.
            params["page"] = str(page)
            if language:
                params["language"] = language
        elif source == "capcut":
            # CapCut pages from 1 and accepts ISO language codes plus gender.
            params["page"] = str(page + 1)
            if language:
                params["language"] = language
            if gender:
                params["gender"] = gender
        query = urllib.parse.urlencode(sorted(params.items()))
        cache_key = f"{source}?{query}"
        now = time.time()
        with self.library_lock:
            cached = self.library_cache.get(cache_key)
            if cached and cached[0] > now:
                return cached[1]

        target = self.cfg.primary
        try:
            status, payload = self.client.request(
                "GET",
                f"{target.base_url}{base}?{query}",
                target.api_key,
                timeout=LIBRARY_TIMEOUT,
            )
            if status != 200:
                raise RuntimeError(f"status {status}")
            data = json.loads(payload or b"{}")
            if source in ("minimax", "capcut"):
                raw = data.get("voice_list") if isinstance(data, dict) else None
            else:
                raw = data.get("voices") if isinstance(data, dict) else None
            if not isinstance(raw, list):
                raise RuntimeError("unexpected voice library payload")
        except Exception:
            # A stale list beats an empty picker: the catalog changes slowly and
            # the proxy is the usual failure point.
            with self.library_lock:
                stale = self.library_cache.get(cache_key)
            if stale:
                return stale[1]
            raise
        voices = []
        for item in raw:
            if not isinstance(item, dict) or not item.get("voice_id"):
                continue
            if source == "minimax":
                normalized = minimax_library_voice(item)
                if normalized:
                    voices.append(normalized)
                continue
            if source == "capcut":
                normalized = capcut_library_voice(item)
                if normalized:
                    voices.append(normalized)
                continue
            voices.append(
                {
                    "voice_id": str(item["voice_id"]),
                    "name": str(item.get("name") or item["voice_id"]),
                    "description": str(item.get("description") or ""),
                    "preview_url": str(item.get("preview_url") or ""),
                    "labels": {
                        "gender": str(item.get("gender") or ""),
                        "language": str(item.get("language") or ""),
                        "accent": str(item.get("accent") or ""),
                        "age": str(item.get("age") or ""),
                        "use_case": str(item.get("use_case") or ""),
                    },
                    "source": "library",
                }
            )
        if source == "minimax" and gender:
            # The MiniMax endpoint has no gender filter; narrow the page here
            # so the picker still honours the control.
            wanted = gender.lower()
            voices = [
                voice
                for voice in voices
                if (voice["labels"]["gender"] or "").lower() == wanted
            ]
        result = {
            "voices": voices,
            "page": page,
            # The premade library endpoint has no page parameter, so asking
            # for "more" would just repeat the first page.
            "has_more": bool(data.get("has_more")) if source != "default" else False,
            "source": source,
        }
        with self.library_lock:
            if len(self.library_cache) >= LIBRARY_CACHE_MAX:
                oldest = min(
                    self.library_cache, key=lambda key: self.library_cache[key][0]
                )
                self.library_cache.pop(oldest, None)
            self.library_cache[cache_key] = (now + LIBRARY_CACHE_TTL, result)
        return result

    def proxy_voice(self, method: str, path: str, body: bytes | None = None,
                    content_type: str | None = None) -> tuple[int, bytes]:
        target = self.cfg.primary
        upstream = "/v1/minimax/voices/" + path.strip("/")
        return self.client.raw(
            method,
            f"{target.base_url}{upstream}",
            target.api_key,
            body,
            content_type,
            60,
        )

    # ---- async task proxies ---------------------------------------------
    def proxy_json(self, method: str, path: str, body: dict | None = None) -> tuple[int, bytes]:
        target = self.cfg.primary
        url = f"{target.base_url}{path}"
        # The egress proxy and Cloudflare occasionally answer a read with a
        # transport error or a bare 5xx. Retrying reads is safe and keeps the
        # admin history usable; writes are never repeated.
        attempts = 3 if method == "GET" else 1
        for attempt in range(attempts):
            try:
                status, payload = self.client.request(
                    method, url, target.api_key, body, 60
                )
            except urllib.error.URLError:
                if attempt + 1 >= attempts:
                    raise
                time.sleep(0.5 * (attempt + 1))
                continue
            if method == "GET" and status in (502, 503, 504) and attempt + 1 < attempts:
                time.sleep(0.5 * (attempt + 1))
                continue
            return status, payload
        raise RuntimeError("upstream did not answer")

    def proxy_raw(self, method: str, path: str, body: bytes | None,
                  content_type: str | None) -> tuple[int, bytes]:
        target = self.cfg.primary
        return self.client.raw(
            method,
            f"{target.base_url}{path}",
            target.api_key,
            body,
            content_type,
            120,
        )

    def task_detail(self, kind: str, task_id: str) -> dict:
        route = TASK_ROUTES[kind]
        status, payload = self.proxy_json(
            "GET", route["detail"].format(id=task_id)
        )
        if status != 200:
            raise RuntimeError(f"status {status}: {trim(payload)}")
        task = json.loads(payload or b"{}")
        if not isinstance(task, dict):
            raise RuntimeError("unexpected task payload")
        return task

    def trusted_result_url(self, url: str) -> bool:
        parsed = urllib.parse.urlsplit(url or "")
        base = urllib.parse.urlsplit(self.cfg.primary.base_url)
        return (
            parsed.scheme in ("http", "https")
            and bool(parsed.hostname)
            and parsed.hostname == base.hostname
        )

    def task_file(self, kind: str, task_id: str, name: str) -> tuple[str, bytes]:
        route = TASK_ROUTES[kind]
        field = route["files"].get(name)
        if not field:
            raise ValueError("unsupported file")
        task = self.task_detail(kind, task_id)
        result = task.get("result") or {}
        url = str(result.get(field) or "")
        if not url:
            raise LookupError("task has no file yet")
        if not self.trusted_result_url(url):
            raise RuntimeError("result file is not served by the upstream host")
        return self.client.fetch_file(url)

    def capcut_preview(self, voice_id: str) -> tuple[str, bytes]:
        target = self.cfg.primary
        url = f"{target.base_url}/v1/capcut/voices/{urllib.parse.quote(voice_id)}/preview"
        return self.client.fetch_file(url, MAX_AUDIO)

    def languages(self, provider: str) -> tuple[int, bytes]:
        path = "/v1/languages"
        if provider:
            path += "?" + urllib.parse.urlencode({"provider": provider})
        return self.proxy_json("GET", path)

    def models(self, provider: str | None = None) -> tuple[int, bytes]:
        """Return one Vibi provider's model catalog."""
        if provider is None:
            return self.proxy_json("GET", "/v1/models")
        provider = provider.strip().lower()
        if provider not in ("elevenlabs", "minimax", "capcut"):
            raise ValueError("unknown TTS provider")
        if provider == "elevenlabs":
            return self.proxy_json("GET", "/v1/models")
        return self.proxy_json(
            "GET", "/v1/models?" + urllib.parse.urlencode({"provider": provider})
        )


    def targets(self) -> list[Upstream]:
        targets = [self.cfg.primary]
        if self.cfg.fallback.configured:
            targets.append(self.cfg.fallback)
        return targets

    @staticmethod
    def transient_task_error(exc: Exception) -> bool:
        return isinstance(exc, TaskFailed) and bool(
            TRANSIENT_TASK_ERROR_RE.search(str(exc))
        )

    @staticmethod
    def transient_request_error(exc: Exception) -> bool:
        return isinstance(exc, urllib.error.URLError) or bool(
            TRANSIENT_STATUS_RE.search(str(exc))
        )

    def generate(
        self,
        provider: str,
        model: str,
        voice: str,
        text: str,
        settings: dict | None = None,
        language: str | None = None,
    ) -> tuple[bytes, str]:
        """Submit, poll and download, retrying transient failures.

        The upstream refunds failed tasks, so resubmitting is safe; each retry
        waits ``task_retry_delay``. A configured fallback upstream is used
        once the primary exhausts its retries, which also covers failures that
        happen after submission. Timeouts propagate immediately: the task may
        still finish and charge credits, and a duplicate would bill twice.
        """
        last_error: Exception | None = None
        targets = self.targets()
        for target_index, target in enumerate(targets):
            attempt = 0
            while True:
                try:
                    task_id = self.client.submit(
                        target, provider, model, voice, text, settings, language
                    )
                    audio_url, credits = self.client.poll(target, task_id)
                    return (
                        self.client.audio(audio_url),
                        f"upstream provider={provider} credits={credits}",
                    )
                except TimeoutError:
                    raise
                except TaskFailed as exc:
                    last_error = exc
                    if self.transient_task_error(exc) and attempt < self.cfg.task_retries:
                        attempt += 1
                        LOG.warning(
                            "transient task failure on %s (%s); retry %d/%d in %.1fs",
                            target.base_url,
                            exc,
                            attempt,
                            self.cfg.task_retries,
                            self.cfg.task_retry_delay,
                        )
                        time.sleep(self.cfg.task_retry_delay)
                        continue
                    LOG.warning("task failed on %s: %s", target.base_url, exc)
                    break
                except (RuntimeError, ValueError, urllib.error.URLError) as exc:
                    last_error = exc
                    if (
                        self.transient_request_error(exc)
                        and attempt < self.cfg.task_retries
                    ):
                        attempt += 1
                        LOG.warning(
                            "transient upstream request failure on %s (%s); "
                            "retry %d/%d in %.1fs",
                            target.base_url,
                            exc,
                            attempt,
                            self.cfg.task_retries,
                            self.cfg.task_retry_delay,
                        )
                        time.sleep(self.cfg.task_retry_delay)
                        continue
                    LOG.warning("upstream request failed on %s: %s", target.base_url, exc)
                    break
            if target_index + 1 < len(targets):
                LOG.warning("switching to fallback upstream after %s", last_error)
        if last_error is not None:
            raise last_error
        raise RuntimeError("no upstream configured")

    # ---- request path ----------------------------------------------------
    def synthesize(self, model_alias: str, voice: str, text: str, settings: dict | None = None, language: str | None = None, provider_hint: str | None = None) -> tuple[bytes, str]:
        model = MODEL_ALIASES[model_alias.lower().strip()]
        settings = settings or {}
        minimax_model_selected = model in MINIMAX_MODEL_IDS
        provider = "elevenlabs"
        model_id = model
        lang = language
        clone = self.voice_profile(voice)
        if provider_hint == "capcut" or model == CAPCUT_MODEL:
            if model == CAPCUT_MODEL and provider_hint not in (None, "", "capcut"):
                raise SpeechInputError("CapCut models require the CapCut provider")
            if minimax_model_selected:
                raise SpeechInputError("MiniMax models require the MiniMax provider")
            # CapCut voices are numeric like MiniMax system voices, so the
            # caller's explicit provider wins over the shape heuristic.
            provider = "capcut"
            model_id = CAPCUT_MODEL
            defaults = {"speed": 1.0, "pitch": 0}
            settings = {
                key: value
                for key, value in settings.items()
                if key in CAPCUT_SETTINGS and value != defaults.get(key)
            }
        elif (
            minimax_model_selected
            or provider_hint == "minimax"
            or clone
            or CLONE_ID_RE.match(voice)
            or SYSTEM_VOICE_RE.match(voice)
        ):
            if provider_hint == "elevenlabs" and minimax_model_selected:
                raise SpeechInputError("MiniMax models require the MiniMax provider")
            # Voices created through the voice-cloning API and the numeric
            # MiniMax system voices belong to the MiniMax provider, regardless
            # of the ElevenLabs-style model name the client asked for.
            provider = MINIMAX_PROVIDER
            # Preserve the actual selected Vibi MiniMax model. Older callers
            # using an ElevenLabs alias with a cloned/system MiniMax voice still
            # use the configured legacy default model.
            model_id = model if minimax_model_selected else self.cfg.minimax_model
            if not lang:
                lang = language_code_for(
                    str((clone or {}).get("language_tag") or ""), self.cfg.language
                )
            # MiniMax cannot use the ElevenLabs knobs, but speed applies to
            # both providers. Drop values that equal the provider defaults so
            # an untouched studio request behaves exactly like before.
            defaults = {"speed": 1.0, "pitch": 0, "vol": 1.0}
            settings = {
                key: value
                for key, value in settings.items()
                if key in MINIMAX_SETTINGS and value != defaults.get(key)
            }
        if provider == "elevenlabs" and model_id in ENGLISH_ONLY_MODELS:
            if lang and lang.lower() != "en":
                raise SpeechInputError("This model supports English only; select language en or a multilingual model")
            lang = "en"
        lang = lang or self.cfg.language
        key = hashlib.sha256(
            "\x00".join(
                [provider, model_id, voice, lang, text, json.dumps(settings, sort_keys=True, separators=(",", ":"))]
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
            data, source = self.generate(
                provider, model_id, voice, text, settings, lang
            )
            self.cache_put(key, data)
            return data, source
        finally:
            self.slots.release()


class Busy(Exception):
    pass


class SpeechInputError(ValueError):
    pass


class Handler(BaseHTTPRequestHandler):
    server_version = "vibi-tts"
    protocol_version = "HTTP/1.1"

    @property
    def app(self) -> Server:
        return self.server.app  # type: ignore[attr-defined]

    @property
    def dubbing_jobs(self):
        from vibi_jobs import DubbingJobManager

        with self.server.voice_jobs_lock:
            if self.server.voice_jobs is None:
                self.server.voice_jobs = DubbingJobManager(
                    self.app.cfg.primary,
                    self.app.client,
                    self.app.cfg.cache_dir.parent / "voice-jobs",
                    ffprobe=env("FFPROBE_BINARY", "ffprobe"),
                )
            return self.server.voice_jobs

    def handle_owned_dubbing(self, route: str) -> bool:
        """Internal-only transfer jobs; the gateway owns public authorization."""
        prefix = "/v1/voice-jobs/dubbing"
        if route != prefix and not route.startswith(prefix + "/"):
            return False
        from vibi_jobs import DubbingJobError, MAX_SOURCE_BYTES

        try:
            tail = route[len(prefix):].strip("/")
            parts = tail.split("/") if tail else []
            if self.command == "POST" and not parts:
                content_type = self.headers.get("Content-Type", "")
                if not content_type.lower().startswith("multipart/form-data"):
                    raise DubbingJobError(400, "invalid_body", "multipart/form-data required")
                body = self.body_bytes(MAX_SOURCE_BYTES + (1 << 20))
                if body is None:
                    raise DubbingJobError(413, "file_too_large", "The site supports dubbing uploads up to 64 MiB")
                message = BytesParser(policy=policy.default).parsebytes(
                    ("Content-Type: " + content_type + "\r\nMIME-Version: 1.0\r\n\r\n").encode() + body
                )
                if not message.is_multipart():
                    raise DubbingJobError(400, "invalid_body", "Invalid multipart boundary")
                fields = {}
                upload = None
                for part in message.iter_parts():
                    name = part.get_param("name", header="content-disposition")
                    if not isinstance(name, str) or name in fields:
                        raise DubbingJobError(400, "invalid_body", "Duplicate or invalid multipart field")
                    data = part.get_payload(decode=True) or b""
                    if part.get_filename() is not None:
                        if name != "file" or upload is not None:
                            raise DubbingJobError(400, "invalid_file", "Upload exactly one source file")
                        upload = (data, part.get_filename(), part.get_content_type())
                    else:
                        if len(data) > 8192:
                            raise DubbingJobError(400, "invalid_field", "Upload metadata is too large")
                        fields[name] = data.decode("utf-8")
                if upload is None:
                    raise DubbingJobError(400, "invalid_file", "A source file is required")
                data, filename, mime_type = upload
                result = self.dubbing_jobs.submit(
                    io.BytesIO(data), file_size=len(data), filename=filename,
                    content_type=mime_type,
                    source_language=fields.get("source_language", ""),
                    target_language=fields.get("target_language", ""),
                    provider=fields.get("provider", "minimax"),
                    voice_id=fields.get("voice_id", ""),
                )
                self.send_json(202, result)
            elif self.command in ("GET", "HEAD") and len(parts) == 1:
                self.send_json(200, self.dubbing_jobs.get(parts[0]))
            elif self.command in ("GET", "HEAD") and len(parts) == 2 and parts[1] in ("audio", "srt"):
                mime_type, data = self.dubbing_jobs.file(parts[0], parts[1])
                self.send_bytes(200, mime_type, data)
            elif self.command == "DELETE" and len(parts) == 1:
                self.dubbing_jobs.delete(parts[0])
                self.send_json(200, {"deleted": True})
            elif self.command == "POST" and len(parts) == 2 and parts[1] == "retry":
                self.send_json(202, self.dubbing_jobs.retry(parts[0]))
            else:
                self.send_error_json(404, "Dubbing job route not found")
        except DubbingJobError as exc:
            self.send_error_json(exc.status, str(exc))
        except (OSError, UnicodeDecodeError, ValueError):
            self.send_error_json(400, "Invalid dubbing upload")
        return True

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
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_error_json(self, status: int, message: str) -> None:
        self.send_json(status, {"error": {"message": message, "type": "upstream_error"}})

    def send_bytes(self, status: int, content_type: str, data: bytes, filename: str | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "private, max-age=300")
        self.send_header("X-Content-Type-Options", "nosniff")
        if filename:
            self.send_header("Content-Disposition", 'attachment; filename="' + filename + '"')
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def upstream_call(self, ok_status: int, call) -> None:
        """Run a proxy call and relay its JSON, wrapping transport errors."""
        try:
            status, payload = call()
        except (RuntimeError, ValueError, urllib.error.URLError) as exc:
            self.send_error_json(502, str(exc))
            return
        self.send_upstream(status if status else ok_status, payload)

    @staticmethod
    def task_route(route: str) -> tuple[str, str, str] | None:
        """Return (kind, task id, action) for an upstream task path."""
        for prefix, kind in (
            ("/v1/aidubbing/history", "dubbing"),
            ("/v1/voice-changer/history", "changer"),
            ("/v1/speech-to-text", "stt"),
            ("/v1/history", "tts"),
        ):
            if route == prefix:
                return kind, "", "list"
            if not route.startswith(prefix + "/"):
                continue
            parts = route[len(prefix) + 1 :].split("/")
            if len(parts) == 1 and parts[0]:
                return kind, parts[0], "detail"
            if len(parts) == 2 and parts[0] and parts[1] in ("audio", "srt", "retry"):
                return kind, parts[0], parts[1]
        return None

    @staticmethod
    def valid_task_id(task_id: str) -> bool:
        return bool(re.fullmatch(r"[A-Za-z0-9_-]{8,64}", task_id or ""))

    def handle_task_get(self, task: tuple[str, str, str]) -> None:
        kind, task_id, action = task
        if action == "list":
            query = urllib.parse.urlsplit(self.path).query
            path = TASK_ROUTES[kind]["list"]
            if query:
                path += "?" + query
            self.upstream_call(200, lambda: self.app.proxy_json("GET", path))
            return
        if not self.valid_task_id(task_id):
            self.send_error_json(400, "invalid task id")
            return
        try:
            if action == "detail":
                path = TASK_ROUTES[kind]["detail"].format(id=task_id)
                self.upstream_call(200, lambda: self.app.proxy_json("GET", path))
                return
            if action in ("audio", "srt"):
                content_type, data = self.app.task_file(kind, task_id, action)
                self.send_bytes(200, content_type, data)
                return
        except LookupError as exc:
            self.send_error_json(409, str(exc))
            return
        except (RuntimeError, urllib.error.URLError, ValueError) as exc:
            self.send_error_json(502, str(exc))
            return
        self.send_error_json(404, "not found")

    def send_upstream(self, status: int, payload: bytes) -> None:
        """Relay an upstream JSON response, wrapping non-JSON errors."""
        try:
            json.loads(payload or b"{}")
        except (ValueError, UnicodeDecodeError):
            self.send_error_json(502, trim(payload) or f"upstream status {status}")
            return
        body = payload or b"{}"
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def body_bytes(self, limit: int) -> bytes | None:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return None
        if length <= 0 or length > limit:
            return None
        return self.rfile.read(length)

    def handle_clone(self) -> None:
        content_type = self.headers.get("Content-Type") or ""
        if not content_type.startswith("multipart/form-data"):
            self.send_error_json(400, "multipart/form-data required")
            return
        body = self.body_bytes(MAX_VOICE_UPLOAD)
        if body is None:
            self.send_error_json(413, f"voice sample must be smaller than {MAX_VOICE_UPLOAD // (1 << 20)}MB")
            return
        try:
            status, payload = self.app.proxy_voice(
                "POST", "clone", body, content_type
            )
        except RuntimeError as exc:
            self.send_error_json(502, str(exc))
            return
        if 200 <= status < 300:
            self.app.invalidate_voices()
        LOG.info("voice clone request -> upstream status=%d", status)
        self.send_upstream(status, payload)

    def library_params(self) -> tuple[str, str, int, int, str, str]:
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)

        def one(name: str, default: str = "") -> str:
            values = query.get(name)
            return (values[0] if values else default).strip()

        source = one("source", "default").lower()
        if source not in LIBRARY_SOURCES:
            raise ValueError("unknown voice library")
        try:
            page = int(one("page", "0"))
            page_size = int(one("page_size", "30"))
        except ValueError:
            raise ValueError("page and page_size must be integers")
        return (
            source,
            one("search")[:100],
            min(1000, max(0, page)),
            min(100, max(1, page_size)),
            one("gender")[:20],
            one("language")[:20],
        )

    def do_GET(self) -> None:  # noqa: N802
        route = self.path.split("?")[0].rstrip("/")
        if self.handle_owned_dubbing(route):
            return
        stt_prefix = "/v1/voice-jobs/stt/"
        if route.startswith(stt_prefix):
            parts = route[len(stt_prefix):].split("/")
            formats = {
                "txt": "text/plain; charset=utf-8", "srt": "application/x-subrip; charset=utf-8",
                "html": "text/html; charset=utf-8",
                "segmented_json": "application/json; charset=utf-8", "json": "application/json; charset=utf-8",
            }
            if len(parts) != 3 or parts[1] != "additional" or parts[2] not in formats or not self.valid_task_id(parts[0]):
                self.send_error_json(404, "Transcription attachment not found")
                return
            try:
                task = self.app.task_detail("stt", parts[0])
                if task.get("status") != "completed":
                    raise LookupError("Transcription is not ready")
                result = task.get("result") or {}
                extension = parts[2]
                content = None
                encoded = False
                if extension == "txt" and isinstance(result.get("text"), str):
                    content = result["text"]
                elif extension == "json":
                    content = json.dumps(result, ensure_ascii=False)
                else:
                    for item in result.get("additional_formats") or []:
                        if isinstance(item, dict) and (str(item.get("file_extension", "")).lstrip(".").lower() == extension or item.get("requested_format") == extension) and isinstance(item.get("content"), str):
                            content = item["content"]
                            encoded = item.get("is_base64_encoded") is True or item.get("encoding") == "base64"
                            break
                if content is None:
                    self.send_error_json(404, "Transcription attachment is unavailable")
                    return
                if encoded:
                    data = base64.b64decode(content, validate=True)
                else:
                    data = content.encode()
                suffix = "json" if extension == "segmented_json" else extension
                self.send_bytes(200, formats[extension], data, "transcript." + suffix)
            except LookupError as exc:
                self.send_error_json(409, str(exc))
            except (RuntimeError, OSError, ValueError, urllib.error.URLError):
                self.send_error_json(502, "Unable to read transcription attachment")
            return
        if route in ("/v1/voices", "/v1/audio/voices"):
            self.send_json(200, self.app.catalog())
            return
        if route == "/v1/voices/processing":
            try:
                status, payload = self.app.proxy_voice("GET", "processing")
            except RuntimeError as exc:
                self.send_error_json(502, str(exc))
                return
            self.send_upstream(status, payload)
            return
        if route == "/v1/voices/library":
            try:
                payload = self.app.library(
                    *self.library_params()
                )
            except ValueError as exc:
                self.send_error_json(400, str(exc))
                return
            except (RuntimeError, json.JSONDecodeError) as exc:
                LOG.warning("voice library unavailable: %s", exc)
                self.send_error_json(502, str(exc))
                return
            self.send_json(200, payload)
            return
        if route == "/v1/languages":
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            provider = (query.get("provider") or [""])[0].strip().lower()
            if provider not in ("", "elevenlabs", "minimax", "capcut"):
                self.send_error_json(400, "unknown provider")
                return
            self.upstream_call(200, lambda: self.app.languages(provider))
            return
        if route == "/v1/models":
            params = urllib.parse.parse_qs(
                urllib.parse.urlsplit(self.path).query, keep_blank_values=True
            )
            providers = params.get("provider", [])
            if len(providers) > 1:
                self.send_error_json(400, "provider must be specified at most once")
                return
            provider = (providers[0] if providers else "").strip()
            try:
                self.upstream_call(200, lambda: self.app.models(provider or None))
            except ValueError as exc:
                self.send_error_json(400, str(exc))
            return
        if route == "/v1/voices/preview":
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)

            def one(name: str) -> str:
                return ((query.get(name) or [""])[0]).strip()

            if one("source") != "capcut" or not self.valid_task_id(one("voice_id")):
                self.send_error_json(400, "invalid preview request")
                return
            try:
                content_type, data = self.app.capcut_preview(one("voice_id"))
            except (RuntimeError, urllib.error.URLError) as exc:
                self.send_error_json(502, str(exc))
                return
            self.send_bytes(200, content_type, data)
            return
        task = self.task_route(route)
        if task:
            self.handle_task_get(task)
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

    def do_DELETE(self) -> None:  # noqa: N802
        route = self.path.split("?")[0].rstrip("/")
        if self.handle_owned_dubbing(route):
            return
        task = self.task_route(route)
        if task and task[2] == "detail":
            kind, task_id, _ = task
            if not self.valid_task_id(task_id):
                self.send_error_json(400, "invalid task id")
                return
            delete = TASK_ROUTES[kind]["delete"]
            if not delete:
                self.send_error_json(400, "tasks of this kind cannot be deleted")
                return
            path = delete.format(id=task_id)
            self.upstream_call(200, lambda: self.app.proxy_json("DELETE", path))
            return
        prefix = "/v1/voices/"
        if not route.startswith(prefix):
            self.send_error_json(404, "not found")
            return
        voice_id = route[len(prefix):].strip("/")
        if not voice_id or "/" in voice_id:
            self.send_error_json(400, "invalid voice id")
            return
        try:
            status, payload = self.app.proxy_voice("DELETE", voice_id)
        except RuntimeError as exc:
            self.send_error_json(502, str(exc))
            return
        if 200 <= status < 300:
            self.app.invalidate_voices()
        self.send_upstream(status, payload)

    def do_HEAD(self) -> None:  # noqa: N802
        self.do_GET()

    def do_POST(self) -> None:  # noqa: N802
        route = self.path.split("?")[0].rstrip("/")
        if self.handle_owned_dubbing(route):
            return
        if route == "/v1/voice-jobs/tts":
            body = self.body_bytes(MAX_BODY)
            if body is None:
                self.send_error_json(400, "Invalid asynchronous speech body")
                return
            try:
                payload = json.loads(body)
                if not isinstance(payload, dict):
                    raise ValueError("JSON object required")
                voice = payload.pop("voice_id", "")
                if not isinstance(voice, str) or not VOICE_ID_RE.fullmatch(voice):
                    raise ValueError("A valid voice_id is required")
                if not isinstance(payload.get("text"), str) or not payload["text"].strip():
                    raise ValueError("text is required")
                path = "/v1/text-to-speech/" + urllib.parse.quote(voice, safe="")
            except (ValueError, UnicodeDecodeError) as exc:
                self.send_error_json(400, str(exc))
                return
            self.upstream_call(202, lambda: self.app.proxy_json("POST", path, payload))
            return
        task = self.task_route(route)
        if task and task[2] == "retry":
            kind, task_id, _ = task
            if not self.valid_task_id(task_id):
                self.send_error_json(400, "invalid task id")
                return
            retry = TASK_ROUTES[kind]["retry"]
            if not retry:
                self.send_error_json(400, "tasks of this kind cannot be retried")
                return
            path = retry.format(id=task_id)
            self.upstream_call(202, lambda: self.app.proxy_json("POST", path))
            return
        if route.startswith("/v1/"):
            spec = PROXY_ROUTES.get(route[len("/v1/"):])
        else:
            spec = None
        if spec:
            upstream, body_kind = spec
            if body_kind == "json":
                length = int(self.headers.get("Content-Length") or 0)
                body = None
                if length > 0:
                    if length > MAX_BODY:
                        self.send_error_json(413, "request body is too large")
                        return
                    try:
                        body = json.loads(self.rfile.read(length))
                    except (ValueError, UnicodeDecodeError):
                        self.send_error_json(400, "invalid JSON body")
                        return
                self.upstream_call(
                    200, lambda: self.app.proxy_json("POST", upstream, body)
                )
                return
            content_type = self.headers.get("Content-Type") or ""
            if not content_type.startswith("multipart/form-data"):
                self.send_error_json(400, "multipart/form-data required")
                return
            body = self.body_bytes(MAX_UPLOAD)
            if body is None:
                self.send_error_json(
                    413,
                    f"upload must be smaller than {MAX_UPLOAD // (1 << 20)}MB",
                )
                return
            self.upstream_call(
                202,
                lambda: self.app.proxy_raw("POST", upstream, body, content_type),
            )
            return
        if route == "/v1/voices/clone":
            self.handle_clone()
            return
        prefix = "/v1/voices/"
        if route.startswith(prefix) and route.endswith("/retry"):
            voice_id = route[len(prefix): -len("/retry")].strip("/")
            if not voice_id or "/" in voice_id:
                self.send_error_json(400, "invalid voice id")
                return
            try:
                status, payload = self.app.proxy_voice("POST", f"{voice_id}/retry")
            except RuntimeError as exc:
                self.send_error_json(502, str(exc))
                return
            if 200 <= status < 300:
                self.app.invalidate_voices()
            self.send_upstream(status, payload)
            return
        if not route.startswith("/v1/audio/speech"):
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
            metadata = req.get("metadata")
            if metadata is not None and not isinstance(metadata, dict):
                raise ValueError("metadata must be an object")
            embedded_provider = str(embedded.get("provider") or "").strip().lower()
            metadata_provider = str((metadata or {}).get("provider") or "").strip().lower()
            if embedded_provider and metadata_provider and embedded_provider != metadata_provider:
                raise ValueError("conflicting provider hints")
            provider_hint = metadata_provider or embedded_provider
            if provider_hint not in ("", "elevenlabs", "minimax", "capcut"):
                raise ValueError("invalid provider")

            provider_for_settings = provider_hint
            model_hint = str((metadata or {}).get("model") or "").strip()
            if not provider_for_settings and model_hint in MINIMAX_MODEL_IDS:
                provider_for_settings = "minimax"
            if not provider_for_settings and (
                CLONE_ID_RE.match(voice_token) or SYSTEM_VOICE_RE.match(voice_token)
            ):
                provider_for_settings = "minimax"

            settings = normalize_voice_settings(embedded.get("settings"), provider_for_settings)
            explicit = normalize_voice_settings(req.get("voice_settings"), provider_for_settings)
            settings.update(explicit)
            if req.get("speed") is not None:
                settings["speed"] = clamp_speed(req.get("speed"), provider_for_settings)
            language = normalize_language(
                str(
                    embedded.get("language")
                    or req.get("language_code")
                    or req.get("language")
                    or ""
                )
            )
        except ValueError as exc:
            self.send_error_json(400, str(exc))
            return
        voice = self.app.cfg.resolve_voice(voice_token)

        started = time.time()
        try:
            audio, source = self.app.synthesize(alias, voice, text, settings, language or None, provider_hint or None)

        except Busy as exc:
            self.send_error_json(429, str(exc))
            return
        except SpeechInputError as exc:
            self.send_error_json(400, str(exc))
            return
        except TaskFailed as exc:
            LOG.warning("task failed model=%s err=%s", model, exc)
            if str(exc).strip().rstrip(".").casefold() == "the selected voice was not found":
                # Keep the upstream wording so clients matching on it still
                # work, and add what to do next: the id is not in this
                # account's catalog, so retrying it will fail forever.
                self.send_error_json(
                    400,
                    f"{str(exc).strip()} 该音色不在本站账号的可用列表里，"
                    "请先调用 GET /v1/voices 取一个可用音色 id，不要反复重试同一个 id。",
                )
                return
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
        self.voice_jobs_lock = threading.Lock()
        self.voice_jobs = None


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
        "listening on %s upstream=%s fallback=%s cache=%s inflight=%d retries=%d delay=%.1fs",
        args.listen, cfg.primary.base_url, cfg.fallback.configured, cfg.cache_dir, cfg.max_in_flight,
        cfg.task_retries, cfg.task_retry_delay,
    )
    httpd.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
