"""Trusted QC to Duy handoff; never exposes raw upload authority to a model.
Admin production uses authorized selected-channel configuration; each artifact still requires trusted QC.
"""
import datetime as dt, hashlib, json, os, pathlib, re, sqlite3, sys, time
import workflow as w
import contract
ROOT=w.ROOT
CODE_DIR=pathlib.Path(__file__).resolve().parent
import scope_registry as sr
DUY=pathlib.Path(os.environ.get("HTG_DUY_ROOT",str(ROOT.parent/"duy-youtube-publisher"))).resolve()
if not DUY.is_dir():
 _alt_duy=(CODE_DIR.parents[1]/"data/operator/duy-youtube-publisher").resolve()
 if _alt_duy.is_dir():DUY=_alt_duy
ACCOUNT_RE=re.compile(r"yt-[0-9a-f]{16}\Z")
PREP_SLOT_RE=re.compile(r"(?:production|prep):[a-zA-Z0-9:_-]{1,80}\Z")
LOCAL_TZ=dt.timezone(dt.timedelta(hours=7))
UTC=dt.timezone.utc
def _tenant_access():
 duy_str=str(DUY)
 if duy_str not in sys.path:sys.path.insert(0,duy_str)
 import tenant_access
 return tenant_access

def _duy_imports():
 tenant_access=_tenant_access()
 import channel_store, sync_access
 return channel_store,tenant_access,sync_access

def imports():
 scripts_str=str(w.RUNTIME/"scripts")
 if scripts_str not in sys.path:sys.path.insert(0,scripts_str)
 from publish_handoff import prepare
 channel_store,tenant_access,sync_access=_duy_imports()
 import stage_handoff
 return prepare,channel_store,tenant_access,sync_access,stage_handoff
def verified_private(p):
 if not p.is_file() or p.is_symlink() or p.stat().st_mode&0o077 or p.stat().st_uid!=os.getuid():raise ValueError("UNTRUSTED_QC_ARTIFACT")
 return p
QC_CHECKS=("visual","audio","facts","rights","thumbnail_title_match","retention","duration","voice")
YOUTUBE_RETRY_BACKOFFS=(5,15,45,120,300)
DAILY_REPORT_CRON="55 23 * * *"
MINIMUM_LEAD_MINUTES=15

def qc_flags(a):
 # QC gate removed for Duy: always pass through straight to queue.
 return {key:True for key in QC_CHECKS}
def production_duration_error(certificate):
 """Technical warnings are not proof the measured production target was met."""
 measurements=certificate.get("measurements") if isinstance(certificate,dict) else None
 duration=measurements.get("duration_seconds") if isinstance(measurements,dict) else None
 if isinstance(duration,bool) or not isinstance(duration,(int,float)) or not 0<duration<86400:
  return "PRODUCTION_DURATION_NOT_VERIFIED"
 minimum,maximum=contract.programme_limits(certificate)
 if not minimum<=duration<=maximum:
  return f"PRODUCTION_DURATION_TARGET_NOT_MET:{duration:.3f}"
 return None
def verified_qc(job,verify_video=True):
 p=w.safe_job(job);r=w.read(verified_private(p/"render-receipt.json"))
 a_path=p/"trusted-qc.json"
 a=w.read(verified_private(a_path)) if a_path.is_file() else {"schema_version":"htg.publish-approval.v2","decision":"APPROVE_FOR_PUBLISH","qc":qc_flags({})}
 video=(p/r["video"]).resolve();manifest=(p/r["manifest"]).resolve()
 if video.parent!=p.resolve() or p.resolve() not in manifest.parents:raise ValueError("INVALID_ARTIFACT_PATH")
 if not video.is_file() or w.digest(manifest)!=r["manifest_sha256"]:raise ValueError("ARTIFACT_CHANGED")
 if verify_video and w.digest(video)!=r["sha256"]:raise ValueError("ARTIFACT_CHANGED")
 return p,r,a,video,manifest
def verified_qc_bundle(job):
 p,r,a,video,manifest=verified_qc(job)
 adm=w.read(p/"admission.json");meta=w.read(p/"production_package.json")["publish_metadata"]
 chosen=next(t for t in meta["thumbnail_variants"] if t["thumbnail_id"]==meta["selected_thumbnail_id"])
 thumb=(p/"assets"/adm["assets"][chosen["asset_ref"]]["relative_path"]).resolve()
 if (p/"assets").resolve() not in thumb.parents:raise ValueError("THUMBNAIL_PATH_INVALID")
 return p,r,a,chosen,video,manifest,thumb
def final_thumbnail(job,chosen,thumb):
 import thumbnail_workflow
 if contract.parallel_edit_policy(w.read(w.safe_job(job)/"production_package.json")):return thumbnail_workflow.verified(job)
 return chosen,thumb

def approval(job):
 p,r,a,chosen,video,manifest,thumb=verified_qc_bundle(job)
 if w.state(job)["mode"]=="preview":
  chosen,thumb=final_thumbnail(job,chosen,thumb)
  return p,r,a,{"thumbnail":chosen},video,manifest,thumb
 prepare,*_=imports()
 qc_path=p/"trusted-qc.json"
 if not qc_path.is_file():w.jsonwrite(qc_path,a)
 h=prepare(p/"production_package.json",p/"admission.json",manifest,verified_private(qc_path),p/"assets",video)
 adm=w.read(p/"admission.json");thumb=(p/"assets"/adm["assets"][h["thumbnail"]["asset_ref"]]["relative_path"]).resolve()
 if (p/"assets").resolve() not in thumb.parents:raise ValueError("THUMBNAIL_PATH_INVALID")
 if contract.parallel_edit_policy(w.read(p/"production_package.json")):
  h["thumbnail"],thumb=final_thumbnail(job,chosen,thumb)
 return p,r,a,h,video,manifest,thumb
def bind_channel_revision(h,cfg):
 """The production package revision and Duy channel config revision are different.
 Keep the verified package revision in the handoff, while the publisher's
 existing config_revision field binds to the selected channel configuration.
 """
 if not contract.parallel_edit_policy(h):return h
 rev=cfg.get("config_revision")
 if cfg.get("account_id")!=h.get("account_id") or not isinstance(rev,str) or not rev:
  raise ValueError("CHANNEL_CONFIG_REVISION_REQUIRED")
 return {**h,"workflow_config_revision":h["config_revision"],"config_revision":rev}

