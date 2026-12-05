"""Tier 1: Core feature coverage (Python pipeline, worker, Duy publisher, monitor)."""
from __future__ import annotations

import http.server
import json
import os
import pathlib
import sqlite3
import subprocess
import sys
import threading
import time
import unittest
from unittest.mock import patch

E2E_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(E2E_ROOT) not in sys.path:
    sys.path.insert(0, str(E2E_ROOT))

from lib.bridge_harness import (  # noqa: E402
    build_candidate_package_request,
    scope_key,
    setup_scope_and_duy,
    setup_warehouse_sources,
    synthesize_analysis_and_render,
    write_private_json,
)
from lib.isolation import PIPELINE_SRC, TempSandbox  # noqa: E402


class Tier1FeatureTests(unittest.TestCase):
    # --- F1: Manual Start -> Cycle 1 -> Auto-Schedule ---
    def test_f1_scope_registry_validates_four_bots_and_0600_mode(self) -> None:
        with TempSandbox("t1-f1-scope") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            sr = mods["scope_registry"]
            cfg = sr.get(sb.bridge, info["scope"])
            self.assertEqual(set(cfg["bots"].values()), {"Sỹ", "Trang", "Huy", "Duy"})

            # World-readable permissions must be rejected
            scope_file = sb.bridge / "scopes" / f"{info['scope']}.json"
            os.chmod(scope_file, 0o644)
            with self.assertRaises(ValueError):
                sr.get(sb.bridge, info["scope"])

    def test_f1_production_plan_generates_eligible_vn_slots(self) -> None:
        with TempSandbox("t1-f1-plan") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb, daily_limit=1)
            pb = mods["publisher_bridge"]
            plan = pb.production_plan_for_scope(info["scope"])
            self.assertEqual(plan["status"], "READY")
            self.assertEqual(plan["timezone"], "Asia/Ho_Chi_Minh")
            self.assertEqual(plan["total_videos_per_day"], 1)
            self.assertEqual(len(plan["slots"]), 1)
            self.assertTrue(plan["slots"][0]["eligible"])
            self.assertIn("|" + info["account_id"], plan["slots"][0]["job_slot"])
            self.assertFalse(plan["youtube_publish_enabled"])

    def test_f1_single_routine_daily_scope_accepted(self) -> None:
        with TempSandbox("t1-f1-single-routine") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            scope_file = sb.bridge / "scopes" / f"{info['scope']}.json"
            doc = json.loads(scope_file.read_text(encoding="utf-8"))
            doc["wakeups"] = {
                "enabled": True,
                "after": 1,
                "productionRoutineId": "routine-daily-only",
            }
            write_private_json(scope_file, doc)
            cfg = mods["scope_registry"].get(sb.bridge, info["scope"])
            self.assertEqual(cfg["wakeups"]["productionRoutineId"], "routine-daily-only")

    # --- F2: 4-Bot Closed Loop Without Idle Session ---
    def test_f2_bridge_worker_enforces_bot_role_actions(self) -> None:
        with TempSandbox("t1-f2-roles") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            bw = mods["bridge_worker"]

            # Trang cannot call start
            res = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-trang-1",
                    "action": "start",
                    "runId": "run-1",
                    "payload": {"mode": "production", "daily": True, "manual": True},
                }
            )
            self.assertEqual(res["status"], "DENIED")

            # Duy cannot call preview
            res2 = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-duy-1",
                    "action": "preview",
                    "runId": "run-1",
                }
            )
            self.assertEqual(res2["status"], "DENIED")

    def test_f2_workflow_state_machine_disallows_skipping_qc(self) -> None:
        with TempSandbox("t1-f2-transitions") as sb:
            mods = sb.bind_modules()
            w = mods["workflow"]
            info = setup_scope_and_duy(sb)
            job = w.init(info["scope"], "production:slot-1", "production")
            self.assertEqual(job["state"], "QUEUED")
            with self.assertRaises(ValueError):
                w.move(job["id"], "READY_FOR_PUBLISH", "ILLEGAL_SKIP")

    def test_f2_bridge_worker_start_and_preview_flow(self) -> None:
        with TempSandbox("t1-f2-start") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            bw = mods["bridge_worker"]
            started = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-sy-1",
                    "action": "start",
                    "runId": "run-manual-1",
                    "payload": {"mode": "production", "daily": True, "manual": True},
                }
            )
            self.assertEqual(started["status"], "DAILY_SLOTS_RESERVED")
            self.assertEqual(started["reserved"], 1)
            self.assertTrue(started["manual"])

    # --- F3: Event-Driven Wakeups, Dedup & Isolated Same-Job Retry ---
    def test_f3_wake_outbox_emits_sha256_wakeup_only_for_committed_state(self) -> None:
        with TempSandbox("t1-f3-wake") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            w = mods["workflow"]
            sr = mods["scope_registry"]
            wo = mods["wake_outbox"]

            job = w.init(info["scope"], "production:wake-1", "production")
            w.move(job["id"], "RESEARCHING", "SLOT_RESERVED", source="QUEUED")
            cfg = sr.get(sb.bridge, info["scope"])
            wo.emit(info["scope"], cfg)

            wakeup_files = list((sb.bridge / "wakeups").glob("*.json"))
            self.assertEqual(len(wakeup_files), 1)
            payload = json.loads(wakeup_files[0].read_text(encoding="utf-8"))
            self.assertEqual(payload["job_id"], job["id"])
            self.assertEqual(payload["state"], "RESEARCHING")
            self.assertEqual(payload["mode"], "production")

            # Re-emitting without state change does not duplicate or overwrite
            wo.emit(info["scope"], cfg)
            self.assertEqual(len(list((sb.bridge / "wakeups").glob("*.json"))), 1)

    def test_f3_workflow_retry_preserves_same_job_id_with_backoff(self) -> None:
        with TempSandbox("t1-f3-retry") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            w = mods["workflow"]
            job = w.init(info["scope"], "production:retry-1", "production")
            w.move(job["id"], "RESEARCHING", "START", source="QUEUED")
            w.move(job["id"], "ASSET_READY", "ADMITTED", source="RESEARCHING")
            w.move(job["id"], "ANALYZING", "DISPATCH", source="ASSET_READY")

            retried = w.retry(job["id"], "ANALYZING", "WORKER_EXIT_75")
            self.assertEqual(retried["id"], job["id"])
            self.assertEqual(retried["state"], "RETRY_WAIT")
            self.assertEqual(retried["retry_stage"], "ANALYZING")
            self.assertEqual(retried["attempt"], 1)
            self.assertGreater(retried["wake_at"], 0)

    def test_f3_orchestrator_does_not_recommend_replacement_for_retry_wait(self) -> None:
        with TempSandbox("t1-f3-orch") as sb:
            sb.bind_modules()
            import orchestrator

            d1 = orchestrator.decide("RETRY_WAIT", "WORKER_EXIT_75", 1, 0, None)
            self.assertNotEqual(d1["action"], "create_replacement")
            d2 = orchestrator.decide("WAITING_EDIT_PLAN", "UNLICENSED_RUN", 1, 0, None)
            self.assertNotEqual(d2["action"], "create_replacement")

    # --- F4: Skill Verification ---
    def test_f4_skill_verified_validates_manifest_and_zip_sha256(self) -> None:
        with TempSandbox("t1-f4-skill") as sb:
            mods = sb.bind_modules()
            w = mods["workflow"]
            self.assertTrue(w.skill_verified())

            # Tampering archive invalidates skill verification immediately
            sb.archive_path.write_bytes(b"tampered-zip-bytes")
            self.assertFalse(w.skill_verified())

    # --- F5: Durable Job State Separate from Memory/Chat ---
    def test_f5_durable_job_state_independent_of_chat_or_memory(self) -> None:
        with TempSandbox("t1-f5-durable") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            w = mods["workflow"]
            job = w.init(info["scope"], "production:durable-1", "production")
            # Even if external text claims PUBLISHED, jobs.sqlite remains authoritative
            with sqlite3.connect(sb.pipeline / "jobs.sqlite") as conn:
                row = conn.execute("SELECT state FROM jobs WHERE id=?", (job["id"],)).fetchone()
            self.assertEqual(row[0], "QUEUED")
            self.assertEqual(w.state(job["id"])["state"], "QUEUED")

    def test_f5_internal_schedule_verified_requires_ledger_and_qc_hash(self) -> None:
        with TempSandbox("t1-f5-sched-ver") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=1, sources_per_case=2)
            bw = mods["bridge_worker"]
            w = mods["workflow"]
            pb = mods["publisher_bridge"]

            res = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-sy-1",
                    "action": "start",
                    "runId": "run-t1-f5",
                    "payload": {"mode": "production", "daily": True, "manual": True},
                }
            )
            job_id = res["slots"][0]["job_id"]
            pkg_req = build_candidate_package_request(wh["cases"][0]["case_id"])
            pkg_res = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-trang-1",
                    "action": "package",
                    "job_id": job_id,
                    "runId": "run-t1-f5-p",
                    "payload": pkg_req,
                }
            )
            self.assertEqual(pkg_res["status"], "RECEIVED_PENDING_RIGHTS_ADMISSION")
            mods["asset_admission"].admit(job_id)
            w.move(job_id, "ASSET_READY", "ADMITTED", source="RESEARCHING")
            w.move(job_id, "ANALYZING", "DISPATCH", source="ASSET_READY")
            synthesize_analysis_and_render(sb, job_id, info["voice_sample_hash"], total_duration_s=1260)
            w.move(job_id, "WAITING_EDIT_PLAN", "ANALYSED", source="ANALYZING")
            w.move(job_id, "RENDERING", "PLAN_SUBMITTED", source="WAITING_EDIT_PLAN")
            w.move(job_id, "QC", "RENDER_DONE", source="RENDERING")

            # Run real qc_review.py subprocess
            proc = subprocess.run(
                [sys.executable, "-B", str(PIPELINE_SRC / "qc_review.py"), "--job", job_id],
                env=sb.child_env(),
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
            pb.process(job_id, "QC")
            row = w.state(job_id)
            self.assertEqual(row["state"], "READY_FOR_PUBLISH")
            self.assertTrue(pb.internal_schedule_verified(row))

    # --- F6: 1-Minute Healthcheck & YouTube Publish Lock ---
    def test_f6_publish_lock_blocks_live_youtube_when_env_zero(self) -> None:
        with TempSandbox("t1-f6-lock") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            pb = mods["publisher_bridge"]
            self.assertTrue(pb.production_enabled(info["scope"]))
            self.assertFalse(pb.live_publish_stage_enabled())
            self.assertFalse(pb.youtube_publish_enabled(info["scope"], info["account_id"]))

    def test_f6_minute_monitor_reads_sqlite_readonly_without_llm(self) -> None:
        with TempSandbox("t1-f6-mon") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            mods["workflow"].init(info["scope"], "production:mon-1", "production")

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
            self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
            latest = json.loads((sb.monitor_out / "latest.json").read_text(encoding="utf-8"))
            self.assertEqual(latest["interval_seconds"], 60)
            self.assertEqual(len(latest["pipeline"]["jobs"]), 1)
            self.assertTrue((sb.monitor_out / "latest.txt").is_file())
            self.assertTrue((sb.monitor_out / "monitor.jsonl").is_file())

    def test_f6_minute_monitor_native_stack_status_and_stale_worker_leases(self) -> None:
        with TempSandbox("t1-f6-native-stack") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            mods["workflow"].init(info["scope"], "production:mon-native", "production")

            class _HealthHandler(http.server.BaseHTTPRequestHandler):
                def do_GET(self) -> None:  # noqa: N802
                    if self.path == "/health":
                        body = json.dumps({"ok": True}).encode("utf-8")
                        ct = "application/json"
                    elif self.path == "/ready":
                        body = json.dumps({"ok": True, "degraded": False}).encode("utf-8")
                        ct = "application/json"
                    else:
                        body = b'{"ok": true}'
                        ct = "application/json"
                    self.send_response(200)
                    self.send_header("Content-Type", ct)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

                def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                    return

            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _HealthHandler)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                stack_dir = sb.root / "stack"
                stack_dir.mkdir(parents=True, mode=0o700)
                write_private_json(stack_dir / ".native-ports", {"api": port, "postgres": 5432})
                web_url_file = stack_dir / ".desktop-web-url"
                web_url_file.write_text(f"http://127.0.0.1:{port}/", encoding="utf-8")
                os.chmod(web_url_file, 0o600)

                rw_health = sb.root / "rakazo-worker-health.json"
                now_ms = int(time.time() * 1000)
                write_private_json(
                    rw_health,
                    {"heartbeat": now_ms, "reconciled": now_ms, "jobsDownSince": None},
                )

                # Seed one healthy ACTIVE lease and one stale (>90s) ACTIVE lease
                tasks_dir = sb.bridge / "worker-v1" / "tasks"
                healthy_task = tasks_dir / ("a" * 64)
                stale_task = tasks_dir / ("b" * 64)
                healthy_task.mkdir(parents=True, mode=0o700)
                stale_task.mkdir(parents=True, mode=0o700)
                write_private_json(
                    healthy_task / "lease.json",
                    {"status": "ACTIVE", "worker_id": "wk-ok", "renewedAt": time.time() - 5},
                )
                write_private_json(
                    stale_task / "lease.json",
                    {"status": "ACTIVE", "worker_id": "wk-stale", "renewedAt": time.time() - 200},
                )

                env = sb.child_env(
                    {
                        "HTG_STACK_DIR": str(stack_dir),
                        "HTG_RAKAZO_WORKER_HEALTH": str(rw_health),
                        "HTG_NARRATION_URL": f"http://127.0.0.1:{port}",
                        "HTG_CRAWLER_URL": f"http://127.0.0.1:{port}/healthz",
                    }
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
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
                latest = json.loads((sb.monitor_out / "latest.json").read_text(encoding="utf-8"))
                self.assertNotIn("error", latest["native"])
                self.assertTrue(latest["native"]["api_health"]["ok"])
                self.assertTrue(latest["native"]["api_ready"]["ok"])
                self.assertEqual(latest["native"]["rakazo_worker"]["status"], "OK")
                stale_ids = [t["task_id"] for t in latest["leases"]["stale_tasks"]]
                self.assertEqual(stale_ids, ["b" * 64])
                self.assertIn(f"WORKER_LEASE_STALE:{'b' * 12}", latest["warnings"])
            finally:
                server.shutdown()
                server.server_close()

    def test_f6_dispatcher_never_calls_publisher_when_publish_locked(self) -> None:
        with TempSandbox("t1-f6-disp") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            disp = mods["dispatcher"]
            called: list[str] = []

            # Even if inbox has a READY job, dispatcher.loop checks HTG_ALLOW_LIVE_YOUTUBE_PUBLISH != "0"
            user_state = info["user_duy_dir"]
            job_inbox = user_state / "inbox" / ("htg-" + "a" * 32)
            job_inbox.mkdir(parents=True, mode=0o700)
            (job_inbox / "READY").write_text("ok", encoding="utf-8")

            with patch.object(disp.publisher, "run_job", side_effect=lambda *a, **k: called.append("run")), patch.object(
                disp.time, "sleep", side_effect=StopIteration("stop-loop")
            ):
                with self.assertRaises(StopIteration):
                    disp.loop(owner_only=False)
            self.assertEqual(called, [])


if __name__ == "__main__":
    unittest.main()
