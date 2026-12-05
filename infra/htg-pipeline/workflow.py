#!/usr/bin/env python3
"""Private HT-GROUP v3 production state machine. Artifact evidence, not chat, drives transitions."""
import argparse, contextlib, datetime, fcntl, hashlib, json, os, pathlib, re, shutil, signal, sqlite3, subprocess, tempfile, threading, time, urllib.error, urllib.request
ROOT=pathlib.Path(os.environ.get("HTG_PIPELINE_ROOT",str(pathlib.Path(__file__).resolve().parent))).resolve()
JOBS=ROOT/"jobs"
DB=ROOT/"jobs.sqlite"
RUNTIME=pathlib.Path(os.environ.get("HTG_RUNTIME_DIR",str(ROOT/"runtime"))).resolve()
BRIDGE=pathlib.Path(os.environ.get("HTG_BRIDGE_ROOT",str(ROOT/"bridge"))).resolve()
PYTHON=pathlib.Path(os.environ.get("HTG_WORKER_PYTHON",str(RUNTIME/"venv/bin/python")))
NARRATION_URL=os.environ.get("HTG_NARRATION_URL","http://127.0.0.1:17493").rstrip("/")
MANIFEST=pathlib.Path(os.environ.get("HTG_SKILL_MANIFEST",str(ROOT/"versions/manifest-v3.json")))
def _load_manifest():
 if MANIFEST.is_file():
  return json.loads(MANIFEST.read_text()),MANIFEST
 return {"version":"3.0.0","archive_sha256":""},MANIFEST
SKILL_MANIFEST,_MANIFEST_USED=_load_manifest()
VERSION=SKILL_MANIFEST["archive_sha256"]
ARCHIVE=pathlib.Path(os.environ.get("HTG_SKILL_ARCHIVE",str(_MANIFEST_USED.parent/("bodycam-v"+SKILL_MANIFEST["version"]+".zip"))))
TIMEOUT={"RESEARCHING":600,"ANALYZING":7200,"WAITING_EDIT_PLAN":1200,"RENDERING":10800,"QC":1200,"WAITING_THUMBNAIL":1200,"UPLOADING":3600}
RETRY_DELAYS=(30,30,30,30,30)
WORKER_CLAIM_GRACE_SECONDS=150.0
WORKER_STALE_LEASE_SECONDS=90.0
TERMINAL={
 "BLOCKED_RIGHTS",
 "BLOCKED_RUNTIME",
 "BLOCKED_ASSET",
 "BLOCKED_QC",
 "BLOCKED_TIMEOUT",
 "BLOCKED_UPLOAD_UNCERTAIN",
 "PUBLISHED",
 "PREVIEW_READY",
 "FAILED",
 "MISSED",
 "ARCHIVED",
 "CANCELLED",
}
TRANSITIONS={
 "QUEUED":{"RESEARCHING","BLOCKED_ASSET","BLOCKED_RIGHTS","BLOCKED_RUNTIME"},
 "RESEARCHING":{"ASSET_READY","BLOCKED_ASSET","BLOCKED_RIGHTS","RETRY_WAIT","BLOCKED_TIMEOUT","BLOCKED_RUNTIME"},
 "ASSET_READY":{"ANALYZING","BLOCKED_RUNTIME","BLOCKED_ASSET","BLOCKED_RIGHTS"},
 "ANALYZING":{"WAITING_EDIT_PLAN","RETRY_WAIT","BLOCKED_RUNTIME","BLOCKED_ASSET","BLOCKED_TIMEOUT"},
 "WAITING_EDIT_PLAN":{"RENDERING","RESEARCHING","BLOCKED_QC","BLOCKED_RUNTIME","BLOCKED_ASSET","RETRY_WAIT","BLOCKED_TIMEOUT"},
 "RENDERING":{"QC","RETRY_WAIT","WAITING_EDIT_PLAN","BLOCKED_RUNTIME","BLOCKED_QC","BLOCKED_TIMEOUT"},
 "QC":{"WAITING_THUMBNAIL","READY_FOR_PUBLISH","PREVIEW_READY","BLOCKED_QC","BLOCKED_TIMEOUT","WAITING_EDIT_PLAN","RESEARCHING"},
 "WAITING_THUMBNAIL":{"READY_FOR_PUBLISH","PREVIEW_READY","BLOCKED_QC","BLOCKED_TIMEOUT"},
 "READY_FOR_PUBLISH":{"UPLOADING","RETRY_WAIT","BLOCKED_RUNTIME","BLOCKED_QC","BLOCKED_TIMEOUT","MISSED"},
 "UPLOADING":{"UPLOADED_UNLISTED","RETRY_WAIT","BLOCKED_UPLOAD_UNCERTAIN","BLOCKED_RUNTIME","BLOCKED_TIMEOUT","MISSED"},
 "UPLOADED_UNLISTED":{"PUBLISHED","BLOCKED_UPLOAD_UNCERTAIN","MISSED"},
 "RETRY_WAIT":{"RESEARCHING","ANALYZING","WAITING_EDIT_PLAN","RENDERING","QC","READY_FOR_PUBLISH","UPLOADING","BLOCKED_TIMEOUT"},
 "BLOCKED_TIMEOUT":{"RESEARCHING","ANALYZING","WAITING_EDIT_PLAN","RENDERING","QC","READY_FOR_PUBLISH","RETRY_WAIT"},
 "BLOCKED_RUNTIME":{"RESEARCHING","ANALYZING","WAITING_EDIT_PLAN","RENDERING","QC","READY_FOR_PUBLISH","RETRY_WAIT"},
 "BLOCKED_ASSET":{"RESEARCHING","ANALYZING","WAITING_EDIT_PLAN","RENDERING","QC","READY_FOR_PUBLISH","RETRY_WAIT"},
 "BLOCKED_RIGHTS":{"RESEARCHING","ANALYZING","WAITING_EDIT_PLAN","RENDERING","QC","READY_FOR_PUBLISH","RETRY_WAIT"},
 "BLOCKED_QC":{"RESEARCHING","ANALYZING","WAITING_EDIT_PLAN","RENDERING","QC","READY_FOR_PUBLISH","RETRY_WAIT"},
}
RETRYABLE_BLOCKED_STATES=(
 "BLOCKED_TIMEOUT",
 "BLOCKED_RUNTIME",
 "BLOCKED_ASSET",
 "BLOCKED_RIGHTS",
 "BLOCKED_QC",
)
# Trạng thái worker phải tự nhặt. QUEUED nằm trong danh sách này vì init() chỉ ghi
# dòng QUEUED rồi đứng im: ai tạo job mà quên đẩy sang RESEARCHING thì job chết
# trong hàng đợi, không log, không lỗi. Worker tự nhận thay vì trông vào người gọi.
RUNNABLE_STATES=("QUEUED","RESEARCHING","ASSET_READY","ANALYZING","WAITING_EDIT_PLAN","RENDERING","RETRY_WAIT","QC","WAITING_THUMBNAIL","READY_FOR_PUBLISH","UPLOADING","UPLOADED_UNLISTED")
# A rejected plan is rework for Huy, not a dead job. These codes name a plan rule the
# renderer refused, so the job goes back for an edit instead of stopping in BLOCKED_QC.
PLAN_FAILURE_CODES=("UNVERIFIED_CUT_BOUNDARY","UNLICENSED_RUN","KEPT_TOO_","UNDER_RETENTION","SOURCE_CLIP_TOO_SHORT","BED_","COMMENTARY_","EVIDENCE_REFS","OPENER_","OUTRO_","FINAL_DURATION","PROGRAMME_","PLAN_","OVERLAY_DISABLED","NARRATION_")
PLAN_ATTEMPT_LIMIT=6
ID=re.compile(r"[a-zA-Z0-9_-]{1,100}\Z")
RUNTIME_BLOCK_CODES={
 "WORKER_UNAVAILABLE",
 "WORKER_DISCONNECTED",
 "WORKER_DISPATCH_UNAVAILABLE",
 "WORKER_RELEASE_NOT_READY",
 "WORKER_RELEASE_OUTDATED",
 "WORKER_SPOOL_STORAGE_LOW",
 "WORKER_INPUT_TOO_LARGE",
 "SKILL_VERSION_MISMATCH",
}
NON_RETRYABLE_CODES={
 "INVALID_ASSET_REGISTRY",
 "INVALID_PRIVATE_ASSET_REGISTRY",
 "HASH_MISMATCH",
 "ANALYSIS_CHANGED",
 "BAD_RENDER_MANIFEST",
 "NO_ANALYSIS_MANIFEST",
 "NO_VIDEO_OR_MANIFEST",
 "REMOTE_RENDER_MANIFEST_MISMATCH",
 "ANALYSIS_PACKAGE_HASH_MISMATCH",
 "ANALYSIS_SOURCE_SET_MISMATCH",
 "ANALYSIS_FILE_HASH_MISMATCH",
 "ANALYSIS_EVIDENCE_MISSING",
 "ANALYSIS_ALREADY_EXISTS",
 "OUTPUT_ALREADY_EXISTS",
 "MISSING_REMOTE_ANALYSIS",
 "UNSAFE_WORKER_RESULT",
 "WORKER_RESULT_HASH_MISMATCH",
 "INVALID_WORKER_RESULT",
 "INCOMPLETE_WORKER_DISPATCH",
 "INVALID_MEDIA_FILE",
 "UNSAFE_PATH",
 "DUPLICATE_VIDEO_STOP",
 "AMBIGUOUS_UPLOAD_STOP",
 "VOICE_NOT_GRANTED",
}
_TENANT_LOCKS={}
_TENANT_LOCKS_GUARD=threading.Lock()
_QC_THREADS={}
_QC_GUARD=threading.Lock()
_STAGE_THREADS={}
_STAGE_GUARD=threading.Lock()
MAX_STAGE_THREADS=4
def digest(p):
 h=hashlib.sha256()
 with open(p,"rb") as f:
  for b in iter(lambda:f.read(1048576),b""):h.update(b)
 return h.hexdigest()
