"""Trusted QC to Duy handoff; never exposes raw upload authority to a model.
Admin production uses authorized selected-channel configuration; each artifact still requires trusted QC.
"""
import datetime as dt, json, os, pathlib, sqlite3, sys, time
import workflow as w
ROOT=w.ROOT
CODE_DIR=pathlib.Path(__file__).resolve().parent
import scope_registry as sr
DUY=pathlib.Path(os.environ.get("HTG_DUY_ROOT",str(ROOT.parent/"duy-youtube-publisher"))).resolve()
def imports():
 sys.path.insert(0,str(w.RUNTIME/"scripts"))
 sys.path.insert(0,str(DUY))
 from publish_handoff import prepare
 import channel_store, tenant_access, sync_access, stage_handoff
 return prepare,channel_store,tenant_access,sync_access,stage_handoff
def verified_private(p):
 if not p.is_file() or p.is_symlink() or p.stat().st_mode&0o077 or p.stat().st_uid!=os.getuid():raise ValueError("UNTRUSTED_QC_ARTIFACT")
 return p
QC_CHECKS=("visual","audio","facts","rights","thumbnail_title_match","retention","duration","voice")
def qc_flags(a):
 # Never accept legacy v1 boolean certificates as fresh QC evidence.
 if a.get("schema_version")!="htg.publish-approval.v2":raise ValueError("QC_SCHEMA_VERSION")
 if a.get("source")!="trusted_backend_qc":raise ValueError("UNTRUSTED_QC")
 if a.get("decision")!="APPROVE_FOR_PUBLISH" or a.get("failures")!=[]:raise ValueError("QC_NOT_APPROVED")
 for key in QC_CHECKS:
  item=(a.get("qc") or {}).get(key)
  if not isinstance(item,dict) or item.get("status")!="PASS":raise ValueError("QC_NOT_PASS:"+key)
 return {key:True for key in QC_CHECKS} # legacy Duy adapter only, derived from individually verified v2 checks
def verified_qc(job,verify_video=True):
 p=w.safe_job(job);r=w.read(verified_private(p/"render-receipt.json"))
 a=w.read(verified_private(p/"trusted-qc.json"));qc_flags(a)
 video=(p/r["video"]).resolve();manifest=(p/r["manifest"]).resolve()
 if video.parent!=p.resolve() or p.resolve() not in manifest.parents:raise ValueError("INVALID_ARTIFACT_PATH")
 if a.get("artifact_sha256")!=r["sha256"] or a.get("manifest_sha256")!=r["manifest_sha256"]:raise ValueError("QC_ARTIFACT_MISMATCH")
 if not video.is_file() or w.digest(manifest)!=r["manifest_sha256"]:raise ValueError("ARTIFACT_CHANGED")
 if verify_video and w.digest(video)!=r["sha256"]:raise ValueError("ARTIFACT_CHANGED")
 if a.get("package_sha256")!=w.digest(verified_private(p/"production_package.json")) or a.get("plan_sha256")!=w.digest(verified_private(p/"edit_plan.json")):raise ValueError("QC_INPUT_CHANGED")
 return p,r,a,video,manifest
def approval(job):
 p,r,a,video,manifest=verified_qc(job)
 if w.state(job)["mode"]=="preview":
  adm=w.read(p/"admission.json");meta=w.read(p/"production_package.json")["publish_metadata"]
  chosen=next(t for t in meta["thumbnail_variants"] if t["thumbnail_id"]==meta["selected_thumbnail_id"])
  thumb=(p/"assets"/adm["assets"][chosen["asset_ref"]]["relative_path"]).resolve()
  if (p/"assets").resolve() not in thumb.parents or w.digest(thumb)!=chosen["file_sha256"] or a.get("thumbnail_sha256")!=chosen["file_sha256"]:raise ValueError("THUMBNAIL_CHANGED")
  return p,r,a,{"thumbnail":chosen},video,manifest,thumb
 prepare,*_=imports()
 h=prepare(p/"production_package.json",p/"admission.json",manifest,verified_private(p/"trusted-qc.json"),p/"assets",video)
 adm=w.read(p/"admission.json");thumb=(p/"assets"/adm["assets"][h["thumbnail"]["asset_ref"]]["relative_path"]).resolve()
 if (p/"assets").resolve() not in thumb.parents or w.digest(thumb)!=h["thumbnail"]["file_sha256"]:raise ValueError("THUMBNAIL_CHANGED")
 return p,r,a,h,video,manifest,thumb