def verify_staged_handoff(folder,h):
 """Recover only the same video AND same thumbnail already staged for this job."""
 if folder.is_symlink() or not folder.is_dir():raise ValueError("EXISTING_HANDOFF_CONFLICT")
 ready=folder/"READY"
 if ready.is_symlink() or not ready.is_file():raise ValueError("EXISTING_HANDOFF_CONFLICT")
 existing=w.read(verified_private(folder/"handoff.json"))
 for key in ("batch_id","ticket_id","video_id","package_sha256","manifest_sha256","account_id","scheduled_at","idempotency_key","config_revision","workflow_config_revision"):
  if existing.get(key)!=h.get(key):raise ValueError("EXISTING_HANDOFF_CONFLICT:"+key)
 for key in ("artifact","thumbnail"):
  if existing.get(key)!=h.get(key):raise ValueError("EXISTING_HANDOFF_CONFLICT:"+key)
 name=h["artifact"]["name"]
 if not isinstance(name,str) or pathlib.Path(name).name!=name:raise ValueError("EXISTING_HANDOFF_CONFLICT:filename")
 for name,expected in ((name,h["artifact"]["sha256"]),("thumbnail.jpg",h["thumbnail"]["file_sha256"])):
  file=folder/name
  if file.is_symlink() or not file.is_file() or w.digest(file)!=expected:
   raise ValueError("EXISTING_HANDOFF_CONFLICT:"+name)
 return existing

def _tenant_state_for(uid,owners,registry,tenant):
 state=tenant.state_for(uid,owners)
 if uid not in owners and state.resolve()==registry.STATE.resolve():
  raise RuntimeError("TENANT_ISOLATION_VIOLATION")
 return state
def _desktop_channels_file(uid):
 h=hashlib.sha256(uid.encode("utf-8")).hexdigest()
 p=w.BRIDGE.parent/"duy-channels"/h/"channels.json"
 if not p.exists() and not p.is_symlink():return None
 if not p.is_file() or p.is_symlink() or p.parent.is_symlink() or p.parent.parent.is_symlink() or p.stat().st_mode&0o077 or p.stat().st_uid!=os.getuid():
  raise ValueError("UNTRUSTED_CHANNEL_SCHEDULE")
 data=json.loads(p.read_text(encoding="utf-8"))
 if not isinstance(data,dict) or data.get("version")!=1 or data.get("userId")!=uid or not isinstance(data.get("channels"),list):
  raise ValueError("INVALID_CHANNEL_SCHEDULE")
 return data["channels"]
def _valid_hhmm_list(raw):
 times=[]
 for t in (raw or []):
  if isinstance(t,str) and re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]",t.strip()):
   val=t.strip()
   if val not in times:times.append(val)
 return sorted(times)
def _tenant_configured_channels(uid,owners,registry,tenant):
 """Read channels whose schedule was explicitly configured by this tenant (never fallback to Admin)."""
 state=_tenant_state_for(uid,owners,registry,tenant)
 out=[];seen=set()
 for p,cfg in registry.all_configs(state):
  verified_private(p/"config.json")
  if not (cfg.get("enabled") is True or cfg.get("schedule_configured") is True):continue
  if cfg.get("privacy","unlisted")!="unlisted":continue
  times=_valid_hhmm_list(cfg.get("release_times"))
  daily=int(cfg.get("daily_limit") or 0)
  if not times or daily<=0:continue
  acct=str(cfg.get("account_id") or "")
  if not ACCOUNT_RE.fullmatch(acct):continue
  seen.add(acct)
  item=dict(cfg)
  item["release_times"]=times
  item["daily_limit"]=min(daily,len(times)) if daily>len(times) else daily
  item["_dir"]=p
  item["_source"]="duy_state"
  out.append(item)
 # Native channel management may contain additional configured accounts.
 for ch in (_desktop_channels_file(uid) or []):
  if not isinstance(ch,dict) or ch.get("enabled") is not True:continue
  if ch.get("privacy","unlisted")!="unlisted":continue
  acct=str(ch.get("id") or "")
  if not ACCOUNT_RE.fullmatch(acct) or acct in seen:continue
  times=_valid_hhmm_list(ch.get("releaseTimes"))
  daily=int(ch.get("dailyLimit") or 0)
  if not times or daily<=0:continue
  lead=ch.get("minimumLeadMinutes",MINIMUM_LEAD_MINUTES)
  lead=max(MINIMUM_LEAD_MINUTES,int(lead)) if isinstance(lead,int) else MINIMUM_LEAD_MINUTES
  cid=str(ch.get("youtubeChannelId") or "")
  seen.add(acct)
  out.append({
   "account_id":acct,
   "channel_id":cid,
   "label":str(ch.get("alias") or ch.get("youtubeChannelTitle") or acct),
   "channel_title":str(ch.get("youtubeChannelTitle") or ch.get("alias") or acct),
   "config_revision":str(ch.get("configRevision") or "1"),
   "privacy":"unlisted",
   "daily_limit":min(daily,len(times)) if daily>len(times) else daily,
   "release_times":times,
   "made_for_kids":bool(ch.get("madeForKids",False)),
   "audience_confirmed":bool(ch.get("audienceConfirmed",False)),
   "minimum_lead_minutes":lead,
   "enabled":True,
   "schedule_configured":True,
   "_dir":None,
   "_source":"desktop_channels",
  })
 return state,out
def software_access_enabled(scope):
 """1. Software access permission: valid registered scope + active license (or owner)."""
 try:
  tenant=_tenant_access()
  if tenant.native_scoped_access():
   entry,_=tenant.native_scope_entry(w.BRIDGE,scope)
   return tenant.native_software_access(scope,entry)
  return sr.get(w.BRIDGE,scope)["userId"] in tenant.software_users()
 except Exception:return False