def now():return time.time()
def jsonwrite(path,x):
 path=pathlib.Path(path)
 path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
 fd,tmp_name=tempfile.mkstemp(prefix="."+path.name+".",suffix=".tmp",dir=str(path.parent))
 tmp=pathlib.Path(tmp_name)
 try:
  with os.fdopen(fd,"w",encoding="utf-8") as f:
   json.dump(x,f,ensure_ascii=False,indent=2)
   f.flush()
   os.fsync(f.fileno())
  os.chmod(tmp,0o600)
  os.replace(tmp,path)
 except BaseException:
  try:tmp.unlink()
  except OSError:pass
  raise
@contextlib.contextmanager
def tenant_lock(scope):
 if not isinstance(scope,str) or len(scope)!=64 or not re.fullmatch("[0-9a-f]+",scope):
  raise ValueError("BAD_SCOPE")
 tdir=ROOT/"tenants"/scope
 tdir.mkdir(mode=0o700,parents=True,exist_ok=True)
 with _TENANT_LOCKS_GUARD:
  entry=_TENANT_LOCKS.get(scope)
  if entry is None:
   entry={"rlock":threading.RLock(),"depth":0,"file":None}
   _TENANT_LOCKS[scope]=entry
 with entry["rlock"]:
  if entry["depth"]==0:
   f=(tdir/".warehouse.lock").open("a")
   try:fcntl.flock(f,fcntl.LOCK_EX)
   except BaseException:f.close();raise
   entry["file"]=f
  entry["depth"]+=1
  try:
   yield entry["file"]
  finally:
   entry["depth"]-=1
   if entry["depth"]==0:
    f=entry["file"];entry["file"]=None
    try:fcntl.flock(f,fcntl.LOCK_UN)
    finally:f.close()
HASH_LOCKED={"production_package.json","admission.json","edit_plan.json","analysis_manifest.json","trusted-qc.json"}
def read(p):
 """Đọc JSON; hỏng thì tự sửa, trừ tệp bị khoá hash.

 Tệp bằng chứng (gói dựng, admission, kế hoạch cắt, manifest phân tích, chứng thư QC)
 phải đọc NGHIÊM: sửa nội dung là bỏ qua kiểm tra toàn vẹn, trái LỆNH 07.1 mục 3.
 """
 path=pathlib.Path(p);text=path.read_text()
 try:return json.loads(text)
 except json.JSONDecodeError as error:
  if path.name in HASH_LOCKED:raise error
  try:import self_repair
  except ImportError:raise error
  value,repairs=self_repair.repair_json(text)
  print("JSON_REPAIRED",str(path),"; ".join(repairs),flush=True)
  return value
def safe_job(job):
 if not ID.fullmatch(job):raise ValueError("INVALID_JOB_ID")
 path=JOBS/job
 if path.is_symlink() or path.resolve().parent!=JOBS.resolve():raise ValueError("INVALID_JOB_DIR")
 return path
@contextlib.contextmanager
def db():
 uri=pathlib.Path(DB).absolute().as_uri()+"?mode=rw"
 with contextlib.closing(sqlite3.connect(uri,uri=True,timeout=10)) as con, con:
  con.row_factory=sqlite3.Row
  con.execute("SELECT id,scope,slot,mode,version,state,reason,attempt,retry_stage,wake_at,heartbeat,deadline,created,updated FROM jobs LIMIT 0")
  con.execute("SELECT seq,job,at,old_state,new_state,reason,artifact_sha256 FROM events LIMIT 0")
  yield con
def row(con,job):
 r=con.execute("SELECT * FROM jobs WHERE id=?",(job,)).fetchone()
 if not r:raise ValueError("JOB_NOT_FOUND")
 return dict(r)
def state(job):
 with db() as con:return row(con,job)
def policy_revision(job):
 p=safe_job(job)/"workflow-policy.json"
 if not p.is_file():return 2
 doc=read(p)
 if doc.get("revision")!=3:raise ValueError("INVALID_WORKFLOW_POLICY")
 return 3
def stage_deadline(job,target,t):
 if target=="RESEARCHING" and policy_revision(job)>=3:return t+12*3600
 return t+TIMEOUT[target] if target in TIMEOUT else None
def latest_job_revision(job):
 """Query DB directly for the latest job_id, scope, state, and event revision."""
 with db() as con:
  r=con.execute(
   "SELECT jobs.id AS job_id, jobs.scope, jobs.state, (SELECT MAX(seq) FROM events WHERE events.job=jobs.id) AS job_revision FROM jobs WHERE id=?",
   (job,),
  ).fetchone()
  if not r:raise ValueError("JOB_NOT_FOUND")
  return dict(r)
def move(job,target,reason=None,artifact=None,source=None,reset_attempt=False):
 with db() as con:
  con.execute("BEGIN IMMEDIATE");r=row(con,job);old=r["state"]
  if source is not None and old!=source:raise ValueError("STALE_STATE")
  if target not in TRANSITIONS.get(old,set()):raise ValueError(f"INVALID_TRANSITION:{old}:{target}")
  t=now();con.execute("UPDATE jobs SET state=?,reason=?,updated=?,heartbeat=?,deadline=?,attempt=CASE WHEN ? THEN 0 ELSE attempt END WHERE id=?",(target,reason,t,t,stage_deadline(job,target,t),reset_attempt,job))
  con.execute("INSERT INTO events(job,at,old_state,new_state,reason,artifact_sha256) VALUES(?,?,?,?,?,?)",(job,t,old,target,reason,artifact))
  return row(con,job)
WORKER_BLOCKED=re.compile(r"Blocked: (\S+)")
def plan_code(reason):
 return any(code in str(reason) for code in PLAN_FAILURE_CODES)
def worker_reason(log):
 """The renderer is a child process: a plan rejection survives only in its own log."""
 try:tail=log.read_bytes()[-65536:].decode("utf8","replace")
 except OSError:return ""
 found=WORKER_BLOCKED.findall(tail)
 return found[-1] if found else ""
def failure_reason(error,log):
 if isinstance(error,RuntimeError) and (str(error).startswith("WORKER_EXIT_") or str(error).startswith("MEDIA_PROCESS_EXIT_") or str(error)=="REMOTE_MEDIA_FAILED"):
  return worker_reason(log) or str(error)
 return str(error)
def _render_failure_reason(error,p,stage,attempt):
 for log in (p/f"render-{stage}.log",p/f"render-{stage.lower()}.log",p/f"render-{attempt}.log",p/"stage.log"):
  found=worker_reason(log)
  if found:return found
 return failure_reason(error,p/f"render-{attempt}.log")
def _is_recoverable_runtime_error(error):
 if isinstance(error,(TimeoutError,ConnectionError,urllib.error.URLError)):
  return True
 msg=str(error)
 if msg in NON_RETRYABLE_CODES or msg in RUNTIME_BLOCK_CODES:
  return False
 if msg=="WORKER_EXIT_75" or msg.startswith("MEDIA_PROCESS_EXIT_75") or msg=="TEMPORARY_RUNTIME_FAILURE":
  return True
 return False
def plan_hint(reason):
 try:
  import bridge_worker
  return bridge_worker.rejection_hint(reason)
 except Exception:return reason
def plan_attempts(job):
 try:return max(0,int(read(safe_job(job)/"plan-attempts.json").get("attempts") or 0))
 except (OSError,ValueError,TypeError,AttributeError):return 0
def reject_plan(job,stage,reason,attempt=None):
 rejection={"reason":reason,"stage":stage,"attempt":plan_attempts(job) if attempt is None else attempt,"at":now(),"hint":plan_hint(reason)}
 jsonwrite(safe_job(job)/"plan-rejection.json",rejection)
 return rejection