def production_enabled(scope):
 # Authorization derives from real Duy settings for both owner and authorized employees.
 try:
  _,registry,tenant,sync,_=imports()
  uid=sr.get(w.BRIDGE,scope)["userId"];owners=frozenset(sync.parse_owners())
  if uid not in tenant.authorized_users():return False
  state=tenant.state_for(uid,owners)
  return bool(registry.production_plan(state)["slots"])
 except Exception:return False

def production_plan_for_scope(scope,day=None):
 """Read the real selected-channel plan for the authorized owner or employee.
 No token, credential or other tenant profile enters the bot status."""
 try:
  _,registry,tenant,sync,_=imports()
  uid=sr.get(w.BRIDGE,scope)["userId"];owners=frozenset(sync.parse_owners())
  if uid not in tenant.authorized_users():return {"status":"DUY_ACCESS_UNAVAILABLE","total_videos_per_day":0,"channels":[],"slots":[]}
  state=tenant.state_for(uid,owners)
  plan=registry.production_plan(state,day)
  connected=tenant.dispatcher_active(uid,owners)
  now=dt.datetime.now(dt.timezone.utc)
  with w.db() as db:
   existing={r["slot"]:dict(r) for r in db.execute("SELECT id,slot,state FROM jobs WHERE scope=? AND mode='production'",(scope,))}
  ready={cfg["account_id"]:registry.summary(p,cfg)["oauth_ready"] for p,cfg in registry.all_configs(state) if cfg.get("enabled")}
  for item in plan["slots"]:
   slot=item["scheduled_at"]+"|"+item["account_id"]
   item["job_slot"]=slot
   old=existing.get(slot)
   if old:
    item["job_id"]=old["id"];item["job_state"]=old["state"]
   item["eligible"]=bool(connected and ready.get(item["account_id"]) and dt.datetime.fromisoformat(item["upload_complete_by"])>=now)
  plan.update(status="READY" if connected else "DUY_DISPATCHER_UNAVAILABLE",dispatcher_connected=connected,
              production_enabled=production_enabled(scope),eligible_slots=sum(x["eligible"] for x in plan["slots"]))
  return plan
 except Exception as e:
  return {"status":"DUY_PLAN_UNAVAILABLE","reason":type(e).__name__,"total_videos_per_day":0,"channels":[],"slots":[]}

MANUAL_DONE={"UPLOADED_UNLISTED","PUBLISHED","MISSED"}
def manual_settled_states():
 return MANUAL_DONE|set(getattr(w,"TERMINAL",set()))|{"MISSED"}
def manual_marker(scope):
 sr.get(w.BRIDGE,scope)
 p=ROOT/"tenants"/scope/"manual-batch.json"
 if p.parent.is_symlink() or p.parent.parent.is_symlink():raise ValueError("UNTRUSTED_MANUAL_SCOPE")
 return p

def manual_record(scope):
 p=manual_marker(scope)
 if not p.exists() and not p.is_symlink():return None
 import json
 m=json.loads(verified_private(p).read_text())
 if m.get("version")!=1 or m.get("scope")!=scope or not isinstance(m.get("slots"),list) or not m["slots"]:raise ValueError("INVALID_MANUAL_BATCH")
 dt.date.fromisoformat(m["date"])
 keys=[x["job_slot"] for x in m["slots"]]
 if len(set(keys))!=len(keys) or any(k!=x["scheduled_at"]+"|"+x["account_id"] or x["scheduled_at"][:10]!=m["date"] for k,x in zip(keys,m["slots"])):raise ValueError("INVALID_MANUAL_BATCH")
 return m

