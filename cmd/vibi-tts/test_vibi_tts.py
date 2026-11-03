#!/usr/bin/env python3
"""Focused tests for the Vibi adapter's routing and library normalisation."""
import json
import os
import tempfile
import unittest

import vibi_tts as mod


class FakeClient:
    def __init__(self, poll_results, audio=b"mp3-bytes"):
        self.poll_results = list(poll_results)
        self.audio_bytes = audio
        self.submits = []
        self.calls = []

    def submit(self, target, provider, model, voice, text, settings=None, language=None):
        self.submits.append(target.base_url)
        self.calls.append(
            {
                "provider": provider,
                "model": model,
                "voice": voice,
                "language": language,
                "settings": settings,
            }
        )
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


class FakeLibraryClient:
    """Stands in for Client.request for library calls."""

    def __init__(self, payload):
        self.payload = payload
        self.urls = []

    def request(self, method, url, api_key, body=None, timeout=None):
        self.urls.append(url)
        return 200, json.dumps(self.payload).encode()


def make_library_server(payload):
    os.environ["VIBI_API_KEY"] = "test-key"
    os.environ["VIBI_CACHE_DIR"] = tempfile.mkdtemp()
    cfg = mod.Config("127.0.0.1:0")
    server = mod.Server(cfg)
    client = FakeLibraryClient(payload)
    server.client = client
    return server, client


SYSTEM_VOICE = {
    "voice_id": "423614631592154",
    "voice_name": "Soothing Host - Soft,Breathy,Soothing",
    "tag_list": [
        "Chinese (Mandarin)",
        "Standard",
        "Female",
        "Young",
        "Podcast & Social Media",
        "Audiobooks & Novels",
    ],
    "sample_audio": "https://cdn.example/voice.mp3",
    "description": "A soft late-night female broadcast tone.",
    "uniq_id": "Chinese_wenrounvxing",
}


class MinimaxLibraryTests(unittest.TestCase):
    def tearDown(self):
        for key in ("VIBI_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def test_system_voices_are_normalised(self):
        server, client = make_library_server(
            {"voice_list": [SYSTEM_VOICE], "total": 1, "has_more": False}
        )
        payload = server.library("minimax")
        self.assertEqual(payload["source"], "minimax")
        self.assertFalse(payload["has_more"])
        self.assertIn("/v1/minimax/system-voices", client.urls[0])
        voice = payload["voices"][0]
        self.assertEqual(voice["source"], "minimax")
        self.assertEqual(voice["voice_id"], "423614631592154")
        self.assertEqual(voice["name"], SYSTEM_VOICE["voice_name"])
        self.assertEqual(voice["preview_url"], "https://cdn.example/voice.mp3")
        self.assertEqual(voice["labels"]["language"], "Chinese (Mandarin)")
        self.assertEqual(voice["labels"]["gender"], "Female")
        self.assertEqual(voice["labels"]["accent"], "Standard")
        self.assertEqual(voice["labels"]["age"], "Young")
        self.assertIn("Podcast & Social Media", voice["labels"]["use_case"])

    def test_language_filter_is_forwarded_and_gender_is_local(self):
        server, client = make_library_server(
            {
                "voice_list": [
                    SYSTEM_VOICE,
                    {
                        "voice_id": "380426458095854",
                        "voice_name": "Deep Storyteller",
                        "tag_list": ["English", "US (General)", "Male"],
                    },
                ],
                "total": 2,
                "has_more": True,
            }
        )
        payload = server.library(
            "minimax", page=1, gender="female", language="Chinese (Mandarin)"
        )
        self.assertIn("language=Chinese+%28Mandarin%29", client.urls[0])
        self.assertIn("page=1", client.urls[0])
        self.assertTrue(payload["has_more"])
        self.assertEqual([v["voice_id"] for v in payload["voices"]], ["423614631592154"])


class MinimaxRoutingTests(unittest.TestCase):
    def tearDown(self):
        for key in ("VIBI_API_KEY", "VIBI_CACHE_DIR"):
            os.environ.pop(key, None)

    def test_numeric_voice_routes_to_minimax(self):
        server, client = make_server([None])
        server.synthesize("eleven-v4", "423614631592154", "hello")
        call = client.calls[0]
        self.assertEqual(call["provider"], "minimax")
        self.assertEqual(call["model"], mod.MINIMAX_MODEL)
        self.assertEqual(call["language"], "zh")

    def test_language_label_becomes_a_code(self):
        self.assertEqual(mod.normalize_language("Chinese (Mandarin)"), "zh")
        self.assertEqual(mod.normalize_language("English"), "en")
        self.assertEqual(mod.normalize_language("zh-CN"), "zh-CN")
        self.assertEqual(mod.normalize_language(""), "")
        with self.assertRaises(ValueError):
            mod.normalize_language("not a language")


if __name__ == "__main__":
    unittest.main()