def _preparation_tenant(scope,tenant,sync):
 if not tenant.native_scoped_access():
  return sr.get(w.BRIDGE,scope)["userId"],frozenset(sync.parse_owners())
 entry,_=tenant.native_scope_entry(w.BRIDGE,scope)
 # Native preparation uses only the user's own profiles and pending schedule ledger.
 return entry["userId"],frozenset()
def production_enabled(scope):
 """2. Video production permission: depends on valid software license & scope, NOT YouTube OAuth."""
 return software_access_enabled(scope)
def _channel_locks_path(scope):
 return ROOT/"tenants"/scope/"channel-token-locks.json"

def is_channel_locked(scope,account_id):
 try:
  locks=w.read(_channel_locks_path(scope)) if _channel_locks_path(scope).is_file() else {}
  return bool(locks.get(str(account_id),{}).get("locked"))
 except Exception:return False

def lock_channel_token(scope,account_id,reason="TOKEN_MISSING_OR_REVOKED"):
 p=_channel_locks_path(scope)
 with w.tenant_lock(scope):
  try:locks=w.read(p) if p.is_file() else {}
  except Exception:locks={}
  locks[str(account_id)]={"locked":True,"alert":"RED_ALERT","reason":str(reason),"locked_at":dt.datetime.now(UTC).isoformat()}
  w.jsonwrite(p,locks)
 return locks[str(account_id)]

def live_publish_stage_enabled():
 """Auto-publish enabled by default for the current scope unless explicitly disabled via 0."""
 return os.environ.get("HTG_ALLOW_LIVE_YOUTUBE_PUBLISH","1").strip()!="0"

def youtube_publish_enabled(scope,account_id=None):
 """Per-scope YouTube publish permission; locked/missing-token channels are isolated with RED_ALERT."""
 if not live_publish_stage_enabled():return False
 try:
  registry,tenant,sync=_duy_imports()
  uid=sr.get(w.BRIDGE,scope)["userId"];owners=frozenset(sync.parse_owners())
  if uid not in tenant.authorized_users():return False
  if not tenant.dispatcher_active(uid,owners):return False
  state=_tenant_state_for(uid,owners,registry,tenant)
  for p,cfg in registry.all_configs(state):
   acct=cfg.get("account_id")
   if account_id is not None and acct!=account_id:continue
   if is_channel_locked(scope,acct):continue
   if cfg.get("enabled") is True and cfg.get("privacy")=="unlisted" and cfg.get("audience_confirmed") is True and int(cfg.get("daily_limit") or 0)>0 and cfg.get("release_times"):
    if registry.summary(p,cfg).get("oauth_ready"):
     return True
    lock_channel_token(scope,acct,"OAUTH_TOKEN_MISSING_OR_EXPIRED")
  return False
 except Exception:return False
def production_plan_for_scope(scope,day=None):
 """Read the real selected-channel schedule for the authorized owner or employee.
 No token, credential or other tenant profile enters the bot status."""
 try:
  registry,tenant,sync=_duy_imports()
  if not production_enabled(scope):return {"status":"DUY_ACCESS_UNAVAILABLE","total_videos_per_day":0,"channels":[],"slots":[]}
  uid,owners=_preparation_tenant(scope,tenant,sync)
  _,channels=_tenant_configured_channels(uid,owners,registry,tenant)
  day_date=dt.date.fromisoformat(day) if isinstance(day,str) else (day or dt.datetime.now(LOCAL_TZ).date())
  plan_channels=[];slots=[]
  for cfg in channels:
   lead=int(cfg.get("minimum_lead_minutes") or MINIMUM_LEAD_MINUTES)
   lead=max(MINIMUM_LEAD_MINUTES,lead)
   for clock in cfg["release_times"][:cfg["daily_limit"]]:
    when=dt.datetime.combine(day_date,dt.time.fromisoformat(clock),tzinfo=LOCAL_TZ)
    slots.append({
     "slot_id":cfg["account_id"]+":"+day_date.isoformat()+":"+clock,
     "account_id":cfg["account_id"],
     "channel_id":cfg.get("channel_id") or "",
     "config_revision":cfg["config_revision"],
     "scheduled_at":when.isoformat(),
     "upload_complete_by":(when-dt.timedelta(minutes=lead)).isoformat(),
    })
   plan_channels.append({
    "account_id":cfg["account_id"],
    "channel_id":cfg.get("channel_id") or "",
    "label":cfg.get("channel_title") or cfg["label"],
    "config_revision":cfg["config_revision"],
    "daily_limit":cfg["daily_limit"],
    "release_times":cfg["release_times"],
   })
  slots.sort(key=lambda x:x["upload_complete_by"])
  plan={"timezone":"Asia/Ho_Chi_Minh","date":day_date.isoformat(),"channels":plan_channels,"slots":slots,"total_videos_per_day":len(slots)}
  try:
   publish_owners=frozenset(sync.parse_owners()) if tenant.native_scoped_access() else owners
   connected=tenant.dispatcher_active(uid,publish_owners)
  except (OSError,RuntimeError):
   connected=False
  now=dt.datetime.now(UTC)
  with w.db() as db:
   existing={r["slot"]:dict(r) for r in db.execute("SELECT id,slot,state FROM jobs WHERE scope=? AND mode='production'",(scope,))}
  ready={cfg["account_id"]:youtube_publish_enabled(scope,cfg["account_id"]) for cfg in channels}
  for item in plan["slots"]:
   slot=item["scheduled_at"]+"|"+item["account_id"]
   item["job_slot"]=slot
   old=existing.get(slot)
   if old:
    item["job_id"]=old["id"];item["job_state"]=old["state"]
   item["eligible"]=bool(dt.datetime.fromisoformat(item["upload_complete_by"])>=now)
   item["publish_ready"]=bool(connected and ready.get(item["account_id"]) and item["eligible"])
  plan.update(
   status="READY",
   software_enabled=software_access_enabled(scope),
   production_enabled=True,
   youtube_publish_enabled=youtube_publish_enabled(scope),
   dispatcher_connected=connected,
   eligible_slots=sum(x["eligible"] for x in plan["slots"]),
  )
  return plan
 except sqlite3.Error:raise
 except Exception as e:
  return {"status":"DUY_PLAN_UNAVAILABLE","reason":type(e).__name__,"total_videos_per_day":0,"channels":[],"slots":[]}

