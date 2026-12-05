import datetime as dt
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import package_builder as builder
import parallel_pipeline as pp
import source_policy as sp
import contract
import workflow as w
import thumbnail_workflow as tw
import test_job_history as fixtures
import base64

def source(n,duration,stamp):
    return {"source_id":str(n),"asset_ref":"asset-"+str(n),"sha256":str(n)*64,
            "duration_seconds":duration,"ready_at":stamp,"provenance_page":"fixture-"+str(n)}

class ParallelTests(unittest.TestCase):
    def test_boundary_and_duration_contract(self):
        for durations in ([720,720],[1500,1500],[900,900,900,900,900]):
            files=[source(i+1,d,"2026-01-01T00:00:00+00:00") for i,d in enumerate(durations)]
            sp.validate_sources(files,revision=3)
            timing=builder.plan_timing(durations,3)
            self.assertNotEqual(timing["outro_seconds"],240)
            self.assertLessEqual(timing["outro_seconds"],18.0)
            self.assertGreaterEqual(timing["total_programme"],1200)
            self.assertLessEqual(timing["total_programme"],1740)
            for kept,orig in zip(timing["planned_per_source"],durations):
                self.assertGreaterEqual(kept,0.30*orig-0.01)
                self.assertLessEqual(kept,0.40*orig+0.01)
        for ds in ([719,720],[720,1501],[720],[720]*6):
            with self.assertRaises(ValueError):sp.validate_sources([source(i+1,d,"") for i,d in enumerate(ds)],revision=3)
        self.assertEqual(contract.programme_limits({"config_revision":2}),(1200,1500))
        self.assertEqual(contract.programme_limits({"config_revision":3}),(1200,1740))

    def test_logo_blur_and_english_script(self):
        import logo_blur
        regions=logo_blur.default_corner_regions(1920,1080)
        self.assertEqual(len(regions),4)
        vf=logo_blur.build_logo_blur_filter(regions,1920,1080)
        self.assertIn("boxblur=",vf)
        self.assertIn("overlay=",vf)
        self.assertTrue(contract.is_english_script("Suspects fled the scene on foot.","en"))
        self.assertFalse(contract.is_english_script("Nghi phạm bỏ chạy khỏi hiện trường.","en"))
        self.assertFalse(contract.is_english_script("Suspects fled the scene.","vi"))
    def test_fifo_selection_but_new_first_timeline(self):
        old=source(1,900,"2026-01-01T01:00:00+07:00")
        new=source(2,900,"2026-01-02T01:00:00+07:00")
        spare=source(3,900,"2026-01-02T02:00:00+07:00")
        rows=[{"case_id":str(i),"files":[f],"stamp":i,"reserved":False} for i,f in enumerate([old,new,spare])]
        with patch.object(pp,"_available",return_value=rows):
            selected=pp.select("a"*64,"fixture")
        self.assertEqual([r["files"][0]["source_id"] for r in selected],["1","2"])
        ordered=pp.order_files("a"*64,[old,new],dt.date(2026,1,2))
        self.assertEqual([(r["source_id"],r["carryover"]) for r in ordered],[("2",False),("1",True)])
    def test_wake_does_not_wait_for_batch(self):
        pp.WAKE.clear()
        pp.asset_ready()
        self.assertTrue(pp.WAKE.is_set())
        pp.WAKE.clear()

class ThumbnailBindingTests(unittest.TestCase):
    setUp=fixtures.HistoryTests.setUp
    job=fixtures.HistoryTests.job
    # Reuse a real temporary SQLite job schema; no media processing on Admin.
    def test_quota_counts_only_unused_stock_and_today_allocations(self):
        job=self.job(1,"WAITING_EDIT_PLAN",0)
        old=self.job(2,"PUBLISHED",0)
        retired=self.job(3,"ARCHIVED",0)
        day="2026-01-02"
        with w.db() as con:
            for j,slot in ((job,day),(old,"2026-01-01"),(retired,day)):
                con.execute("UPDATE jobs SET slot=?,mode='production' WHERE id=?",(slot,j))
        for j,digest in ((job,"b"*64),(old,"c"*64),(retired,"d"*64)):
            w.jsonwrite(w.safe_job(j)/"production_package.json",{"sources":[{"file_sha256":digest}]})
        with patch.object(pp,"_available",return_value=[{"files":[{"sha256":"a"*64}]}]):
            q=pp.quota(self.scope,{"status":"READY","date":day,"total_videos_per_day":5})
        self.assertEqual((q["stock_target"],q["unused_ready"],q["assigned_today"],q["download_missing"]),(25,1,1,23))
    def test_thumbnail_binds_artifact_and_scope(self):
        job=self.job(1,"WAITING_THUMBNAIL",0)
        p=w.safe_job(job);render=p/"render-1";render.mkdir()
        manifest=render/"edit_manifest.json";w.jsonwrite(manifest,{"fixture":True})
        w.jsonwrite(p/"production_package.json",{"config_revision":3})
        w.jsonwrite(p/"render-receipt.json",{"manifest":"render-1/edit_manifest.json","manifest_sha256":w.digest(manifest),"sha256":"a"*64})
        (render/"thumbnail-original.jpg").write_bytes(b"\xff\xd8"+b"a"*120+b"\xff\xd9")
        d=tw.input_doc(job)
        payload={k:d[k] for k in ("artifact_sha256","original_sha256","package_sha256")}
        payload["image_base64"]=base64.b64encode(b"\xff\xd8"+b"b"*120+b"\xff\xd9").decode()
        with self.assertRaisesRegex(ValueError,"STALE_JOB"):tw.accept(job,self.other,payload)
        with self.assertRaisesRegex(ValueError,"STALE_RENDER"):tw.accept(job,self.scope,dict(payload,artifact_sha256="c"*64))
        self.assertEqual(tw.accept(job,self.scope,payload)["status"],"THUMBNAIL_READY")
        chosen,file=tw.verified(job)
        self.assertTrue(chosen["ai_edited"])
        file.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError,"HASH_MISMATCH"):tw.verified(job)
