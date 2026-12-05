#!/usr/bin/env python3
"""Behavior tests for M2: same-job checkpoint retry, queue isolation, wakeups, retired orchestrator, and native monitor."""
import datetime as dt
import hashlib
import http.server
import json
import os
import pathlib
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

PIPE_DIR = pathlib.Path(__file__).resolve().parent
DUY_DIR = PIPE_DIR.parents[1] / "data/operator/duy-youtube-publisher"
for p in (str(PIPE_DIR), str(DUY_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

import bridge_worker as bw
import channel_store as registry
import minute_monitor as mm
import orchestrator as od
import publisher_bridge as pb
import scope_registry as sr
import sync_access
import wake_outbox
import workflow as w


def _write_private(path: pathlib.Path, obj):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if isinstance(obj, (dict, list)):
        path.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
    elif isinstance(obj, bytes):
        path.write_bytes(obj)
    else:
        path.write_text(str(obj), encoding="utf-8")
    os.chmod(path, 0o600)


class M2RetryAndMonitorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = pathlib.Path(self.tmp.name)
        self.root = self.base / "pipeline"
        self.bridge = self.base / "bridge"
        self.runtime = self.base / "runtime"
        self.duy_state = self.base / "duy-state"
        for d in (
            self.root / "jobs",
            self.root / "tenants",
            self.bridge / "scopes",
            self.bridge / "status",
            self.duy_state,
        ):
            d.mkdir(mode=0o700, parents=True, exist_ok=True)

        self.uid = "owner-m2-test"
        self.space_id = "space-m2-test"
        self.scope = sr.key(self.uid, self.space_id)
        self.bots = {
            "bot-sy": "Sỹ",
            "bot-trang": "Trang",
            "bot-huy": "Huy",
            "bot-duy": "Duy",
        }
        _write_private(
            self.bridge / "scopes" / f"{self.scope}.json",
            {
                "version": 1,
                "userId": self.uid,
                "spaceId": self.space_id,
                "bots": self.bots,
                "wakeups": {"enabled": True, "after": 1000.0},
            },
        )
        now = time.time()
        _write_private(
            self.duy_state / "access.json",
            {"version": 1, "issued_at": now, "users": [self.uid], "software_users": [self.uid]},
        )
        _write_private(
            self.duy_state / "dispatcher_status.json",
            {"version": 1, "last_poll": now, "owner_only": True, "authorized_count": 1},
        )
        self.patches = [
            patch.object(w, "ROOT", self.root),
            patch.object(w, "JOBS", self.root / "jobs"),
            patch.object(w, "DB", self.root / "jobs.sqlite"),
            patch.object(w, "BRIDGE", self.bridge),
            patch.object(w, "RUNTIME", self.runtime),
            patch.object(bw, "ROOT", self.bridge),
            patch.object(pb, "ROOT", self.root),
            patch.object(registry, "STATE", self.duy_state),
            patch.object(sync_access, "parse_owners", return_value=[self.uid]),
            patch.dict(os.environ, {"HTG_ALLOW_LIVE_YOUTUBE_PUBLISH": "0", "HTG_NATIVE_SCOPED_ACCESS": "0"}),
        ]
        for p in self.patches:
            p.start()
        with sqlite3.connect(w.DB) as conn:
            conn.executescript("""
                CREATE TABLE jobs (
                    id TEXT PRIMARY KEY, scope TEXT NOT NULL, slot TEXT NOT NULL,
                    mode TEXT NOT NULL CHECK(mode IN ('preview','production')),
                    version TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
                    attempt INTEGER NOT NULL DEFAULT 0, retry_stage TEXT, wake_at REAL,
                    heartbeat REAL, deadline REAL, created REAL NOT NULL, updated REAL NOT NULL,
                    UNIQUE(scope,slot,mode));
                CREATE TABLE events (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL, at REAL NOT NULL,
                    old_state TEXT, new_state TEXT NOT NULL, reason TEXT, artifact_sha256 TEXT);
            """)

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def test_orchestrator_main_cycle_and_act_are_safely_retired(self):
        rc_cycle = od.main(["--root", str(self.root), "--cycle"])
        rc_act = od.main(["--root", str(self.root), "--act", "--mode", "preview"])
        self.assertEqual(rc_cycle, 0)
        self.assertEqual(rc_act, 0)
        with sqlite3.connect(w.DB) as conn:
            self.assertEqual(conn.execute("SELECT count(*) FROM jobs").fetchone()[0], 0)
        self.assertEqual(od.decide("BLOCKED_QC", "WORKER_FAILED", 1, 0, "RENDERING")["action"], "requeue")

    def test_manual_retry_resumes_from_disk_checkpoints_and_avoids_analysis_collision(self):
        rec = w.init(self.scope, "production:retry-ckpt", "production")
        job_id = rec["id"]
        jdir = w.safe_job(job_id)

        # 1. No artifacts -> RESEARCHING
        w.move(job_id, "RESEARCHING", source="QUEUED")
        w.move(job_id, "BLOCKED_TIMEOUT", "DEADLINE_EXPIRED", source="RESEARCHING")
        resumed = w.manual_retry(job_id)
        self.assertEqual(resumed["id"], job_id)
        self.assertEqual(resumed["state"], "RESEARCHING")

        # 2. Admission + package -> ANALYZING, and _analysis_attempt skips existing analysis-0
        _write_private(jdir / "production_package.json", {"sources": []})
        _write_private(jdir / "admission.json", {"decision": "ALLOW"})
        (jdir / "analysis-0").mkdir()
        self.assertEqual(w._analysis_attempt(jdir, 0), 1)
        w.move(job_id, "ASSET_READY", source="RESEARCHING")
        w.move(job_id, "ANALYZING", source="ASSET_READY")
        w.move(job_id, "BLOCKED_RUNTIME", "WORKER_DISCONNECTED", source="ANALYZING")
        resumed = w.manual_retry(job_id)
        self.assertEqual(resumed["state"], "ANALYZING")

        # 3. Valid analysis-receipt.json -> WAITING_EDIT_PLAN (and execute() in ANALYZING skips re-dispatch)
        man_path = jdir / "analysis-0/analysis_manifest.json"
        _write_private(man_path, {"package_sha256": w.digest(jdir / "production_package.json"), "sources": []})
        _write_private(jdir / "analysis-receipt.json", {"directory": "analysis-0", "manifest_sha256": w.digest(man_path)})
        with patch.object(w, "skill_verified", return_value=True), \
             patch.object(w, "verify_bundle", return_value="ok"), \
             patch.object(w, "remote_dispatch", side_effect=AssertionError("Should skip redundant ANALYZING")):
            out_exec = w.execute(job_id)
        self.assertEqual(out_exec["state"], "WAITING_EDIT_PLAN")

        w.move(job_id, "BLOCKED_TIMEOUT", "EDIT_PLAN_TIMEOUT", source="WAITING_EDIT_PLAN")
        self.assertEqual(w.manual_retry(job_id)["state"], "WAITING_EDIT_PLAN")

        # 4. edit_plan.json -> RENDERING
        _write_private(jdir / "edit_plan.json", {"schema_version": "htg.edit-plan.v3"})
        w.move(job_id, "RENDERING", source="WAITING_EDIT_PLAN")
        w.move(job_id, "BLOCKED_QC", "WORKER_FAILED", source="RENDERING")
        self.assertEqual(w.manual_retry(job_id)["state"], "RENDERING")

        # 5. render-receipt.json -> QC
        _write_private(jdir / "render-receipt.json", {"video": "final-0.mp4"})
        w.move(job_id, "QC", source="RENDERING")
        w.move(job_id, "BLOCKED_TIMEOUT", "QC_DEADLINE", source="QC")
        self.assertEqual(w.manual_retry(job_id)["state"], "QC")

        # 6. trusted-qc.json + duy-queue-receipt.json -> READY_FOR_PUBLISH
        _write_private(jdir / "trusted-qc.json", {"decision": "APPROVE_FOR_PUBLISH"})
        _write_private(jdir / "duy-queue-receipt.json", {"status": "QUEUED_AFTER_QC"})
        w.move(job_id, "READY_FOR_PUBLISH", source="QC")
        w.move(job_id, "BLOCKED_RUNTIME", "TEMP", source="READY_FOR_PUBLISH")
        self.assertEqual(w.manual_retry(job_id)["state"], "READY_FOR_PUBLISH")

        with sqlite3.connect(w.DB) as conn:
            self.assertEqual(conn.execute("SELECT count(*) FROM jobs").fetchone()[0], 1)

    def test_watchdog_resumes_all_retry_wait_stages(self):
        stages = ("RESEARCHING", "ANALYZING", "WAITING_EDIT_PLAN", "RENDERING", "READY_FOR_PUBLISH", "UPLOADING")
        job_ids = {}
        for idx, st in enumerate(stages):
            rec = w.init(self.scope, f"production:wd-{idx}", "production")
            jid = rec["id"]
            job_ids[st] = jid
            with w.db() as con:
                con.execute(
                    "UPDATE jobs SET state='RETRY_WAIT', retry_stage=?, wake_at=? WHERE id=?",
                    (st, time.time() - 5, jid),
                )
        w.watchdog()
        for st, jid in job_ids.items():
            self.assertEqual(w.state(jid)["state"], st)

    def test_tick_isolates_slow_job_from_other_jobs(self):
        j1 = w.init(self.scope, "production:slow", "production")["id"]
        j2 = w.init(self.scope, "production:fast", "production")["id"]
        w.move(j1, "RESEARCHING", source="QUEUED")
        w.move(j2, "RESEARCHING", source="QUEUED")

        j1_entered = threading.Event()
        j1_release = threading.Event()
        j2_done = threading.Event()

        def fake_execute(job_id):
            if job_id == j1:
                j1_entered.set()
                j1_release.wait(timeout=5)
            elif job_id == j2:
                j2_done.set()

        with patch.object(w, "watchdog"), patch.object(w, "execute", side_effect=fake_execute):
            w.tick()
            self.assertTrue(j1_entered.wait(timeout=2))
            self.assertTrue(j2_done.wait(timeout=2), "Fast job was blocked by slow job in tick()")
            j1_release.set()
            with w._STAGE_GUARD:
                threads = list(w._STAGE_THREADS.values())
            for t in threads:
                t.join(timeout=2)

    def test_bridge_daily_and_direct_job_id_retry(self):
        cdir = self.duy_state / "channels/yt-1111222233334444"
        _write_private(
            cdir / "config.json",
            {
                "account_id": "yt-1111222233334444",
                "label": "Test Channel",
                "channel_id": "UC" + "A" * 22,
                "enabled": True,
                "privacy": "unlisted",
                "daily_limit": 1,
                "release_times": ["23:55"],
                "minimum_lead_minutes": 30,
                "config_revision": "2",
            },
        )
        res1 = bw.handle({
            "userId": self.uid, "spaceId": self.space_id, "botId": "bot-sy",
            "runId": "run-d1", "action": "start",
            "payload": {"mode": "production", "daily": True},
        })
        self.assertEqual(res1["status"], "DAILY_SLOTS_RESERVED")
        job_id = res1["slots"][0]["job_id"]
        jdir = w.safe_job(job_id)
        _write_private(jdir / "production_package.json", {"sources": []})
        _write_private(jdir / "admission.json", {"decision": "ALLOW"})
        _write_private(jdir / "analysis-receipt.json", {"directory": "analysis-0", "manifest_sha256": "x"})
        w.move(job_id, "BLOCKED_TIMEOUT", "DEADLINE_EXPIRED", source="RESEARCHING")

        # Daily retry reopens the blocked slot on the same job_id at WAITING_EDIT_PLAN
        res_daily_retry = bw.handle({
            "userId": self.uid, "spaceId": self.space_id, "botId": "bot-sy",
            "runId": "run-d2", "action": "start",
            "payload": {"mode": "production", "daily": True, "retry": True},
        })
        self.assertEqual(res_daily_retry["status"], "DAILY_SLOTS_RESERVED")
        self.assertTrue(res_daily_retry["retry"])
        self.assertEqual(res_daily_retry["slots"][0]["job_id"], job_id)
        self.assertEqual(res_daily_retry["slots"][0]["state"], "WAITING_EDIT_PLAN")

        # Direct action='retry' and action='start' with job_id+retry=True
        w.move(job_id, "BLOCKED_RUNTIME", "TEMP", source="WAITING_EDIT_PLAN")
        r_direct = bw.handle({
            "userId": self.uid, "spaceId": self.space_id, "botId": "bot-sy",
            "runId": "run-d3", "action": "retry", "job_id": job_id,
        })
        self.assertEqual(r_direct["status"], "JOB_RETRIED")
        self.assertEqual(r_direct["job_id"], job_id)
        self.assertEqual(r_direct["state"], "WAITING_EDIT_PLAN")

        w.move(job_id, "BLOCKED_TIMEOUT", "TEMP2", source="WAITING_EDIT_PLAN")
        r_start_retry = bw.handle({
            "userId": self.uid, "spaceId": self.space_id, "botId": "bot-sy",
            "runId": "run-d4", "action": "start", "job_id": job_id,
            "payload": {"mode": "production", "retry": True},
        })
        self.assertEqual(r_start_retry["status"], "JOB_RETRIED")
        self.assertEqual(r_start_retry["job_id"], job_id)
        self.assertEqual(r_start_retry["state"], "WAITING_EDIT_PLAN")

    def test_wake_outbox_creates_missing_dir_and_respects_after_seconds(self):
        wake_dir = self.bridge / "wakeups"
        self.assertFalse(wake_dir.exists())
        job = w.init(self.scope, "production:wake-m2", "production")["id"]
        # Event before 'after' should be ignored
        after = time.time() + 100
        wake_outbox.emit(self.scope, {"wakeups": {"enabled": True, "after": after}})
        self.assertTrue(wake_dir.is_dir())
        self.assertEqual(list(wake_dir.iterdir()), [])

        # Transition after 'after=0' emits wakeup (including ASSET_READY aligned with htg-native-dispatch)
        w.move(job, "RESEARCHING", source="QUEUED")
        w.move(job, "ASSET_READY", source="RESEARCHING")
        wake_outbox.emit(self.scope, {"wakeups": {"enabled": True, "after": 0}})
        files = list(wake_dir.iterdir())
        self.assertEqual(len(files), 1)
        payload = json.loads(files[0].read_text())
        self.assertEqual(payload["job_id"], job)
        self.assertEqual(payload["state"], "ASSET_READY")

    def test_minute_monitor_native_checks_no_docker_or_530(self):
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/health":
                    body = b'{"ok":true,"status":"healthy"}'
                elif self.path == "/ready":
                    body = b'{"ok":true,"degraded":false}'
                else:
                    body = b"ok"
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            def log_message(self, fmt, *args):
                pass

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            stack = self.base / "stack"
            stack.mkdir(mode=0o700)
            _write_private(stack / ".native-ports", {"api": port, "postgres": 52494})
            _write_private(stack / ".desktop-web-url", f"http://127.0.0.1:{port}\n")
            rw_health = self.base / "rakazo-worker-health.json"
            _write_private(rw_health, {
                "heartbeat": int(time.time() * 1000),
                "reconciled": int(time.time() * 1000),
                "jobsDownSince": None,
            })
            # Seed one stale ACTIVE lease and one completed lease
            stale_dir = self.bridge / "worker-v1/tasks" / ("a" * 64)
            _write_private(stale_dir / "lease.json", {"status": "ACTIVE", "renewedAt": time.time() - 300})
            done_dir = self.bridge / "worker-v1/tasks" / ("b" * 64)
            _write_private(done_dir / "lease.json", {"status": "ACTIVE", "renewedAt": time.time() - 300})
            _write_private(done_dir / "result.json", {"taskId": "b" * 64})

            with patch.dict(os.environ, {
                "HTG_STACK_DIR": str(stack),
                "HTG_BRIDGE_ROOT": str(self.bridge),
                "HTG_NARRATION_URL": f"http://127.0.0.1:{port}",
                "HTG_CRAWLER_URL": f"http://127.0.0.1:{port}/healthz",
                "HTG_RAKAZO_WORKER_HEALTH": str(rw_health),
            }):
                nat = mm.native_stack_status(self.root)
                leases = mm.stale_worker_leases(self.bridge)

            self.assertEqual(nat["warnings"], [])
            self.assertTrue(nat["api_health"]["ok"])
            self.assertTrue(nat["api_ready"]["ok"])
            self.assertEqual(nat["rakazo_worker"]["status"], "OK")
            self.assertEqual(leases["warnings"], [f"WORKER_LEASE_STALE:{'a' * 12}"])
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
