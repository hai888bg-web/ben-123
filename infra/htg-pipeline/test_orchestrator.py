"""Kiểm thử bộ điều hành HT-GROUP. Không mạng, không model, không đụng DB thật."""
import contextlib
import json
import os
import pathlib
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import orchestrator as od


class ClassifyTest(unittest.TestCase):
    def test_quyen_nguon_khong_bao_gio_bo_qua(self):
        kind = od.classify("BLOCKED_RIGHTS", "RIGHTS_OR_HASH_UNVERIFIED")
        self.assertEqual(kind["failure_class"], "C")
        self.assertTrue(kind["never_skippable"])

    def test_dang_trung_khong_bao_gio_bo_qua(self):
        kind = od.classify("BLOCKED_UPLOAD_UNCERTAIN", "POSSIBLE_DUPLICATE_UPLOAD")
        self.assertEqual(kind["failure_class"], "C")
        self.assertTrue(kind["never_skippable"])

    def test_dung_sai_bien_5_40(self):
        for percent, expected in ((5.0, "B"), (10.0, "B"), (35.0, "B"), (40.0, "B"), (4.9, "C"), (40.1, "C")):
            reason = "RETENTION_OUT_OF_BAND:src-case-01-1,%r%%" % percent
            self.assertEqual(od.classify("BLOCKED_QC", reason)["failure_class"], expected, reason)

    def test_missed_la_trang_thai_ket_thuc(self):
        kind = od.classify("MISSED", "MISSED_PUBLISH_WINDOW")
        self.assertEqual(kind["code"], "missed")
        self.assertEqual(kind["failure_class"], "none")
        self.assertEqual(od.decide("MISSED", "MISSED_PUBLISH_WINDOW", 1, 0, None)["action"], "none")

    def test_loi_runtime_la_nhom_a(self):
        self.assertEqual(od.classify("BLOCKED_RUNTIME", "MISSING_python_deps")["failure_class"], "A")

    def test_worker_failed_la_nhom_a(self):
        self.assertEqual(od.classify("BLOCKED_QC", "WORKER_FAILED")["failure_class"], "A")

    def test_superseded_khong_phai_loi(self):
        kind = od.classify("BLOCKED_ASSET", "SUPERSEDED_BY_SLOT_BOUND")
        self.assertEqual(kind["failure_class"], "none")
        self.assertEqual(kind["code"], "superseded")

    def test_ket_thuc_that_khong_phai_loi(self):
        self.assertEqual(od.classify("PUBLISHED", None)["code"], "done")
        self.assertEqual(od.classify("PREVIEW_READY", None)["code"], "done")

    def test_nguon_khong_cat_an_toan_la_nhom_c(self):
        kind = od.classify("BLOCKED_TIMEOUT", "BLOCKED_SOURCE_EDITABILITY_613S_NO_SAFE_CUT")
        self.assertEqual(kind["failure_class"], "C")
        self.assertEqual(kind["code"], "source_unsafe")

    def test_loi_la_thi_khong_thu_lai_mu(self):
        self.assertEqual(od.classify("BLOCKED_QC", "SOMETHING_NEW")["failure_class"], "C")