def replan(job,stage,reason):
 """Hand a rejected plan back to the planner instead of killing the job."""
 p=safe_job(job);attempt=plan_attempts(job)+1
 jsonwrite(p/"plan-attempts.json",{"attempts":attempt,"stage":stage,"reason":reason,"updated":now()})
 reject_plan(job,stage,reason,attempt)
 try:
  # The bridge refuses a second plan while edit_plan.json exists; keep the rejected
  # plan as evidence under a new name so the slot accepts the corrected one.
  plan=p/"edit_plan.json"
  if plan.is_file() and not plan.is_symlink():os.replace(plan,p/("edit-plan-rejected-"+str(attempt)+".json"))
 except OSError:pass
 if attempt>PLAN_ATTEMPT_LIMIT:return move(job,"BLOCKED_QC","ESCALATED_AFTER_"+str(PLAN_ATTEMPT_LIMIT)+"_ATTEMPTS:"+reason,source=stage)
 return move(job,"WAITING_EDIT_PLAN",reason,source=stage)
def return_for_source_topup(job,detail,replace_invalid_package=False):
 """Called with job_lock, from WAITING_EDIT_PLAN only; preserve all admitted evidence.
 Never mutate a committed package. Next Trang handoff uses the same job and fresh
 admission, with at least one new independently verified source from its warehouse.
 """
 p=safe_job(job);r=state(job)
 if r["state"]!="WAITING_EDIT_PLAN" or ((p/"edit_plan.json").exists() and not replace_invalid_package):
  raise ValueError("STALE_TOPUP_STATE")
 parents=p/"source-topups"
 if parents.is_symlink():raise ValueError("UNSAFE_TOPUP_PATH")
 count=sum(1 for x in parents.iterdir() if x.is_dir()) if parents.exists() else 0
 detail=dict(detail,topup_number=count+1)
 if count>=3:
  jsonwrite(p/"source-deficit.json",detail)
  move(job,"BLOCKED_ASSET","SOURCE_TOPUP_LIMIT",source=r["state"])
  return {"status":"BLOCKED_ASSET",**detail,"reason":"SOURCE_TOPUP_LIMIT"}
 box=parents/(str(count+1)+"-"+str(time.time_ns()));box.mkdir(parents=True,mode=0o700)
 names=["production_package.json","candidate-package.json","admission.json","assets",
        "analysis-receipt.json","plan-shortage.json","source-deficit.json","plan-rejection.json","plan-attempts.json","plan-warnings.json"]
 names.extend(x.name for x in p.glob("analysis-*") if x.is_dir())
 if replace_invalid_package:
  # Preserve every rejected plan/output and its receipts; no stale artifact may
  # be mistaken for the newly admitted package. Job must be waiting, not rendering.
  names.extend(["edit_plan.json","render-receipt.json","trusted-qc.json","qc-report.json","thumbnail-final.json","thumbnail-ai.jpg","thumbnail-error.json"])
  for pattern in ("edit-plan-rejected-*.json","render-*","final-*.mp4","analysis-*.log"):
   names.extend(x.name for x in p.glob(pattern))
 moved=[]
 try:
  for name in dict.fromkeys(names):
   src=p/name
   if src.is_symlink():raise ValueError("UNSAFE_TOPUP_ARTIFACT")
   if src.exists():os.replace(src,box/name);moved.append(name)
  jsonwrite(p/"source-deficit.json",detail)
  move(job,"RESEARCHING","SOURCE_PACKAGE_POLICY_RESELECT" if replace_invalid_package else "NEED_MORE_SOURCES",source="WAITING_EDIT_PLAN",reset_attempt=True)
  _release_job_case_usage(r["scope"],job)
 except Exception:
  (p/"source-deficit.json").unlink(missing_ok=True)
  for name in reversed(moved):os.replace(box/name,p/name)
  box.rmdir()
  raise
 if replace_invalid_package:_release_job_case_usage(r["scope"],job)
 return {"status":"NEED_MORE_SOURCES","state":"RESEARCHING",**detail,
         "hint":"Trang: use warehouse_candidates and add new verified source(s), same job; do not reuse an identical package."}

def require_production_access(scope):
 import publisher_bridge
 if not publisher_bridge.production_enabled(scope):raise ValueError("PRODUCTION_GATE_CLOSED")
def init(scope,slot,mode="preview"):
 if mode not in ("preview","production") or len(scope)!=64 or not re.fullmatch("[0-9a-f]+",scope):raise ValueError("BAD_SCOPE")
 if mode=="production":require_production_access(scope)
 job="htg-"+hashlib.sha256((scope+"|"+slot+"|"+mode).encode()).hexdigest()[:32]
 with db() as con:
  con.execute("BEGIN IMMEDIATE");t=now()
  safe_job(job).mkdir(mode=0o700,exist_ok=True)
  c=con.execute("INSERT OR IGNORE INTO jobs(id,scope,slot,mode,version,state,created,updated) VALUES(?,?,?,?,?,'QUEUED',?,?)",(job,scope,slot,mode,VERSION,t,t))
  if c.rowcount:
   jsonwrite(safe_job(job)/"workflow-policy.json",{"revision":3})
   con.execute("INSERT INTO events(job,at,new_state) VALUES(?,?,'QUEUED')",(job,t))
  return row(con,job)
class LeaseLost(RuntimeError):pass

def heartbeat(job,stage):
 with db() as con:
  t=now();c=con.execute("UPDATE jobs SET heartbeat=?,updated=? WHERE id=? AND state=?",(t,t,job,stage))
  if c.rowcount!=1:raise LeaseLost("LEASE_LOST")
def retry(job,stage,reason):
 with db() as con:
  con.execute("BEGIN IMMEDIATE");r=row(con,job)
  if r["state"]!=stage:raise ValueError("STALE_STATE")
  retryable=stage in {"RESEARCHING","ANALYZING","WAITING_EDIT_PLAN","RENDERING","READY_FOR_PUBLISH"}
  i=r["attempt"];t=now()
  if retryable and i<len(RETRY_DELAYS):
   target="RETRY_WAIT";wake=t+RETRY_DELAYS[i]
  else:target="BLOCKED_UPLOAD_UNCERTAIN" if stage=="UPLOADING" else "BLOCKED_TIMEOUT";wake=None
  if target not in TRANSITIONS[stage]:raise ValueError("NO_RETRY_POLICY")
  con.execute("UPDATE jobs SET state=?,reason=?,attempt=?,retry_stage=?,wake_at=?,deadline=NULL,updated=? WHERE id=?",(target,reason,i+1,stage,wake,t,job))
  con.execute("INSERT INTO events(job,at,old_state,new_state,reason) VALUES(?,?,?,?,?)",(job,t,stage,target,reason))
  return row(con,job)
def resume_stage_for_job(job):
 p=safe_job(job)
 if (p/"render-receipt.json").is_file() and not (p/"render-receipt.json").is_symlink():
  if (p/"trusted-qc.json").is_file() and not (p/"trusted-qc.json").is_symlink() and (p/"duy-queue-receipt.json").is_file() and not (p/"duy-queue-receipt.json").is_symlink():
   return "READY_FOR_PUBLISH"
  return "QC"
 if (p/"edit_plan.json").is_file() and not (p/"edit_plan.json").is_symlink():
  return "RENDERING"
 if (p/"analysis-receipt.json").is_file() and not (p/"analysis-receipt.json").is_symlink():
  return "WAITING_EDIT_PLAN"
 if (p/"admission.json").is_file() and not (p/"admission.json").is_symlink() and (p/"production_package.json").is_file() and not (p/"production_package.json").is_symlink():
  return "ANALYZING"
 return "RESEARCHING"
def _release_job_case_usage(scope,job):
 usage_path=ROOT/"tenants"/scope/"case-usage.json"
 with tenant_lock(scope):
  if not usage_path.is_file() or usage_path.is_symlink():return
  try:usage=read(usage_path)
  except (OSError,ValueError):return
  if not isinstance(usage,dict):return
  updated={cid:jid for cid,jid in usage.items() if jid!=job}
  if updated!=usage:jsonwrite(usage_path,updated)
def _archive_blocked_package_for_research(job,r):
 p=safe_job(job)
 parents=p/"source-topups"
 if parents.is_symlink():raise ValueError("UNSAFE_TOPUP_PATH")
 box=parents/("blocked-"+str(time.time_ns()))
 box.mkdir(parents=True,mode=0o700)
 names=["production_package.json","candidate-package.json","admission.json","assets",
        "analysis-receipt.json","plan-shortage.json","source-deficit.json","plan-rejection.json","plan-attempts.json","plan-warnings.json"]
 names.extend(x.name for x in p.glob("analysis-*") if x.is_dir())
 for name in dict.fromkeys(names):
  src=p/name
  if not src.is_symlink() and src.exists():
   os.replace(src,box/name)
 _release_job_case_usage(r["scope"],job)
