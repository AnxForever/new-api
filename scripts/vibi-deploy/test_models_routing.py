"""Exercise the actual nginx fragments against isolated HTTP backends."""

from __future__ import annotations

import json
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class BackendHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"backend": self.server.backend_name, "path": self.path}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_POST = do_GET
    do_OPTIONS = do_GET

    def log_message(self, *_args):
        pass


@unittest.skipUnless(shutil.which("nginx"), "nginx executable is required")
class ModelsRoutingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.backends = []
        for name in ("newapi", "eleven"):
            backend = ThreadingHTTPServer(("127.0.0.1", 0), BackendHandler)
            backend.backend_name = name
            threading.Thread(target=backend.serve_forever, daemon=True).start()
            cls.backends.append(backend)
        cls.temp = tempfile.TemporaryDirectory(prefix="eleven-nginx-")
        folder = Path(cls.temp.name)
        fragments = Path(__file__).resolve().parent
        maps = (fragments / "eleven-models-map.conf").read_text()
        locations = (fragments / "eleven-models-location.conf").read_text()
        for original, backend in zip((3000, 8091), cls.backends):
            replacement = str(backend.server_port)
            maps = maps.replace(f":{original}", f":{replacement}")
            locations = locations.replace(f":{original}", f":{replacement}")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            cls.port = sock.getsockname()[1]
        config = folder / "nginx.conf"
        config.write_text(
            f"pid {folder}/nginx.pid;\n"
            f"error_log {folder}/error.log;\n"
            "events {}\nhttp {\naccess_log off;\n"
            "limit_req_zone $binary_remote_addr zone=general:1m rate=1000r/s;\n"
            f"{maps}\nserver {{ listen 127.0.0.1:{cls.port};\n"
            f"{locations}\nlocation / {{ proxy_pass http://127.0.0.1:{cls.backends[0].server_port}; }}\n"
            "}\n}\n"
        )
        cls.nginx = subprocess.Popen(
            ["nginx", "-p", str(folder) + "/", "-c", str(config), "-g", "daemon off;"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if cls.nginx.poll() is not None:
                raise AssertionError(cls.nginx.stderr.read().decode())
            try:
                with socket.create_connection(("127.0.0.1", cls.port), timeout=0.1):
                    return
            except OSError:
                time.sleep(0.02)
        raise AssertionError("isolated nginx did not start")

    @classmethod
    def tearDownClass(cls):
        cls.nginx.terminate()
        cls.nginx.wait(timeout=5)
        cls.nginx.stderr.close()
        for backend in cls.backends:
            backend.shutdown()
            backend.server_close()
        cls.temp.cleanup()

    def test_protocol_routing_and_existing_clients(self):
        cases = [
            ("GET", "/v1/models", {}, "newapi"),
            ("GET", "/v1/models", {"Authorization": "Bearer fixture"}, "newapi"),
            ("GET", "/v1/models", {"xi-api-key": "fixture"}, "eleven"),
            ("GET", "/v1/models?page=1", {"xi-api-key": "fixture"}, "eleven"),
            ("GET", "/v1/models", {"xi-api-key": "fixture", "Authorization": "Bearer fixture"}, "newapi"),
            ("GET", "/v1/models", {"xi-api-key": "fixture", "x-api-key": "fixture", "anthropic-version": "2023-06-01"}, "newapi"),
            ("GET", "/v1/models", {"xi-api-key": "fixture", "x-goog-api-key": "fixture"}, "newapi"),
            ("GET", "/v1/models?key=fixture", {"xi-api-key": "fixture"}, "newapi"),
            ("OPTIONS", "/v1/models", {"Access-Control-Request-Headers": "content-type, XI-API-KEY"}, "eleven"),
            ("OPTIONS", "/v1/models", {"Access-Control-Request-Headers": "authorization"}, "newapi"),
            ("POST", "/v1/models", {"xi-api-key": "fixture"}, "newapi"),
            ("GET", "/v2/voices?page_size=3", {"xi-api-key": "fixture"}, "eleven"),
            ("GET", "/v1/chat/completions", {"Authorization": "Bearer fixture"}, "newapi"),
            ("GET", "/v1/audio/speech", {"Authorization": "Bearer fixture"}, "newapi"),
        ]
        for method, path, headers, expected in cases:
            with self.subTest(method=method, path=path, headers=tuple(headers)):
                request = urllib.request.Request(
                    f"http://127.0.0.1:{self.port}{path}", method=method, headers=headers
                )
                with urllib.request.urlopen(request, timeout=3) as response:
                    body = json.load(response)
                self.assertEqual(body["backend"], expected)
                self.assertEqual(body["path"], path)


if __name__ == "__main__":
    unittest.main()
