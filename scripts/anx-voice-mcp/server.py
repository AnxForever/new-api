#!/usr/bin/env python3
"""
Zero-dependency Model Context Protocol (MCP) stdio server for anxforever.shop
(ElevenLabs-compatible + OpenAI TTS gateway).

Environment variables:
  ANX_API_KEY   Required. Your sk-... API token from https://anxforever.shop
  ANX_BASE_URL  Optional. Defaults to https://anxforever.shop
  ANX_OUTPUT_DIR Optional. Default folder for saved MP3/JSON outputs (./anx_voice_output)
"""

from __future__ import annotations

import base64
import json
import mimetypes
import os
import pathlib
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any

PROTOCOL_VERSION = "2024-11-05"
SERVER_INFO = {"name": "anx-voice-mcp", "version": "1.0.0"}

DEFAULT_BASE_URL = "https://anxforever.shop"
DEFAULT_TIMEOUT = 180.0


def _base_url() -> str:
    return (os.environ.get("ANX_BASE_URL") or DEFAULT_BASE_URL).strip().rstrip("/")


def _api_key() -> str:
    key = (os.environ.get("ANX_API_KEY") or "").strip()
    if not key:
        raise RuntimeError(
            "ANX_API_KEY is not set. Export your sk-... token from https://anxforever.shop."
        )
    return key


def _output_dir() -> pathlib.Path:
    raw = (os.environ.get("ANX_OUTPUT_DIR") or "./anx_voice_output").strip()
    target = pathlib.Path(raw).expanduser().resolve()
    target.mkdir(parents=True, exist_ok=True)
    return target


def _safe_out_path(requested: str | None, default_ext: str) -> pathlib.Path:
    out_dir = _output_dir()
    if requested:
        candidate = pathlib.Path(requested).expanduser()
        if not candidate.is_absolute():
            candidate = (out_dir / candidate).resolve()
        else:
            candidate = candidate.resolve()
        candidate.parent.mkdir(parents=True, exist_ok=True)
        return candidate
    stamp = time.strftime("%Y%m%d-%H%M%S")
    return out_dir / f"anx-{stamp}-{uuid.uuid4().hex[:6]}{default_ext}"


def _http_json(method: str, url: str, body: dict[str, Any] | None = None) -> Any:
    headers = {
        "Authorization": f"Bearer {_api_key()}",
        "Accept": "application/json",
    }
    data: bytes | None = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=DEFAULT_TIMEOUT) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {exc.code}: {err_body}") from exc


def _http_audio(url: str, body: dict[str, Any]) -> bytes:
    headers = {
        "Authorization": f"Bearer {_api_key()}",
        "Content-Type": "application/json",
        "Accept": "audio/mpeg",
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        method="POST",
        headers=headers,
    )
    try:
        with urllib.request.urlopen(req, timeout=DEFAULT_TIMEOUT) as resp:
            return resp.read()
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {exc.code}: {err_body}") from exc


def _encode_multipart_file(field_name: str, file_path: pathlib.Path) -> tuple[bytes, str]:
    boundary = f"----anx-mcp-{uuid.uuid4().hex}"
    mime = mimetypes.guess_type(file_path.name)[0] or "audio/mpeg"
    content = file_path.read_bytes()
    safe_name = file_path.name.replace('"', "")
    head = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="{field_name}"; filename="{safe_name}"\r\n'
        f"Content-Type: {mime}\r\n\r\n"
    ).encode("utf-8")
    tail = f"\r\n--{boundary}--\r\n".encode("utf-8")
    return head + content + tail, f"multipart/form-data; boundary={boundary}"


def tool_list_voices(args: dict[str, Any]) -> dict[str, Any]:
    model = str(args.get("model") or "").strip()
    query = str(args.get("query") or "").strip().lower()
    gender = str(args.get("gender") or "").strip().lower()
    language = str(args.get("language") or "").strip().lower()

    url = f"{_base_url()}/v1/voices"
    if model:
        url += "?" + urllib.parse.urlencode({"model": model})
    data = _http_json("GET", url)
    voices = data.get("voices") if isinstance(data, dict) else []
    if not isinstance(voices, list):
        voices = []

    matched = []
    for item in voices:
        if not isinstance(item, dict):
            continue
        labels = item.get("labels") if isinstance(item.get("labels"), dict) else {}
        name = str(item.get("name") or "")
        vid = str(item.get("voice_id") or "")
        v_gender = str(labels.get("gender") or "").lower()
        v_lang = str(labels.get("language") or "").lower()
        if query and query not in name.lower() and query not in vid.lower():
            continue
        if gender and v_gender != gender:
            continue
        if language and language not in v_lang and not (
            language == "zh" and ("chinese" in v_lang or "中文" in name)
        ):
            continue
        matched.append(
            {
                "voice_id": vid,
                "name": name,
                "category": item.get("category"),
                "labels": labels,
            }
        )
    return {"count": len(matched), "voices": matched[:80]}