def reject_job(job,scope,expected_revision,reason_code):
 """Hold an idle job atomically, never remove evidence or interrupt media/upload."""
 if type(expected_revision) is not int or expected_revision<1:raise ValueError("INVALID_EXPECTED_REVISION")
 if reason_code not in ("REVISION_MISMATCH","MISSING_EVIDENCE","INVALID_PACKAGE","OPERATOR_HOLD"):raise ValueError("INVALID_REASON_CODE")
 # Scope binding must also be rechecked inside the transaction.
 if state(job)["scope"]!=scope:raise ValueError("DENIED")
 with job_lock(job),db() as con:
  con.execute("BEGIN IMMEDIATE")
  r=row(con,job);old=r["state"]
  if r["scope"]!=scope:raise ValueError("DENIED")
  rev=con.execute("SELECT MAX(seq) FROM events WHERE job=?",(job,)).fetchone()[0]
  if rev!=expected_revision:raise ValueError("STALE_JOB_REVISION")
  p=safe_job(job)
  if old not in ("QUEUED","RESEARCHING","WAITING_EDIT_PLAN"):raise ValueError("NOT_REJECTABLE_STATE")
  if any((p/name).exists() for name in ("edit_plan.json","render-receipt.json","trusted-qc.json","duy-queue-receipt.json","duy-release-receipt.json")):raise ValueError("NOT_REJECTABLE_ARTIFACT")
  if old in ("QUEUED","RESEARCHING") and any((p/name).exists() for name in ("candidate-package.json","production_package.json","analysis-receipt.json")):raise ValueError("NOT_REJECTABLE_ARTIFACT")
  if reason_code=="REVISION_MISMATCH":
   # A stock shortage, an absent package or a stale prompt is not a revision mismatch.
   # Sỹ cannot hold a job based on chat; inspect the bound package under the job lock.
   from source_policy import count_ok
   package=p/"production_package.json"
   if not package.is_file() or package.is_symlink():raise ValueError("REVISION_MISMATCH_UNVERIFIED")
   try: sources=read(package).get("sources")
   except (OSError,ValueError,AttributeError):raise ValueError("REVISION_MISMATCH_UNVERIFIED") from None
   if not isinstance(sources,list) or any(not isinstance(item,dict) for item in sources):raise ValueError("REVISION_MISMATCH_UNVERIFIED")
   if count_ok(len(sources)):raise ValueError("REVISION_MISMATCH_NOT_PRESENT")
  t=now();reason="JOB_REJECTED:"+reason_code
  con.execute("UPDATE jobs SET state='BLOCKED_RUNTIME',reason=?,retry_stage=?,wake_at=NULL,deadline=NULL,heartbeat=?,updated=? WHERE id=?",(reason,old,t,t,job))
  event=con.execute("INSERT INTO events(job,at,old_state,new_state,reason) VALUES(?,?,?,?,?)",(job,t,old,"BLOCKED_RUNTIME",reason))
  return {"status":"JOB_REJECTED","job_id":job,"scope":scope,"state":"BLOCKED_RUNTIME","reason":reason,"previous_revision":rev,"rejected_revision":event.lastrowid,"job_revision":event.lastrowid}

def manual_retry(job,target_stage=None,reason="MANUAL_RETRY"):
 with job_lock(job):
  r=state(job);old=r["state"]
  if old not in RETRYABLE_BLOCKED_STATES:raise ValueError(f"NOT_RETRYABLE_STATE:{old}")
  p=safe_job(job)
  if old=="BLOCKED_ASSET" and (target_stage=="RESEARCHING" or (target_stage is None and (p/"production_package.json").is_file() and str(r.get("reason") or "").startswith(("MEDIA_PROCESS_EXIT_","WORKER_EXIT_","REMOTE_MEDIA_FAILED","SOURCE_")))):
   _archive_blocked_package_for_research(job,r)
   stage="RESEARCHING"
  elif old=="BLOCKED_QC" and r["mode"]=="production" and str(r.get("reason") or "").startswith("PRODUCTION_DURATION_TARGET_NOT_MET:"):
   # A rejected measured duration must not resume an obsolete publishing receipt.
   stage="QC"
  else:
   stage=target_stage or resume_stage_for_job(job)
  if stage not in TRANSITIONS.get(old,set()):raise ValueError(f"INVALID_RETRY_STAGE:{old}:{stage}")
  return move(job,stage,reason,source=old,reset_attempt=True)
@contextlib.contextmanager
def job_lock(job):
 p=safe_job(job)
 # Job do bộ điều hành tạo chỉ có dòng trong SQLite, chưa có thư mục: phải tạo trước
 # khi mở khoá, nếu không FileNotFoundError làm sập cả vòng điều khiển và worker
 # ngừng ghi nhịp tim (đã xảy ra 14:33:05–14:38:45, mù 339 giây).
 p.mkdir(mode=0o700,exist_ok=True)
 with (p/".worker.lock").open("a") as f:
  fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)
  yield f
def call(job,stage,args,lock,log,extra_env=None):
 deadline=now()+TIMEOUT[stage]
 heartbeat(job,stage)
 with log.open("ab") as f:
  proc=subprocess.Popen(args,stdout=f,stderr=f,stdin=subprocess.DEVNULL,start_new_session=True,pass_fds=(lock.fileno(),),env={**os.environ,**(extra_env or {})})
  try:
   while proc.poll() is None:
    heartbeat(job,stage)
    if now()>=deadline:raise TimeoutError(stage)
    time.sleep(5)
   if proc.returncode:raise RuntimeError("WORKER_EXIT_"+str(proc.returncode))
  except BaseException:
   if proc.poll() is None:
    try:os.killpg(proc.pid,signal.SIGTERM)
    except ProcessLookupError:pass
    try:proc.wait(timeout=15)
    except subprocess.TimeoutExpired:
     try:os.killpg(proc.pid,signal.SIGKILL)
     except ProcessLookupError:pass
     proc.wait()
   raise
def skill_verified():
 try:return bool(re.fullmatch(r"[0-9a-f]{64}",VERSION)) and digest(ARCHIVE)==VERSION
 except OSError:return False
def runtime_status():
 py=PYTHON
 deps=False
 if py.is_file():
  try:
   mods="PIL,rapidocr,faster_whisper,onnxruntime" if os.environ.get("HTG_REQUIRE_LOCAL_RENDER_DEPS")=="1" else "PIL"
   c=subprocess.run([str(py),"-c",f"import {mods}"],capture_output=True,timeout=180)
   deps=c.returncode==0
  except (OSError,subprocess.TimeoutExpired):deps=False
 asr=RUNTIME/"asr-model"
 model=asr.is_dir() and (asr/"model.bin").is_file() and (asr/"config.json").is_file()
 voice=bool(os.environ.get("VOICE_API_KEY") or os.environ.get("ELEVENLABS_API_KEY"))
 return dict(ffmpeg=bool(shutil.which("ffmpeg") and shutil.which("ffprobe")),python_deps=deps,asr_model=model,approved_narration_profile=voice,skill_verified=skill_verified())
def voice_granted(scope):
 try:
  import scope_registry
  scope_registry.get(BRIDGE,scope)
  p=ROOT/"tenants"/scope/"voice-grant.json"
  if not p.is_file() or p.is_symlink() or p.stat().st_mode&0o077:return False
  grant=read(p)
  return grant.get("scope")==scope and grant.get("authorized") is True and grant.get("provider") not in ("local",) and (grant.get("expires_at") is None or grant["expires_at"]>now())
 except (OSError,ValueError,KeyError,TypeError):return False
def narration_provider(scope):
 try:
  if not voice_granted(scope):return None
  grant=read(ROOT/"tenants"/scope/"voice-grant.json")
  provider=grant.get("provider","elevenlabs")
  return provider if provider in ("elevenlabs","voice_api") else None
 except (OSError,ValueError,TypeError):return None
def scoped_voice_status(scope,local_ready=False):
 provider=narration_provider(scope)
 if provider in ("elevenlabs","voice_api"):
  try:
   import elevenlabs_narration as el
   el.load(ROOT,scope)
   return True  # External Voice API configured; failures emit Yellow Alert without blocking.
  except Exception:return True  # Fail-open with Yellow Alert on Voice API errors.
 return False
def inspect_candidates(job,catalog):
 """Real source inspection. A catalog alone never authorizes a render."""
 with job_lock(job):
  # Worker có thể đã nhận job này trước (tick nhặt QUEUED). Đang ở RESEARCHING
  # nghĩa là việc đã xong, cứ soi tiếp thay vì báo STALE_STATE.
  try:move(job,"RESEARCHING",source="QUEUED")
  except ValueError:
   if state(job)["state"]!="RESEARCHING":raise
  data=read(catalog);found=[]
  for record in data["sources"]:
   p=(catalog.parent/record["file"]).resolve(strict=True)
   if p.parent!=(catalog.parent/"source-review").resolve() or p.is_symlink():raise ValueError("INVALID_CANDIDATE")
   h=digest(p)
   if h!=record["sha256"]:raise ValueError("HASH_MISMATCH")
   r=json.loads(subprocess.check_output(["ffprobe","-v","error","-show_entries","format=duration:stream=codec_type","-of","json",str(p)],timeout=45))
   found.append({"name":p.name,"sha256":h,"bytes":p.stat().st_size,"duration":float(r["format"]["duration"]),"streams":sorted({s["codec_type"] for s in r["streams"]})})
   heartbeat(job,"RESEARCHING")
  out=safe_job(job)/"candidate-evidence.json"
  jsonwrite(out,{"source_count":len(found),"media":found,"rights_verified":False,"catalog_sha256":digest(catalog),"runtime":runtime_status()})
  return move(job,"BLOCKED_RIGHTS","REAL_CANDIDATES_VERIFIED_NOT_ADMITTED",digest(out),source="RESEARCHING")