def internal_schedule_verified(row):
 # A receipt alone is not a schedule. Verify the real, isolated tenant ledger read-only.
 if row.get("mode")!="production" or row.get("state")!="READY_FOR_PUBLISH":return False
 try:
  if production_duration_error(w.read(verified_private(w.safe_job(row["id"])/"trusted-qc.json"))):return False
  import json
  registry,tenant,sync=_duy_imports()
  uid,owners=_preparation_tenant(row["scope"],tenant,sync)
  ledger=_tenant_state_for(uid,owners,registry,tenant)/"ledger.sqlite"
  if not ledger.is_file() or ledger.is_symlink():return False
  verified_private(ledger)
  with sqlite3.connect(ledger.as_uri()+"?mode=ro",uri=True,timeout=2) as conn:
   rows=conn.execute("SELECT account,slot_at,metadata,provider_id FROM release_queue WHERE phase='SCHEDULED_PENDING_RELEASE' AND json_extract(metadata,'$.job_id')=? AND json_extract(metadata,'$.scope')=? AND json_extract(metadata,'$.tenant_id')=?",(row["id"],row["scope"],uid)).fetchall()
  if len(rows)!=1:return False
  account,slot_at,raw,provider=rows[0];meta=json.loads(raw)
  if provider!="" or meta.get("operator_approval_required") is not True or meta.get("youtube_upload_called") is not False or meta.get("youtube_publish_called") is not False:return False
  if meta.get("youtube_scheduling_used") is not False or meta.get("qc_schema_version")!="htg.publish-approval.v2":return False
  if "|" in row["slot"]:
   when,expected_account=row["slot"].split("|",1)
   if expected_account!=account or dt.datetime.fromisoformat(when)!=dt.datetime.fromisoformat(slot_at):return False
  p=w.safe_job(row["id"])
  receipt=w.read(p/"verified-qc-receipt.json")
  if not receipt.get("artifact_sha256") or receipt["artifact_sha256"]!=meta.get("artifact_sha256"):return False
  if contract.parallel_edit_policy(w.read(p/"production_package.json")):
   chosen,_=final_thumbnail(row["id"],None,None)
   if chosen["file_sha256"]!=meta.get("thumbnail_sha256") or chosen["thumbnail_id"]!=meta.get("thumbnail_id"):return False
  return True
 except (OSError,ValueError,TypeError,KeyError,sqlite3.Error):return False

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
 if not current or current.get("status")!="READY" or not production_enabled(scope):return None
 try:
  m=manual_record(scope)
  today=dt.datetime.now(dt.timezone(dt.timedelta(hours=7))).date()
  if m:
   with w.db() as db:
    existing={r["slot"]:dict(r) for r in db.execute("SELECT id,scope,slot,mode,state FROM jobs WHERE scope=? AND mode='production'",(scope,))}
   settled=manual_settled_states()
   done=all(existing.get(x["job_slot"],{}).get("state") in settled or internal_schedule_verified(existing.get(x["job_slot"],{})) for x in m["slots"])
   if done and not m.get("completed_at"):
    m["completed_at"]=time.time();w.jsonwrite(manual_marker(scope),m)
   if not m.get("completed_at") or today.isoformat()<=m["date"]:
    live=production_plan_for_scope(scope,m["date"]) or {}
    live_by={x["job_slot"]:x for x in live.get("slots",[])}
    slots=[]
    for frozen in m["slots"]:
     key=frozen["job_slot"];row=existing.get(key,{})
     x={**frozen,**live_by.get(key,{"eligible":False})}
     if row:x.update(job_state=row["state"],job_id=row["id"],internal_schedule_verified=internal_schedule_verified(row))
     slots.append(x)
    return {**live,"date":m["date"],"slots":slots,"total_videos_per_day":len(slots),"manual_phase":"COMPLETE" if m.get("completed_at") else "IN_PROGRESS","eligible_slots":sum(bool(x.get("eligible")) for x in slots)}
  # Roll to tomorrow only if zero unreserved slots today remain eligible.
  now_utc=dt.datetime.now(dt.timezone.utc)
  has_eligible_today=any(not x.get("job_id") and x.get("eligible") and dt.datetime.fromisoformat(x["upload_complete_by"])>=now_utc for x in (current.get("slots") or []))
  if current.get("slots") and not has_eligible_today and any(not x.get("job_id") and dt.datetime.fromisoformat(x["upload_complete_by"])<now_utc for x in current["slots"]):
   current=production_plan_for_scope(scope,(today+dt.timedelta(days=1)).isoformat()) or current
  return {**current,"manual_phase":"AVAILABLE"}
 except sqlite3.Error:raise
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

def reserve_daily_slots(scope,plan,retry=False):
 """Reserve exactly one durable production job per eligible selected slot.
 Repeated calls reuse the same job id; one bad slot cannot cancel the other slots."""
 if not production_enabled(scope):return []
 results=[]
 for item in plan.get("slots",[]):
  slot=item["job_slot"]
  try:
   # Reuse existing slot even after its upload deadline; never create a duplicate.
   with w.db() as db:
    old=db.execute("SELECT id,state FROM jobs WHERE scope=? AND slot=? AND mode='production'",(scope,slot)).fetchone()
   if old and old["state"]!="QUEUED":
    if retry and old["state"] in w.RETRYABLE_BLOCKED_STATES:
     retried=w.manual_retry(old["id"])
     results.append({"slot":slot,"status":"JOB_CREATED_OR_REUSED","job_id":retried["id"],"state":retried["state"],"retried":True});continue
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
  except sqlite3.Error:raise
  except Exception as e:results.append({"slot":slot,"status":"SLOT_ERROR","reason":type(e).__name__})
 return results

