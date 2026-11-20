"""Private, restart-safe adapter jobs for Vibi's three-step dubbing upload."""

from __future__ import annotations

import email.message
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

MAX_SOURCE_BYTES = 64 << 20
MAX_SOURCE_DURATION_SECONDS = 9000
MAX_CHUNK_BYTES = 100 << 20
MAX_CHUNKS = 512
DEFAULT_CHUNK_BYTES = 50 << 20
UPLOAD_TTL_SECONDS = 24 * 60 * 60
MAX_CACHED_SOURCE_BYTES = 512 << 20
MAX_DUBBING_JOB_RECORDS = 8192
JOB_ID_RE = re.compile(r"^[a-f0-9]{32}$")
UPLOAD_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,128}$")
TASK_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,191}$")
LANGUAGES = frozenset(
    "af ar hy as az be bn bs bg ca ceb ny zh hr cs da nl en et fil fi fr gl ka de el gu "
    "ha he hi hu is id ga it ja jv kn kk ky ko lv ln lt lb mk ms ml mr ne no ps fa pl pt "
    "pa ro ru sr sd sk sl so es sw sv ta te th tr uk ur vi cy nn yue mi tl".split()
)
PROVIDERS = {
    "minimax": {"model": "speech-2.8-hd", "capcut_languages": None},
    "elevenlabs": {"model": "eleven_v3", "capcut_languages": None},
    "capcut": {
        "model": "capcut",
        "capcut_languages": frozenset("en zh es id pt fr de vi ja th tr it".split()),
    },
}
REDACT_RE = re.compile(r"(?i)(?:xi-api-key|authorization|api[_-]?key|password)\s*[:=]\s*[^\s,;]+|\b(?:sk-|tgb_|ats_live_)[A-Za-z0-9_-]{10,}")


class DubbingJobError(ValueError):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code


class VibiReject(DubbingJobError):
    """A parsed supplier rejection that proves a paid operation was refused."""


def safe_error(value: object, limit: int = 300) -> str:
    text = REDACT_RE.sub("[REDACTED]", str(value))
    return text[:limit]


def clean_filename(value: str) -> tuple[str, str]:
    normalized = value.replace("\\", "/").split("/")[-1]
    normalized = "".join(ch for ch in normalized if ch.isprintable() and ch not in "\x00")
    normalized = normalized.strip(". ")[:120]
    suffix = Path(normalized).suffix.lower()
    if suffix not in {".mp3", ".wav", ".aac", ".m4a", ".mp4", ".mov"}:
        raise DubbingJobError(400, "unsupported_media", "Upload an MP3, WAV, AAC, M4A, MP4 or MOV file")
    return normalized or ("source" + suffix), suffix


def validate_metadata(
    *,
    filename: str,
    content_type: str,
    source_language: str,
    target_language: str,
    provider: str,
    voice_id: str,
) -> dict:
    display_name, suffix = clean_filename(filename)
    src = source_language.strip().lower()
    dst = target_language.strip().lower()
    engine = provider.strip().lower()
    voice = voice_id.strip()
    if src not in LANGUAGES or dst not in LANGUAGES:
        raise DubbingJobError(400, "invalid_language", "Unsupported source or target language")
    config = PROVIDERS.get(engine)
    if config is None:
        raise DubbingJobError(400, "invalid_provider", "Unsupported dubbing provider")
    if config["capcut_languages"] is not None and dst not in config["capcut_languages"]:
        raise DubbingJobError(400, "unsupported_provider_language", "CapCut does not support the selected language")
    if not voice or len(voice) > 191 or any(ord(ch) < 0x20 for ch in voice):
        raise DubbingJobError(400, "invalid_voice", "A valid provider voice is required")
    mime = content_type.strip().lower().split(";", 1)[0]
    if len(mime) > 127:
        raise DubbingJobError(400, "invalid_content_type", "Invalid media type")
    return {
        "filename": display_name,
        "source_language": src,
        "target_language": dst,
        "provider": engine,
        "model_id": config["model"],
        "voice_id": voice,
        "content_type": mime,
        "source_suffix": suffix,
    }