def verify_bundle(job):
 """Only read a package already committed to a private, trusted job directory."""
 p=safe_job(job);script=RUNTIME/"scripts";import sys
 sys.path.insert(0,str(script));from contract import validate_package
 package=p/"production_package.json";admission=p/"admission.json";assets=p/"assets"
 if not package.is_file() or not admission.is_file() or not assets.is_dir():raise ValueError("BLOCKED_ASSET")
 pkg=read(package);reg=read(admission)
 from source_policy import validate_sources
 validate_sources(pkg.get("sources"),revision=pkg.get("config_revision",2))
 # Trusted workspace files must not be writable by untrusted agents.
 if any(x.is_symlink() or x.stat().st_mode & 0o077 for x in (p,package,admission,assets)):raise ValueError("INVALID_PRIVATE_ASSET_REGISTRY")
 validate_package(pkg,reg,digest(package),assets)
 return digest(package)
def _worker_dispatch_module():
 import sys
 candidates=[]
 env_dir=os.environ.get("HTG_WORKER_DISPATCH_DIR","").strip()
 if env_dir:candidates.append(pathlib.Path(env_dir))
 candidates.extend([
  ROOT,
  ROOT/"infra/htg-pipeline",
  pathlib.Path("/app/infra/htg-pipeline"),
  *(parent/"infra/htg-pipeline" for parent in ROOT.parents),
 ])
 for folder in candidates:
  if (folder/"worker_dispatch.py").is_file():
   s=str(folder.resolve())
   if s not in sys.path:sys.path.insert(0,s)
   break
 try:
  import worker_dispatch
  return worker_dispatch
 except ImportError as e:
  raise RuntimeError("WORKER_DISPATCH_UNAVAILABLE") from e
def remote_dispatch(**kwargs):
 wd=_worker_dispatch_module()
 return wd.dispatch(BRIDGE,RUNTIME,**kwargs)
def _parse_ts(val):
 if val is None:return None
 if isinstance(val,(int,float)):
  v=float(val)
  return v/1000.0 if v>1e12 else v
 if isinstance(val,str):
  s=val.strip()
  if not s:return None
  if s.endswith("Z"):s=s[:-1]+"+00:00"
  try:return datetime.datetime.fromisoformat(s).timestamp()
  except ValueError:
   try:
    v=float(s)
    return v/1000.0 if v>1e12 else v
   except ValueError:return None
 return None
def _analysis_attempt(p,attempt):
 while (p/f"analysis-{attempt}").exists():attempt+=1
 return attempt
def _render_attempt(p,attempt):
 # An earlier attempt can still own this index after a replan resets the counter.
 while (p/f"final-{attempt}.mp4").exists() or (p/f"render-{attempt}").exists():attempt+=1
 return attempt
def _find_worker_task_dir(job_id,r,stage,attempt):
 if r["deadline"] is None:return None
 try:
  wd=_worker_dispatch_module();p=safe_job(job_id)
  rev=wd.release_revision(BRIDGE,RUNTIME)
  src=wd.checked_file(p/"production_package.json");adm=wd.checked_file(p/"admission.json")
  plan=wd.checked_file(p/"edit_plan.json") if stage=="RENDERING" else None
  tid=wd.compute_task_id(job_id,r["scope"],stage,attempt,r["deadline"],rev,digest(src),digest(adm),digest(plan) if plan else None)
  task_dir=BRIDGE/"worker-v1/tasks"/tid
  req=task_dir/"request.json"
  if not task_dir.is_symlink() and not req.is_symlink() and req.is_file():return task_dir
 except (OSError,ValueError,RuntimeError,KeyError,TypeError):return None
 return None
def _check_worker_lease(task_dir,now_ts=None):
 t=now() if now_ts is None else now_ts
 if (task_dir/"result.json").is_file():return "RESULT_READY",None
 req_file=task_dir/"request.json"
 if not req_file.is_file():return None,None
 try:req=read(req_file)
 except (OSError,ValueError):req={}
 created_at=_parse_ts(req.get("createdAt")) or req_file.stat().st_mtime
 lease_file=task_dir/"lease.json"
 if not lease_file.is_file():
  age=t-created_at
  return ("UNAVAILABLE",age) if age>WORKER_CLAIM_GRACE_SECONDS else ("UNCLAIMED_GRACE",age)
 try:lease=read(lease_file)
 except (OSError,ValueError):
  age=t-lease_file.stat().st_mtime
  return ("DISCONNECTED",age) if age>WORKER_STALE_LEASE_SECONDS else ("ACTIVE",age)
 if lease.get("status")=="COMPLETE":return "RESULT_READY",None
 renewed_at=_parse_ts(lease.get("renewedAt")) or lease_file.stat().st_mtime
 lease_until=_parse_ts(lease.get("leaseUntil"))
 age=t-renewed_at
 if age>WORKER_STALE_LEASE_SECONDS or (lease_until is not None and t>lease_until+WORKER_STALE_LEASE_SECONDS):
  return "DISCONNECTED",age
 return "ACTIVE",age
def _archive_rejected_candidate(p):
 cand=p/"candidate-package.json"
 if cand.is_file() and not cand.is_symlink():
  try:
   stamp=datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
   os.replace(cand,p/f"candidate-package-rejected-{stamp}.json")
  except OSError:pass