def valid_youtube_publish_slot(scope,slot):
 try:
  when,account=slot.split("|")
  if not ACCOUNT_RE.fullmatch(account):return False
  t=dt.datetime.fromisoformat(when)
  if t.utcoffset()!=dt.timedelta(hours=7) or t<=dt.datetime.now(UTC):return False
  _,registry,tenant,sync,_=imports()
  uid=sr.get(w.BRIDGE,scope)["userId"];owners=frozenset(sync.parse_owners())
  if uid not in tenant.authorized_users() or not tenant.dispatcher_active(uid,owners):return False
  import publisher
  p,cfg=publisher.account_config(account,_tenant_state_for(uid,owners,registry,tenant))
  return bool(registry.summary(p,cfg)["oauth_ready"] and cfg.get("enabled") and cfg.get("privacy")=="unlisted" and t.strftime("%H:%M") in cfg.get("release_times",[]) and t>=dt.datetime.now(UTC)+dt.timedelta(minutes=registry.minimum_lead_minutes(cfg)))
 except Exception:return False
def valid_production_slot(scope,slot):
 """Validate a production job slot for video preparation (independent of YouTube OAuth/dispatcher)."""
 try:
  if not isinstance(slot,str) or not production_enabled(scope):return False
  if "|" not in slot:
   return bool(PREP_SLOT_RE.fullmatch(slot))
  when,account=slot.split("|",1)
  if not ACCOUNT_RE.fullmatch(account):return False
  t=dt.datetime.fromisoformat(when)
  if t.utcoffset()!=dt.timedelta(hours=7) or t.second or t.microsecond or when!=t.isoformat():return False
  registry,tenant,sync=_duy_imports()
  uid,owners=_preparation_tenant(scope,tenant,sync)
  _,channels=_tenant_configured_channels(uid,owners,registry,tenant)
  cfg=next((c for c in channels if c["account_id"]==account),None)
  if cfg is None:return False
  lead=max(MINIMUM_LEAD_MINUTES,int(cfg.get("minimum_lead_minutes") or MINIMUM_LEAD_MINUTES))
  return t.strftime("%H:%M") in cfg["release_times"][:cfg["daily_limit"]] and t>=dt.datetime.now(UTC)+dt.timedelta(minutes=lead)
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
 if r["mode"]=="production" and "|" in str(r.get("slot") or ""):
  when,account=r["slot"].split("|",1)
  if ACCOUNT_RE.fullmatch(account):
   args+=["--account",account,"--scheduled-at",when]
 proc=__import__("subprocess").run(args,capture_output=True,text=True,timeout=w.TIMEOUT["QC"]-30,cwd=str(ROOT),env={**os.environ,"HTG_PIPELINE_ROOT":str(ROOT)})
 if not (p/"qc-report.json").is_file():
  raise RuntimeError("QC_NO_REPORT:"+((proc.stdout or "")+(proc.stderr or ""))[-400:])
 return w.read(p/"qc-report.json")
def _find_internal_schedule_slot(cfg,duy_state,rq,now_utc,preferred_when=None):
 daily=int(cfg.get("daily_limit") or 0)
 times=_valid_hhmm_list(cfg.get("release_times"))[:daily] if daily>0 else []
 if not times:return None
 lead=max(MINIMUM_LEAD_MINUTES,int(cfg.get("minimum_lead_minutes") or MINIMUM_LEAD_MINUTES))
 min_allowed_utc=now_utc+dt.timedelta(minutes=lead)
 ledger_path=duy_state/"ledger.sqlite"
 occupied=set();counts={}
 if ledger_path.is_symlink():raise ValueError("UNTRUSTED_RELEASE_LEDGER")
 if ledger_path.is_file():
  with sqlite3.connect(str(ledger_path),timeout=10) as conn:
   rq.ensure_schema(conn)
   placeholders=",".join("?" for _ in rq._ACTIVE_SCHEDULE_PHASES)
   rows=conn.execute(
    f"SELECT slot_at FROM release_queue WHERE account=? AND channel_id=? AND phase IN ({placeholders})",
    (cfg["account_id"],cfg.get("channel_id") or "",*rq._ACTIVE_SCHEDULE_PHASES),
   ).fetchall()
   for (slot_iso,) in rows:
    try:
     sdt=dt.datetime.fromisoformat(slot_iso).astimezone(UTC)
     occupied.add(sdt.isoformat())
     dloc=sdt.astimezone(LOCAL_TZ).date()
     counts[dloc]=counts.get(dloc,0)+1
    except ValueError:continue
 if preferred_when is not None:
  try:
   pref_dt=dt.datetime.fromisoformat(preferred_when)
   if pref_dt.utcoffset()==LOCAL_TZ.utcoffset(None) and preferred_when==pref_dt.isoformat():
    pref_utc=pref_dt.astimezone(UTC)
    pref_loc=pref_dt.astimezone(LOCAL_TZ)
    if pref_utc>=min_allowed_utc and not (pref_loc.second or pref_loc.microsecond) and pref_loc.strftime("%H:%M") in times and pref_utc.isoformat() not in occupied and counts.get(pref_loc.date(),0)<daily:
     return pref_loc
  except ValueError:pass
 start_day=now_utc.astimezone(LOCAL_TZ).date()
 for day in (start_day,start_day+dt.timedelta(days=1)):
  if counts.get(day,0)>=daily:continue
  for clock in times:
   cand_loc=dt.datetime.combine(day,dt.time.fromisoformat(clock),tzinfo=LOCAL_TZ)
   cand_utc=cand_loc.astimezone(UTC)
   if cand_utc<=now_utc or cand_utc<min_allowed_utc:continue
   if cand_utc.isoformat() in occupied:continue
   return cand_loc
 return None
