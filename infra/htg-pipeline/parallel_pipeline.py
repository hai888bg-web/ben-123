"""Scoped allocation for revision 3. Existing jobs retain their admitted revision."""
from __future__ import annotations

import datetime as dt
import itertools
import math
import threading
from pathlib import Path

import workflow as w
import source_policy as policy

TZ = dt.timezone(dt.timedelta(hours=7))
WAKE = threading.Event()
_LOCKS = {}
_GUARD = threading.Lock()


def local_day():
    return dt.datetime.now(TZ).date()


def _stamp(entry, tenant):
    stamp = entry.get("ready_at")
    if isinstance(stamp, str):
        try:
            return dt.datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()
        except ValueError:
            pass
    # Legacy verified assets have no ready_at. Use the actual file's mtime.
    try:
        import asset_warehouse as aw
        return aw._resolve_safe_asset_path(tenant/"assets", entry["relative_path"]).stat().st_mtime
    except (OSError, ValueError, KeyError):
        return 0.0


def order_files(scope, files, day=None):
    today = day or local_day()
    tenant = w.ROOT/"tenants"/scope
    rows = []
    for file in files:
        stamp = _stamp(file, tenant)
        carry = dt.datetime.fromtimestamp(stamp, TZ).date() < today
        rows.append((carry, stamp, str(file["source_id"]), dict(file, carryover=carry)))
    return [row[-1] for row in sorted(rows, key=lambda r:r[:3])]


def _available(scope, job=None):
    """Only real, independently verified, unused, distinct video files."""
    import asset_warehouse as aw
    tenant = w.ROOT/"tenants"/scope
    with aw.tenant_lock(scope):
        catalog = aw._read_optional_json(tenant/"source-catalog.json", {})
        inv = aw._read_optional_json(tenant/"approved-assets.json", {}).get("assets", {})
        rights = aw._read_optional_json(tenant/"rights-evidence.json", {})
        usage = aw._read_optional_json(tenant/"case-usage.json", {})
        cases = catalog.get("cases", {})
        reserved = {e.get("sha256") for cid,c in cases.items() if usage.get(cid) not in (None,job)
                    for e in c.get("files", [])}
        out = []
        for cid, case in cases.items():
            if usage.get(cid) not in (None, job):
                continue
            files = case.get("files", [])
            if not files or len(files)>5:
                continue
            hashes = {f.get("sha256") for f in files}
            if None in hashes or len(hashes)!=len(files) or hashes & reserved:
                continue
            if not all(policy.duration_ok(f.get("duration_seconds"),3) and
                       f.get("raw_classification","CONTINUOUS")=="CONTINUOUS" and
                       (rec:=inv.get(f.get("asset_ref"),{})).get("file_sha256")==f["sha256"] and
                       rec.get("integrity_verified") is True and rec.get("rights_verified") is True and
                       aw.infer_asset_state(f,rec,rights,tenant)=="ready_for_handoff"
                       for f in files):
                continue
            out.append({"case_id":cid,"case":case,"files":files,
                        "stamp":min(_stamp(f,tenant) for f in files),
                        "reserved":usage.get(cid)==job and job is not None})
        return sorted(out,key=lambda x:(not x["reserved"],x["stamp"],x["case_id"]))


def select(scope, job):
    """Pick the oldest feasible group; prefer reserved cases after interruption.
    Selection is FIFO, presentation order is separately new-first.
    """
    import package_builder as builder
    rows = _available(scope, job)
    reserved = [r for r in rows if r["reserved"]]
    # Bounded candidate window, preserving FIFO. Cases may contain multiple originals.
    rows = rows[:32]
    if len(reserved)>5:
        return None
    for oldest in range(len(rows)):
        for size in range(1,min(5,len(rows)-oldest)+1):
            for tail in itertools.combinations(rows[oldest+1:],size-1):
                group = [rows[oldest],*tail]
                if any(r not in group for r in reserved):
                    continue
                files = [f for r in group for f in r["files"]]
                if not 2<=len(files)<=5:
                    continue
                try:
                    policy.validate_sources(files,revision=3)
                    builder.plan_timing([f["duration_seconds"] for f in files],3)
                except ValueError:
                    continue
                return group
    return None


BACKFILL_WINDOW_DAYS = 60


