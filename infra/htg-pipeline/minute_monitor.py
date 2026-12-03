#!/usr/bin/env python3
"""Read-only HT-GROUP minute monitor. No job submission, restart, publishing or secrets."""
import argparse
import concurrent.futures
import datetime as dt
import json
import logging
import logging.handlers
import os
import pathlib
import re
import shutil
import sqlite3
import subprocess
import tempfile
import time
import urllib.request

TERMINAL = {"PREVIEW_READY", "PUBLISHED", "MISSED", "FAILED", "BLOCKED_ASSET", "BLOCKED_RIGHTS",
            "BLOCKED_RUNTIME", "BLOCKED_QC", "BLOCKED_TIMEOUT", "BLOCKED_UPLOAD_UNCERTAIN"}
SERVICES = ("api", "web", "web-employee", "worker", "trang-research", "duy-channel-console",
            "supervisor", "cloudflared", "postgres")
def now_iso():
    return dt.datetime.now().astimezone().isoformat(timespec="seconds")
def age(ts):
    return round(max(0, time.time() - float(ts)), 1) if ts else None
def safe_error(e):
    return type(e).__name__
def read_json(p):
    return json.loads(p.read_text())
def atomic(path, contents):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w", encoding="utf-8") as f:
        f.write(contents)
        name = f.name
    os.chmod(name, 0o600)
    os.replace(name, path)

def inspect_jobs(p, previous):
    result = {"jobs": [], "events": [], "errors": []}
    # WAL on this Mac requires a writable handle; enforce query_only before all queries.
    with sqlite3.connect((p / "jobs.sqlite").resolve().as_uri() + "?mode=rw", uri=True, timeout=5) as c:
        c.execute("PRAGMA busy_timeout=5000")
        c.execute("PRAGMA query_only=ON")
        c.row_factory = sqlite3.Row
        rows = c.execute("SELECT id,slot,state,reason,attempt,updated,heartbeat,deadline FROM jobs ORDER BY updated DESC LIMIT 40").fetchall()
        recent_terminal = 0
        for row in rows:
            d = dict(row)
            if d["state"] in TERMINAL:
                recent_terminal += 1
                if recent_terminal > 9:
                    continue
            j = p / "jobs" / d["id"]
            d["age_seconds"] = age(d.pop("updated"))
            d["heartbeat_age_seconds"] = age(d.pop("heartbeat"))
            deadline = d.pop("deadline")
            d["deadline_remaining_seconds"] = round(deadline - time.time()) if deadline else None
            d["reason"] = str(d["reason"])[:180] if d["reason"] is not None else None
            d["artifacts"] = {k: (j / v).is_file() for k, v in (("package", "production_package.json"),
              ("admission", "admission.json"), ("analysis", "analysis-receipt.json"), ("plan", "edit_plan.json"),
              ("render", "render-receipt.json"), ("qc", "qc-report.json"), ("approval", "trusted-qc.json"))}
            d["mp4"] = [{"name": f.name, "bytes": f.stat().st_size, "age_seconds": age(f.stat().st_mtime)}
                        for f in j.glob("final-*.mp4") if f.is_file()]
            logs = list(j.glob("analysis-*.log")) + list(j.glob("render-*.log"))
            if logs:
                f = max(logs, key=lambda x: x.stat().st_mtime)
                d["last_stage_log"] = {"name": f.name, "bytes": f.stat().st_size, "age_seconds": age(f.stat().st_mtime)}
            result["jobs"].append(d)
        last_seq = int(previous.get("last_event_seq", 0))
        if last_seq:
            events = c.execute("SELECT seq,job,old_state,new_state,reason,at FROM events WHERE seq>? ORDER BY seq LIMIT 100", (last_seq,)).fetchall()
        else:
            events = list(reversed(c.execute("SELECT seq,job,old_state,new_state,reason,at FROM events ORDER BY seq DESC LIMIT 12").fetchall()))
        result["events"] = [dict(r) for r in events]
        result["last_event_seq"] = max([last_seq] + [r["seq"] for r in events])
    return result

