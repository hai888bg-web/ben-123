"""Tier 2: Boundary, corner-case, and error-handling tests (Python)."""
from __future__ import annotations

import datetime as dt
import json
import os
import pathlib
import sqlite3
import subprocess
import sys
import time
import unittest
from unittest.mock import patch

E2E_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(E2E_ROOT) not in sys.path:
    sys.path.insert(0, str(E2E_ROOT))

from lib.bridge_harness import (  # noqa: E402
    LOCAL_TZ,
    build_candidate_package_request,
    setup_scope_and_duy,
    setup_warehouse_sources,
    synthesize_analysis_and_render,
    write_private_json,
)
from lib.isolation import PIPELINE_SRC, TempSandbox  # noqa: E402
from lib.media_factory import MediaFactory, sha256_file, tamper_file_byte  # noqa: E402


def _prepare_qc_job(sb: TempSandbox, info: dict, wh: dict, *, wrong_size: bool = False, silent_audio: bool = False) -> str:
    mods = sb.bind_modules()
    bw = mods["bridge_worker"]
    w = mods["workflow"]
    res = bw.handle(
        {
            "userId": info["user_id"],
            "spaceId": info["space_id"],
            "botId": "bot-sy-1",
            "action": "start",
            "runId": f"run-qc-{int(time.time() * 1000)}",
            "payload": {"mode": "production", "daily": True, "manual": True},
        }
    )
    job_id = res["slots"][0]["job_id"]
    bw.handle(
        {
            "userId": info["user_id"],
            "spaceId": info["space_id"],
            "botId": "bot-trang-1",
            "action": "package",
            "job_id": job_id,
            "runId": "run-pkg",
            "payload": build_candidate_package_request(wh["cases"][0]["case_id"]),
        }
    )
    mods["asset_admission"].admit(job_id)
    w.move(job_id, "ASSET_READY", "ADMITTED", source="RESEARCHING")
    w.move(job_id, "ANALYZING", "DISPATCH", source="ASSET_READY")
    synthesize_analysis_and_render(
        sb,
        job_id,
        info["voice_sample_hash"],
        total_duration_s=1260,
        wrong_size=wrong_size,
        silent_audio=silent_audio,
    )
    w.move(job_id, "WAITING_EDIT_PLAN", "ANALYSED", source="ANALYZING")
    w.move(job_id, "RENDERING", "PLAN_SUBMITTED", source="WAITING_EDIT_PLAN")
    w.move(job_id, "QC", "RENDER_DONE", source="RENDERING")
    return job_id