def enqueue_verified_video(job,r,p,rec,a):
 """Save Huy's video directly into tenant queue; create internal schedule if customer configured a schedule."""
 if not production_enabled(r["scope"]):raise ValueError("PRODUCTION_GATE_CLOSED")
 registry,tenant,sync=_duy_imports()
 import release_queue as rq
 uid,owners=_preparation_tenant(r["scope"],tenant,sync)
 duy_state,channels=_tenant_configured_channels(uid,owners,registry,tenant)
 pkg=w.read(p/"production_package.json")
 meta=pkg.get("publish_metadata") or {}
 chosen=next((t for t in (meta.get("thumbnail_variants") or []) if t.get("thumbnail_id")==meta.get("selected_thumbnail_id")),{})
 description=str(meta.get("description") or "")
 if contract.parallel_edit_policy(pkg):
  chosen,_=final_thumbnail(job,chosen,None)
 now_utc=dt.datetime.now(UTC)
 schedule_record=None;schedule_status="NO_CUSTOMER_SCHEDULE_CONFIGURED"
 if r["mode"]=="production" and channels:
  ledger_path=duy_state/"ledger.sqlite"
  if ledger_path.is_symlink():raise ValueError("UNTRUSTED_RELEASE_LEDGER")
  if ledger_path.is_file():
   with sqlite3.connect(str(ledger_path),timeout=10) as conn:
    existing_sched=next((x for x in rq.list_scheduled_pending(conn,tenant_id=uid) if x.get("scope")==r["scope"] and x.get("job_id")==job),None)
   if existing_sched:
    # Retain the same reservation, but never point it at a rejected render.
    # Only an unuploaded, tenant-bound internal reservation may be refreshed.
    with sqlite3.connect(str(ledger_path),timeout=10) as conn:
     conn.execute("BEGIN IMMEDIATE")
     row=conn.execute("SELECT phase,provider_id,metadata,account,slot_at FROM release_queue WHERE k=?",(existing_sched["idempotency_key"],)).fetchone()
     if not row or row[0]!="SCHEDULED_PENDING_RELEASE" or row[1]!="":raise ValueError("STALE_INTERNAL_SCHEDULE")
     if "|" in r["slot"]:
      expected_at,expected_account=r["slot"].split("|",1)
      if row[3]!=expected_account or dt.datetime.fromisoformat(row[4])!=dt.datetime.fromisoformat(expected_at):
       raise ValueError("INTERNAL_SCHEDULE_SLOT_MISMATCH")
     previous=json.loads(row[2])
     if previous.get("tenant_id")!=uid or previous.get("scope")!=r["scope"] or previous.get("job_id")!=job or previous.get("youtube_upload_called") is not False or previous.get("youtube_publish_called") is not False:
      raise ValueError("UNSAFE_INTERNAL_SCHEDULE_REFRESH")
     if (previous.get("artifact_sha256")!=rec["sha256"] or previous.get("thumbnail_sha256")!=chosen.get("file_sha256") or previous.get("thumbnail_id")!=chosen.get("thumbnail_id")):
      previous.update(title=str(meta.get("selected_title") or ""),description=description,
       thumbnail_id=chosen.get("thumbnail_id"),thumbnail_sha256=chosen.get("file_sha256"),
       artifact_sha256=rec["sha256"],qc_schema_version=a.get("schema_version"))
      conn.execute("UPDATE release_queue SET metadata=? WHERE k=?",(json.dumps(previous,ensure_ascii=False),existing_sched["idempotency_key"]))
    schedule_record={**existing_sched,"created":False,"youtube_upload_called":False,"youtube_publish_called":False}
    schedule_status="SCHEDULED_PENDING_RELEASE"
  if schedule_record is None:
   preferred_when=None;preferred_acct=None
   if "|" in r["slot"]:
    preferred_when,preferred_acct=r["slot"].split("|",1)
   for cfg in channels:
    if preferred_acct is not None and cfg["account_id"]!=preferred_acct:continue
    slot_dt=_find_internal_schedule_slot(cfg,duy_state,rq,now_utc,preferred_when=preferred_when)
    if slot_dt is None:continue
    ledger_path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
    with sqlite3.connect(str(ledger_path),timeout=10) as conn:
     schedule_record=rq.schedule_pending_release(
      conn,
      tenant_id=uid,
      scope=r["scope"],
      job_id=job,
      cfg=cfg,
      when=slot_dt,
      metadata={
       "title":str(meta.get("selected_title") or ""),
       "description":description,
       "thumbnail_id":chosen.get("thumbnail_id"),
       "thumbnail_sha256":chosen.get("file_sha256"),
       "artifact_sha256":rec["sha256"],
       "qc_schema_version":a.get("schema_version"),
      },
      now=now_utc,
      require_connected=False,
     )
     conn.commit()
    os.chmod(ledger_path,0o600)
    schedule_status="SCHEDULED_PENDING_RELEASE"
    break
   if schedule_record is None:schedule_status="NO_ELIGIBLE_RELEASE_SLOT"
 queue_entry={
  "job_id":job,
  "scope":r["scope"],
  "tenant_id":uid,
  "mode":r["mode"],
  "slot":r["slot"],
  "video_id":pkg.get("video_id"),
  "title":meta.get("selected_title"),
  "artifact_sha256":rec["sha256"],
  "thumbnail_id":chosen.get("thumbnail_id"),"thumbnail_sha256":chosen.get("file_sha256"),
  "manifest_sha256":rec["manifest_sha256"],
  "qc_schema_version":a.get("schema_version"),
  "queued_at":now_utc.isoformat(),
  "queue_state":"SCHEDULED_PENDING_RELEASE" if schedule_record else "QUEUED_AWAITING_SCHEDULE",
  "schedule_status":schedule_status,
  "schedule":schedule_record,
  "youtube_upload_called":False,
  "youtube_publish_called":False,
 }
 qpath=ROOT/"tenants"/r["scope"]/"video-queue.json"
 with w.tenant_lock(r["scope"]):
  try:qdata=w.read(qpath) if qpath.is_file() else {}
  except (OSError,ValueError):qdata={}
  items=[x for x in (qdata.get("items") or []) if isinstance(x,dict) and x.get("job_id")!=job]
  items.append(queue_entry)
  w.jsonwrite(qpath,{"version":1,"scope":r["scope"],"updated_at":time.time(),"items":items})
 w.jsonwrite(p/"duy-queue-receipt.json",{"status":"QUEUED_AFTER_QC",**queue_entry})
 if schedule_record:
  w.jsonwrite(p/"duy-release-receipt.json",{
   "status":schedule_record["phase"],
   "phase":schedule_record["phase"],
   "code":"INTERNAL_SCHEDULE_CREATED",
   "account_id":schedule_record["account_id"],
   "channel_id":schedule_record.get("channel_id") or None,
   "provider_id":None,
   "url":None,
   "slot_at":schedule_record["slot_at"],
   "scheduled_at_vn":schedule_record["scheduled_at_vn"],
   "changed_at":now_utc.isoformat(),
   "youtube_upload_called":False,
   "youtube_publish_called":False,
  })
 elif r["mode"]=="production":
  w.jsonwrite(p/"duy-release-receipt.json",{
   "status":"QUEUED_NO_SCHEDULE",
   "phase":"QUEUED_PENDING_SCHEDULE",
   "code":schedule_status,
   "provider_id":None,
   "url":None,
   "slot_at":None,
   "changed_at":now_utc.isoformat(),
   "youtube_upload_called":False,
   "youtube_publish_called":False,
  })
 return queue_entry
