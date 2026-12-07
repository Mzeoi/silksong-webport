#!/usr/bin/env python3
"""Unity WebGL build launcher.

Serves this folder over HTTP. The home page (/) lists the builds named in
builds.json (folder, name, description); click one to load it. Edit
builds.json and refresh the page — no restart needed.

Usage:  python3 server.py [port] [--lan]
        default port 8080, bound to 127.0.0.1; --lan binds 0.0.0.0 so other
        devices on your network can open it.
"""
import html
import json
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


def load_builds():
    """Read builds.json: which builds appear on the home page, in order, with descriptions."""
    cfg = ROOT / "builds.json"
    if not cfg.is_file():
        return []
    return [b for b in json.loads(cfg.read_text(encoding="utf-8"))
            if (ROOT / b["folder"] / "index.html").is_file()]


def home_page():
    items = []
    for b in load_builds():
        folder = html.escape(b["folder"], quote=True)
        name = html.escape(b.get("name") or b["folder"])
        desc = html.escape(b.get("description", "")).replace("\n", "<br>")
        items.append(f'<li><a href="/{folder}/">{name}</a><p>{desc}</p></li>')
    body = "".join(items) or "<li>builds.json 里没有可用的 build</li>"
    return f"""<!DOCTYPE html>
<html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Builds</title>
<style>
  body {{ font: 16px/1.6 -apple-system, system-ui, sans-serif; max-width: 560px; margin: 80px auto; padding: 0 20px; color: #222; }}
  h1 {{ font-size: 20px; font-weight: 500; margin-bottom: 40px; }}
  ul {{ list-style: none; padding: 0; }}
  li {{ margin-bottom: 32px; }}
  a {{ color: inherit; font-weight: 500; }}
  p {{ margin: 4px 0 0; color: #777; }}
</style></head>
<body><h1>Builds</h1><ul>{body}</ul></body></html>"""


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def do_GET(self):
        if self.path.split("?")[0] in ("/", "/index.html"):
            data = home_page().encode()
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