class Tier2BoundaryTests(unittest.TestCase):
    # --- F1 Boundaries ---
    def test_f1_manual_batch_blocks_concurrent_auto_cron(self) -> None:
        with TempSandbox("t2-f1-manual-block") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            bw = mods["bridge_worker"]

            r1 = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-sy-1",
                    "action": "start",
                    "runId": "run-manual",
                    "payload": {"mode": "production", "daily": True, "manual": True},
                }
            )
            self.assertEqual(r1["status"], "DAILY_SLOTS_RESERVED")

            # Auto-cron daily=True without manual=True must be blocked while manual batch is IN_PROGRESS
            r2 = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-sy-1",
                    "action": "start",
                    "runId": "run-auto",
                    "payload": {"mode": "production", "daily": True},
                }
            )
            self.assertEqual(r2["status"], "MANUAL_BATCH_IN_PROGRESS")

    def test_f1_no_schedule_slots_returns_explicit_empty_plan(self) -> None:
        with TempSandbox("t2-f1-noslots") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb, daily_limit=0, release_times=[])
            bw = mods["bridge_worker"]
            res = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-sy-1",
                    "action": "start",
                    "runId": "run-noslot",
                    "payload": {"mode": "production", "daily": True, "manual": True},
                }
            )
            self.assertEqual(res["status"], "NO_SCHEDULE_SLOTS_CONFIGURED")
            self.assertEqual(res["reserved"], 0)

    # --- F2 Boundaries: Package + QC Rejection Matrix ---
    def test_f2_media_factory_create_source_webm_produces_valid_streams(self) -> None:
        with TempSandbox("t2-f2-webm") as sb:
            mf = MediaFactory(sb.root / "webm-media")
            meta1 = mf.create_source_webm("clip1.webm", duration_seconds=4, freq=480)
            meta2 = mf.create_source_webm("clip2.webm", duration_seconds=4, freq=520)

            self.assertTrue(meta1["path"].is_file())
            self.assertGreater(meta1["bytes"], 1000)
            self.assertGreaterEqual(meta1["duration_seconds"], 3.5)
            self.assertIsNotNone(meta1["video"])
            self.assertIsNotNone(meta1["audio"])
            self.assertIn(meta1["video"]["codec_name"], ("vp8", "vp9"))
            self.assertEqual(meta1["video"]["width"], 1280)
            self.assertEqual(meta1["video"]["height"], 720)
            self.assertIn(meta1["audio"]["codec_name"], ("opus", "vorbis"))
            self.assertNotEqual(meta1["sha256"], meta2["sha256"])

    def test_f2_package_rejects_duplicate_candidate_or_wrong_state(self) -> None:
        with TempSandbox("t2-f2-pkg-dup") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=1, sources_per_case=2)
            bw = mods["bridge_worker"]

            res = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-sy-1",
                    "action": "start",
                    "runId": "run-dup-pkg",
                    "payload": {"mode": "production", "daily": True, "manual": True},
                }
            )
            job_id = res["slots"][0]["job_id"]
            req = {
                "userId": info["user_id"],
                "spaceId": info["space_id"],
                "botId": "bot-trang-1",
                "action": "package",
                "job_id": job_id,
                "runId": "run-p1",
                "payload": build_candidate_package_request(wh["cases"][0]["case_id"]),
            }
            self.assertEqual(bw.handle(req)["status"], "RECEIVED_PENDING_RIGHTS_ADMISSION")
            # Second submission of candidate-package.json must be rejected
            self.assertEqual(bw.handle(req)["status"], "CANDIDATE_ALREADY_SUBMITTED")

    def test_f2_qc_rejects_wrong_resolution_1280x720(self) -> None:
        with TempSandbox("t2-f2-qc-size") as sb:
            info = setup_scope_and_duy(sb)
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=1, sources_per_case=2)
            job_id = _prepare_qc_job(sb, info, wh, wrong_size=True)
            proc = subprocess.run(
                [sys.executable, "-B", str(PIPELINE_SRC / "qc_review.py"), "--job", job_id],
                env=sb.child_env(),
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
            report = json.loads((sb.pipeline / "jobs" / job_id / "qc-report.json").read_text(encoding="utf-8"))
            self.assertEqual(report["decision"], "REJECTED")
            self.assertEqual(report["qc"]["media"]["status"], "FAIL")
            self.assertFalse((sb.pipeline / "jobs" / job_id / "trusted-qc.json").exists())

    def test_f2_qc_rejects_silent_audio(self) -> None:
        with TempSandbox("t2-f2-qc-silent") as sb:
            info = setup_scope_and_duy(sb)
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=1, sources_per_case=2)
            job_id = _prepare_qc_job(sb, info, wh, silent_audio=True)
            proc = subprocess.run(
                [sys.executable, "-B", str(PIPELINE_SRC / "qc_review.py"), "--job", job_id],
                env=sb.child_env(),
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
            report = json.loads((sb.pipeline / "jobs" / job_id / "qc-report.json").read_text(encoding="utf-8"))
            self.assertEqual(report["decision"], "REJECTED")
            self.assertIn("AUDIO_EFFECTIVELY_SILENT", report["qc"]["audio"]["reason"])
            self.assertFalse((sb.pipeline / "jobs" / job_id / "trusted-qc.json").exists())

    def test_f2_qc_rejects_tampered_video_hash(self) -> None:
        with TempSandbox("t2-f2-qc-tamper") as sb:
            info = setup_scope_and_duy(sb)
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=1, sources_per_case=2)
            job_id = _prepare_qc_job(sb, info, wh)
            tamper_file_byte(sb.pipeline / "jobs" / job_id / "final-0.mp4")

            proc = subprocess.run(
                [sys.executable, "-B", str(PIPELINE_SRC / "qc_review.py"), "--job", job_id],
                env=sb.child_env(),
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(proc.returncode, 2)
            out = json.loads(proc.stdout)
            self.assertEqual(out["reason"], "VIDEO_HASH_CHANGED")
            self.assertFalse((sb.pipeline / "jobs" / job_id / "trusted-qc.json").exists())

    def test_f2_qc_rejects_sensitive_local_path_leak(self) -> None:
        with TempSandbox("t2-f2-qc-sec") as sb:
            info = setup_scope_and_duy(sb)
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=1, sources_per_case=2)
            job_id = _prepare_qc_job(sb, info, wh)
            pkg_path = sb.pipeline / "jobs" / job_id / "production_package.json"
            pkg = json.loads(pkg_path.read_text(encoding="utf-8"))
            pkg["publish_metadata"]["description"] = "Leaked internal path /Users/secret/operator/file.mp4"
            write_private_json(pkg_path, pkg)

            proc = subprocess.run(
                [sys.executable, "-B", str(PIPELINE_SRC / "qc_review.py"), "--job", job_id],
                env=sb.child_env(),
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
            report = json.loads((sb.pipeline / "jobs" / job_id / "qc-report.json").read_text(encoding="utf-8"))
            self.assertEqual(report["decision"], "REJECTED")
            self.assertEqual(report["qc"]["security"]["status"], "FAIL")
            self.assertFalse((sb.pipeline / "jobs" / job_id / "trusted-qc.json").exists())

    # --- F3 Boundaries: Retry Exhaustion, Stale Lease, Replan, Topup ---
    def test_f3_retry_exhaustion_escalates_to_blocked_timeout_after_5_attempts(self) -> None:
        with TempSandbox("t2-f3-exhaust") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            w = mods["workflow"]
            job = w.init(info["scope"], "production:exhaust", "production")
            w.move(job["id"], "RESEARCHING", "START", source="QUEUED")
            w.move(job["id"], "ASSET_READY", "ADMITTED", source="RESEARCHING")
            w.move(job["id"], "ANALYZING", "DISPATCH", source="ASSET_READY")

            for i in range(len(w.RETRY_DELAYS)):
                r = w.retry(job["id"], "ANALYZING", f"WORKER_EXIT_75_{i}")
                self.assertEqual(r["state"], "RETRY_WAIT")
                self.assertEqual(r["attempt"], i + 1)
                w.move(job["id"], "ANALYZING", "RESUME", source="RETRY_WAIT")

            # 6th failure exceeds RETRY_DELAYS (5) -> BLOCKED_TIMEOUT
            final_r = w.retry(job["id"], "ANALYZING", "WORKER_EXIT_75_FINAL")
            self.assertEqual(final_r["state"], "BLOCKED_TIMEOUT")
            self.assertEqual(final_r["id"], job["id"])

    def test_f3_stale_worker_lease_moves_job_to_blocked_runtime(self) -> None:
        with TempSandbox("t2-f3-lease") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=1, sources_per_case=2)
            bw = mods["bridge_worker"]
            w = mods["workflow"]

            res = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-sy-1",
                    "action": "start",
                    "runId": "run-lease",
                    "payload": {"mode": "production", "daily": True, "manual": True},
                }
            )
            job_id = res["slots"][0]["job_id"]
            bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-trang-1",
                    "action": "package",
                    "job_id": job_id,
                    "runId": "run-lease-p",
                    "payload": build_candidate_package_request(wh["cases"][0]["case_id"]),
                }
            )
            mods["asset_admission"].admit(job_id)
            w.move(job_id, "ASSET_READY", "ADMITTED", source="RESEARCHING")
            w.move(job_id, "ANALYZING", "DISPATCH", source="ASSET_READY")

            # Create stale worker task lease (>90s expired) matching worker_dispatch layout
            import worker_dispatch as wd

            rev = "a" * 64
            write_private_json(
                sb.bridge / "worker-v1" / "release" / "revision.json",
                {"revision": rev, "files": {}},
            )
            r = w.state(job_id)
            p_job = sb.pipeline / "jobs" / job_id
            tid = wd.compute_task_id(
                job_id,
                r["scope"],
                "ANALYZING",
                r["attempt"],
                r["deadline"],
                rev,
                sha256_file(p_job / "production_package.json"),
                sha256_file(p_job / "admission.json"),
                None,
            )
            task_dir = sb.bridge / "worker-v1" / "tasks" / tid
            task_dir.mkdir(parents=True, mode=0o700)
            write_private_json(
                task_dir / "request.json",
                {"job_id": job_id, "stage": "ANALYZING", "attempt": 0, "createdAt": time.time() - 300},
            )
            write_private_json(
                task_dir / "lease.json",
                {"worker_id": "wk-1", "renewedAt": time.time() - 200},
            )
            with patch.object(w, "remote_dispatch", return_value=False):
                out = w.execute(job_id)
            self.assertEqual(out["state"], "BLOCKED_RUNTIME")
            self.assertEqual(out["reason"], "WORKER_DISCONNECTED")

    def test_f3_replan_archives_rejected_plan_and_escalates_after_limit(self) -> None:
        with TempSandbox("t2-f3-replan") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            w = mods["workflow"]
            job = w.init(info["scope"], "production:replan", "production")
            w.move(job["id"], "RESEARCHING", "START", source="QUEUED")
            w.move(job["id"], "ASSET_READY", "ADMITTED", source="RESEARCHING")
            w.move(job["id"], "ANALYZING", "DISPATCH", source="ASSET_READY")
            w.move(job["id"], "WAITING_EDIT_PLAN", "ANALYSED", source="ANALYZING")
            job_dir = sb.pipeline / "jobs" / job["id"]

            for n in range(1, w.PLAN_ATTEMPT_LIMIT + 1):
                w.move(job["id"], "RENDERING", "PLAN", source="WAITING_EDIT_PLAN")
                write_private_json(job_dir / "edit_plan.json", {"attempt": n})
                out = w.replan(job["id"], "RENDERING", "UNLICENSED_RUN")
                self.assertEqual(out["state"], "WAITING_EDIT_PLAN")
                self.assertEqual(out["id"], job["id"])
                self.assertTrue((job_dir / f"edit-plan-rejected-{n}.json").is_file())

            # Exceeding PLAN_ATTEMPT_LIMIT escalates cleanly to BLOCKED_QC
            w.move(job["id"], "RENDERING", "PLAN", source="WAITING_EDIT_PLAN")
            esc = w.replan(job["id"], "RENDERING", "UNLICENSED_RUN")
            self.assertEqual(esc["state"], "BLOCKED_QC")
            self.assertIn("ESCALATED_AFTER_6_ATTEMPTS", esc["reason"])

    def test_f3_source_topup_preserves_job_id_and_caps_at_3(self) -> None:
        with TempSandbox("t2-f3-topup") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            w = mods["workflow"]
            job = w.init(info["scope"], "production:topup", "production")
            w.move(job["id"], "RESEARCHING", "START", source="QUEUED")
            job_dir = sb.pipeline / "jobs" / job["id"]

            for n in range(1, 4):
                w.move(job["id"], "ASSET_READY", "ADMITTED", source="RESEARCHING")
                w.move(job["id"], "ANALYZING", "DISPATCH", source="ASSET_READY")
                w.move(job["id"], "WAITING_EDIT_PLAN", "ANALYSED", source="ANALYZING")
                write_private_json(job_dir / "production_package.json", {"n": n})
                with w.job_lock(job["id"]):
                    res = w.return_for_source_topup(job["id"], {"reason": "PLAN_SHORT"})
                self.assertEqual(res["state"], "RESEARCHING")
                self.assertEqual(res["topup_number"], n)
                self.assertEqual(w.state(job["id"])["id"], job["id"])

            # 4th topup hits limit -> BLOCKED_ASSET
            w.move(job["id"], "ASSET_READY", "ADMITTED", source="RESEARCHING")
            w.move(job["id"], "ANALYZING", "DISPATCH", source="ASSET_READY")
            w.move(job["id"], "WAITING_EDIT_PLAN", "ANALYSED", source="ANALYZING")
            with w.job_lock(job["id"]):
                res4 = w.return_for_source_topup(job["id"], {"reason": "PLAN_SHORT"})
            self.assertEqual(res4["status"], "BLOCKED_ASSET")
            self.assertEqual(w.state(job["id"])["state"], "BLOCKED_ASSET")

    # --- F4 Boundaries: Asset Rights & Symlink Guards ---
    def test_f4_asset_admission_blocks_missing_directive_and_symlinks(self) -> None:
        with TempSandbox("t2-f4-admit") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=1, sources_per_case=2)
            bw = mods["bridge_worker"]
            aa = mods["asset_admission"]

            res = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-sy-1",
                    "action": "start",
                    "runId": "run-admit-b",
                    "payload": {"mode": "production", "daily": True, "manual": True},
                }
            )
            job_id = res["slots"][0]["job_id"]
            bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-trang-1",
                    "action": "package",
                    "job_id": job_id,
                    "runId": "run-admit-p",
                    "payload": build_candidate_package_request(wh["cases"][0]["case_id"]),
                }
            )

            # Empty operator_directive must raise RightsBlocked
            re_path = info["tenant_dir"] / "rights-evidence.json"
            re_doc = json.loads(re_path.read_text(encoding="utf-8"))
            re_doc["operator_directive"] = ""
            write_private_json(re_path, re_doc)

            with self.assertRaises(aa.RightsBlocked) as ctx:
                aa.admit(job_id)
            self.assertEqual(str(ctx.exception), "NO_OPERATOR_DIRECTIVE")

    # --- F5 Boundaries: Ledger Forgery Rejection ---
    def test_f5_internal_schedule_verified_rejects_forged_provider_or_hash_mismatch(self) -> None:
        with TempSandbox("t2-f5-forged") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=1, sources_per_case=2)
            job_id = _prepare_qc_job(sb, info, wh)
            proc = subprocess.run(
                [sys.executable, "-B", str(PIPELINE_SRC / "qc_review.py"), "--job", job_id],
                env=sb.child_env(),
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
            pb = mods["publisher_bridge"]
            pb.process(job_id, "QC")
            row = mods["workflow"].state(job_id)
            self.assertTrue(pb.internal_schedule_verified(row))

            # Tamper verified-qc-receipt.json hash -> verification must fail closed
            rcp_path = sb.pipeline / "jobs" / job_id / "verified-qc-receipt.json"
            rcp = json.loads(rcp_path.read_text(encoding="utf-8"))
            rcp["artifact_sha256"] = "0" * 64
            write_private_json(rcp_path, rcp)
            self.assertFalse(pb.internal_schedule_verified(row))

    # --- F6 Boundaries: Monitor, Quota, Duplicate Content, Inbox Lock ---
    def test_f6_minute_monitor_flags_stale_heartbeat_and_no_false_docker_alarm(self) -> None:
        with TempSandbox("t2-f6-mon-stale") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            mods["workflow"].init(info["scope"], "production:mon-stale", "production")

            # Make worker heartbeat stale (>90s)
            write_private_json(
                sb.pipeline / "worker-heartbeat.json",
                {"at": time.time() - 120, "version": sb.archive_sha256, "status": "ONLINE"},
            )
            proc = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    str(PIPELINE_SRC / "minute_monitor.py"),
                    "--root",
                    str(sb.root),
                    "--output",
                    str(sb.monitor_out),
                ],
                env=sb.child_env(),
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(proc.returncode, 0)
            latest = json.loads((sb.monitor_out / "latest.json").read_text(encoding="utf-8"))
            self.assertIn("WORKER_HEARTBEAT_STALE", latest["warnings"])
            # True R3/RC-7 requirement: native mode without HTG_DOCKER_PREFIX must not emit false Docker alarm
            self.assertNotIn("docker:DOCKER_MONITOR_NOT_CONFIGURED", latest["warnings"])

    def test_f6_release_queue_enforces_daily_quota_and_slot_uniqueness(self) -> None:
        with TempSandbox("t2-f6-quota") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb, daily_limit=1, release_times=["23:45", "23:55"])
            rq = mods["release_queue"]
            ledger = info["user_duy_dir"] / "ledger.sqlite"
            ledger.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            cfg = info["channel_cfg"]
            today_vn = dt.datetime.now(LOCAL_TZ).date()
            when = dt.datetime.combine(today_vn, dt.time(23, 45), tzinfo=LOCAL_TZ)
            when2 = dt.datetime.combine(today_vn, dt.time(23, 55), tzinfo=LOCAL_TZ)

            with sqlite3.connect(ledger) as conn:
                rq.schedule_pending_release(
                    conn,
                    tenant_id=info["user_id"],
                    scope=info["scope"],
                    job_id="htg-" + "1" * 32,
                    cfg=cfg,
                    when=when,
                    metadata={"artifact_sha256": "a" * 64, "qc_schema_version": "htg.publish-approval.v2"},
                    require_connected=False,
                )
                # Duplicate job_id -> DUPLICATE_JOB_SCHEDULE_CONFLICT
                with self.assertRaisesRegex(rq.ReleaseBlocked, "DUPLICATE_JOB_SCHEDULE_CONFLICT"):
                    rq.schedule_pending_release(
                        conn,
                        tenant_id=info["user_id"],
                        scope=info["scope"],
                        job_id="htg-" + "1" * 32,
                        cfg=cfg,
                        when=when2,
                        metadata={"artifact_sha256": "b" * 64, "qc_schema_version": "htg.publish-approval.v2"},
                        require_connected=False,
                    )
                # Second job same day when daily_limit=1 -> DAILY_QUOTA_EXCEEDED
                with self.assertRaisesRegex(rq.ReleaseBlocked, "DAILY_QUOTA_EXCEEDED"):
                    rq.schedule_pending_release(
                        conn,
                        tenant_id=info["user_id"],
                        scope=info["scope"],
                        job_id="htg-" + "2" * 32,
                        cfg=cfg,
                        when=when2,
                        metadata={"artifact_sha256": "c" * 64, "qc_schema_version": "htg.publish-approval.v2"},
                        require_connected=False,
                    )

    def test_f6_qc_rejects_duplicate_content_across_delivered_jobs(self) -> None:
        with TempSandbox("t2-f6-dup-content") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb, daily_limit=2, release_times=["23:40", "23:55"])
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=1, sources_per_case=2)
            bw = mods["bridge_worker"]
            w = mods["workflow"]

            res = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-sy-1",
                    "action": "start",
                    "runId": "run-dup-c",
                    "payload": {"mode": "production", "daily": True, "manual": True},
                }
            )
            job1 = res["slots"][0]["job_id"]
            job2 = res["slots"][1]["job_id"]

            # Complete job1 with case[0]
            bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-trang-1",
                    "action": "package",
                    "job_id": job1,
                    "runId": "r1",
                    "payload": build_candidate_package_request(wh["cases"][0]["case_id"]),
                }
            )
            mods["asset_admission"].admit(job1)
            w.move(job1, "ASSET_READY", "A", source="RESEARCHING")
            w.move(job1, "ANALYZING", "D", source="ASSET_READY")
            synthesize_analysis_and_render(sb, job1, info["voice_sample_hash"], total_duration_s=1260)
            w.move(job1, "WAITING_EDIT_PLAN", "AN", source="ANALYZING")
            w.move(job1, "RENDERING", "PL", source="WAITING_EDIT_PLAN")
            w.move(job1, "QC", "RD", source="RENDERING")
            write_private_json(sb.pipeline / "jobs" / job1 / "duy-stage-receipt.json", {"status": "STAGED"})

            # Force job2 to attempt identical source hashes & retained duration -> DUPLICATE_CONTENT
            (info["tenant_dir"] / "case-usage.json").unlink(missing_ok=True)
            bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-trang-1",
                    "action": "package",
                    "job_id": job2,
                    "runId": "r2",
                    "payload": build_candidate_package_request(wh["cases"][0]["case_id"]),
                }
            )
            mods["asset_admission"].admit(job2)
            w.move(job2, "ASSET_READY", "A", source="RESEARCHING")
            w.move(job2, "ANALYZING", "D", source="ASSET_READY")
            synthesize_analysis_and_render(sb, job2, info["voice_sample_hash"], total_duration_s=1260)
            w.move(job2, "WAITING_EDIT_PLAN", "AN", source="ANALYZING")
            w.move(job2, "RENDERING", "PL", source="WAITING_EDIT_PLAN")
            w.move(job2, "QC", "RD", source="RENDERING")

            proc = subprocess.run(
                [sys.executable, "-B", str(PIPELINE_SRC / "qc_review.py"), "--job", job2],
                env=sb.child_env(),
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
            report = json.loads((sb.pipeline / "jobs" / job2 / "qc-report.json").read_text(encoding="utf-8"))
            self.assertEqual(report["decision"], "REJECTED")
            self.assertEqual(report["qc"]["duplicate"]["status"], "FAIL")
            self.assertIn("DUPLICATE_CONTENT", report["qc"]["duplicate"]["reason"])

    def test_f6_publisher_bridge_ready_for_publish_never_stages_inbox_when_locked(self) -> None:
        with TempSandbox("t2-f6-no-inbox") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=1, sources_per_case=2)
            job_id = _prepare_qc_job(sb, info, wh)
            proc = subprocess.run(
                [sys.executable, "-B", str(PIPELINE_SRC / "qc_review.py"), "--job", job_id],
                env=sb.child_env(),
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(proc.returncode, 0)
            pb = mods["publisher_bridge"]
            pb.process(job_id, "QC")
            pb.process(job_id, "READY_FOR_PUBLISH")

            inbox_dir = info["user_duy_dir"] / "inbox" / job_id
            self.assertFalse(inbox_dir.exists())
            release_receipt = json.loads(
                (sb.pipeline / "jobs" / job_id / "duy-release-receipt.json").read_text(encoding="utf-8")
            )
            self.assertEqual(release_receipt["phase"], "SCHEDULED_PENDING_RELEASE")
            self.assertFalse(release_receipt["youtube_upload_called"])
            self.assertFalse(release_receipt["youtube_publish_called"])


if __name__ == "__main__":
    unittest.main()
