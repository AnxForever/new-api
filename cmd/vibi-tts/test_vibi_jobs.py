"""Safe multipart and Vibi job-lifecycle contract tests; no supplier calls."""

from __future__ import annotations

import email.message
import email.parser
import email.policy
import io
import json
import os
from pathlib import Path
from types import SimpleNamespace
import shutil
import tempfile
import socket
import threading
import unittest
from unittest import mock
import wave
import struct
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import vibi_jobs
import vibi_tts


FAKE_KEY = "synthetic-vibi-jobs-key"
FAKE_AUDIO = b"synthetic-private-video-result"


class SupplierState:
    def __init__(self):
        self.events = []
        self.chunks = {}
        self.history = {}
        self.init_count = 0
        self.complete_count = 0
        self.chunk_attempts: list[int] = []
        self.chunk_failures_remaining = 0
        self.drop_complete_response = False


class FakeVibiHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def send_json(self, status, value):
        body = json.dumps(value).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def fields(self):
        content = email.message.Message()
        content["content-type"] = self.headers.get("Content-Type", "")
        parser = email.parser.BytesParser()
        data = b"MIME-Version: 1.0\r\n" + b"Content-Type: " + content["content-type"].encode() + b"\r\n\r\n"
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        raw = self.headers.get("_test_payload")
        if raw:
            data += raw
        return parser.parsebytes(data)

    def do_POST(self):  # noqa: N802
        self.server.state.events.append(("POST", self.path))
        if self.headers.get("xi-api-key") != FAKE_KEY:
            self.send_json(401, {"error": "unauthorized synthetic fake"})
            return
        content = email.message.Message()
        content["content-type"] = self.headers.get("Content-Type", "")
        envelope = b"MIME-Version: 1.0\r\nContent-Type: " + content["content-type"].encode() + b"\r\n\r\n"
        payload = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        parts = email.parser.BytesParser(policy=email.policy.default).parsebytes(envelope + payload)
        fields = {}
        for part in parts.iter_parts():
            name = part.get_param("name", header="content-disposition")
            value = part.get_payload(decode=True)
            fields[name] = value if part.get_filename() else value.decode()

        if self.path == "/v1/aidubbing/upload/init":
            self.server.state.init_count += 1
            upload_id = f"synthetic-upload-{self.server.state.init_count:04d}"
            self.server.state.chunks = {}
            self.send_json(200, {"upload_id": upload_id, "chunk_size": 4})
            return

        if self.path == "/v1/aidubbing/upload/chunk":
            index = int(fields["index"])
            self.server.state.chunk_attempts.append(index)
            if self.server.state.chunk_failures_remaining:
                self.server.state.chunk_failures_remaining -= 1
                self.send_json(503, {"error": "synthetic transient chunk error"})
                return
            self.server.state.chunks[index] = fields["chunk"]
            self.send_json(200, {"index": index, "received": True})
            return

        if self.path == "/v1/aidubbing/upload/complete":
            self.server.state.complete_count += 1
            if sorted(self.server.state.chunks) != [0, 1]:
                self.send_json(400, {"error": "missing chunk"})
                return
            task_id = f"synthetic-vibi-task-{self.server.state.complete_count:04d}"
            self.server.state.history[task_id] = {
                "id": task_id,
                "status": "completed",
                "progress": 100,
                "provider": fields["provider"],
                "model_id": "speech-2.8-hd",
                "filename": fields["filename"],
                "source_lang": fields["source_language"],
                "target_lang": fields["target_language"],
                "credits_deducted": 62,
                "result": {
                    "audio_url": f"http://127.0.0.1:{self.server.server_port}/audio/result.mp4",
                    "srt_url": f"http://127.0.0.1:{self.server.server_port}/audio/result.srt",
                },
            }
            if self.server.state.drop_complete_response:
                self.close_connection = True
                self.connection.shutdown(socket.SHUT_RDWR)
                self.connection.close()
                return
            self.send_json(202, {"task_id": task_id, "status": "pending"})
            return

        self.send_json(404, {"error": "unexpected synthetic route"})

    def do_GET(self):  # noqa: N802
        self.server.state.events.append(("GET", self.path))
        if self.path.startswith("/v1/aidubbing/history?"):
            self.send_json(200, {"tasks": list(self.server.state.history.values()), "has_more": False})
            return
        prefix = "/v1/aidubbing/history/"
        if self.path.startswith(prefix):
            task_id = self.path[len(prefix) :]
            value = self.server.state.history.get(task_id)
            self.send_json(200, value) if value else self.send_json(404, {"error": "task not found"})
            return
        if self.path.startswith("/audio/"):
            body = b"SRT\r\n" if self.path.endswith(".srt") else FAKE_AUDIO
            self.send_response(200)
            self.send_header("Content-Type", "text/plain" if self.path.endswith(".srt") else "video/mp4")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_json(404, {"error": "unexpected synthetic route"})

    def do_DELETE(self):  # noqa: N802
        self.server.state.events.append(("DELETE", self.path))
        self.send_json(200, {"status": "deleted"})


class VibiJobsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.supplier = ThreadingHTTPServer(("127.0.0.1", 0), FakeVibiHandler)
        cls.supplier.state = SupplierState()
        cls.worker = threading.Thread(target=cls.supplier.serve_forever, daemon=True)
        cls.worker.start()

    @classmethod
    def tearDownClass(cls):
        cls.supplier.shutdown()
        cls.supplier.server_close()
        cls.worker.join(timeout=2)

    def setUp(self):
        self.temp = __import__("tempfile").TemporaryDirectory(
            prefix="vibi-jobs-", dir=os.environ.get("TEMP") or os.environ.get("TMPDIR")
        )
        self.addCleanup(self.temp.cleanup)
        self.supplier.state = SupplierState()
        cfg = vibi_tts.Config("127.0.0.1:0")
        app = vibi_tts.Server(cfg)
        upstream = vibi_tts.Upstream(
            f"http://127.0.0.1:{self.supplier.server_port}", FAKE_KEY
        )
        self.manager = vibi_jobs.DubbingJobManager(
            target=upstream,
            client=app.client,
            data_dir=self.temp.name,
        )
        # These bytes exercise multipart transfer, not a media codec. In production
        # the adapter runs real ffprobe against this same mode-0600 source file.
        self.manager.inspect_media = lambda _path, **_kwargs: 1.25

    def submit(self, data=b"source-media", **overrides):
        fields = {
            "file_stream": io.BytesIO(data),
            "file_size": len(data),
            "filename": r"C:\private-meeting.mp4",
            "content_type": "video/mp4",
            "source_language": "en",
            "target_language": "zh",
            "provider": "minimax",
            "voice_id": "Wise_Woman",
        }
        fields.update(overrides)
        return self.manager.submit(**fields)

    def run_upload(self, job_id):
        state = self.manager._read(job_id)
        self.manager._update(state, stage="initializing")
        self.manager._run_locked(job_id)

    def test_upload_is_owner_created_private_and_has_no_paid_side_effect_until_read(self):
        result = self.submit()
        state = self.manager._read(result["id"])
        self.assertEqual(result["status"], "pending")
        self.assertEqual(self.supplier.state.events, [])
        self.assertEqual(state["filename"], "private-meeting.mp4")
        self.assertEqual(state["source_duration_seconds"], 1.25)
        self.assertNotIn(FAKE_KEY, json.dumps(state))
        self.assertFalse(any(k in state for k in ("audio_url", "supplier_key", "api_key")))
        source = self.manager._paths(result["id"])[1]
        self.assertEqual(source.read_bytes(), b"source-media")
        if os.name != "nt":
            self.assertEqual(source.stat().st_mode & 0o777, 0o600)

    def test_vibi_uploads_init_idempotent_chunks_then_one_paid_complete(self):
        created = self.submit(b"abcdefgh")
        self.run_upload(created["id"])
        names = [event[1].rsplit("/", 1)[-1] for event in self.supplier.state.events]
        self.assertEqual(
            names,
            ["init", "chunk", "chunk", "complete"],
        )
        state = self.manager._read(created["id"])
        self.assertEqual(state["supplier_task_id"], "synthetic-vibi-task-0001")
        self.assertEqual(state["uploaded_chunks"], 2)
        self.assertEqual(self.supplier.state.complete_count, 1)
        self.assertTrue(state["submission_started"])
        self.assertNotIn(state["supplier_task_id"], json.dumps(created))
        self.assertTrue(self.manager._paths(created["id"])[1].exists())

    def test_transient_chunk_error_retries_the_same_index_once(self):
        self.supplier.state.chunk_failures_remaining = 1
        created = self.submit(b"abcdefgh")
        self.run_upload(created["id"])
        self.assertEqual(self.supplier.state.chunk_attempts, [0, 0, 1])
        self.assertEqual(self.supplier.state.chunks, {0: b"abcd", 1: b"efgh"})
        self.assertEqual(self.supplier.state.init_count, 1)
        self.assertEqual(self.supplier.state.complete_count, 1)

    def test_interrupted_chunk_transfer_resumes_after_the_confirmed_index(self):
        created = self.submit(b"abcdefgh")
        state = self.manager._read(created["id"])
        state.update(
            stage="uploading",
            status="processing",
            supplier_upload_id="synthetic-upload-0001",
            chunk_size=4,
            chunk_count=2,
            uploaded_chunks=1,
        )
        self.manager._write(state)
        self.supplier.state.init_count = 1
        self.supplier.state.chunks = {0: b"abcd"}
        self.manager._run_locked(created["id"])
        self.assertEqual(
            [path.rsplit("/", 1)[-1] for _, path in self.supplier.state.events],
            ["chunk", "complete"],
        )
        self.assertEqual(self.supplier.state.chunk_attempts, [1])
        self.assertEqual(self.supplier.state.complete_count, 1)

    def test_completed_task_proxies_media_only_from_its_trusted_vibi_host(self):
        created = self.submit(b"abcdefgh")
        self.run_upload(created["id"])
        detail = self.manager.get(created["id"])
        self.assertEqual(detail["status"], "completed")
        self.assertEqual(detail["credits_deducted"], 62)
        self.assertNotIn("synthetic-vibi-task-0001", json.dumps(detail))
        self.assertEqual(
            self.manager.file(created["id"], "audio"),
            ("video/mp4", FAKE_AUDIO),
        )
        self.assertEqual(
            self.manager.file(created["id"], "srt"),
            ("text/plain", b"SRT\r\n"),
        )
        self.assertNotIn("127.0.0.1:", json.dumps(detail))

    def test_untrusted_media_provider_and_language_are_rejected_before_supplier_access(self):
        invalid = [
            ({"filename": "private.exe"}, 400),
            ({"provider": "unknown"}, 400),
            ({"provider": "capcut", "target_language": "ar"}, 400),
            ({"source_language": "auto"}, 400),
            ({"target_language": "xx"}, 400),
            ({"voice_id": ""}, 400),
            ({"content_type": "x" * 128}, 400),
            ({}, 413),
        ]
        for options, status in invalid:
            with self.subTest(options=options):
                if options == {}:
                    with self.assertRaises(vibi_jobs.DubbingJobError) as raised:
                        self.manager.submit(
                            io.BytesIO(b"x"),
                            file_size=vibi_jobs.MAX_SOURCE_BYTES + 1,
                            filename="clip.mp4",
                            content_type="video/mp4",
                            source_language="en",
                            target_language="zh",
                            provider="minimax",
                            voice_id="Wise_Woman",
                        )
                else:
                    with self.assertRaises(vibi_jobs.DubbingJobError) as raised:
                        self.submit(**options)
                self.assertEqual(raised.exception.status, status)
        with self.assertRaises(vibi_jobs.DubbingJobError) as raised:
            self.manager.submit(
                io.BytesIO(b"short"),
                file_size=900,
                filename="clip.mp4",
                content_type="video/mp4",
                source_language="en",
                target_language="zh",
                provider="minimax",
                voice_id="Wise_Woman",
            )
        self.assertEqual(raised.exception.status, 400)
        self.assertEqual(self.supplier.state.events, [])

    @unittest.skipUnless(shutil.which("ffprobe"), "local ffprobe required for SSRF regression")
    def test_m3u8_playlist_cannot_make_ffprobe_fetch_a_local_http_url(self):
        # Rename the playlist to an accepted Dubbing suffix. Content probing,
        # not the client-controlled extension, must reject it without following
        # its remote segment URI.
        marker = "/probe-ssrf-segment.ts"
        target = f"http://127.0.0.1:{self.supplier.server_port}{marker}"
        playlist = (
            "#EXTM3U\n"
            "#EXT-X-VERSION:3\n"
            "#EXT-X-TARGETDURATION:1\n"
            "#EXT-X-MEDIA-SEQUENCE:0\n"
            "#EXTINF:1.0,\n"
            f"{target}\n"
            "#EXT-X-ENDLIST\n"
        )
        media_path = Path(self.temp.name) / "malicious-playlist.mp4"
        media_path.write_text(playlist, encoding="utf-8")
        before = list(self.supplier.state.events)
        del self.manager.inspect_media  # Exercise the production FFprobe code.
        # No HTTP playlist or segment request may be issued during probing.
        with self.assertRaises(vibi_jobs.DubbingJobError) as raised:
            self.manager.inspect_media(media_path)
        self.assertEqual(raised.exception.code, "invalid_media")
        self.assertFalse(any(marker in path for _, path in self.supplier.state.events[len(before):]))
        self.assertEqual(before, self.supplier.state.events)

    def test_real_wav_upload_is_probed_from_validated_suffix_without_supplier_calls(self):
        # The temporary source is saved as an opaque .source path, so FFprobe
        # must use the already-validated filename suffix, never a client path.
        del self.manager.inspect_media
        payload = io.BytesIO()
        with wave.open(payload, "wb") as writer:
            writer.setnchannels(1)
            writer.setsampwidth(2)
            writer.setframerate(8_000)
            writer.writeframes(struct.pack("<h", 0) * 1_600)
        wav = payload.getvalue()
        created = self.manager.submit(
            io.BytesIO(wav),
            file_size=len(wav),
            filename="clip.wav",
            content_type="audio/wav",
            source_language="en",
            target_language="zh",
            provider="minimax",
            voice_id="Wise_Woman",
        )
        self.assertAlmostEqual(created["duration_seconds"], 0.2, places=2)
        self.assertTrue(self.manager._paths(created["id"])[1].is_file())
        self.assertEqual(self.supplier.state.events, [])

    def test_ambiguous_paid_completion_is_not_retried_or_deleted(self):
        self.supplier.state.drop_complete_response = True
        created = self.submit(b"abcdefgh")
        self.run_upload(created["id"])
        state = self.manager._read(created["id"])
        self.assertTrue(state["outcome_unknown"])
        self.assertTrue(state["submission_started"])
        event_count = len(self.supplier.state.events)
        with self.assertRaises(vibi_jobs.DubbingJobError) as raised:
            self.manager.retry(created["id"])
        self.assertEqual(raised.exception.status, 409)
        with self.assertRaises(vibi_jobs.DubbingJobError) as raised:
            self.manager.delete(created["id"])
        self.assertEqual(raised.exception.status, 409)
        self.assertEqual(event_count, len(self.supplier.state.events))

    def test_retry_creates_a_new_provider_task_and_preserves_original_result_identity(self):
        created = self.submit(b"abcdefgh")
        self.run_upload(created["id"])
        self.manager.get(created["id"])
        retry = self.manager.retry(created["id"])
        self.assertNotEqual(created["id"], retry["id"])
        self.run_upload(retry["id"])
        self.assertEqual(self.supplier.state.complete_count, 2)
        self.assertEqual(
            self.manager._read(created["id"])["supplier_task_id"],
            "synthetic-vibi-task-0001",
        )
        self.assertEqual(
            self.manager._read(retry["id"])["supplier_task_id"],
            "synthetic-vibi-task-0002",
        )
        self.assertNotIn("/retry", [path for _, path in self.supplier.state.events])

    def test_completed_delete_stays_with_the_task_and_unlinks_its_private_upload(self):
        created = self.submit(b"abcdefgh")
        self.run_upload(created["id"])
        self.manager.get(created["id"])
        path, source = self.manager._paths(created["id"])
        self.assertTrue(source.is_file())
        self.manager.delete(created["id"])
        self.assertFalse(path.exists())
        self.assertFalse(source.exists())
        self.assertTrue(
            any(method == "DELETE" and route.endswith("/synthetic-vibi-task-0001") for method, route in self.supplier.state.events)
        )
        with self.assertRaises(vibi_jobs.DubbingJobError) as raised:
            self.manager.get(created["id"])
        self.assertEqual(raised.exception.status, 404)

    def test_untrusted_or_client_supplied_vibi_task_ids_cannot_be_read(self):
        for value in (
            "../synthetic-vibi-task-0001",
            "synthetic-vibi-task-0001",
            "%2e%2e%2fsynthetic-vibi-task-0001",
        ):
            with self.subTest(value=value), self.assertRaises(vibi_jobs.DubbingJobError):
                self.manager.get(value)
        self.assertEqual(self.supplier.state.events, [])

    def test_expired_source_bytes_are_pruned_but_paid_outcome_evidence_is_kept(self):
        now = [1_000]
        self.manager.clock = lambda: now[0]
        created = self.submit(b"abcdefgh")
        self.run_upload(created["id"])
        state = self.manager._read(created["id"])
        state.update(
            stage="outcome_unknown",
            submission_started=True,
            outcome_unknown=True,
            supplier_task_id=None,
            status="processing",
        )
        self.manager._write(state)
        state_path, source_path = self.manager._paths(created["id"])
        self.assertTrue(source_path.is_file())

        now[0] = state["expires_at"] + 1
        self.assertEqual(self.manager.prune_expired_sources(), 1)
        self.assertFalse(source_path.exists())
        evidence = self.manager._read(created["id"])
        self.assertTrue(state_path.exists())
        self.assertTrue(evidence["outcome_unknown"])
        self.assertTrue(evidence["submission_started"])
        self.assertTrue(evidence["source_expired"])
        with self.assertRaises(vibi_jobs.DubbingJobError) as raised:
            self.manager.retry(created["id"])
        self.assertEqual(raised.exception.status, 409)
        self.assertEqual(self.supplier.state.complete_count, 1)

    def test_expired_completed_task_keeps_history_but_cannot_retry_missing_source(self):
        now = [1_000]
        self.manager.clock = lambda: now[0]
        created = self.submit(b"abcdefgh")
        self.run_upload(created["id"])
        self.assertEqual(self.manager.get(created["id"])["status"], "completed")
        state = self.manager._read(created["id"])
        state_path, source_path = self.manager._paths(created["id"])
        self.assertTrue(source_path.is_file())

        now[0] = state["expires_at"] + 1
        self.assertEqual(self.manager.prune_expired_sources(), 1)
        self.assertFalse(source_path.exists())
        self.assertTrue(state_path.exists())
        self.assertEqual(self.manager._read(created["id"])["status"], "completed")
        with self.assertRaises(vibi_jobs.DubbingJobError) as raised:
            self.manager.retry(created["id"])
        self.assertEqual(raised.exception.status, 410)
        self.assertEqual(self.supplier.state.complete_count, 1)

    def test_source_cache_byte_limit_rejects_new_upload_and_preserves_old_source(self):
        with mock.patch.object(vibi_jobs, "MAX_CACHED_SOURCE_BYTES", 12):
            created = self.submit(b"12345678")
            state_path, source_path = self.manager._paths(created["id"])
            self.assertEqual(source_path.stat().st_size, 8)
            with self.assertRaises(vibi_jobs.DubbingJobError) as raised:
                self.submit(b"12345")
            self.assertEqual(raised.exception.status, 507)
            self.assertTrue(state_path.exists())
            self.assertTrue(source_path.exists())
            self.assertEqual(list(self.manager.directory.glob("*.source")), [source_path])
            self.assertEqual(self.supplier.state.events, [])


