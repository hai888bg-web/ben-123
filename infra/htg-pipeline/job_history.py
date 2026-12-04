"""Durable, scoped job history and non-destructive retirement."""
import pathlib,re,sqlite3,time
import workflow as w

ARCHIVE_AFTER=24*3600
SCAN_INTERVAL=3600
_next_scan=0.0
CLOSED={"ARCHIVED","CANCELLED","PUBLISHED","PREVIEW_READY","MISSED","FAILED"}
PUBLISH_STATES={"READY_FOR_PUBLISH","UPLOADING","UPLOADED_UNLISTED","BLOCKED_UPLOAD_UNCERTAIN"}
PUBLISH_FILES=("duy-queue-receipt.json","duy-stage-receipt.json","duy-upload-receipt.json","duy-release-receipt.json","published-receipt.json")

def ensure(con):
    # One idempotent additive SQLite migration. Events remain the audit source.
    con.execute("""CREATE TABLE IF NOT EXISTS job_history(
      event_seq INTEGER PRIMARY KEY,job_id TEXT NOT NULL,scope TEXT NOT NULL,
      previous_state TEXT,state TEXT NOT NULL,reason TEXT,recorded_at REAL NOT NULL)""")
    con.execute("CREATE INDEX IF NOT EXISTS job_history_scope_job ON job_history(scope,job_id,recorded_at)")
    con.execute("""CREATE TRIGGER IF NOT EXISTS htg_job_history_events AFTER INSERT ON events
      WHEN substr(NEW.new_state,1,8)='BLOCKED_' OR NEW.new_state IN ('FAILED','MISSED','ARCHIVED','CANCELLED')
      BEGIN
       INSERT OR IGNORE INTO job_history(event_seq,job_id,scope,previous_state,state,reason,recorded_at)
       SELECT NEW.seq,j.id,j.scope,NEW.old_state,NEW.new_state,NEW.reason,NEW.at FROM jobs j WHERE j.id=NEW.job;
      END""")
    con.execute("""INSERT OR IGNORE INTO job_history(event_seq,job_id,scope,previous_state,state,reason,recorded_at)
      SELECT e.seq,j.id,j.scope,e.old_state,e.new_state,e.reason,e.at FROM events e JOIN jobs j ON j.id=e.job
      WHERE substr(e.new_state,1,8)='BLOCKED_' OR e.new_state IN ('FAILED','MISSED','ARCHIVED','CANCELLED')""")

def initialize():
    with w.db() as con:ensure(con)

def history(scope,limit=100):
    if not isinstance(scope,str) or not re.fullmatch(r"[0-9a-f]{64}",scope):return []
    with w.db() as con:
        if not con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='job_history'").fetchone():return []
        return [dict(x) for x in con.execute(
            "SELECT job_id,previous_state,state,reason,recorded_at,event_seq FROM job_history WHERE scope=? ORDER BY event_seq DESC LIMIT ?",(scope,limit))]

def retirement_blocker(r):
    # Never pretend an accepted or uncertain external upload was stopped.
    p=w.safe_job(r["id"])
    if r["state"] in PUBLISH_STATES or r.get("retry_stage") in PUBLISH_STATES or any((p/name).exists() for name in PUBLISH_FILES):
        return "PUBLISH_RECONCILIATION_REQUIRED"
    return None