def execute(job):
 """Dispatch only real admitted files. No synthetic success, fallback or upload."""
 with job_lock(job) as lock:
  r=state(job);p=safe_job(job);stage=r["state"]
  if stage not in RUNNABLE_STATES:return r
  if r["mode"]=="production":require_production_access(r["scope"])
  if r["version"]!=VERSION or not skill_verified():raise RuntimeError("SKILL_VERSION_MISMATCH")
  if stage=="QUEUED":
   # QUEUED -> RESEARCHING là bước đầu duy nhất hợp lệ trong TRANSITIONS. Người gọi
   # (bridge_worker) vốn tự đẩy, còn bộ điều hành thì không; worker tự nhận để cả hai
   # đường tạo job đều chạy được. Thua tranh chấp thì đọc lại, không làm hỏng lượt kia.
   try:r=move(job,"RESEARCHING","WORKER_CLAIMED",source="QUEUED");stage=r["state"]
   except ValueError:r=state(job);stage=r["state"]
  if stage=="RETRY_WAIT":
   if (r["wake_at"] or 0)>now():return r
   target_stage=r["retry_stage"] or "RESEARCHING"
   if target_stage not in TRANSITIONS["RETRY_WAIT"]:target_stage="RESEARCHING"
   r=move(job,target_stage,"RETRY_RESUMED",source=stage);stage=r["state"]
  if stage=="WAITING_EDIT_PLAN" and (p/"production_package.json").is_file():
   from source_policy import validate_sources,SourcePolicyError
   pkg=read(p/"production_package.json")
   try:validate_sources(pkg.get("sources"),revision=pkg.get("config_revision",2))
   except SourcePolicyError as error:
    detail={**error.detail,"owner":"Trang","job_id":job,
            "previous_source_hashes":[x.get("file_sha256") for x in (pkg.get("sources") or []) if isinstance(x,dict) and x.get("file_sha256")]}
    return_for_source_topup(job,detail,replace_invalid_package=True)
    return state(job)
  if stage in ("QC","READY_FOR_PUBLISH") and (p/"production_package.json").is_file():
   from source_policy import validate_sources,SourcePolicyError
   try:
    pkg=read(p/"production_package.json");validate_sources(pkg.get("sources"),revision=pkg.get("config_revision",2))
   except SourcePolicyError as error:return move(job,"BLOCKED_QC",str(error),source=stage)
  if stage in ("QC","WAITING_THUMBNAIL","READY_FOR_PUBLISH","UPLOADING","UPLOADED_UNLISTED"):
   import publisher_bridge
   return publisher_bridge.process(job,stage)
  if stage=="RESEARCHING":
   if policy_revision(job)>=3 and not (p/"candidate-package.json").exists() and not (p/"production_package.json").exists():
    import parallel_pipeline
    parallel_pipeline.prepare(job)
   if (p/"candidate-package.json").is_file() and not (p/"admission.json").is_file():
    import asset_admission
    try:asset_admission.admit(job)
    except sqlite3.Error:raise
    except asset_admission.RightsBlocked as e:
     _archive_rejected_candidate(p)
     return move(job,"BLOCKED_RIGHTS",str(e),source=stage)
    except Exception as e:
     msg=str(e) or type(e).__name__
     upper=msg.upper()
     _archive_rejected_candidate(p)
     target="BLOCKED_RIGHTS" if ("RIGHTS" in upper or "YOUTUBE_TOS" in upper or "OPERATOR_DIRECTIVE" in upper) else "BLOCKED_ASSET"
     return move(job,target,f"ADMISSION_{msg}"[:300],source=stage)
   try:proof=verify_bundle(job)
   except (FileNotFoundError,ValueError) as e:
    if not (p/"production_package.json").is_file() or not (p/"admission.json").is_file():
     return retry(job,stage,"MISSING_PACKAGE_DEADLINE") if r["deadline"] and now()>r["deadline"] else r
    return move(job,"BLOCKED_ASSET",(str(e) or "INVALID_ASSET_REGISTRY")[:300],source=stage)
   r=move(job,"ASSET_READY",artifact=proof,source=stage,reset_attempt=True);stage=r["state"]
  if stage=="ASSET_READY":r=move(job,"ANALYZING",source=stage,reset_attempt=True);stage=r["state"]
  attempt=r["attempt"]
  try:
   if stage=="ANALYZING":
    verify_bundle(job)
    rec_path=p/"analysis-receipt.json"
    if rec_path.is_file() and not rec_path.is_symlink():
     try:
      rec=read(rec_path)
      adir=(p/rec["directory"]).resolve()
      man=adir/"analysis_manifest.json"
      if adir.parent==p.resolve() and man.is_file() and digest(man)==rec["manifest_sha256"]:
       if read(man).get("package_sha256")==digest(p/"production_package.json"):
        return move(job,"WAITING_EDIT_PLAN",artifact=rec["manifest_sha256"],source=stage,reset_attempt=True)
     except (OSError,ValueError,KeyError,TypeError):pass
    attempt=_analysis_attempt(p,r["attempt"])
    out=p/("analysis-"+str(attempt))
    if not remote_dispatch(jobdir=p,job=job,scope=r["scope"],stage=stage,attempt=attempt,deadline=r["deadline"],analysis=out):
     td=_find_worker_task_dir(job,r,stage,attempt)
     if td is not None:
      lstate,_=_check_worker_lease(td)
      if lstate=="UNAVAILABLE":return move(job,"BLOCKED_RUNTIME","WORKER_UNAVAILABLE",source=stage)
      if lstate=="DISCONNECTED":return move(job,"BLOCKED_RUNTIME","WORKER_DISCONNECTED",source=stage)
      if lstate=="UNCLAIMED_GRACE":heartbeat(job,stage);return state(job)
     heartbeat(job,stage);return state(job)
    m=out/"analysis_manifest.json"
    if not m.is_file():raise RuntimeError("NO_ANALYSIS_MANIFEST")
    jsonwrite(p/"analysis-receipt.json",{"directory":out.name,"manifest_sha256":digest(m)})
    return move(job,"WAITING_EDIT_PLAN",artifact=digest(m),source=stage,reset_attempt=True)
   if stage=="WAITING_EDIT_PLAN":
    if not (p/"edit_plan.json").is_file():
     return retry(job,stage,"EDIT_PLAN_TIMEOUT") if r["deadline"] and now()>r["deadline"] else r
    r=move(job,"RENDERING",source=stage,reset_attempt=True);stage=r["state"]
   if stage=="RENDERING":
    verify_bundle(job)
    a=read(p/"analysis-receipt.json");analysis=p/a["directory"]
    if digest(analysis/"analysis_manifest.json")!=a["manifest_sha256"]:raise ValueError("ANALYSIS_CHANGED")
    attempt=_render_attempt(p,r["attempt"])
    out=p/("final-"+str(attempt)+".mp4");work=p/("render-"+str(attempt))
    if not remote_dispatch(jobdir=p,job=job,scope=r["scope"],stage=stage,attempt=attempt,deadline=r["deadline"],analysis=analysis,output=out,work=work):
     td=_find_worker_task_dir(job,r,stage,attempt)
     if td is not None:
      lstate,_=_check_worker_lease(td)
      if lstate=="UNAVAILABLE":return move(job,"BLOCKED_RUNTIME","WORKER_UNAVAILABLE",source=stage)
      if lstate=="DISCONNECTED":return move(job,"BLOCKED_RUNTIME","WORKER_DISCONNECTED",source=stage)
      if lstate=="UNCLAIMED_GRACE":heartbeat(job,stage);return state(job)
     heartbeat(job,stage);return state(job)
    m=work/"edit_manifest.json"
    if not out.is_file() or not m.is_file():raise RuntimeError("NO_VIDEO_OR_MANIFEST")
    manifest=read(m)
    if manifest.get("status")!="AWAITING_QC" or manifest.get("artifact",{}).get("sha256")!=digest(out):raise RuntimeError("BAD_RENDER_MANIFEST")
    jsonwrite(p/"render-receipt.json",{"video":out.name,"manifest":str(m.relative_to(p)),"manifest_sha256":digest(m),"sha256":digest(out),"bytes":out.stat().st_size})
    return move(job,"QC",artifact=digest(out),source=stage,reset_attempt=True)
   return r
  except TimeoutError:return retry(job,stage,"TIMEOUT")
  except (LeaseLost,sqlite3.Error):raise
  except Exception as e:
   if _is_recoverable_runtime_error(e):
    code=str(e) if (str(e)=="WORKER_EXIT_75" or str(e).startswith("MEDIA_PROCESS_EXIT_75")) else "TEMPORARY_RUNTIME_FAILURE"
    return retry(job,stage,code[:300])
   if str(e) in RUNTIME_BLOCK_CODES:
    return move(job,"BLOCKED_RUNTIME",str(e)[:300],source=stage)
   if stage=="RENDERING":
    reason=_render_failure_reason(e,p,stage,attempt)
    if plan_code(reason):return replan(job,stage,reason)
    return move(job,"BLOCKED_QC",(reason or ("WORKER_FAILED" if isinstance(e,RuntimeError) else type(e).__name__))[:300],source=stage)
   if stage=="WAITING_EDIT_PLAN":
    # A bad submission is the planner's mistake: keep the slot open, record the refusal.
    reject_plan(job,stage,str(e) or type(e).__name__);return state(job)
   msg=str(e) if isinstance(e,(ValueError,RuntimeError)) and str(e) else type(e).__name__
   return move(job,"BLOCKED_ASSET",msg[:300],source=stage)
def watchdog():
 with db() as con:rows=[dict(x) for x in con.execute("SELECT id,scope,state,attempt,deadline,heartbeat,retry_stage,wake_at FROM jobs WHERE (deadline IS NOT NULL AND (deadline<? OR (state IN ('ANALYZING','RENDERING') AND heartbeat<?))) OR (state='RETRY_WAIT' AND wake_at<=?)",(now(),now()-90,now()))]
 for r in rows:
  try:
   with job_lock(r["id"]):
    current=state(r["id"])
    if current["state"]!=r["state"]:continue
    if r["state"]=="RETRY_WAIT":
     target_stage=current["retry_stage"] or "RESEARCHING"
     if target_stage not in TRANSITIONS["RETRY_WAIT"]:target_stage="RESEARCHING"
     if (current["wake_at"] or 0)<=now():
      move(r["id"],target_stage,"RETRY_RESUMED",source="RETRY_WAIT")
     continue
    # A submitted plan is queued for execution, not a planner timeout.
    if r["state"]=="WAITING_EDIT_PLAN" and (safe_job(r["id"])/"edit_plan.json").is_file():continue
    if current["state"] in ("ANALYZING","RENDERING") and current["deadline"] is not None and current["deadline"]>=now():
     attempt=current["attempt"]
     if current["state"]=="ANALYZING":attempt=_analysis_attempt(safe_job(r["id"]),attempt)
     elif current["state"]=="RENDERING":attempt=_render_attempt(safe_job(r["id"]),attempt)
     td=_find_worker_task_dir(r["id"],current,current["state"],attempt)
     if td is not None:
      lstate,_=_check_worker_lease(td)
      if lstate in ("UNCLAIMED_GRACE","RESULT_READY"):continue
      if lstate=="UNAVAILABLE":
       move(r["id"],"BLOCKED_RUNTIME","WORKER_UNAVAILABLE",source=current["state"]);continue
      if lstate=="DISCONNECTED":
       move(r["id"],"BLOCKED_RUNTIME","WORKER_DISCONNECTED",source=current["state"]);continue
      if lstate=="ACTIVE":
       heartbeat(r["id"],current["state"]);continue
    if current["deadline"] is None or (current["deadline"]>=now() and not (r["state"] in ("ANALYZING","RENDERING") and (current["heartbeat"] or 0)<now()-90)):continue
    if r["state"] in ("RESEARCHING","ANALYZING","WAITING_EDIT_PLAN","RENDERING","UPLOADING"):retry(r["id"],r["state"],"DEADLINE_EXPIRED")
    elif r["state"]=="QC":move(r["id"],"BLOCKED_TIMEOUT","QC_DEADLINE",source="QC")
    elif r["state"]=="WAITING_THUMBNAIL":move(r["id"],"BLOCKED_QC","THUMBNAIL_DEADLINE",source="WAITING_THUMBNAIL")
  except (BlockingIOError,ValueError,LeaseLost):continue
  except sqlite3.Error:raise
  except Exception as e:
   print("WATCHDOG_JOB_ERROR",r["id"],type(e).__name__,flush=True)
   continue
def _run_qc_async(job_id):
 try:
  execute(job_id)
 except BlockingIOError:
  pass
 except Exception as e:
  print("WORKER_ERROR",job_id,type(e).__name__,flush=True)
 finally:
  with _QC_GUARD:_QC_THREADS.pop(job_id,None)
