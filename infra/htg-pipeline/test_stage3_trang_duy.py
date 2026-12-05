import datetime as dt
import pathlib
import tempfile
import unittest
from unittest.mock import patch

import parallel_pipeline as pp
import publisher_bridge as pb
import test_job_history as fixtures
import thumbnail_workflow as tw
import wake_outbox
import workflow as w


class Stage3TrangDuyTests(unittest.TestCase):
    setUp = fixtures.HistoryTests.setUp
    def test_thumbnail_accepts_over_200kb_jpeg(self):
        big_jpeg = b"\xff\xd8" + (b"x" * 350_000) + b"\xff\xd9"
        tw._jpeg(big_jpeg)

    def test_backfill_60_days_returns_older_verified_candidates(self):
        with tempfile.TemporaryDirectory() as td, patch.object(w, "ROOT", pathlib.Path(td)):
            scope = "a" * 64
            tenant = pathlib.Path(td) / "tenants" / scope
            (tenant / "assets").mkdir(parents=True)
            now_ts = 1_800_000_000.0
            within_60d = dt.datetime.fromtimestamp(now_ts - 30 * 86400, tz=dt.timezone.utc).isoformat()
            outside_60d = dt.datetime.fromtimestamp(now_ts - 75 * 86400, tz=dt.timezone.utc).isoformat()
            w.jsonwrite(
                tenant / "source-catalog.json",
                {
                    "cases": {
                        "c1": {"files": [{"source_id": "s1", "asset_ref": "a1", "sha256": "1" * 64, "duration_seconds": 900, "ready_at": within_60d}]},
                        "c2": {"files": [{"source_id": "s2", "asset_ref": "a2", "sha256": "2" * 64, "duration_seconds": 900, "ready_at": outside_60d}]},
                    }
                },
            )
            w.jsonwrite(
                tenant / "approved-assets.json",
                {"assets": {"a1": {"rights_verified": True}, "a2": {"rights_verified": True}}},
            )
            w.jsonwrite(tenant / "case-usage.json", {})
            rows = pp.backfill_60_days(scope, 5, now_ts=now_ts)
            self.assertEqual([r["case_id"] for r in rows], ["c1"])

    def test_webhook_retry_3x1s_writes_job_history_on_failure(self):
        sleeps = []
        with patch("urllib.request.urlopen", side_effect=OSError("down")):
            res = wake_outbox.dispatch_webhook(
                "http://127.0.0.1:9/hook",
                {"job_id": "htg-1"},
                self.scope,
                job_id="htg-1",
                sleep_fn=sleeps.append,
            )
        self.assertFalse(res["delivered"])
        self.assertEqual(res["attempts"], 3)
        self.assertEqual(sleeps, [1.0, 1.0])
        import job_history

        hist = job_history.history(self.scope)
        self.assertEqual(len(hist), 1)
        self.assertEqual(hist[0]["state"], "WEBHOOK_FAILED")

    def test_duy_lead_time_15m_token_lock_retry_cleanup_and_daily_report(self):
        self.assertEqual(pb.MINIMUM_LEAD_MINUTES, 15)
        self.assertEqual(pb.YOUTUBE_RETRY_BACKOFFS, (5, 15, 45, 120, 300))
        self.assertEqual(pb.DAILY_REPORT_CRON, "55 23 * * *")

        with patch.object(pb, "ROOT", w.ROOT):
            # Per-channel token lock isolation
            lock = pb.lock_channel_token(self.scope, "yt-1111222233334444", "401_REVOKED")
            self.assertEqual(lock["alert"], "RED_ALERT")
            self.assertTrue(pb.is_channel_locked(self.scope, "yt-1111222233334444"))
            self.assertFalse(pb.is_channel_locked(self.scope, "yt-9999888877776666"))

            # Retry 5x backoff on 429
            sleeps = []
            res = pb.run_youtube_with_retry(
                lambda: (_ for _ in ()).throw(RuntimeError("HTTP 429 RATE_LIMIT")),
                self.scope,
                "yt-9999888877776666",
                sleep_fn=sleeps.append,
            )
            self.assertEqual(res["status"], "DEFERRED_NEXT_SLOT")
            self.assertEqual(res["alert"], "YELLOW_ALERT")
            self.assertEqual(sleeps, [5, 15, 45, 120])

            # Cleanup temp media
            job_dir = w.ROOT / "job-1"
            (job_dir / "render-1").mkdir(parents=True)
            (job_dir / "assets").mkdir(parents=True)
            (job_dir / "final-1.mp4").write_bytes(b"mp4")
            (job_dir / "thumbnail-ai.jpg").write_bytes(b"jpg")
            (job_dir / "render-1" / "tmp.txt").write_text("x")
            (job_dir / "assets" / "src.mp4").write_bytes(b"src")
            removed = pb.cleanup_temp_media(job_dir)
            self.assertTrue(removed)
            self.assertFalse((job_dir / "final-1.mp4").exists())
            self.assertFalse((job_dir / "thumbnail-ai.jpg").exists())
            self.assertFalse((job_dir / "render-1").exists())

            # Daily report 23:55 VN
            w.init(self.scope, "slot-1", "preview")
            rep = pb.generate_daily_report(self.scope)
            self.assertEqual(rep["report_time_vn"], "23:55")
            self.assertEqual(rep["recipient"], "Admin")
            self.assertEqual(rep["counts"]["locked_channels"], 1)
