#!/usr/bin/env python3
"""Giám sát HT-GROUP trong 24 giờ — chỉ đọc nguồn, ghi bằng chứng mỗi phút.

Mỗi lần chạy ghi ĐÚNG MỘT dòng JSON vào <out>/monitor-24h.jsonl với các trường:
at, job_count, counts, needs_action, changed, actions, errors, worker, quota, run.

Nguồn chỉ đọc:
  - <pipeline-root>/jobs.sqlite           (bảng jobs + events)
  - <monitor-dir>/orchestrator.jsonl      (bộ điều hành làm gì mỗi phút)
  - <monitor-dir>/monitor.jsonl           (cảnh báo của minute_monitor)
  - <pipeline-root>/worker-heartbeat.json (nhịp tim worker)

Không gửi job, không khởi động lại, không publish, không đọc secrets.
Không sửa bất kỳ tệp nào của nguồn: jobs.sqlite mở query_only=ON.

Dùng:
  monitor_24h.py --once
  monitor_24h.py --interval 60
"""

import argparse
import datetime as dt
import fcntl
import json
import os
import pathlib
import sqlite3
import sys
import tempfile
import time
import uuid

SCHEMA_VERSION = 1
VN_TZ = dt.timezone(dt.timedelta(hours=7))
# Nhịp tim worker cũ hơn ngưỡng này thì coi là OFFLINE (cùng ngưỡng minute_monitor.py:176).
WORKER_STALE_SECONDS = 120
# Bộ điều hành chạy mỗi 60 giây; cũ hơn ngưỡng này là dấu hiệu LaunchAgent đã dừng.
ORCHESTRATOR_STALE_SECONDS = 180
MONITOR_STALE_SECONDS = 180
BLOCKED_PREFIX = "BLOCKED_"
BLOCKED_STATES = {BLOCKED_PREFIX + x for x in
                  ("ASSET", "RIGHTS", "RUNTIME", "QC", "TIMEOUT", "UPLOAD_UNCERTAIN")} | {"FAILED"}


# ---------------------------------------------------------------- thời gian

def now_vn():
    return dt.datetime.now(VN_TZ)


def iso(ts):
    """Mốc epoch (giây) -> chuỗi ISO +07, hoặc None."""
    if ts is None:
        return None
    return dt.datetime.fromtimestamp(float(ts), VN_TZ).isoformat(timespec="seconds")


def minute_key(moment):
    return moment.replace(second=0, microsecond=0).isoformat(timespec="minutes")


def age(ts):
    if ts is None:
        return None
    return round(max(0.0, time.time() - float(ts)), 1)


# ---------------------------------------------------------------- đọc nguồn