def docker_status():
    binpath = shutil.which("docker")
    if not binpath:
        for cand in ("/opt/homebrew/bin/docker", "/usr/local/bin/docker", "/Applications/Docker.app/Contents/Resources/bin/docker"):
            if pathlib.Path(cand).is_file():
                binpath = cand
                break
    binpath = binpath or "/usr/local/bin/docker"
    prefix = os.environ.get("HTG_DOCKER_PREFIX", "").strip()
    if not prefix:
        return {"error": "DOCKER_MONITOR_NOT_CONFIGURED"}
    r = subprocess.run([binpath, "ps", "-a", "--format", "{{.Names}}\t{{.Status}}"], text=True, capture_output=True, timeout=7)
    if r.returncode != 0:
        return {"error": "DOCKER_PS_EXIT_" + str(r.returncode)}
    out = {}
    for line in r.stdout.splitlines():
        name, sep, status = line.partition("\t")
        if name.startswith(prefix) and name.endswith("-1"):
            out[name.removeprefix(prefix).removesuffix("-1")] = status[:160]
    return out

def url_status(url):
    if not url.strip():
        return {"error": "HTTP_MONITOR_NOT_CONFIGURED"}
    r = subprocess.run(["/usr/bin/curl", "--max-time", "5", "--silent", "--output", "/dev/null",
                        "--write-out", "%{http_code} %{time_total}", url], capture_output=True, text=True, timeout=7)
    parts = r.stdout.strip().split()
    return {"code": int(parts[0]) if parts and parts[0].isdigit() else 0,
            "seconds": float(parts[1]) if len(parts) > 1 else None, "exit": r.returncode}
def latest_bots():
    keys = ("PGHOST", "PGPORT", "PGUSER", "PGDATABASE", "HTG_MONITOR_SPACE_ID")
    bot_names = [os.environ.get(f"HTG_MONITOR_BOT_{i}", "").strip() for i in range(1, 5)]
    if any(not os.environ.get(k, "").strip() for k in keys) or len(set(bot_names)) != 4 or not all(bot_names):
        return {"error": "BOT_MONITOR_NOT_CONFIGURED"}
    env = dict(os.environ, PGCONNECT_TIMEOUT="2", PGOPTIONS='-c statement_timeout=2000 -c default_transaction_read_only=on')
    sql = """BEGIN READ ONLY;
SET LOCAL app.space_id = :'space';
SELECT DISTINCT ON (b.name) b.name,r.status,r.trigger,to_char(r."createdAt"+interval '7 hours','YYYY-MM-DD HH24:MI:SS'),(r.error is not null) FROM runs r JOIN bots b ON b.id=r."botId" WHERE b.name IN (:'bot_1', :'bot_2', :'bot_3', :'bot_4') ORDER BY b.name,r."createdAt" DESC;
COMMIT;"""
    bot_variables = [arg for i, name in enumerate(bot_names, 1) for arg in ("-v", f"bot_{i}={name}")]
    r = subprocess.run(["/opt/homebrew/bin/psql", "-wXqAt", "-v", "ON_ERROR_STOP=1",
                        "-v", f"space={env['HTG_MONITOR_SPACE_ID']}", *bot_variables],
                       env=env, input=sql+"\n", text=True, capture_output=True, timeout=5)
    if r.returncode != 0:
        return {"error": "PG_EXIT_" + str(r.returncode)}
    out = {}
    for line in r.stdout.splitlines():
        p = line.split("|")
        if len(p) == 5:
            out[p[0]] = {"status": p[1], "trigger": p[2], "started_vn": p[3], "has_error": p[4] == "t"}
    return out
def resource_status(root):
    d = shutil.disk_usage(root)
    r = subprocess.run(["/usr/sbin/sysctl", "-n", "vm.swapusage"], capture_output=True,text=True,timeout=3)
    m = re.search(r"used\s*=\s*([\d.]+)M", r.stdout)
    return {"disk_free_gib": round(d.free/(1024**3),2), "disk_used_gib": round(d.used/(1024**3),2),
            "swap_used_mib": float(m.group(1)) if m else None}
def worker_status(p):
    s = read_json(p / "operator-status.json")
    h = read_json(p / "worker-heartbeat.json")
    heartbeat_age = age(h.get("at"))
    # Match the native event dispatcher's 90-second heartbeat gate.
    effective_status = "STALE" if heartbeat_age is None or heartbeat_age > 90 else h.get("status")
    return {"heartbeat_age_seconds": heartbeat_age, "runtime_checked_age_seconds": age(s.get("runtime_checked")),
            "runtime": s.get("runtime", {}), "worker_status": effective_status}
