#!/usr/bin/env python3
"""Focused tests for the retry/failover path in the Vibi adapter."""
import os
import tempfile
import unittest

import vibi_tts as mod


class FakeClient:
    def __init__(self, poll_results, audio=b"mp3-bytes"):
        self.poll_results = list(poll_results)
        self.audio_bytes = audio
        self.submits = []

    def submit(self, target, provider, model, voice, text, settings=None, language=None):
        self.submits.append(target.base_url)
        return f"task-{len(self.submits)}"

    def poll(self, target, task_id):
        result = self.poll_results.pop(0) if self.poll_results else None
        if isinstance(result, Exception):
            raise result
        return "http://audio.example/task.mp3", 3

    def audio(self, audio_url):
        return self.audio_bytes


def make_server(poll_results, retries=1):
    os.environ["VIBI_API_KEY"] = "test-key"
    os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
    cfg = mod.Config("127.0.0.1:0")
    cfg.task_retries = retries
    cfg.task_retry_delay = 0.001
    server = mod.Server(cfg)
    client = FakeClient(poll_results)
    server.client = client
    return server, client


class GenerateRetryTests(unittest.TestCase):
    def tearDown(self):
        for key in ("VIBI_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def test_transient_task_failure_is_retried(self):
        server, client = make_server(
            [mod.TaskFailed("Generation failed, please try again."), None]
        )
        data, source = server.generate(
            "elevenlabs", "eleven_v4", "testvoice", "hello"
        )
        self.assertEqual(data, b"mp3-bytes")
        self.assertEqual(len(client.submits), 2)
        self.assertIn("provider=elevenlabs", source)

    def test_deterministic_task_failure_is_not_retried(self):
        server, client = make_server([mod.TaskFailed("voice not found")])
        with self.assertRaises(mod.TaskFailed):
            server.generate("elevenlabs", "eleven_v4", "testvoice", "hello")
        self.assertEqual(len(client.submits), 1)

    def test_falls_back_after_primary_retries_are_exhausted(self):
        server, client = make_server(
            [
                mod.TaskFailed("Generation failed, please try again."),
                mod.TaskFailed("Generation failed, please try again."),
                None,
            ]
        )
        server.cfg.fallback = mod.Upstream("http://fallback.example", "fallback-key")
        data, _ = server.generate("elevenlabs", "eleven_v4", "testvoice", "hello")
        self.assertEqual(data, b"mp3-bytes")
        self.assertEqual(client.submits[-1], "http://fallback.example")
        self.assertEqual(len(client.submits), 3)

    def test_timeout_is_not_retried(self):
        server, client = make_server([TimeoutError("timed out after 120s")])
        with self.assertRaises(TimeoutError):
            server.generate("elevenlabs", "eleven_v4", "testvoice", "hello")
        self.assertEqual(len(client.submits), 1)

    def test_synthesize_uses_retry_path_and_caches(self):
        server, client = make_server(
            [mod.TaskFailed("Generation failed, please try again."), None]
        )
        data, source = server.synthesize("eleven-v4", "testvoice", "same line")
        self.assertEqual(data, b"mp3-bytes")
        self.assertNotEqual(source, "cache")
        cached, cached_source = server.synthesize("eleven-v4", "testvoice", "same line")
        self.assertEqual(cached, b"mp3-bytes")
        self.assertEqual(cached_source, "cache")
        self.assertEqual(len(client.submits), 2)


if __name__ == "__main__":
    unittest.main()
