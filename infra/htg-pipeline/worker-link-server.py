#!/usr/bin/env python3
"""Private, bounded transport for HTG's existing bridge files; bind loopback only."""
import hmac, json, os, re, stat, tempfile, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, parse_qs

ROOT = Path(os.environ["HTG_BRIDGE_ROOT"]).resolve(strict=True)
TOKEN = Path(os.environ["HTG_BRIDGE_TOKEN_FILE"]).read_text().strip()
if len(TOKEN) < 32:
    raise RuntimeError("Missing strong bridge token")
PORT = int(os.environ.get("HTG_BRIDGE_PORT", "18771"))
HEX_FILE = re.compile(r"[0-9a-f]{64}\.json\Z")
UUID_FILE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json\Z")
DIRS = {"scopes", "status", "wakeups", "wake-receipts", "requests", "receipts", "thumbnail-inputs", "thumbnail-claims"}
WRITABLE = {"requests", "wake-receipts", "thumbnail-claims"}
LISTABLE = {"wakeups", "wake-receipts"}
MAX = 2_000_000

def valid_name(directory, name):
    return directory in DIRS and bool((UUID_FILE if directory in {"requests", "receipts"} else HEX_FILE).fullmatch(name))

def open_dir(directory):
    if directory not in DIRS:
        raise ValueError("invalid directory")
    return os.open(ROOT / directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)

def read_file(directory, name, maximum):
    if not valid_name(directory, name) or not 1 <= maximum <= MAX:
        raise ValueError("invalid file")
    dfd = open_dir(directory)
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dfd)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_size > maximum or st.st_mode & 0o077:
                raise ValueError("invalid private file")
            with os.fdopen(fd, "rb", closefd=False) as reader:
                raw = reader.read(maximum + 1)
            if len(raw) > maximum:
                raise ValueError("oversize")
            json.loads(raw)
            return raw
        finally:
            os.close(fd)
    finally:
        os.close(dfd)

def write_file(directory, name, raw):
    if directory not in WRITABLE or not valid_name(directory, name) or len(raw) > 300_000:
        raise ValueError("invalid write")
    value = json.loads(raw)
    key = "request_id" if directory == "requests" else "key"
    if not isinstance(value, dict) or value.get(key) != name[:-5]:
        raise ValueError("identity mismatch")
    if directory == "requests":
        required = {"request_id", "action", "botId", "spaceId", "userId", "runId"}
        if not required.issubset(value) or value["action"] not in {"start", "preview", "package", "plan", "analysis", "warehouse", "retry", "reject", "cancel", "thumbnail_result"}:
            raise ValueError("invalid request")
    if directory == "thumbnail-claims": (ROOT / directory).mkdir(mode=0o700, exist_ok=True)
    dfd = open_dir(directory)
    tmp = "." + uuid.uuid4().hex + ".tmp"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dfd)
        with os.fdopen(fd, "wb") as writer:
            writer.write(raw)
            writer.flush()
            os.fsync(writer.fileno())
        try:
            os.link(tmp, name, src_dir_fd=dfd, dst_dir_fd=dfd, follow_symlinks=False)
        except FileExistsError:
            if read_file(directory, name, 300_000) != raw:
                raise
        os.fsync(dfd)
    finally:
        try:
            os.unlink(tmp, dir_fd=dfd)
        except FileNotFoundError:
            pass
        os.close(dfd)

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def setup(self):
        super().setup()
        self.connection.settimeout(15)
    def log_message(self, fmt, *args):
        pass
    def reply(self, code, raw):
        if not isinstance(raw, bytes):
            raw = json.dumps(raw, separators=(",", ":")).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)
        self.close_connection = True

    def handle_request(self, method):
        if not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + TOKEN):
            return self.reply(401, {"error":"unauthorized"})
        parts = urlsplit(self.path)
        seg = parts.path.split("/")
        try:
            if method == "GET" and parts.path == "/healthz":
                return self.reply(200, {"ok":True})
            if method == "GET" and len(seg) == 5 and seg[1:3] == ["v1","read"]:
                maximum = int(parse_qs(parts.query).get("max", [str(MAX)])[0])
                return self.reply(200, read_file(seg[3], seg[4], maximum))
            if method == "GET" and len(seg) == 4 and seg[1:3] == ["v1","list"]:
                if seg[3] not in LISTABLE:
                    raise ValueError("invalid list")
                fd = open_dir(seg[3])
                try:
                    names = sorted(n for n in os.listdir(fd) if valid_name(seg[3], n))
                finally:
                    os.close(fd)
                if len(names) > 25_000:
                    raise ValueError("too many files")
                return self.reply(200, names)
            if method == "POST" and len(seg) == 5 and seg[1:3] == ["v1","write"]:
                if self.headers.get("Content-Type") != "application/json" or self.headers.get("Transfer-Encoding"):
                    raise ValueError("invalid content type")
                n = int(self.headers.get("Content-Length", "0"))
                if not 0 < n <= 300_000:
                    raise ValueError("invalid length")
                raw = self.rfile.read(n)
                if len(raw) != n:
                    raise ValueError("incomplete write")
                write_file(seg[3], seg[4], raw)
                return self.reply(200, {"ok":True})
            return self.reply(404, {"error":"not found"})
        except FileNotFoundError:
            return self.reply(404, {"error":"not found"})
        except FileExistsError:
            return self.reply(409, {"error":"already exists"})
        except (ValueError, UnicodeError, OSError):
            return self.reply(400, {"error":"invalid bridge operation"})
    def do_GET(self):
        self.handle_request("GET")
    def do_POST(self):
        self.handle_request("POST")

if __name__ == "__main__":
    httpd = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    httpd.daemon_threads = True
    print("HTG private transport ready", flush=True)
    httpd.serve_forever()