def tool_text_to_speech(args: dict[str, Any]) -> dict[str, Any]:
    text = str(args.get("text") or "")
    if not text.strip():
        raise ValueError("text is required")
    voice = str(args.get("voice") or "fvyMHYPSW5LVgsl7bx57").strip()
    model = str(args.get("model") or "eleven-v3").strip()
    with_timestamps = bool(args.get("with_timestamps", False))
    out_path = _safe_out_path(args.get("output_path"), ".mp3")

    if with_timestamps:
        payload: dict[str, Any] = {
            "text": text,
            "model_id": model,
        }
        if args.get("language"):
            payload["language_code"] = str(args["language"])
        if isinstance(args.get("voice_settings"), dict):
            payload["voice_settings"] = args["voice_settings"]
        url = (
            f"{_base_url()}/v1/text-to-speech/"
            f"{urllib.parse.quote(voice, safe='')}/with-timestamps"
        )
        res = _http_json("POST", url, payload)
        audio_b64 = res.get("audio_base64") or ""
        if not audio_b64:
            raise RuntimeError("Upstream did not return audio_base64")
        raw = base64.b64decode(audio_b64)
        out_path.write_bytes(raw)
        return {
            "audio_path": str(out_path),
            "bytes": len(raw),
            "voice": voice,
            "model": model,
            "alignment": res.get("alignment"),
        }

    payload = {"model": model, "input": text, "voice": voice}
    if args.get("speed") is not None:
        payload["speed"] = float(args["speed"])
    if args.get("language"):
        payload["language"] = str(args["language"])
    if isinstance(args.get("voice_settings"), dict):
        payload["voice_settings"] = args["voice_settings"]
    if isinstance(args.get("audio_effects"), dict):
        payload["audio_effects"] = args["audio_effects"]
    raw = _http_audio(f"{_base_url()}/v1/audio/speech", payload)
    out_path.write_bytes(raw)
    return {"audio_path": str(out_path), "bytes": len(raw), "voice": voice, "model": model}


def tool_sound_effect(args: dict[str, Any]) -> dict[str, Any]:
    text = str(args.get("text") or "").strip()
    if not text:
        raise ValueError("text is required")
    payload: dict[str, Any] = {"text": text}
    if args.get("duration_seconds") is not None:
        payload["duration_seconds"] = float(args["duration_seconds"])
    if args.get("prompt_influence") is not None:
        payload["prompt_influence"] = float(args["prompt_influence"])
    if args.get("loop") is not None:
        payload["loop"] = bool(args["loop"])
    out_path = _safe_out_path(args.get("output_path"), ".mp3")
    raw = _http_audio(f"{_base_url()}/v1/sound-generation", payload)
    out_path.write_bytes(raw)
    return {"audio_path": str(out_path), "bytes": len(raw)}


def tool_isolate_audio(args: dict[str, Any]) -> dict[str, Any]:
    input_path_raw = str(args.get("input_path") or "").strip()
    if not input_path_raw:
        raise ValueError("input_path is required")
    src = pathlib.Path(input_path_raw).expanduser().resolve()
    if not src.is_file():
        raise FileNotFoundError(f"Audio file not found: {src}")
    body, content_type = _encode_multipart_file("audio", src)
    req = urllib.request.Request(
        f"{_base_url()}/v1/audio-isolation",
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {_api_key()}",
            "Content-Type": content_type,
            "Accept": "audio/mpeg",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=max(DEFAULT_TIMEOUT, 300.0)) as resp:
            cleaned = resp.read()
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {exc.code}: {err_body}") from exc
    out_path = _safe_out_path(args.get("output_path"), ".mp3")
    out_path.write_bytes(cleaned)
    return {"audio_path": str(out_path), "bytes": len(cleaned), "source": str(src)}


