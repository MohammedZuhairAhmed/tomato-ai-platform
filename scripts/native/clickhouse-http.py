"""Runs the real ClickHouse engine (the `chdb` package) behind ClickHouse's HTTP interface.

Only for machines without Docker: tests and local development. Production and docker compose use the
official ClickHouse server.   python clickhouse-http.py <data dir> <port>
"""
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from chdb import session

data_dir, port = sys.argv[1], int(sys.argv[2])
db = session.Session(data_dir)
lock = threading.Lock()
# Transport options of the HTTP interface, not query settings.
IGNORED = {"query", "database", "query_id", "session_id", "session_timeout", "default_format", "role", "user", "password"}


def quote(value: str) -> str:
    return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def reply(self, status: int, body: bytes, ctype: str = "text/plain; charset=UTF-8") -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if status != 200:
            self.send_header("X-ClickHouse-Exception-Code", "1")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if urlparse(self.path).path == "/ping":
            return self.reply(200, b"Ok.\n")
        self.run()

    def do_POST(self) -> None:
        self.run()

    def run(self) -> None:
        if "chunked" in (self.headers.get("Transfer-Encoding") or ""):
            raw = b""
            while (size := int(self.rfile.readline().split(b";")[0], 16)) > 0:
                raw += self.rfile.read(size)
                self.rfile.readline()
            self.rfile.readline()
        else:
            raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        q = {k: v[0] for k, v in parse_qs(urlparse(self.path).query, keep_blank_values=True).items()}
        sql = (q["query"] + "\n" if "query" in q else "") + raw.decode()
        params = {k[6:]: v for k, v in q.items() if k.startswith("param_")}
        settings = {k: v for k, v in q.items() if k not in IGNORED and not k.startswith("param_")}
        try:
            with lock:
                if params:
                    db.query("SET " + ", ".join(f"param_{k} = {quote(v)}" for k, v in params.items()))
                if settings:
                    db.query("SET " + ", ".join(f"{k} = {quote(v)}" for k, v in settings.items()))
                out = db.query(sql, q.get("default_format", "TabSeparated")).bytes()
            self.reply(200, out or b"")
        except Exception as e:  # noqa: BLE001 - every engine error goes back to the client as text
            self.reply(500, str(e).encode())

    def log_message(self, *args) -> None:
        pass


ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
