"""Publish only current, committed SQLite events to the native server queue."""
import hashlib,json,math,time,urllib.request
import workflow as w
STATES={
 "QUEUED",
 "RESEARCHING",
 "ASSET_READY",
 "WAITING_EDIT_PLAN",
 "RETRY_WAIT",
 "QC",
 "WAITING_THUMBNAIL",
 "READY_FOR_PUBLISH",
 "UPLOADING",
 "UPLOADED_UNLISTED",
 "BLOCKED_RIGHTS",
 "BLOCKED_RUNTIME",
 "BLOCKED_ASSET",
 "BLOCKED_QC",
 "BLOCKED_TIMEOUT",
 "BLOCKED_UPLOAD_UNCERTAIN",
 "FAILED",
 "PREVIEW_READY",
 "PUBLISHED",
 "MISSED",
}
def emit(scope,cfg):
 c=cfg.get("wakeups")
 if not isinstance(c,dict) or c.get("enabled") is not True:return
 after=c.get("after")
 if type(after) not in (float,int) or not math.isfinite(after) or after<0:return
 out=w.BRIDGE/"wakeups"
 if out.is_symlink() or (out.exists() and not out.is_dir()):return
 out.mkdir(mode=0o700,parents=True,exist_ok=True)
 from publisher_bridge import production_enabled
 allow_production=production_enabled(scope)
 with w.db() as db:
  rows=[dict(x) for x in db.execute("""SELECT j.id,j.mode,j.state,j.attempt,e.seq,e.at FROM jobs j JOIN events e ON e.seq=(SELECT MAX(seq) FROM events WHERE job=j.id) WHERE j.scope=? AND e.at>=? AND e.new_state=j.state AND (j.mode='preview' OR (? AND j.mode='production')) ORDER BY e.seq LIMIT 1000""",(scope,after,allow_production))]
 for r in rows:
  if r["state"] not in STATES:continue
  k=hashlib.sha256("|".join([scope,r["id"],str(r["seq"]),r["state"],r["mode"]]).encode()).hexdigest()
  f=out/(k+".json")
  if not f.exists():w.jsonwrite(f,{"version":1,"key":k,"scope":scope,"job_id":r["id"],"mode":r["mode"],"state":r["state"],"seq":r["seq"],"at":r["at"],"attempt":r["attempt"]})


def dispatch_webhook(url, payload, scope, job_id=None, timeout=4.5, retry_delays=(1.0, 1.0, 1.0), sleep_fn=time.sleep):
 """Send webhook with <5s timeout and 3x1s retries; on failure write directly to job_history DB so Huy sees it."""
 body = json.dumps(payload).encode("utf-8")
 last_err = None
 for attempt, delay in enumerate(retry_delays, 1):
  try:
   req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"}, method="POST")
   with urllib.request.urlopen(req, timeout=timeout) as resp:
    if 200 <= resp.status < 300:
     return {"delivered": True, "attempts": attempt, "status": resp.status}
    last_err = f"HTTP_{resp.status}"
  except Exception as exc:
   last_err = type(exc).__name__
  if attempt < len(retry_delays):
   sleep_fn(delay)
 # Fallback: persist failure directly in job_history so Huy can scan it.
 import job_history
 with w.db() as con:
  job_history.ensure(con)
  seq = int((con.execute("SELECT COALESCE(MAX(event_seq), 0) + 1 FROM job_history").fetchone() or [1])[0])
  con.execute(
   "INSERT OR IGNORE INTO job_history(event_seq,job_id,scope,previous_state,state,reason,recorded_at) VALUES(?,?,?,?,?,?,?)",
   (seq, str(job_id or payload.get("job_id") or "webhook"), scope, "WEBHOOK_PENDING", "WEBHOOK_FAILED", f"WEBHOOK_RETRY_EXHAUSTED:{last_err}", w.now()),
  )
 return {"delivered": False, "attempts": len(retry_delays), "fallback": "job_history", "error": last_err}
