import http.client
import json
import threading
import unittest
from http.server import ThreadingHTTPServer

import eleven_compat
import vibi_tts


class HTTPErrorConnectionTests(unittest.TestCase):
    def setUp(self):
        self.servers = []

    def tearDown(self):
        for server, thread in self.servers:
            server.shutdown()
            server.server_close()
            thread.join(timeout=3)

    def connect(self, handler):
        server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
        server.app = object()  # Invalid requests must never call a provider.
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.servers.append((server, thread))
        connection = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=3)
        self.addCleanup(connection.close)
        return connection

    def post(self, connection, path, body, headers=None):
        connection.request('POST', path, body, {'Content-Type': 'application/json', **(headers or {})})
        response = connection.getresponse()
        payload = response.read()
        return response.status, response.getheader('Connection'), payload

    def test_chat_request_returns_a_clear_terminal_error_and_does_not_poison_the_next_request(self):
        connection = self.connect(vibi_tts.Handler)
        body = json.dumps({'model': 'eleven-flash-v2.5', 'messages': [{'role': 'user', 'content': 'fixture'}]}, separators=(',', ':'))
        first = self.post(connection, '/v1/chat/completions', body)
        second = self.post(connection, '/v1/chat/completions', body)
        self.assertEqual([first[0], second[0]], [400, 400])
        self.assertEqual(first[1], 'close')
        self.assertIn('/v1/audio/speech', json.loads(first[2])['error']['message'])

    def test_unknown_route_closes_the_unread_body_and_preserves_the_following_request(self):
        connection = self.connect(vibi_tts.Handler)
        first = self.post(connection, '/unknown', '{"fixture":true}')
        second = self.post(connection, '/unknown', '{"fixture":true}')
        self.assertEqual([first[0], second[0]], [404, 404])
        self.assertEqual(first[1], 'close')

    def test_speech_path_must_match_the_complete_endpoint(self):
        connection = self.connect(vibi_tts.Handler)
        status, closed, _ = self.post(connection, '/v1/audio/speech-extra', '{"model":"tts-1","input":"fixture"}')
        self.assertEqual(status, 404)
        self.assertEqual(closed, 'close')

    def test_invalid_content_length_returns_json_and_keeps_the_server_usable(self):
        connection = self.connect(vibi_tts.Handler)
        status, closed, payload = self.post(connection, '/v1/audio/speech', '{}', {'Content-Length': 'invalid'})
        self.assertEqual(status, 400)
        self.assertEqual(closed, 'close')
        self.assertIn('error', json.loads(payload))
        self.assertEqual(self.post(connection, '/unknown', '{}')[0], 404)

    def test_oversized_body_is_rejected_without_reusing_its_connection(self):
        connection = self.connect(vibi_tts.Handler)
        status, closed, _ = self.post(connection, '/v1/audio/speech', '{}', {'Content-Length': str(vibi_tts.MAX_BODY + 1)})
        self.assertEqual(status, 400)
        self.assertEqual(closed, 'close')

    def test_compatibility_auth_error_does_not_poison_the_next_request(self):
        connection = self.connect(eleven_compat.Handler)
        first = self.post(connection, '/v1/text-to-speech/fixture-voice', '{"text":"fixture"}')
        second = self.post(connection, '/v1/text-to-speech/fixture-voice', '{"text":"fixture"}')
        self.assertEqual([first[0], second[0]], [401, 401])
        self.assertEqual(first[1], 'close')

    def test_compatibility_invalid_length_returns_a_structured_error(self):
        connection = self.connect(eleven_compat.Handler)
        status, closed, payload = self.post(connection, '/v1/text-to-speech/fixture-voice', '{}', {'Content-Length': 'invalid', 'xi-api-key': 'fixture-only-key'})
        self.assertEqual(status, 400)
        self.assertEqual(closed, 'close')
        self.assertIn('detail', json.loads(payload))


if __name__ == '__main__':
    unittest.main()