class DubbingRecoveryTests(unittest.TestCase):
    """Exercise submit/get/start without opening supplier or loopback sockets."""

    def setUp(self):
        work = tempfile.TemporaryDirectory(prefix="vibi-recovery-")
        self.addCleanup(work.cleanup)
        self.directory = work.name
        self.now = 1000
        self.calls = []
        self.workers = []
        self.completion = (202, {"task_id": "synthetic-task-0001"})
        self.manager = self.new_manager()
        thread = mock.patch.object(vibi_jobs.threading, "Thread", side_effect=self.worker)
        thread.start()
        self.addCleanup(thread.stop)
        network = mock.patch.object(socket, "create_connection", side_effect=AssertionError("network forbidden"))
        network.start()
        self.addCleanup(network.stop)

    def new_manager(self):
        manager = vibi_jobs.DubbingJobManager(
            SimpleNamespace(base_url="https://supplier.example.invalid", api_key=FAKE_KEY),
            SimpleNamespace(), self.directory, queue_limit=1, clock=lambda: self.now,
        )
        manager.inspect_media = lambda *_args, **_kwargs: 1.0
        manager._raw = self.supplier_request
        return manager

    def worker(self, *, target, args, **_kwargs):
        return SimpleNamespace(start=lambda: self.workers.append((target, args)))

    def supplier_request(self, method, path, body=None, content_type=None, **_kwargs):
        action = path.rsplit("/", 1)[-1]
        if method == "GET":
            self.calls.append(("history", None))
            return 200, b'{"status":"completed","credits_deducted":2}'
        index = None
        if action == "chunk":
            envelope = b"Content-Type: " + content_type.encode() + b"\r\nMIME-Version: 1.0\r\n\r\n"
            message = email.parser.BytesParser(policy=email.policy.default).parsebytes(envelope + body)
            fields = {part.get_param("name", header="content-disposition"): part.get_payload(decode=True) for part in message.iter_parts()}
            index = int(fields["index"])
        self.calls.append((action, index))
        if action == "init":
            return 200, b'{"upload_id":"synthetic-upload-0001","chunk_size":4}'
        if action == "chunk":
            return 200, b'{}'
        if action == "complete":
            if isinstance(self.completion, Exception):
                raise self.completion
            status, payload = self.completion
            return status, json.dumps(payload).encode()
        self.fail("unexpected supplier request")

    def submit(self):
        return self.manager.submit(
            io.BytesIO(b"abcdefgh"), file_size=8, filename="sample.mp3",
            content_type="audio/mpeg", source_language="en", target_language="zh",
            voice_id="Wise_Woman",
        )["id"]

    def finish(self, job_id):
        self.manager.get(job_id)
        while self.workers:
            target, args = self.workers.pop(0)
            target(*args)
        return self.manager.get(job_id, trigger=False)

    def test_full_queue_releases_job_lock_for_the_next_poll(self):
        job_id = self.submit()
        self.assertTrue(self.manager.queue.acquire(blocking=False))
        self.assertEqual(self.manager.get(job_id)["status"], "pending")
        self.manager.queue.release()
        self.assertEqual(self.finish(job_id)["status"], "completed")
        self.assertEqual(self.calls.count(("complete", None)), 1)

    def test_start_failures_release_job_lock_and_queue_permit(self):
        for failure in ("state_write", "thread_construct", "thread_start"):
            with self.subTest(failure=failure):
                self.manager = self.new_manager()
                job_id = self.submit()
                if failure == "state_write":
                    patch = mock.patch.object(self.manager, "_write", side_effect=OSError("synthetic disk failure"))
                elif failure == "thread_construct":
                    patch = mock.patch.object(vibi_jobs.threading, "Thread", side_effect=RuntimeError("synthetic thread failure"))
                else:
                    patch = mock.patch.object(vibi_jobs.threading, "Thread", return_value=SimpleNamespace(start=mock.Mock(side_effect=RuntimeError("synthetic start failure"))))
                with patch, self.assertRaises((OSError, RuntimeError)):
                    self.manager.get(job_id)
                self.assertEqual(self.finish(job_id)["status"], "completed")

    def test_restart_resumes_confirmed_upload_progress_via_get(self):
        for stage, uploaded in (("initializing", 0), ("uploading", 1), ("uploading", 2)):
            with self.subTest(stage=stage, uploaded=uploaded):
                job_id = self.submit()
                state = self.manager._read(job_id)
                state.update(stage=stage, status="processing", supplier_upload_id="synthetic-upload-0001",
                             chunk_size=4, chunk_count=2, uploaded_chunks=uploaded)
                self.manager._write(state)
                self.manager = self.new_manager()
                self.calls.clear()
                self.assertEqual(self.finish(job_id)["status"], "completed")
                expected = [("init", None)] if stage == "initializing" else []
                expected += [("chunk", index) for index in range(uploaded, 2)]
                expected.append(("complete", None))
                self.assertEqual([call for call in self.calls if call[0] != "history"], expected)

    def test_repeated_poll_does_not_start_an_active_upload_twice(self):
        job_id = self.submit()
        self.manager.get(job_id)
        self.manager.get(job_id)
        self.assertEqual(len(self.workers), 1)
        self.assertEqual(self.finish(job_id)["status"], "completed")
        self.assertEqual(self.calls.count(("complete", None)), 1)

    def test_explicit_completion_rejection_is_failed_and_deletable(self):
        self.completion = (400, {"error": "synthetic supplier rejection"})
        job_id = self.submit()
        result = self.finish(job_id)
        self.assertEqual(result["status"], "failed")
        self.assertFalse(result["outcome_unknown"])
        self.assertEqual(result["detail_error"], "synthetic supplier rejection")
        self.manager.get(job_id)
        self.assertEqual(self.calls.count(("complete", None)), 1)
        self.manager.delete(job_id)
        with self.assertRaises(vibi_jobs.DubbingJobError):
            self.manager.get(job_id)

    def test_unknown_completion_is_never_replayed_after_restart(self):
        for completion in (RuntimeError("synthetic lost response"), (408, {}), (425, {}), (429, {}), (500, {})):
            with self.subTest(completion=completion):
                job_id = self.submit()
                self.completion = completion
                self.calls.clear()
                result = self.finish(job_id)
                self.assertTrue(result["outcome_unknown"])
                self.manager = self.new_manager()
                self.manager.get(job_id)
                self.assertEqual(self.calls.count(("complete", None)), 1)
                self.assertEqual(self.workers, [])
                for action in (self.manager.retry, self.manager.delete):
                    with self.assertRaises(vibi_jobs.DubbingJobError) as raised:
                        action(job_id)
                    self.assertEqual(raised.exception.status, 409)

    def test_crash_after_submission_marker_never_replays_complete(self):
        for stage in ("submission_started", "uploading", "initializing"):
            with self.subTest(stage=stage):
                job_id = self.submit()
                state = self.manager._read(job_id)
                self.manager._update(state, stage=stage, status="processing", submission_started=True)
                # A live worker may still be waiting for its completion response.
                with self.manager._lock_for(job_id):
                    self.assertFalse(self.manager.get(job_id)["outcome_unknown"])
                self.manager = self.new_manager()
                self.assertTrue(self.manager.get(job_id)["outcome_unknown"])
                self.assertEqual(self.workers, [])
                self.assertEqual(self.calls, [])

    def test_rejected_start_releases_lock_for_expired_and_terminal_jobs(self):
        for stage in ("expired", "submitted"):
            with self.subTest(stage=stage):
                job_id = self.submit()
                state = self.manager._read(job_id)
                if stage == "expired":
                    state["expires_at"] = self.now - 1
                else:
                    state.update(stage=stage, submission_started=True)
                self.manager._write(state)
                self.assertFalse(self.manager.start(job_id))
                self.assertFalse(self.manager._lock_for(job_id).locked())
                self.assertTrue(self.manager.queue.acquire(blocking=False))
                self.manager.queue.release()


if __name__ == "__main__":
    unittest.main()
