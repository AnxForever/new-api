import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import vibi_tts


class VoiceLibraryTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.server = vibi_tts.Server(SimpleNamespace(
            proxy="", max_in_flight=2, cache_dir=Path(self.directory.name),
            primary=vibi_tts.Upstream("https://supplier.example.test", "fixture-key"),
        ))

    def test_shared_library_forwards_filters_and_normalizes_playable_items(self):
        payload = {"voices": [{"voice_id": "voice-1", "name": "Narrator",
            "preview_url": "https://audio.example.test/preview.mp3", "gender": "female",
            "language": "zh"}, None, {"name": "Missing ID"}], "has_more": True}
        with patch.object(self.server.client, "request", return_value=(200, json.dumps(payload).encode())) as request:
            result = self.server.library("shared", "narrator", 2, 30, "female", "zh")
        query = parse_qs(urlsplit(request.call_args.args[1]).query)
        self.assertEqual(query["page"], ["2"])
        self.assertEqual(query["gender"], ["female"])
        self.assertEqual(query["required_languages"], ["zh"])
        self.assertEqual(query["search"], ["narrator"])
        self.assertEqual(len(result["voices"]), 1)
        self.assertEqual(result["voices"][0]["labels"]["language"], "zh")
        self.assertEqual(result["voices"][0]["preview_url"], "https://audio.example.test/preview.mp3")
        self.assertTrue(result["has_more"])

    def test_premade_catalog_never_offers_a_duplicate_next_page(self):
        with patch.object(self.server.client, "request", return_value=(200, b'{"voices":[],"has_more":true}')) as request:
            result = self.server.library("default")
        self.assertFalse(result["has_more"])
        self.assertNotIn("page", parse_qs(urlsplit(request.call_args.args[1]).query))

    def test_repeated_catalog_request_reuses_the_cached_response(self):
        with patch.object(self.server.client, "request", return_value=(200, b'{"voices":[]}')) as request:
            first = self.server.library("default")
            second = self.server.library("default")
        self.assertEqual(first, second)
        request.assert_called_once()

    def test_expired_catalog_remains_available_when_the_provider_is_unreachable(self):
        with patch.object(self.server.client, "request", return_value=(200, b'{"voices":[]}')):
            expected = self.server.library("default")
        with patch("vibi_tts.time.time", return_value=10**12), patch.object(
            self.server.client, "request", side_effect=RuntimeError("offline")
        ):
            actual = self.server.library("default")
        self.assertEqual(actual, expected)

    def test_malformed_provider_response_is_an_error_without_a_cached_catalog(self):
        with patch.object(self.server.client, "request", return_value=(200, b'{"voices":null}')):
            with self.assertRaisesRegex(RuntimeError, "unexpected voice library payload"):
                self.server.library("default")


if __name__ == "__main__":
    unittest.main()
