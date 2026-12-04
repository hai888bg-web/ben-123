import base64
import hashlib
import http.client
import http.server
import importlib.util
import io
import json
import os
import pathlib
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import zipfile
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("worker", HERE / "worker.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def _server_ws_send(sock, opcode, payload=b"", fin=True):
    if isinstance(payload, str):
        payload = payload.encode("utf-8")
    b0 = (0x80 if fin else 0x00) | (opcode & 0x0F)
    n = len(payload)
    if n < 126:
        hdr = struct.pack("!BB", b0, n)
    elif n < 65536:
        hdr = struct.pack("!BBH", b0, 126, n)
    else:
        hdr = struct.pack("!BBQ", b0, 127, n)
    sock.sendall(hdr + payload)


def _server_ws_recv_raw(sock):
    def read_exact(k):
        buf = bytearray()
        while len(buf) < k:
            c = sock.recv(k - len(buf))
            if not c:
                raise EOFError("server ws eof")
            buf.extend(c)
        return bytes(buf)

    b0, b1 = read_exact(2)
    fin = bool(b0 & 0x80)
    opcode = b0 & 0x0F
    masked = bool(b1 & 0x80)
    length = b1 & 0x7F
    if length == 126:
        (length,) = struct.unpack("!H", read_exact(2))
    elif length == 127:
        (length,) = struct.unpack("!Q", read_exact(8))
    mask_key = read_exact(4) if masked else None
    payload = read_exact(length) if length else b""
    if mask_key:
        payload = worker._mask_bytes(payload, mask_key)
    return fin, opcode, masked, payload


def _server_ws_handshake(sock, status_code=101, extra_resp_headers=None, coalesced_bytes=b"", bad_accept=False):
    buf = bytearray()
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            raise EOFError("handshake eof")
        buf.extend(chunk)
    req_text = bytes(buf[: buf.index(b"\r\n\r\n")]).decode("iso-8859-1")
    lines = req_text.split("\r\n")
    req_line = lines[0]
    headers = {}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    if status_code != 101:
        hdr_lines = [f"HTTP/1.1 {status_code} Rejected", "Connection: close", "Content-Length: 0"]
        for hk, hv in (extra_resp_headers or {}).items():
            hdr_lines.append(f"{hk}: {hv}")
        hdr_lines.extend(("", ""))
        sock.sendall("\r\n".join(hdr_lines).encode("ascii"))
        return req_line, headers
    accept = base64.b64encode(
        hashlib.sha1((headers["sec-websocket-key"] + worker.WS_GUID).encode("ascii")).digest()
    ).decode("ascii")
    if bad_accept:
        accept = "badacceptvalue=="
    resp = (
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
    ).encode("ascii") + coalesced_bytes
    sock.sendall(resp)
    return req_line, headers


def _build_socketpair_conn_factory(handler_cls):
    threads = []

    class PairHTTPConnection(http.client.HTTPConnection):
        def connect(self):
            c_sock, s_sock = socket.socketpair()
            c_sock.settimeout(self.timeout)
            self.sock = c_sock

            def serve():
                try:
                    handler_cls(s_sock, ("127.0.0.1", 0), None)
                except Exception:
                    pass
                finally:
                    try:
                        s_sock.close()
                    except Exception:
                        pass

            t = threading.Thread(target=serve, daemon=True)
            threads.append(t)
            t.start()

    return PairHTTPConnection, threads


class WorkerTest(unittest.TestCase):
    def test_archive_roundtrip_and_hash(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d)
            source = p / "source"
            source.mkdir()
            f = source / "example.json"
            f.write_bytes(b'{"real":"bytes"}')
            archive = p / "input.zip"
            worker.zip_output(archive, [f], source)
            out = p / "out"
            worker.extract(archive, out)
            self.assertEqual((out / "example.json").read_bytes(), f.read_bytes())
            self.assertEqual(worker.sha(out / "example.json"), hashlib.sha256(f.read_bytes()).hexdigest())

    def test_archive_traversal_and_duplicate_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d)
            a1 = p / "traversal.zip"
            with zipfile.ZipFile(a1, "w") as z:
                z.writestr("../outside.txt", "bad")
            with self.assertRaises(ValueError):
                worker.extract(a1, p / "out1")
            self.assertFalse((p / "outside.txt").exists())

            a2 = p / "dup.zip"
            with zipfile.ZipFile(a2, "w") as z:
                z.writestr("File.txt", "one")
                z.writestr("file.txt", "two")
            with self.assertRaises(ValueError):
                worker.extract(a2, p / "out2")

    def test_archive_zip_bomb_actual_decompressed_bytes_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d)
            bomb = p / "bomb.zip"
            with zipfile.ZipFile(bomb, "w", compression=zipfile.ZIP_DEFLATED) as z:
                z.writestr("zeros.bin", b"\x00" * 8192)
            # 1) Normal header exceeding cap
            with self.assertRaisesRegex(ValueError, "ARCHIVE_LIMIT"):
                worker.extract(bomb, p / "out_header", max_bytes=1024)

            # 2) Spoofed header claiming 16 bytes while stream actually decompresses 8192 bytes
            orig_infolist = zipfile.ZipFile.infolist

            def spoofed_infolist(zf_self):
                infos = orig_infolist(zf_self)
                for info in infos:
                    info.file_size = 16
                return infos

            with (
                mock.patch.object(zipfile.ZipFile, "infolist", spoofed_infolist),
                mock.patch.object(zipfile.ZipFile, "open", lambda zf_self, info: io.BytesIO(b"\x00" * 8192)),
            ):
                with self.assertRaisesRegex(ValueError, "ARCHIVE_LIMIT"):
                    worker.extract(bomb, p / "out_stream", max_bytes=1024)
            self.assertLessEqual((p / "out_stream" / "zeros.bin").stat().st_size, 1024)

    def test_unknown_stage_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d)
            (p / "request-spec.json").write_text(json.dumps({"stage": "SHELL"}), encoding="utf-8")
            with self.assertRaises(ValueError):
                worker.stage_command("SHELL", p)

    def test_ws_handshake_on_devices_connect_framing_and_ping_pong(self):
        c_sock, s_sock = socket.socketpair()
        token = "a" * 64
        rev = "b" * 64
        server_seen = {}

        first_msg = '{"type":"coalesced","n":1}'.encode("utf-8")
        coalesced = struct.pack("!BB", 0x81, len(first_msg)) + first_msg

        def server_side():
            try:
                req_line, hdrs = _server_ws_handshake(s_sock, status_code=101, coalesced_bytes=coalesced)
                server_seen["req_line"] = req_line
                server_seen["headers"] = hdrs

                med_payload = json.dumps({"blob": "M" * 40000})
                _server_ws_send(s_sock, worker.WS_OP_TEXT, med_payload)
                big_payload = json.dumps({"blob": "L" * 70000})
                _server_ws_send(s_sock, worker.WS_OP_TEXT, big_payload)

                utf8_bytes = '{"msg":"Xin chào Việt Nam!"}'.encode("utf-8")
                half = len(utf8_bytes) // 2
                _server_ws_send(s_sock, worker.WS_OP_TEXT, utf8_bytes[:half], fin=False)
                _server_ws_send(s_sock, worker.WS_OP_PING, b"ping-check", fin=True)
                _server_ws_send(s_sock, worker.WS_OP_CONT, utf8_bytes[half:], fin=True)

                _, op1, masked1, pay1 = _server_ws_recv_raw(s_sock)
                server_seen["pong"] = (op1, masked1, pay1)
                _, op2, masked2, pay2 = _server_ws_recv_raw(s_sock)
                server_seen["client_msg"] = (op2, masked2, json.loads(pay2.decode("utf-8")))

                _server_ws_send(s_sock, worker.WS_OP_CLOSE, struct.pack("!H", 1000))
            finally:
                try:
                    s_sock.close()
                except Exception:
                    pass

        t = threading.Thread(target=server_side, daemon=True)
        t.start()
        with mock.patch.dict(os.environ, {"HTG_WORKER_TEST": "1"}):
            ws = worker.StdlibWebSocket.connect(
                "http://127.0.0.1:18080",
                token=token,
                extra_headers={"X-HTG-Worker-Revision": rev},
                connect_fn=lambda addr, timeout: c_sock,
            )
            try:
                self.assertEqual(json.loads(ws.recv_text()), {"type": "coalesced", "n": 1})
                self.assertEqual(len(json.loads(ws.recv_text())["blob"]), 40000)
                self.assertEqual(len(json.loads(ws.recv_text())["blob"]), 70000)
                self.assertEqual(json.loads(ws.recv_text()), {"msg": "Xin chào Việt Nam!"})
                ws.send_json({"type": "frame", "id": "u1", "frame": {"done": True}})
                self.assertIsNone(ws.recv_text())
                self.assertEqual(ws.close_code, 1000)
            finally:
                ws.close()
        t.join(timeout=3)

        self.assertEqual(server_seen["req_line"], "GET /api/devices/connect HTTP/1.1")
        self.assertEqual(server_seen["headers"]["authorization"], f"Bearer {token}")
        self.assertEqual(server_seen["headers"]["x-htg-worker-revision"], rev)
        self.assertEqual(server_seen["pong"], (worker.WS_OP_PONG, True, b"ping-check"))
        self.assertEqual(
            server_seen["client_msg"],
            (worker.WS_OP_TEXT, True, {"type": "frame", "id": "u1", "frame": {"done": True}}),
        )

    def test_ws_403_4003_suspend_recovery_and_401_4001_permanent_revoke(self):
        # Sequence across reconnects:
        # 1) HTTP 403 (x-rakazo-device-suspended: license-inactive) -> waits 5s, does NOT set fatal_revoked
        # 2) HTTP 101 -> server closes with WS 4003 -> waits 5s, does NOT set fatal_revoked
        # 3) HTTP 101 -> server closes with WS 4001 -> sets fatal_revoked and exits!
        step = [0]
        waits = []
        fatal_revoked = threading.Event()
        stop_event = threading.Event()

        def connect_pair(addr, timeout):
            c_sock, s_sock = socket.socketpair()
            idx = step[0]
            step[0] += 1

            def serve():
                try:
                    if idx == 0:
                        _server_ws_handshake(
                            s_sock,
                            status_code=403,
                            extra_resp_headers={"x-rakazo-device-suspended": "license-inactive"},
                        )
                    elif idx == 1:
                        _server_ws_handshake(s_sock, status_code=101)
                        _server_ws_send(s_sock, worker.WS_OP_CLOSE, struct.pack("!H", 4003) + b"License inactive")
                    else:
                        _server_ws_handshake(s_sock, status_code=101)
                        _server_ws_send(s_sock, worker.WS_OP_CLOSE, struct.pack("!H", 4001) + b"Revoked")
                finally:
                    time.sleep(0.03)
                    s_sock.close()

            threading.Thread(target=serve, daemon=True).start()
            return c_sock

        orig_wait = fatal_revoked.wait

        def record_wait(timeout=None):
            waits.append(timeout)
            return orig_wait(0.01)

        fatal_revoked.wait = record_wait
        out_buf = io.StringIO()
        with mock.patch.dict(os.environ, {"HTG_WORKER_TEST": "1"}), redirect_stdout(out_buf):
            worker.ai_gateway_loop(
                "http://127.0.0.1:18080",
                "a" * 64,
                "dev-1",
                "b" * 64,
                fatal_revoked,
                stop_event,
                connect_fn=connect_pair,
            )

        self.assertTrue(fatal_revoked.is_set())
        self.assertEqual(step[0], 3)
        self.assertEqual(waits, [5.0, 5.0])
        logs = out_buf.getvalue()
        self.assertEqual(logs.count("WS_LICENSE_INACTIVE_WAIT"), 2)
        self.assertIn("WS_DEVICE_REVOKED", logs)

        # Also verify HTTP 401 on handshake immediately triggers WS_DEVICE_REVOKED without waiting.
        c401, s401 = socket.socketpair()
        threading.Thread(target=lambda: (_server_ws_handshake(s401, status_code=401), s401.close()), daemon=True).start()
        fatal_401 = threading.Event()
        out_401 = io.StringIO()
        with mock.patch.dict(os.environ, {"HTG_WORKER_TEST": "1"}), redirect_stdout(out_401):
            worker.ai_gateway_loop(
                "http://127.0.0.1:18080",
                "a" * 64,
                "dev-2",
                "b" * 64,
                fatal_401,
                connect_fn=lambda a, t: c401,
            )
        self.assertTrue(fatal_401.is_set())
        self.assertIn("WS_DEVICE_REVOKED", out_401.getvalue())

    def test_local_ai_security_policy_ports_paths_methods_and_headers(self):
        with mock.patch.dict(os.environ, {"HTG_LOCAL_AI_HOST": "host.docker.internal"}):
            spec_ok = worker.validate_local_ai_request({
                "port": 8317,
                "httpMethod": "POST",
                "path": "/v1/chat/completions",
                "headers": {
                    "Authorization": "Bearer sk-local-secret",
                    "x-api-key": "ant-key-1",
                    "anthropic-version": "2023-06-01",
                    "anthropic-beta": "messages-2023-12-15",
                    "openai-beta": "assistants=v2",
                    "Cookie": "evil=1",
                    "X-Forwarded-For": "1.2.3.4",
                },
                "bodyBase64": base64.b64encode(b'{"model":"qwen2.5"}').decode("ascii"),
            })
            self.assertEqual(spec_ok["local_host"], "host.docker.internal")
            self.assertEqual(spec_ok["headers"]["Host"], "127.0.0.1:8317")
            self.assertEqual(spec_ok["headers"]["Accept-Encoding"], "identity")
            self.assertEqual(spec_ok["headers"]["authorization"], "Bearer sk-local-secret")
            self.assertEqual(spec_ok["headers"]["x-api-key"], "ant-key-1")
            self.assertEqual(spec_ok["headers"]["anthropic-version"], "2023-06-01")
            self.assertEqual(spec_ok["headers"]["anthropic-beta"], "messages-2023-12-15")
            self.assertEqual(spec_ok["headers"]["openai-beta"], "assistants=v2")
            self.assertNotIn("cookie", spec_ok["headers"])
            self.assertNotIn("x-forwarded-for", spec_ok["headers"])

        with mock.patch.dict(os.environ, {"HTG_LOCAL_AI_HOST": "192.168.1.10"}):
            with self.assertRaisesRegex(RuntimeError, "INVALID_LOCAL_AI_HOST"):
                worker.detect_local_ai_host()

        with mock.patch.dict(os.environ, {"HTG_LOCAL_AI_HOST": "127.0.0.1"}):
            for method, path in (
                ("GET", "/models"),
                ("GET", "/v1/models"),
                ("GET", "/api/v1/models"),
                ("POST", "/chat/completions"),
                ("POST", "/v1/openai/chat/completions"),
                ("POST", "/openai/v1/responses"),
                ("POST", "/v1beta/openai/chat/completions"),
                ("POST", "/v1/messages?beta=true"),
                ("POST", "/v1/images/generations"),
                ("POST", "/v1/images/edits"),
            ):
                res = worker.validate_local_ai_request({"port": 11434, "httpMethod": method, "path": path})
                self.assertEqual(res["path"], path)

            for bad_port in (0, 22, 1023, 65536, True, 2375, 3100, 5173, 5174, 5432, 6379, 8768, 9222, 13900, 17493, 18771, 27017):
                with self.assertRaises(worker.LocalAiPolicyError) as ctx:
                    worker.validate_local_ai_request({"port": bad_port, "httpMethod": "GET", "path": "/v1/models"})
                self.assertEqual(ctx.exception.code, "BLOCKED_PORT")

            for bad_method, path in (("POST", "/v1/models"), ("GET", "/v1/chat/completions"), ("DELETE", "/v1/models")):
                with self.assertRaises(worker.LocalAiPolicyError) as ctx:
                    worker.validate_local_ai_request({"port": 8317, "httpMethod": bad_method, "path": path})
                self.assertEqual(ctx.exception.code, "METHOD_NOT_ALLOWED")

            for bad_path in (
                "/api/pull",
                "/v1/../admin",
                "/v1/%2e%2e/models",
                "/v1\\models",
                "/v1/@evil/models",
                "//evil.com/v1/models",
                "/v1/messages?evil=1",
                "/v1/images/edits?beta=true",
                "/v1/images/edits/other",
            ):
                with self.assertRaises(worker.LocalAiPolicyError) as ctx:
                    worker.validate_local_ai_request({"port": 8317, "httpMethod": "POST", "path": bad_path})
                self.assertEqual(ctx.exception.code, "FORBIDDEN_PATH")

        # Non-localAiGateway host-computer methods must immediately emit {"error": "Worker only accepts localAiGateway"}.
        sent = []
        fake_ws = SimpleNamespace(send_json=lambda obj: sent.append(obj))
        with redirect_stdout(io.StringIO()):
            for forbidden_method in ("execute", "readFile", "screenAct"):
                sent.clear()
                worker.handle_local_ai_request(
                    fake_ws,
                    "req-forbid",
                    {"method": forbidden_method, "botId": "b1"},
                    worker.ActiveAiCall(),
                    threading.Event(),
                )
                self.assertEqual(
                    sent,
                    [{"type": "frame", "id": "req-forbid", "frame": {"error": "Worker only accepts localAiGateway"}}],
                )

    def test_redirect_blocked_and_upstream_4xx_json_forwarded_as_frames(self):
        seen_upstream_headers = {}

        class RedirectAndErrorHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", "http://169.254.169.254/latest/meta-data/")
                self.end_headers()

            def do_POST(self):
                n = int(self.headers.get("Content-Length", "0"))
                if n > 0:
                    self.rfile.read(n)
                seen_upstream_headers["host"] = self.headers.get("Host")
                seen_upstream_headers["accept_encoding"] = self.headers.get("Accept-Encoding")
                err = b'{"error":{"message":"model qwen-99b not found"}}'
                self.send_response(404)
                self.send_header("Content-Type", "application/json")
                self.send_header("Set-Cookie", "internal_secret=1")
                self.send_header("Content-Length", str(len(err)))
                self.end_headers()
                self.wfile.write(err)

            def log_message(self, *args):
                pass

        conn_factory, _ = _build_socketpair_conn_factory(RedirectAndErrorHandler)
        sent = []
        fake_ws = SimpleNamespace(send_json=lambda obj: sent.append(obj))

        with mock.patch.dict(os.environ, {"HTG_LOCAL_AI_HOST": "127.0.0.1"}), redirect_stdout(io.StringIO()):
            worker.handle_local_ai_request(
                fake_ws,
                "req-redir",
                {"method": "localAiGateway", "gateway": {"port": 8317, "httpMethod": "GET", "path": "/v1/models"}},
                worker.ActiveAiCall(),
                threading.Event(),
                conn_factory=conn_factory,
            )
            self.assertEqual(len(sent), 1)
            self.assertEqual(sent[0]["type"], "frame")
            self.assertIn("redirect", sent[0]["frame"]["error"].lower())

            sent.clear()
            worker.handle_local_ai_request(
                fake_ws,
                "req-404",
                {
                    "method": "localAiGateway",
                    "gateway": {
                        "port": 8317,
                        "httpMethod": "POST",
                        "path": "/v1/chat/completions",
                        "bodyBase64": base64.b64encode(b'{"model":"qwen-99b"}').decode("ascii"),
                    },
                },
                worker.ActiveAiCall(),
                threading.Event(),
                conn_factory=conn_factory,
            )
            self.assertEqual(seen_upstream_headers["host"], "127.0.0.1:8317")
            self.assertEqual(seen_upstream_headers["accept_encoding"], "identity")
            self.assertEqual(sent[0], {
                "type": "frame",
                "id": "req-404",
                "frame": {"value": {"kind": "head", "status": 404, "headers": {"content-type": "application/json"}}},
            })
            body = b"".join(
                base64.b64decode(m["frame"]["value"]["data"])
                for m in sent[1:-1]
            )
            self.assertIn(b"qwen-99b not found", body)
            self.assertEqual(sent[-1], {"type": "frame", "id": "req-404", "frame": {"done": True}})

    def test_sse_realtime_streaming_heartbeat_cancel_and_log_redaction(self):
        first_chunk_received = threading.Event()
        allow_second_chunk = threading.Event()
        hang_stream_started = threading.Event()

        class SseHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                req_body = json.loads(self.rfile.read(length).decode("utf-8"))
                mode = req_body.get("mode")
                if mode == "slow-think":
                    time.sleep(0.14)
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    out = b'{"ok":true}'
                    self.send_header("Content-Length", str(len(out)))
                    self.end_headers()
                    self.wfile.write(out)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.end_headers()
                if mode == "hang":
                    self.wfile.write(b'data: {"delta":"start"}\n\n')
                    self.wfile.flush()
                    hang_stream_started.set()
                    time.sleep(10)
                    return
                self.wfile.write(b'data: {"delta":"Xin "}\n\n')
                self.wfile.flush()
                if not allow_second_chunk.wait(timeout=3.0):
                    return
                self.wfile.write(b'data: {"delta":"chao"}\n\n')
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()

            def log_message(self, *args):
                pass

        conn_factory, _ = _build_socketpair_conn_factory(SseHandler)
        c_sock, s_sock = socket.socketpair()
        fatal_revoked = threading.Event()
        received_frames = []

        def ws_server():
            try:
                _server_ws_handshake(s_sock, status_code=101)

                # 1. Streaming SSE request with secret headers (ensure NO unsolicited "hello" frame precedes head!).
                _server_ws_send(s_sock, worker.WS_OP_TEXT, json.dumps({
                    "type": "request",
                    "id": "sse-1",
                    "request": {
                        "method": "localAiGateway",
                        "botId": "local-ai-gateway",
                        "gateway": {
                            "httpMethod": "POST",
                            "port": 8317,
                            "path": "/v1/chat/completions",
                            "headers": {
                                "authorization": "Bearer sk-SUPER-SECRET-KEY-999999",
                                "x-api-key": "sk-ant-TOP-SECRET-888888",
                            },
                            "bodyBase64": base64.b64encode(b'{"model":"gpt-4o-mini","stream":true}').decode("ascii"),
                        },
                    },
                }))

                chunks_sse1 = bytearray()
                while True:
                    _, op, _, pay = _server_ws_recv_raw(s_sock)
                    if op != worker.WS_OP_TEXT:
                        continue
                    msg = json.loads(pay.decode("utf-8"))
                    received_frames.append(msg)
                    frame = msg.get("frame", {})
                    val = frame.get("value", {})
                    if msg.get("id") == "sse-1" and val.get("kind") == "chunk":
                        chunks_sse1.extend(base64.b64decode(val["data"]))
                        if b"Xin " in chunks_sse1 and not first_chunk_received.is_set():
                            first_chunk_received.set()
                            allow_second_chunk.set()
                    if msg.get("id") == "sse-1" and frame.get("done") is True:
                        break

                # 2. Slow-thinking request that must emit {"heartbeat": true} before head/done.
                _server_ws_send(s_sock, worker.WS_OP_TEXT, json.dumps({
                    "type": "request",
                    "id": "slow-1",
                    "request": {
                        "method": "localAiGateway",
                        "botId": "local-ai-gateway",
                        "gateway": {
                            "httpMethod": "POST",
                            "port": 8317,
                            "path": "/v1/responses",
                            "bodyBase64": base64.b64encode(b'{"mode":"slow-think"}').decode("ascii"),
                        },
                    },
                }))
                while True:
                    _, op, _, pay = _server_ws_recv_raw(s_sock)
                    if op != worker.WS_OP_TEXT:
                        continue
                    msg = json.loads(pay.decode("utf-8"))
                    received_frames.append(msg)
                    if msg.get("id") == "slow-1" and msg.get("frame", {}).get("done") is True:
                        break

                # 3. Hanging request cancelled mid-stream.
                _server_ws_send(s_sock, worker.WS_OP_TEXT, json.dumps({
                    "type": "request",
                    "id": "cancel-1",
                    "request": {
                        "method": "localAiGateway",
                        "botId": "local-ai-gateway",
                        "gateway": {
                            "httpMethod": "POST",
                            "port": 8317,
                            "path": "/v1/chat/completions",
                            "bodyBase64": base64.b64encode(b'{"mode":"hang"}').decode("ascii"),
                        },
                    },
                }))
                hang_stream_started.wait(timeout=3.0)
                _server_ws_send(s_sock, worker.WS_OP_TEXT, json.dumps({"type": "cancel", "id": "cancel-1"}))
                time.sleep(0.1)
                _server_ws_send(s_sock, worker.WS_OP_CLOSE, struct.pack("!H", 1000))
            finally:
                s_sock.close()

        t = threading.Thread(target=ws_server, daemon=True)
        t.start()
        out_buf = io.StringIO()
        with mock.patch.dict(os.environ, {"HTG_WORKER_TEST": "1", "HTG_LOCAL_AI_HOST": "127.0.0.1"}), redirect_stdout(out_buf):
            ws = worker.StdlibWebSocket.connect("http://127.0.0.1:18080", connect_fn=lambda a, tm: c_sock)
            res = worker.run_ai_gateway_session(ws, fatal_revoked, conn_factory=conn_factory, heartbeat_interval=0.05)
            self.assertEqual(res, "closed")
        t.join(timeout=3)

        self.assertTrue(first_chunk_received.is_set(), "SSE first chunk was not streamed in real time")
        # Every client-sent WS message must be {"type": "frame", ...} (no unsolicited "hello").
        self.assertTrue(all(m.get("type") == "frame" for m in received_frames))

        reassembled = b"".join(
            base64.b64decode(m["frame"]["value"]["data"])
            for m in received_frames
            if m.get("id") == "sse-1" and m.get("frame", {}).get("value", {}).get("kind") == "chunk"
        )
        self.assertEqual(
            reassembled,
            b'data: {"delta":"Xin "}\n\ndata: {"delta":"chao"}\n\ndata: [DONE]\n\n',
        )
        slow_heartbeats = [
            m for m in received_frames
            if m.get("id") == "slow-1" and m.get("frame") == {"heartbeat": True}
        ]
        self.assertGreaterEqual(len(slow_heartbeats), 1)

        logs = out_buf.getvalue()
        self.assertIn("AI_LOCAL_REQUEST id=sse-1 method=POST port=8317 path=/v1/chat/completions status=200", logs)
        self.assertIn("AI_LOCAL_REQUEST id=cancel-1 method=POST port=8317 path=/v1/chat/completions status=CANCELLED", logs)
        self.assertNotIn("sk-SUPER-SECRET-KEY-999999", logs)
        self.assertNotIn("sk-ant-TOP-SECRET-888888", logs)

    def test_self_pair_credentials_admin_code_and_run_403_401(self):
        with tempfile.TemporaryDirectory() as d:
            state_dir = pathlib.Path(d)
            issued_self_token = "4" * 64
            issued_admin_token = "5" * 64
            admin_code = "6" * 64
            fake_rev = "7" * 64
            auth_calls = []

            class FakeAuthResponse:
                def __init__(self, body_obj, headers_list):
                    self._raw = json.dumps(body_obj).encode("utf-8")
                    self.headers = SimpleNamespace(
                        get_all=lambda name: [v for k, v in headers_list if k.lower() == name.lower()],
                        items=lambda: headers_list,
                    )

                def read(self, n=-1):
                    return self._raw

                def __enter__(self):
                    return self

                def __exit__(self, *args):
                    return False

            class FakeAuthOpener:
                def open(self, req, timeout=30):
                    hdrs = {k.lower(): v for k, v in req.header_items()}
                    body = json.loads(req.data.decode("utf-8"))
                    auth_calls.append((req.full_url, hdrs, body))
                    if req.full_url.endswith("/api/auth/sign-in/email"):
                        self.last_origin = hdrs.get("origin")
                        return FakeAuthResponse(
                            {"user": {"id": "u1"}},
                            [
                                ("Set-Cookie", "__Secure-rakazo.session_token=old; Max-Age=0; Path=/"),
                                ("Set-Cookie", "__Secure-rakazo.session_token=sess_abc123; Path=/; HttpOnly; Secure"),
                            ],
                        )
                    if req.full_url.endswith("/api/v1/htg-worker/self/pair"):
                        return FakeAuthResponse({"deviceId": "dev-self-1", "token": issued_self_token}, [])
                    raise AssertionError(f"unexpected URL {req.full_url}")

            # 1) Interactive self-pair by typing email + getpass password
            with (
                mock.patch.object(worker, "HOME", state_dir),
                mock.patch.object(worker, "OPENER", FakeAuthOpener()),
                mock.patch("builtins.input", return_value="nhanvien@congty.vn"),
                mock.patch.object(worker.getpass, "getpass", return_value="MySecretPass!"),
                redirect_stdout(io.StringIO()),
            ):
                worker.pair(SimpleNamespace(
                    name="MacBook-NV",
                    platform="darwin",
                    server="https://nv.vuatudong.com/",
                    code=None,
                    email=None,
                    password=None,
                    force=False,
                ))

            self.assertEqual(len(auth_calls), 2)
            self.assertEqual(auth_calls[0][0], "https://nv.vuatudong.com/api/auth/sign-in/email")
            self.assertEqual(auth_calls[0][1]["origin"], "https://nv.vuatudong.com")
            self.assertEqual(auth_calls[0][2], {"email": "nhanvien@congty.vn", "password": "MySecretPass!"})
            self.assertEqual(auth_calls[1][0], "https://nv.vuatudong.com/api/v1/htg-worker/self/pair")
            self.assertEqual(auth_calls[1][1]["origin"], "https://nv.vuatudong.com")
            self.assertEqual(auth_calls[1][1]["cookie"], "__Secure-rakazo.session_token=sess_abc123")
            saved_self = json.loads((state_dir / "device.json").read_text(encoding="utf-8"))
            self.assertEqual(saved_self, {
                "token": issued_self_token,
                "deviceId": "dev-self-1",
                "server": "https://nv.vuatudong.com",
            })

            # 2) Interactive Admin 64-hex code with --force, then run() handling HTTP 403 -> recover -> HTTP 401 exit 0
            hb_step = [0]

            def fake_request(route, body=None, token=None, lease=None, raw=False, server=None):
                if route == "/pair":
                    self.assertEqual(body["code"], admin_code)
                    return {"token": issued_admin_token, "deviceId": "dev-admin-2"}
                if route == "/heartbeat":
                    hb_step[0] += 1
                    if hb_step[0] == 1:
                        raise urllib.error.HTTPError(server, 403, "License Inactive", {}, None)
                    if hb_step[0] == 2:
                        return {"ok": True}
                    raise urllib.error.HTTPError(server, 401, "Device Revoked", {}, None)
                if route == "/claim":
                    return {"task": None}
                raise AssertionError(f"unexpected route {route}")

            gw_started = threading.Event()

            def fake_gw_loop(srv, token, device_id, rev, fatal_revoked, stop_event=None):
                self.assertEqual(srv, "https://admin.vuatudong.com")
                self.assertEqual(token, issued_admin_token)
                gw_started.set()
                fatal_revoked.wait(5)

            orig_wait = threading.Event.wait
            run_out = io.StringIO()
            with (
                mock.patch.object(worker, "HOME", state_dir),
                mock.patch.object(worker, "request", side_effect=fake_request),
                mock.patch.object(worker, "preflight", return_value=fake_rev),
                mock.patch.object(worker, "voice_ready", return_value=True),
                mock.patch.object(worker, "ai_gateway_loop", side_effect=fake_gw_loop),
                mock.patch("builtins.input", return_value=admin_code),
                mock.patch.object(threading.Event, "wait", lambda self_ev, timeout=None: orig_wait(self_ev, 0.01)),
                redirect_stdout(run_out),
            ):
                worker.pair(SimpleNamespace(
                    name="Win-Admin",
                    platform="win32",
                    server="https://admin.vuatudong.com/",
                    code=None,
                    email=None,
                    password=None,
                    force=True,
                ))
                rc = worker.run()

            self.assertEqual(rc, 0)
            self.assertTrue(gw_started.is_set())
            self.assertEqual(hb_step[0], 3)
            self.assertIn("WS_LICENSE_INACTIVE_WAIT", run_out.getvalue())
            self.assertIn("WS_DEVICE_REVOKED", run_out.getvalue())

    def test_windows_and_posix_process_tree_termination(self):
        fake_proc = mock.MagicMock()
        fake_proc.pid = 4242
        fake_proc.poll.return_value = None
        fake_proc.wait.side_effect = [subprocess.TimeoutExpired(cmd="x", timeout=1), 0]
        with mock.patch.object(worker.os, "name", "nt"), mock.patch.object(worker.subprocess, "run") as mock_run:
            worker.terminate_process_tree(fake_proc, grace_seconds=1)
            fake_proc.terminate.assert_called_once()
            mock_run.assert_called_once()
            self.assertEqual(mock_run.call_args[0][0], ["taskkill", "/F", "/T", "/PID", "4242"])

        if os.name != "nt":
            with tempfile.TemporaryFile() as logf:
                proc = worker.spawn_stage_process(
                    [sys.executable, "-c", "import time; time.sleep(30)"],
                    cwd=HERE,
                    env=os.environ.copy(),
                    log_file=logf,
                )
                self.assertIsNone(proc.poll())
                worker.terminate_process_tree(proc, grace_seconds=1)
                self.assertIsNotNone(proc.poll())

    def test_run_task_failure_bundles_stage_log_and_exit_75(self):
        with tempfile.TemporaryDirectory() as d:
            home = pathlib.Path(d)
            input_buf = io.BytesIO()
            with zipfile.ZipFile(input_buf, "w") as z:
                z.writestr("request-spec.json", json.dumps({"stage": "RENDERING", "outputName": "final-0.mp4"}))
            input_bytes = input_buf.getvalue()
            task_id = "a" * 64
            lease_id = "11111111-1111-1111-1111-111111111111"
            rev = "b" * 64
            uploaded = bytearray()

            class FakeProc:
                pid = 99999
                returncode = 75

                def poll(self):
                    return 75

            def fake_spawn(cmd, cwd, env, log_file):
                self.assertEqual(env.get("HTG_WORKER_MODE"), "1")
                log_file.write(b"starting render\ncontract.Blocked: UNLICENSED_RUN:src1:195s\n")
                log_file.flush()
                return FakeProc()

            finish_payload = {}

            def fake_request(route, body=None, token=None, lease=None, raw=False, server=None):
                if route.startswith(f"/tasks/{task_id}/input"):
                    return input_bytes
                if route.startswith(f"/tasks/{task_id}/output"):
                    uploaded.extend(body)
                    return {"offset": len(uploaded)}
                if route == f"/tasks/{task_id}/finish":
                    finish_payload.update(body)
                    return {"ok": True}
                return {"ok": True}

            task = {
                "taskId": task_id,
                "leaseId": lease_id,
                "stage": "RENDERING",
                "revision": rev,
                "bytes": len(input_bytes),
                "sha256": hashlib.sha256(input_bytes).hexdigest(),
                "deadline": time.time() + 120,
            }
            with (
                mock.patch.object(worker, "HOME", home),
                mock.patch.object(worker, "request", side_effect=fake_request),
                mock.patch.object(worker, "voice_ready", return_value=True),
                mock.patch.object(worker, "spawn_stage_process", side_effect=fake_spawn),
                redirect_stdout(io.StringIO()),
            ):
                worker.run_task("c" * 64, task, rev, server="https://nv.vuatudong.com")

            self.assertEqual(finish_payload["bytes"], len(uploaded))
            with zipfile.ZipFile(io.BytesIO(bytes(uploaded))) as z:
                self.assertEqual(sorted(z.namelist()), ["error.json", "stage.log"])
                err = json.loads(z.read("error.json").decode("utf-8"))
                self.assertEqual(err, {"error": "MEDIA_PROCESS_EXIT_75"})
                self.assertIn("Blocked: UNLICENSED_RUN:src1:195s", z.read("stage.log").decode("utf-8"))

    def test_build_release_resolves_htg_bridge_root_and_matches_worker_dispatch(self):
        br_spec = importlib.util.spec_from_file_location("build_release", HERE / "build-release.py")
        br = importlib.util.module_from_spec(br_spec)
        br_spec.loader.exec_module(br)

        wd_spec = importlib.util.spec_from_file_location(
            "worker_dispatch", HERE.parent.parent / "infra/htg-pipeline/worker_dispatch.py"
        )
        wd = importlib.util.module_from_spec(wd_spec)
        wd_spec.loader.exec_module(wd)

        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            pipe = root / "pipeline"
            rt = root / "custom-runtime"
            bridge = root / "active-bridge"
            _, got_rt, got_dest = br.resolve_paths(
                env={
                    "HTG_PIPELINE_ROOT": str(pipe),
                    "HTG_RUNTIME_DIR": str(rt),
                    "HTG_BRIDGE_ROOT": str(bridge),
                }
            )
            self.assertEqual(got_rt, rt.resolve())
            self.assertEqual(got_dest, (bridge / "worker-v1/release").resolve())

            for rel in br.FILES:
                p = rt / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(f"# stub {rel}\n", encoding="utf-8")

            data = {rel: br.digest(rt / rel) for rel in br.FILES}
            client_files = {name: br.digest(HERE / name) for name in br.TOP}
            client_files[".dockerignore"] = hashlib.sha256(br.DOCKERIGNORE).hexdigest()
            client_files.update({"kiri/" + name: spec[1] for name, spec in br.KIRI.items()})
            rev = hashlib.sha256(
                json.dumps({"runtime": data, "client": client_files}, sort_keys=True, separators=(",", ":")).encode()
            ).hexdigest()
            got_dest.mkdir(parents=True, exist_ok=True)
            manifest = {"revision": rev, "files": data, "client_files": client_files}
            (got_dest / "revision.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")
            (rt / "revision.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")

            self.assertEqual(wd.release_revision(bridge, rt), rev)
            with mock.patch.object(worker, "RUNTIME", rt):
                self.assertEqual(worker.revision(), rev)

    def test_voice_ready_reflects_live_status_and_rendering_passes_narrator(self):
        token = "d" * 64
        worker._VOICE_STATUS_CACHE.update({"key": None, "at": 0.0, "ready": False})
        with mock.patch.object(worker, "request", return_value={"ready": True, "provider": "ai33"}):
            self.assertTrue(worker.voice_ready(token=token, server="https://nv.vuatudong.com", force=True))
        with mock.patch.object(worker, "request", return_value={"ready": False, "reason": "VOICE_NOT_CONFIGURED"}):
            self.assertFalse(worker.voice_ready(token=token, server="https://nv.vuatudong.com", force=True))
        with mock.patch.object(worker, "request", side_effect=OSError("network down")):
            self.assertFalse(worker.voice_ready(token=token, server="https://nv.vuatudong.com", force=True))

        with tempfile.TemporaryDirectory() as td:
            root = pathlib.Path(td)
            (root / "request-spec.json").write_text(
                json.dumps({"stage": "RENDERING", "outputName": "final-0.mp4"}),
                encoding="utf-8",
            )
            with mock.patch.object(worker, "voice_ready", return_value=False):
                with self.assertRaisesRegex(RuntimeError, "LOCAL_VOICE_NOT_CONFIGURED"):
                    worker.stage_command("RENDERING", root, token=token, server="https://nv.vuatudong.com")
            with mock.patch.object(worker, "voice_ready", return_value=True):
                cmd = worker.stage_command("RENDERING", root, token=token, server="https://nv.vuatudong.com")
                self.assertIn("--narrator", cmd)
                self.assertTrue(cmd[cmd.index("--narrator") + 1].endswith("narrate.py"))


if __name__ == "__main__":
    unittest.main()