def _stop_worker_tasks(r):
    # New tasks name their job. Legacy active tasks can be resolved from the
    # exact current revision/stage/deadline. The existing consumed marker makes
    # renew/input/output/complete fail closed and the worker stops its own child.
    base=w.BRIDGE/"worker-v1/tasks"
    if not base.is_dir():return
    candidates=set()
    stage=r["state"]
    if stage in ("ANALYZING","RENDERING") and r["deadline"] is not None:
        p=w.safe_job(r["id"])
        attempt=w._analysis_attempt(p,r["attempt"]) if stage=="ANALYZING" else w._render_attempt(p,r["attempt"])
        old=w._find_worker_task_dir(r["id"],r,stage,attempt)
        if old is not None:candidates.add(old)
    for d in base.iterdir():
        if d.is_symlink() or not d.is_dir() or not re.fullmatch(r"[0-9a-f]{64}",d.name):continue
        req=d/"request.json"
        if req.is_symlink() or not req.is_file():continue
        try:data=w.read(req)
        except (OSError,ValueError):continue
        if data.get("jobId")==r["id"] and data.get("scope")==r["scope"]:candidates.add(d)
    for d in candidates:
        if (d/"result.json").is_file() or (d/"consumed").exists():continue
        w.jsonwrite(d/"cancelled.json",{"job_id":r["id"],"scope":r["scope"],"at":w.now()})
        # Marker, not deletion: keeps inputs/outputs and prevents new leases.
        w.jsonwrite(d/"consumed",{"reason":"JOB_RETIRED","at":w.now()})

def retire(job,scope,expected_revision,*,archive=False,clock=None):
    if type(expected_revision) is not int or expected_revision<1:raise ValueError("INVALID_EXPECTED_REVISION")
    if w.state(job)["scope"]!=scope:raise ValueError("DENIED")
    with w.job_lock(job),w.db() as con:
        con.execute("BEGIN IMMEDIATE")
        r=w.row(con,job)
        if r["scope"]!=scope:raise ValueError("DENIED")
        rev=con.execute("SELECT MAX(seq) FROM events WHERE job=?",(job,)).fetchone()[0]
        if rev!=expected_revision:raise ValueError("STALE_JOB_REVISION")
        old=r["state"];t=w.now() if clock is None else clock
        if old in CLOSED:raise ValueError("JOB_ALREADY_CLOSED")
        if archive and (not old.startswith("BLOCKED_") or (r["updated"] or 0)>t-ARCHIVE_AFTER):
            raise ValueError("NOT_ARCHIVABLE")
        blocker=retirement_blocker(r)
        if blocker:raise ValueError(blocker)
        _stop_worker_tasks(r)
        reason="Tự động hủy do treo quá 24h" if archive else "USER_CANCELLED"
        target="ARCHIVED" if archive else "CANCELLED"
        con.execute("UPDATE jobs SET state=?,reason=?,retry_stage=NULL,wake_at=NULL,deadline=NULL,updated=?,heartbeat=? WHERE id=?",
                    (target,reason,t,t,job))
        event=con.execute("INSERT INTO events(job,at,old_state,new_state,reason) VALUES(?,?,?,?,?)",(job,t,old,target,reason))
        result={"status":target,"state":target,"job_id":job,"job_revision":event.lastrowid,"reason":reason}
    # Log only after commit; existing events and files stay intact.
    print("JOB_HISTORY",job,target,reason,flush=True)
    return result

def collect(clock=None):
    t=w.now() if clock is None else clock
    with w.db() as con:
        ensure(con)
        rows=[dict(x) for x in con.execute("""SELECT j.id,j.scope,(SELECT MAX(seq) FROM events WHERE job=j.id) AS revision
          FROM jobs j WHERE substr(j.state,1,8)='BLOCKED_' AND j.updated<=? ORDER BY j.updated""",(t-ARCHIVE_AFTER,))]
    archived=[]
    for r in rows:
        try:archived.append(retire(r["id"],r["scope"],r["revision"],archive=True,clock=t))
        except BlockingIOError:continue
        except ValueError as e:
            if str(e) not in ("STALE_JOB_REVISION","NOT_ARCHIVABLE","JOB_ALREADY_CLOSED","PUBLISH_RECONCILIATION_REQUIRED"):raise
    return archived

def maybe_collect():
    global _next_scan
    t=time.monotonic()
    if t<_next_scan:return
    collect()
    _next_scan=t+SCAN_INTERVAL