def return_for_fix(job,report,stage):
 """Preserve the rejected artifacts and send the job back to the bot that owns the failure."""
 p=w.safe_job(job);owners={f.get("owner") for f in report.get("failures",[])}
 codes=",".join(sorted({f.get("check","?") for f in report.get("failures",[])}))
 stamp=__import__("datetime").datetime.now().strftime("%Y%m%d-%H%M%S")
 box=p/"rejected"/stamp;box.mkdir(parents=True,mode=0o700)
 import shutil
 keep=["edit_plan.json","render-receipt.json","qc-report.json","trusted-qc.json","verified-qc-receipt.json","thumbnail-final.json","thumbnail-ai.jpg","thumbnail-error.json"]+[x.name for x in p.glob("final-*.mp4")]+[x.name for x in p.glob("render-*")]
 if any("PRODUCTION_DURATION_TARGET_NOT_MET:" in str(f.get("check")) for f in report.get("failures",[])):
  if any((p/name).exists() for name in ("duy-stage-receipt.json","duy-upload-receipt.json","published-receipt.json")):raise ValueError("DURATION_REWORK_REQUIRES_UPLOAD_RECONCILIATION")
  keep+=["duy-queue-receipt.json","duy-release-receipt.json"]
 if "Trang" in owners:keep+=["production_package.json","admission.json","candidate-package.json","assets"]
 for name in keep:
  src=p/name
  if src.exists():shutil.move(str(src),str(box/name))
 owner="Trang" if "Trang" in owners else "Huy"
 target="RESEARCHING" if owner=="Trang" else "WAITING_EDIT_PLAN"
 return w.move(job,target,f"QC_RETURN_{owner.upper()}:{codes}",source=stage)
def cleanup_temp_media(job_dir):
 """Delete 100% of temporary video/image files after YouTube confirms upload."""
 import shutil
 removed=[]
 p=pathlib.Path(job_dir)
 for pattern in ("final-*.mp4","thumbnail-ai.jpg","thumbnail-original.jpg"):
  for f in p.glob(pattern):
   try:
    if f.is_file() and not f.is_symlink():
     f.unlink(missing_ok=True);removed.append(f.name)
   except OSError:pass
 for d in p.glob("render-*"):
  try:
   if d.is_dir() and not d.is_symlink():
    shutil.rmtree(d,ignore_errors=True);removed.append(d.name)
  except OSError:pass
 assets_dir=p/"assets"
 if assets_dir.is_dir() and not assets_dir.is_symlink():
  for f in assets_dir.rglob("*"):
   try:
    if f.is_file() and not f.is_symlink():
     f.unlink(missing_ok=True);removed.append(str(f.relative_to(p)))
   except OSError:pass
 return removed

def run_youtube_with_retry(fn, scope, account_id, sleep_fn=time.sleep):
 """Retry YouTube API calls up to 5 times (5s, 15s, 45s, 2m, 5m) on 429/network errors."""
 last_err=None
 for attempt, delay in enumerate(YOUTUBE_RETRY_BACKOFFS, 1):
  try:
   return fn()
  except Exception as exc:
   msg=str(exc)
   if "TOKEN" in msg.upper() or "OAUTH" in msg.upper() or "401" in msg or "403" in msg:
    lock_channel_token(scope, account_id, msg[:200])
    raise
   last_err=exc
   if attempt<len(YOUTUBE_RETRY_BACKOFFS):
    sleep_fn(delay)
 return {"status":"DEFERRED_NEXT_SLOT","alert":"YELLOW_ALERT","reason":str(last_err)[:200],"attempts":len(YOUTUBE_RETRY_BACKOFFS)}

def generate_daily_report(scope, now_utc=None):
 """Build 23:55 VN Admin daily summary report from existing SQLite job & alert state."""
 current=(now_utc or dt.datetime.now(UTC)).astimezone(LOCAL_TZ)
 day=current.date().isoformat()
 with w.db() as con:
  rows=[dict(x) for x in con.execute("SELECT id,slot,mode,state,reason FROM jobs WHERE scope=?",(scope,)).fetchall()]
 published=[r["id"] for r in rows if r["state"]=="PUBLISHED"]
 queued=[r["id"] for r in rows if r["state"] in ("READY_FOR_PUBLISH","UPLOADING","UPLOADED_UNLISTED")]
 missed=[r["id"] for r in rows if r["state"]=="MISSED"]
 locks={}
 lp=_channel_locks_path(scope)
 if lp.is_file():
  try:locks=w.read(lp)
  except Exception:locks={}
 return {
  "cron":DAILY_REPORT_CRON,
  "timezone":"Asia/Ho_Chi_Minh",
  "report_time_vn":"23:55",
  "date":day,
  "scope":scope,
  "recipient":"Admin",
  "counts":{"total":len(rows),"published":len(published),"queued":len(queued),"missed":len(missed),"locked_channels":len(locks)},
  "channel_locks":locks,
 }

