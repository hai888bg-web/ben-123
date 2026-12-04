#!/usr/bin/env python3
import datetime as dt
import hashlib
import json
import os
import pathlib
import sqlite3
import sys
import tempfile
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
import publisher_bridge as pb
import release_queue as rq
import scope_registry as sr
import sync_access
import tenant_access
import wake_outbox
import workflow as w


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _write_private(path: pathlib.Path, obj):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if isinstance(obj, (dict, list)):
        path.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
    elif isinstance(obj, bytes):
        path.write_bytes(obj)
    else:
        path.write_text(str(obj), encoding="utf-8")
    os.chmod(path, 0o600)


class PermissionSeparationTests(unittest.TestCase):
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

        self.owner_uid = "owner-user-1"
        self.customer_uid = "customer-user-1"
        self.revoked_uid = "revoked-user-1"

        now = time.time()
        _write_private(
            self.duy_state / "access.json",
            {
                "version": 1,
                "issued_at": now,
                "users": [self.owner_uid],
                "software_users": [self.owner_uid, self.customer_uid],
            },
        )
        _write_private(
            self.duy_state / "dispatcher_status.json",
            {
                "version": 1,
                "last_poll": now,
                "owner_only": True,
                "authorized_count": 1,
            },
        )
        _write_private(
            self.root / "operator-status.json",
            {
                "version": "3.0.0",
                "worker_heartbeat": now,
                "runtime": {"ffmpeg": True, "python_deps": True, "asr_model": True, "approved_narration_profile": True, "skill_verified": True},
                "runtime_checked": now,
            },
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
            patch.object(sync_access, "parse_owners", return_value=[self.owner_uid]),
            patch.dict(os.environ, {"HTG_ALLOW_LIVE_YOUTUBE_PUBLISH": "0"}),
            patch("socket.create_connection", side_effect=AssertionError("Network forbidden in this test")),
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

    def _register_scope(self, uid: str, space_id: str) -> tuple[str, dict]:
        scope = sr.key(uid, space_id)
        bots = {
            f"sy-{uid}": "Sỹ",
            f"trang-{uid}": "Trang",
            f"huy-{uid}": "Huy",
            f"duy-{uid}": "Duy",
        }
        _write_private(
            self.bridge / "scopes" / f"{scope}.json",
            {"version": 1, "userId": uid, "spaceId": space_id, "bots": bots},
        )
        return scope, bots

    def _seed_qc_approved_job(self, scope: str, slot: str) -> str:
        rec = w.init(scope, slot, "production")
        job_id = rec["id"]
        w.move(job_id, "RESEARCHING", source="QUEUED")
        w.move(job_id, "ASSET_READY", source="RESEARCHING")
        w.move(job_id, "ANALYZING", source="ASSET_READY")
        w.move(job_id, "WAITING_EDIT_PLAN", source="ANALYZING")
        w.move(job_id, "RENDERING", source="WAITING_EDIT_PLAN")
        w.move(job_id, "QC", source="RENDERING")

        jdir = w.safe_job(job_id)
        clip = b"clip-bytes"
        thumb = b"thumb-bytes"
        mp4 = b"mp4-bytes"
        _write_private(jdir / "assets/clip.webm", clip)
        _write_private(jdir / "assets/thumb.jpg", thumb)
        _write_private(jdir / "final-1.mp4", mp4)

        pkg = {
            "schema_version": "htg.production-package.v1",
            "batch_id": "b1",
            "ticket_id": "t1",
            "video_id": f"vid-{job_id[:8]}",
            "config_revision": "1",
            "sources": [{"source_id": "s1", "asset_ref": "a1", "file_sha256": _sha(clip)}],
            "publish_metadata": {
                "selected_title": "Verified Title",
                "description": "Verified Desc",
                "selected_thumbnail_id": "thumb-1",
                "thumbnail_variants": [{"thumbnail_id": "thumb-1", "asset_ref": "at1", "file_sha256": _sha(thumb)}],
            },
        }
        _write_private(jdir / "production_package.json", pkg)
        pkg_sha = w.digest(jdir / "production_package.json")
        _write_private(
            jdir / "admission.json",
            {
                "decision": "ALLOW",
                "package_sha256": pkg_sha,
                "assets": {
                    "a1": {"relative_path": "clip.webm", "rights_verified": True, "file_sha256": _sha(clip)},
                    "at1": {"relative_path": "thumb.jpg", "rights_verified": True, "file_sha256": _sha(thumb)},
                },
            },
        )
        _write_private(jdir / "edit_plan.json", {"schema_version": "htg.edit-plan.v3", "package_sha256": pkg_sha})
        plan_sha = w.digest(jdir / "edit_plan.json")
        _write_private(jdir / "render-1/edit_manifest.json", {"status": "AWAITING_QC", "artifact": {"sha256": _sha(mp4)}})
        man_sha = w.digest(jdir / "render-1/edit_manifest.json")
        _write_private(
            jdir / "render-receipt.json",
            {"video": "final-1.mp4", "sha256": _sha(mp4), "manifest": "render-1/edit_manifest.json", "manifest_sha256": man_sha},
        )
        _write_private(
            jdir / "trusted-qc.json",
            {
                "schema_version": "htg.publish-approval.v2",
                "source": "trusted_backend_qc",
                "decision": "APPROVE_FOR_PUBLISH",
                "failures": [],
                "artifact_sha256": _sha(mp4),
                "manifest_sha256": man_sha,
                "package_sha256": pkg_sha,
                "plan_sha256": plan_sha,
                "thumbnail_sha256": _sha(thumb),
                "qc": {k: {"status": "PASS"} for k in pb.QC_CHECKS},
                "measurements": {"duration_seconds": 1350.0},
            },
        )
        return job_id

    def test_revision3_qc_waits_for_bound_ai_thumbnail_before_queue(self):
        import base64
        import thumbnail_workflow as tw
        scope, _ = self._register_scope(self.customer_uid, "space-parallel")
        job = self._seed_qc_approved_job(scope, "production:parallel")
        jdir = w.safe_job(job)
        pkg = w.read(jdir / "production_package.json")
        pkg["config_revision"] = 3
        _write_private(jdir / "production_package.json", pkg)
        pkg_sha = w.digest(jdir / "production_package.json")
        adm = w.read(jdir / "admission.json")
        adm["package_sha256"] = pkg_sha
        _write_private(jdir / "admission.json", adm)
        _write_private(jdir / "edit_plan.json", {"schema_version":"htg.edit-plan.v3","package_sha256":pkg_sha})
        cert = w.read(jdir / "trusted-qc.json")
        cert.update(config_revision=3,package_sha256=pkg_sha,plan_sha256=w.digest(jdir/"edit_plan.json"),measurements={"duration_seconds":1440.0})
        _write_private(jdir / "trusted-qc.json", cert)
        _write_private(jdir / "render-1/thumbnail-original.jpg", b"\xff\xd8"+b"a"*120+b"\xff\xd9")
        self.assertEqual(pb.process(job,"QC")["state"],"WAITING_THUMBNAIL")
        self.assertFalse((jdir/"duy-queue-receipt.json").exists())
        self.assertEqual(pb.process(job,"WAITING_THUMBNAIL")["state"],"WAITING_THUMBNAIL")
        doc=tw.input_doc(job)
        payload={k:doc[k] for k in ("artifact_sha256","original_sha256","package_sha256")}
        payload["image_base64"]=base64.b64encode(b"\xff\xd8"+b"b"*120+b"\xff\xd9").decode()
        request={"userId":self.customer_uid,"spaceId":"space-parallel","botId":f"sy-{self.customer_uid}",
                 "runId":"test-thumb","job_id":job,"action":"thumbnail_result","operator":True,"payload":payload}
        self.assertEqual(bw.handle(request)["status"],"DENIED")
        self.assertFalse((jdir/"thumbnail-final.json").exists())
        self.assertEqual(bw.handle(dict(request,botId=f"trang-{self.customer_uid}"))["status"],"THUMBNAIL_READY")
        self.assertEqual(pb.process(job,"WAITING_THUMBNAIL")["state"],"READY_FOR_PUBLISH")
        queue=w.read(jdir/"duy-queue-receipt.json")
        self.assertEqual(queue["thumbnail_sha256"],w.digest(jdir/"thumbnail-ai.jpg"))
        self.assertEqual(w.digest(jdir/"production_package.json"),pkg_sha)

    def test_duy_recovery_rejects_wrong_thumbnail_and_video(self):
        folder=self.base/"staged"
        video=b"test video bytes"
        thumb=b"test thumbnail bytes"
        h={"video_id":"video-fixture","account_id":"yt-1111222233334444",
           "config_revision":3,"package_sha256":"a"*64,"manifest_sha256":"b"*64,
           "scheduled_at":"2026-01-02T20:00:00+07:00","idempotency_key":"c"*64,
           "artifact":{"name":"final-1.mp4","sha256":_sha(video)},
           "thumbnail":{"thumbnail_id":"ai-fixture","file_sha256":_sha(thumb)}}
        cfg={"account_id":h["account_id"],"config_revision":"channel-config-revision"}
        bound=pb.bind_channel_revision(h,cfg)
        self.assertEqual(bound["config_revision"],cfg["config_revision"])
        self.assertEqual(bound["workflow_config_revision"],3)
        self.assertEqual(h["config_revision"],3)
        with self.assertRaisesRegex(ValueError,"CHANNEL_CONFIG_REVISION_REQUIRED"):
            pb.bind_channel_revision(h,dict(cfg,account_id="other-account"))
        _write_private(folder/"handoff.json",bound)
        _write_private(folder/"READY",b"")
        _write_private(folder/"final-1.mp4",video)
        _write_private(folder/"thumbnail.jpg",thumb)
        self.assertEqual(pb.verify_staged_handoff(folder,bound)["video_id"],h["video_id"])
        _write_private(folder/"thumbnail.jpg",b"wrong thumbnail")
        with self.assertRaisesRegex(ValueError,"thumbnail.jpg"):
            pb.verify_staged_handoff(folder,bound)
        _write_private(folder/"thumbnail.jpg",thumb)
        _write_private(folder/"final-1.mp4",b"wrong video")
        with self.assertRaisesRegex(ValueError,"final-1.mp4"):
            pb.verify_staged_handoff(folder,bound)

    def test_production_duration_must_match_target_before_queue(self):
        scope, _ = self._register_scope(self.customer_uid, "space-duration")
        job_id = self._seed_qc_approved_job(scope, "production:duration-short")
        jdir = w.safe_job(job_id)
        cert = json.loads((jdir / "trusted-qc.json").read_text())
        cert["measurements"]["duration_seconds"] = 830.0
        _write_private(jdir / "trusted-qc.json", cert)
        out = pb.process(job_id, "QC")
        self.assertEqual(out["state"], "WAITING_EDIT_PLAN")
        self.assertIn("PRODUCTION_DURATION_TARGET_NOT_MET", out["reason"])
        self.assertTrue(list((jdir / "rejected").glob("*/final-1.mp4")))
        self.assertFalse((jdir / "duy-queue-receipt.json").exists())

    def test_legacy_ready_short_video_is_quarantined(self):
        scope, _ = self._register_scope(self.customer_uid, "space-legacy-duration")
        job_id = self._seed_qc_approved_job(scope, "production:legacy-short")
        self.assertEqual(pb.process(job_id, "QC")["state"], "READY_FOR_PUBLISH")
        jdir = w.safe_job(job_id)
        cert = json.loads((jdir / "trusted-qc.json").read_text())
        cert["measurements"]["duration_seconds"] = 830.0
        _write_private(jdir / "trusted-qc.json", cert)
        with self.assertRaisesRegex(ValueError, "PRODUCTION_DURATION_TARGET_NOT_MET"):
            pb.approval(job_id)
        out = pb.process(job_id, "READY_FOR_PUBLISH")
        self.assertEqual(out["state"], "BLOCKED_QC")
        self.assertIn("PRODUCTION_DURATION_TARGET_NOT_MET", out["reason"])
        self.assertTrue((jdir / "final-1.mp4").is_file())
        self.assertEqual(w.manual_retry(job_id)["state"], "QC")
        self.assertEqual(pb.process(job_id, "QC")["state"], "WAITING_EDIT_PLAN")
        self.assertTrue(list((jdir / "rejected").glob("*/duy-queue-receipt.json")))
        self.assertFalse((jdir / "duy-queue-receipt.json").exists())

    def test_licensed_customer_without_youtube_can_create_produce_and_queue_without_schedule(self):
        scope, _ = self._register_scope(self.customer_uid, "space-1")
        # Even if Admin has enabled channels, customer has NO channels and NO YouTube connection
        admin_chan = self.duy_state / "channels/yt-aaaa000011112222"
        _write_private(
            admin_chan / "config.json",
            {
                "account_id": "yt-aaaa000011112222",
                "channel_id": "UC" + "A" * 22,
                "enabled": True,
                "privacy": "unlisted",
                "daily_limit": 1,
                "release_times": ["21:00"],
                "audience_confirmed": True,
                "oauth_scopes": [registry.SCOPE_UPLOAD, registry.SCOPE_READ, registry.SCOPE_PUBLIC],
            },
        )
        _write_private(admin_chan / "token.json", {"refresh_token": "owner-token"})

        # Independent permission checks
        self.assertTrue(pb.software_access_enabled(scope))
        self.assertTrue(pb.production_enabled(scope))
        self.assertFalse(pb.youtube_publish_enabled(scope))
        self.assertFalse(tenant_access.dispatcher_active(self.customer_uid, frozenset({self.owner_uid})))

        # Can create a production preparation job without YouTube connected
        res = bw.handle({
            "userId": self.customer_uid,
            "spaceId": "space-1",
            "botId": f"sy-{self.customer_uid}",
            "runId": "run-prep-1",
            "action": "start",
            "payload": {"mode": "production", "video_key": "case-01"},
        })
        self.assertEqual(res["status"], "JOB_CREATED_OR_REUSED")
        self.assertEqual(res["state"], "RESEARCHING")

        # After QC passes, video is saved to queue, NO internal schedule created, NO upload/publish
        job_id = self._seed_qc_approved_job(scope, "production:run-prep-2:case-02")
        out = pb.process(job_id, "QC")
        self.assertEqual(out["state"], "READY_FOR_PUBLISH")
        self.assertEqual(out["reason"], "QUEUED_AWAITING_SCHEDULE")

        qpath = self.root / "tenants" / scope / "video-queue.json"
        self.assertTrue(qpath.is_file())
        qdata = json.loads(qpath.read_text(encoding="utf-8"))
        self.assertEqual(len(qdata["items"]), 1)
        self.assertEqual(qdata["items"][0]["queue_state"], "QUEUED_AWAITING_SCHEDULE")
        self.assertIsNone(qdata["items"][0]["schedule"])
        self.assertFalse(qdata["items"][0]["youtube_upload_called"])
        self.assertFalse(qdata["items"][0]["youtube_publish_called"])

        # Subsequent READY_FOR_PUBLISH tick stays queued, does NOT stage into Duy inbox
        after = pb.process(job_id, "READY_FOR_PUBLISH")
        self.assertEqual(after["state"], "READY_FOR_PUBLISH")
        cust_state = tenant_access.state_for(self.customer_uid, frozenset({self.owner_uid}), self.duy_state)
        self.assertFalse((cust_state / "ledger.sqlite").exists())
        self.assertFalse((cust_state / "inbox" / job_id).exists())

    def test_licensed_customer_with_configured_schedule_creates_internal_schedule_only_no_upload(self):
        scope, _ = self._register_scope(self.customer_uid, "space-2")
        cust_state = tenant_access.state_for(self.customer_uid, frozenset({self.owner_uid}), self.duy_state)
        account = "yt-1111222233334444"
        _write_private(
            cust_state / "channels" / account / "config.json",
            {
                "account_id": account,
                "label": "Customer Prep Channel",
                "enabled": False,
                "schedule_configured": True,
                "privacy": "unlisted",
                "daily_limit": 1,
                "release_times": ["23:55"],
                "minimum_lead_minutes": 30,
                "config_revision": "2",
            },
        )
        # Owner-only dispatcher must never grant publish rights to customer
        self.assertTrue(pb.production_enabled(scope))
        self.assertFalse(pb.youtube_publish_enabled(scope))

        job_id = self._seed_qc_approved_job(scope, "production:run-prep-3:case-03")
        out = pb.process(job_id, "QC")
        self.assertEqual(out["state"], "READY_FOR_PUBLISH")
        self.assertEqual(out["reason"], "QUEUED_SCHEDULED_INTERNAL")

        with sqlite3.connect(str(cust_state / "ledger.sqlite")) as conn:
            pending = rq.list_scheduled_pending(conn, tenant_id=self.customer_uid)
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["job_id"], job_id)
        self.assertEqual(pending[0]["phase"], "SCHEDULED_PENDING_RELEASE")
        self.assertTrue(pb.internal_schedule_verified(w.state(job_id)))
        self.assertTrue(w.summary(scope)[0]["internal_schedule_verified"])
        # A replacement render updates the same unuploaded reservation, not its slot/key.
        jdir = w.safe_job(job_id)
        rec = json.loads((jdir / "render-receipt.json").read_text())
        cert = json.loads((jdir / "trusted-qc.json").read_text())
        replacement = {**rec, "sha256": "b" * 64}
        with self.assertRaisesRegex(ValueError,"QC_ARTIFACT_MISMATCH"):
            pb.enqueue_verified_video(job_id, w.state(job_id), jdir, replacement, cert)
        pb.enqueue_verified_video(job_id, w.state(job_id), jdir, replacement, {**cert, "artifact_sha256": replacement["sha256"]})
        with sqlite3.connect(str(cust_state / "ledger.sqlite")) as conn:
            rows = conn.execute("SELECT k,metadata FROM release_queue").fetchall()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0][0], pending[0]["idempotency_key"])
        self.assertEqual(json.loads(rows[0][1])["artifact_sha256"], replacement["sha256"])
        self.assertFalse((cust_state / "inbox" / job_id).exists())
        with sqlite3.connect(str(cust_state / "ledger.sqlite")) as conn:
            conn.execute("UPDATE release_queue SET phase='RETRY' WHERE k=?", (pending[0]["idempotency_key"],))
        self.assertFalse(pb.internal_schedule_verified(w.state(job_id)))

    def test_revoked_license_is_blocked_from_all_actions(self):
        scope, _ = self._register_scope(self.revoked_uid, "space-3")
        self.assertFalse(pb.software_access_enabled(scope))
        self.assertFalse(pb.production_enabled(scope))
        self.assertFalse(pb.youtube_publish_enabled(scope))
        res = bw.handle({
            "userId": self.revoked_uid,
            "spaceId": "space-3",
            "botId": f"sy-{self.revoked_uid}",
            "runId": "run-revoked",
            "action": "start",
            "payload": {"mode": "production", "video_key": "case-01"},
        })
        self.assertEqual(res["status"], "LICENSE_REQUIRED")

    def test_invalid_software_grant_does_not_fall_back_to_publish_grant(self):
        scope, _ = self._register_scope(self.customer_uid, "space-4")
        _write_private(self.duy_state / "access.json", {
            "version": 1, "issued_at": time.time(),
            "users": [self.customer_uid], "software_users": None,
        })
        self.assertFalse(pb.production_enabled(scope))

    def test_explicit_slot_must_match_canonical_tenant_plan_with_daily_limit(self):
        scope, _ = self._register_scope(self.customer_uid, "space-5")
        cust_state = tenant_access.state_for(self.customer_uid, frozenset({self.owner_uid}), self.duy_state)
        account = "yt-1111222233334444"
        _write_private(cust_state / "channels" / account / "config.json", {
            "account_id": account, "label": "Prep", "enabled": False,
            "schedule_configured": True, "privacy": "unlisted", "daily_limit": 1,
            "release_times": ["19:00", "20:00"], "minimum_lead_minutes": 30,
            "config_revision": "1",
        })
        day = (dt.datetime.now(pb.LOCAL_TZ).date() + dt.timedelta(days=1)).isoformat()
        plan = pb.production_plan_for_scope(scope, day)
        self.assertEqual([x["job_slot"] for x in plan["slots"]], [f"{day}T19:00:00+07:00|{account}"])
        self.assertFalse(plan["slots"][0]["publish_ready"])
        self.assertTrue(pb.valid_production_slot(scope, plan["slots"][0]["job_slot"]))
        self.assertFalse(pb.valid_production_slot(scope, f"{day}T19:00:01+07:00|{account}"))
        self.assertFalse(pb.valid_production_slot(scope, f"{day}T20:00:00+07:00|{account}"))

    def test_bridge_keeps_request_pending_when_database_is_unavailable(self):
        import uuid
        scope, bots = self._register_scope(self.customer_uid, "space-7")
        request_id = str(uuid.uuid4())
        _write_private(self.bridge / "requests" / f"{request_id}.json", {
            "request_id": request_id, "userId": self.customer_uid, "spaceId": "space-7",
            "botId": next(k for k, role in bots.items() if role == "Sỹ"), "action": "start",
            "payload": {"mode": "production", "daily": True},
        })
        with patch.object(w, "DB", self.base / "missing-jobs.sqlite"):
            with self.assertRaises(sqlite3.OperationalError):
                bw.tick()
        self.assertFalse((self.bridge / "receipts" / f"{request_id}.json").exists())
        self.assertTrue(pb.production_enabled(scope))

    def test_near_explicit_slot_is_not_replaced_with_a_later_slot(self):
        now = dt.datetime(2030, 1, 1, 18, 45, tzinfo=pb.LOCAL_TZ)
        cfg = {"account_id": "yt-1111222233334444", "daily_limit": 2,
               "release_times": ["19:00", "20:00"], "minimum_lead_minutes": 30}
        self.assertIsNone(pb._find_internal_schedule_slot(
            cfg, self.duy_state, rq, now, preferred_when="2030-01-01T19:00:00+07:00",
        ))

    def test_production_wake_uses_license_without_youtube_and_stops_on_stale_grant(self):
        scope, _ = self._register_scope(self.customer_uid, "space-6")
        out = self.bridge / "wakeups"
        out.mkdir(mode=0o700)
        job = w.init(scope, "production:wake", "production")["id"]
        cfg = {"wakeups": {"enabled": True, "after": 0}}
        wake_outbox.emit(scope, cfg)
        self.assertEqual([json.loads(p.read_text())["job_id"] for p in out.iterdir()], [job])

        _write_private(self.duy_state / "access.json", {
            "version": 1, "issued_at": time.time() - 100,
            "users": [self.owner_uid], "software_users": [self.customer_uid],
        })
        w.move(job, "RESEARCHING", source="QUEUED")
        wake_outbox.emit(scope, cfg)
        self.assertEqual(len(list(out.iterdir())), 1)


if __name__ == "__main__":
    unittest.main()
