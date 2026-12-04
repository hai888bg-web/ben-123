#!/usr/bin/env python3
"""HT-GROUP media & local AI gateway worker. Executes fixed media stages and strictly scoped local AI forwarding; no arbitrary commands."""
import argparse, base64, getpass, hashlib, hmac, http.client, json, os, pathlib, queue, random, re, select
import shutil, signal, socket, ssl, stat, struct, subprocess, sys, tempfile, threading, time
import urllib.error, urllib.parse, urllib.request, zipfile

HOME = pathlib.Path(os.environ.get("HTG_WORKER_STATE", "/state"))
RUNTIME = pathlib.Path(os.environ.get("HTG_WORKER_RUNTIME", "/opt/htg/runtime"))
SERVER = os.environ.get("HTG_WORKER_SERVER", "https://nv.vuatudong.com").rstrip("/")
BASE = SERVER + "/api/v1/htg-worker"
WS_PATH = os.environ.get("HTG_WORKER_WS_PATH", "/api/devices/connect")
DEFAULT_LOCAL_AI_HOST = "host.docker.internal" if (pathlib.Path("/.dockerenv").exists() or pathlib.Path("/run/.containerenv").exists()) else "127.0.0.1"
LOCAL_AI_HOST = os.environ.get("HTG_LOCAL_AI_HOST") or DEFAULT_LOCAL_AI_HOST
ALLOWED_LOCAL_AI_HOSTS = frozenset({"127.0.0.1", "localhost", "host.docker.internal"})

CHUNK, LIMIT = 4 * 1024 * 1024, 8 * 1024**3
HEX, SAFE, REQ_ID_RE = re.compile(r"[0-9a-f]{64}\Z"), re.compile(r"[A-Za-z0-9_.-]+\Z"), re.compile(r"[A-Za-z0-9_.:-]{1,64}\Z")
AI_PATH_RE = re.compile(r"^(?:/(?:v1|api/v1|v1/openai|openai/v1|v1beta/openai))?/(?:models|chat/completions|responses|messages(?:\?beta=true)?|images/(?:generations|edits))\Z")
SECRET_REDACT_RE = re.compile(r"(?i)(bearer\s+[A-Za-z0-9._~+/=-]+|sk-[A-Za-z0-9_-]{6,}|(?:x-api-key|api[_-]?key|authorization|cookie|password)[=:\s]+[A-Za-z0-9._~+/=;-]+)")
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
WS_OP_CONT, WS_OP_TEXT, WS_OP_BINARY, WS_OP_CLOSE, WS_OP_PING, WS_OP_PONG = 0x0, 0x1, 0x2, 0x8, 0x9, 0xA
MAX_WS_MESSAGE_BYTES, WS_PING_INTERVAL, WS_OUTBOX_MAX = 16 * 1024 * 1024, 25.0, 2048
STREAM_CHUNK_BYTES, MAX_AI_REQUEST_BYTES, MAX_AI_RESPONSE_BYTES = 32768, 10 * 1024 * 1024, 32 * 1024 * 1024
DEFAULT_AI_TIMEOUT_SEC, MAX_AI_TIMEOUT_SEC = 300.0, 600.0
AI_HEARTBEAT_INTERVAL, LICENSE_RETRY_SECONDS, AI_MAX_CONCURRENCY = 20.0, 5.0, 16
FORBIDDEN_PORTS = frozenset({2375, 2376, 3100, 3200, 3306, 5173, 5174, 5432, 5433, 5900, 6379, 7091, 8768, 8770, 9222, 9229, 13900, 17493, 18771, 27017})
ALLOWED_FORWARD_REQUEST_HEADERS = frozenset({"authorization", "x-api-key", "accept", "content-type", "anthropic-version", "anthropic-beta", "openai-beta"})
ALLOWED_FORWARD_RESPONSE_HEADERS = frozenset({"content-type", "x-request-id", "request-id", "openai-processing-ms", "retry-after", "x-ratelimit-limit-requests", "x-ratelimit-limit-tokens", "x-ratelimit-remaining-requests", "x-ratelimit-remaining-tokens", "x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"})

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs): return None

OPENER = urllib.request.build_opener(NoRedirect())

class WsHandshakeError(RuntimeError):
    def __init__(self, status_code, headers=None):
        super().__init__(f"WS_HTTP_{status_code}"); self.status_code, self.headers = status_code, headers or {}

class LocalAiPolicyError(ValueError):
    def __init__(self, code, status, message):
        super().__init__(message); self.code, self.status, self.message = code, status, message

def redact_secrets(text): return SECRET_REDACT_RE.sub("[REDACTED]", str(text or "")).replace("\r", " ").replace("\n", " ")[:200]
def default_platform(): return "win32" if sys.platform == "win32" else ("darwin" if sys.platform == "darwin" else "linux")
def resolve_server(server=None): return (server or SERVER).rstrip("/")

def _allow_loopback_http():
    return os.environ.get("HTG_WORKER_TEST") == "1" or os.environ.get("HTG_WORKER_ALLOW_LOOPBACK_HTTP") == "1"

def check_server(server=None):
    srv = resolve_server(server)
    u = urllib.parse.urlsplit(srv)
    if u.scheme != "https" and not (_allow_loopback_http() and u.scheme == "http" and u.hostname in ("localhost", "127.0.0.1", "host.docker.internal")):
        raise RuntimeError("HTTPS_REQUIRED")
    if u.username or u.password or u.query or u.fragment or u.path not in ("", "/"):
        raise RuntimeError("INVALID_SERVER")
    return srv

