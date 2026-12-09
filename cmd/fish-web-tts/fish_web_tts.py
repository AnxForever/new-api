#!/usr/bin/env python3
"""Fish Audio web-credit TTS adapter for New API.

The adapter intentionally treats every upstream synthesis POST as a paid,
non-idempotent operation. Transport errors and 5xx responses are never
replayed: the upstream may already have charged the web-credit balance.

Stability features:
  * bounded concurrency with a short admission queue
  * per-key single-flight so identical concurrent requests are charged once
  * stable idempotency keys and task-header recovery for paid submissions
  * byte-bounded memory cache plus an optional persistent disk cache
  * circuit breaker for transport, auth, quota and rate-limit failures
  * separate liveness/readiness probes and Prometheus metrics
  * strict request/response limits and optional service-to-service auth
  * graceful SIGTERM draining that never abandons an active paid request

Only the Python standard library is used.

Set FISH_WEB_TOKEN to a Fish web-session bearer token and FISH_TEAM to the
workspace/team id. FISH_TOKEN remains a fallback for compatibility, but a Fish
API key is not necessarily accepted by the web /task endpoint.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import hmac
import http.client
import ipaddress
import json
import logging
import math
import os
import re
import signal
import socket
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

LOG = logging.getLogger("fish-web-tts")

DEFAULT_VOICE = "7f92f8afb8ec43bf81429cc1c9199cb1"
DEFAULT_BACKEND = "drama-3"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
HEX_ID_RE = re.compile(r"^[0-9a-f]{32}$")

MODEL_BACKENDS = {
    "drama-3": "drama-3",
    "fish-audio/drama-3": "drama-3",
    "fish-web-tts": "drama-3",
    "tts-1": "drama-3",
    "tts-1-hd": "drama-3",
    "gpt-4o-mini-tts": "drama-3",
    "s3-pro": "s3-pro",
    "fish-audio/s3-pro": "s3-pro",
    "s2.1-pro": "s2.1-pro",
    "fish-audio/s2.1-pro": "s2.1-pro",
    "s2-pro": "s2-pro",
    "fish-audio/s2-pro": "s2-pro",
    "s1": "s1",
    "fish-audio/s1": "s1",
}
MODEL_IDS = ["fish-web-tts", "drama-3", "s3-pro", "s2.1-pro", "s2-pro", "s1"]

VOICE_ALIASES = {
    "default": DEFAULT_VOICE,
    "ad-jie": DEFAULT_VOICE,
    "ad学姐": DEFAULT_VOICE,
    "alloy": DEFAULT_VOICE,
    "echo": DEFAULT_VOICE,
    "nova": DEFAULT_VOICE,
    "onyx": DEFAULT_VOICE,
    "fable": DEFAULT_VOICE,
    "shimmer": DEFAULT_VOICE,
    "wangye": "a1cbac6e954b4d5cab4023bd03475b68",
    "王也": "a1cbac6e954b4d5cab4023bd03475b68",
    "qing-uncle": "32a857940bdf43d1b90e20244bf02a73",
    "青叔": "32a857940bdf43d1b90e20244bf02a73",
    "dingzhen": "54a5170264694bfc8e9ad98df7bd89c3",
    "丁真": "54a5170264694bfc8e9ad98df7bd89c3",
    "sweet": "e752df7d20cd4576af9a207520349a33",
    "甜美女主播": "e752df7d20cd4576af9a207520349a33",
    "gentle": "faccba1a8ac54016bcfc02761285e67f",
    "温柔动听女声": "faccba1a8ac54016bcfc02761285e67f",
    "clone": "d34e9fc49df146f5aaf9c23c87d7b15b",
    "小辣椒克隆-01": "d34e9fc49df146f5aaf9c23c87d7b15b",
}


def env_str(name: str, default: str = "") -> str:
    value = os.environ.get(name)
    return default if value is None else value.strip()


def env_int(name: str, default: int, minimum: int = 0) -> int:
    try:
        value = int(env_str(name, str(default)))
    except ValueError:
        return default
    return max(minimum, value)


def env_float(name: str, default: float, minimum: float = 0.0) -> float:
    try:
        value = float(env_str(name, str(default)))
    except ValueError:
        return default
    if not math.isfinite(value):
        return default
    return max(minimum, value)


def env_bool(name: str, default: bool = False) -> bool:
    raw = env_str(name, "1" if default else "0").lower()
    return raw in ("1", "true", "yes", "on")


def redact_proxy(proxy: str) -> str:
    if not proxy:
        return "-"
    try:
        parts = urllib.parse.urlsplit(proxy)
        host = parts.hostname or ""
        if parts.port:
            host += f":{parts.port}"
        if parts.username:
            host = "***@" + host
        return f"{parts.scheme}://{host}"
    except (ValueError, TypeError):
        return "***"


@dataclass(frozen=True)
class Config:
    api_base: str
    token: str
    team: str
    default_voice: str
    default_backend: str
    proxies: tuple[str, ...]
    listen: str
    port: int
    concurrency: int
    queue_timeout: float
    upstream_timeout: float
    health_timeout: float
    health_success_ttl: float
    health_failure_ttl: float
    get_retries: int
    max_text_chars: int
    max_request_bytes: int
    max_audio_bytes: int
    cache_ttl: float
    memory_cache_bytes: int
    disk_cache_bytes: int
    cache_dir: Path | None
    circuit_failures: int
    circuit_cooldown: float
    auth_cooldown: float
    quota_cooldown: float
    credits_per_char: float
    credit_reserve: int
    service_token: str
    allow_unknown_model: bool
    shutdown_timeout: float
    log_level: str

    @classmethod
    def from_env(cls) -> Config:
        api_base = env_str("FISH_API_BASE", "https://api.fish.audio").rstrip("/")
        if not api_base.startswith(("http://", "https://")):
            raise ValueError("FISH_API_BASE must be an http(s) URL")
        proxies = tuple(
            item.strip()
            for item in env_str("FISH_PROXY", "").split(",")
            if item.strip()
        )
        cache_dir_raw = env_str("FISH_CACHE_DIR", "/var/cache/fish-web-tts")
        cache_dir = Path(cache_dir_raw) if cache_dir_raw else None
        return cls(
            api_base=api_base,
            token=env_str("FISH_WEB_TOKEN") or env_str("FISH_TOKEN"),
            team=env_str("FISH_TEAM"),
            default_voice=env_str("FISH_VOICE", DEFAULT_VOICE),
            default_backend=env_str("FISH_BACKEND", DEFAULT_BACKEND),
            proxies=proxies,
            listen=env_str("FISH_LISTEN", "127.0.0.1"),
            port=env_int("FISH_PORT", 8321, 1),
            concurrency=env_int("FISH_CONCURRENCY", 4, 1),
            queue_timeout=env_float("FISH_QUEUE_TIMEOUT", 10, 0.1),
            upstream_timeout=env_float("FISH_UPSTREAM_TIMEOUT", 180, 5),
            health_timeout=env_float("FISH_HEALTH_TIMEOUT", 10, 1),
            health_success_ttl=env_float("FISH_HEALTH_SUCCESS_TTL", 60, 1),
            health_failure_ttl=env_float("FISH_HEALTH_FAILURE_TTL", 10, 1),
            get_retries=env_int("FISH_GET_RETRIES", 2, 0),
            max_text_chars=env_int("FISH_MAX_TEXT_CHARS", 15000, 1),
            max_request_bytes=env_int("FISH_MAX_REQUEST_BYTES", 1024 * 1024, 1024),
            max_audio_bytes=env_int("FISH_MAX_AUDIO_BYTES", 32 * 1024 * 1024, 1024),
            cache_ttl=env_float("FISH_CACHE_TTL", 7 * 24 * 3600, 60),
            memory_cache_bytes=env_int("FISH_MEMORY_CACHE_MAX_BYTES", 64 * 1024 * 1024, 0),
            disk_cache_bytes=env_int("FISH_DISK_CACHE_MAX_BYTES", 512 * 1024 * 1024, 0),
            cache_dir=cache_dir,
            circuit_failures=env_int("FISH_CIRCUIT_FAILURES", 3, 1),
            circuit_cooldown=env_float("FISH_CIRCUIT_COOLDOWN", 30, 1),
            auth_cooldown=env_float("FISH_AUTH_COOLDOWN", 300, 1),
            quota_cooldown=env_float("FISH_QUOTA_COOLDOWN", 60, 1),
            credits_per_char=env_float("FISH_CREDITS_PER_CHAR", 3, 0.01),
            credit_reserve=env_int("FISH_CREDIT_RESERVE", 0, 0),
            service_token=env_str("FISH_SERVICE_TOKEN"),
            allow_unknown_model=env_bool("FISH_ALLOW_UNKNOWN_MODEL", False),
            shutdown_timeout=env_float("FISH_SHUTDOWN_TIMEOUT", 25, 1),
            log_level=env_str("FISH_LOG_LEVEL", "INFO").upper(),
        )


def validate_config(cfg: Config) -> None:
    if not cfg.token or not cfg.team:
        raise ValueError("FISH_WEB_TOKEN (or FISH_TOKEN) and FISH_TEAM are required")
    try:
        loopback = ipaddress.ip_address(cfg.listen).is_loopback
    except ValueError:
        loopback = cfg.listen.lower() == "localhost"
    if not loopback and not cfg.service_token:
        raise ValueError("FISH_SERVICE_TOKEN is required for a non-loopback listener")
    upstream = urllib.parse.urlsplit(cfg.api_base)
    if upstream.scheme == "http":
        try:
            local = ipaddress.ip_address(upstream.hostname or "").is_loopback
        except ValueError:
            local = (upstream.hostname or "").lower() == "localhost"
        if not local:
            raise ValueError("a non-loopback FISH_API_BASE must use HTTPS")


class AdapterError(Exception):
    def __init__(
        self,
        message: str,
        status: int = 502,
        code: str = "provider_error",
        retry_after: float | None = None,
        submit_unknown: bool = False,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.retry_after = retry_after
        self.submit_unknown = submit_unknown

    def payload(self) -> dict[str, Any]:
        return {
            "error": {
                "message": self.message,
                "type": self.code,
                "param": None,
                "code": self.code,
                "metadata": {
                    "provider_name": "fish-audio-web",
                    "submit_unknown": self.submit_unknown,
                },
            }
        }


class InputError(AdapterError):
    def __init__(self, message: str, status: int = 400, code: str = "invalid_request_error") -> None:
        super().__init__(message, status=status, code=code)


class BusyError(AdapterError):
    def __init__(self, message: str, status: int = 429, retry_after: float = 1) -> None:
        super().__init__(message, status=status, code="rate_limit_error", retry_after=retry_after)


class CircuitOpenError(AdapterError):
    def __init__(self, retry_after: float) -> None:
        super().__init__(
            "upstream circuit is open; request rejected before submission",
            status=503,
            code="circuit_open",
            retry_after=max(1, int(retry_after)),
        )


class TransportError(Exception):
    pass


class UpstreamError(AdapterError):
    def __init__(self, message: str, status: int = 502, submit_unknown: bool = False) -> None:
        super().__init__(message, status=status, code="provider_error", submit_unknown=submit_unknown)


@dataclass
class HTTPResult:
    status: int
    body: bytes
    headers: dict[str, str]
    elapsed: float
    too_large: bool = False


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class _DeadlineConnection:
    def __init__(
        self, host: str, deadline: float, resolver_slots: threading.Semaphore, **kwargs: Any
    ) -> None:
        super().__init__(host, **kwargs)
        self.deadline = deadline
        self.resolver_slots = resolver_slots
        self._deadline_timer: threading.Timer | None = None
        self._deadline_socket: socket.socket | None = None
        self._create_connection = self._create_connection_with_deadline

    def _remaining(self) -> float:
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("upstream deadline exceeded")
        return remaining

    def _start_deadline(self) -> None:
        self._deadline_timer = threading.Timer(self._remaining(), self._expire)
        self._deadline_timer.daemon = True
        self._deadline_timer.start()

    def _resolve(self, host: str, port: int) -> list[Any]:
        remaining = self._remaining()
        if not self.resolver_slots.acquire(timeout=remaining):
            raise TimeoutError("upstream DNS deadline exceeded")
        done = threading.Event()
        outcome: list[tuple[bool, Any]] = []

        def resolve() -> None:
            try:
                outcome.append((True, socket.getaddrinfo(host, port, 0, socket.SOCK_STREAM)))
            except Exception as exc:
                outcome.append((False, exc))
            finally:
                self.resolver_slots.release()
                done.set()

        thread = threading.Thread(target=resolve, name="fish-dns", daemon=True)
        try:
            thread.start()
        except Exception:
            self.resolver_slots.release()
            raise
        if not done.wait(self._remaining()):
            raise TimeoutError("upstream DNS deadline exceeded")
        ok, value = outcome[0]
        if not ok:
            raise value
        return value

    def _create_connection_with_deadline(
        self, address: tuple[str, int], timeout: float | None, source_address: Any
    ) -> socket.socket:
        host, port = address
        last_error: OSError | None = None
        for family, socktype, proto, _canonname, sockaddr in self._resolve(host, port):
            remaining = self._remaining()
            sock = socket.socket(family, socktype, proto)
            self._deadline_socket = sock
            try:
                if source_address:
                    sock.bind(source_address)
                sock.settimeout(min(timeout or remaining, remaining))
                sock.connect(sockaddr)
                return sock
            except OSError as exc:
                last_error = exc
                sock.close()
                self._deadline_socket = None
                self._remaining()
        raise last_error or OSError("upstream connection failed")

    def _expire(self) -> None:
        sock = self._deadline_socket
        if sock is not None:
            with contextlib.suppress(OSError):
                sock.shutdown(socket.SHUT_RDWR)

    def cancel_deadline(self) -> None:
        if self._deadline_timer is not None:
            self._deadline_timer.cancel()
            self._deadline_timer = None
        self._deadline_socket = None

    def close(self) -> None:
        super().close()


class DeadlineHTTPConnection(_DeadlineConnection, http.client.HTTPConnection):
    def connect(self) -> None:
        self._start_deadline()
        try:
            http.client.HTTPConnection.connect(self)
            self._remaining()
        except Exception:
            self.close()
            raise


class DeadlineHTTPSConnection(_DeadlineConnection, http.client.HTTPSConnection):
    def connect(self) -> None:
        self._start_deadline()
        try:
            http.client.HTTPConnection.connect(self)
            self.sock = self._context.wrap_socket(
                self.sock, server_hostname=self._tunnel_host or self.host, do_handshake_on_connect=False
            )
            self._deadline_socket = self.sock
            self.sock.do_handshake()
            self._remaining()
        except Exception:
            self.close()
            raise


class _DeadlineHTTPHandler(urllib.request.HTTPHandler):
    def __init__(self, factory: Any) -> None:
        super().__init__()
        self.factory = factory

    def http_open(self, req):
        return self.do_open(self.factory, req)


class _DeadlineHTTPSHandler(urllib.request.HTTPSHandler):
    def __init__(self, factory: Any) -> None:
        super().__init__()
        self.factory = factory

    def https_open(self, req):
        return self.do_open(self.factory, req)


class UpstreamClient:
    def __init__(self, cfg: Config) -> None:
        self.cfg = cfg
        self._proxy_lock = threading.Lock()
        self._proxy_cursor = 0
        self._resolver_slots = threading.BoundedSemaphore(max(4, cfg.concurrency + 2))

    def _next_proxy(self) -> str:
        if not self.cfg.proxies:
            return ""
        with self._proxy_lock:
            proxy = self.cfg.proxies[self._proxy_cursor % len(self.cfg.proxies)]
            self._proxy_cursor += 1
            return proxy

    def _opener(
        self, proxy: str, deadline: float, connections: list[Any]
    ) -> urllib.request.OpenerDirector:
        def factory(connection_type: Any) -> Any:
            def create(host: str, **kwargs: Any) -> Any:
                connection = connection_type(
                    host, deadline=deadline, resolver_slots=self._resolver_slots, **kwargs
                )
                connections.append(connection)
                return connection
            return create

        handlers: list[Any] = [
            NoRedirect(),
            _DeadlineHTTPHandler(factory(DeadlineHTTPConnection)),
            _DeadlineHTTPSHandler(factory(DeadlineHTTPSConnection)),
        ]
        if proxy:
            handlers.append(
                urllib.request.ProxyHandler({"http": proxy, "https": proxy})
            )
        else:
            handlers.append(urllib.request.ProxyHandler({}))
        return urllib.request.build_opener(*handlers)

    def request(
        self,
        method: str,
        path: str,
        data: bytes | None = None,
        timeout: float | None = None,
        max_bytes: int | None = None,
        headers: dict[str, str] | None = None,
        deadline: float | None = None,
    ) -> HTTPResult:
        limit = max_bytes or self.cfg.max_audio_bytes
        budget = timeout if timeout is not None else self.cfg.upstream_timeout
        deadline = deadline if deadline is not None else time.monotonic() + budget
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TransportError("upstream deadline exceeded")
        url = path if path.startswith(("http://", "https://")) else self.cfg.api_base + path
        request_headers = {"User-Agent": USER_AGENT, "Accept": "*/*"}
        if headers:
            request_headers.update(headers)
        target = urllib.parse.urlsplit(url)
        api_target = urllib.parse.urlsplit(self.cfg.api_base)
        if (target.scheme, target.netloc) == (api_target.scheme, api_target.netloc):
            request_headers.update({
                "Authorization": f"Bearer {self.cfg.token}",
                "x-team-id": self.cfg.team,
                "x-workspace-id": self.cfg.team,
                "Origin": "https://fish.audio",
                "Referer": "https://fish.audio/",
            })
        if data is not None:
            request_headers["Content-Type"] = "application/json"
        req = urllib.request.Request(
            url,
            data=data,
            headers=request_headers,
            method=method,
        )
        proxy = self._next_proxy()
        started = time.monotonic()
        connections: list[Any] = []
        try:
            opener = self._opener(proxy, deadline, connections)
            with opener.open(req, timeout=min(budget, max(0.001, deadline - time.monotonic()))) as resp:
                payload = resp.read(limit + 1)
                if time.monotonic() >= deadline:
                    raise TransportError("upstream deadline exceeded")
                return HTTPResult(
                    status=resp.status,
                    body=payload[:limit],
                    headers={k.lower(): v for k, v in resp.headers.items()},
                    elapsed=time.monotonic() - started,
                    too_large=len(payload) > limit,
                )
        except urllib.error.HTTPError as exc:
            try:
                payload = exc.read(limit + 1)
                if time.monotonic() >= deadline:
                    raise TransportError("upstream deadline exceeded")
                return HTTPResult(
                    status=exc.code,
                    body=payload[:limit],
                    headers={k.lower(): v for k, v in (exc.headers or {}).items()},
                    elapsed=time.monotonic() - started,
                    too_large=len(payload) > limit,
                )
            finally:
                exc.close()
        except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException) as exc:
            raise TransportError(f"{type(exc).__name__}: {exc}") from exc
        finally:
            for connection in connections:
                connection.cancel_deadline()
                connection.close()

    def get_with_retry(
        self,
        path: str,
        timeout: float,
        max_bytes: int,
        retries: int,
        deadline: float | None = None,
    ) -> HTTPResult:
        deadline = deadline if deadline is not None else time.monotonic() + timeout
        last: TransportError | None = None
        for attempt in range(retries + 1):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                return self.request(
                    "GET", path, timeout=min(timeout, remaining),
                    max_bytes=max_bytes, deadline=deadline,
                )
            except TransportError as exc:
                last = exc
                if attempt < retries:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    time.sleep(min(0.5 * (2 ** attempt), 2.0, remaining))
        raise last or TransportError("upstream deadline exceeded")


class CircuitBreaker:
    def __init__(
        self,
        failures: int,
        cooldown: float,
        auth_cooldown: float,
        quota_cooldown: float,
    ) -> None:
        self.failures = failures
        self.cooldown = cooldown
        self.auth_cooldown = auth_cooldown
        self.quota_cooldown = quota_cooldown
        self._lock = threading.Lock()
        self._failure_count = 0
        self._opened_until = 0.0
        self._half_open = False
        self._half_open_busy = False

    def check(self) -> None:
        with self._lock:
            now = time.monotonic()
            if self._opened_until > now:
                raise CircuitOpenError(self._opened_until - now)
            if self._opened_until and now >= self._opened_until:
                self._opened_until = 0.0
                self._failure_count = 0
                self._half_open = True
                self._half_open_busy = False
            if self._half_open:
                if self._half_open_busy:
                    raise CircuitOpenError(1)
                self._half_open_busy = True

    def success(self) -> None:
        with self._lock:
            self._failure_count = 0
            self._opened_until = 0.0
            self._half_open = False
            self._half_open_busy = False

    def failure(self, status: int = 0, retry_after: float | None = None) -> None:
        if status in (400, 404, 413, 415, 422):
            return
        with self._lock:
            self._failure_count += 1
            if status in (401, 403):
                cooldown = self.auth_cooldown
            elif status == 402:
                cooldown = self.quota_cooldown
            elif status == 429:
                cooldown = max(self.cooldown, retry_after or 1)
            else:
                cooldown = self.cooldown
            immediate = status in (401, 403, 402, 429)
            if self._half_open or immediate or self._failure_count >= self.failures:
                self._opened_until = time.monotonic() + cooldown
                self._failure_count = 0
                self._half_open = False
                self._half_open_busy = False

    def state(self) -> tuple[str, float]:
        with self._lock:
            now = time.monotonic()
            if self._opened_until > now:
                return "open", self._opened_until - now
            if self._half_open:
                return "half_open", 0.0
            return "closed", 0.0


class Metrics:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._counters: dict[str, float] = {}
        self._gauges: dict[str, float] = {}
        self._sums: dict[str, float] = {}
        self._counts: dict[str, float] = {}

    @staticmethod
    def _key(name: str, labels: dict[str, str] | None) -> str:
        if not labels:
            return name
        body = ",".join(f'{k}="{str(v).replace(chr(34), chr(92) + chr(34))}"' for k, v in sorted(labels.items()))
        return f"{name}{{{body}}}"

    def inc(self, name: str, value: float = 1, labels: dict[str, str] | None = None) -> None:
        key = self._key(name, labels)
        with self._lock:
            self._counters[key] = self._counters.get(key, 0.0) + value

    def set(self, name: str, value: float, labels: dict[str, str] | None = None) -> None:
        key = self._key(name, labels)
        with self._lock:
            self._gauges[key] = value

    def observe(self, name: str, value: float) -> None:
        with self._lock:
            self._sums[name] = self._sums.get(name, 0.0) + value
            self._counts[name] = self._counts.get(name, 0.0) + 1

    def render(self) -> bytes:
        with self._lock:
            lines: list[str] = []
            for key, value in sorted(self._counters.items()):
                lines.append(f"{key} {value:g}")
            for key, value in sorted(self._gauges.items()):
                lines.append(f"{key} {value:g}")
            for key in sorted(self._sums):
                lines.append(f"{key}_sum {self._sums[key]:g}")
                lines.append(f"{key}_count {self._counts[key]:g}")
        return ("\n".join(lines) + "\n").encode("utf-8")


@dataclass
class CacheEntry:
    data: bytes
    expires_at: float


class ByteCache:
    def __init__(self, cfg: Config) -> None:
        self.cfg = cfg
        self._lock = threading.Lock()
        self._disk_io_lock = threading.Lock()
        self._memory: OrderedDict[str, CacheEntry] = OrderedDict()
        self._memory_bytes = 0
        self._disk: OrderedDict[str, tuple[int, float]] = OrderedDict()
        self._disk_bytes = 0
        self._disk_enabled = False
        if cfg.cache_dir and cfg.disk_cache_bytes > 0:
            try:
                cfg.cache_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
                self._disk_enabled = True
                self._load_disk_index()
            except OSError as exc:
                LOG.warning("disk cache disabled: %s", exc)

    def _load_disk_index(self) -> None:
        assert self.cfg.cache_dir is not None
        now = time.time()
        try:
            entries = list(os.scandir(self.cfg.cache_dir))
        except OSError as exc:
            LOG.warning("disk cache scan failed: %s", exc)
            return
        for entry in entries:
            try:
                if not entry.is_file(follow_symlinks=False) or not entry.name.endswith(".mp3"):
                    continue
                stat = entry.stat(follow_symlinks=False)
                if now - stat.st_mtime > self.cfg.cache_ttl:
                    os.unlink(entry.path)
                    continue
                self._disk[entry.name[:-4]] = (stat.st_size, stat.st_mtime)
            except OSError:
                continue
        self._disk_bytes = sum(item[0] for item in self._disk.values())
        self._enforce_disk_locked()

    def _enforce_disk_locked(self) -> None:
        while self._disk_bytes > self.cfg.disk_cache_bytes and self._disk:
            _key, (size, _mtime) = self._disk.popitem(last=False)
            self._disk_bytes -= size
            if self.cfg.cache_dir is not None:
                with contextlib.suppress(OSError):
                    os.unlink(self.cfg.cache_dir / f"{_key}.mp3")

    def _memory_get_locked(self, key: str) -> bytes | None:
        entry = self._memory.get(key)
        if entry is None:
            return None
        if entry.expires_at <= time.time():
            self._memory.pop(key, None)
            self._memory_bytes -= len(entry.data)
            return None
        self._memory.move_to_end(key)
        return entry.data

    def _disk_get_locked(self, key: str) -> bytes | None:
        if not self._disk_enabled or self.cfg.cache_dir is None:
            return None
        item = self._disk.get(key)
        if item is None:
            return None
        size, mtime = item
        if time.time() - mtime > self.cfg.cache_ttl:
            self._disk.pop(key, None)
            self._disk_bytes -= size
            with contextlib.suppress(OSError):
                os.unlink(self.cfg.cache_dir / f"{key}.mp3")
            return None
        path = self.cfg.cache_dir / f"{key}.mp3"
        try:
            with path.open("rb") as handle:
                data = handle.read(self.cfg.max_audio_bytes + 1)
            if len(data) > self.cfg.max_audio_bytes or not valid_audio(data):
                raise OSError("invalid disk cache entry")
            now = time.time()
            os.utime(path, (now, now))
            self._disk[key] = (len(data), now)
            self._disk.move_to_end(key)
            return data
        except OSError:
            self._disk.pop(key, None)
            self._disk_bytes -= size
            return None

    def get(self, key: str) -> bytes | None:
        with self._lock:
            data = self._memory_get_locked(key)
            if data is not None:
                return data
            data = self._disk_get_locked(key)
            if data is None:
                return None
            if len(data) <= self.cfg.memory_cache_bytes:
                self._memory[key] = CacheEntry(data, time.time() + self.cfg.cache_ttl)
                self._memory_bytes += len(data)
                self._enforce_memory_locked()
            return data

    def _enforce_memory_locked(self) -> None:
        while self._memory_bytes > self.cfg.memory_cache_bytes and self._memory:
            _key, entry = self._memory.popitem(last=False)
            self._memory_bytes -= len(entry.data)

    def put(self, key: str, data: bytes) -> None:
        expires_at = time.time() + self.cfg.cache_ttl
        with self._lock:
            old = self._memory.pop(key, None)
            if old is not None:
                self._memory_bytes -= len(old.data)
            if len(data) <= self.cfg.memory_cache_bytes:
                self._memory[key] = CacheEntry(data, expires_at)
                self._memory_bytes += len(data)
                self._enforce_memory_locked()
        if not self._disk_enabled or self.cfg.cache_dir is None or len(data) > self.cfg.max_audio_bytes:
            return
        with self._disk_io_lock:
            tmp_name = ""
            try:
                fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", dir=self.cfg.cache_dir)
                with os.fdopen(fd, "wb") as handle:
                    handle.write(data)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(tmp_name, self.cfg.cache_dir / f"{key}.mp3")
                tmp_name = ""
            except OSError as exc:
                LOG.warning("disk cache write failed: %s", exc)
                return
            finally:
                if tmp_name:
                    with contextlib.suppress(OSError):
                        os.unlink(tmp_name)
        with self._lock:
            old = self._disk.pop(key, None)
            if old is not None:
                self._disk_bytes -= old[0]
            self._disk[key] = (len(data), time.time())
            self._disk_bytes += len(data)
            self._enforce_disk_locked()

    def stats(self) -> dict[str, int]:
        with self._lock:
            return {
                "memory_entries": len(self._memory),
                "memory_bytes": self._memory_bytes,
                "disk_entries": len(self._disk),
                "disk_bytes": self._disk_bytes,
            }


@dataclass
class Flight:
    event: threading.Event = field(default_factory=threading.Event)
    result: bytes | None = None
    error: AdapterError | None = None


def _mp3_frame_size(header: bytes) -> int | None:
    if len(header) < 4 or header[0] != 0xFF or header[1] & 0xE0 != 0xE0:
        return None
    version = (header[1] >> 3) & 0x03
    layer_bits = (header[1] >> 1) & 0x03
    bitrate_index = (header[2] >> 4) & 0x0F
    sample_index = (header[2] >> 2) & 0x03
    padding = (header[2] >> 1) & 0x01
    if version == 1 or layer_bits == 0 or bitrate_index in (0, 15) or sample_index == 3:
        return None
    layer = 4 - layer_bits
    sample_rate = (44100, 48000, 32000)[sample_index]
    if version == 3:
        bitrates = (
            (0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448)
            if layer == 1 else
            (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320)
        )
    else:
        sample_rate //= 2 if version == 2 else 4
        bitrates = (
            (0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256)
            if layer == 1 else
            (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160)
        )
    bitrate = bitrates[bitrate_index] * 1000
    if layer == 1:
        return (12 * bitrate // sample_rate + padding) * 4
    coefficient = 72 if layer == 3 and version != 3 else 144
    return coefficient * bitrate // sample_rate + padding


def valid_audio(data: bytes) -> bool:
    if len(data) < 4:
        return False
    offset = 0
    while data[offset:offset + 3] == b"ID3":
        if offset + 10 > len(data):
            return False
        size = (
            (data[offset + 6] & 0x7F) << 21
            | (data[offset + 7] & 0x7F) << 14
            | (data[offset + 8] & 0x7F) << 7
            | (data[offset + 9] & 0x7F)
        )
        offset += 10 + size + (10 if data[offset + 5] & 0x10 else 0)
        if offset > len(data):
            return False
    if len(data) >= 128 and data[-128:-125] == b"TAG":
        data = data[:-128]
    frames = 0
    while offset < len(data):
        size = _mp3_frame_size(data[offset:offset + 4])
        if size is None or size < 4 or offset + size > len(data):
            return False
        offset += size
        frames += 1
    return frames > 0


def is_challenge_response(result: HTTPResult) -> bool:
    content_type = result.headers.get("content-type", "").lower()
    if "text/html" not in content_type:
        return False
    body = result.body[:64 * 1024].lower()
    return any(marker in body for marker in (b"recaptcha", b"turnstile", b"cf-chl", b"challenge-platform", b"just a moment"))


def valid_audio_result(result: HTTPResult) -> bool:
    content_type = result.headers.get("content-type", "").lower()
    if content_type and not (
        content_type.startswith("audio/") or content_type == "application/octet-stream"
    ):
        return False
    return valid_audio(result.body)


def extract_task_id(result: HTTPResult) -> str | None:
    header = result.headers.get("task-id", "").strip()
    if re.fullmatch(r"[A-Za-z0-9_-]{1,128}", header):
        return header
    match = re.search(rb"fish\.audio task\x00?([0-9a-f]{32})", result.body[:4096])
    return match.group(1).decode("ascii") if match else None


def extract_error(body: bytes) -> str:
    if not body:
        return "empty upstream response"
    try:
        payload = json.loads(body.decode("utf-8"))
        if isinstance(payload, dict):
            value = payload.get("message")
            if not value and isinstance(payload.get("error"), dict):
                value = payload["error"].get("message")
            if value:
                return str(value)[:500]
    except (ValueError, UnicodeDecodeError, AttributeError, TypeError):
        pass
    return body.decode("utf-8", "ignore")[:500]


def retry_after_seconds(headers: dict[str, str]) -> float | None:
    raw = headers.get("retry-after")
    if not raw:
        return None
    try:
        return max(0.0, float(raw))
    except ValueError:
        return None


class FishApp:
    def __init__(self, cfg: Config, client: UpstreamClient | None = None) -> None:
        self.cfg = cfg
        self.client = client or UpstreamClient(cfg)
        self.cache = ByteCache(cfg)
        self.slots = threading.BoundedSemaphore(cfg.concurrency)
        self.circuit = CircuitBreaker(
            cfg.circuit_failures,
            cfg.circuit_cooldown,
            cfg.auth_cooldown,
            cfg.quota_cooldown,
        )
        self.wallet_circuit = CircuitBreaker(
            cfg.circuit_failures,
            cfg.circuit_cooldown,
            cfg.auth_cooldown,
            cfg.quota_cooldown,
        )
        self.metrics = Metrics()
        self._flights_lock = threading.Lock()
        self._flights: dict[str, Flight] = {}
        self._active_lock = threading.Lock()
        self._active = 0
        self._started_at = time.time()
        self._stopping = False
        self._credit_lock = threading.Lock()
        self._credit_event: threading.Event | None = None
        self._credit_checked_at = 0.0
        self._credit_checked_mono = 0.0
        self._credit_ok = False
        self._credit_status = "unknown"
        self._credit_detail = ""
        self._balance_lock = threading.Lock()
        self._balance: int | None = None
        self._total: int | None = None

    def _cache_key(self, text: str, voice_id: str, speed: float, backend: str) -> str:
        raw = f"v1|{text}|{voice_id}|{speed:.3f}|{backend}|mp3".encode()
        return hashlib.sha256(raw).hexdigest()

    def _resolve(self, model: str, voice: str) -> tuple[str, str]:
        m = (model or "").strip()
        v = (voice or "").strip()
        backend = MODEL_BACKENDS.get(m.lower(), self.cfg.default_backend)
        voice_id = self.cfg.default_voice
        if HEX_ID_RE.fullmatch(m):
            voice_id = m
            backend = self.cfg.default_backend
        elif m.lower() not in MODEL_BACKENDS:
            if not self.cfg.allow_unknown_model:
                raise InputError(f"unknown model {m!r}")
        if v:
            alias = VOICE_ALIASES.get(v.lower())
            if alias:
                voice_id = alias
            elif HEX_ID_RE.fullmatch(v):
                voice_id = v
            else:
                raise InputError(f"unknown voice {v!r}")
        return backend, voice_id

    def _admit(self) -> None:
        if self._stopping:
            raise BusyError("server is shutting down", status=503, retry_after=1)
        if not self.slots.acquire(timeout=self.cfg.queue_timeout):
            self.metrics.inc("fish_tts_admission_rejected_total")
            raise BusyError("server busy: too many pending speech requests", status=429, retry_after=1)

    def _estimated_credits(self, text: str) -> int:
        return max(1, math.ceil(len(text) * self.cfg.credits_per_char))

    def _credit_guard(self, text: str) -> None:
        needed = self._estimated_credits(text) + self.cfg.credit_reserve
        with self._balance_lock:
            if self._balance is not None and self._balance < needed:
                self.circuit.failure(402)
                self.metrics.inc("fish_tts_credit_rejected_total")
                raise AdapterError(
                    f"insufficient fish web credits: balance={self._balance}, required={needed}",
                    status=402,
                    code="insufficient_quota",
                )

    def _consume_credits(self, text: str) -> None:
        amount = self._estimated_credits(text)
        with self._balance_lock:
            if self._balance is not None:
                self._balance = max(0, self._balance - amount)
                self.metrics.set("fish_tts_balance", self._balance)
        self.metrics.inc("fish_tts_estimated_credits_consumed_total", value=amount)

    def _set_balance(self, balance: int, total: int) -> None:
        with self._balance_lock:
            self._balance = balance
            self._total = total
            self.metrics.set("fish_tts_balance", balance)

    def _recover_task(self, task_id: str, deadline: float) -> bytes | None:
        """Recover a charged task by task id without resubmitting the paid POST."""
        poll_interval = 1.0
        audio_url = ""
        while time.monotonic() < deadline:
            remaining = deadline - time.monotonic()
            if not audio_url:
                try:
                    result = self.client.get_with_retry(
                        f"/task/{urllib.parse.quote(task_id, safe='')}/public",
                        timeout=min(self.cfg.health_timeout, remaining),
                        max_bytes=64 * 1024,
                        retries=self.cfg.get_retries,
                        deadline=deadline,
                    )
                except TransportError:
                    result = None
                if result is not None and result.status == 200 and not result.too_large:
                    try:
                        payload = json.loads(result.body.decode("utf-8"))
                    except (ValueError, UnicodeDecodeError, AttributeError, TypeError):
                        payload = {}
                    url = payload.get("result") if isinstance(payload, dict) else None
                    if isinstance(url, str) and url.startswith("https://"):
                        try:
                            host = urllib.parse.urlsplit(url).hostname
                        except ValueError:
                            host = None
                        if host not in ("platform.r2.fish.audio", "public-platform.r2.fish.audio"):
                            self.metrics.inc("fish_tts_task_recovery_total", labels={"result": "unsafe_url"})
                            return None
                        audio_url = url
            if audio_url:
                try:
                    audio = self.client.request(
                        "GET",
                        audio_url,
                        timeout=min(self.cfg.upstream_timeout, max(0.001, deadline - time.monotonic())),
                        max_bytes=self.cfg.max_audio_bytes,
                        deadline=deadline,
                    )
                except TransportError:
                    audio = None
                if audio is not None:
                    if audio.status == 200 and not audio.too_large and valid_audio(audio.body):
                        self.metrics.inc("fish_tts_task_recovery_total", labels={"result": "success"})
                        return audio.body
                    if audio.status in (400, 403, 404, 410) or audio.too_large:
                        self.metrics.inc("fish_tts_task_recovery_total", labels={"result": "invalid_audio"})
                        return None
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            time.sleep(min(poll_interval, remaining))
            poll_interval = min(poll_interval * 1.5, 3.0)
        self.metrics.inc("fish_tts_task_recovery_total", labels={"result": "timeout"})
        return None

    def synthesize(self, text: str, voice_id: str, speed: float, backend: str) -> tuple[bytes, str]:
        key = self._cache_key(text, voice_id, speed, backend)
        cached = self.cache.get(key)
        if cached is not None:
            self.metrics.inc("fish_tts_requests_total", labels={"result": "cache"})
            return cached, "cache"

        leader = False
        with self._flights_lock:
            flight = self._flights.get(key)
            if flight is None:
                flight = Flight()
                self._flights[key] = flight
                leader = True

        if not leader:
            wait = self.cfg.upstream_timeout + self.cfg.queue_timeout + 5
            if not flight.event.wait(wait):
                self.metrics.inc("fish_tts_requests_total", labels={"result": "singleflight_timeout"})
                raise BusyError("identical request is still running", status=504, retry_after=1)
            if flight.error is not None:
                self.metrics.inc("fish_tts_requests_total", labels={"result": "singleflight_error"})
                raise flight.error
            assert flight.result is not None
            self.metrics.inc("fish_tts_requests_total", labels={"result": "singleflight"})
            return flight.result, "singleflight"

        admitted = False
        try:
            self._admit()
            admitted = True
            self.circuit.check()
            self._credit_guard(text)
            payload = build_payload(text, voice_id, speed, backend)
            deadline = time.monotonic() + self.cfg.upstream_timeout
            try:
                result = self.client.request(
                    "POST",
                    "/task",
                    payload,
                    timeout=self.cfg.upstream_timeout,
                    max_bytes=self.cfg.max_audio_bytes,
                    headers={"Idempotency-Key": key},
                    deadline=deadline,
                )
            except TransportError as exc:
                self.circuit.failure(0)
                self.metrics.inc("fish_tts_upstream_requests_total", labels={"method": "POST", "status": "transport"})
                raise UpstreamError(
                    f"upstream transport failure ({exc}); submission was not retried to avoid duplicate charges",
                    status=502,
                    submit_unknown=True,
                ) from exc

            self.metrics.inc(
                "fish_tts_upstream_requests_total",
                labels={"method": "POST", "status": str(result.status)},
            )
            if result.status == 200:
                if is_challenge_response(result):
                    self.circuit.failure(403, self.cfg.auth_cooldown)
                    raise AdapterError(
                        "fish risk control challenge received; request was not retried",
                        status=403,
                        code="upstream_risk_control",
                        retry_after=self.cfg.auth_cooldown,
                        submit_unknown=True,
                    )
                task_id = extract_task_id(result)
                if task_id:
                    LOG.info("event=upstream_task request_id=- task_id=%s", task_id)
                if result.too_large or not valid_audio_result(result):
                    recovered = self._recover_task(task_id, deadline) if task_id else None
                    if recovered is not None:
                        self.cache.put(key, recovered)
                        self._consume_credits(text)
                        self.circuit.success()
                        self.metrics.inc("fish_tts_requests_total", labels={"result": "recovered"})
                        flight.result = recovered
                        return recovered, "recovered"
                    self.circuit.failure(502)
                    raise UpstreamError(
                        "upstream returned an invalid or oversized audio response and task recovery failed; submission was not retried",
                        status=502,
                        submit_unknown=True,
                    )
                self.cache.put(key, result.body)
                self._consume_credits(text)
                self.circuit.success()
                self.metrics.inc("fish_tts_requests_total", labels={"result": "success"})
                flight.result = result.body
                return result.body, "upstream"

            retry_after = retry_after_seconds(result.headers)
            message = extract_error(result.body)
            if is_challenge_response(result):
                self.circuit.failure(403, self.cfg.auth_cooldown)
                raise AdapterError(
                    "fish risk control challenge received; request was not retried",
                    status=403,
                    code="upstream_risk_control",
                    retry_after=self.cfg.auth_cooldown,
                )
            if result.status in (400, 401, 402, 403, 404, 413, 415, 422, 429):
                if result.status in (400, 404, 413, 415, 422):
                    self.circuit.success()
                else:
                    self.circuit.failure(result.status, retry_after)
                if result.status == 429:
                    raise BusyError(f"fish upstream rate limit: {message}", status=429, retry_after=retry_after or 1)
                if result.status == 402:
                    self._set_balance(0, self._total or 0)
                    raise AdapterError(
                        f"fish web credits exhausted: {message}",
                        status=402,
                        code="insufficient_quota",
                    )
                if result.status in (401, 403):
                    raise AdapterError(
                        f"fish web session rejected: {message}",
                        status=503,
                        code="upstream_auth_error",
                    )
                raise AdapterError(
                    f"fish upstream rejected request: {message}",
                    status=result.status,
                    code="invalid_request_error" if result.status in (400, 413, 415, 422) else "provider_error",
                )

            self.circuit.failure(result.status or 502, retry_after)
            raise UpstreamError(
                f"fish upstream returned {result.status}: {message}; submission was not retried",
                status=502,
                submit_unknown=True,
            )
        except AdapterError as exc:
            flight.error = exc
            self.metrics.inc("fish_tts_requests_total", labels={"result": "error"})
            raise
        except Exception as exc:  # defensive: never leave followers waiting
            self.circuit.failure(500)
            LOG.exception("unexpected synthesis failure")
            wrapped = UpstreamError("unexpected synthesis failure", status=500, submit_unknown=True)
            flight.error = wrapped
            self.metrics.inc("fish_tts_requests_total", labels={"result": "error"})
            raise wrapped from exc
        finally:
            if admitted:
                self.slots.release()
            with self._flights_lock:
                self._flights.pop(key, None)
            flight.event.set()

    def speech(self, request: Any) -> tuple[bytes, str]:
        if not isinstance(request, dict):
            raise InputError("request body must be a JSON object")
        text = request.get("input")
        if text is None:
            text = request.get("text")
        if not isinstance(text, str) or not text.strip():
            raise InputError("input is required")
        text = text.strip()
        if len(text) > self.cfg.max_text_chars:
            raise InputError(f"input exceeds {self.cfg.max_text_chars} characters", status=413)
        response_format = str(request.get("response_format") or "mp3").lower()
        if response_format != "mp3":
            raise InputError("only response_format=mp3 is supported")
        stream_format = request.get("stream_format")
        if stream_format and str(stream_format).lower() != "audio":
            raise InputError("only stream_format=audio is supported")
        try:
            speed = float(request.get("speed") or 1.0)
        except (TypeError, ValueError):
            speed = 1.0
        if not math.isfinite(speed):
            speed = 1.0
        speed = max(0.5, min(2.0, speed))
        backend, voice_id = self._resolve(
            str(request.get("model") or "fish-web-tts"),
            str(request.get("voice") or ""),
        )
        return self.synthesize(text, voice_id, speed, backend)

    def health(self, force: bool = False) -> tuple[int, dict[str, Any]]:
        with self._credit_lock:
            now = time.monotonic()
            state, _retry = self.circuit.state()
            if state == "open":
                self._credit_status = "circuit_open"
                self._credit_detail = "synthesis circuit is open"
                return 503, self._health_payload()
            wallet_state, _retry = self.wallet_circuit.state()
            if wallet_state == "open":
                self._credit_status = "wallet_circuit_open"
                self._credit_detail = "wallet circuit is open"
                return 503, self._health_payload()
            ttl = self.cfg.health_success_ttl if self._credit_ok else self.cfg.health_failure_ttl
            if not force and self._credit_checked_mono and now - self._credit_checked_mono < ttl:
                return self._health_response()
            if self._credit_event is not None:
                event = self._credit_event
                leader = False
            else:
                event = threading.Event()
                self._credit_event = event
                leader = True

        if not leader:
            event.wait(self.cfg.health_timeout + 5)
            return self._health_response()

        self._credit_checked_at = time.time()
        self._credit_checked_mono = time.monotonic()
        try:
            state, _retry = self.circuit.state()
            if state == "open":
                self._credit_status = "circuit_open"
                self._credit_detail = "synthesis circuit is open"
                return 503, self._health_payload()
            wallet_state, _retry = self.wallet_circuit.state()
            if wallet_state == "open":
                self._credit_status = "wallet_circuit_open"
                self._credit_detail = "wallet circuit is open"
                return 503, self._health_payload()
            try:
                result = self.client.get_with_retry(
                    f"/wallet/{self.cfg.team}/package",
                    timeout=self.cfg.health_timeout,
                    max_bytes=64 * 1024,
                    retries=self.cfg.get_retries,
                    deadline=time.monotonic() + self.cfg.health_timeout,
                )
            except TransportError as exc:
                self.wallet_circuit.failure(0)
                self._credit_ok = False
                self._credit_status = "upstream_unavailable"
                self._credit_detail = str(exc)[:300]
                return 503, self._health_payload()
            if result.status == 200 and not result.too_large:
                try:
                    payload = json.loads(result.body.decode("utf-8"))
                    balance = int(payload.get("balance"))
                    total = int(payload.get("total"))
                except (ValueError, UnicodeDecodeError, AttributeError, TypeError):
                    self.wallet_circuit.failure(502)
                    self._credit_ok = False
                    self._credit_status = "invalid_upstream_response"
                    self._credit_detail = "wallet response was not valid JSON"
                    return 503, self._health_payload()
                self._set_balance(balance, total)
                self._credit_status = "ok" if balance > 0 else "quota_exhausted"
                self._credit_detail = "" if balance > 0 else "web credit balance is empty"
                if balance <= 0:
                    self._credit_ok = False
                    self.wallet_circuit.failure(402)
                    self.metrics.set("fish_tts_balance", balance)
                    return 503, self._health_payload()
                self._credit_ok = True
                self.wallet_circuit.success()
                self.metrics.set("fish_tts_balance", balance)
                return 200, self._health_payload()
            self.wallet_circuit.failure(result.status, retry_after_seconds(result.headers))
            self._credit_ok = False
            self._credit_status = "auth_error" if result.status in (401, 403) else "upstream_error"
            self._credit_detail = f"status {result.status}: {extract_error(result.body)[:200]}"
            return 503, self._health_payload()
        finally:
            with self._credit_lock:
                self._credit_checked_at = time.time()
                self._credit_checked_mono = time.monotonic()
                event.set()
                self._credit_event = None

    def _health_response(self) -> tuple[int, dict[str, Any]]:
        payload = self._health_payload()
        return (200 if payload["ok"] else 503), payload

    def _health_payload(self) -> dict[str, Any]:
        state, retry = self.circuit.state()
        wallet_state, _wallet_retry = self.wallet_circuit.state()
        ok = self._credit_ok and state != "open" and wallet_state != "open"
        cache = self.cache.stats()
        return {
            "status": self._credit_status,
            "ok": ok,
            "detail": self._credit_detail,
            "balance": self._balance,
            "total": self._total,
            "checked_at": self._credit_checked_at or (time.time() if self._credit_checked_mono else 0.0),
            "circuit": state,
            "wallet_circuit": wallet_state,
            "circuit_retry_after": round(retry, 3),
            "inflight": self._active,
            "cache": cache,
            "proxy": [redact_proxy(item) for item in self.cfg.proxies],
            "voice": self.cfg.default_voice,
            "backend": self.cfg.default_backend,
            "uptime_seconds": round(time.time() - self._started_at, 3),
        }

    def live_payload(self) -> dict[str, Any]:
        return {
            "status": "ok",
            "uptime_seconds": round(time.time() - self._started_at, 3),
            "inflight": self._active,
            "stopping": self._stopping,
        }

    def metrics_payload(self) -> bytes:
        state, _retry = self.circuit.state()
        cache = self.cache.stats()
        self.metrics.set("fish_tts_uptime_seconds", time.time() - self._started_at)
        self.metrics.set("fish_tts_inflight", self._active)
        self.metrics.set("fish_tts_circuit_open", 1 if state == "open" else 0)
        wallet_state, _retry = self.wallet_circuit.state()
        self.metrics.set("fish_tts_wallet_circuit_open", 1 if wallet_state == "open" else 0)
        self.metrics.set("fish_tts_cache_memory_entries", cache["memory_entries"])
        self.metrics.set("fish_tts_cache_memory_bytes", cache["memory_bytes"])
        self.metrics.set("fish_tts_cache_disk_entries", cache["disk_entries"])
        self.metrics.set("fish_tts_cache_disk_bytes", cache["disk_bytes"])
        if self._balance is not None:
            self.metrics.set("fish_tts_balance", self._balance)
        return self.metrics.render()

    def begin_request(self) -> None:
        with self._active_lock:
            self._active += 1
            self.metrics.set("fish_tts_inflight", self._active)

    def end_request(self, started: float) -> None:
        self.metrics.observe("fish_tts_request_duration_seconds", time.monotonic() - started)
        with self._active_lock:
            self._active = max(0, self._active - 1)
            self.metrics.set("fish_tts_inflight", self._active)

    def begin_shutdown(self) -> None:
        self._stopping = True

    def wait_for_shutdown(self, timeout: float) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with self._active_lock:
                if self._active == 0:
                    return
            time.sleep(0.1)
        with self._active_lock:
            remaining = self._active
        if remaining:
            LOG.warning("shutdown deadline reached with %d active requests", remaining)


def build_payload(text: str, voice_id: str, speed: float, backend: str) -> bytes:
    body = {
        "type": "tts",
        "stream": True,
        "model": voice_id,
        "prosody": {"speed": speed, "volume": 0},
        "latency": "balanced",
        "parameters": {
            "text": text,
            "model_id": voice_id,
            "format": "mp3",
            "prosody": {"speed": speed, "volume": 0},
            "latency": "balanced",
            "backend": backend,
            "sampler": {"temperature": 1, "top_p": 0.95},
            "normalize": False,
        },
    }
    return json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


class AppServer(ThreadingHTTPServer):
    # Keep paid submissions alive until they finish; the process must not exit
    # while Fish may still be charging for an unanswered request.
    daemon_threads = False
    block_on_close = True
    allow_reuse_address = True
    request_queue_size = 128

    def __init__(self, address: tuple[str, int], app: FishApp) -> None:
        self.app = app
        super().__init__(address, Handler)

    def handle_error(self, request, client_address):
        exc = __import__("sys").exc_info()[1]
        if isinstance(exc, (BrokenPipeError, ConnectionResetError, TimeoutError)):
            return
        super().handle_error(request, client_address)


class Handler(BaseHTTPRequestHandler):
    server_version = "fish-web-tts/2.0"
    protocol_version = "HTTP/1.0"
    timeout = 30

    def parse_request(self) -> bool:
        ok = super().parse_request()
        if ok:
            raw = self.headers.get("X-Request-ID") or uuid.uuid4().hex
            self.request_id = re.sub(r"[^A-Za-z0-9_.:-]", "", raw)[:80] or uuid.uuid4().hex
        return ok

    def log_message(self, fmt: str, *args) -> None:
        LOG.info("request_id=%s %s", getattr(self, "request_id", "-"), fmt % args)

    def _send(self, status: int, body: bytes, content_type: str, extra: dict[str, str] | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Request-ID", getattr(self, "request_id", "-"))
        self.send_header("Connection", "close")
        if extra:
            for key, value in extra.items():
                self.send_header(key, value)
        self.end_headers()
        with contextlib.suppress(BrokenPipeError, ConnectionResetError, TimeoutError):
            self.wfile.write(body)
        self.close_connection = True

    def _json(self, status: int, payload: dict[str, Any], extra: dict[str, str] | None = None) -> None:
        self._send(status, json.dumps(payload, ensure_ascii=False).encode("utf-8"), "application/json", extra)

    def _error(self, exc: AdapterError) -> None:
        headers = {"Cache-Control": "no-store"}
        if exc.retry_after is not None:
            headers["Retry-After"] = str(max(1, math.ceil(exc.retry_after)))
        self._json(exc.status, exc.payload(), headers)

    def _authorized(self) -> bool:
        token = self.server.app.cfg.service_token
        if not token:
            return True
        supplied = self.headers.get("Authorization") or ""
        return hmac.compare_digest(supplied, f"Bearer {token}")

    def do_GET(self) -> None:
        path = urllib.parse.urlparse(self.path).path
        app: FishApp = self.server.app
        if path in ("/live", "/livez"):
            return self._json(200, app.live_payload(), {"Cache-Control": "no-store"})
        if path in ("/health", "/healthz", "/ready"):
            if not self._authorized():
                return self._json(401, {"error": {"message": "invalid service token", "type": "authentication_error"}})
            force = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get("force") == ["1"]
            status, payload = app.health(force=force)
            return self._json(status, payload, {"Cache-Control": "no-store"})
        if path == "/metrics":
            if not self._authorized():
                return self._json(401, {"error": {"message": "invalid service token", "type": "authentication_error"}})
            return self._send(200, app.metrics_payload(), "text/plain; version=0.0.4; charset=utf-8")
        if path == "/v1/models":
            return self._json(200, {
                "object": "list",
                "data": [
                    {"id": model, "object": "model", "owned_by": "fish-audio-web"}
                    for model in MODEL_IDS
                ],
            })
        return self._json(404, {"error": {"message": "not found", "type": "invalid_request_error"}})

    def do_POST(self) -> None:
        path = urllib.parse.urlparse(self.path).path
        app: FishApp = self.server.app
        if path not in ("/v1/audio/speech", "/audio/speech"):
            return self._json(404, {"error": {"message": "not found", "type": "invalid_request_error"}})
        if not self._authorized():
            return self._json(401, {"error": {"message": "invalid service token", "type": "authentication_error"}})
        raw_length = self.headers.get("Content-Length")
        try:
            length = int(raw_length or "0")
        except ValueError:
            return self._json(400, {"error": {"message": "invalid Content-Length", "type": "invalid_request_error"}})
        if length < 0:
            return self._json(400, {"error": {"message": "invalid Content-Length", "type": "invalid_request_error"}})
        if length > app.cfg.max_request_bytes:
            return self._json(413, {"error": {"message": "request body too large", "type": "invalid_request_error"}})
        raw = self.rfile.read(length) if length else b"{}"
        if len(raw) != length:
            return self._json(400, {"error": {"message": "incomplete request body", "type": "invalid_request_error"}})
        try:
            request = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return self._json(400, {"error": {"message": "invalid json", "type": "invalid_request_error"}})

        started = time.monotonic()
        app.begin_request()
        try:
            audio, source = app.speech(request)
            app.metrics.inc("fish_tts_audio_bytes_total", value=len(audio))
            LOG.info(
                "event=speech_ok request_id=%s source=%s chars=%d bytes=%d elapsed_ms=%d",
                self.request_id,
                source,
                len(str(request.get("input") or request.get("text") or "")),
                len(audio),
                int((time.monotonic() - started) * 1000),
            )
            return self._send(200, audio, "audio/mpeg", {"X-Fish-Cache": source})
        except AdapterError as exc:
            LOG.warning(
                "event=speech_error request_id=%s status=%d code=%s message=%s",
                self.request_id,
                exc.status,
                exc.code,
                exc.message,
            )
            return self._error(exc)
        except Exception:
            LOG.exception("event=unhandled_request_error request_id=%s", self.request_id)
            return self._json(500, {"error": {"message": "internal adapter error", "type": "server_error"}})
        finally:
            app.end_request(started)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check-config", action="store_true")
    args = parser.parse_args()
    try:
        cfg = Config.from_env()
    except Exception as exc:
        raise SystemExit(f"invalid configuration: {exc}") from exc
    logging.basicConfig(level=cfg.log_level, format="%(asctime)s %(levelname)s %(message)s")
    try:
        validate_config(cfg)
    except Exception as exc:
        raise SystemExit(f"invalid configuration: {exc}") from exc
    if args.check_config:
        print(json.dumps({
            "api_base": cfg.api_base,
            "listen": cfg.listen,
            "port": cfg.port,
            "concurrency": cfg.concurrency,
            "proxy": [redact_proxy(item) for item in cfg.proxies],
            "cache_dir": str(cfg.cache_dir) if cfg.cache_dir else None,
            "service_token_configured": bool(cfg.service_token),
        }, ensure_ascii=False, indent=2))
        return 0

    app = FishApp(cfg)
    httpd = AppServer((cfg.listen, cfg.port), app)
    stop_event = threading.Event()

    def stop(signum, _frame) -> None:
        if stop_event.is_set():
            return
        stop_event.set()
        LOG.info("event=shutdown_signal signal=%s", signum)
        app.begin_shutdown()
        threading.Thread(target=httpd.shutdown, name="http-shutdown", daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    LOG.info(
        "event=listen host=%s port=%d proxy=%s voice=%s backend=%s concurrency=%d queue_timeout=%.1f cache_dir=%s",
        cfg.listen,
        cfg.port,
        ",".join(redact_proxy(item) for item in cfg.proxies) or "-",
        cfg.default_voice,
        cfg.default_backend,
        cfg.concurrency,
        cfg.queue_timeout,
        cfg.cache_dir or "-",
    )
    try:
        httpd.serve_forever(poll_interval=0.5)
    finally:
        httpd.server_close()
        app.wait_for_shutdown(cfg.shutdown_timeout)
        LOG.info("event=shutdown_complete")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