def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", required=True, type=pathlib.Path)
    parser.add_argument("--output", required=True, type=pathlib.Path)
    args = parser.parse_args()
    root, out = args.root.resolve(), args.output.resolve()
    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    env_pipeline = os.environ.get("HTG_PIPELINE_ROOT", "").strip()
    p = pathlib.Path(env_pipeline).expanduser().resolve() if env_pipeline else (root / "data/operator/htg-pipeline-v3-20261130")
    previous = {}
    try:
        previous = read_json(out/"latest.json")
    except (OSError, ValueError):
        pass
    started = time.monotonic()
    state = {"timestamp": now_iso(), "interval_seconds": 60, "warnings": []}
    funcs = {"pipeline": lambda: inspect_jobs(p, previous.get("pipeline", {})), "docker": docker_status,
             "admin": lambda: url_status(os.environ.get("HTG_ADMIN_URL", "")),
             "employee": lambda: url_status(os.environ.get("HTG_EMPLOYEE_URL", "")), "bots": latest_bots,
             "resources": lambda: resource_status(root), "worker": lambda: worker_status(p)}
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        pending = {pool.submit(f): k for k,f in funcs.items()}
        for future in concurrent.futures.as_completed(pending):
            k = pending[future]
            try: state[k] = future.result()
            except Exception as e: state[k] = {"error": safe_error(e)}
    warnings = state["warnings"]
    for k in funcs:
        if state[k].get("error"):
            warnings.append(k + ":" + state[k]["error"])
    for name,status in state["docker"].items():
        if name not in SERVICES:
            continue
        if "unhealthy" in status or not status.startswith("Up"):
            warnings.append("DOCKER:" + name + ":" + status)
    if "error" not in state["docker"]:
        for name in SERVICES:
            if name not in state["docker"]:
                warnings.append("DOCKER_MISSING:" + name)
    for key in ("admin","employee"):
        if state[key].get("code") != 200:
            warnings.append("HTTP:" + key + ":" + str(state[key].get("code", "UNKNOWN")))
    w = state["worker"]
    if w.get("heartbeat_age_seconds") is None or w["heartbeat_age_seconds"] > 90:
        warnings.append("WORKER_HEARTBEAT_STALE")
    for k,v in w.get("runtime",{}).items():
        if v is not True:
            warnings.append("RUNTIME:" + k + "=false")
    for j in state["pipeline"].get("jobs", []):
        if j["state"] not in TERMINAL and j.get("age_seconds") is not None:
            if j["state"] in ("RESEARCHING","WAITING_EDIT_PLAN") and j["age_seconds"] > 300:
                warnings.append("WAITING_OVER_5MIN:" + j["slot"] + ":" + j["state"])
            if j.get("deadline_remaining_seconds") is not None and j["deadline_remaining_seconds"] < 0:
                warnings.append("DEADLINE_EXCEEDED:" + j["slot"])
    disk=state["resources"].get("disk_free_gib")
    if disk is not None and disk<10:
        warnings.append("DISK_FREE_UNDER_10_GIB")
    state["duration_seconds"] = round(time.monotonic()-started,2)
    # Per-minute compact log, capped at ~25 MiB; only the monitor's own rotated logs are removed.
    handler = logging.handlers.RotatingFileHandler(out/"monitor.jsonl", maxBytes=5*1024*1024, backupCount=4, encoding="utf-8")
    logger = logging.getLogger("htg-minute-monitor");logger.setLevel(logging.INFO);logger.addHandler(handler);logger.propagate=False
    logger.info(json.dumps(state,ensure_ascii=False,separators=(",",":")))
    handler.close();logger.removeHandler(handler)
    os.chmod(out/"monitor.jsonl",0o600)
    atomic(out/"latest.json",json.dumps(state,ensure_ascii=False,indent=2)+"\n")
    lines = ["HT-GROUP | "+state["timestamp"]+" | cycle "+str(state["duration_seconds"])+"s",
             "ADMIN "+str(state["admin"].get("code","ERROR"))+" | NV "+str(state["employee"].get("code","ERROR")),
             "WORKER "+str(state["worker"]),
             "JOBS:"]
    for j in state["pipeline"].get("jobs",[]):
        lines.append("  "+j["slot"]+" | "+j["state"]+" | "+str(j["reason"] or "-")+" | age "+str(j["age_seconds"])+"s")
    lines.append("BOTS: "+str(state["bots"]))
    lines.append("WARNINGS: "+(" | ".join(warnings) if warnings else "NONE"))
    atomic(out/"latest.txt","\n".join(lines)+"\n")
if __name__ == "__main__":
    main()