def sha(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for b in iter(lambda: f.read(1024 * 1024), b""): h.update(b)
    return h.hexdigest()

def read(p): return json.loads(p.read_text(encoding="utf-8"))

def config():
    p = HOME / "device.json"
    if p.is_symlink(): raise RuntimeError("UNSAFE_STATE")
    return read(p)

def save_config(value):
    HOME.mkdir(mode=0o700, parents=True, exist_ok=True)
    p, temp = HOME / "device.json", HOME / ".device.tmp"
    with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as f:
        json.dump(value, f); f.flush(); os.fsync(f.fileno())
    os.replace(temp, p)

def request(route, body=None, token=None, lease=None, raw=False, server=None):
    srv = check_server(server)
    headers = {"Accept": "application/octet-stream" if raw else "application/json", "User-Agent": "HTG-Worker/1.0"}
    data = None
    if isinstance(body, bytes): data = body; headers["Content-Type"] = "application/octet-stream"
    elif body is not None: data = json.dumps(body).encode("utf-8"); headers["Content-Type"] = "application/json"
    if token: headers["Authorization"] = "Bearer " + token
    if lease: headers["X-HTG-Lease"] = lease
    req = urllib.request.Request(srv + "/api/v1/htg-worker" + route, data=data, headers=headers)
    with OPENER.open(req, timeout=60) as r:
        b = r.read(CHUNK + 1 if raw else 65537)
        if raw:
            if len(b) > CHUNK: raise RuntimeError("OVERSIZE_CHUNK")
            return b
        if len(b) > 65536: raise RuntimeError("OVERSIZE_RESPONSE")
        return json.loads(b)

def revision():
    m = read(RUNTIME / "revision.json")
    v = m["revision"]
    if not HEX.fullmatch(v): raise RuntimeError("INVALID_RUNTIME_REVISION")
    for name, digest in m["files"].items():
        p = RUNTIME.joinpath(*safe_parts(name))
        if not p.is_file() or p.is_symlink() or sha(p) != digest: raise RuntimeError("RUNTIME_HASH_MISMATCH")
    return v

_VOICE_STATUS_CACHE = {"key": None, "at": 0.0, "ready": False}
_VOICE_STATUS_TTL_SEC = 25.0

def voice_ready(token=None, server=None, force=False):
    tok, srv = token, server
    if not tok:
        try:
            c = config()
            tok = c.get("token", "")
            if not srv:
                srv = c.get("server") or SERVER
        except Exception:
            return False
    if not isinstance(tok, str) or not HEX.fullmatch(tok):
        return False
    try:
        resolved = check_server(srv)
    except Exception:
        return False
    cache_key = (resolved, hashlib.sha256(tok.encode("ascii")).hexdigest()[:16])
    now_mono = time.monotonic()
    if not force and _VOICE_STATUS_CACHE["key"] == cache_key and (now_mono - _VOICE_STATUS_CACHE["at"]) < _VOICE_STATUS_TTL_SEC:
        return bool(_VOICE_STATUS_CACHE["ready"])
    route = "/voice/status?refresh=1" if force else "/voice/status"
    try:
        resp = request(route, token=tok, server=resolved)
        ready = isinstance(resp, dict) and resp.get("ready") is True
    except Exception:
        ready = False
    _VOICE_STATUS_CACHE.update({"key": cache_key, "at": now_mono, "ready": ready})
    return ready

def safe_parts(name):
    parts = name.split("/")
    if not parts or any(not SAFE.fullmatch(x) or x in (".", "..") for x in parts): raise ValueError("UNSAFE_ARCHIVE_PATH")
    return parts

def extract(archive, target, max_bytes=None):
    cap = LIMIT if max_bytes is None else max_bytes
    target.mkdir(mode=0o700, parents=True, exist_ok=False)
    with zipfile.ZipFile(archive) as z:
        seen, actual_total = set(), 0
        for i in z.infolist():
            parts = safe_parts(i.filename); key = i.filename.casefold()
            if key in seen or i.is_dir() or stat.S_ISLNK(i.external_attr >> 16): raise ValueError("UNSAFE_ARCHIVE_ENTRY")
            seen.add(key)
            if len(seen) > 20000 or i.file_size > cap or (actual_total + i.file_size) > cap: raise ValueError("ARCHIVE_LIMIT")
            p = target.joinpath(*parts); p.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with z.open(i) as src, p.open("xb") as out:
                while True:
                    buf = src.read(min(1024 * 1024, max(1, cap - actual_total + 1)))
                    if not buf: break
                    actual_total += len(buf)
                    if actual_total > cap: raise ValueError("ARCHIVE_LIMIT")
                    out.write(buf)
            p.chmod(0o600)

def zip_output(path, files, root):
    total = 0
    with zipfile.ZipFile(path, "x", compression=zipfile.ZIP_STORED, allowZip64=True) as z:
        for p in sorted(files):
            rel = p.relative_to(root).as_posix(); safe_parts(rel)
            if not p.is_file() or p.is_symlink(): raise ValueError("UNSAFE_OUTPUT")
            total += p.stat().st_size
            if total > LIMIT: raise ValueError("OUTPUT_TOO_LARGE")
            z.write(p, rel)

def _extract_cookie_header(headers):
    raw_list = []
    if hasattr(headers, "get_all"):
        raw_list = headers.get_all("Set-Cookie") or headers.get_all("set-cookie") or []
    if not raw_list and hasattr(headers, "items"):
        raw_list = [v for k, v in headers.items() if str(k).lower() == "set-cookie"]
    jar = {}
    for item in raw_list:
        parts = [p.strip() for p in str(item).split(";")]
        if not parts or "=" not in parts[0]: continue
        cname, cval = [x.strip() for x in parts[0].split("=", 1)]
        attrs_lower = [a.lower() for a in parts[1:]]
        if not cname or not cval or "max-age=0" in attrs_lower:
            jar.pop(cname, None); continue
        jar[cname] = cval
    return "; ".join(f"{k}={v}" for k, v in jar.items())

def _post_json_opener(http_opener, url, payload, headers, err_prefix):
    req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), headers={**headers, "Content-Type": "application/json", "Accept": "application/json", "User-Agent": "HTG-Worker/1.0"}, method="POST")
    try:
        with http_opener.open(req, timeout=30) as resp:
            raw = resp.read(65537)
            if len(raw) > 65536: raise RuntimeError("OVERSIZE_RESPONSE")
            return raw, resp.headers
    except urllib.error.HTTPError as exc:
        try: exc.close()
        except Exception: pass
        raise RuntimeError(f"{err_prefix}_{exc.code}") from None

def self_pair_with_credentials(srv, email, password, name, platform, opener=None):
    srv, clean_email = check_server(srv), (email or "").strip()
    if "@" not in clean_email or len(clean_email) > 254: raise RuntimeError("INVALID_EMAIL")
    if not password: raise RuntimeError("EMPTY_PASSWORD")
    http_opener = opener or OPENER
    _, sign_headers = _post_json_opener(http_opener, srv + "/api/auth/sign-in/email", {"email": clean_email, "password": password}, {"Origin": srv}, "SIGN_IN_FAILED")
    cookie_hdr = _extract_cookie_header(sign_headers)
    if not cookie_hdr: raise RuntimeError("AUTH_COOKIE_MISSING")
    raw, _ = _post_json_opener(http_opener, srv + "/api/v1/htg-worker/self/pair", {"name": name[:100], "platform": platform}, {"Origin": srv, "Cookie": cookie_hdr}, "SELF_PAIR_FAILED")
    result = json.loads(raw)
    if not isinstance(result, dict) or not HEX.fullmatch(str(result.get("token", ""))) or not result.get("deviceId"):
        raise RuntimeError("INVALID_PAIR_RESPONSE")
    return result