def backfill_60_days(scope, needed_count, now_ts=None):
    """Scan up to 60 days back in tenant catalog/assets to backfill missing stock without stopping."""
    if needed_count <= 0:
        return []
    import asset_warehouse as aw
    tenant = w.ROOT / "tenants" / scope
    cutoff = (now_ts if now_ts is not None else w.now()) - BACKFILL_WINDOW_DAYS * 86400
    with aw.tenant_lock(scope):
        catalog = aw._read_optional_json(tenant / "source-catalog.json", {})
        inv = aw._read_optional_json(tenant / "approved-assets.json", {}).get("assets", {})
        usage = aw._read_optional_json(tenant / "case-usage.json", {})
        cases = catalog.get("cases", {})
        candidates = []
        for cid, case in cases.items():
            if usage.get(cid) is not None:
                continue
            for f in case.get("files", []):
                stamp = _stamp(f, tenant)
                if stamp < cutoff:
                    continue
                rec = inv.get(f.get("asset_ref"), {})
                if policy.duration_ok(f.get("duration_seconds"), 3) and rec.get("rights_verified") is True:
                    candidates.append({"case_id": cid, "source_id": f.get("source_id"), "sha256": f.get("sha256"), "stamp": stamp})
        candidates.sort(key=lambda x: x["stamp"], reverse=True)
        return candidates[:needed_count]


def quota(scope, plan):
    """Stock target is today's quota x five; auto-backfill up to 60 days when short."""
    if not isinstance(plan,dict) or plan.get("status")!="READY":
        return {"status":"CHANNEL_PLAN_UNAVAILABLE"}
    total=plan.get("total_videos_per_day")
    if type(total) is not int or total<0:
        return {"status":"CHANNEL_PLAN_UNAVAILABLE"}
    ready={f["sha256"] for row in _available(scope) for f in row["files"]}
    assigned=set()
    day=str(plan.get("date") or local_day())
    # Count today's reservations even after package admission; never count a prior day's spent sources.
    with w.db() as con:
        rows=con.execute("SELECT id,slot FROM jobs WHERE scope=? AND mode='production' AND state NOT IN ('CANCELLED','ARCHIVED')",(scope,)).fetchall()
    for row in rows:
        if not row["slot"].startswith(day):
            continue
        p=w.safe_job(row["id"])
        for name in ("production_package.json","candidate-package.json"):
            try:
                package=w.read(p/name)
                assigned.update(f["file_sha256"] for f in package.get("sources",[]) if f.get("file_sha256"))
                break
            except (OSError,ValueError,KeyError):
                continue
    missing = max(0, total * 5 - len(ready | assigned))
    backfill = backfill_60_days(scope, missing) if missing > 0 else []
    return {"status":"READY","date":day,"quota":total,"stock_target":total*5,
            "unused_ready":len(ready),"assigned_today":len(assigned),
            "download_missing":missing,"backfill_window_days":BACKFILL_WINDOW_DAYS,
            "backfill_candidates":backfill}


def prepare(job):
    """Called only under the existing job lock; independent scope locks prevent double allocation."""
    import package_builder as builder
    r=w.state(job)
    if w.policy_revision(job)<3 or r["state"]!="RESEARCHING":
        return False
    scope=r["scope"]; p=w.safe_job(job)
    with _GUARD:
        lock=_LOCKS.setdefault(scope,threading.Lock())
    if not lock.acquire(blocking=False):
        return False
    try:
        if (p/"candidate-package.json").exists() or (p/"production_package.json").exists():
            return True
        group=select(scope,job)
        if not group:
            return False
        ordered=order_files(scope,[f for x in group for f in x["files"]])
        opener=ordered[0]
        main=next(x for x in group if any(f["source_id"]==opener["source_id"] for f in x["files"]))
        selected=[main]+[x for x in group if x is not main]
        # Titles use only registered case descriptions; no invented incident or factual claim.
        label=" / ".join(str(x["case"].get("incident") or x["case"].get("agency") or "Police bodycam") for x in selected)
        label=" ".join(label.split())[:68]
        titles=[prefix+label for prefix in ("Bodycam: ","Police bodycam: ","Bodycam footage: ","Police encounters: ","Bodycam compilation: ")]
        request={"case_id":main["case_id"],"additional_case_ids":[x["case_id"] for x in selected[1:]],
                 "titles":titles,"selected_title":titles[0],"description":label,
                 "batch_id":"batch-"+job,"ticket_id":"ticket-"+job,"video_id":"video-"+job,
                 "opener":{"anchor_seconds":5,"hook_rationale":"Opening verified source footage","event_promise":label}}
        try:
            package=builder.build(job,request)
        except (ValueError,OSError,KeyError) as exc:
            # A concurrent submission or a changed file is not success; retry with fresh inventory.
            w.jsonwrite(p/"allocation-error.json",{"code":type(exc).__name__,"reason":str(exc)[:240],"at":w.now()})
            return False
        w.jsonwrite(p/"candidate-package.json",package)
        return True
    finally:
        lock.release()


def asset_ready():
    WAKE.set()
