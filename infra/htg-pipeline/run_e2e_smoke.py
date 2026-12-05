#!/usr/bin/env python3
"""End-to-End Smoke Test for HT-Group Pipeline (Sỹ -> Trang -> Huy -> QC -> Duy).

Runs in an isolated temporary sandbox (never mutates live production DBs)
and enforces HTG_ALLOW_LIVE_YOUTUBE_PUBLISH=0 (Unlisted/Private safe mode).
Writes per-bot logs to /tmp/htg-e2e-logs/{sy,trang,huy,qc,duy}.log.
"""
from __future__ import annotations

import base64
import json
import os
import pathlib
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
E2E_LIB = REPO_ROOT / "tests" / "htg-e2e"
PIPELINE_DIR = pathlib.Path(__file__).resolve().parent
LOG_DIR = pathlib.Path("/tmp/htg-e2e-logs")

if str(E2E_LIB) not in sys.path:
    sys.path.insert(0, str(E2E_LIB))
if str(PIPELINE_DIR) not in sys.path:
    sys.path.insert(0, str(PIPELINE_DIR))

from lib.bridge_harness import (  # noqa: E402
    build_candidate_package_request,
    setup_scope_and_duy,
    setup_warehouse_sources,
    synthesize_analysis_and_render,
    write_private_json,
)
from lib.isolation import TempSandbox  # noqa: E402


def _log(bot: str, msg: str) -> None:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    line = f"[{time.strftime('%H:%M:%S')}] [{bot.upper()}] {msg}"
    print(line, flush=True)
    with (LOG_DIR / f"{bot.lower()}.log").open("a", encoding="utf-8") as f:
        f.write(line + "\n")


class _MockWebhookHandler(BaseHTTPRequestHandler):
    received: list[dict] = []

    def log_message(self, *args):  # noqa: D102
        pass

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length).decode("utf-8", errors="replace")
        try:
            payload = json.loads(body)
        except Exception:
            payload = {"raw": body}
        self.__class__.received.append(payload)
        raw = b'{"ok":true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


