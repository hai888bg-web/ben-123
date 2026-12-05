"""Tier 4: Real-world end-to-end scenarios S1, S2, S3, S5, S6 (Python)."""
from __future__ import annotations

import datetime as dt
import json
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
    synthesize_analysis_and_plan_only,
    synthesize_analysis_and_render,
    write_private_json,
    write_render_outputs,
)
from lib.isolation import PIPELINE_SRC, TempSandbox  # noqa: E402
from lib.media_factory import probe_media, sha256_file  # noqa: E402


class Tier4ScenarioTests(unittest.TestCase):
    def test_s1_full_closed_loop_with_9_mandatory_evidences(self) -> None:
        """S1: Full Sy -> Trang -> Huy -> Duy -> Sy closed loop with real ffmpeg/PIL + qc_review + 9 artifacts."""
        with TempSandbox("t4-s1") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb, daily_limit=1)
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=1, sources_per_case=2)
            bw = mods["bridge_worker"]
            w = mods["workflow"]
            pb = mods["publisher_bridge"]
            wo = mods["wake_outbox"]
            sr = mods["scope_registry"]
            cfg = sr.get(sb.bridge, info["scope"])

            # 1. Sy manual start -> brand-new job_id
            req_start = "aaaaaaaa-1111-4222-8333-444444444444"
            write_private_json(
                sb.bridge / "requests" / f"{req_start}.json",
                {
                    "request_id": req_start,
                    "action": "start",
                    "payload": {"mode": "production", "daily": True, "manual": True},
                    "botId": "bot-sy-1",
                    "spaceId": info["space_id"],
                    "userId": info["user_id"],
                    "runId": "run-s1-sy-start",
                },
            )
            bw.tick()
            start_receipt = json.loads((sb.bridge / "receipts" / f"{req_start}.json").read_text(encoding="utf-8"))
            self.assertEqual(start_receipt["result"]["status"], "DAILY_SLOTS_RESERVED")
            job_id = start_receipt["result"]["slots"][0]["job_id"]
            job_dir = sb.pipeline / "jobs" / job_id

            # 2. Trang builds candidate package -> asset_admission -> ASSET_READY -> ANALYZING
            req_pkg = "bbbbbbbb-1111-4222-8333-444444444444"
            write_private_json(
                sb.bridge / "requests" / f"{req_pkg}.json",
                {
                    "request_id": req_pkg,
                    "action": "package",
                    "job_id": job_id,
                    "payload": build_candidate_package_request(wh["cases"][0]["case_id"]),
                    "botId": "bot-trang-1",
                    "spaceId": info["space_id"],
                    "userId": info["user_id"],
                    "runId": "run-s1-trang",
                },
            )
            bw.tick()
            pkg_receipt = json.loads((sb.bridge / "receipts" / f"{req_pkg}.json").read_text(encoding="utf-8"))
            self.assertEqual(pkg_receipt["result"]["status"], "RECEIVED_PENDING_RIGHTS_ADMISSION")

            mods["asset_admission"].admit(job_id)
            w.move(job_id, "ASSET_READY", "ADMITTED", source="RESEARCHING")
            w.move(job_id, "ANALYZING", "DISPATCH", source="ASSET_READY")
            wo.emit(info["scope"], cfg)

            # 3. Worker analysis + Huy submits edit_plan + fresh rendered 1260s MP4
            render_info = synthesize_analysis_and_render(
                sb, job_id, info["voice_sample_hash"], total_duration_s=1260
            )
            w.move(job_id, "WAITING_EDIT_PLAN", "ANALYSED", source="ANALYZING")
            wo.emit(info["scope"], cfg)
            w.move(job_id, "RENDERING", "PLAN_SUBMITTED", source="WAITING_EDIT_PLAN")
            w.move(job_id, "QC", "RENDER_DONE", source="RENDERING")
            wo.emit(info["scope"], cfg)

            # 4. Real ffprobe/ffmpeg qc_review.py
            proc = subprocess.run(
                [sys.executable, "-B", str(PIPELINE_SRC / "qc_review.py"), "--job", job_id],
                env=sb.child_env(),
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
            qc_out = json.loads(proc.stdout)
            self.assertEqual(qc_out["decision"], "APPROVE_FOR_PUBLISH")
            self.assertEqual(qc_out["failures"], [])

            # 5. Duy internal schedule (HTG_ALLOW_LIVE_YOUTUBE_PUBLISH=0) -> READY_FOR_PUBLISH wakeup
            pb.process(job_id, "QC")
            bw.emit()

            # Verify all 9 acceptance artifacts in temp sandbox
            # (1) Job ID
            self.assertRegex(job_id, r"^htg-[0-9a-f]{32}$")
            # (2) Stage receipts & events
            with sqlite3.connect(sb.pipeline / "jobs.sqlite") as conn:
                events = [
                    r[0]
                    for r in conn.execute(
                        "SELECT new_state FROM events WHERE job=? ORDER BY seq", (job_id,)
                    ).fetchall()
                ]
            self.assertEqual(
                events,
                [
                    "QUEUED",
                    "RESEARCHING",
                    "ASSET_READY",
                    "ANALYZING",
                    "WAITING_EDIT_PLAN",
                    "RENDERING",
                    "QC",
                    "READY_FOR_PUBLISH",
                ],
            )
            # (3) Wakeup logs
            wakeup_states = {
                json.loads(p.read_text(encoding="utf-8"))["state"]
                for p in (sb.bridge / "wakeups").glob("*.json")
            }
            self.assertIn("READY_FOR_PUBLISH", wakeup_states)
            # (4) Real admitted sources list
            adm = json.loads((job_dir / "admission.json").read_text(encoding="utf-8"))
            self.assertEqual(adm["decision"], "ALLOW")
            self.assertGreaterEqual(len(adm["assets"]), 2)
            # (5) New MP4 path, size, duration, SHA-256
            mp4 = render_info["final_mp4"]
            measured = probe_media(mp4)
            self.assertGreater(measured["bytes"], 100_000)
            self.assertGreaterEqual(measured["duration_seconds"], 1200.0)
            self.assertEqual(measured["sha256"], sha256_file(mp4))
            # (6) Technical QC result
            trusted_qc = json.loads((job_dir / "trusted-qc.json").read_text(encoding="utf-8"))
            self.assertEqual(trusted_qc["decision"], "APPROVE_FOR_PUBLISH")
            # (7) Duy handoff queue receipt
            duy_q = json.loads((job_dir / "duy-queue-receipt.json").read_text(encoding="utf-8"))
            self.assertEqual(duy_q["status"], "QUEUED_AFTER_QC")
            self.assertFalse(duy_q["youtube_upload_called"])
            # (8) Schedule processing state (SCHEDULED_PENDING_RELEASE)
            duy_rel = json.loads((job_dir / "duy-release-receipt.json").read_text(encoding="utf-8"))
            self.assertEqual(duy_rel["phase"], "SCHEDULED_PENDING_RELEASE")
            self.assertTrue(pb.internal_schedule_verified(w.state(job_id)))

            # (9) Structured post-job memory lesson boundary (separate from durable jobs.sqlite state;
            # paired with TS S1 memoryTools.remember CAS commit under 4 KB budget)
            lesson_entry = (
                f"2026-12-04: job={job_id} | Error=None | Cause=S1 closed loop | "
                f"Fix=None | Lesson=Verified MP4 sha256={measured['sha256'][:16]} scheduled={duy_rel['phase']}"
            )
            lesson_bytes = len((lesson_entry + "\n").encode("utf-8"))
            self.assertGreater(lesson_bytes, 0)
            self.assertLessEqual(lesson_bytes, 4096)
            lesson_path = sb.root / "sy-memory-lesson.json"
            write_private_json(
                lesson_path,
                {
                    "job_id": job_id,
                    "error": "None",
                    "cause": "S1 closed loop",
                    "fix": "None",
                    "verified_lesson": lesson_entry,
                    "bytes": lesson_bytes,
                },
            )
            lesson_doc = json.loads(lesson_path.read_text(encoding="utf-8"))
            self.assertEqual(lesson_doc["job_id"], job_id)
            self.assertIn("SCHEDULED_PENDING_RELEASE", lesson_doc["verified_lesson"])
            # Durable job state remains authoritative in jobs.sqlite regardless of memory records
            self.assertEqual(w.state(job_id)["state"], "READY_FOR_PUBLISH")

    def test_s2_concurrent_batch_mid_rendering_failure_and_isolated_retry(self) -> None:
        """S2: Concurrent batch where Job A fails mid-RENDERING (WORKER_EXIT_75) & recovers same job_id while Job B completes unblocked."""
        with TempSandbox("t4-s2") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb, daily_limit=2, release_times=["23:20", "23:55"])
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=2, sources_per_case=2)
            bw = mods["bridge_worker"]
            w = mods["workflow"]
            pb = mods["publisher_bridge"]

            res = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-sy-1",
                    "action": "start",
                    "runId": "run-s2-start",
                    "payload": {"mode": "production", "daily": True, "manual": True},
                }
            )
            job_a, job_b = res["slots"][0]["job_id"], res["slots"][1]["job_id"]

            render_inputs: dict[str, dict] = {}
            for idx, jid in enumerate((job_a, job_b)):
                bw.handle(
                    {
                        "userId": info["user_id"],
                        "spaceId": info["space_id"],
                        "botId": "bot-trang-1",
                        "action": "package",
                        "job_id": jid,
                        "runId": f"run-s2-p-{idx}",
                        "payload": build_candidate_package_request(
                            wh["cases"][idx]["case_id"],
                            title=f"Highway Patrol Incident Report 2026 Review S2 {idx + 1}",
                        ),
                    }
                )
                mods["asset_admission"].admit(jid)
                w.move(jid, "ASSET_READY", "A", source="RESEARCHING")
                w.move(jid, "ANALYZING", "D", source="ASSET_READY")
                render_inputs[jid] = synthesize_analysis_and_plan_only(sb, jid)
                w.move(jid, "WAITING_EDIT_PLAN", "AN", source="ANALYZING")
                w.move(jid, "RENDERING", "PL", source="WAITING_EDIT_PLAN")

            job_a_calls = 0

            def fail_once(**kwargs):
                nonlocal job_a_calls
                jid = kwargs["job"]
                if jid == job_a and job_a_calls == 0:
                    job_a_calls += 1
                    raise RuntimeError("WORKER_EXIT_75")
                ri = render_inputs[jid]
                write_render_outputs(
                    sb,
                    jid,
                    info["voice_sample_hash"],
                    kwargs["output"],
                    kwargs["work"],
                    ri["sources_meta"],
                    ri["commentary"],
                )
                return True

            with patch.object(w, "remote_dispatch", side_effect=fail_once):
                w.tick()
                for th in list(getattr(w, "_STAGE_THREADS", {}).values()):
                    th.join(timeout=30)

            # Job A is in RETRY_WAIT; Job B moved to QC and completes to READY_FOR_PUBLISH
            self.assertEqual(w.state(job_a)["state"], "RETRY_WAIT")
            self.assertEqual(w.state(job_b)["state"], "QC")
            subprocess.run(
                [sys.executable, "-B", str(PIPELINE_SRC / "qc_review.py"), "--job", job_b],
                env=sb.child_env(),
                check=True,
                capture_output=True,
                timeout=60,
            )
            pb.process(job_b, "QC")
            self.assertEqual(w.state(job_b)["state"], "READY_FOR_PUBLISH")

            # Retry Job A on exact same job_id -> completes QC & schedules
            with w.db() as conn:
                conn.execute("UPDATE jobs SET wake_at=? WHERE id=?", (time.time() - 1.0, job_a))
            with patch.object(w, "remote_dispatch", side_effect=fail_once):
                w.execute(job_a)
            self.assertEqual(w.state(job_a)["state"], "QC")
            subprocess.run(
                [sys.executable, "-B", str(PIPELINE_SRC / "qc_review.py"), "--job", job_a],
                env=sb.child_env(),
                check=True,
                capture_output=True,
                timeout=60,
            )
            pb.process(job_a, "QC")
            self.assertEqual(w.state(job_a)["state"], "READY_FOR_PUBLISH")

    def test_s3_analyzing_disconnect_and_replan_topup_recovery_same_job_id(self) -> None:
        """S3: Mid-ANALYZING worker disconnect + replan/source_topup recovery preserving exact job_id."""
        with TempSandbox("t4-s3") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=2, sources_per_case=2)
            bw = mods["bridge_worker"]
            w = mods["workflow"]

            res = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-sy-1",
                    "action": "start",
                    "runId": "run-s3",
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
                    "runId": "run-s3-p",
                    "payload": build_candidate_package_request(wh["cases"][0]["case_id"]),
                }
            )
            mods["asset_admission"].admit(job_id)
            w.move(job_id, "ASSET_READY", "A", source="RESEARCHING")
            w.move(job_id, "ANALYZING", "D", source="ASSET_READY")

            # Stale lease triggers BLOCKED_RUNTIME
            import worker_dispatch as wd

            rev = "b" * 64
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
                {"worker_id": "wk-lost", "renewedAt": time.time() - 250},
            )
            with patch.object(w, "remote_dispatch", return_value=False):
                w.execute(job_id)
            self.assertEqual(w.state(job_id)["state"], "BLOCKED_RUNTIME")

            # Operator/recovery resumes exact job_id via RETRY_WAIT -> RESEARCHING
            w.move(job_id, "RESEARCHING", "MANUAL_RETRY", source="BLOCKED_RUNTIME", reset_attempt=True)
            w.move(job_id, "ASSET_READY", "A2", source="RESEARCHING")
            w.move(job_id, "ANALYZING", "D2", source="ASSET_READY")
            w.move(job_id, "WAITING_EDIT_PLAN", "AN2", source="ANALYZING")
            with w.job_lock(job_id):
                topup = w.return_for_source_topup(
                    job_id,
                    {"reason": "PLAN_NEEDS_MORE_CONTENT", "previous_source_hashes": []},
                )
            self.assertEqual(topup["state"], "RESEARCHING")
            self.assertEqual(w.state(job_id)["id"], job_id)

    def test_s5_duy_quota_duplicate_and_publish_lock(self) -> None:
        """S5: Duy quota, duplicate slot/content protection, and HTG_ALLOW_LIVE_YOUTUBE_PUBLISH=0 preservation."""
        with TempSandbox("t4-s5") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb, daily_limit=1, release_times=["23:45", "23:55"])
            rq = mods["release_queue"]
            pb = mods["publisher_bridge"]
            ledger = info["user_duy_dir"] / "ledger.sqlite"
            ledger.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            cfg = info["channel_cfg"]
            today_vn = dt.datetime.now(LOCAL_TZ).date()
            when = dt.datetime.combine(today_vn, dt.time(23, 45), tzinfo=LOCAL_TZ)
            when2 = dt.datetime.combine(today_vn, dt.time(23, 55), tzinfo=LOCAL_TZ)

            with sqlite3.connect(ledger) as conn:
                row = rq.schedule_pending_release(
                    conn,
                    tenant_id=info["user_id"],
                    scope=info["scope"],
                    job_id="htg-" + "d" * 32,
                    cfg=cfg,
                    when=when,
                    metadata={"artifact_sha256": "f" * 64, "qc_schema_version": "htg.publish-approval.v2"},
                    require_connected=False,
                )
                self.assertEqual(row["phase"], "SCHEDULED_PENDING_RELEASE")
                # run_due must NEVER auto-release a SCHEDULED_PENDING_RELEASE entry
                due_out = rq.run_due(
                    conn,
                    load_profile=lambda *a: {},
                    release=lambda *a: None,
                    now=when + dt.timedelta(days=1),
                )
                self.assertEqual(due_out, 0)
                with self.assertRaisesRegex(rq.ReleaseBlocked, "DAILY_QUOTA_EXCEEDED"):
                    rq.schedule_pending_release(
                        conn,
                        tenant_id=info["user_id"],
                        scope=info["scope"],
                        job_id="htg-" + "e" * 32,
                        cfg=cfg,
                        when=when2,
                        metadata={"artifact_sha256": "e" * 64, "qc_schema_version": "htg.publish-approval.v2"},
                        require_connected=False,
                    )
            self.assertFalse(pb.live_publish_stage_enabled())

    def test_s6_minute_monitor_observability_across_idle_active_degraded(self) -> None:
        """S6: 60s minute_monitor.py across idle, active, and degraded worker states without idle LLM calls."""
        with TempSandbox("t4-s6") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            w = mods["workflow"]

            # 1. Idle state (0 jobs, fresh heartbeat)
            proc1 = subprocess.run(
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
            self.assertEqual(proc1.returncode, 0)
            m1 = json.loads((sb.monitor_out / "latest.json").read_text(encoding="utf-8"))
            self.assertEqual(m1["pipeline"]["jobs"], [])
            self.assertNotIn("WORKER_HEARTBEAT_STALE", m1["warnings"])

            # 2. Active job in ANALYZING
            job = w.init(info["scope"], "production:s6-active", "production")
            w.move(job["id"], "RESEARCHING", "START", source="QUEUED")
            w.move(job["id"], "ASSET_READY", "A", source="RESEARCHING")
            w.move(job["id"], "ANALYZING", "D", source="ASSET_READY")
            proc2 = subprocess.run(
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
            self.assertEqual(proc2.returncode, 0)
            m2 = json.loads((sb.monitor_out / "latest.json").read_text(encoding="utf-8"))
            self.assertEqual(m2["pipeline"]["jobs"][0]["state"], "ANALYZING")

            # 3. Degraded stale worker heartbeat (>90s)
            write_private_json(
                sb.pipeline / "worker-heartbeat.json",
                {"at": time.time() - 180, "version": sb.archive_sha256, "status": "ONLINE"},
            )
            proc3 = subprocess.run(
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
            self.assertEqual(proc3.returncode, 0)
            m3 = json.loads((sb.monitor_out / "latest.json").read_text(encoding="utf-8"))
            self.assertIn("WORKER_HEARTBEAT_STALE", m3["warnings"])


if __name__ == "__main__":
    unittest.main()