class DubbingJobManager:
    """Own each Vibi upload in mode-0600 sidecars below a mode-0700 D: directory.

    Adapter-job IDs are opaque UUIDs. An owner-scoped New API Task is persisted
    before its first GET triggers the paid supplier submission.
    """

    def __init__(
        self,
        target,
        client,
        data_dir: str | Path,
        *,
        ffprobe: str = "ffprobe",
        queue_limit: int = 2,
        monotonic=time.monotonic,
        clock=time.time,
    ):
        self.target = target
        self.client = client
        self.directory = Path(data_dir).resolve()
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            os.chmod(self.directory, 0o700)
        except OSError:
            if os.name != "nt":
                raise
        self.ffprobe = ffprobe
        self.queue = threading.BoundedSemaphore(queue_limit)
        self.monotonic = monotonic
        self.clock = clock
        self.lock = threading.RLock()
        self.job_locks: dict[str, threading.Lock] = {}
        self.active: set[str] = set()
        self.chunks: dict[str, tuple[int, bytes]] = {}
        self.reserved_source_bytes = 0
        self.prune_expired_sources()

    def _paths(self, job_id: str) -> tuple[Path, Path]:
        if not JOB_ID_RE.fullmatch(job_id):
            raise DubbingJobError(404, "not_found", "Dubbing job not found")
        return self.directory / (job_id + ".json"), self.directory / (job_id + ".source")

    def _read(self, job_id: str) -> dict:
        state_path, _ = self._paths(job_id)
        try:
            value = json.loads(state_path.read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError, OSError) as exc:
            raise DubbingJobError(404, "not_found", "Dubbing job not found") from exc
        if value.get("id") != job_id:
            raise DubbingJobError(404, "not_found", "Dubbing job not found")
        return value

    def _write(self, value: dict) -> None:
        state_path, _ = self._paths(value["id"])
        temp_path = self.directory / (value["id"] + "." + uuid.uuid4().hex + ".tmp")
        data = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        descriptor = os.open(temp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temp_path, state_path)
            if os.name != "nt":
                os.chmod(state_path, 0o600)
                dir_fd = os.open(self.directory, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
                try:
                    os.fsync(dir_fd)
                finally:
                    os.close(dir_fd)
        finally:
            try:
                temp_path.unlink(missing_ok=True)
            except OSError:
                pass

    def prune_expired_sources(self, now: int | None = None) -> int:
        """Remove uploaded source bytes after the 24-hour retry window.

        Per-job JSON is deliberately retained: it is the accounting and
        outcome-unknown record after a paid submit, never bulk-deleted here.
        """
        timestamp = int(self.clock()) if now is None else int(now)
        expired = 0
        with self.lock:
            for state_path in self.directory.glob("*.json"):
                job_id = state_path.stem
                if not JOB_ID_RE.fullmatch(job_id) or state_path.is_symlink():
                    continue
                try:
                    state = self._read(job_id)
                    expires_at = int(state.get("expires_at") or 0)
                except (DubbingJobError, TypeError, ValueError):
                    # Corrupt task metadata may contain an ambiguous charge.
                    # Preserve it and its source for explicit reconciliation.
                    continue
                if expires_at <= 0 or expires_at > timestamp:
                    continue
                source = self._paths(job_id)[1]
                if source.is_symlink() or not source.is_file():
                    continue
                source.unlink(missing_ok=True)
                state.update(source_expired=True, source_expired_at=timestamp)
                if state.get("stage") in {"accepted", "initializing", "uploading"} and not state.get("submission_started"):
                    state.update(
                        stage="failed",
                        status="failed",
                        detail_error="The 24-hour upload window expired before dubbing started; upload the source again",
                    )
                self._write(state)
                expired += 1
        return expired

    def _source_cache_usage(self) -> tuple[int, int]:
        job_count = 0
        cached_bytes = 0
        for state_path in self.directory.glob("*.json"):
            job_id = state_path.stem
            if not JOB_ID_RE.fullmatch(job_id) or state_path.is_symlink():
                continue
            job_count += 1
            source = self._paths(job_id)[1]
            if source.is_file() and not source.is_symlink():
                cached_bytes += source.stat().st_size
        return job_count, cached_bytes

    def inspect_media(self, path: str | Path, *, source_suffix: str | None = None) -> float:
        if not shutil.which(self.ffprobe):
            raise DubbingJobError(503, "media_probe_unavailable", "Media validation is temporarily unavailable")
        probe_formats = {
            ".mp3": "mp3",
            ".wav": "wav",
            ".aac": "aac",
            ".m4a": "mov",
            ".mp4": "mov",
            ".mov": "mov",
        }
        suffix = (source_suffix or Path(path).suffix).lower()
        probe_format = probe_formats.get(suffix)
        if probe_format is None:
            raise DubbingJobError(400, "invalid_media", "Unsupported Dubbing media extension")
        args = [
            self.ffprobe,
            "-v", "error",
            "-protocol_whitelist", "file",
            # Force a permitted local-media demuxer from the validated suffix;
            # never auto-probe a playlist demuxer such as HLS from upload bytes.
            "-f", probe_format,
            "-show_entries", "format=duration,format_name:stream=codec_type",
            "-of", "json",
            str(path),
        ]
        env = {key: os.environ[key] for key in ("PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR") if key in os.environ}
        try:
            result = subprocess.run(args, capture_output=True, text=True, timeout=15, env=env, check=False)
            if result.returncode != 0 or len(result.stdout) > 16384:
                raise ValueError("unsupported or malformed media")
            info = json.loads(result.stdout)
            fields = info["format"]
            duration = float(fields["duration"])
            format_names = set(fields.get("format_name", "").split(","))
            suffix_formats = {
                ".mp3": {"mp3"},
                ".wav": {"wav"},
                ".aac": {"aac"},
                ".m4a": {"mov", "mp4", "m4a", "3gp", "3g2", "mj2"},
                ".mp4": {"mov", "mp4", "m4a", "3gp", "3g2", "mj2"},
                ".mov": {"mov", "mp4", "m4a", "3gp", "3g2", "mj2"},
            }
            allowed = suffix_formats.get(suffix, set())
            if not format_names.intersection(allowed):
                raise ValueError("uploaded media does not match its declared type")
            streams = info.get("streams")
            if not isinstance(streams, list) or not any(
                isinstance(stream, dict) and stream.get("codec_type") in {"audio", "video"}
                for stream in streams
            ):
                raise ValueError("uploaded media contains no audio or video stream")
        except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError, subprocess.TimeoutExpired) as exc:
            raise DubbingJobError(400, "invalid_media", "Unable to verify the uploaded media") from exc
        if not math.isfinite(duration) or duration <= 0 or duration > MAX_SOURCE_DURATION_SECONDS:
            raise DubbingJobError(400, "invalid_duration", "Media duration exceeds the supported 9000 second limit")
        return duration

    def submit(
        self,
        file_stream,
        *,
        file_size: int,
        filename: str,
        content_type: str,
        source_language: str,
        target_language: str,
        provider: str = "minimax",
        voice_id: str,
    ) -> dict:
        if not isinstance(file_size, int) or file_size <= 0:
            raise DubbingJobError(400, "invalid_file", "A non-empty source file is required")
        if file_size > MAX_SOURCE_BYTES:
            raise DubbingJobError(413, "file_too_large", "The site supports dubbing uploads up to 64 MiB")
        metadata = validate_metadata(
            filename=filename,
            content_type=content_type,
            source_language=source_language,
            target_language=target_language,
            provider=provider,
            voice_id=voice_id,
        )
        if not self.queue.acquire(blocking=False):
            raise DubbingJobError(429, "queue_full", "The dubbing upload queue is busy; try again shortly")
        source_capacity_reserved = False
        try:
            with self.lock:
                self.prune_expired_sources(int(self.clock()))
                job_count, cached_bytes = self._source_cache_usage()
                if (
                    job_count >= MAX_DUBBING_JOB_RECORDS
                    or cached_bytes + self.reserved_source_bytes + file_size > MAX_CACHED_SOURCE_BYTES
                ):
                    raise DubbingJobError(
                        507,
                        "source_cache_full",
                        "The private dubbing cache is full. Delete old dubbing tasks and try again.",
                    )
                self.reserved_source_bytes += file_size
                source_capacity_reserved = True
            job_id = uuid.uuid4().hex
            state_path, source_path = self._paths(job_id)
            received = 0
            fd = os.open(source_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                with os.fdopen(fd, "wb") as output:
                    while True:
                        block = file_stream.read(1 << 20)
                        if not block:
                            break
                        received += len(block)
                        if received > min(file_size, MAX_SOURCE_BYTES):
                            raise DubbingJobError(413, "file_too_large", "Source upload exceeds the allowed size")
                        output.write(block)
                    if received != file_size:
                        raise DubbingJobError(400, "invalid_file", "Upload length does not match the declared file size")
                    output.flush()
                    os.fsync(output.fileno())
                if os.name != "nt":
                    os.chmod(source_path, 0o600)
                duration = self.inspect_media(source_path, source_suffix=metadata["source_suffix"])
                now = int(self.clock())
                state = {
                    "version": 1,
                    "id": job_id,
                    "stage": "accepted",
                    "status": "pending",
                    "progress": 0,
                    "created_at": now,
                    "updated_at": now,
                    "expires_at": now + UPLOAD_TTL_SECONDS,
                    "source_bytes": received,
                    "source_duration_seconds": duration,
                    **metadata,
                    "supplier_upload_id": None,
                    "supplier_task_id": None,
                    "submission_started": False,
                    "outcome_unknown": False,
                    "chunk_size": None,
                    "chunk_count": None,
                    "uploaded_chunks": 0,
                    "credits_deducted": None,
                    "detail_error": None,
                }
                self._write(state)
                return {
                    "id": job_id,
                    "status": "pending",
                    "progress": 0,
                    "duration_seconds": duration,
                    "size_bytes": received,
                    "created_at": now,
                }
            except Exception:
                source_path.unlink(missing_ok=True)
                state_path.unlink(missing_ok=True)
                raise
        finally:
            if source_capacity_reserved:
                with self.lock:
                    self.reserved_source_bytes -= file_size
            self.queue.release()

    def _lock_for(self, job_id: str) -> threading.Lock:
        with self.lock:
            return self.job_locks.setdefault(job_id, threading.Lock())

    def start(self, job_id: str) -> bool:
        lock = self._lock_for(job_id)
        if not lock.acquire(blocking=False):
            return False
        queued = False
        started = False
        try:
            state = self._read(job_id)
            if state["stage"] not in {"accepted", "initializing", "uploading"} or state["submission_started"] or state["outcome_unknown"]:
                return False
            if int(self.clock()) > state["expires_at"]:
                self._update(
                    state,
                    stage="failed",
                    status="failed",
                    detail_error="The uploaded source expired before the dubbing request started; upload it again",
                )
                self._discard_source(job_id)
                return False
            queued = self.queue.acquire(blocking=False)
            if not queued:
                return False
            if state["stage"] == "accepted":
                state["stage"] = "initializing"
            state["updated_at"] = int(self.clock())
            self._write(state)
            thread = threading.Thread(target=self._run, args=(job_id, lock), daemon=True, name="vibi-dubbing-" + job_id[:8])
            thread.start()
            started = True
            return True
        finally:
            # The worker owns both resources only after it was started. Queue
            # pressure or a failed state write/thread launch must remain retryable.
            if not started:
                if queued:
                    self.queue.release()
                lock.release()

    def _raw(self, method: str, path: str, body: bytes | None = None, content_type: str | None = None, timeout: float = 120) -> tuple[int, bytes]:
        target = self.target
        url = target.base_url.rstrip("/") + path
        opener = self._upstream_opener()
        request = urllib.request.Request(url, data=body, method=method)
        request.add_header("xi-api-key", target.api_key)
        request.add_header("Accept", "application/json")
        request.add_header("User-Agent", "Mozilla/5.0")
        if body is not None and content_type:
            request.add_header("Content-Type", content_type)
        try:
            with opener.open(request, timeout=timeout) as response:
                return response.status, response.read(1 << 20)
        except urllib.error.HTTPError as error:
            # POST endpoints are not redirected. Redirect destinations must
            # never receive the supplier credential header.
            return error.code, error.read(1 << 20)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise RuntimeError(type(exc).__name__ + ": supplier connection failed") from exc

    def _upstream_opener(self):
        if hasattr(self, "opener"):
            return self.opener
        handlers = [
            handler
            for handler in self.client.opener.handlers
            if not isinstance(handler, urllib.request.HTTPRedirectHandler)
        ]

        class RejectRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, new_url):
                return None

        self.opener = urllib.request.build_opener(*handlers, RejectRedirect())
        return self.opener

    @staticmethod
    def _decode_json(status: int, body: bytes) -> dict:
        try:
            payload = json.loads(body)
        except (ValueError, UnicodeDecodeError) as exc:
            raise RuntimeError("supplier returned invalid JSON") from exc
        if not isinstance(payload, dict):
            raise RuntimeError("supplier returned an invalid JSON object")
        return payload

    @classmethod
    def _checked_json(cls, status: int, body: bytes) -> dict:
        payload = cls._decode_json(status, body)
        if 200 <= status < 300:
            return payload
        message = payload.get("error")
        if not isinstance(message, str):
            message = payload.get("message")
        if not isinstance(message, str):
            message = "supplier rejected the upload"
        raise VibiReject(status, "supplier_rejected", safe_error(message))

    def _update(self, state: dict, **updates) -> dict:
        state.update(updates)
        state["updated_at"] = int(self.clock())
        self._write(state)
        return state

    def _run(self, job_id: str, lock: threading.Lock) -> None:
        try:
            self._run_locked(job_id)
        except VibiReject as exc:
            try:
                state = self._read(job_id)
                self._update(
                    state,
                    stage="failed",
                    outcome_unknown=False,
                    status="failed",
                    detail_error=safe_error(exc),
                )
                self._discard_source(job_id)
            except Exception:
                pass
        except BaseException as exc:
            try:
                state = self._read(job_id)
                if state["submission_started"]:
                    self._update(
                        state,
                        stage="outcome_unknown",
                        outcome_unknown=True,
                        status="processing",
                        detail_error="Dubbing submission outcome could not be confirmed; support must reconcile it before retrying",
                    )
                else:
                    self._update(
                        state,
                        stage="failed",
                        status="failed",
                        detail_error=safe_error(exc),
                    )
                    self._discard_source(job_id)
            except Exception:
                pass
        finally:
            lock.release()
            self.queue.release()

    def _run_locked(self, job_id: str) -> None:
        state = self._read(job_id)
        if state["stage"] not in {"accepted", "initializing", "uploading"} or state["submission_started"]:
            return
        if state["stage"] in {"accepted", "initializing"}:
            status, body = self._raw("POST", "/v1/aidubbing/upload/init", timeout=60)
            session = self._checked_json(status, body)
            upload_id = session.get("upload_id")
            chunk_size = session.get("chunk_size")
            if not isinstance(upload_id, str) or not UPLOAD_ID_RE.fullmatch(upload_id):
                raise RuntimeError("supplier returned an invalid upload session")
            if not isinstance(chunk_size, int) or isinstance(chunk_size, bool) or not 1 <= chunk_size <= MAX_CHUNK_BYTES:
                raise RuntimeError("supplier returned an invalid chunk size")
            chunks = math.ceil(state["source_bytes"] / chunk_size)
            if not 1 <= chunks <= MAX_CHUNKS:
                raise RuntimeError("supplier chunk count exceeds the supported limit")
            state = self._update(
                state,
                stage="uploading",
                supplier_upload_id=upload_id,
                chunk_size=chunk_size,
                chunk_count=chunks,
                status="processing",
                progress=3,
            )
        else:
            upload_id = state.get("supplier_upload_id")
            chunk_size = state.get("chunk_size")
            chunks = state.get("chunk_count")
            if (
                not isinstance(upload_id, str)
                or not UPLOAD_ID_RE.fullmatch(upload_id)
                or not isinstance(chunk_size, int)
                or isinstance(chunk_size, bool)
                or not isinstance(chunks, int)
                or isinstance(chunks, bool)
                or not 1 <= chunk_size <= MAX_CHUNK_BYTES
                or not 1 <= chunks <= MAX_CHUNKS
                or not 0 <= state["uploaded_chunks"] <= chunks
                or not self._paths(job_id)[1].is_file()
            ):
                raise RuntimeError("the upload session cannot be safely resumed")
        source_path = self._paths(job_id)[1]
        with source_path.open("rb") as source:
            while state["uploaded_chunks"] < chunks:
                index = state["uploaded_chunks"]
                source.seek(index * chunk_size)
                payload = source.read(chunk_size)
                if not payload:
                    raise RuntimeError("source file was truncated during upload")
                fields = {
                    "upload_id": upload_id,
                    "index": str(index),
                    "chunk": payload,
                }
                self._upload_chunk(upload_id, index, fields)
                state = self._update(
                    state,
                    uploaded_chunks=index + 1,
                    progress=3 + int(87 * (index + 1) / chunks),
                )

        # Never replay the paid completion POST after an ambiguous network result.
        state = self._update(state, stage="submission_started", submission_started=True, progress=92)
        metadata = {key: state[key] for key in ("source_language", "target_language", "provider", "voice_id")}
        metadata["filename"] = self._supplier_filename(state)
        metadata["content_type"] = state["content_type"]
        metadata["upload_id"] = upload_id
        metadata["total_chunks"] = chunks
        content_type, encoded = self._multipart(metadata, "complete")
        try:
            status, body = self._raw(
                "POST",
                "/v1/aidubbing/upload/complete",
                encoded,
                content_type,
                timeout=180,
            )
        except Exception:
            self._update(state, stage="outcome_unknown", outcome_unknown=True, status="processing", progress=92)
            return
        if 400 <= status < 500 and status not in (408, 425, 429):
            payload = self._decode_json(status, body)
            message = payload.get("error")
            if not isinstance(message, str):
                message = "supplier rejected the dubbing request"
            raise VibiReject(status, "supplier_rejected", safe_error(message))
        if not 200 <= status < 300:
            raise RuntimeError("supplier response did not confirm whether dubbing was charged")
        payload = self._decode_json(status, body)
        task_id = payload.get("task_id")
        if not isinstance(task_id, str) or not TASK_ID_RE.fullmatch(task_id):
            self._update(state, stage="outcome_unknown", outcome_unknown=True, status="processing", progress=92)
            return
        self._update(state, stage="submitted", supplier_task_id=task_id, status="processing", progress=95)

    def _upload_chunk(self, upload_id: str, index: int, fields: dict) -> None:
        # Vibi explicitly documents re-posting the same zero-based chunk index
        # as the safe retry unit. Do not let an ambiguous response advance the
        # durable index or resend a different chunk over it.
        retryable_statuses = {429, 500, 502, 503, 504}
        last_error = None
        for attempt in range(3):
            try:
                content_type, encoded = self._multipart(fields, "chunk")
                status, body = self._raw(
                    "POST",
                    "/v1/aidubbing/upload/chunk",
                    encoded,
                    content_type,
                    timeout=180,
                )
            except RuntimeError as exc:
                last_error = exc
            else:
                if 200 <= status < 300:
                    self._decode_json(status, body)
                    return
                try:
                    self._checked_json(status, body)
                except VibiReject as exc:
                    if exc.status not in retryable_statuses:
                        raise
                    last_error = exc
            if attempt < 2:
                time.sleep(0.25 * (attempt + 1))
        raise RuntimeError("Vibi did not confirm upload chunk %d after safe retries" % index) from last_error

    @staticmethod
    def _supplier_filename(state: dict) -> str:
        return "newapi-" + state["id"] + state["source_suffix"]

    @staticmethod
    def _multipart(fields: dict, boundary_suffix: str) -> tuple[str, bytes]:
        boundary = "----newapi-vibi-" + uuid.uuid4().hex + "-" + boundary_suffix
        pieces = []
        for name, value in fields.items():
            pieces.append(f"--{boundary}\r\n".encode())
            if name == "chunk":
                pieces.append(
                    b'Content-Disposition: form-data; name="chunk"; filename="part.bin"\r\n'
                    b"Content-Type: application/octet-stream\r\n\r\n"
                )
                pieces.append(value)
                pieces.append(b"\r\n")
            else:
                pieces.append(
                    f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode()
                )
                pieces.append(str(value).encode("utf-8"))
                pieces.append(b"\r\n")
        pieces.append(f"--{boundary}--\r\n".encode())
        return f"multipart/form-data; boundary={boundary}", b"".join(pieces)

    def _supplier_task(self, state: dict) -> dict:
        task_id = state.get("supplier_task_id")
        if not isinstance(task_id, str) or not TASK_ID_RE.fullmatch(task_id):
            raise DubbingJobError(404, "not_found", "Dubbing job not found")
        status, body = self._raw(
            "GET",
            "/v1/aidubbing/history/" + urllib.parse.quote(task_id, safe=""),
            timeout=30,
        )
        return self._decode_json(status, body)

    def _public_detail(self, state: dict, task: dict | None = None) -> dict:
        output = {
            "id": state["id"],
            "filename": state["filename"],
            "status": state["status"],
            "progress": state["progress"],
            "source_lang": state["source_language"],
            "target_lang": state["target_language"],
            "provider": state["provider"],
            "model_id": state["model_id"],
            "voice_id": state["voice_id"],
            "audio_duration_secs": state["source_duration_seconds"],
            "credits_deducted": state.get("credits_deducted"),
            "detail_error": state.get("detail_error"),
            "created_at": state["created_at"],
            "updated_at": state["updated_at"],
            "outcome_unknown": bool(state.get("outcome_unknown")),
        }
        if task:
            result = task.get("result") if isinstance(task.get("result"), dict) else {}
            output["status"] = self._map_status(task.get("status"))
            output["progress"] = max(0, min(100, int(task.get("progress") or 0)))
            output["credits_deducted"] = task.get("credits_deducted")
            output["detail_error"] = safe_error(task.get("detail_error") or task.get("error")) if task.get("detail_error") or task.get("error") else None
            state["status"] = output["status"]
            state["progress"] = output["progress"]
            state["credits_deducted"] = output["credits_deducted"]
            state["detail_error"] = output["detail_error"]
            state["updated_at"] = int(self.clock())
            self._write(state)
            for name, key in (("audio", "audio_url"), ("srt", "srt_url")):
                raw_url = result.get(key)
                if isinstance(raw_url, str) and raw_url and self._is_trusted_url(raw_url):
                    output.setdefault("result", {})[key] = "/v1/voice-jobs/dubbing/" + state["id"] + "/" + name
        return output

    @staticmethod
    def _map_status(status: object) -> str:
        text = str(status or "").lower()
        if text in {"completed", "success", "succeeded", "done"}:
            return "completed"
        if text in {"failed", "failure", "error"}:
            return "failed"
        return "processing"

    def _is_trusted_url(self, value: str) -> bool:
        parsed = urllib.parse.urlsplit(value)
        base = urllib.parse.urlsplit(self.target.base_url)
        default_port = {"http": 80, "https": 443}
        return (
            parsed.scheme == base.scheme
            and parsed.hostname == base.hostname
            and (parsed.port or default_port.get(parsed.scheme)) == (base.port or default_port.get(base.scheme))
            and not parsed.username
            and not parsed.password
            and not parsed.fragment
        )

    def _discard_source(self, job_id: str) -> None:
        source = self._paths(job_id)[1]
        source.unlink(missing_ok=True)

    def get(self, job_id: str, *, trigger: bool = True) -> dict:
        state = self._read(job_id)
        if (
            trigger
            and state.get("submission_started")
            and not state.get("supplier_task_id")
            and not state.get("outcome_unknown")
            and state["status"] not in {"completed", "failed"}
        ):
            # A running worker owns this lock while awaiting completion. After
            # a restart no worker remains, and the durable marker is ambiguous.
            lock = self._lock_for(job_id)
            if lock.acquire(blocking=False):
                try:
                    state = self._read(job_id)
                    if (
                        state.get("submission_started")
                        and not state.get("supplier_task_id")
                        and not state.get("outcome_unknown")
                        and state["status"] not in {"completed", "failed"}
                    ):
                        self._update(
                            state,
                            stage="outcome_unknown",
                            outcome_unknown=True,
                            status="processing",
                            detail_error="Dubbing submission outcome could not be confirmed; support must reconcile it before retrying",
                        )
                finally:
                    lock.release()
        if trigger and state["stage"] in {"accepted", "initializing", "uploading"}:
            self.start(job_id)
            state = self._read(job_id)
        if state.get("supplier_task_id"):
            try:
                task = self._supplier_task(state)
            except (RuntimeError, OSError, urllib.error.URLError):
                return self._public_detail(state)
            return self._public_detail(state, task)
        return self._public_detail(state)

    def file(self, job_id: str, name: str) -> tuple[str, bytes]:
        if name not in {"audio", "srt"}:
            raise DubbingJobError(404, "not_found", "Dubbing file not found")
        state = self._read(job_id)
        if state["status"] != "completed":
            raise DubbingJobError(409, "not_ready", "Dubbing file is not ready")
        task = self._supplier_task(state)
        result = task.get("result") if isinstance(task.get("result"), dict) else {}
        field = "audio_url" if name == "audio" else "srt_url"
        url = result.get(field)
        if not isinstance(url, str) or not self._is_trusted_url(url):
            raise DubbingJobError(404, "not_found", "Dubbing file is unavailable")
        limit = 64 << 20
        content_type, data = self.client.fetch_file(url, limit)
        if not data or len(data) > limit:
            raise DubbingJobError(413, "file_too_large", "Dubbing result exceeds the supported 64 MiB limit")
        if name == "audio" and not (content_type.startswith("audio/") or content_type.startswith("video/mp4") or content_type.startswith("application/mp4")):
            raise DubbingJobError(502, "invalid_media", "Upstream dubbing result had an unexpected media type")
        if name == "srt" and "text/" not in content_type and "application/octet-stream" not in content_type and "application/x-subrip" not in content_type and "application/srt" not in content_type:
            raise DubbingJobError(502, "invalid_media", "Upstream subtitle had an unexpected media type")
        return content_type, data

    def delete(self, job_id: str) -> None:
        state = self._read(job_id)
        if state["status"] not in {"completed", "failed"} or state.get("outcome_unknown"):
            raise DubbingJobError(409, "not_terminal", "Only a confirmed completed or failed job can be deleted")
        supplier_task_id = state.get("supplier_task_id")
        if supplier_task_id:
            if not TASK_ID_RE.fullmatch(supplier_task_id):
                raise DubbingJobError(500, "state_corrupt", "Dubbing job state is invalid")
            status, _ = self._raw(
                "DELETE",
                "/v1/aidubbing/history/" + urllib.parse.quote(supplier_task_id, safe=""),
                timeout=30,
            )
            if status == 404:
                pass
            elif not 200 <= status < 300:
                raise DubbingJobError(502, "upstream_delete_failed", "Vibi refused to delete this dubbing task")
        state_path, source_path = self._paths(job_id)
        source_path.unlink(missing_ok=True)
        state_path.unlink(missing_ok=True)

    def retry(self, job_id: str) -> dict:
        origin = self._read(job_id)
        if origin["status"] not in {"completed", "failed"} or origin.get("outcome_unknown"):
            raise DubbingJobError(409, "not_retryable", "Only a confirmed completed or failed task can be retried")
        if int(self.clock()) > origin["expires_at"] or origin.get("source_expired"):
            raise DubbingJobError(410, "source_expired", "The source upload expired; upload it again to create a new dubbing task")
        if origin.get("submission_started") and not origin.get("supplier_task_id"):
            raise DubbingJobError(409, "outcome_unknown", "The supplier job is still being reconciled; do not submit it again yet")
        _, source = self._paths(job_id)
        try:
            with source.open("rb") as file_stream:
                result = self.submit(
                    file_stream,
                    file_size=origin["source_bytes"],
                    filename=origin["filename"],
                    content_type=origin["content_type"],
                    source_language=origin["source_language"],
                    target_language=origin["target_language"],
                    provider=origin["provider"],
                    voice_id=origin["voice_id"],
                )
        except FileNotFoundError as exc:
            raise DubbingJobError(410, "source_expired", "The source upload expired; upload it again to create a new dubbing task") from exc
        retry = self._read(result["id"])
        self._update(retry, retry_of=job_id)
        return {**result, "retry_of": job_id}
