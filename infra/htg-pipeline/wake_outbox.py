"""Publish only current, committed SQLite events to the native server queue."""
import hashlib,math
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