def _run_stage_async(job_id):
 try:
  execute(job_id)
 except BlockingIOError:
  pass
 except Exception as e:
  print("WORKER_ERROR",job_id,type(e).__name__,flush=True)
 finally:
  with _STAGE_GUARD:_STAGE_THREADS.pop(job_id,None)
def tick():
 watchdog()
 with db() as con:
  marks=",".join("?"*len(RUNNABLE_STATES))
  rows=[dict(x) for x in con.execute("SELECT id,state,wake_at FROM jobs WHERE state IN (%s) ORDER BY created"%marks,RUNNABLE_STATES)]
 for r in rows:
  if r["state"]=="RETRY_WAIT" and (r["wake_at"] or 0)>now():continue
  try:
   if r["state"]=="QC":
    with _QC_GUARD:
     existing=_QC_THREADS.get(r["id"])
     if existing is not None and existing.is_alive():continue
     t=threading.Thread(target=_run_qc_async,args=(r["id"],),name=f"htg-qc-{r['id'][:12]}",daemon=True)
     _QC_THREADS[r["id"]]=t
     t.start()
   else:
    with _STAGE_GUARD:
     for k,th in list(_STAGE_THREADS.items()):
      if not th.is_alive():_STAGE_THREADS.pop(k,None)
     existing=_STAGE_THREADS.get(r["id"])
     if existing is not None and existing.is_alive():continue
     if len(_STAGE_THREADS)>=MAX_STAGE_THREADS:continue
     t=threading.Thread(target=_run_stage_async,args=(r["id"],),name=f"htg-stage-{r['id'][:12]}",daemon=True)
     _STAGE_THREADS[r["id"]]=t
     t.start()
  except (BlockingIOError,LeaseLost):continue
  except sqlite3.Error:raise
  except Exception as e:
   print("WORKER_ERROR",r["id"],type(e).__name__,flush=True)
def _control_tick(bridge_tick):
 import job_history
 errors=[]
 for phase,action in (("JOB_GC",job_history.maybe_collect),("WATCHDOG",watchdog),("BRIDGE",bridge_tick)):
  try:action()
  except Exception as e:
   errors.append(phase)
   print("CONTROL_"+phase+"_ERROR",type(e).__name__,flush=True)
   if isinstance(e,sqlite3.Error):break
 try:
  jsonwrite(ROOT/"worker-heartbeat.json",{"at":now(),"version":VERSION,"status":"DEGRADED" if errors else "ONLINE","control_errors":errors})
 except OSError as e:
  print("HEARTBEAT_WRITE_ERROR",type(e).__name__,flush=True)
def loop():
 # Control-plane remains responsive for other tenants during a long render.
 import bridge_worker
 import publisher_bridge
 tenant=publisher_bridge._tenant_access()
 if tenant.native_scoped_access():
  def refresh_native_access():
   _,_,sync=publisher_bridge._duy_imports()
   while True:
    try:sync.sync_native_desktop(BRIDGE)
    except Exception as e:print("NATIVE_DESKTOP_SYNC_FAILED",type(e).__name__,flush=True)
    time.sleep(15)
  threading.Thread(target=refresh_native_access,name="htg-native-grants",daemon=True).start()
 def control():
  while True:
   _control_tick(bridge_worker.tick)
   time.sleep(5)
 thread=threading.Thread(target=control,name="htg-control",daemon=True);thread.start()
 while True:
  try:
   if not thread.is_alive():raise RuntimeError("CONTROL_THREAD_STOPPED")
   tick()
  except Exception as e:print("EXECUTOR_ERROR",type(e).__name__,flush=True)
  import parallel_pipeline
  parallel_pipeline.WAKE.wait(5);parallel_pipeline.WAKE.clear()
OWNERS={
 "QUEUED":"Sỹ",
 "RESEARCHING":"Trang",
 "ASSET_READY":"Huy",
 "ANALYZING":"Huy",
 "WAITING_EDIT_PLAN":"Huy",
 "RENDERING":"Huy",
 "QC":"Sỹ",
 "WAITING_THUMBNAIL":"Trang",
 "READY_FOR_PUBLISH":"Duy",
 "UPLOADING":"Duy",
 "UPLOADED_UNLISTED":"Duy",
 "BLOCKED_RIGHTS":"Trang",
 "BLOCKED_RUNTIME":"Sỹ",
 "BLOCKED_ASSET":"Trang",
 "BLOCKED_QC":"Sỹ",
 "BLOCKED_TIMEOUT":"Sỹ",
 "BLOCKED_UPLOAD_UNCERTAIN":"Duy",
 "PUBLISHED":"Duy",
 "PREVIEW_READY":"Sỹ",
 "FAILED":"Sỹ",
 "MISSED":"Duy",
}
def _safe_json_read(path):
 try:
  return read(path) if path.is_file() else None
 except (OSError,ValueError,TypeError):
  return None
def _parse_detail(raw):
 if raw is None:return None
 if isinstance(raw,dict):return raw
 s=str(raw).strip()
 if not s:return None
 if s.startswith("{"):
  try:
   parsed=json.loads(s)
   if isinstance(parsed,dict):return parsed
  except ValueError:pass
 return s[:300]
def _duy_ledger_path(scope):
 try:
  import scope_registry, publisher_bridge
  uid=scope_registry.get(BRIDGE,scope)["userId"]
  _,_,tenant,sync,_=publisher_bridge.imports()
  p=tenant.state_for(uid,frozenset(sync.parse_owners()))/"ledger.sqlite"
  return p if p.is_file() else None
 except Exception:return None
def _case_usage_reverse(scope):
 if not scope:return {}
 try:
  usage=_safe_json_read(ROOT/"tenants"/scope/"case-usage.json")
  if isinstance(usage,dict):
   return {str(v):str(k) for k,v in usage.items() if isinstance(v,str)}
 except Exception:pass
 return {}
def production_evidence(path, qc_report):
 """Report measured outcome separately from technical QC; never infer success from chat."""
 from contract import programme_limits
 minimum,maximum=programme_limits(_safe_json_read(path/"production_package.json") or {})
 result={"render_verified":False,"duration_seconds":None,"minimum_seconds":minimum,
         "maximum_seconds":maximum,"missing_seconds":None,"production_target_met":None,
         "qc_decision":None,"status":"NOT_VERIFIED"}
 receipt=_safe_json_read(path/"render-receipt.json")
 trusted=_safe_json_read(path/"trusted-qc.json")
 if not isinstance(receipt,dict) or not isinstance(trusted,dict) or not isinstance(qc_report,dict):return result
 video=receipt.get("video")
 if not isinstance(video,str) or not re.fullmatch(r"final-[0-9]+\.mp4",video):return result
 try:
  artifact=path/video
  if artifact.is_symlink() or not artifact.is_file() or artifact.stat().st_size!=receipt.get("bytes"):return result
 except OSError:return result
 digest_value=receipt.get("sha256")
 if not isinstance(digest_value,str) or not re.fullmatch(r"[0-9a-f]{64}",digest_value):return result
 if trusted.get("artifact_sha256")!=digest_value or qc_report.get("artifact_sha256")!=digest_value:return result
 measurements=trusted.get("measurements")
 if not isinstance(measurements,dict):return result
 duration=measurements.get("duration_seconds")
 if isinstance(duration,bool) or not isinstance(duration,(int,float)) or not 0<duration<86400:return result
 result.update(render_verified=True,duration_seconds=round(duration,3),
   missing_seconds=round(max(0,minimum-duration),3),
   production_target_met=minimum<=duration<=maximum,
   qc_decision=trusted.get("decision"),
   status="TARGET_MET" if minimum<=duration<=maximum else "TARGET_SHORT" if duration<minimum else "TARGET_LONG")
 return result

def archived_jobs(scope):
 """Operator-owned tombstones; not runnable jobs and never another tenant's records."""
 if not isinstance(scope,str) or not re.fullmatch(r"[0-9a-f]{64}",scope):return []
 data=_safe_json_read(ROOT/"tenants"/scope/"archived-jobs.json")
 if not isinstance(data,dict) or data.get("scope")!=scope:return []
 rows=data.get("jobs")
 if not isinstance(rows,list):return []
 return [{"id":r["id"],"state":"ARCHIVED","previous_state":str(r.get("previous_state") or "")[:64],
          "reason":str(r.get("reason") or "")[:300],"archived_at":r.get("archived_at")}
         for r in rows[:100] if isinstance(r,dict) and isinstance(r.get("id"),str) and ID.fullmatch(r["id"])]