def main() -> int:
    if LOG_DIR.exists():
        shutil.rmtree(LOG_DIR)
    LOG_DIR.mkdir(parents=True, exist_ok=True)

    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    os.environ["HTG_ALLOW_LIVE_YOUTUBE_PUBLISH"] = "0"
    os.environ["SANDBOX_PROVIDER"] = "local-vm"
    os.environ["HTG_TRANG_NATIVE"] = "1"

    # Start local mock webhook server to verify Trang's webhook dispatch
    webhook_srv = HTTPServer(("127.0.0.1", 0), _MockWebhookHandler)
    wh_port = webhook_srv.server_address[1]
    wh_thread = threading.Thread(target=webhook_srv.serve_forever, daemon=True)
    wh_thread.start()
    webhook_url = f"http://127.0.0.1:{wh_port}/webhook"

    with TempSandbox("e2e-smoke") as sb:
        mods = sb.bind_modules()
        info = setup_scope_and_duy(sb, daily_limit=1)
        wh = setup_warehouse_sources(sb, info["scope"], num_cases=1, sources_per_case=2)

        bw = mods["bridge_worker"]
        w = mods["workflow"]
        pb = mods["publisher_bridge"]
        wo = mods["wake_outbox"]
        sr = mods["scope_registry"]
        sp = __import__("source_policy")
        contract = __import__("contract")
        cfg = sr.get(sb.bridge, info["scope"])

        # ------------------------------------------------------------------
        # 1. SỸ: Trigger manual production start (creates brand-new job_id)
        # ------------------------------------------------------------------
        req_start = "11111111-1111-4222-8333-444444444444"
        write_private_json(
            sb.bridge / "requests" / f"{req_start}.json",
            {
                "request_id": req_start,
                "action": "start",
                "payload": {
                    "mode": "production",
                    "daily": True,
                    "manual": True,
                },
                "botId": "bot-sy-1",
                "spaceId": info["space_id"],
                "userId": info["user_id"],
                "runId": "run-smoke-sy",
            },
        )
        bw.tick()
        start_receipt = json.loads(
            (sb.bridge / "receipts" / f"{req_start}.json").read_text(encoding="utf-8")
        )
        job_id = start_receipt["result"]["slots"][0]["job_id"]
        _log("sy", f"Created mock job_id={job_id}, status={start_receipt['result']['status']}, privacy=unlisted")

        # ------------------------------------------------------------------
        # 2. TRANG: Verify 12-25m filter + package admission + Webhook
        # ------------------------------------------------------------------
        short_ok = sp.duration_ok(600.0)   # 10 min -> False
        ok_ok = sp.duration_ok(1080.0)     # 18 min -> True
        long_ok = sp.duration_ok(1700.0)   # 28.3 min -> False
        _log("trang", f"Duration filter check (12-25m): 10m={short_ok}, 18m={ok_ok}, 28m={long_ok}")
        assert short_ok is False
        assert ok_ok is True
        assert long_ok is False

        req_pkg = "22222222-1111-4222-8333-444444444444"
        pkg_req = build_candidate_package_request(wh["cases"][0]["case_id"])
        write_private_json(
            sb.bridge / "requests" / f"{req_pkg}.json",
            {
                "request_id": req_pkg,
                "action": "package",
                "job_id": job_id,
                "payload": pkg_req,
                "botId": "bot-trang-1",
                "spaceId": info["space_id"],
                "userId": info["user_id"],
                "runId": "run-smoke-trang",
            },
        )
        bw.tick()
        pkg_receipt = json.loads(
            (sb.bridge / "receipts" / f"{req_pkg}.json").read_text(encoding="utf-8")
        )
        _log("trang", f"Package receipt: {pkg_receipt['result'].get('status')} {pkg_receipt['result'].get('reason', '')}")
        if pkg_receipt["result"].get("status") == "AUTO_PACKAGE_MANAGED":
            pkg_doc = __import__("package_builder").build(job_id, pkg_req)
            w.jsonwrite(sb.pipeline / "jobs" / job_id / "candidate-package.json", pkg_doc)
            _log("trang", "Auto-built candidate-package.json via package_builder.build()")
        adm_ok = mods["asset_admission"].admit(job_id)
        job_dir = sb.pipeline / "jobs" / job_id
        _log("trang", f"Asset admission: ok={adm_ok}, files={[p.name for p in (job_dir / 'assets').rglob('*') if p.is_file()]}")
        w.move(job_id, "ASSET_READY", "ADMITTED", source="RESEARCHING")
        w.move(job_id, "ANALYZING", "DISPATCH", source="ASSET_READY")

        wh_res = wo.dispatch_webhook(
            webhook_url,
            {"event": "ASSET_READY", "job_id": job_id, "scope": info["scope"]},
            info["scope"],
            job_id=job_id,
        )
        _log("trang", f"Webhook dispatch result: {json.dumps(wh_res)} (received={len(_MockWebhookHandler.received)})")
        assert wh_res["delivered"] is True

        # ------------------------------------------------------------------
        # 3. HUY: Verify Logo Blur + English Script Gate + Render 21m MP4
        # ------------------------------------------------------------------
        import logo_blur

        # Generate a 2-second 640x360 test clip and run real ffmpeg logo blur
        with tempfile.TemporaryDirectory() as tmp_blur:
            raw_clip = pathlib.Path(tmp_blur) / "raw.mp4"
            blurred_clip = pathlib.Path(tmp_blur) / "blurred.mp4"
            subprocess.run(
                [
                    "ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=blue:s=640x360:d=1",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", str(raw_clip),
                ],
                capture_output=True,
                check=True,
            )
            blur_res = logo_blur.blur_source_logos(raw_clip, blurred_clip)
            _log("huy", f"Logo blur result: regions={len(blur_res['regions'])}, blurred_bytes={blurred_clip.stat().st_size}")
            assert blurred_clip.is_file() and blurred_clip.stat().st_size > 0

        # English script validation before Voice API
        vi_ok = contract.is_english_script("Xin chào các bạn hôm nay chúng ta phân tích video.", "vi")
        en_ok = contract.is_english_script("Welcome back everyone, today we break down the full story.", "en")
        _log("huy", f"Voice API English script gate: vi_allowed={vi_ok}, en_allowed={en_ok}")
        assert vi_ok is False and en_ok is True

        render_info = synthesize_analysis_and_render(
            sb, job_id, info["voice_sample_hash"], total_duration_s=1260
        )
        thumb_src = next((job_dir / "assets").glob("*-thumb.jpg"))
        shutil.copy2(thumb_src, job_dir / "render-0" / "thumbnail-original.jpg")
        w.move(job_id, "WAITING_EDIT_PLAN", "ANALYSED", source="ANALYZING")
        w.move(job_id, "RENDERING", "PLAN_SUBMITTED", source="WAITING_EDIT_PLAN")
        w.move(job_id, "QC", "RENDER_DONE", source="RENDERING")
        _log("huy", f"Rendered final MP4: {render_info['final_mp4']} (21 min)")

        # ------------------------------------------------------------------
        # 4. QC: Non-blocking qc_review.py (YELLOW_ALERT + PASS)
        # ------------------------------------------------------------------
        proc = subprocess.run(
            [sys.executable, "-B", str(PIPELINE_DIR / "qc_review.py"), "--job", job_id],
            env=sb.child_env(),
            capture_output=True,
            text=True,
            timeout=60,
        )
        qc_out = json.loads(proc.stdout)
        _log("qc", f"QC decision={qc_out['decision']}, failures={qc_out['failures']}, warnings={len(qc_out.get('warnings', []))}")
        assert proc.returncode == 0
        assert qc_out["decision"] == "APPROVE_FOR_PUBLISH"
        assert qc_out["failures"] == []

        # ------------------------------------------------------------------
        # 5. DUY: Auto-queue + Schedule (HTG_ALLOW_LIVE_YOUTUBE_PUBLISH=0)
        # ------------------------------------------------------------------
        pb_res = pb.process(job_id, "QC")
        if pb_res.get("state") == "WAITING_THUMBNAIL":
            tw = __import__("thumbnail_workflow")
            doc = tw.input_doc(job_id)
            thumb_bytes = (job_dir / "render-0" / "thumbnail-original.jpg").read_bytes()
            tw_res = tw.accept(
                job_id,
                info["scope"],
                {
                    "artifact_sha256": doc["artifact_sha256"],
                    "original_sha256": doc["original_sha256"],
                    "package_sha256": doc["package_sha256"],
                    "image_base64": base64.b64encode(thumb_bytes).decode("ascii"),
                },
            )
            _log("trang", f"Thumbnail 16:9 accepted (no 200KB cap): {tw_res}")
            pb_res = pb.process(job_id, "WAITING_THUMBNAIL")
        bw.emit()
        _log("duy", f"pb.process -> state={pb_res.get('state')}")
        job_dir = sb.pipeline / "jobs" / job_id
        duy_q = json.loads((job_dir / "duy-queue-receipt.json").read_text(encoding="utf-8"))
        duy_rel = json.loads((job_dir / "duy-release-receipt.json").read_text(encoding="utf-8"))
        _log(
            "duy",
            f"Queue status={duy_q['status']}, release_phase={duy_rel['phase']}, "
            f"slot_at={duy_rel.get('slot_at')}, live_youtube_called={duy_q['youtube_upload_called']}",
        )
        assert duy_q["status"] == "QUEUED_AFTER_QC"
        assert duy_rel["phase"] == "SCHEDULED_PENDING_RELEASE"

        with sqlite3.connect(sb.pipeline / "jobs.sqlite") as conn:
            states = [
                r[0]
                for r in conn.execute("SELECT new_state FROM events WHERE job=? ORDER BY seq", (job_id,)).fetchall()
            ]
        _log("sy", f"Final job state trail: {' -> '.join(states)}")

    webhook_srv.shutdown()
    print(f"\nE2E SMOKE PASSED! Logs saved in {LOG_DIR}/", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
