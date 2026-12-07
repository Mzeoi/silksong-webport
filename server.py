#!/usr/bin/env python3
"""Unity WebGL build launcher.

Serves this folder over HTTP. The home page (/) lists the builds named in
builds.json (home.html: picks a build by device memory, remembers the choice).
Edit builds.json or home.html and refresh the page — no restart needed.

Usage:  python3 server.py [port] [--lan]
        default port 8080, bound to 127.0.0.1; --lan binds 0.0.0.0 so other
        devices on your network can open it.
"""
import mimetypes
import os
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent

mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/octet-stream", ".data")
mimetypes.add_type("application/octet-stream", ".bundle")


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def do_GET(self):
        if self.path.split("?")[0] in ("/", "/index.html"):
            data = (ROOT / "home.html").read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        super().do_GET()

    def end_headers(self):
        path = self.path.split("?")[0]
        # Pre-compressed Unity builds (.gz / .br) need Content-Encoding.
        if path.endswith(".gz"):
            self.send_header("Content-Encoding", "gzip")
        elif path.endswith(".br"):
            self.send_header("Content-Encoding", "br")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def guess_type(self, path):
        p = str(path)
        if p.endswith((".gz", ".br")):
            p = p[:-3]
        return mimetypes.guess_type(p)[0] or "application/octet-stream"

    def log_message(self, fmt, *args):
        if not self.path.endswith(".bundle"):
            super().log_message(fmt, *args)


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    port = int(args[0]) if args else 8080
    host = "0.0.0.0" if "--lan" in sys.argv else "127.0.0.1"
    print(f"Serving {ROOT}\nOpen http://localhost:{port}/")
    ThreadingHTTPServer((host, port), Handler).serve_forever()
