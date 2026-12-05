import os
import subprocess
import sys
import unittest
from pathlib import Path

import qc_review
import workflow


class Stage1CleanupTests(unittest.TestCase):
    def test_crawler_server_fails_fast_without_native_env(self):
        server_path = Path(__file__).resolve().parent / "crawler" / "server.py"
        env = {k: v for k, v in os.environ.items() if not k.startswith("HTG_TRANG_NATIVE")}
        env["HTG_TRANG_NATIVE"] = "0"
        proc = subprocess.run(
            [sys.executable, str(server_path)],
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("HTG_TRANG_NATIVE=1 is required", proc.stderr)

    def test_local_voice_removed_from_workflow(self):
        self.assertNotIn("REMOTE_VOICE_REQUIRES_LOCAL_HTG_01", workflow.RUNTIME_BLOCK_CODES)
        self.assertFalse(workflow.scoped_voice_status("nonexistent_scope", local_ready=True))

    def test_qc_review_is_non_blocking_yellow_alert_only(self):
        checks = {}
        warnings = []
        qc_review.record_check(
            checks,
            warnings,
            "duration",
            ["OUT_OF_1200_1500:999.0", "DURATION_MISMATCH:12.0"],
            {"duration_seconds": 999.0},
        )
        qc_review.record_check(
            checks,
            warnings,
            "voice",
            ["LOCAL_VOICE_DEPRECATED"],
            {},
        )
        self.assertEqual(checks["duration"].status, "PASS")
        self.assertEqual(checks["voice"].status, "PASS")
        self.assertEqual(qc_review.decision_of(checks), "APPROVE_FOR_PUBLISH")
        self.assertEqual(len(warnings), 3)
        self.assertTrue(all(w.get("alert") == "YELLOW_ALERT" for w in warnings))


if __name__ == "__main__":
    unittest.main()