class DecideTest(unittest.TestCase):
    def test_lap_ba_lan_thi_khong_duoc_requeue(self):
        for reason in ("WORKER_FAILED", "MISSING_python_deps", "ADMISSION_Blocked"):
            decision = od.decide("BLOCKED_QC", reason, 3, 0, "RENDERING")
            self.assertNotEqual(decision["action"], "requeue", reason)

    def test_lap_hai_lan_van_duoc_requeue(self):
        self.assertEqual(od.decide("BLOCKED_QC", "WORKER_FAILED", 2, 0, "RENDERING")["action"], "requeue")

    def test_het_luot_thu_thi_tao_nhiem_vu_thay_the(self):
        self.assertEqual(od.decide("BLOCKED_ASSET", "ADMISSION_Blocked", 1, 4, None)["action"], "requeue")
        decision = od.decide("BLOCKED_ASSET", "ADMISSION_Blocked", 1, 5, None)
        self.assertEqual(decision["action"], "create_replacement")
        self.assertEqual(od.decide("BLOCKED_ASSET", "ADMISSION_Blocked", 1, 6, None)["action"], "escalate_to_operator")

    def test_dung_sai_dung_sai_thi_cho_di_tiep(self):
        reason = "RETENTION_OUT_OF_BAND:src-1,34.99999743%"
        self.assertEqual(od.decide("BLOCKED_QC", reason, 1, 0, None)["action"], "accept_with_warning")

    def test_nguon_loi_thi_bo_nguon_va_lam_lai(self):
        decision = od.decide("BLOCKED_TIMEOUT", "BLOCKED_SOURCE_EDITABILITY_613S_NO_SAFE_CUT", 1, 2, None)
        self.assertEqual(decision["action"], "requeue_after_dropping_source")

    def test_quyen_nguon_lap_ba_lan_thi_bao_nguoi(self):
        decision = od.decide("BLOCKED_RIGHTS", "RIGHTS_OR_HASH_UNVERIFIED", 3, 0, None)
        self.assertEqual(decision["action"], "escalate_to_operator")

    def test_buoc_render_bi_danh_dau_dat_tien(self):
        self.assertTrue(od.decide("BLOCKED_QC", "WORKER_FAILED", 1, 0, "RENDERING")["expensive"])

    def test_da_xong_thi_khong_lam_gi(self):
        self.assertEqual(od.decide("PREVIEW_READY", None, 1, 0, None)["action"], "none")

    def test_ban_cu_cung_cho_khong_duoc_hoi_sinh(self):
        jobs = [
            {"id": "old", "scope": "s", "slot": "v1", "mode": "preview", "state": "BLOCKED_QC",
             "reason": "WORKER_FAILED", "attempt": 0, "updated": 1000},
            {"id": "new", "scope": "s", "slot": "v1", "mode": "preview", "state": "BLOCKED_QC",
             "reason": "WORKER_FAILED", "attempt": 0, "updated": 2000},
        ]
        report = od.audit(jobs, {}, {"max_attempts": 2}, now=2000)
        by_id = {f["id"]: f["decision"]["action"] for f in report["findings"]}
        self.assertEqual(by_id["old"], "none")
        self.assertEqual(by_id["new"], "requeue")

    def test_cho_da_co_video_xong_thi_khong_tao_them(self):
        jobs = [
            {"id": "done", "scope": "s", "slot": "x", "mode": "preview", "state": "PREVIEW_READY",
             "reason": None, "attempt": 0, "updated": 2000},
            {"id": "dead", "scope": "s", "slot": "x", "mode": "preview", "state": "BLOCKED_QC",
             "reason": "WORKER_FAILED", "attempt": 5, "updated": 1000},
        ]
        report = od.audit(jobs, {}, {"max_attempts": 2}, now=2000)
        by_id = {f["id"]: f["decision"]["action"] for f in report["findings"]}
        self.assertEqual(by_id["dead"], "none")


