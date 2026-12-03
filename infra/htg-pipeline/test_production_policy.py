"""General policy regressions; isolated temp stores, no live job or YouTube."""
import pathlib,sqlite3,tempfile,time,unittest
from unittest.mock import patch
import contract
import package_builder as pb
import workflow as w
import asset_warehouse as aw

class ProductionPolicyTests(unittest.TestCase):
 def test_old_and_new_retention(self):
  new={"config_revision":2}
  for kept in (20,30,40):contract.check_usage(kept,100,"src",new)
  for kept in (19,41):
   with self.assertRaises(contract.Blocked):contract.check_usage(kept,100,"src",new)
  contract.check_usage(10,100,"legacy",{"config_revision":1})
 def test_warehouse_capacity_short(self):
  with self.assertRaises(pb.SourceDeficit) as e:pb.plan_timing([600,600])
  self.assertEqual(e.exception.detail["missing_raw_seconds"],120)
  self.assertEqual(e.exception.detail["minimum_additional_original_seconds"],300)
 def test_viable_budget(self):
  for durations in ([750,750],[1100,1100],[900,1200,1500],[2000,2000,2000]):
   out=pb.plan_timing(durations)
   self.assertGreaterEqual(out["total_programme"],1200)
   self.assertLessEqual(out["total_programme"],1500)
   self.assertGreaterEqual(out["raw_share"],.50)
   self.assertLessEqual(out["raw_share"],.85)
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
if __name__=="__main__":unittest.main()