TOOLS: list[dict[str, Any]] = [
    {
        "name": "list_voices",
        "description": "List available voices from your anxforever.shop gateway (public presets and your clones).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Substring filter on voice name or ID."},
                "gender": {"type": "string", "description": "Optional gender filter (e.g. male, female)."},
                "language": {"type": "string", "description": "Optional language filter (e.g. zh, en)."},
                "model": {"type": "string", "description": "Optional target model (e.g. eleven-v3)."},
            },
        },
    },
    {
        "name": "text_to_speech",
        "description": "Generate speech MP3 via anxforever.shop (supports Chinese/English voices, eleven-v3 tags, audio_effects, and character timestamps).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "text": {"type": "string", "description": "Text to synthesize."},
                "voice": {
                    "type": "string",
                    "description": "Voice ID or name (default: fvyMHYPSW5LVgsl7bx57 / 予淮).",
                },
                "model": {
                    "type": "string",
                    "description": "Model name (default: eleven-v3; also eleven-flash-v2.5, tts-1).",
                },
                "speed": {"type": "number", "description": "Optional speech speed (0.7 - 1.2 for official)."},
                "language": {"type": "string", "description": "Optional ISO language code (e.g. zh, en)."},
                "with_timestamps": {
                    "type": "boolean",
                    "description": "When true, calls /with-timestamps and returns character alignment.",
                },
                "audio_effects": {
                    "type": "object",
                    "description": "Optional official audio_effects object (filter_preset_id, environment_id, distance, pan).",
                },
                "output_path": {"type": "string", "description": "Optional destination .mp3 path."},
            },
            "required": ["text"],
        },
    },
    {
        "name": "sound_effect",
        "description": "Generate a sound effect MP3 using ElevenLabs sound-generation via anxforever.shop.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "text": {"type": "string", "description": "Sound effect prompt (e.g. heavy rain on window)."},
                "duration_seconds": {"type": "number", "description": "Optional duration between 0.5 and 30."},
                "prompt_influence": {"type": "number", "description": "Optional prompt adherence 0.0 - 1.0."},
                "loop": {"type": "boolean", "description": "Whether the generated SFX should loop smoothly."},
                "output_path": {"type": "string", "description": "Optional destination .mp3 path."},
            },
            "required": ["text"],
        },
    },
    {
        "name": "isolate_audio",
        "description": "Remove background noise and BGM from an audio file (>= 4.6s) before voice cloning.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "input_path": {"type": "string", "description": "Path to noisy audio file."},
                "output_path": {"type": "string", "description": "Optional destination clean .mp3 path."},
            },
            "required": ["input_path"],
        },
    },
]

TOOL_HANDLERS = {
    "list_voices": tool_list_voices,
    "text_to_speech": tool_text_to_speech,
    "sound_effect": tool_sound_effect,
    "isolate_audio": tool_isolate_audio,
}


def handle_message(msg: dict[str, Any]) -> dict[str, Any] | None:
    req_id = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}

    if req_id is None:
        return None

    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": SERVER_INFO,
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}}
    if method == "tools/call":
        name = str(params.get("name") or "")
        handler = TOOL_HANDLERS.get(name)
        if handler is None:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32601, "message": f"Unknown tool: {name}"},
            }
        try:
            args = params.get("arguments") or {}
            payload = handler(args if isinstance(args, dict) else {})
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [
                        {
                            "type": "text",
                            "text": json.dumps(payload, ensure_ascii=False, indent=2),
                        }
                    ]
                },
            }
        except Exception as exc:  # noqa: BLE001
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "isError": True,
                    "content": [{"type": "text", "text": str(exc)}],
                },
            }
    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def main() -> int:
    for line in sys.stdin:
        raw = line.strip()
        if not raw:
            continue
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError as exc:
            err = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": f"Parse error: {exc}"},
            }
            sys.stdout.write(json.dumps(err) + "\n")
            sys.stdout.flush()
            continue
        if isinstance(msg, dict):
            reply = handle_message(msg)
            if reply is not None:
                sys.stdout.write(json.dumps(reply, ensure_ascii=False) + "\n")
                sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