def manual_plan_for_scope(scope,current=None):
 # The manual batch is frozen across midnight and restarts. No credential or raw source is stored.
 current=current if current is not None else production_plan_for_scope(scope)
 if current is None:return None
 try:
  m=manual_record(scope)
  today=dt.datetime.now(dt.timezone(dt.timedelta(hours=7))).date()
  if m:
   with w.db() as db:
    existing={r["slot"]:dict(r) for r in db.execute("SELECT id,slot,state FROM jobs WHERE scope=? AND mode='production'",(scope,))}
   settled=manual_settled_states()
   done=all(existing.get(x["job_slot"],{}).get("state") in settled for x in m["slots"])
   if done and not m.get("completed_at"):
    m["completed_at"]=time.time();w.jsonwrite(manual_marker(scope),m)
   if not m.get("completed_at") or today.isoformat()<=m["date"]:
    live=production_plan_for_scope(scope,m["date"]) or {}
    live_by={x["job_slot"]:x for x in live.get("slots",[])}
    slots=[]
    for frozen in m["slots"]:
     key=frozen["job_slot"];row=existing.get(key,{})
     x={**frozen,**live_by.get(key,{"eligible":False})}
     if row:x.update(job_state=row["state"],job_id=row["id"])
     slots.append(x)
    return {**live,"date":m["date"],"slots":slots,"total_videos_per_day":len(slots),"manual_phase":"COMPLETE" if m.get("completed_at") else "IN_PROGRESS","eligible_slots":sum(bool(x.get("eligible")) for x in slots)}
  # Roll to tomorrow only if zero unreserved slots today remain eligible.
  now_utc=dt.datetime.now(dt.timezone.utc)
  has_eligible_today=any(not x.get("job_id") and x.get("eligible") and dt.datetime.fromisoformat(x["upload_complete_by"])>=now_utc for x in (current.get("slots") or []))
  if current.get("slots") and not has_eligible_today and any(not x.get("job_id") and dt.datetime.fromisoformat(x["upload_complete_by"])<now_utc for x in current["slots"]):
   current=production_plan_for_scope(scope,(today+dt.timedelta(days=1)).isoformat()) or current
  return {**current,"manual_phase":"AVAILABLE"}
 except Exception as e:
  return {"status":"MANUAL_STATE_UNAVAILABLE","reason":type(e).__name__,"manual_phase":"UNKNOWN","slots":[],"total_videos_per_day":0}

def begin_manual_batch(scope):
 plan=manual_plan_for_scope(scope)
 if not plan or plan.get("status")!="READY" or plan.get("manual_phase")=="UNKNOWN":return None
 if plan.get("manual_phase")=="COMPLETE":return plan
 if plan.get("manual_phase")=="AVAILABLE":
  eligible_slots=[x for x in (plan.get("slots") or []) if x.get("job_id") or x.get("eligible")]
  if not eligible_slots:return None
  marker=manual_marker(scope);marker.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
  frozen=[{k:x[k] for k in ("job_slot","scheduled_at","account_id","upload_complete_by")} for x in eligible_slots]
  w.jsonwrite(marker,{"version":1,"scope":scope,"date":plan["date"],"slots":frozen,"created_at":time.time()})
  plan={**plan,"manual_phase":"IN_PROGRESS"}
 return plan

def reserve_daily_slots(scope,plan):
 """Reserve exactly one durable production job per eligible selected slot.
 Repeated calls reuse the same job id; one bad slot cannot cancel the other slots."""
 results=[]
 for item in plan.get("slots",[]):
  slot=item["job_slot"]
  try:
   # Reuse existing slot even after its upload deadline; never create a duplicate.
   with w.db() as db:
    old=db.execute("SELECT id,state FROM jobs WHERE scope=? AND slot=? AND mode='production'",(scope,slot)).fetchone()
   if old and old["state"]!="QUEUED":
    results.append({"slot":slot,"status":"JOB_CREATED_OR_REUSED","job_id":old["id"],"state":old["state"]});continue
   if not item.get("eligible") or not valid_production_slot(scope,slot):
    results.append({"slot":slot,"status":"INVALID_OR_LATE_SLOT"});continue
   r=w.init(scope,slot,"production")
   if r["state"]=="QUEUED":
    try:r=w.move(r["id"],"RESEARCHING","SLOT_RESERVED",source="QUEUED")
    except ValueError as e:
     if str(e)!="STALE_STATE":raise
     r=w.state(r["id"])
   results.append({"slot":slot,"status":"JOB_CREATED_OR_REUSED","job_id":r["id"],"state":r["state"]})
  except Exception as e:results.append({"slot":slot,"status":"SLOT_ERROR","reason":type(e).__name__})
 return results

