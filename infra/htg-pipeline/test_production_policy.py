"""General policy regressions; isolated temp stores, no live job or YouTube."""
import pathlib,sqlite3,tempfile,time,unittest
from unittest.mock import patch
import contract
import package_builder as pb
import workflow as w
import asset_warehouse as aw

class ProductionPolicyTests(unittest.TestCase):
 def test_analysis_pending_is_not_a_blocked_job(self):
  import bridge_worker as bw
  scope="a"*64;job="htg-"+"b"*32
  request={"userId":"u","spaceId":"s","botId":"huy","action":"analysis","job_id":job}
  with tempfile.TemporaryDirectory() as td,patch.object(bw.sr,"key",return_value=scope),patch.object(bw.sr,"get",return_value={"bots":{"huy":"Huy","trang":"Trang"}}),patch.object(w,"safe_job",return_value=pathlib.Path(td)),patch.object(w,"state") as state:
   state.return_value={"scope":scope,"state":"ANALYZING"}
   self.assertEqual(bw.handle(request)["status"],"ANALYSIS_PENDING")
   state.return_value={"scope":scope,"state":"RETRY_WAIT","retry_stage":"ANALYZING"}
   self.assertEqual(bw.handle(request)["status"],"ANALYSIS_PENDING")
   state.return_value={"scope":scope,"state":"WAITING_EDIT_PLAN"}
   self.assertEqual(bw.handle(request)["reason"],"ANALYSIS_RECEIPT_MISSING")
   self.assertEqual(bw.handle({**request,"botId":"trang"})["status"],"DENIED")
   state.return_value={"scope":"c"*64,"state":"ANALYZING"}
   self.assertEqual(bw.handle(request)["status"],"DENIED")
 def test_ffprobe_success_exit_does_not_hide_corrupt_video(self):
  from subprocess import CompletedProcess
  import json
  data=json.dumps({"streams":[{"codec_type":"video","codec_name":"vp9"},{"codec_type":"audio","codec_name":"opus"}],"format":{"duration":925.133}})
  with patch.object(aw.subprocess,"run",return_value=CompletedProcess([],0,data,"[vp9] Failed to read frame header.")):
   with self.assertRaisesRegex(ValueError,"SOURCE_PROBE_DECODE_ERROR"):aw._probe_media(pathlib.Path("fixture.webm"))
  with patch.object(aw.subprocess,"run",return_value=CompletedProcess([],0,data,"")):
   self.assertEqual(aw._probe_media(pathlib.Path("fixture.webm"))["duration_seconds"],925.133)
 def test_measured_production_evidence(self):
  with tempfile.TemporaryDirectory() as td:
   p=pathlib.Path(td);artifact=p/"final-0.mp4";artifact.write_bytes(b"fixture")
   h=w.digest(artifact)
   w.jsonwrite(p/"render-receipt.json",{"video":artifact.name,"bytes":7,"sha256":h})
   report={"artifact_sha256":h,"decision":"APPROVE_FOR_PUBLISH","measurements":{"duration_seconds":825.233}}
   w.jsonwrite(p/"trusted-qc.json",report)
   evidence=w.production_evidence(p,report)
   self.assertTrue(evidence["render_verified"])
   self.assertFalse(evidence["production_target_met"])
   self.assertEqual(evidence["missing_seconds"],374.767)
   self.assertEqual(evidence["status"],"TARGET_SHORT")
   self.assertEqual(w.production_evidence(p,{"artifact_sha256":"b"*64})["status"],"NOT_VERIFIED")
   artifact.write_bytes(b"changed-size")
   self.assertFalse(w.production_evidence(p,report)["render_verified"])
 def test_archived_jobs_are_scope_bound(self):
  with tempfile.TemporaryDirectory() as td,patch.object(w,"ROOT",pathlib.Path(td)):
   scope="a"*64;other="b"*64
   p=pathlib.Path(td)/"tenants"/scope;p.mkdir(parents=True)
   w.jsonwrite(p/"archived-jobs.json",{"scope":scope,"jobs":[{"id":"htg-"+"1"*32,"previous_state":"BLOCKED_TIMEOUT","reason":"DEADLINE_EXPIRED","archived_at":"fixture"}]})
   self.assertEqual(w.archived_jobs(scope)[0]["state"],"ARCHIVED")
   self.assertEqual(w.archived_jobs(other),[])
 def test_old_and_new_retention(self):
  new={"config_revision":2}
  for kept in (30,35,40):contract.check_usage(kept,100,"src",new)
  for kept in (29,41):
   with self.assertRaises(contract.Blocked):contract.check_usage(kept,100,"src",new)
  contract.check_usage(30,100,"legacy",{"config_revision":1})
 def test_warehouse_capacity_short(self):
  with self.assertRaises(pb.SourceDeficit) as e:pb.plan_timing([600,600])
  self.assertEqual(e.exception.detail["missing_raw_seconds"],120)
  self.assertEqual(e.exception.detail["minimum_additional_original_seconds"],300)
 def test_viable_budget(self):
  for durations in ([750,750],[1100,1100],[900,1200,1500],[1500,1500,1500]):
   out=pb.plan_timing(durations)
   self.assertGreaterEqual(out["total_programme"],1200)
   self.assertLessEqual(out["total_programme"],1740)
   for keep,orig in zip(out["planned_per_source"],durations):
    contract.check_usage(keep,orig,"source",{"config_revision":2})
 def test_excess_sources(self):
  with self.assertRaisesRegex(ValueError,"TOO_MANY_SOURCE_SECONDS"):pb.plan_timing([7000])
 def test_warehouse_suggestions_exclude_used_unverified_and_other_tenant(self):
  with tempfile.TemporaryDirectory() as td,patch.object(w,"ROOT",pathlib.Path(td)):
   scope="b"*64;other="c"*64
   for sc in (scope,other):
    t=pathlib.Path(td)/"tenants"/sc;assets=t/"assets";assets.mkdir(parents=True)
    cases={};inv={};rights={}
    for i,key in enumerate(("ready","reserved","unverified")):
     path=assets/(key+".webm");path.write_bytes(key.encode());path.chmod(0o600)
     h=w.digest(path)
     entry={"asset_ref":key,"source_id":key,"sha256":h,"relative_path":path.name,"duration_seconds":1000,"asset_state":"ready_for_handoff"}
     cases[key]={"files":[entry]};inv[key]={"file_sha256":h,"asset_state":"ready_for_handoff","relative_path":path.name,"rights_verified":True,"media_downloaded":True,"integrity_verified":key!="unverified"};rights[path.name]={"basis":"fixture"}
    w.jsonwrite(t/"source-catalog.json",{"cases":cases});w.jsonwrite(t/"approved-assets.json",{"assets":inv});w.jsonwrite(t/"rights-evidence.json",{"operator_directive":"fixture","sources":rights});w.jsonwrite(t/"case-usage.json",{"reserved":"htg-some-other-job"})
   out=aw.available_cases(scope,"htg-fixture")
   self.assertEqual([x["case_id"] for x in out],["ready"])
   self.assertEqual(out[0]["max_keep_seconds"],400)
   self.assertEqual(aw.available_cases(scope,"htg-fixture",["ready"]),[])
   # A tenant without its own warehouse must never fall back to another tenant.
   self.assertEqual(aw.available_cases("d"*64,"htg-fixture"),[])
 def test_topup_limit_escalates_not_duplicate(self):
  import orchestrator
  result=orchestrator.decide("BLOCKED_ASSET","SOURCE_TOPUP_LIMIT",1,0,None)
  self.assertEqual(result["action"],"escalate_to_operator")
 def test_topup_preserves_artifacts_and_same_job(self):
  with tempfile.TemporaryDirectory() as td:
   root=pathlib.Path(td);jobs=root/"jobs";jobs.mkdir();db=root/"jobs.sqlite"
   with sqlite3.connect(db) as c:
    c.executescript("""CREATE TABLE jobs(id TEXT PRIMARY KEY,scope TEXT,slot TEXT,mode TEXT,version TEXT,state TEXT,reason TEXT,attempt INTEGER,retry_stage TEXT,wake_at REAL,heartbeat REAL,deadline REAL,created REAL,updated REAL);
    CREATE TABLE events(seq INTEGER PRIMARY KEY,job TEXT,at REAL,old_state TEXT,new_state TEXT,reason TEXT,artifact_sha256 TEXT);""")
    c.execute("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",("htg-fixture","a"*64,"test-slot","production","fixture","WAITING_EDIT_PLAN",None,0,None,None,time.time(),time.time()+1200,time.time(),time.time()))
   with patch.object(w,"ROOT",root),patch.object(w,"JOBS",jobs),patch.object(w,"DB",db):
    p=w.safe_job("htg-fixture");p.mkdir();w.jsonwrite(p/"production_package.json",{"fixture":True});w.jsonwrite(p/"analysis-receipt.json",{"fixture":True});(p/"assets").mkdir()
    with w.job_lock("htg-fixture"):
     out=w.return_for_source_topup("htg-fixture",{"reason":"PLAN_NEEDS_MORE_CONTENT","previous_source_hashes":["a"*64],"job_id":"htg-fixture"})
    self.assertEqual(out["state"],"RESEARCHING")
    self.assertEqual(w.state("htg-fixture")["state"],"RESEARCHING")
    self.assertFalse((p/"production_package.json").exists())
    self.assertTrue(next((p/"source-topups").iterdir()).joinpath("production_package.json").is_file())
    self.assertEqual(w.read(p/"source-deficit.json")["previous_source_hashes"],["a"*64])
    self.assertFalse((p/"duy-release-receipt.json").exists())
 def test_retry_from_waiting_edit_plan_to_researching_releases_case_usage(self):
  import hashlib,bridge_worker as bw,publisher_bridge as pub
  with tempfile.TemporaryDirectory() as td:
   root=pathlib.Path(td);jobs=root/"jobs";jobs.mkdir();db=root/"jobs.sqlite";scope=hashlib.sha256(b"u|s").hexdigest();job="htg-"+"f"*32
   (root/"tenants"/scope).mkdir(parents=True)
   w.jsonwrite(root/"tenants"/scope/"case-usage.json",{"case-1":job})
   with sqlite3.connect(db) as c:
    c.executescript("""CREATE TABLE jobs(id TEXT PRIMARY KEY,scope TEXT,slot TEXT,mode TEXT,version TEXT,state TEXT,reason TEXT,attempt INTEGER,retry_stage TEXT,wake_at REAL,heartbeat REAL,deadline REAL,created REAL,updated REAL);
    CREATE TABLE events(seq INTEGER PRIMARY KEY,job TEXT,at REAL,old_state TEXT,new_state TEXT,reason TEXT,artifact_sha256 TEXT);""")
    c.execute("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",(job,scope,"test-slot","preview","fixture","WAITING_EDIT_PLAN",None,0,None,None,time.time(),time.time()+1200,time.time(),time.time()))
   with patch.object(w,"ROOT",root),patch.object(w,"JOBS",jobs),patch.object(w,"DB",db),patch.object(bw,"ROOT",root),patch.object(bw,"w",w),patch.object(bw.sr,"get",return_value={"bots":{"sy":"Sỹ"}}),patch.object(pub,"software_access_enabled",return_value=True):
    p=w.safe_job(job);p.mkdir();w.jsonwrite(p/"production_package.json",{"sources":[{"file_sha256":"a"*64}]});(p/"assets").mkdir()
    out=bw.handle({"userId":"u","spaceId":"s","botId":"sy","action":"retry","job_id":job,"payload":{"target_stage":"RESEARCHING","reason":"NEED_3_TO_4_SOURCES"}})
    self.assertEqual(out["status"],"JOB_RETRIED")
    self.assertEqual(out["state"],"RESEARCHING")
    self.assertEqual(w.read(root/"tenants"/scope/"case-usage.json"),{})
    self.assertIn("1500s",bw.rejection_hint("PLAN_OVER_BUDGET_REVISE_WITHIN_20_40"))
 def test_analysis_receipt_requeries_latest_job_revision(self):
  import hashlib,uuid,bridge_worker as bw
  with tempfile.TemporaryDirectory() as td:
   root=pathlib.Path(td);jobs=root/"jobs";jobs.mkdir();db=root/"jobs.sqlite";scope=hashlib.sha256(b"u|s").hexdigest();job="htg-"+"e"*32
   (root/"requests").mkdir();(root/"receipts").mkdir()
   with sqlite3.connect(db) as c:
    c.executescript("""CREATE TABLE jobs(id TEXT PRIMARY KEY,scope TEXT,slot TEXT,mode TEXT,version TEXT,state TEXT,reason TEXT,attempt INTEGER,retry_stage TEXT,wake_at REAL,heartbeat REAL,deadline REAL,created REAL,updated REAL);
    CREATE TABLE events(seq INTEGER PRIMARY KEY,job TEXT,at REAL,old_state TEXT,new_state TEXT,reason TEXT,artifact_sha256 TEXT);""")
    c.execute("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",(job,scope,"test-slot","production","fixture","WAITING_EDIT_PLAN",None,0,None,None,time.time(),time.time()+1200,time.time(),time.time()))
    c.execute("INSERT INTO events(seq,job,at,old_state,new_state) VALUES(?,?,?,?,?)",(407,job,time.time(),"ANALYZING","WAITING_EDIT_PLAN"))
   with patch.object(w,"ROOT",root),patch.object(w,"JOBS",jobs),patch.object(w,"DB",db),patch.object(bw,"ROOT",root),patch.object(bw,"w",w),patch.object(bw.sr,"get",return_value={"bots":{"huy":"Huy"}}),patch.object(bw,"emit"),patch.object(bw,"safe_windows",return_value=[[0.0,100.0]]),patch.object(bw,"snap",return_value=1.0),patch.object(bw,"plan_contract",return_value=contract):
    p=w.safe_job(job);adir=p/"analysis-0";sdir=adir/"src1";sdir.mkdir(parents=True)
    w.jsonwrite(p/"production_package.json",{"video_id":"vid-1","opener":{"source_id":"src1","thumbnail_anchor_seconds":5.0},"sources":[{"source_id":"src1","planned_excerpt_seconds":10.0}]})
    w.jsonwrite(sdir/"metadata.json",{"duration_s":100.0})
    w.jsonwrite(sdir/"transcript.json",[{"start":1.0,"end":3.0,"text":"hello"}])
    w.jsonwrite(sdir/"silences.json",[])
    w.jsonwrite(sdir/"factcheck_ocr.json",[])
    man_files={n:w.digest(sdir/n) for n in ("metadata.json","transcript.json","silences.json","factcheck_ocr.json")}
    w.jsonwrite(adir/"analysis_manifest.json",{"schema_version":"htg.analysis.v1","package_sha256":w.digest(p/"production_package.json"),"video_id":"vid-1","sources":[{"source_id":"src1","source_sha256":"a"*64,"files":man_files}]})
    w.jsonwrite(p/"analysis-receipt.json",{"directory":"analysis-0","manifest_sha256":w.digest(adir/"analysis_manifest.json")})
    orig_analysis_content=bw.analysis_content
    def advance_revision_during_analysis(jid):
     out=orig_analysis_content(jid)
     with sqlite3.connect(db) as c:
      c.execute("INSERT INTO events(seq,job,at,old_state,new_state) VALUES(?,?,?,?,?)",(408,job,time.time(),"WAITING_EDIT_PLAN","WAITING_EDIT_PLAN"))
     return out
    rid=str(uuid.uuid4())
    w.jsonwrite(root/"requests"/(rid+".json"),{"request_id":rid,"action":"analysis","job_id":job,"userId":"u","spaceId":"s","botId":"huy"})
    with patch.object(bw,"analysis_content",side_effect=advance_revision_during_analysis):
     bw.tick()
    written=w.read(root/"receipts"/(rid+".json"))
    self.assertEqual(written["job_id"],job)
    self.assertEqual(written["job_revision"],408)
    self.assertEqual(written["revision"],408)
    self.assertEqual(written["result"]["status"],"ANALYSIS_READY")
    self.assertEqual(written["result"]["job_id"],job)
    self.assertEqual(written["result"]["job_revision"],408)
    self.assertEqual(written["result"]["revision"],408)
    src_rid=written["result"]["sources"][0]["receipt_id"]
    src_written=w.read(root/"receipts"/(src_rid+".json"))
    self.assertEqual(src_written["job_revision"],408)
    self.assertEqual(src_written["result"]["job_id"],job)
    self.assertEqual(src_written["result"]["job_revision"],408)
    win=bw.handle({"userId":"u","spaceId":"s","botId":"huy","action":"analysis","job_id":job,"payload":{"source_id":"src1","start":0,"end":10}})
    self.assertEqual(win["status"],"ANALYSIS_WINDOW")
    self.assertEqual(win["job_id"],job)
    self.assertEqual(win["job_revision"],408)
 def test_explicit_reject_is_scope_revision_and_role_bound(self):
  import hashlib,bridge_worker as bw,publisher_bridge as pub,orchestrator
  with tempfile.TemporaryDirectory() as td:
   root=pathlib.Path(td);jobs=root/"jobs";jobs.mkdir();db=root/"jobs.sqlite";scope=hashlib.sha256(b"u|s").hexdigest();job="htg-"+"d"*32
   with sqlite3.connect(db) as c:
    c.executescript("""CREATE TABLE jobs(id TEXT PRIMARY KEY,scope TEXT,slot TEXT,mode TEXT,version TEXT,state TEXT,reason TEXT,attempt INTEGER,retry_stage TEXT,wake_at REAL,heartbeat REAL,deadline REAL,created REAL,updated REAL);
    CREATE TABLE events(seq INTEGER PRIMARY KEY,job TEXT,at REAL,old_state TEXT,new_state TEXT,reason TEXT,artifact_sha256 TEXT);""")
    c.execute("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",(job,scope,"test-slot","production","fixture","WAITING_EDIT_PLAN",None,0,None,None,time.time(),time.time()+1200,time.time(),time.time()))
    c.execute("INSERT INTO events(seq,job,at,old_state,new_state) VALUES(?,?,?,?,?)",(431,job,time.time(),"ANALYZING","WAITING_EDIT_PLAN"))
   with patch.object(w,"ROOT",root),patch.object(w,"JOBS",jobs),patch.object(w,"DB",db),patch.object(bw,"ROOT",root),patch.object(bw.sr,"get",return_value={"bots":{"sy":"Sỹ","huy":"Huy","trang":"Trang","duy":"Duy"}}),patch.object(pub,"software_access_enabled",return_value=True):
    p=w.safe_job(job);p.mkdir()
    w.jsonwrite(p/"production_package.json",{"config_revision":2,"sources":[{"source_id":"one"}]})
    w.jsonwrite(p/"analysis-receipt.json",{"manifest_sha256":"a"*64})
    old_hash=w.digest(p/"production_package.json")
    req={"userId":"u","spaceId":"s","botId":"sy","action":"reject","job_id":job,"payload":{"expected_job_revision":431,"reason_code":"REVISION_MISMATCH"}}
    for bot in ("huy","trang","duy"):
     self.assertEqual(bw.handle({**req,"botId":bot})["status"],"DENIED")
    self.assertEqual(bw.handle({**req,"spaceId":"other"})["status"],"DENIED")
    self.assertEqual(bw.handle({**req,"payload":{"expected_job_revision":430,"reason_code":"REVISION_MISMATCH"}})["status"],"STALE_JOB_REVISION")
    self.assertEqual(bw.handle({**req,"payload":{"expected_job_revision":True,"reason_code":"REVISION_MISMATCH"}})["status"],"INVALID_EXPECTED_REVISION")
    self.assertEqual(bw.handle({**req,"payload":{"expected_job_revision":431,"reason_code":"ARBITRARY"}})["status"],"INVALID_REASON_CODE")
    with w.job_lock(job):
     self.assertEqual(bw.handle(req)["status"],"JOB_BUSY")
    w.jsonwrite(p/"edit_plan.json",{"fixture":True})
    self.assertEqual(bw.handle(req)["status"],"NOT_REJECTABLE_ARTIFACT")
    (p/"edit_plan.json").unlink()
    self.assertEqual(w.state(job)["state"],"WAITING_EDIT_PLAN")
    for count in (2,3,4,5):
     w.jsonwrite(p/"production_package.json",{"config_revision":3,"sources":[{"source_id":str(i)} for i in range(count)]})
     self.assertEqual(bw.handle(req)["status"],"REVISION_MISMATCH_NOT_PRESENT")
     self.assertEqual(w.latest_job_revision(job)["job_revision"],431)
    w.jsonwrite(p/"production_package.json",{"config_revision":3})
    self.assertEqual(bw.handle(req)["status"],"REVISION_MISMATCH_UNVERIFIED")
    w.jsonwrite(p/"production_package.json",{"config_revision":2,"sources":[{"source_id":"one"}]})
    self.assertEqual(w.digest(p/"production_package.json"),old_hash)
    out=bw.handle(req)
    self.assertEqual(out["status"],"JOB_REJECTED")
    self.assertEqual(out["previous_revision"],431)
    self.assertEqual(out["rejected_revision"],432)
    r=w.state(job)
    self.assertEqual(r["state"],"BLOCKED_RUNTIME")
    self.assertEqual(r["reason"],"JOB_REJECTED:REVISION_MISMATCH")
    self.assertIsNone(r["deadline"])
    self.assertIsNone(r["wake_at"])
    self.assertEqual(w.digest(p/"production_package.json"),old_hash)
    self.assertTrue((p/"analysis-receipt.json").is_file())
    self.assertEqual(orchestrator.decide(r["state"],r["reason"],1,0,r["retry_stage"])["action"],"escalate_to_operator")
    self.assertEqual(bw.handle(req)["status"],"STALE_JOB_REVISION")
    self.assertEqual(w.manual_retry(job)["state"],"WAITING_EDIT_PLAN")
    w.move(job,"RENDERING",source="WAITING_EDIT_PLAN")
    request={**req,"payload":{"expected_job_revision":w.latest_job_revision(job)["job_revision"],"reason_code":"REVISION_MISMATCH"}}
    self.assertEqual(bw.handle(request)["status"],"NOT_REJECTABLE_STATE")
if __name__=="__main__":unittest.main()