def read_json(path, default=None):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def tail_lines(path, want, max_bytes=512 * 1024):
    """Đọc `want` dòng JSON cuối của tệp jsonl mà không nạp cả tệp."""
    try:
        with path.open("rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            start = max(0, size - max_bytes)
            fh.seek(start)
            blob = fh.read()
    except OSError:
        return []
    lines = blob.splitlines()
    if start > 0 and lines:
        lines = lines[1:]  # dòng đầu có thể bị cắt dở
    out = []
    for raw in lines[-want:]:
        try:
            out.append(json.loads(raw))
        except ValueError:
            continue
    return out


def open_jobs_db(pipeline_root):
    """Mở jobs.sqlite ở chế độ chỉ đọc.

    Ổ này bật WAL, mà kết nối mode=ro không đọc được WAL khi thiếu quyền ghi lên
    tệp -wal (xem infra/htg-pipeline/minute_monitor.py:40-42). Vì vậy mở mode=rw
    nhưng đặt PRAGMA query_only=ON ngay lập tức và không phát lệnh ghi nào.
    """
    uri = (pipeline_root / "jobs.sqlite").resolve().as_uri() + "?mode=rw"
    conn = sqlite3.connect(uri, uri=True, timeout=5)
    conn.execute("PRAGMA query_only=ON")
    conn.row_factory = sqlite3.Row
    return conn


def read_jobs(conn):
    rows = conn.execute(
        "SELECT id,slot,state,reason,attempt,updated,heartbeat FROM jobs ORDER BY state,slot"
    ).fetchall()
    return [dict(r) for r in rows]


def read_events(conn, after_seq):
    rows = conn.execute(
        "SELECT seq,job,old_state,new_state,reason,at FROM events WHERE seq>? ORDER BY seq LIMIT 200",
        (int(after_seq),),
    ).fetchall()
    return [dict(r) for r in rows]


def read_max_event_seq(conn):
    row = conn.execute("SELECT COALESCE(MAX(seq),0) FROM events").fetchone()
    return int(row[0]) if row else 0


def read_monitor_warnings(monitor_dir):
    last = tail_lines(monitor_dir / "monitor.jsonl", 1)
    if not last:
        return {"at": None, "age_seconds": None, "warnings": []}
    line = last[0]
    return {"at": line.get("timestamp"), "warnings": list(line.get("warnings") or [])}


def read_orchestrator(monitor_dir, since_epoch):
    """Trả các vòng của bộ điều hành trong cửa sổ quan sát + vòng mới nhất."""
    lines = tail_lines(monitor_dir / "orchestrator.jsonl", 60)
    if not lines:
        return {"cycles": [], "latest": None}
    latest = lines[-1]
    window = [x for x in lines if isinstance(x.get("at"), (int, float)) and x["at"] >= since_epoch]
    return {"cycles": window, "latest": latest}


def read_worker(pipeline_root):
    hb = read_json(pipeline_root / "worker-heartbeat.json", {}) or {}
    seconds = age(hb.get("at"))
    online = seconds is not None and seconds <= WORKER_STALE_SECONDS
    return {
        "status": "ONLINE" if online else "OFFLINE",
        "heartbeat_age_seconds": seconds,
        "heartbeat_at": iso(hb.get("at")),
        "reported_status": hb.get("status"),
    }


# ---------------------------------------------------------------- phân tích

def count_states(jobs):
    counts = {}
    for job in jobs:
        state = str(job.get("state") or "UNKNOWN")
        counts[state] = counts.get(state, 0) + 1
    return dict(sorted(counts.items()))


def diff_changes(events, prev_states):
    """Job đổi trạng thái kể từ lần trước: ưu tiên bảng events, bù bằng so ảnh chụp."""
    changed, seen = [], set()
    for event in events:
        job_id = event.get("job")
        if not job_id or job_id in seen:
            continue
        seen.add(job_id)
        changed.append({
            "id": job_id,
            "from": event.get("old_state"),
            "to": event.get("new_state"),
            "at": iso(event.get("at")),
            "reason": (str(event.get("reason"))[:120] if event.get("reason") else None),
        })
    return changed


def stale_state_changes(jobs, prev_states):
    """Bù cho trường hợp trạng thái đổi mà bảng events không có dòng tương ứng."""
    out = []
    for job in jobs:
        before = prev_states.get(job["id"])
        if before is not None and before != job.get("state"):
            out.append({"id": job["id"], "from": before, "to": job.get("state"),
                        "at": iso(job.get("updated")), "reason": None})
    return out


def collect_actions(cycles):
    """Hành động bộ điều hành đã thực sự làm trong cửa sổ (bỏ qua vòng không làm gì)."""
    actions = []
    for cycle in cycles:
        for item in cycle.get("applied") or []:
            # orchestrator.py ghi "created" khi tạo nhiệm vụ thay thế và không ghi tên
            # hành động; suy ra tên từ chính bằng chứng để báo cáo không bị rỗng.
            name = item.get("action") or item.get("decision")
            if not name and item.get("created"):
                name = "create_replacement"
            if not name and item.get("state_after"):
                name = "requeue"
            entry = {"at": iso(cycle.get("at")), "id": item.get("id"), "action": name}
            if item.get("created"):
                entry["created"] = item.get("created")
            if item.get("state_after"):
                entry["state_after"] = item.get("state_after")
            if item.get("error"):
                entry["error"] = str(item["error"])[:160]
            if item.get("skipped"):
                entry["skipped"] = item["skipped"]
            actions.append(entry)
    return actions


def quota_of(latest_orchestrator):
    if not latest_orchestrator:
        return {"qualified": None, "target": 3, "missing": None,
                "orchestrator_age_seconds": None, "source": "orchestrator.jsonl"}
    q = latest_orchestrator.get("quota") or {}
    return {
        "qualified": q.get("qualified"),
        "target": q.get("target") if q.get("target") is not None else 3,
        "missing": q.get("missing"),
        "orchestrator_age_seconds": age(latest_orchestrator.get("at")),
        "source": "orchestrator.jsonl",
    }


def build_errors(jobs, worker, orchestrator, monitor, read_errors):
    """Lỗi đang tồn tại ở phút này, kèm mã ổn định để biết lỗi nào MỚI."""
    errors = [{"code": code, "kind": kind, "detail": None} for kind, code in read_errors]
    for warning in monitor["warnings"]:
        code = str(warning)[:200]
        kind = code.split(":", 1)[0].lower() or "monitor_warning"
        errors.append({"code": code, "kind": kind, "detail": None})
    monitor_age = None
    if monitor.get("at"):
        try:
            monitor_age = (now_vn() - dt.datetime.fromisoformat(monitor["at"])).total_seconds()
        except ValueError:
            monitor_age = None
    if monitor_age is not None and monitor_age > MONITOR_STALE_SECONDS:
        errors.append({"code": "MONITOR_STALE", "kind": "monitor_stale",
                       "detail": f"monitor.jsonl cũ {round(monitor_age)}s"})
    if worker["status"] == "OFFLINE":
        errors.append({"code": "WORKER_HEARTBEAT_STALE", "kind": "worker",
                       "detail": f"nhịp tim {worker['heartbeat_age_seconds']}s"})
    orch_age = age(orchestrator.get("at")) if orchestrator else None
    if orch_age is None:
        errors.append({"code": "ORCHESTRATOR_NO_CYCLE", "kind": "orchestrator",
                       "detail": "không đọc được orchestrator.jsonl"})
    elif orch_age > ORCHESTRATOR_STALE_SECONDS:
        errors.append({"code": "ORCHESTRATOR_STALE", "kind": "orchestrator",
                       "detail": f"vòng mới nhất cũ {round(orch_age)}s"})
    for job in jobs:
        state = str(job.get("state") or "")
        reason = str(job.get("reason") or "")
        if state in BLOCKED_STATES and "ERROR" in reason.upper():
            errors.append({"code": f"JOB_ERROR:{job['id']}", "kind": "job",
                           "detail": reason[:160]})
    # Bỏ mã trùng, giữ thứ tự xuất hiện.
    unique, seen = [], set()
    for item in errors:
        if item["code"] in seen:
            continue
        seen.add(item["code"])
        unique.append(item)
    return unique


# ---------------------------------------------------------------- ghi bằng chứng

def atomic_write(path, text, mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w", encoding="utf-8") as fh:
        fh.write(text)
        name = fh.name
    os.chmod(name, mode)
    os.replace(name, path)


def already_logged(path, key):
    """Chống ghi trùng: mốc phút đã có dòng thì bỏ qua."""
    for line in tail_lines(path, 3):
        if str(line.get("at", ""))[:16] == key[:16]:
            return True
    return False


def build_record(args, state):
    moment = now_vn()
    key = minute_key(moment)
    pipeline_root = args.pipeline_root
    monitor_dir = args.monitor_dir
    read_errors = []
    jobs = []
    events = []
    baseline_layout = state.get("last_event_seq") is None
    try:
        conn = open_jobs_db(pipeline_root)
        try:
            jobs = read_jobs(conn)
            baseline = state.get("last_event_seq")
            if baseline is None:
                # Lần chạy đầu: lấy mốc hiện tại làm gốc, không kể 148 sự kiện cũ là "thay đổi".
                current_seq = read_max_event_seq(conn)
                state["last_event_seq"] = current_seq
                events = []
            else:
                events = read_events(conn, baseline)
                if events:
                    state["last_event_seq"] = max(int(e["seq"]) for e in events)
        finally:
            conn.close()
    except sqlite3.Error as exc:
        read_errors.append(("sqlite", f"SQLITE_{type(exc).__name__}"))
    except OSError as exc:
        read_errors.append(("sqlite", f"SQLITE_{type(exc).__name__}"))

    since_epoch = state.get("last_record_epoch")
    since_epoch = (float(since_epoch) - 5) if since_epoch else (time.time() - 300)
    orch = read_orchestrator(monitor_dir, since_epoch)
    latest = orch["latest"]
    monitor = read_monitor_warnings(monitor_dir)
    worker = read_worker(pipeline_root)

    prev_states = state.get("prev_states") or {}
    changed = diff_changes(events, prev_states) if events else stale_state_changes(jobs, prev_states)
    if events:
        covered = {c["id"] for c in changed}
        changed += [c for c in stale_state_changes(jobs, prev_states) if c["id"] not in covered]

    errors = build_errors(jobs, worker, latest, monitor, read_errors)
    previous_codes = set(state.get("active_errors") or [])
    new_errors = [e for e in errors if e["code"] not in previous_codes]

    counts = count_states(jobs)
    record = {
        "schema": SCHEMA_VERSION,
        "at": moment.isoformat(timespec="seconds"),
        "minute": key,
        "job_count": len(jobs),
        "counts": counts,
        "needs_action": (latest or {}).get("counts", {}).get("needs_action") if latest else None,
        "changed": changed,
        "actions": collect_actions(orch["cycles"]),
        "errors": new_errors,
        "worker": worker,
        "quota": quota_of(latest),
        "run": {
            "id": state.setdefault("run_id", str(uuid.uuid4())),
            "invocation": str(uuid.uuid4()),
            "agent": "com.htgroup.rakazo-monitor24h",
            "pid": os.getpid(),
            "mode": "interval" if args.interval else "once",
        },
        "sources": {
            "pipeline_root": str(pipeline_root),
            "monitor_dir": str(monitor_dir),
            "orchestrator_cycles_in_window": len(orch["cycles"]),
            "orchestrator_age_seconds": age((latest or {}).get("at")),
        },
        "notes": [],
    }
    if read_errors:
        record["notes"].append("không đọc được jobs.sqlite: " + ",".join(c for _, c in read_errors))
    if baseline_layout or not state.get("prev_states"):
        record["notes"].append("dòng gốc: changed rỗng vì chưa có lần chạy trước để so")
    state["active_errors"] = [e["code"] for e in errors]
    state["prev_states"] = {j["id"]: j.get("state") for j in jobs}
    state["last_record_epoch"] = moment.timestamp()
    state["last_minute"] = key
    return record


def run_once(args):
    out_dir = args.output
    out_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    log_path = out_dir / "monitor-24h.jsonl"
    state_path = out_dir / "state.json"
    lock_path = out_dir / ".lock"

    moment = now_vn()
    key = minute_key(moment)
    if already_logged(log_path, key):
        print(json.dumps({"skipped": "MINUTE_ALREADY_LOGGED", "minute": key}, ensure_ascii=False))
        return 0

    lock_fh = lock_path.open("a+")
    try:
        try:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            print(json.dumps({"skipped": "ANOTHER_RUN_ACTIVE", "minute": key}, ensure_ascii=False))
            return 0
        state = read_json(state_path, {}) or {}
        if state.get("last_minute") == key:
            print(json.dumps({"skipped": "MINUTE_ALREADY_LOGGED", "minute": key}, ensure_ascii=False))
            return 0
        record = build_record(args, state)
        line = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
        if args.dry_run:
            print(line)
            return 0
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(line + "\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(log_path, 0o600)
        atomic_write(state_path, json.dumps(state, ensure_ascii=False, indent=2) + "\n")
        atomic_write(out_dir / "latest.json", json.dumps(record, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps({"logged": record["at"], "job_count": record["job_count"],
                          "changed": len(record["changed"]), "actions": len(record["actions"]),
                          "errors": len(record["errors"])}, ensure_ascii=False))
        return 0
    finally:
        try:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        lock_fh.close()


def default_roots():
    repo = pathlib.Path(__file__).resolve().parents[2]
    return repo, repo / "data/operator/htg-pipeline-v3-20261130", repo / "data/operator/htg-minute-monitor"


def main(argv=None):
    repo, pipeline_root, monitor_dir = default_roots()
    parser = argparse.ArgumentParser(description="Giám sát HT-GROUP 24 giờ (chỉ đọc)")
    parser.add_argument("--once", action="store_true", help="chạy một lần rồi thoát")
    parser.add_argument("--interval", type=int, default=0,
                        help="chạy lặp mỗi N giây (thường 60); bỏ trống cùng --once")
    parser.add_argument("--output", type=pathlib.Path, default=repo / "data/operator/lenh07/24h")
    parser.add_argument("--pipeline-root", type=pathlib.Path, default=pipeline_root)
    parser.add_argument("--monitor-dir", type=pathlib.Path, default=monitor_dir)
    parser.add_argument("--dry-run", action="store_true", help="in dòng JSON, không ghi tệp")
    args = parser.parse_args(argv)
    args.output = args.output.resolve()
    args.pipeline_root = args.pipeline_root.resolve()
    args.monitor_dir = args.monitor_dir.resolve()
    if not args.once and args.interval <= 0:
        parser.error("cần --once hoặc --interval N")
    if args.interval and not args.once:
        print(json.dumps({"loop": args.interval, "output": str(args.output)}, ensure_ascii=False))
        while True:
            try:
                run_once(args)
            except Exception as exc:  # lỗi lạ không được làm chết vòng giám sát
                print(json.dumps({"loop_error": type(exc).__name__}, ensure_ascii=False),
                      file=sys.stderr)
            time.sleep(max(1, args.interval))
    return run_once(args)


if __name__ == "__main__":
    sys.exit(main())