def valid_production_slot(scope,slot):
 try:
  when,account=slot.split("|")
  if not __import__("re").fullmatch(r"yt-[0-9a-f]{16}",account):return False
  t=dt.datetime.fromisoformat(when)
  if t.utcoffset()!=dt.timedelta(hours=7) or t<=dt.datetime.now(dt.timezone.utc):return False
  _,registry,tenant,sync,_=imports()
  uid=sr.get(w.BRIDGE,scope)["userId"];owners=frozenset(sync.parse_owners())
  if uid not in tenant.authorized_users() or not tenant.dispatcher_active(uid,owners):return False
  import publisher
  p,cfg=publisher.account_config(account,tenant.state_for(uid,owners))
  return bool(registry.summary(p,cfg)["oauth_ready"] and cfg.get("enabled") and cfg.get("privacy")=="unlisted" and t.strftime("%H:%M") in cfg.get("release_times",[]) and t>=dt.datetime.now(dt.timezone.utc)+dt.timedelta(minutes=registry.minimum_lead_minutes(cfg)))
 except Exception:return False
def run_qc(job):
 p=w.safe_job(job);r=w.state(job)
 if (p/"trusted-qc.json").is_file():return w.read(p/"trusted-qc.json")
 if (p/"qc-report.json").is_file():
  report=w.read(p/"qc-report.json")
  if report.get("artifact_sha256")==w.read(p/"render-receipt.json")["sha256"]:return report
 qc_script=CODE_DIR/"qc_review.py"
 if not qc_script.is_file():qc_script=ROOT/"qc_review.py"
 args=[str(w.PYTHON),str(qc_script),"--job",job]
 if r["mode"]=="production":
  when,account=r["slot"].split("|",1);args+=["--account",account,"--scheduled-at",when]
 proc=__import__("subprocess").run(args,capture_output=True,text=True,timeout=w.TIMEOUT["QC"]-30,cwd=str(ROOT),env={**os.environ,"HTG_PIPELINE_ROOT":str(ROOT)})
 if not (p/"qc-report.json").is_file():
  raise RuntimeError("QC_NO_REPORT:"+((proc.stdout or "")+(proc.stderr or ""))[-400:])
 return w.read(p/"qc-report.json")
def return_for_fix(job,report,stage):
 """Preserve the rejected artifacts and send the job back to the bot that owns the failure."""
 p=w.safe_job(job);owners={f.get("owner") for f in report.get("failures",[])}
 codes=",".join(sorted({f.get("check","?") for f in report.get("failures",[])}))
 stamp=__import__("datetime").datetime.now().strftime("%Y%m%d-%H%M%S")
 box=p/"rejected"/stamp;box.mkdir(parents=True,mode=0o700)
 import shutil
 keep=["edit_plan.json","render-receipt.json","qc-report.json","trusted-qc.json","verified-qc-receipt.json"]+[x.name for x in p.glob("final-*.mp4")]+[x.name for x in p.glob("render-*")]
 if "Trang" in owners:keep+=["production_package.json","admission.json","candidate-package.json","assets"]
 for name in keep:
  src=p/name
  if src.exists():shutil.move(str(src),str(box/name))
 owner="Trang" if "Trang" in owners else "Huy"
 target="RESEARCHING" if owner=="Trang" else "WAITING_EDIT_PLAN"
 return w.move(job,target,f"QC_RETURN_{owner.upper()}:{codes}",source=stage)