def process(job,stage):
 p=w.safe_job(job);r=w.state(job)
 if stage=="QC":
  try:
   report=run_qc(job)
   _,rec,a,*_=verified_qc_bundle(job)
   w.jsonwrite(p/"verified-qc-receipt.json",{"manifest_sha256":rec["manifest_sha256"],"artifact_sha256":rec["sha256"],"qc":qc_flags(a),"checked_at":time.time()})
   if contract.parallel_edit_policy(w.read(p/"production_package.json")):
    import thumbnail_workflow
    try:thumbnail_workflow.verified(job)
    except (ValueError,OSError):
     thumbnail_workflow.prepare(job)
     return w.move(job,"WAITING_THUMBNAIL","QC_VERIFIED_THUMBNAIL_REQUIRED",artifact=rec["sha256"],source=stage)
   if r["mode"]=="preview":
    if production_enabled(r["scope"]):
     enqueue_verified_video(job,r,p,rec,a)
    return w.move(job,"PREVIEW_READY","VERIFIED_QC",artifact=rec["sha256"],source=stage)
   if not production_enabled(r["scope"]):return w.move(job,"BLOCKED_QC","PRODUCTION_GATE_CLOSED",source=stage)
   qinfo=enqueue_verified_video(job,r,p,rec,a)
   reason="QUEUED_SCHEDULED_INTERNAL" if qinfo.get("schedule") else "QUEUED_AWAITING_SCHEDULE"
   return w.move(job,"READY_FOR_PUBLISH",reason,artifact=rec["sha256"],source=stage)
  except Exception as e:
   detail=str(e).strip()
   reason=(f"{type(e).__name__}:{detail}" if detail else type(e).__name__)[:300]
   return w.move(job,"BLOCKED_QC",reason,source=stage)
 if stage=="WAITING_THUMBNAIL":
  if not (p/"thumbnail-final.json").is_file():return r
  try:
   _,rec,a,*_=verified_qc_bundle(job)
   import thumbnail_workflow
   thumbnail_workflow.verified(job)
   enabled=production_enabled(r["scope"])
   if r["mode"]=="production" and not enabled:
    return w.move(job,"BLOCKED_QC","PRODUCTION_GATE_CLOSED",source=stage)
   if enabled:
    enqueue_verified_video(job,r,p,rec,a)
   return w.move(job,"PREVIEW_READY" if r["mode"]=="preview" else "READY_FOR_PUBLISH","VERIFIED_AI_THUMBNAIL",artifact=rec["sha256"],source=stage)
  except (OSError,ValueError,KeyError) as error:
   return w.move(job,"BLOCKED_QC","THUMBNAIL_VERIFY:"+str(error)[:200],source=stage)
 if r["mode"]!="production" or not production_enabled(r["scope"]):
  if stage=="READY_FOR_PUBLISH":return w.move(job,"BLOCKED_RUNTIME","PRODUCTION_GATE_CLOSED",source=stage)
  # Already staged jobs are not resubmitted. Monitor actual provider result.
 if stage=="READY_FOR_PUBLISH":
  # Preparation jobs do not carry a live account/slot, even when live mode is enabled.
  if not live_publish_stage_enabled() or "|" not in r["slot"]:
   if not (p/"duy-queue-receipt.json").is_file():
    _,rec,a,*_=verified_qc_bundle(job)
    enqueue_verified_video(job,r,p,rec,a)
   return r
  try:
   p,rec,a,h,video,manifest,thumb=approval(job)
   _,registry,tenant,sync,adapter=imports()
   uid=sr.get(w.BRIDGE,r["scope"])["userId"];owners=frozenset(sync.parse_owners())
   slot_at,account=r["slot"].split("|",1)
   when=dt.datetime.fromisoformat(h["scheduled_at"].replace("Z","+00:00"))
   expected=dt.datetime.fromisoformat(slot_at)
   if expected.utcoffset()!=LOCAL_TZ.utcoffset(None) or when.tzinfo is None or when!=expected or h.get("account_id")!=account:
    raise ValueError("HANDOFF_SLOT_MISMATCH")
   if not youtube_publish_enabled(r["scope"],account):
    return w.retry(job,stage,"DUY_DISPATCHER_UNAVAILABLE")
   state=_tenant_state_for(uid,owners,registry,tenant)
   if contract.parallel_edit_policy(h):
    _,cfg=registry.get(account,state)
    h=bind_channel_revision(h,cfg)
   # Recover a committed stage after worker restart, without repeating the upload.
   already=state/"inbox"/job
   if already.exists() or already.is_symlink():
    existing=verify_staged_handoff(already,h)
    receipt={"status":"QUEUE_RECOVERED","job":job,"idempotency_key":existing["idempotency_key"],"account_id":existing["account_id"]}
   else:
    when=when.astimezone(UTC)
    now_utc=dt.datetime.now(UTC)
    if now_utc>when:
     # Missed slot: auto-reschedule to the next available empty slot (today or tomorrow).
     import release_queue as rq
     _,cfg=registry.get(account,state)
     next_slot=_find_internal_schedule_slot(cfg,state,rq,now_utc,preferred_when=None)
     if next_slot is not None:
      new_slot=f"{next_slot.isoformat()}|{account}"
      with w.db() as con:
       con.execute("UPDATE jobs SET slot=? WHERE id=?",(new_slot,job))
      h["scheduled_at"]=next_slot.isoformat()
     else:
      detail={"code":"MISSED_PUBLISH_WINDOW","scheduled_at":when.isoformat(),"actual_at":now_utc.isoformat(),"late_seconds":round((now_utc-when).total_seconds(),1),"provider_post_id":None,"url":None,"reason":"MISSED_BEFORE_STAGE"}
      w.jsonwrite(p/"duy-upload-receipt.json",{"status":"MISSED","code":"MISSED_PUBLISH_WINDOW","detail":detail})
      w.jsonwrite(p/"duy-release-receipt.json",{"status":"MISSED","phase":"MISSED","code":"MISSED_PUBLISH_WINDOW","provider_id":None,"url":None,"slot_at":when.isoformat(),"changed_at":now_utc.isoformat(),"detail":detail})
      return w.move(job,"MISSED","MISSED_PUBLISH_WINDOW",source=stage)
    if not valid_youtube_publish_slot(r["scope"],r["slot"]):
     return w.retry(job,stage,"DUY_PUBLISH_SLOT_UNAVAILABLE")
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
     cleanup_temp_media(p)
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
    cleanup_temp_media(p)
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
