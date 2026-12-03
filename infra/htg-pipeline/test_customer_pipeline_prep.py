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

import asset_warehouse
import channel_store as registry
import customer_pipeline_prep as prep
import publisher_bridge
import release_queue as rq
import scope_registry as sr
import sync_access
import tenant_access
import workflow as w


def _sha_bytes(data: bytes) -> str:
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


class CustomerPipelinePrepTests(unittest.TestCase):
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
            self.bridge / "worker-v1/release",
            self.runtime,
            self.duy_state,
        ):
            d.mkdir(mode=0o700, parents=True, exist_ok=True)

        # Healthy worker heartbeat + runtime status + employee worker release manifest
        now = time.time()
        _write_private(self.root / "worker-heartbeat.json", {"at": now, "status": "ONLINE", "version": "abc"})
        _write_private(
            self.root / "operator-status.json",
            {
                "version": "3.0.0",
                "worker_heartbeat": now,
                "runtime": {
                    "ffmpeg": True,
                    "python_deps": True,
                    "asr_model": True,
                    "approved_narration_profile": True,
                    "skill_verified": True,
                },
            },
        )
        worker_script = self.runtime / "worker.py"
        _write_private(worker_script, b"# employee worker script\n")
        _write_private(
            self.bridge / "worker-v1/release/revision.json",
            {"revision": "a" * 64, "files": {"worker.py": _sha_bytes(worker_script.read_bytes())}},
        )

        self.patches = [
            patch.object(w, "ROOT", self.root),
            patch.object(w, "JOBS", self.root / "jobs"),
            patch.object(w, "DB", self.root / "jobs.sqlite"),
            patch.object(w, "BRIDGE", self.bridge),
            patch.object(w, "RUNTIME", self.runtime),
            patch.object(publisher_bridge, "ROOT", self.root),
            patch.object(registry, "STATE", self.duy_state),
            patch.object(sync_access, "parse_owners", return_value=["admin-owner-1"]),
        ]
        for p in self.patches:
            p.start()
        db_path = self.root / "jobs.sqlite"
        with sqlite3.connect(db_path) as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS jobs(
                    id TEXT PRIMARY KEY, scope TEXT NOT NULL, slot TEXT NOT NULL,
                    mode TEXT NOT NULL CHECK(mode IN ('preview','production')),
                    version TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
                    attempt INTEGER NOT NULL DEFAULT 0, retry_stage TEXT, wake_at REAL,
                    heartbeat REAL, deadline REAL, created REAL NOT NULL, updated REAL NOT NULL,
                    UNIQUE(scope,slot,mode)
                );
                CREATE TABLE IF NOT EXISTS events(
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL, at REAL NOT NULL,
                    old_state TEXT, new_state TEXT NOT NULL, reason TEXT, artifact_sha256 TEXT
                );
                """
            )
        os.chmod(db_path, 0o600)

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def _register_tenant(self, user_id: str, space_id: str) -> str:
        scope = sr.key(user_id, space_id)
        _write_private(
            self.bridge / "scopes" / f"{scope}.json",
            {
                "version": 1,
                "userId": user_id,
                "spaceId": space_id,
                "bots": {
                    f"bot-sy-{user_id}": "Sỹ",
                    f"bot-trang-{user_id}": "Trang",
                    f"bot-huy-{user_id}": "Huy",
                    f"bot-duy-{user_id}": "Duy",
                },
                "wakeups": {"enabled": True, "after": 0},
            },
        )
        return scope

    def _seed_tenant_warehouse(self, scope: str, asset_name: str = "clip1.webm") -> tuple[str, str]:
        tdir = self.root / "tenants" / scope
        clip_bytes = b"real-raw-video-bytes-" + scope.encode()
        thumb_bytes = b"\xff\xd8\xff\xe0real-thumb-bytes-" + scope.encode()
        clip_sha = _sha_bytes(clip_bytes)
        thumb_sha = _sha_bytes(thumb_bytes)
        _write_private(tdir / "assets" / asset_name, clip_bytes)
        _write_private(tdir / "assets" / "thumb.jpg", thumb_bytes)
        _write_private(
            tdir / "rights-evidence.json",
            {
                "schema_version": "htg.rights-evidence.v1",
                "operator_directive": {"text": "Approved public-record footage"},
                "sources": {
                    asset_name: {"basis": "Public domain"},
                    "thumb.jpg": {"basis": "Public domain"},
                },
            },
        )
        _write_private(
            tdir / "approved-assets.json",
            {
                "version": 1,
                "scope": scope,
                "assets": {
                    "asset-src-1": {
                        "asset_state": "ready_for_handoff",
                        "relative_path": asset_name,
                        "file_sha256": clip_sha,
                        "rights_verified": True,
                        "media_downloaded": True,
                        "integrity_verified": True,
                        "rights_evidence_ref": "rights-evidence.json",
                    },
                    "asset-thumb-1": {
                        "asset_state": "ready_for_handoff",
                        "relative_path": "thumb.jpg",
                        "file_sha256": thumb_sha,
                        "rights_verified": True,
                        "media_downloaded": True,
                        "integrity_verified": True,
                        "rights_evidence_ref": "rights-evidence.json",
                    },
                },
            },
        )
        _write_private(
            tdir / "source-catalog.json",
            {
                "version": 1,
                "scope": scope,
                "cases": {
                    "case-01": {
                        "agency": "Demo PD",
                        "incident": "Incident 1",
                        "files": [
                            {
                                "asset_ref": "asset-src-1",
                                "source_id": "src-1",
                                "relative_path": asset_name,
                                "sha256": clip_sha,
                                "duration_seconds": 600.0,
                            }
                        ],
                    }
                },
            },
        )
        _write_private(tdir / "case-usage.json", {})
        return clip_sha, thumb_sha

    def _seed_complete_job(
        self,
        scope: str,
        account_id: str,
        clip_sha: str,
        thumb_sha: str,
        *,
        qc_schema: str = "htg.publish-approval.v2",
        slot_suffix: str = "2026-12-04T21:00:00+07:00",
    ) -> str:
        rec = w.init(scope, f"{slot_suffix}|{account_id}", "production")
        job_id = rec["id"]
        jdir = w.safe_job(job_id)
        clip_bytes = (self.root / "tenants" / scope / "assets" / "clip1.webm").read_bytes()
        thumb_bytes = (self.root / "tenants" / scope / "assets" / "thumb.jpg").read_bytes()
        _write_private(jdir / "assets" / "asset-src-1.webm", clip_bytes)
        _write_private(jdir / "assets" / "asset-thumb-1.jpg", thumb_bytes)

        pkg = {
            "schema_version": "htg.production-package.v1",
            "video_id": f"vid-{job_id[:8]}",
            "sources": [
                {
                    "source_id": "src-1",
                    "asset_ref": "asset-src-1",
                    "file_sha256": clip_sha,
                    "rights_evidence_ref": "rights-evidence.json",
                }
            ],
            "publish_metadata": {
                "selected_title": "Verified Bodycam Incident Breakdown",
                "description": "Full documentary breakdown.",
                "selected_thumbnail_id": "thumb-1",
                "thumbnail_variants": [
                    {
                        "thumbnail_id": "thumb-1",
                        "asset_ref": "asset-thumb-1",
                        "file_sha256": thumb_sha,
                    }
                ],
            },
        }
        _write_private(jdir / "production_package.json", pkg)
        pkg_sha = w.digest(jdir / "production_package.json")
        _write_private(
            jdir / "admission.json",
            {
                "schema_version": "htg.editor-admission.v1",
                "decision": "ALLOW",
                "package_sha256": pkg_sha,
                "assets": {
                    "asset-src-1": {
                        "relative_path": "asset-src-1.webm",
                        "rights_verified": True,
                        "file_sha256": clip_sha,
                    },
                    "asset-thumb-1": {
                        "relative_path": "asset-thumb-1.jpg",
                        "rights_verified": True,
                        "file_sha256": thumb_sha,
                    },
                },
            },
        )
        _write_private(jdir / "edit_plan.json", {"schema_version": "htg.edit-plan.v3", "package_sha256": pkg_sha})
        plan_sha = w.digest(jdir / "edit_plan.json")

        mp4_bytes = b"\x00\x00\x00\x18ftypmp42verified-render-" + job_id.encode()
        _write_private(jdir / "final-1.mp4", mp4_bytes)
        mp4_sha = w.digest(jdir / "final-1.mp4")

        manifest = {
            "status": "AWAITING_QC",
            "publication_ready": False,
            "package_sha256": pkg_sha,
            "plan_sha256": plan_sha,
            "artifact": {"sha256": mp4_sha},
        }
        _write_private(jdir / "render-1" / "edit_manifest.json", manifest)
        man_sha = w.digest(jdir / "render-1" / "edit_manifest.json")

        _write_private(
            jdir / "render-receipt.json",
            {"video": "final-1.mp4", "sha256": mp4_sha, "manifest": "render-1/edit_manifest.json", "manifest_sha256": man_sha},
        )
        _write_private(
            jdir / "trusted-qc.json",
            {
                "schema_version": qc_schema,
                "source": "trusted_backend_qc",
                "decision": "APPROVE_FOR_PUBLISH",
                "failures": [],
                "artifact_sha256": mp4_sha,
                "manifest_sha256": man_sha,
                "package_sha256": pkg_sha,
                "plan_sha256": plan_sha,
                "thumbnail_sha256": thumb_sha,
                "qc": {k: {"status": "PASS"} for k in publisher_bridge.QC_CHECKS},
            },
        )
        return job_id

    def _add_tenant_channel(
        self,
        uid: str,
        account_id: str,
        youtube_channel_id: str,
        *,
        enabled: bool = True,
        with_oauth: bool = True,
        release_times: list[str] | None = None,
    ):
        state = tenant_access.state_for(uid, frozenset({"admin-owner-1"}), self.duy_state)
        cdir = state / "channels" / account_id
        scopes = [registry.SCOPE_UPLOAD, registry.SCOPE_READ, registry.SCOPE_PUBLIC] if with_oauth else [registry.SCOPE_READ]
        _write_private(
            cdir / "config.json",
            {
                "account_id": account_id,
                "config_revision": "rev-1",
                "label": f"Channel {account_id}",
                "channel_id": youtube_channel_id,
                "channel_title": f"YT {account_id}",
                "privacy": "unlisted",
                "daily_limit": len(release_times or ["21:00"]),
                "release_times": release_times or ["21:00"],
                "made_for_kids": False,
                "audience_confirmed": True,
                "oauth_scopes": scopes,
                "enabled": enabled,
                "reauth_required": False,
                "minimum_lead_minutes": 30,
            },
        )
        if with_oauth:
            _write_private(cdir / "token.json", {"refresh_token": "valid-refresh-token"})

    def test_customer_never_falls_back_to_admin_channels(self):
        # Admin has an enabled channel, customer has none
        self._add_tenant_channel("admin-owner-1", "yt-aaaa000011112222", "UC" + "A" * 22)
        scope = self._register_tenant("customer-user-1", "space-cust-1")
        _write_private(self.duy_state / "access.json", {"version": 1, "issued_at": time.time(), "users": ["admin-owner-1", "customer-user-1"]})

        report = prep.run_customer_pipeline_prep(
            session_payload={"user": {"id": "customer-user-1"}, "session": {"userId": "customer-user-1"}, "spaceId": "space-cust-1"},
            probe_media=False,
            allow_safe_sync=False,
        )
        self.assertEqual(report["status"], "BLOCKED")
        self.assertEqual(report["channels"], [])
        self.assertTrue(any(f["code"] == "NO_TENANT_CHANNELS_CONFIGURED" and f["responsible_bot"] == "Duy" for f in report["faults"]))

    def test_multichannel_customer_partial_pass_schedules_only_passing_channel_without_upload(self):
        uid = "customer-user-2"
        scope = self._register_tenant(uid, "space-cust-2")
        now = dt.datetime(2026, 12, 4, 10, 0, tzinfo=prep.LOCAL_TZ)
        _write_private(self.root / "worker-heartbeat.json", {"at": now.timestamp(), "status": "ONLINE", "version": "abc"})
        _write_private(self.duy_state / "access.json", {"version": 1, "issued_at": time.time(), "users": ["admin-owner-1", uid]})
        clip_sha, thumb_sha = self._seed_tenant_warehouse(scope)

        acct_good = "yt-1111222233334444"
        acct_bad = "yt-5555666677778888"
        self._add_tenant_channel(uid, acct_good, "UC" + "G" * 22, enabled=True, with_oauth=False)
        self._add_tenant_channel(uid, acct_bad, "UC" + "B" * 22, enabled=True, with_oauth=True)

        job_good = self._seed_complete_job(scope, acct_good, clip_sha, thumb_sha)

        report = prep.run_customer_pipeline_prep(
            user_id=uid,
            space_id="space-cust-2",
            target_date="2026-12-04",
            probe_media=False,
            allow_safe_sync=False,
            now=now,
        )
        self.assertEqual(report["status"], "PARTIAL_PASS")
        self.assertEqual(report["summary"]["passed_channels"], 1)
        self.assertEqual(report["summary"]["blocked_channels"], 1)
        self.assertEqual(report["summary"]["scheduled_count"], 1)

        by_acct = {c["account_id"]: c for c in report["channels"]}
        self.assertEqual(by_acct[acct_good]["status"], "PASS")
        self.assertEqual(by_acct[acct_good]["schedule"]["phase"], rq.SCHEDULED_PENDING_PHASE)
        self.assertFalse(by_acct[acct_good]["schedule"]["youtube_upload_called"])
        self.assertFalse(by_acct[acct_good]["schedule"]["youtube_publish_called"])
        self.assertEqual(by_acct[acct_bad]["status"], "BLOCKED")
        self.assertIsNone(by_acct[acct_bad]["schedule"])
        self.assertFalse(by_acct[acct_bad]["acceptance_conditions"]["1_real_job"])

        # Verify durable row in tenant's isolated ledger.sqlite (never Admin's ledger.sqlite)
        cust_state = tenant_access.state_for(uid, frozenset({"admin-owner-1"}), self.duy_state)
        self.assertFalse((self.duy_state / "ledger.sqlite").exists())
        with sqlite3.connect(str(cust_state / "ledger.sqlite")) as conn:
            pending = rq.list_scheduled_pending(conn, tenant_id=uid)
            self.assertEqual(len(pending), 1)
            self.assertEqual(pending[0]["job_id"], job_good)
            self.assertEqual(pending[0]["channel_id"], "UC" + "G" * 22)
            self.assertEqual(pending[0]["phase"], "SCHEDULED_PENDING_RELEASE")

    def test_qc_v1_rejected_and_routed_without_creating_schedule(self):
        uid = "customer-user-3"
        scope = self._register_tenant(uid, "space-cust-3")
        _write_private(self.duy_state / "access.json", {"version": 1, "issued_at": time.time(), "users": ["admin-owner-1", uid]})
        clip_sha, thumb_sha = self._seed_tenant_warehouse(scope)
        acct = "yt-9999000011112222"
        self._add_tenant_channel(uid, acct, "UC" + "C" * 22, enabled=True, with_oauth=True)
        self._seed_complete_job(scope, acct, clip_sha, thumb_sha, qc_schema="htg.publish-approval.v1")

        report = prep.run_customer_pipeline_prep(
            user_id=uid,
            space_id="space-cust-3",
            target_date="2026-12-04",
            probe_media=False,
            allow_safe_sync=False,
            now=dt.datetime(2026, 12, 4, 10, 0, tzinfo=prep.LOCAL_TZ),
        )
        self.assertEqual(report["status"], "BLOCKED")
        ch = report["channels"][0]
        self.assertFalse(ch["acceptance_conditions"]["4_qc_v2_approved"])
        self.assertFalse(ch["acceptance_conditions"]["7_internal_schedule_created"])
        self.assertIsNone(ch["schedule"])
        self.assertTrue(any("QC_SCHEMA_VERSION" in f["code"] for f in ch["faults"]))


if __name__ == "__main__":
    unittest.main()