def process(job,stage):
 p=w.safe_job(job);r=w.state(job)
 if stage=="QC":
  try:
   report=run_qc(job)
   if report.get("decision")!="APPROVE_FOR_PUBLISH":return return_for_fix(job,report,stage)
   _,rec,a,h,*_=approval(job)
   w.jsonwrite(p/"verified-qc-receipt.json",{"manifest_sha256":rec["manifest_sha256"],"artifact_sha256":rec["sha256"],"qc":a["qc"],"checked_at":time.time()})
   if r["mode"]=="preview":return w.move(job,"PREVIEW_READY","VERIFIED_QC",artifact=rec["sha256"],source=stage)
   if not production_enabled(r["scope"]):return w.move(job,"BLOCKED_QC","PRODUCTION_GATE_CLOSED",source=stage)
   return w.move(job,"READY_FOR_PUBLISH","VERIFIED_QC",artifact=rec["sha256"],source=stage)
  except Exception as e:
   detail=str(e).strip()
   reason=(f"{type(e).__name__}:{detail}" if detail else type(e).__name__)[:300]
   return w.move(job,"BLOCKED_QC",reason,source=stage)
 if r["mode"]!="production" or not production_enabled(r["scope"]):
  if stage=="READY_FOR_PUBLISH":return w.move(job,"BLOCKED_RUNTIME","PRODUCTION_GATE_CLOSED",source=stage)
  # Already staged jobs are not resubmitted. Monitor actual provider result.
 if stage=="READY_FOR_PUBLISH":
  try:
   p,rec,a,h,video,manifest,thumb=approval(job)
   _,registry,tenant,sync,adapter=imports()
   uid=sr.get(w.BRIDGE,r["scope"])["userId"];owners=frozenset(sync.parse_owners())
   state=tenant.state_for(uid,owners)
   # Recover a committed stage after worker restart, without repeating the upload.
   already=state/"inbox"/job
   if already.exists():
    existing=w.read(verified_private(already/"handoff.json"))
    if not (already/"READY").is_file() or existing.get("manifest_sha256")!=h["manifest_sha256"] or existing.get("account_id")!=h["account_id"] or existing.get("idempotency_key")!=h["idempotency_key"]:raise ValueError("EXISTING_HANDOFF_CONFLICT")
    receipt={"status":"QUEUE_RECOVERED","job":job,"idempotency_key":existing["idempotency_key"],"account_id":existing["account_id"]}
   else:
    when=dt.datetime.fromisoformat(h["scheduled_at"].replace("Z","+00:00")).astimezone(dt.timezone.utc)
    now_utc=dt.datetime.now(dt.timezone.utc)
    if now_utc>when:
     detail={"code":"MISSED_PUBLISH_WINDOW","scheduled_at":when.isoformat(),"actual_at":now_utc.isoformat(),"late_seconds":round((now_utc-when).total_seconds(),1),"provider_post_id":None,"url":None,"reason":"MISSED_BEFORE_STAGE"}
     w.jsonwrite(p/"duy-upload-receipt.json",{"status":"MISSED","code":"MISSED_PUBLISH_WINDOW","detail":detail})
     w.jsonwrite(p/"duy-release-receipt.json",{"status":"MISSED","phase":"MISSED","code":"MISSED_PUBLISH_WINDOW","provider_id":None,"url":None,"slot_at":when.isoformat(),"changed_at":now_utc.isoformat(),"detail":detail})
     return w.move(job,"MISSED","MISSED_PUBLISH_WINDOW",source=stage)
    if not tenant.dispatcher_active(uid,owners):
     return w.retry(job,stage,"DUY_DISPATCHER_UNAVAILABLE")
    receipt=adapter.stage_verified_handoff(uid,owners,job,h,p/"production_package.json",manifest,video,thumb,qc_flags(a))
   w.jsonwrite(p/"duy-stage-receipt.json",receipt)
   return w.move(job,"UPLOADING","DUY_READY_MARKER_VERIFIED",artifact=rec["sha256"],source=stage)
  except OSError as e:return w.retry(job,stage,"DUY_STAGE_IO_"+type(e).__name__)
  except Exception as e:
   detail=str(e).strip()
   reason=(f"DUY_STAGE_{type(e).__name__}:{detail}" if detail else "DUY_STAGE_"+type(e).__name__)[:300]
   return w.move(job,"BLOCKED_RUNTIME",reason,source=stage)
 if stage in ("UPLOADING","UPLOADED_UNLISTED"):
  try:
   _,reg,tenant,sync,_=imports()
   uid=sr.get(w.BRIDGE,r["scope"])["userId"];state=tenant.state_for(uid,frozenset(sync.parse_owners()))
   rcp=w.read(verified_private(p/"duy-stage-receipt.json"));key=rcp["idempotency_key"]
   receipt_path=state/"inbox"/job/"dispatch_receipt.json"
   if stage=="UPLOADING":
    if not receipt_path.is_file():return r
    receipt=w.read(verified_private(receipt_path))
    status=receipt.get("status")
    if status=="UPLOADED_UNLISTED" and receipt.get("receipt",{}).get("idempotency_key")==key:
     w.jsonwrite(p/"duy-upload-receipt.json",receipt)
     return w.move(job,"UPLOADED_UNLISTED","VERIFIED_DUY_RECEIPT",source=stage)
    if status=="MISSED":
     w.jsonwrite(p/"duy-upload-receipt.json",receipt)
     detail=receipt.get("detail") or {}
     inner=receipt.get("receipt") or {}
     pid=inner.get("provider_post_id") or (detail.get("provider_post_id") if isinstance(detail,dict) else None)
     url=inner.get("url") or (detail.get("url") if isinstance(detail,dict) else None)
     slot_at=inner.get("release_scheduled_at") or inner.get("scheduled_at") or (detail.get("scheduled_at") if isinstance(detail,dict) else None)
     changed_at=(detail.get("actual_at") if isinstance(detail,dict) else None) or dt.datetime.now(dt.timezone.utc).isoformat()
     code=receipt.get("code") or "MISSED_PUBLISH_WINDOW"
     w.jsonwrite(p/"duy-release-receipt.json",{"status":"MISSED","phase":"MISSED","code":code,"provider_id":pid,"url":url,"slot_at":slot_at,"changed_at":changed_at,"detail":detail})
     return w.move(job,"MISSED",code,source=stage)
    w.jsonwrite(p/"duy-upload-receipt.json",receipt)
    code=receipt.get("code") or ("IDEMPOTENCY_MISMATCH" if status=="UPLOADED_UNLISTED" else "UNKNOWN")
    return w.move(job,"BLOCKED_UPLOAD_UNCERTAIN",f"DUY_{status}:{code}",source=stage)
   ledger=state/"ledger.sqlite"
   if not ledger.is_file():return r
   try:
    with sqlite3.connect(f"file:{ledger}?mode=ro",uri=True,timeout=5) as conn:
     row=conn.execute("select phase,provider_id,slot_at,detail,changed_at from release_queue where k=?",(key,)).fetchone()
   except sqlite3.OperationalError:
    return r
   if not row:return r
   qphase,pid,slot_at,raw_detail,changed_at=row
   try:
    detail_obj=json.loads(raw_detail) if isinstance(raw_detail,str) and raw_detail.lstrip().startswith("{") else raw_detail
   except (ValueError,TypeError):
    detail_obj=raw_detail
   url=("https://www.youtube.com/watch?v="+pid) if pid else None
   if qphase=="PUBLISHED" and pid:
    w.jsonwrite(p/"duy-release-receipt.json",{"status":"PUBLISHED","phase":"PUBLISHED","code":"VERIFIED_PUBLIC","provider_id":pid,"url":url,"slot_at":slot_at,"changed_at":changed_at,"detail":detail_obj})
    return w.move(job,"PUBLISHED","VERIFIED_YOUTUBE_PUBLIC",source=stage)
   if qphase=="MISSED":
    code=(detail_obj.get("code") if isinstance(detail_obj,dict) else None) or "MISSED_PUBLISH_WINDOW"
    w.jsonwrite(p/"duy-release-receipt.json",{"status":"MISSED","phase":"MISSED","code":code,"provider_id":pid,"url":url,"slot_at":slot_at,"changed_at":changed_at,"detail":detail_obj})
    return w.move(job,"MISSED",code,source=stage)
   if qphase in ("BLOCKED","CANCELLED"):
    code=raw_detail or qphase
    w.jsonwrite(p/"duy-release-receipt.json",{"status":qphase,"phase":qphase,"code":code,"provider_id":pid,"url":url,"slot_at":slot_at,"changed_at":changed_at,"detail":detail_obj})
    return w.move(job,"BLOCKED_UPLOAD_UNCERTAIN",f"DUY_{qphase}:{code}",source=stage)
  except Exception as e:
   return w.move(job,"BLOCKED_UPLOAD_UNCERTAIN",type(e).__name__,source=stage)
 return r