def summary(scope=None):
 out=[]
 rev_usage=_case_usage_reverse(scope)
 ledger_cache={}
 with db() as con:
  rows=[dict(x) for x in con.execute("SELECT jobs.*, (SELECT MAX(seq) FROM events WHERE events.job=jobs.id) AS job_revision FROM jobs WHERE state NOT IN (\'ARCHIVED\',\'CANCELLED\') AND (? IS NULL OR scope=?) ORDER BY created DESC LIMIT 100",(scope,scope))]
 for r in rows:
  owner=OWNERS.get(r["retry_stage"] if r["state"]=="RETRY_WAIT" else r["state"],"Sỹ")
  reason=(str(r["reason"])[:300]) if r["reason"] is not None else None
  if reason and reason.startswith("QC_RETURN_TRANG"):owner="Trang"
  elif reason and reason.startswith("QC_RETURN_HUY"):owner="Huy"
  jscope=r["scope"]
  has_candidate=has_package=has_admission=has_analysis=has_plan=has_render=has_trusted_qc=False
  case_id=rev_usage.get(r["id"])
  video_id=None
  plan_rejection=qc_summary=duy_stage=duy_upload=release_status=source_deficit=outcome=None
  package_sha256=analysis_manifest_sha256=config_revision=None
  try:
   p=safe_job(r["id"])
   cand_p=p/"candidate-package.json"
   pkg_p=p/"production_package.json"
   has_candidate=cand_p.is_file()
   has_package=pkg_p.is_file()
   has_admission=(p/"admission.json").is_file()
   has_analysis=(p/"analysis-receipt.json").is_file()
   has_plan=(p/"edit_plan.json").is_file()
   has_render=(p/"render-receipt.json").is_file()
   has_trusted_qc=(p/"trusted-qc.json").is_file()
   pkg=_safe_json_read(pkg_p) or _safe_json_read(cand_p)
   if has_package:
    package_sha256=digest(pkg_p)
   if has_analysis:
    analysis_rec=_safe_json_read(p/"analysis-receipt.json")
    if isinstance(analysis_rec,dict):analysis_manifest_sha256=analysis_rec.get("manifest_sha256")
   if isinstance(pkg,dict):
    config_revision=pkg.get("config_revision")
    video_id=pkg.get("video_id")
    if pkg.get("case_id"):case_id=pkg.get("case_id")
   if r["state"] in ("RESEARCHING","BLOCKED_ASSET"):
    source_deficit=_safe_json_read(p/"source-deficit.json")
   pr=_safe_json_read(p/"plan-rejection.json")
   if isinstance(pr,dict):
    plan_rejection={
     "reason":str(pr.get("reason") or "")[:300],
     "stage":pr.get("stage"),
     "attempt":pr.get("attempt"),
     "at":pr.get("at"),
     "hint":str(pr.get("hint") or "")[:300],
    }
   qr=_safe_json_read(p/"qc-report.json")
   outcome=production_evidence(p,qr)
   if isinstance(qr,dict):
    raw_failures=qr.get("failures") if isinstance(qr.get("failures"),list) else []
    raw_warnings=qr.get("warnings") if isinstance(qr.get("warnings"),list) else []
    qc_summary={
     "decision":qr.get("decision"),
     "failures":[
      {
       "check":str(f.get("check") or ""),
       "status":str(f.get("status") or "FAIL"),
       "reason":str(f.get("reason") or "")[:200],
       "owner":f.get("owner"),
      }
      for f in raw_failures[:20] if isinstance(f,dict)
     ],
     "warnings_count":len(raw_warnings) if raw_warnings else int(qr.get("warnings_count") or 0),
     "checked_at":qr.get("checked_at"),
    }
   ds=_safe_json_read(p/"duy-stage-receipt.json")
   if isinstance(ds,dict):
    duy_stage={
     "status":ds.get("status"),
     "account_id":ds.get("account_id"),
     "idempotency_key":ds.get("idempotency_key"),
    }
   du=_safe_json_read(p/"duy-upload-receipt.json")
   if isinstance(du,dict):
    rcp=du.get("receipt") if isinstance(du.get("receipt"),dict) else {}
    du_detail=_parse_detail(du.get("detail") if du.get("detail") is not None else rcp.get("detail"))
    duy_upload={
     "status":du.get("status"),
     "code":du.get("code") or rcp.get("code"),
     "provider_post_id":du.get("provider_post_id") or rcp.get("provider_post_id"),
     "url":du.get("url") or rcp.get("url"),
     "verified_status":du.get("verified_status") or rcp.get("verified_status"),
     "release_scheduled_at":du.get("release_scheduled_at") or rcp.get("release_scheduled_at") or rcp.get("scheduled_at"),
    }
    if du_detail is not None:duy_upload["detail"]=du_detail
   dr=_safe_json_read(p/"duy-release-receipt.json")
   if isinstance(dr,dict):
    rel_detail=_parse_detail(dr.get("detail"))
    pid=dr.get("provider_id") or dr.get("provider_post_id")
    release_status={
     "phase":dr.get("phase") or dr.get("status"),
     "code":dr.get("code") or (rel_detail.get("code") if isinstance(rel_detail,dict) else None),
     "detail":rel_detail,
     "slot_at":dr.get("slot_at") or dr.get("scheduled_at"),
     "provider_id":pid,
     "url":dr.get("url") or (f"https://www.youtube.com/watch?v={pid}" if pid else None),
     "changed_at":dr.get("changed_at"),
    }
   idem=(duy_stage or {}).get("idempotency_key") or ((du.get("receipt") or {}).get("idempotency_key") if isinstance(du,dict) else None)
   if idem:
    if jscope not in ledger_cache:
     ledger_cache[jscope]=_duy_ledger_path(jscope)
    ledger=ledger_cache[jscope]
    if ledger and ledger.is_file():
     try:
      with sqlite3.connect(f"file:{ledger}?mode=ro",uri=True,timeout=2) as lcon:
       qrow=lcon.execute("SELECT phase,detail,slot_at,provider_id,changed_at FROM release_queue WHERE k=?",(idem,)).fetchone()
      if qrow:
       q_detail=_parse_detail(qrow[1])
       q_pid=qrow[3]
       release_status={
        "phase":qrow[0],
        "code":(q_detail.get("code") if isinstance(q_detail,dict) else None) or (release_status or {}).get("code"),
        "detail":q_detail if q_detail is not None else (release_status or {}).get("detail"),
        "slot_at":qrow[2],
        "provider_id":q_pid,
        "url":(release_status or {}).get("url") or (f"https://www.youtube.com/watch?v={q_pid}" if q_pid else None),
        "changed_at":qrow[4],
       }
     except sqlite3.Error:pass
  except (OSError,ValueError):pass
  import job_history
  cancel_blocker=job_history.retirement_blocker(r) if r["state"] not in job_history.CLOSED else "JOB_ALREADY_CLOSED"
  item={
   "cancel_allowed":cancel_blocker is None,
   "cancel_blocker":cancel_blocker,
   **{k:r[k] for k in ("id","mode","state","attempt","retry_stage","wake_at","heartbeat","deadline","updated","version","slot")},
   "reason":reason,
   "job_revision":r.get("job_revision"),
   "scope":jscope,
   "package_sha256":package_sha256,
   "analysis_manifest_sha256":analysis_manifest_sha256,
   "config_revision":config_revision,
   "workflow_policy_revision":policy_revision(r["id"]),
   "responsible_bot":owner,
   "case_id":case_id,
   "video_id":video_id,
   "has_candidate":has_candidate,
   "has_package":has_package,
   "has_admission":has_admission,
   "has_analysis":has_analysis,
   "has_plan":has_plan,
   "has_render":has_render,
   "has_trusted_qc":has_trusted_qc,
   "thumbnail_ready":(safe_job(r["id"])/"thumbnail-final.json").is_file(),
  }
  if plan_rejection is not None:item["plan_rejection"]=plan_rejection
  if isinstance(source_deficit,dict):item["source_deficit"]=source_deficit
  if qc_summary is not None:item["qc_summary"]=qc_summary
  if outcome is not None:item["production_evidence"]=outcome
  if duy_stage is not None:item["duy_stage"]=duy_stage
  if duy_upload is not None:item["duy_upload"]=duy_upload
  if release_status is not None:item["release_status"]=release_status
  if r["mode"]=="production" and r["state"]=="READY_FOR_PUBLISH":
   import publisher_bridge
   item["internal_schedule_verified"]=publisher_bridge.internal_schedule_verified(r)
  out.append(item)
 return out
def main():
 a=argparse.ArgumentParser();a.add_argument("action",choices=["health","summary","inspect-existing","execute","watchdog","watch"]);a.add_argument("--job");a.add_argument("--catalog",type=pathlib.Path);a.add_argument("--scope");x=a.parse_args()
 if x.action=="watch":loop();return
 if x.action=="health":out=runtime_status()
 elif x.action=="summary":out=summary()
 elif x.action=="watchdog":watchdog();out=summary()
 elif x.action=="inspect-existing":
  if not x.catalog:raise ValueError("CATALOG_REQUIRED")
  import scope_registry
  if not x.scope:raise ValueError("EXPLICIT_REGISTERED_SCOPE_REQUIRED")
  scope_registry.get(BRIDGE,x.scope);scope=x.scope
  r=init(scope,"operator-preview:"+digest(x.catalog),"preview")
  out=inspect_candidates(r["id"],x.catalog) if r["state"]=="QUEUED" else r
 elif x.action=="execute":out=execute(x.job)
 print(json.dumps(out,ensure_ascii=False,default=str))
if __name__=="__main__":main()
