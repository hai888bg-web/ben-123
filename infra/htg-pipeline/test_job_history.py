import pathlib,sqlite3,tempfile,time,unittest
from unittest.mock import patch
import workflow as w
import job_history as h

class HistoryTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
  root=pathlib.Path(self.tmp.name);db=root/"jobs.sqlite";jobs=root/"jobs";jobs.mkdir();bridge=root/"bridge";bridge.mkdir()
  self.root=root;self.scope="a"*64;self.other="b"*64;self.clock=time.time()
  for name,value in (("ROOT",root),("DB",db),("JOBS",jobs),("BRIDGE",bridge)):
   p=patch.object(w,name,value);p.start();self.addCleanup(p.stop)
  with sqlite3.connect(db) as c:
   c.executescript("""CREATE TABLE jobs(id TEXT PRIMARY KEY,scope TEXT,slot TEXT,mode TEXT,version TEXT,state TEXT,reason TEXT,attempt INTEGER,retry_stage TEXT,wake_at REAL,heartbeat REAL,deadline REAL,created REAL,updated REAL);
   CREATE TABLE events(seq INTEGER PRIMARY KEY,job TEXT,at REAL,old_state TEXT,new_state TEXT,reason TEXT,artifact_sha256 TEXT);""")
 def job(self,n,state,age,scope=None):
  job="htg-"+str(n)*32;ts=self.clock-age
  with w.db() as c:
   c.execute("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",(job,scope or self.scope,"slot-"+str(n),"preview","fixture",state,"fixture_reason",0,None,None,ts,None,ts,ts))
   c.execute("INSERT INTO events(job,at,new_state,reason) VALUES(?,?,?,?)",(job,ts,state,"fixture_reason"))
  p=w.safe_job(job);p.mkdir();(p/"evidence.txt").write_text("preserve")
  return job
 def test_gc_archives_after_24h_no_deletion_and_idempotent(self):
  old=self.job(1,"BLOCKED_TIMEOUT",86401);new=self.job(2,"BLOCKED_QC",86399);active=self.job(3,"RESEARCHING",99999)
  foreign=self.job(4,"BLOCKED_RUNTIME",86401,self.other);uncertain=self.job(5,"BLOCKED_UPLOAD_UNCERTAIN",99999)
  h.initialize()
  results=h.collect(self.clock)
  self.assertEqual({x["job_id"] for x in results},{old,foreign})
  self.assertEqual(h.collect(self.clock),[])
  for job,state in ((old,"ARCHIVED"),(new,"BLOCKED_QC"),(active,"RESEARCHING"),(uncertain,"BLOCKED_UPLOAD_UNCERTAIN")):
   self.assertEqual(w.state(job)["state"],state)
   self.assertTrue((w.safe_job(job)/"evidence.txt").exists())
  self.assertTrue(all(x["job_id"]!=foreign for x in h.history(self.scope)))
  self.assertEqual([x["state"] for x in h.history(self.scope) if x["job_id"]==old],["ARCHIVED","BLOCKED_TIMEOUT"])
  with self.assertRaises(ValueError):w.manual_retry(old)
 def test_cancel_fences_only_matching_worker_task_and_stale_revision(self):
  a=self.job(1,"RENDERING",30);b=self.job(2,"RENDERING",30)
  tasks=w.BRIDGE/"worker-v1/tasks"
  for i,job in enumerate((a,b),1):
   d=tasks/(str(i)*64);d.mkdir(parents=True);w.jsonwrite(d/"request.json",{"jobId":job,"scope":self.scope})
  h.initialize();rev=w.latest_job_revision(a)["job_revision"]
  with self.assertRaisesRegex(ValueError,"DENIED"):h.retire(a,self.other,rev)
  with self.assertRaisesRegex(ValueError,"STALE_JOB_REVISION"):h.retire(a,self.scope,rev+1)
  self.assertFalse((tasks/("1"*64)/"consumed").exists())
  result=h.retire(a,self.scope,rev)
  self.assertEqual(result["status"],"CANCELLED")
  self.assertTrue((tasks/("1"*64)/"consumed").exists())
  self.assertTrue((tasks/("1"*64)/"request.json").exists())
  self.assertFalse((tasks/("2"*64)/"consumed").exists())
  self.assertEqual(w.state(b)["state"],"RENDERING")
  self.assertEqual(w.execute(a)["state"],"CANCELLED")
 def test_cancel_never_claims_external_upload_reversed(self):
  job=self.job(1,"BLOCKED_QC",99999)
  (w.safe_job(job)/"duy-queue-receipt.json").write_text("{}")
  h.initialize()
  with self.assertRaisesRegex(ValueError,"PUBLISH_RECONCILIATION_REQUIRED"):
   h.retire(job,self.scope,w.latest_job_revision(job)["job_revision"])
  self.assertEqual(h.collect(self.clock),[])
  self.assertEqual(w.state(job)["state"],"BLOCKED_QC")
if __name__=="__main__":unittest.main()
