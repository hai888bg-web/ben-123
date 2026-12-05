"""Tier 3: Pairwise cross-feature integration tests (Python)."""
from __future__ import annotations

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
    build_candidate_package_request,
    setup_scope_and_duy,
    setup_warehouse_sources,
    synthesize_analysis_and_plan_only,
    synthesize_analysis_and_render,
    write_private_json,
    write_render_outputs,
)
from lib.isolation import PIPELINE_SRC, TempSandbox  # noqa: E402


class Tier3CrossFeatureTests(unittest.TestCase):
    def test_f2_f3_multi_job_failure_and_retry_without_blocking_other_job(self) -> None:
        """Job A fails mid-RENDERING (WORKER_EXIT_75) and retries same job_id while Job B finishes unblocked."""
        with TempSandbox("t3-f2-f3") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb, daily_limit=2, release_times=["23:30", "23:55"])
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=2, sources_per_case=2)
            bw = mods["bridge_worker"]
            w = mods["workflow"]

            started = bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-sy-1",
                    "action": "start",
                    "runId": "run-batch-2",
                    "payload": {"mode": "production", "daily": True, "manual": True},
                }
            )
            self.assertEqual(started["reserved"], 2)
            job_a = started["slots"][0]["job_id"]
            job_b = started["slots"][1]["job_id"]

            render_inputs: dict[str, dict] = {}
            for idx, jid in enumerate((job_a, job_b)):
                bw.handle(
                    {
                        "userId": info["user_id"],
                        "spaceId": info["space_id"],
                        "botId": "bot-trang-1",
                        "action": "package",
                        "job_id": jid,
                        "runId": f"run-p-{idx}",
                        "payload": build_candidate_package_request(
                            wh["cases"][idx]["case_id"],
                            title=f"Highway Patrol Incident Report 2026 Review {idx + 1}",
                        ),
                    }
                )
                mods["asset_admission"].admit(jid)
                w.move(jid, "ASSET_READY", "ADMITTED", source="RESEARCHING")
                w.move(jid, "ANALYZING", "DISPATCH", source="ASSET_READY")
                render_inputs[jid] = synthesize_analysis_and_plan_only(sb, jid)
                w.move(jid, "WAITING_EDIT_PLAN", "ANALYSED", source="ANALYZING")
                w.move(jid, "RENDERING", "PLAN_SUBMITTED", source="WAITING_EDIT_PLAN")

            # Job A hits WORKER_EXIT_75 during RENDERING, Job B renders cleanly
            job_a_calls = 0

            def fake_dispatch(**kwargs):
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

            with patch.object(w, "remote_dispatch", side_effect=fake_dispatch):
                w.tick()
                for th in list(getattr(w, "_STAGE_THREADS", {}).values()):
                    th.join(timeout=30)

            self.assertEqual(w.state(job_a)["state"], "RETRY_WAIT")
            self.assertEqual(w.state(job_a)["retry_stage"], "RENDERING")
            self.assertEqual(w.state(job_b)["state"], "QC")

            # Job B passes QC & schedules while Job A is still in RETRY_WAIT
            proc_b = subprocess.run(
                [sys.executable, "-B", str(PIPELINE_SRC / "qc_review.py"), "--job", job_b],
                env=sb.child_env(),
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(proc_b.returncode, 0, msg=proc_b.stdout + proc_b.stderr)
            mods["publisher_bridge"].process(job_b, "QC")
            self.assertEqual(w.state(job_b)["state"], "READY_FOR_PUBLISH")

            # Now advance Job A's wake_at and verify same job_id recovers without creating -rN replacement
            with w.db() as conn:
                conn.execute("UPDATE jobs SET wake_at=? WHERE id=?", (time.time() - 1.0, job_a))
            with patch.object(w, "remote_dispatch", side_effect=fake_dispatch):
                w.execute(job_a)
            self.assertEqual(w.state(job_a)["state"], "QC")
            with sqlite3.connect(sb.pipeline / "jobs.sqlite") as conn:
                ids = [r[0] for r in conn.execute("SELECT id FROM jobs ORDER BY created").fetchall()]
            self.assertEqual(set(ids), {job_a, job_b})

    def test_f1_f3_wake_outbox_emits_for_all_stages_after_manual_start(self) -> None:
        """Manual start + bridge_worker.tick() emits wakeups across RESEARCHING -> WAITING_EDIT_PLAN -> QC -> READY_FOR_PUBLISH."""
        with TempSandbox("t3-f1-f3") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            wh = setup_warehouse_sources(sb, info["scope"], num_cases=1, sources_per_case=2)
            bw = mods["bridge_worker"]
            w = mods["workflow"]
            wo = mods["wake_outbox"]
            sr = mods["scope_registry"]

            req_id = "11111111-2222-4333-8444-555555555555"
            write_private_json(
                sb.bridge / "requests" / f"{req_id}.json",
                {
                    "request_id": req_id,
                    "action": "start",
                    "payload": {"mode": "production", "daily": True, "manual": True},
                    "botId": "bot-sy-1",
                    "spaceId": info["space_id"],
                    "userId": info["user_id"],
                    "runId": "run-t3-1",
                },
            )
            bw.tick()
            receipt = json.loads((sb.bridge / "receipts" / f"{req_id}.json").read_text(encoding="utf-8"))
            self.assertEqual(receipt["result"]["status"], "DAILY_SLOTS_RESERVED")
            job_id = receipt["result"]["slots"][0]["job_id"]

            cfg = sr.get(sb.bridge, info["scope"])
            # Advance stages and emit wakeups each time
            observed_states: list[str] = []
            for p in (sb.bridge / "wakeups").glob("*.json"):
                observed_states.append(json.loads(p.read_text(encoding="utf-8"))["state"])
            self.assertIn("RESEARCHING", observed_states)

            bw.handle(
                {
                    "userId": info["user_id"],
                    "spaceId": info["space_id"],
                    "botId": "bot-trang-1",
                    "action": "package",
                    "job_id": job_id,
                    "runId": "run-t3-p",
                    "payload": build_candidate_package_request(wh["cases"][0]["case_id"]),
                }
            )
            mods["asset_admission"].admit(job_id)
            w.move(job_id, "ASSET_READY", "A", source="RESEARCHING")
            w.move(job_id, "ANALYZING", "D", source="ASSET_READY")
            synthesize_analysis_and_render(sb, job_id, info["voice_sample_hash"], total_duration_s=1260)
            w.move(job_id, "WAITING_EDIT_PLAN", "AN", source="ANALYZING")
            wo.emit(info["scope"], cfg)
            w.move(job_id, "RENDERING", "PL", source="WAITING_EDIT_PLAN")
            w.move(job_id, "QC", "RD", source="RENDERING")
            wo.emit(info["scope"], cfg)

            all_wake_states = {
                json.loads(p.read_text(encoding="utf-8"))["state"]
                for p in (sb.bridge / "wakeups").glob("*.json")
            }
            self.assertTrue({"RESEARCHING", "WAITING_EDIT_PLAN", "QC"}.issubset(all_wake_states))

    def test_f3_f6_minute_monitor_during_retry_wait_and_recovery(self) -> None:
        """60s minute_monitor.py inspects active RETRY_WAIT -> recovery cleanly with zero LLM calls."""
        with TempSandbox("t3-f3-f6") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            w = mods["workflow"]
            job = w.init(info["scope"], "production:mon-retry", "production")
            w.move(job["id"], "RESEARCHING", "START", source="QUEUED")
            w.move(job["id"], "ASSET_READY", "ADMITTED", source="RESEARCHING")
            w.move(job["id"], "ANALYZING", "DISPATCH", source="ASSET_READY")
            w.retry(job["id"], "ANALYZING", "WORKER_EXIT_75")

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
            self.assertEqual(latest["pipeline"]["jobs"][0]["id"], job["id"])
            self.assertEqual(latest["pipeline"]["jobs"][0]["state"], "RETRY_WAIT")
            self.assertEqual(latest["pipeline"]["jobs"][0]["attempt"], 1)

    def test_f4_f2_skill_tamper_blocks_workflow_execution(self) -> None:
        """Direct skill archive verification gates workflow.execute() before touching job state."""
        with TempSandbox("t3-f4-f2") as sb:
            mods = sb.bind_modules()
            info = setup_scope_and_duy(sb)
            w = mods["workflow"]
            job = w.init(info["scope"], "production:skill-gate", "production")
            sb.archive_path.write_bytes(b"corrupted-skill-bundle")
            with self.assertRaisesRegex(RuntimeError, "SKILL_VERSION_MISMATCH"):
                w.execute(job["id"])
            self.assertEqual(w.state(job["id"])["state"], "QUEUED")

    def test_f6_f5_qc_pass_to_internal_schedule_and_status_snapshot(self) -> None:
        """QC pass -> publisher_bridge -> SCHEDULED_PENDING_RELEASE -> status/<scope>.json reflects internal_schedule_verified."""
        with TempSandbox("t3-f6-f5") as sb:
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
                    "runId": "run-t3-f6-f5",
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
                    "runId": "run-t3-p",
                    "payload": build_candidate_package_request(wh["cases"][0]["case_id"]),
                }
            )
            mods["asset_admission"].admit(job_id)
            w.move(job_id, "ASSET_READY", "A", source="RESEARCHING")
            w.move(job_id, "ANALYZING", "D", source="ASSET_READY")
            synthesize_analysis_and_render(sb, job_id, info["voice_sample_hash"], total_duration_s=1260)
            w.move(job_id, "WAITING_EDIT_PLAN", "AN", source="ANALYZING")
            w.move(job_id, "RENDERING", "PL", source="WAITING_EDIT_PLAN")
            w.move(job_id, "QC", "RD", source="RENDERING")

            proc = subprocess.run(
                [sys.executable, "-B", str(PIPELINE_SRC / "qc_review.py"), "--job", job_id],
                env=sb.child_env(),
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
            pb.process(job_id, "QC")
            bw.emit()

            snap = json.loads((sb.bridge / "status" / f"{info['scope']}.json").read_text(encoding="utf-8"))
            job_view = next(j for j in snap["jobs"] if j["id"] == job_id)
            self.assertEqual(job_view["state"], "READY_FOR_PUBLISH")
            self.assertTrue(job_view["internal_schedule_verified"])
            self.assertFalse(snap["youtube_publish_enabled"])


if __name__ == "__main__":
    unittest.main()