def pair(args):
    if (HOME / "device.json").exists() and not getattr(args, "force", False):
        print("Da ghep noi. Giu nguyen thiet bi khi cap nhat."); return
    srv = check_server(getattr(args, "server", None) or SERVER)
    code = (getattr(args, "code", None) or os.environ.get("HTG_PAIR_CODE") or "").strip()
    email = (getattr(args, "email", None) or os.environ.get("HTG_PAIR_EMAIL") or "").strip()
    password = getattr(args, "password", None)
    if password is None: password = os.environ.get("HTG_PAIR_PASSWORD")
    if not code and not email:
        entered = input("Nhap Email tai khoan HT-GROUP (hoac dan Ma ghep noi 64 ky tu tu Admin): ").strip()
        if HEX.fullmatch(entered): code = entered
        elif "@" in entered: email = entered
        else: raise RuntimeError("INVALID_PAIR_CODE")
    if email:
        pwd = password if password else getpass.getpass("Mat khau: ")
        result = self_pair_with_credentials(srv, email, pwd, args.name[:100], args.platform)
    else:
        if not HEX.fullmatch(code): raise RuntimeError("INVALID_PAIR_CODE")
        result = request("/pair", {"code": code, "name": args.name[:100], "platform": args.platform}, server=srv)
        if not HEX.fullmatch(str(result.get("token", ""))) or not result.get("deviceId"):
            raise RuntimeError("INVALID_PAIR_RESPONSE")
    save_config({"token": result["token"], "deviceId": result["deviceId"], "server": srv})
    print("Ghep noi thanh cong.")

def preflight():
    rev = revision()
    for cmd in ("ffmpeg", "ffprobe"):
        if not shutil.which(cmd): raise RuntimeError("MISSING_" + cmd)
    import faster_whisper, PIL, cv2, rapidocr  # noqa: F401
    return rev

def stage_command(stage, root, token=None, server=None):
    spec = read(root / "request-spec.json")
    if spec.get("stage") != stage: raise ValueError("STAGE_MISMATCH")
    common = ["--package", str(root / "production_package.json"), "--admission", str(root / "admission.json"), "--asset-root", str(root / "assets")]
    scripts = RUNTIME / "scripts"
    if stage == "ANALYZING":
        return [sys.executable, str(scripts / "analyze_package.py"), *common, "--analysis-root", str(root / "analysis"), "--asr-model", str(RUNTIME / "asr-model")]
    if stage == "RENDERING":
        name = spec.get("outputName", "")
        if not re.fullmatch(r"final-[0-9]+\.mp4", name): raise ValueError("INVALID_OUTPUT_NAME")
        if not voice_ready(token=token, server=server, force=True): raise RuntimeError("LOCAL_VOICE_NOT_CONFIGURED")
        narrator = scripts / "narrate.py"
        if not narrator.is_file() and (RUNTIME / "narrate.py").is_file():
            narrator = RUNTIME / "narrate.py"
        return [sys.executable, str(scripts / "render_edit.py"), *common, "--plan", str(root / "edit_plan.json"), "--analysis-root", str(root / "analysis"), "--narrator", str(narrator), "--output", str(root / name), "--workdir", str(root / "render")]
    raise ValueError("INVALID_STAGE")

def spawn_stage_process(cmd, cwd, env, log_file):
    kwargs = {"cwd": cwd, "env": env, "stdout": log_file, "stderr": subprocess.STDOUT}
    if os.name == "nt": kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    else: kwargs["start_new_session"] = True
    return subprocess.Popen(cmd, **kwargs)

def terminate_process_tree(proc, grace_seconds=10):
    if proc.poll() is not None: return
    if os.name == "nt" or not hasattr(os, "killpg"):
        if grace_seconds > 0:
            try: proc.terminate(); proc.wait(timeout=grace_seconds); return
            except Exception: pass
        try: subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=False)
        except Exception: pass
        for fn in (proc.kill, lambda: proc.wait(timeout=5)):
            try: fn()
            except Exception: pass
        return
    sig_term, sig_kill = getattr(signal, "SIGTERM", 15), getattr(signal, "SIGKILL", 9)
    if grace_seconds > 0:
        try: os.killpg(proc.pid, sig_term)
        except ProcessLookupError: return
        try: proc.wait(timeout=grace_seconds); return
        except subprocess.TimeoutExpired: pass
    try: os.killpg(proc.pid, sig_kill)
    except ProcessLookupError: return
    proc.wait()

def run_task(token, task, rev, server=None):
    tid, lease, stage = task["taskId"], task["leaseId"], task["stage"]
    if not HEX.fullmatch(tid) or not re.fullmatch(r"[0-9a-f-]{36}", lease) or task["revision"] != rev or stage not in ("ANALYZING", "RENDERING"):
        raise ValueError("INVALID_TASK")
    size = task["bytes"]
    if type(size) is not int or not 0 < size <= LIMIT: raise ValueError("INVALID_SIZE")
    path = "/tasks/" + tid; stop, lost = threading.Event(), threading.Event()
    def renew():
        while not stop.wait(20):
            try:
                request("/heartbeat", {"revision": rev, "ready": True, "voiceReady": voice_ready(token=token, server=server)}, token, server=server)
                request(path + "/renew", {}, token, lease, server=server)
            except Exception:
                lost.set(); return
    thread = threading.Thread(target=renew, daemon=True); thread.start()
    try:
        with tempfile.TemporaryDirectory(prefix="htg-job-", dir=HOME) as folder:
            tmp = pathlib.Path(folder); archive = tmp / "input.zip"
            with archive.open("xb") as f:
                at = 0
                while at < size:
                    if lost.is_set(): raise RuntimeError("LEASE_LOST")
                    b = request(path + "/input?offset=" + str(at), token=token, lease=lease, raw=True, server=server)
                    if len(b) != min(CHUNK, size - at): raise RuntimeError("BAD_DOWNLOAD_SIZE")
                    f.write(b); at += len(b)
            if sha(archive) != task["sha256"]: raise RuntimeError("INPUT_HASH_MISMATCH")
            root = tmp / "work"; extract(archive, root)
            output, log = tmp / "output.zip", tmp / "stage.log"
            try:
                cmd = stage_command(stage, root, token=token, server=server)
                env = {**os.environ, "HTG_WORKER_MODE": "1"}
                if stage == "RENDERING":
                    env["HTG_NARRATION_PROVIDER"] = "worker_proxy"
                    env["HTG_VOICE_PROXY_URL"] = resolve_server(server) + "/api/v1/htg-worker/voice/synthesize"
                    env["HTG_VOICE_PROXY_TOKEN"] = token
                with log.open("wb") as f:
                    proc = spawn_stage_process(cmd, root, env, f)
                    try:
                        while proc.poll() is None:
                            if lost.is_set() or time.time() > float(task["deadline"]):
                                terminate_process_tree(proc, grace_seconds=10)
                                raise RuntimeError("LEASE_LOST_OR_DEADLINE")
                            time.sleep(1)
                        if proc.returncode: raise RuntimeError("MEDIA_PROCESS_EXIT_" + str(proc.returncode))
                    finally:
                        if proc.poll() is None: terminate_process_tree(proc, grace_seconds=0)
                if stage == "ANALYZING":
                    if not (root / "analysis/analysis_manifest.json").is_file(): raise RuntimeError("MISSING_ANALYSIS_MANIFEST")
                    files = [p for p in (root / "analysis").rglob("*") if p.is_file() and p.suffix in (".json", ".txt")]
                else:
                    name = read(root / "request-spec.json")["outputName"]
                    if not (root / name).is_file() or not (root / "render/edit_manifest.json").is_file(): raise RuntimeError("MISSING_RENDER_OUTPUT")
                    if read(root / "production_package.json").get("config_revision", 2) >= 3:
                        thumb = root / "render/thumbnail-original.jpg"
                        # This runs only on the leased employee worker, never on Admin.
                        for quality in (4, 7, 12, 20):
                            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-ss", "5",
                                            "-i", str(root / name), "-frames:v", "1", "-vf",
                                            "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2",
                                            "-q:v", str(quality), str(thumb)], check=True, timeout=60)
                            if thumb.stat().st_size <= 200_000:
                                break
                        if thumb.stat().st_size > 200_000:
                            raise RuntimeError("THUMBNAIL_ORIGINAL_OVERSIZE")
                    files = [root / name] + [p for p in (root / "render").rglob("*") if p.is_file() and p.suffix in (".json", ".wav", ".jpg", ".txt")]
                zip_output(output, files, root)
            except Exception as exc:
                if lost.is_set(): raise
                err = root / "error.json"; err.write_text(json.dumps({"error": str(exc)[:200]}), encoding="utf-8")
                err_files = [err]
                if log.is_file() and not log.is_symlink():
                    staged_log = root / "stage.log"
                    shutil.copyfile(log, staged_log)
                    err_files.append(staged_log)
                zip_output(output, err_files, root)
            with output.open("rb") as f:
                at = 0
                while True:
                    if lost.is_set(): raise RuntimeError("LEASE_LOST")
                    b = f.read(CHUNK)
                    if not b: break
                    result = request(path + "/output?offset=" + str(at), b, token, lease, server=server)
                    at += len(b)
                    if result.get("offset") != at: raise RuntimeError("BAD_UPLOAD_OFFSET")
            request(path + "/finish", {"bytes": output.stat().st_size, "sha256": sha(output)}, token, lease, server=server)
            print("TASK_RESULT_SENT", tid, stage, flush=True)
    finally:
        stop.set(); thread.join(timeout=2)