class QuotaTest(unittest.TestCase):
    def _job(self, root, job_id, payload, qc=True, qc_name="trusted-qc.json"):
        base = root / job_id
        base.mkdir(parents=True)
        (base / "final-1.mp4").write_bytes(payload)
        if qc:
            (base / qc_name).write_text('{"verdict":"APPROVE"}')
        return {"id": job_id, "state": "PREVIEW_READY"}

    def test_hai_video_trung_hash_chi_tinh_mot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            jobs = [self._job(root, "a", b"video-one"), self._job(root, "b", b"video-one")]
            result = od.quota(jobs, root, 3)
            self.assertEqual(result["qualified_count"], 1)
            self.assertEqual([r["why"] for r in result["rejected"]], ["duplicate_of:a"])
            self.assertEqual(result["missing"], 2)

    def test_thieu_mp4_khong_duoc_tinh(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            base = root / "no-mp4"
            base.mkdir(parents=True)
            (base / "trusted-qc.json").write_text("{}")
            result = od.quota([{"id": "no-mp4", "state": "PREVIEW_READY"}], root, 1)
            self.assertEqual(result["qualified_count"], 0)
            self.assertEqual(result["rejected"][0]["why"], "no_mp4")

    def test_thieu_qc_khong_duoc_tinh(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            jobs = [self._job(root, "abc", b"video-x", qc=False)]
            result = od.quota(jobs, root, 1)
            self.assertEqual(result["qualified_count"], 0)
            self.assertEqual(result["rejected"][0]["why"], "qc_missing")

    def test_du_ba_video_dat_thi_khong_thieu(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            jobs = [self._job(root, n, ("video-" + n).encode()) for n in ("a", "b", "c")]
            result = od.quota(jobs, root, 3)
            self.assertEqual(result["qualified_count"], 3)
            self.assertTrue(result["met"])
            self.assertEqual(result["replacement_tasks"], 0)

    def test_job_dang_chay_thi_khong_dung_toi(self):
        for state in ("RENDERING", "ANALYZING", "QC", "UPLOADING", "WAITING_EDIT_PLAN", "RETRY_WAIT", "QUEUED"):
            self.assertEqual(od.decide(state, "WORKER_FAILED", 1, 0, None)["action"], "none", state)
            self.assertEqual(od.classify(state, "WORKER_FAILED")["failure_class"], "none", state)

    def test_chi_trang_thai_chet_moi_bi_canh_bao(self):
        report = od.audit(
            [
                {"id": "a", "scope": "s", "slot": "x", "mode": "preview", "state": "RENDERING", "reason": "WORKER_FAILED", "attempt": 0},
                {"id": "b", "scope": "s", "slot": "y", "mode": "preview", "state": "BLOCKED_QC", "reason": "WORKER_FAILED", "attempt": 0},
            ],
            {},
            {"max_attempts": 2},
            now=0,
        )
        self.assertEqual(report["counts"]["needs_action"], 1)
        self.assertEqual([f["id"] for f in report["findings"]], ["b", "a"])


class CaseKeyTest(unittest.TestCase):
    def test_bo_hau_to_phien_ban_lap_lai(self):
        self.assertEqual(od.case_key("preview:lenh06-case03-v1-r1"), "preview:lenh06-case03")
        self.assertEqual(od.case_key("preview:lenh06-case01-v12"), "preview:lenh06-case01")
        self.assertEqual(od.case_key("preview:lenh06-case01"), "preview:lenh06-case01")
        self.assertEqual(od.case_key("preview:lenh06-render-1"), "preview:lenh06-render-1")
        self.assertEqual(od.case_key("operator-preview:3cb600"), "operator-preview:3cb600")

    def test_muoi_hai_phien_ban_chi_sinh_mot_viec_can_lam(self):
        jobs = [
            {"id": "htg-v%02d" % i, "scope": "s", "slot": "preview:lenh06-case01-v%d" % i,
             "mode": "preview", "state": "BLOCKED_QC", "reason": "WORKER_FAILED",
             "attempt": 0, "updated": 1000 + i}
            for i in range(1, 13)
        ]
        report = od.audit(jobs, {}, {"max_attempts": 2}, now=2000)
        self.assertEqual(report["counts"]["needs_action"], 1)
        self.assertEqual(
            [f["id"] for f in report["findings"] if f["decision"]["action"] != "none"], ["htg-v12"]
        )
        self.assertEqual(report["findings"][0]["id"], "htg-v12")

    def test_nhiem_vu_thay_the_gop_chung_nhom_voi_ban_goc(self):
        jobs = [
            {"id": "base", "scope": "s", "slot": "preview:lenh06-case03-v1", "mode": "preview",
             "state": "BLOCKED_RIGHTS", "reason": "RIGHTS_OR_HASH_UNVERIFIED", "attempt": 0, "updated": 1000},
            {"id": "repl", "scope": "s", "slot": "preview:lenh06-case03-v1-r1", "mode": "preview",
             "state": "RESEARCHING", "reason": None, "attempt": 0, "updated": 2000},
        ]
        report = od.audit(jobs, {}, {"max_attempts": 2}, now=2000)
        self.assertEqual(report["counts"]["needs_action"], 0)
        by_id = {f["id"]: f["decision"] for f in report["findings"]}
        self.assertIn("đang sống", by_id["repl"]["note"])
        self.assertEqual(by_id["repl"]["action"], "none")
        self.assertEqual(by_id["base"]["action"], "none")
        self.assertIn("bản mới hơn", by_id["base"]["note"])


class AuditTest(unittest.TestCase):
    def test_dem_va_uu_tien(self):
        jobs = [
            {"id": "j1", "scope": "s1", "slot": "a", "mode": "preview", "state": "PUBLISHED", "reason": None, "attempt": 0},
            {"id": "j2", "scope": "s1", "slot": "b", "mode": "preview", "state": "BLOCKED_RIGHTS", "reason": "RIGHTS_OR_HASH_UNVERIFIED", "attempt": 0},
            {"id": "j3", "scope": "s1", "slot": "c", "mode": "preview", "state": "BLOCKED_QC", "reason": "WORKER_FAILED", "attempt": 0},
        ]
        report = od.audit(jobs, {}, {"max_attempts": 2}, now=0)
        self.assertEqual(report["counts"]["done"], 1)
        self.assertEqual(report["counts"]["blocked"], 2)
        self.assertTrue(report["needs_model"])
        self.assertEqual(report["findings"][0]["id"], "j2")

    def test_khi_raanh_thi_khong_danh_thuc_model(self):
        report = od.audit([{"id": "j", "state": "PUBLISHED", "reason": None, "attempt": 0}], {}, now=0)
        self.assertFalse(report["needs_model"])

    def test_loc_scope_van_thay_ban_moi_hon_trong_toan_db(self):
        old = {"id": "old", "scope": "s", "slot": "v1", "mode": "preview", "state": "BLOCKED_QC",
               "reason": "WORKER_FAILED", "attempt": 0, "updated": 1000}
        new = {"id": "new", "scope": "s", "slot": "v1", "mode": "preview", "state": "QUEUED",
               "reason": None, "attempt": 0, "updated": 2000}
        report = od.audit([old], {}, {"max_attempts": 2}, now=2000, context_jobs=[old, new])
        self.assertEqual(report["findings"][0]["decision"]["action"], "none")
        self.assertIn("bản mới hơn", report["findings"][0]["decision"]["note"])
        # Không truyền context thì tập đã lọc tưởng bản cũ là mới nhất và sẽ hồi sinh nó.
        loose = od.audit([old], {}, {"max_attempts": 2}, now=2000)
        self.assertEqual(loose["findings"][0]["decision"]["action"], "requeue")


class AttemptCapTest(unittest.TestCase):
    def test_vuot_tran_thi_dung_va_bao_nguoi(self):
        decision = od.decide("BLOCKED_ASSET", "ADMISSION_Blocked", 1, 3, None, {"max_attempts": 2})
        self.assertEqual(decision["action"], "escalate_to_operator")
        self.assertIn("vượt trần 2", decision["note"])

    def test_dung_bang_tran_thi_van_tao_nhiem_vu_thay_the(self):
        decision = od.decide("BLOCKED_ASSET", "ADMISSION_Blocked", 1, 2, None, {"max_attempts": 2})
        self.assertEqual(decision["action"], "create_replacement")

    def test_audit_ghi_ro_ly_do_vuot_tran(self):
        jobs = [{"id": "old-3", "scope": "s", "slot": "a", "mode": "preview", "state": "BLOCKED_TIMEOUT",
                 "reason": "REISSUE_ANALYSIS_SOURCE_RECEIPTS", "attempt": 3, "updated": 2000}]
        report = od.audit(jobs, {}, {"max_attempts": 2}, now=2000)
        decision = report["findings"][0]["decision"]
        self.assertEqual(decision["action"], "escalate_to_operator")
        self.assertIn("vượt trần", decision["note"])
        self.assertEqual(report["counts"]["needs_action"], 1)


class ArmTest(unittest.TestCase):
    def _root(self, tmp):
        return pathlib.Path(tmp)

    def _write(self, root, payload):
        (root / od.ARM_FILE).write_text(json.dumps(payload), encoding="utf-8")

    def test_khong_co_tep_arm_thi_chay_thu(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = od.read_arm(self._root(tmp), now=1000)
        self.assertEqual(cfg, {})
        summary = od.arm_summary(cfg)
        self.assertFalse(summary["armed"])
        self.assertTrue(summary["dry_run"])

    def test_tep_arm_hong_thi_chay_thu(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = self._root(tmp)
            (root / od.ARM_FILE).write_text("{khong-phai-json", encoding="utf-8")
            summary = od.arm_summary(od.read_arm(root, now=1000))
        self.assertFalse(summary["armed"])
        self.assertIn("không đọc được", summary["warning"])

    def test_thieu_expires_at_thi_khong_arm(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = self._root(tmp)
            self._write(root, {"act": True, "actions": ["requeue"]})
            summary = od.arm_summary(od.read_arm(root, now=1000))
        self.assertFalse(summary["armed"])
        self.assertIn("expires_at", summary["warning"])

    def test_arm_qua_han_tu_ve_chay_thu(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = self._root(tmp)
            self._write(root, {"act": True, "actions": ["requeue"], "expires_at": 1000})
            summary = od.arm_summary(od.read_arm(root, now=1001))
        self.assertFalse(summary["armed"])
        self.assertIn("hết hạn", summary["warning"])

    def test_arm_con_han_thi_ghi_that(self):
        expires = od.parse_expiry("2026-12-02T14:20:00+07:00")
        with tempfile.TemporaryDirectory() as tmp:
            root = self._root(tmp)
            self._write(root, {"act": True, "actions": ["create_replacement", "requeue"],
                               "limit": 2, "max_attempts": 2, "allow_render": False,
                               "expires_at": "2026-12-02T14:20:00+07:00"})
            summary = od.arm_summary(od.read_arm(root, now=expires - 60))
        self.assertTrue(summary["armed"])
        self.assertFalse(summary["dry_run"])
        self.assertEqual(summary["limit"], 2)
        self.assertFalse(summary["allow_render"])
        self.assertNotIn("warning", summary)

    def test_iso_co_mui_gio_va_khong_mui_gio(self):
        self.assertIsNotNone(od.parse_expiry("2026-12-02T14:20:00+07:00"))
        self.assertIsNotNone(od.parse_expiry("2026-12-02T07:20:00Z"))
        self.assertIsNone(od.parse_expiry("mai-mốt"))
        self.assertIsNone(od.parse_expiry(None))

    def test_limit_bi_kep_trong_khoang_an_toan(self):
        self.assertEqual(od.arm_limit({}), od.ARM_LIMIT_DEFAULT)
        self.assertEqual(od.arm_limit({"limit": 0}), 1)
        self.assertEqual(od.arm_limit({"limit": 99}), od.ARM_LIMIT_MAX)
        self.assertEqual(od.arm_limit({"limit": "hỏng"}), od.ARM_LIMIT_DEFAULT)

    def test_loc_theo_tien_to_slot(self):
        jobs = [{"id": "a", "slot": "preview:x", "mode": "preview"},
                {"id": "b", "slot": "preview:y", "mode": "preview"}]
        kept = od.filter_jobs(jobs, {"slot_prefix": ["preview:x"]})
        self.assertEqual([j["id"] for j in kept], ["a"])


class FakeWorkflow:
    """Bản giả tối thiểu của workflow.py: đủ bảng jobs/events để kiểm tra ghi thật."""

    RETRY_DELAYS = (60, 300)
    TIMEOUT = {"RESEARCHING": 600}
    VERSION = "v3"

    def __init__(self):
        self._job_dir = tempfile.TemporaryDirectory()
        self._conn = sqlite3.connect(":memory:")
        self._conn.row_factory = sqlite3.Row
        self._conn.executescript(
            """
            CREATE TABLE jobs(id TEXT PRIMARY KEY, scope TEXT NOT NULL, slot TEXT NOT NULL,
                mode TEXT NOT NULL, version TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
                attempt INTEGER NOT NULL DEFAULT 0, retry_stage TEXT, wake_at REAL,
                heartbeat REAL, deadline REAL, created REAL NOT NULL, updated REAL NOT NULL,
                UNIQUE(scope, slot, mode));
            CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL,
                at REAL NOT NULL, old_state TEXT, new_state TEXT NOT NULL, reason TEXT);
            """
        )

    @contextlib.contextmanager
    def db(self):
        try:
            yield self._conn
            self._conn.commit()
        except Exception:
            self._conn.rollback()
            raise

    def row(self, conn, job):
        found = conn.execute("SELECT * FROM jobs WHERE id=?", (job,)).fetchone()
        if not found:
            raise ValueError("JOB_NOT_FOUND")
        return dict(found)

    def state(self, job):
        with self.db() as conn:
            return self.row(conn, job)

    def safe_job(self, job_id):
        return pathlib.Path(self._job_dir.name) / job_id

    def count_jobs(self):
        with self.db() as conn:
            return conn.execute("SELECT count(*) FROM jobs").fetchone()[0]

    def add(self, job_id, state="BLOCKED_QC", reason="WORKER_FAILED", attempt=0,
            slot="s-1", scope="a" * 64, mode="preview", retry_stage=None, updated=1000.0):
        with self.db() as conn:
            conn.execute(
                "INSERT INTO jobs(id,scope,slot,mode,version,state,reason,attempt,retry_stage,created,updated) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (job_id, scope, slot, mode, "v3", state, reason, attempt, retry_stage, updated, updated),
            )
        return self.state(job_id)


class ApplyActionTest(unittest.TestCase):
    def _finding(self, job_id, state, decision, reason="WORKER_FAILED"):
        return {"id": job_id, "state": state, "reason": reason, "decision": decision}

    def _decision(self, action, stage=None, expensive=False, code="worker"):
        return {"action": action, "stage": stage, "expensive": expensive, "code": code}

    def test_tao_nhiem_vu_thay_the_chi_mot_lan(self):
        wf = FakeWorkflow()
        job = wf.add("htg-dead", state="BLOCKED_RIGHTS", slot="s-1")
        finding = self._finding(job["id"], "BLOCKED_RIGHTS", self._decision("create_replacement", code="rights"),
                                reason="RIGHTS_OR_HASH_UNVERIFIED")
        first = od.apply_action(wf, finding, finding["decision"])
        self.assertEqual(first["state_before"], "BLOCKED_RIGHTS")
        self.assertIn("created", first)
        self.assertEqual(first["state_after"], "RESEARCHING")
        self.assertTrue(wf.safe_job(first["created"]).is_dir())
        # Job thay thế phải có event RESEARCHING để bộ đánh thức phía app nhận được.
        with wf.db() as conn:
            events = [dict(r) for r in conn.execute(
                "SELECT old_state,new_state FROM events WHERE job=?", (first["created"],)
            )]
        self.assertEqual(events, [{"old_state": None, "new_state": "RESEARCHING"}])
        second = od.apply_action(wf, finding, finding["decision"])
        self.assertEqual(second["skipped"], "replacement_exists")
        self.assertEqual(second["replacement"], first["created"])
        self.assertEqual(wf.count_jobs(), 2)

    def test_muc_bi_bo_qua_van_chiem_cho_trong_limit(self):
        wf = FakeWorkflow()
        dead = wf.add("htg-dead", state="BLOCKED_RIGHTS", slot="s-1")
        created = wf.add("htg-repl", state="QUEUED", slot="s-1-r1", scope=dead["scope"])
        runnable = wf.add("htg-run", state="BLOCKED_ASSET", slot="s-2", attempt=0)
        report = {
            "findings": [
                self._finding(dead["id"], "BLOCKED_RIGHTS", self._decision("create_replacement", code="rights")),
                self._finding(runnable["id"], "BLOCKED_ASSET", self._decision("requeue", "RESEARCHING")),
            ]
        }
        applied = od.apply_report_actions(wf, report, {"create_replacement", "requeue"}, 2, False)
        self.assertEqual(len(applied), 2)
        self.assertEqual(applied[0]["skipped"], "replacement_exists")
        self.assertEqual(applied[0]["replacement"], created["id"])
        self.assertEqual(applied[1]["to"], "RETRY_WAIT")
        self.assertEqual(wf.state(runnable["id"])["state"], "RETRY_WAIT")
        self.assertEqual(wf.state(runnable["id"])["attempt"], 1)
        self.assertEqual(wf.count_jobs(), 3)

    def test_vuot_limit_thi_khong_ghi_them(self):
        wf = FakeWorkflow()
        first = wf.add("htg-a", state="BLOCKED_ASSET", slot="s-a")
        second = wf.add("htg-b", state="BLOCKED_ASSET", slot="s-b")
        report = {
            "findings": [
                self._finding(first["id"], "BLOCKED_ASSET", self._decision("requeue", "RESEARCHING")),
                self._finding(second["id"], "BLOCKED_ASSET", self._decision("requeue", "RESEARCHING")),
            ]
        }
        applied = od.apply_report_actions(wf, report, {"requeue"}, 1, False)
        self.assertEqual(len(applied), 1)
        self.assertEqual(wf.state(second["id"])["state"], "BLOCKED_ASSET")

    def test_buoc_dat_tien_khong_ghi_khi_chua_cho_render(self):
        wf = FakeWorkflow()
        job = wf.add("htg-run", state="BLOCKED_QC", slot="s-1", retry_stage="RENDERING")
        report = {
            "findings": [
                self._finding(job["id"], "BLOCKED_QC", self._decision("requeue", "RENDERING", True))
            ]
        }
        applied = od.apply_report_actions(wf, report, {"requeue"}, 2, False)
        self.assertEqual(applied[0]["skipped"], "expensive_needs_allow_render")
        self.assertEqual(wf.state(job["id"])["state"], "BLOCKED_QC")
        self.assertEqual(wf.state(job["id"])["attempt"], 0)

    def test_trang_thai_da_doi_thi_khong_ghi(self):
        wf = FakeWorkflow()
        job = wf.add("htg-j", state="BLOCKED_ASSET", slot="s-1")
        finding = self._finding(job["id"], "BLOCKED_QC", self._decision("requeue", "RESEARCHING"))
        applied = od.apply_action(wf, finding, finding["decision"])
        self.assertEqual(applied["skipped"], "state_changed")
        self.assertEqual(applied["state_before"], "BLOCKED_ASSET")
        self.assertEqual(wf.state(job["id"])["state"], "BLOCKED_ASSET")


class DigestCacheTest(unittest.TestCase):
    def test_dung_lai_hash_khi_tep_khong_doi(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "v.mp4"
            path.write_bytes(b"video-one")
            cache = {}
            first = od.sha256_cached(path, cache)
            self.assertEqual(od.sha256_cached(path, cache), first)
            self.assertEqual(len(cache), 1)
            # Nội dung đổi nhưng size và mtime giữ nguyên: vẫn dùng cache (đây là chỗ đánh đổi).
            stat = path.stat()
            path.write_bytes(b"video-two")
            os.utime(path, (stat.st_atime, stat.st_mtime))
            self.assertEqual(od.sha256_cached(path, cache), first)

    def test_tep_doi_mtime_thi_bam_lai(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "v.mp4"
            path.write_bytes(b"video-one")
            cache = {}
            first = od.sha256_cached(path, cache)
            path.write_bytes(b"video-two")
            os.utime(path, (path.stat().st_atime, path.stat().st_mtime + 5))
            self.assertNotEqual(od.sha256_cached(path, cache), first)


class ScopeGuardTest(unittest.TestCase):
    def test_mau_slot_duoc_phep(self):
        self.assertTrue(od.slot_allowed("preview:lenh06-case01-v12", ["preview:lenh06-case*"]))
        self.assertTrue(od.slot_allowed("production:abc", ["preview:lenh06-case*", "production:*"]))
        self.assertFalse(od.slot_allowed("preview:cmx3xjwmk004601qixamshw14", ["preview:lenh06-case*"]))
        self.assertTrue(od.slot_allowed("operator-preview:3cb6", []))  # không khai báo = không giới hạn

    def test_ngoai_pham_vi_bi_ha_ve_none(self):
        findings = [
            {"id": "a", "slot": "preview:cmx3xjwmk", "state": "BLOCKED_ASSET",
             "decision": {"action": "requeue", "stage": "RESEARCHING", "expensive": False, "code": "admission"}},
            {"id": "b", "slot": "preview:lenh06-case01-v12", "state": "BLOCKED_TIMEOUT",
             "decision": {"action": "create_replacement", "stage": None, "expensive": False, "code": "source_unsafe"}},
            {"id": "c", "slot": "preview:cmx3xjwmk", "state": "BLOCKED_RIGHTS",
             "decision": {"action": "escalate_to_operator", "stage": None, "expensive": False, "code": "rights"}},
        ]
        kept = od.restrict_findings(findings, ["preview:lenh06-case*"])
        self.assertEqual(
            [f["decision"]["action"] for f in kept],
            ["none", "create_replacement", "escalate_to_operator"],
        )
        self.assertIn("ngoài phạm vi", kept[0]["decision"]["note"])


class MaxCreationsTest(unittest.TestCase):
    def _finding(self, job_id, slot="preview:lenh06-case01-v1"):
        return {
            "id": job_id, "slot": slot, "state": "BLOCKED_RIGHTS", "reason": "RIGHTS_OR_HASH_UNVERIFIED",
            "decision": {"action": "create_replacement", "stage": None, "expensive": False, "code": "rights"},
        }

    def test_cham_tran_thi_khong_tao_them(self):
        wf = FakeWorkflow()
        job = wf.add("htg-dead", state="BLOCKED_RIGHTS", slot="preview:lenh06-case01-v1")
        report = {"findings": [self._finding(job["id"])]}
        applied = od.apply_report_actions(
            wf, report, {"create_replacement"}, 2, False, max_creations=2, creations_used=2
        )
        self.assertEqual(applied[0]["skipped"], "max_creations_reached")
        self.assertEqual(wf.count_jobs(), 1)

    def test_con_luot_thi_van_tao(self):
        wf = FakeWorkflow()
        job = wf.add("htg-dead", state="BLOCKED_RIGHTS", slot="preview:lenh06-case01-v1")
        report = {"findings": [self._finding(job["id"])]}
        applied = od.apply_report_actions(
            wf, report, {"create_replacement"}, 2, False, max_creations=2, creations_used=1
        )
        self.assertIn("created", applied[0])
        self.assertEqual(wf.count_jobs(), 2)

    def test_dem_job_thay_the_theo_moc_armed_at(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "jobs.sqlite"
            con = sqlite3.connect(str(path))
            con.executescript(
                "CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL,"
                " at REAL NOT NULL, old_state TEXT, new_state TEXT NOT NULL, reason TEXT);"
            )
            con.execute("INSERT INTO events(job,at,new_state,reason) VALUES('j1',100,'RESEARCHING','ORCHESTRATOR_REPLACEMENT')")
            con.execute("INSERT INTO events(job,at,new_state,reason) VALUES('j2',200,'RESEARCHING','ORCHESTRATOR_REPLACEMENT')")
            con.execute("INSERT INTO events(job,at,new_state,reason) VALUES('j3',200,'BLOCKED_QC','WORKER_FAILED')")
            con.commit()
            con.close()
            self.assertEqual(od.count_replacements(path, 150), 1)
            self.assertEqual(od.count_replacements(path, 0), 2)


class WorkerDispatchAndMonitorTest(unittest.TestCase):
    def test_minute_monitor_treats_missed_as_terminal(self):
        import minute_monitor as mm
        self.assertIn("MISSED", mm.TERMINAL)

    def test_worker_dispatch_extracts_stage_log_and_reads_lease(self):
        import hashlib
        import io
        import zipfile
        import worker_dispatch as wd

        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            bridge = root / "bridge"
            runtime = root / "runtime"
            jobdir = root / "job"
            (runtime / "scripts").mkdir(parents=True)
            (bridge / "worker-v1/release").mkdir(parents=True)
            (bridge / "scopes").mkdir(parents=True)
            jobdir.mkdir(parents=True)
            (jobdir / "assets").mkdir()
            contract_file = runtime / "scripts/contract.py"
            contract_file.write_bytes(b"# contract\n")
            rev = "a" * 64
            (bridge / "worker-v1/release/revision.json").write_text(json.dumps({
                "revision": rev,
                "files": {"scripts/contract.py": hashlib.sha256(contract_file.read_bytes()).hexdigest()},
            }))
            scope = hashlib.sha256(b"emp-1|sp-1").hexdigest()
            scope_file = bridge / "scopes" / f"{scope}.json"
            scope_file.write_text(json.dumps({
                "version": 1,
                "userId": "emp-1",
                "spaceId": "sp-1",
                "bots": {"b1": "Sỹ", "b2": "Trang", "b3": "Huy", "b4": "Duy"},
            }))
            scope_file.chmod(0o600)
            (jobdir / "production_package.json").write_text('{"pkg":1}')
            (jobdir / "admission.json").write_text('{"adm":1}')
            (jobdir / "edit_plan.json").write_text('{"plan":1}')
            analysis_dir = jobdir / "analysis-0"
            analysis_dir.mkdir()
            (analysis_dir / "analysis_manifest.json").write_text('{"sources":[]}')
            deadline = 4_000_000_000.0
            self.assertFalse(wd.dispatch(bridge, runtime, jobdir, "job-1", scope, "RENDERING", 0, deadline, analysis=analysis_dir, output=jobdir / "final-0.mp4", work=jobdir / "render-0"))
            tid = wd.compute_task_id(
                "job-1", scope, "RENDERING", 0, deadline, rev,
                wd.digest(jobdir / "production_package.json"),
                wd.digest(jobdir / "admission.json"),
                wd.digest(jobdir / "edit_plan.json"),
            )
            task_dir = bridge / "worker-v1/tasks" / tid
            self.assertIsNone(wd.read_lease(bridge, runtime, jobdir, "job-1", scope, "RENDERING", 0, deadline))
            lease_payload = {
                "taskId": tid, "userId": "emp-1", "deviceId": "dev-1", "workerId": "dev-1",
                "status": "ACTIVE", "claimedAt": "2026-12-02T00:00:00Z",
                "renewedAt": "2026-12-02T00:00:20Z", "leaseUntil": "2026-12-02T00:02:20Z",
            }
            (task_dir / "lease.json").write_text(json.dumps(lease_payload))
            self.assertEqual(
                wd.read_lease(bridge, runtime, jobdir, "job-1", scope, "RENDERING", 0, deadline),
                lease_payload,
            )

            lease_uuid = "11111111-1111-1111-1111-111111111111"
            (task_dir / lease_uuid).mkdir()
            zpath = task_dir / lease_uuid / "output.zip"
            with zipfile.ZipFile(zpath, "w") as z:
                z.writestr("error.json", json.dumps({"error": "MEDIA_PROCESS_EXIT_75"}))
                z.writestr("stage.log", "line1\nBlocked: UNLICENSED_RUN:src1:195s\n")
            (task_dir / "result.json").write_text(json.dumps({
                "taskId": tid, "leaseId": lease_uuid,
                "bytes": zpath.stat().st_size, "sha256": wd.digest(zpath),
            }))
            with self.assertRaisesRegex(RuntimeError, "MEDIA_PROCESS_EXIT_75"):
                wd.dispatch(bridge, runtime, jobdir, "job-1", scope, "RENDERING", 0, deadline, analysis=analysis_dir, output=jobdir / "final-0.mp4", work=jobdir / "render-0")
            self.assertIn("Blocked: UNLICENSED_RUN:src1:195s", (jobdir / "render-0.log").read_text())


if __name__ == "__main__":
    unittest.main(verbosity=2)