# --- RFC 6455 Pure-Stdlib WebSocket Client (Single-Thread Socket I/O + Wakeup) ---

def _mask_bytes(data, mask):
    if not data: return b""
    n = len(data); pad = (mask * ((n // 4) + 1))[:n]
    return (int.from_bytes(data, "big") ^ int.from_bytes(pad, "big")).to_bytes(n, "big")

def _encode_client_frame(opcode, payload=b""):
    if isinstance(payload, str): payload = payload.encode("utf-8")
    n = len(payload)
    if n > MAX_WS_MESSAGE_BYTES: raise ValueError("WS_FRAME_TOO_LARGE")
    mask_key, first = os.urandom(4), 0x80 | (opcode & 0x0F)
    if n < 126: header = struct.pack("!BB", first, 0x80 | n)
    elif n < 65536: header = struct.pack("!BBH", first, 0x80 | 126, n)
    else: header = struct.pack("!BBQ", first, 0x80 | 127, n)
    return header + mask_key + _mask_bytes(payload, mask_key)

class StdlibWebSocket:
    """RFC 6455 client using Python stdlib only; serializes socket read/write on one thread for TLS safety."""
    def __init__(self, sock, initial_buffer=b"", ping_interval=WS_PING_INTERVAL):
        self._sock, self._buf = sock, bytearray(initial_buffer)
        self._outbox, self._state_lock = queue.Queue(maxsize=WS_OUTBOX_MAX), threading.Lock()
        self._closed, self._awaiting_pong = False, False
        self._ping_interval, self._last_rx = float(ping_interval), time.monotonic()
        self.close_code, self.close_reason = None, ""
        self._sock.settimeout(30.0)
        try:
            self._wake_r, self._wake_w = socket.socketpair()
            self._wake_r.setblocking(False); self._wake_w.setblocking(False)
        except OSError:
            self._wake_r = self._wake_w = None

    @classmethod
    def connect(cls, server_url, ws_path=None, token=None, extra_headers=None, timeout=15.0, ping_interval=WS_PING_INTERVAL, connect_fn=None, ssl_context=None):
        srv = check_server(server_url); u = urllib.parse.urlsplit(srv)
        use_tls = u.scheme == "https"
        host, port = u.hostname, u.port or (443 if use_tls else 80)
        path = ws_path or os.environ.get("HTG_WORKER_WS_PATH") or WS_PATH
        if not path.startswith("/"): path = "/" + path
        raw_sock = connect_fn((host, port), timeout) if connect_fn else socket.create_connection((host, port), timeout=timeout)
        try: raw_sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError: pass
        sock = raw_sock
        try:
            if use_tls:
                ctx = ssl_context or ssl.create_default_context()
                if ssl_context is None: ctx.minimum_version = ssl.TLSVersion.TLSv1_2
                sock = ctx.wrap_socket(raw_sock, server_hostname=host)
            sock.settimeout(timeout)
            ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
            host_hdr = f"{host}:{port}" if port != (443 if use_tls else 80) else host
            lines = [f"GET {path} HTTP/1.1", f"Host: {host_hdr}", "Upgrade: websocket", "Connection: Upgrade", f"Sec-WebSocket-Key: {ws_key}", "Sec-WebSocket-Version: 13", "User-Agent: htg-worker/1.0"]
            if token: lines.append(f"Authorization: Bearer {token}")
            for hk, hv in (extra_headers or {}).items():
                if any(c in str(hk) or c in str(hv) for c in ("\r", "\n")): raise ValueError("INVALID_WS_HEADER")
                lines.append(f"{hk}: {hv}")
            lines.extend(("", ""))
            sock.sendall("\r\n".join(lines).encode("ascii"))
            buf = bytearray()
            while b"\r\n\r\n" not in buf:
                chunk = sock.recv(4096)
                if not chunk: raise RuntimeError("WS_HANDSHAKE_EOF")
                buf.extend(chunk)
                if len(buf) > 16384: raise RuntimeError("WS_HANDSHAKE_OVERSIZE")
            sep = buf.index(b"\r\n\r\n")
            header_lines = bytes(buf[:sep]).decode("iso-8859-1").split("\r\n")
            leftover = bytes(buf[sep + 4:])
            status_parts = header_lines[0].split(" ", 2)
            if len(status_parts) < 2 or not status_parts[1].isdigit(): raise RuntimeError("WS_INVALID_STATUS_LINE")
            status_code = int(status_parts[1])
            resp_headers = {k.strip().lower(): v.strip() for line in header_lines[1:] if ":" in line for k, v in [line.split(":", 1)]}
            if status_code != 101: raise WsHandshakeError(status_code, resp_headers)
            expected_accept = base64.b64encode(hashlib.sha1((ws_key + WS_GUID).encode("ascii")).digest()).decode("ascii")
            if resp_headers.get("upgrade", "").lower() != "websocket" or "upgrade" not in resp_headers.get("connection", "").lower() or not hmac.compare_digest(resp_headers.get("sec-websocket-accept", ""), expected_accept):
                raise RuntimeError("WS_INVALID_UPGRADE_HEADERS")
            return cls(sock, initial_buffer=leftover, ping_interval=ping_interval)
        except Exception:
            try: sock.close()
            except Exception: pass
            raise

    def _notify_wakeup(self):
        if self._wake_w is not None:
            try: self._wake_w.send(b"\x01")
            except OSError: pass

    def send_frame(self, opcode, payload=b""):
        frame, deadline = _encode_client_frame(opcode, payload), time.monotonic() + 60.0
        while True:
            if self._closed: raise RuntimeError("WS_CLOSED")
            try:
                self._outbox.put(frame, timeout=0.5); self._notify_wakeup(); return
            except queue.Full:
                if time.monotonic() >= deadline: raise TimeoutError("WS_SEND_BACKPRESSURE_TIMEOUT")

    def send_json(self, obj): self.send_frame(WS_OP_TEXT, json.dumps(obj, separators=(",", ":")).encode("utf-8"))

    def _has_incoming_bytes(self):
        if hasattr(self._sock, "pending") and self._sock.pending() > 0:
            return True
        try:
            readable, _, _ = select.select([self._sock], [], [], 0.0)
            return bool(readable)
        except Exception:
            return False

    def _flush_outbox(self, max_frames=None):
        sent = 0
        while not self._closed:
            if max_frames is not None and sent >= max_frames: return sent
            if sent > 0 and self._has_incoming_bytes(): return sent
            try: frame = self._outbox.get_nowait()
            except queue.Empty: return sent
            self._sock.sendall(frame)
            sent += 1
        return sent

    def _pump_bytes(self, require_frame_boundary=False):
        while not self._closed:
            if self._has_incoming_bytes():
                chunk = self._sock.recv(16384)
                if not chunk: raise EOFError("WS_EOF")
                self._last_rx = time.monotonic(); self._buf.extend(chunk); return
            remaining = self._ping_interval - (time.monotonic() - self._last_rx)
            if remaining <= 0:
                if not require_frame_boundary: raise TimeoutError("WS_FRAME_STALL")
                if self._awaiting_pong: raise TimeoutError("WS_PING_TIMEOUT")
                self._awaiting_pong, self._last_rx = True, time.monotonic()
                self._sock.sendall(_encode_client_frame(WS_OP_PING, b"htg")); continue
            if self._flush_outbox(max_frames=1) > 0:
                continue
            wait_fds = [self._sock] + ([self._wake_r] if self._wake_r is not None else [])
            wait_sec = min(remaining, 5.0 if self._wake_r is not None else 0.05)
            readable, _, _ = select.select(wait_fds, [], [], max(0.001, wait_sec))
            if self._wake_r is not None and self._wake_r in readable:
                try:
                    while self._wake_r.recv(1024): pass
                except OSError: pass
            if self._sock in readable:
                chunk = self._sock.recv(16384)
                if not chunk: raise EOFError("WS_EOF")
                self._last_rx = time.monotonic(); self._buf.extend(chunk); return
        raise EOFError("WS_CLOSED")

    def _read_exact(self, n, frame_boundary=False):
        while len(self._buf) < n:
            self._pump_bytes(require_frame_boundary=(frame_boundary and len(self._buf) == 0))
        out = bytes(self._buf[:n]); del self._buf[:n]
        return out

    def recv_text(self):
        fragments, frag_opcode, frag_bytes = [], None, 0
        while not self._closed:
            self._flush_outbox(max_frames=1)
            b0, b1 = self._read_exact(2, frame_boundary=(frag_opcode is None))
            if b0 & 0x70: self._close_protocol(1002); raise RuntimeError("WS_RSV_NONZERO")
            fin, opcode, masked, length = bool(b0 & 0x80), b0 & 0x0F, bool(b1 & 0x80), b1 & 0x7F
            if opcode >= 0x8 and (not fin or length > 125): self._close_protocol(1002); raise RuntimeError("WS_INVALID_CONTROL_FRAME")
            if length == 126: (length,) = struct.unpack("!H", self._read_exact(2))
            elif length == 127: (length,) = struct.unpack("!Q", self._read_exact(8))
            if length > MAX_WS_MESSAGE_BYTES: self._close_protocol(1009); raise RuntimeError("WS_FRAME_OVERSIZE")
            mask_key = self._read_exact(4) if masked else None
            payload = self._read_exact(length) if length else b""
            if mask_key: payload = _mask_bytes(payload, mask_key)
            self._awaiting_pong = False
            if opcode == WS_OP_PING: self._sock.sendall(_encode_client_frame(WS_OP_PONG, payload)); continue
            if opcode == WS_OP_PONG: continue
            if opcode == WS_OP_CLOSE:
                if len(payload) >= 2:
                    (self.close_code,) = struct.unpack("!H", payload[:2])
                    self.close_reason = payload[2:].decode("utf-8", "replace")
                else:
                    self.close_code = 1000
                self._close_protocol(1000); return None
            if opcode in (WS_OP_TEXT, WS_OP_BINARY):
                if frag_opcode is not None: self._close_protocol(1002); raise RuntimeError("WS_UNEXPECTED_DATA_OPCODE")
                if fin:
                    if opcode == WS_OP_BINARY: continue
                    return payload.decode("utf-8")
                frag_opcode, fragments, frag_bytes = opcode, [payload], len(payload)
            elif opcode == WS_OP_CONT:
                if frag_opcode is None: self._close_protocol(1002); raise RuntimeError("WS_UNEXPECTED_CONTINUATION")
                frag_bytes += len(payload)
                if frag_bytes > MAX_WS_MESSAGE_BYTES: self._close_protocol(1009); raise RuntimeError("WS_MESSAGE_OVERSIZE")
                fragments.append(payload)
                if fin:
                    data, op = b"".join(fragments), frag_opcode
                    fragments, frag_opcode, frag_bytes = [], None, 0
                    if op == WS_OP_TEXT: return data.decode("utf-8")
            else:
                self._close_protocol(1002); raise RuntimeError("WS_UNKNOWN_OPCODE")
        return None

    def _close_protocol(self, code=1000):
        try:
            self._flush_outbox()
            self._sock.sendall(_encode_client_frame(WS_OP_CLOSE, struct.pack("!H", code)))
        except Exception: pass
        self.close()

    def close(self):
        with self._state_lock:
            if self._closed: return
            self._closed = True
        self._notify_wakeup()
        for s in (self._sock, self._wake_r, self._wake_w):
            if s is None: continue
            for op in (lambda s=s: s.shutdown(socket.SHUT_RDWR), lambda s=s: s.close()):
                try: op()
                except Exception: pass

# --- Local AI Gateway Forwarding & Anti-SSRF Security Policy ---

def detect_local_ai_host():
    env_val = os.environ.get("HTG_LOCAL_AI_HOST")
    host = (env_val if env_val is not None else LOCAL_AI_HOST).strip().lower()
    if not host: host = DEFAULT_LOCAL_AI_HOST
    if host not in ALLOWED_LOCAL_AI_HOSTS: raise RuntimeError("INVALID_LOCAL_AI_HOST")
    return host

def blocked_local_ports():
    return set(FORBIDDEN_PORTS)

def validate_local_ai_request(gw):
    if not isinstance(gw, dict): raise LocalAiPolicyError("INVALID_REQUEST", 400, "Invalid local AI gateway payload")
    port = gw["port"] if "port" in gw else 8317
    if type(port) is not int or not (1024 <= port <= 65535) or port in blocked_local_ports():
        raise LocalAiPolicyError("BLOCKED_PORT", 403, f"Local port {port!r} is forbidden")
    raw_method = gw.get("httpMethod") if gw.get("httpMethod") is not None else gw.get("method")
    http_method = str(raw_method or "").upper()
    if http_method not in ("GET", "POST"):
        raise LocalAiPolicyError("METHOD_NOT_ALLOWED", 405, f"HTTP method {http_method!r} is not allowed")
    raw_path = gw.get("path")
    if not isinstance(raw_path, str) or not (1 <= len(raw_path) <= 512):
        raise LocalAiPolicyError("FORBIDDEN_PATH", 403, "Invalid request path")
    if any(tok in raw_path for tok in ("..", "%", "\\", "@", "\r", "\n")) or not AI_PATH_RE.fullmatch(raw_path):
        raise LocalAiPolicyError("FORBIDDEN_PATH", 403, "Path is not an allowed AI endpoint")
    base_path = raw_path.split("?", 1)[0]
    if base_path.endswith("/models"):
        if http_method != "GET": raise LocalAiPolicyError("METHOD_NOT_ALLOWED", 405, "Only GET is allowed for /models")
    elif http_method != "POST":
        raise LocalAiPolicyError("METHOD_NOT_ALLOWED", 405, "Only POST is allowed for generation endpoints")

    headers = {"Host": f"127.0.0.1:{port}", "Accept-Encoding": "identity", "Connection": "close"}
    raw_headers = gw.get("headers")
    if raw_headers is not None:
        if not isinstance(raw_headers, dict): raise LocalAiPolicyError("INVALID_HEADERS", 400, "Invalid headers map")
        for hk, hv in raw_headers.items():
            if not isinstance(hk, str) or not isinstance(hv, str): continue
            lk = hk.strip().lower()
            if lk not in ALLOWED_FORWARD_REQUEST_HEADERS: continue
            if "\r" in hk or "\n" in hk or "\r" in hv or "\n" in hv or len(hk) > 64 or len(hv) > 8192:
                raise LocalAiPolicyError("INVALID_HEADERS", 400, "Header contains unsafe characters")
            headers[lk] = hv

    body_bytes = None
    if http_method == "POST":
        if gw.get("bodyBase64") is not None:
            b64 = gw.get("bodyBase64")
            if not isinstance(b64, str) or len(b64) > ((MAX_AI_REQUEST_BYTES * 4) // 3 + 64):
                raise LocalAiPolicyError("PAYLOAD_TOO_LARGE", 413, "Request body exceeds size limit")
            try: body_bytes = base64.b64decode(b64, validate=True)
            except Exception as exc: raise LocalAiPolicyError("INVALID_BODY", 400, "Invalid base64 request body") from exc
        elif gw.get("body") is not None:
            b = gw.get("body")
            if isinstance(b, str): body_bytes = b.encode("utf-8")
            elif isinstance(b, (dict, list)): body_bytes = json.dumps(b).encode("utf-8")
            else: raise LocalAiPolicyError("INVALID_BODY", 400, "Unsupported request body type")
        else:
            body_bytes = b"{}"
        if len(body_bytes) > MAX_AI_REQUEST_BYTES: raise LocalAiPolicyError("PAYLOAD_TOO_LARGE", 413, "Request body exceeds size limit")
        if "content-type" not in headers: headers["content-type"] = "application/json"

    timeout_ms = gw.get("timeoutMs")
    timeout_sec = max(1.0, min(MAX_AI_TIMEOUT_SEC, timeout_ms / 1000.0)) if (type(timeout_ms) is int and timeout_ms > 0) else DEFAULT_AI_TIMEOUT_SEC
    return {"local_host": detect_local_ai_host(), "port": port, "http_method": http_method, "path": raw_path, "headers": headers, "body": body_bytes, "timeout_sec": timeout_sec}

class ActiveAiCall:
    def __init__(self):
        self.cancelled, self._lock, self._conn, self._resp = threading.Event(), threading.Lock(), None, None
    def attach_conn(self, conn):
        with self._lock:
            self._conn = conn
            if self.cancelled.is_set(): self._abort_conn(conn, None)
    def attach_resp(self, resp):
        with self._lock:
            self._resp = resp
            if self.cancelled.is_set(): self._abort_conn(self._conn, resp)
    @staticmethod
    def _abort_conn(conn, resp):
        socks = []
        if conn is not None and getattr(conn, "sock", None) is not None: socks.append(conn.sock)
        if resp is not None:
            for chain in (("fp", "raw", "_sock"), ("fp", "_sock"), ("sock",)):
                obj = resp
                for attr in chain: obj = getattr(obj, attr, None)
                if obj is not None: socks.append(obj)
        for s in socks:
            for op in (lambda s=s: s.shutdown(socket.SHUT_RDWR), lambda s=s: s.close()):
                try: op()
                except Exception: pass
        for item in (resp, conn):
            if item is not None:
                try: item.close()
                except Exception: pass
    def cancel(self):
        self.cancelled.set()
        with self._lock: self._abort_conn(self._conn, self._resp)

class RequestFrameSender:
    def __init__(self, ws, req_id, call):
        self._ws, self._req_id, self._call = ws, req_id, call
        self._lock, self._finished, self.last_sent = threading.Lock(), False, time.monotonic()
    def send_value(self, value):
        with self._lock:
            if self._finished or self._call.cancelled.is_set(): return False
            self._ws.send_json({"type": "frame", "id": self._req_id, "frame": {"value": value}})
            self.last_sent = time.monotonic(); return True
    def send_heartbeat_if_idle(self, min_idle_sec):
        with self._lock:
            if self._finished or self._call.cancelled.is_set(): return False
            if (time.monotonic() - self.last_sent) >= min_idle_sec:
                self._ws.send_json({"type": "frame", "id": self._req_id, "frame": {"heartbeat": True}})
                self.last_sent = time.monotonic()
            return True
    def finish_done(self):
        with self._lock:
            if self._finished or self._call.cancelled.is_set(): return False
            self._finished = True
            self._ws.send_json({"type": "frame", "id": self._req_id, "frame": {"done": True}}); return True
    def finish_error(self, message):
        with self._lock:
            if self._finished or self._call.cancelled.is_set(): return False
            self._finished = True
            self._ws.send_json({"type": "frame", "id": self._req_id, "frame": {"error": redact_secrets(message)}}); return True

def _filter_response_headers(hdrs):
    if not hdrs: return {}
    pairs = hdrs.items() if hasattr(hdrs, "items") else hdrs
    return {str(k).strip().lower(): str(v).strip()[:1024] for k, v in pairs if str(k).strip().lower() in ALLOWED_FORWARD_RESPONSE_HEADERS and "\r" not in str(v) and "\n" not in str(v)}

def handle_local_ai_request(ws, req_id, req_payload, call, stop_event, conn_factory=None, heartbeat_interval=AI_HEARTBEAT_INTERVAL):
    started = time.monotonic()
    total_bytes, log_method, log_port, log_path, status_label = 0, "?", 0, "-", "ERROR"
    sender, hb_stop = RequestFrameSender(ws, req_id, call), threading.Event()
    conn, resp = None, None
    factory = conn_factory or http.client.HTTPConnection
    def heartbeat_loop():
        while not hb_stop.is_set() and not call.cancelled.is_set() and not stop_event.is_set():
            wait_for = heartbeat_interval - (time.monotonic() - sender.last_sent)
            if wait_for > 0 and hb_stop.wait(wait_for): return
            if hb_stop.is_set() or call.cancelled.is_set() or stop_event.is_set(): return
            try:
                if not sender.send_heartbeat_if_idle(heartbeat_interval * 0.95): return
            except Exception: return
    try:
        if not isinstance(req_payload, dict) or req_payload.get("method") != "localAiGateway":
            status_label = "FORBIDDEN_METHOD"; sender.finish_error("Worker only accepts localAiGateway"); return
        gw = req_payload.get("gateway")
        if isinstance(gw, dict):
            raw_m = gw.get("httpMethod") if gw.get("httpMethod") is not None else gw.get("method")
            if isinstance(raw_m, str) and raw_m.strip(): log_method = re.sub(r"[^A-Za-z]", "", raw_m.upper())[:8] or "?"
            if type(gw.get("port")) is int: log_port = gw["port"]
        spec = validate_local_ai_request(gw)
        log_method, log_port, log_path = spec["http_method"], spec["port"], spec["path"]
        if call.cancelled.is_set() or stop_event.is_set(): status_label = "CANCELLED"; return
        threading.Thread(target=heartbeat_loop, daemon=True).start()
        conn = factory(spec["local_host"], spec["port"], timeout=spec["timeout_sec"])
        call.attach_conn(conn)
        if call.cancelled.is_set() or stop_event.is_set(): status_label = "CANCELLED"; return
        conn.request(spec["http_method"], spec["path"], body=spec["body"], headers=spec["headers"])
        resp = conn.getresponse()
        call.attach_resp(resp)
        status_code = int(resp.status)
        if 300 <= status_code < 400:
            raise LocalAiPolicyError("REDIRECT_BLOCKED", 502, "Local AI endpoint attempted an HTTP redirect")
        clean_resp_headers = _filter_response_headers(resp.getheaders())
        sender.send_value({"kind": "head", "status": status_code, "headers": clean_resp_headers})
        is_sse = clean_resp_headers.get("content-type", "").lower().startswith("text/event-stream") and (200 <= status_code < 300)
        while not call.cancelled.is_set() and not stop_event.is_set():
            chunk = resp.readline(STREAM_CHUNK_BYTES) if is_sse else resp.read(STREAM_CHUNK_BYTES)
            if not chunk: break
            total_bytes += len(chunk)
            if total_bytes > MAX_AI_RESPONSE_BYTES:
                raise LocalAiPolicyError("RESPONSE_TOO_LARGE", 502, "Local AI response exceeded 32 MiB limit")
            sender.send_value({"kind": "chunk", "data": base64.b64encode(chunk).decode("ascii")})
        hb_stop.set()
        if call.cancelled.is_set() or stop_event.is_set(): status_label = "CANCELLED"; return
        sender.finish_done(); status_label = str(status_code)
    except LocalAiPolicyError as exc:
        hb_stop.set(); status_label = "CANCELLED" if call.cancelled.is_set() else exc.code; sender.finish_error(exc.message)
    except ConnectionRefusedError:
        hb_stop.set(); status_label = "CANCELLED" if call.cancelled.is_set() else "CONNECTION_REFUSED"
        sender.finish_error(f"Local AI service on 127.0.0.1:{log_port} refused connection")
    except (TimeoutError, socket.timeout):
        hb_stop.set(); status_label = "CANCELLED" if call.cancelled.is_set() else "TIMEOUT"; sender.finish_error("Local AI service timed out")
    except Exception as exc:
        hb_stop.set(); status_label = "CANCELLED" if call.cancelled.is_set() else f"ERR_{type(exc).__name__}"
        sender.finish_error(f"Local AI gateway error ({type(exc).__name__}): {redact_secrets(exc)}")
    finally:
        hb_stop.set()
        for item in (resp, conn):
            if item is not None:
                try: item.close()
                except Exception: pass
        elapsed_ms = int((time.monotonic() - started) * 1000)
        print(f"AI_LOCAL_REQUEST id={req_id} method={log_method} port={log_port} path={log_path} status={status_label} bytes={total_bytes} ms={elapsed_ms}", flush=True)

def run_ai_gateway_session(ws, fatal_revoked, stop_event=None, conn_factory=None, heartbeat_interval=AI_HEARTBEAT_INTERVAL):
    stop_ev = stop_event or fatal_revoked
    active, workers, active_lock, sem = {}, set(), threading.Lock(), threading.Semaphore(AI_MAX_CONCURRENCY)
    def worker_entry(req_id, payload, call):
        try: handle_local_ai_request(ws, req_id, payload, call, stop_ev, conn_factory=conn_factory, heartbeat_interval=heartbeat_interval)
        finally:
            with active_lock:
                if active.get(req_id) is call: active.pop(req_id, None)
                workers.discard(threading.current_thread())
            sem.release()
    try:
        while not stop_ev.is_set() and not fatal_revoked.is_set():
            raw_text = ws.recv_text()
            if raw_text is None:
                if ws.close_code == 4001:
                    print("WS_DEVICE_REVOKED", flush=True); fatal_revoked.set(); stop_ev.set(); return "revoked"
                if ws.close_code == 4003:
                    print("WS_LICENSE_INACTIVE_WAIT", flush=True); return "license_inactive"
                return "closed"
            try: msg = json.loads(raw_text)
            except Exception: continue
            if not isinstance(msg, dict): continue
            mtype = msg.get("type")
            if mtype == "revoked":
                print("WS_DEVICE_REVOKED", flush=True); fatal_revoked.set(); stop_ev.set(); return "revoked"
            if mtype == "cancel":
                cid = msg.get("id")
                if isinstance(cid, str):
                    with active_lock: target = active.get(cid)
                    if target is not None: target.cancel()
            elif mtype == "request":
                req_id = msg.get("id")
                if not isinstance(req_id, str) or not REQ_ID_RE.fullmatch(req_id): continue
                payload = msg.get("request")
                if not sem.acquire(blocking=False):
                    ws.send_json({"type": "frame", "id": req_id, "frame": {"error": "Local AI worker concurrency limit reached"}}); continue
                call = ActiveAiCall()
                with active_lock:
                    if req_id in active: sem.release(); continue
                    active[req_id] = call
                t = threading.Thread(target=worker_entry, args=(req_id, payload, call), daemon=True)
                with active_lock: workers.add(t)
                t.start()
    finally:
        with active_lock: calls, pending_threads = list(active.values()), list(workers); active.clear()
        for c in calls: c.cancel()
        ws.close()
        for t in pending_threads: t.join(timeout=1.0)
    return "stopped"

def ai_gateway_loop(server_url, token, device_id, rev, fatal_revoked, stop_event=None, ws_path=None, connect_fn=None, conn_factory=None):
    if os.environ.get("HTG_AI_GATEWAY_ENABLED", "1").strip().lower() in ("0", "false", "no"): return
    stop_ev = stop_event or fatal_revoked
    attempt = 0
    while not fatal_revoked.is_set() and not stop_ev.is_set():
        opened_at, ws = 0.0, None
        try:
            extra_hdrs = {"X-HTG-Worker-Revision": rev} if rev else None
            ws = StdlibWebSocket.connect(server_url, ws_path=ws_path, token=token, extra_headers=extra_hdrs, connect_fn=connect_fn)
            opened_at = time.monotonic()
            print("AI_GATEWAY_CONNECTED", device_id or "worker", flush=True)
            outcome = run_ai_gateway_session(ws, fatal_revoked, stop_ev, conn_factory=conn_factory)
            if outcome == "revoked" or fatal_revoked.is_set(): return
            if outcome == "license_inactive":
                attempt = 0; fatal_revoked.wait(LICENSE_RETRY_SECONDS); continue
        except WsHandshakeError as exc:
            if exc.status_code == 401:
                print("WS_DEVICE_REVOKED", flush=True); fatal_revoked.set(); stop_ev.set(); return
            if exc.status_code == 403:
                print("WS_LICENSE_INACTIVE_WAIT", flush=True); attempt = 0; fatal_revoked.wait(LICENSE_RETRY_SECONDS); continue
            print("AI_GATEWAY_HTTP", exc.status_code, flush=True)
            if exc.status_code in (404, 426, 501): fatal_revoked.wait(15.0); continue
        except Exception as exc:
            if not fatal_revoked.is_set() and not stop_ev.is_set():
                print("AI_GATEWAY_DISCONNECTED", type(exc).__name__, redact_secrets(exc), flush=True)
        finally:
            if ws is not None: ws.close()
        if fatal_revoked.is_set() or stop_ev.is_set(): return
        if opened_at and (time.monotonic() - opened_at) >= WS_PING_INTERVAL: attempt = 0
        ceiling = min(30.0, 1.0 * (2 ** min(attempt, 5))); attempt += 1
        fatal_revoked.wait(0.5 + random.random() * ceiling)

def run(server_override=None):
    c = config(); token = c.get("token", "")
    srv = (server_override or c.get("server") or SERVER).rstrip("/")
    check_server(srv)
    if not isinstance(token, str) or not HEX.fullmatch(token): raise RuntimeError("INVALID_DEVICE_STATE")
    fatal_revoked, stop_event = threading.Event(), threading.Event()
    gw_thread = threading.Thread(target=ai_gateway_loop, args=(srv, token, str(c.get("deviceId", "")), "", fatal_revoked, stop_event), name="htg-ai-gateway", daemon=True)
    gw_thread.start()
    try:
        try: rev = preflight()
        except Exception as exc:
            print("PREFLIGHT_BLOCKED", type(exc).__name__, str(exc)[:150], flush=True); raise
        while not fatal_revoked.is_set() and not stop_event.is_set():
            try:
                request("/heartbeat", {"revision": rev, "ready": True, "voiceReady": voice_ready(token=token, server=srv)}, token, server=srv)
                task = request("/claim", {}, token, server=srv).get("task")
                if task: run_task(token, task, rev, server=srv)
                else: fatal_revoked.wait(10)
            except urllib.error.HTTPError as exc:
                print("HTTP", exc.code, flush=True)
                if exc.code == 401:
                    fatal_revoked.set(); stop_event.set()
                    print("WS_DEVICE_REVOKED", flush=True); return 0
                if exc.code == 403:
                    print("WS_LICENSE_INACTIVE_WAIT", flush=True)
                    fatal_revoked.wait(LICENSE_RETRY_SECONDS); continue
                fatal_revoked.wait(15)
            except Exception as exc:
                if fatal_revoked.is_set(): break
                print("TASK_OR_CONNECTION_ERROR", type(exc).__name__, redact_secrets(exc), flush=True)
                fatal_revoked.wait(15)
        return 0
    finally:
        stop_event.set(); fatal_revoked.set(); gw_thread.join(timeout=3)

def main():
    p = argparse.ArgumentParser(); sub = p.add_subparsers(dest="command", required=True)
    s = sub.add_parser("pair")
    s.add_argument("--name", default=socket.gethostname())
    s.add_argument("--platform", choices=["win32", "darwin", "linux"], default=default_platform())
    s.add_argument("--server", default=None); s.add_argument("--code", default=None)
    s.add_argument("--email", default=None); s.add_argument("--password", default=None)
    s.add_argument("--force", action="store_true")
    r = sub.add_parser("run"); r.add_argument("--server", default=None)
    sub.add_parser("preflight")
    a = p.parse_args()
    if a.command == "pair": pair(a)
    elif a.command == "preflight": print("RUNTIME_OK", preflight(), "VOICE_READY", voice_ready())
    else: return run(server_override=a.server)

if __name__ == "__main__": sys.exit(main())
