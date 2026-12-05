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
import urllib.error
import urllib.request

TERMINAL = {"PREVIEW_READY", "PUBLISHED", "MISSED", "FAILED", "BLOCKED_ASSET", "BLOCKED_RIGHTS",
            "BLOCKED_RUNTIME", "BLOCKED_QC", "BLOCKED_TIMEOUT", "BLOCKED_UPLOAD_UNCERTAIN"}
def now_iso():
    return dt.datetime.now().astimezone().isoformat(timespec="seconds")
def age(ts):
    return round(max(0, time.time() - float(ts)), 1) if ts else None
def _parse_ts(val):
    if val is None:
        return None
    if isinstance(val, (int, float)):
        v = float(val)
        return v / 1000.0 if v > 1e12 else v
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return None
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        try:
            return dt.datetime.fromisoformat(s).timestamp()
        except ValueError:
            try:
                v = float(s)
                return v / 1000.0 if v > 1e12 else v
            except ValueError:
                return None
    return None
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

def _stack_dir(root):
    env_stack = os.environ.get("HTG_STACK_DIR", "").strip()
    if env_stack:
        return pathlib.Path(env_stack).expanduser().resolve()
    return (root.parent / "HT-Group-Data" / "stack").resolve()

def _bridge_dir(stack_dir):
    env_bridge = os.environ.get("HTG_BRIDGE_ROOT", "").strip()
    if env_bridge:
        return pathlib.Path(env_bridge).expanduser().resolve()
    return (stack_dir / "data" / "htg-bridge").resolve()

def _http_probe(url, expect_json=False, timeout=3):
    if not url or not str(url).strip():
        return {"code": 0, "error": "URL_NOT_CONFIGURED"}
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    started = time.monotonic()
    try:
        with opener.open(str(url).strip(), timeout=timeout) as resp:
            code = getattr(resp, "status", None) or resp.getcode()
            body = resp.read(65536) if expect_json else b""
            out = {"code": int(code), "seconds": round(time.monotonic() - started, 3)}
            if expect_json:
                try:
                    out["json"] = json.loads(body.decode("utf-8"))
                except (ValueError, UnicodeDecodeError):
                    out["json"] = None
            return out
    except urllib.error.HTTPError as exc:
        return {"code": int(exc.code), "seconds": round(time.monotonic() - started, 3), "error": f"HTTP_{exc.code}"}
    except Exception as exc:
        return {"code": 0, "seconds": round(time.monotonic() - started, 3), "error": safe_error(exc)}

def native_stack_status(root):
    stack_dir = _stack_dir(root)
    ports_file = stack_dir / ".native-ports"
    web_file = stack_dir / ".desktop-web-url"
    out = {"stack_dir": str(stack_dir), "warnings": []}
    try:
        ports = read_json(ports_file)
    except (OSError, ValueError) as exc:
        out["error"] = f"NATIVE_PORTS_{safe_error(exc)}"
        return out
    api_port = ports.get("api")
    pg_port = ports.get("postgres")
    out["postgres_port"] = pg_port
    out["api_port"] = api_port
    try:
        web_url = web_file.read_text(encoding="utf-8").strip()
    except OSError as exc:
        web_url = ""
        out["web"] = {"code": 0, "error": f"WEB_URL_{safe_error(exc)}"}
    if api_port:
        health = _http_probe(f"http://127.0.0.1:{api_port}/health", expect_json=True)
        ready = _http_probe(f"http://127.0.0.1:{api_port}/ready", expect_json=True)
    else:
        health = {"code": 0, "error": "API_PORT_MISSING"}
        ready = {"code": 0, "error": "API_PORT_MISSING"}
    h_json = health.pop("json", None) or {}
    r_json = ready.pop("json", None) or {}
    health["ok"] = bool(health.get("code") == 200 and h_json.get("ok") is True)
    ready["ok"] = bool(ready.get("code") == 200 and r_json.get("ok") is True and r_json.get("degraded") is False)
    out["api_health"] = health
    out["api_ready"] = ready
    if web_url:
        out["web"] = _http_probe(web_url, expect_json=False)
    narration_url = os.environ.get("HTG_NARRATION_URL", "http://127.0.0.1:17493").rstrip("/")
    crawler_url = os.environ.get("HTG_CRAWLER_URL", "http://127.0.0.1:8770/healthz").strip()
    out["voicebox"] = _http_probe(f"{narration_url}/profiles", expect_json=False)
    out["crawler"] = _http_probe(crawler_url, expect_json=False)

    rw_path = pathlib.Path(os.environ.get("HTG_RAKAZO_WORKER_HEALTH", "/tmp/rakazo-worker-health.json"))
    if not rw_path.is_file():
        out["rakazo_worker"] = {"status": "MISSING"}
        out["warnings"].append("RAKAZO_WORKER_MISSING")
    else:
        try:
            rw = read_json(rw_path)
            hb_age = age(_parse_ts(rw.get("heartbeat")))
            rec_age = age(_parse_ts(rw.get("reconciled")))
            jobs_down = rw.get("jobsDownSince")
            rw_status = "OK"
            if hb_age is None or hb_age > 90:
                rw_status = "STALE"
                out["warnings"].append("RAKAZO_WORKER_STALE")
            if rec_age is None or rec_age > 300:
                rw_status = "STALE"
                out["warnings"].append("RAKAZO_WORKER_RECONCILE_STALE")
            if jobs_down is not None:
                rw_status = "DEGRADED"
                out["warnings"].append("RAKAZO_JOBS_DOWN")
            out["rakazo_worker"] = {
                "status": rw_status,
                "heartbeat_age_seconds": hb_age,
                "reconciled_age_seconds": rec_age,
                "jobs_down": jobs_down is not None,
            }
        except (OSError, ValueError) as exc:
            out["rakazo_worker"] = {"status": "ERROR", "error": safe_error(exc)}
            out["warnings"].append(f"RAKAZO_WORKER_{safe_error(exc)}")

    if not health["ok"]:
        out["warnings"].append(f"HTTP:api_health:{health.get('code', 'ERROR')}")
    if not ready["ok"]:
        out["warnings"].append(f"HTTP:api_ready:{ready.get('code', 'ERROR')}")
    if out["web"].get("code") != 200:
        out["warnings"].append(f"HTTP:web:{out['web'].get('code', 'ERROR')}")
    if out["voicebox"].get("code") != 200:
        out["warnings"].append(f"HTTP:voicebox:{out['voicebox'].get('code', 'ERROR')}")
    if out["crawler"].get("code") != 200:
        out["warnings"].append(f"HTTP:crawler:{out['crawler'].get('code', 'ERROR')}")
    return out

def stale_worker_leases(bridge_dir):
    tasks_dir = bridge_dir / "worker-v1" / "tasks"
    stale = []
    if not tasks_dir.is_dir():
        return {"stale_tasks": [], "warnings": []}
    for lease_file in tasks_dir.glob("*/lease.json"):
        task_dir = lease_file.parent
        if (task_dir / "result.json").exists() or lease_file.is_symlink():
            continue
        try:
            lease = read_json(lease_file)
        except (OSError, ValueError):
            continue
        if not isinstance(lease, dict) or lease.get("status") != "ACTIVE":
            continue
        renewed_ts = _parse_ts(lease.get("renewedAt")) or lease_file.stat().st_mtime
        lease_age = age(renewed_ts)
        if lease_age is not None and lease_age > 90:
            stale.append({"task_id": task_dir.name, "age_seconds": lease_age})
    return {
        "stale_tasks": stale,
        "warnings": [f"WORKER_LEASE_STALE:{x['task_id'][:12]}" for x in stale],
    }

def latest_bots(root=None):
    keys = ("PGHOST", "PGUSER", "PGDATABASE", "HTG_MONITOR_SPACE_ID")
    bot_names = [os.environ.get(f"HTG_MONITOR_BOT_{i}", "").strip() for i in range(1, 5)]
    if any(not os.environ.get(k, "").strip() for k in keys) or len(set(bot_names)) != 4 or not all(bot_names):
        return {"error": "BOT_MONITOR_NOT_CONFIGURED"}
    pg_port = os.environ.get("PGPORT", "").strip()
    if root is not None:
        ports_file = _stack_dir(root) / ".native-ports"
        if ports_file.is_file():
            try:
                native_pg = read_json(ports_file).get("postgres")
                if native_pg and (not pg_port or os.environ.get("HTG_STACK_DIR", "").strip()):
                    pg_port = str(native_pg)
            except (OSError, ValueError):
                pass
    if not pg_port:
        return {"error": "BOT_MONITOR_NOT_CONFIGURED"}
    env = dict(os.environ, PGPORT=pg_port, PGCONNECT_TIMEOUT="2", PGOPTIONS='-c statement_timeout=2000 -c default_transaction_read_only=on')
    sql = """BEGIN READ ONLY;
SET LOCAL app.space_id = :'space';
SELECT DISTINCT ON (b.name) b.name,r.status,r.trigger,to_char(r."createdAt"+interval '7 hours','YYYY-MM-DD HH24:MI:SS'),(r.error is not null) FROM runs r JOIN bots b ON b.id=r."botId" WHERE b.name IN (:'bot_1', :'bot_2', :'bot_3', :'bot_4') ORDER BY b.name,r."createdAt" DESC;
SELECT 'STALE_RUNS', count(*) FROM runs WHERE "spaceId" = :'space' AND status IN ('running','queued') AND "updatedAt" < NOW() - INTERVAL '15 minutes';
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
        if len(p) == 2 and p[0] == "STALE_RUNS":
            try:
                out["_stale_pg_runs"] = int(p[1])
            except ValueError:
                pass
        elif len(p) == 5:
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
    stack_dir = _stack_dir(root)
    bridge_dir = _bridge_dir(stack_dir)
    started = time.monotonic()
    state = {"timestamp": now_iso(), "interval_seconds": 60, "warnings": []}
    funcs = {"pipeline": lambda: inspect_jobs(p, previous.get("pipeline", {})),
             "native": lambda: native_stack_status(root),
             "leases": lambda: stale_worker_leases(bridge_dir),
             "bots": lambda: latest_bots(root),
             "resources": lambda: resource_status(root),
             "worker": lambda: worker_status(p)}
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
    for w_msg in state["native"].get("warnings", []):
        if w_msg not in warnings:
            warnings.append(w_msg)
    for w_msg in state["leases"].get("warnings", []):
        if w_msg not in warnings:
            warnings.append(w_msg)
    stale_pg_runs = state["bots"].pop("_stale_pg_runs", 0) if isinstance(state["bots"], dict) else 0
    if stale_pg_runs and stale_pg_runs > 0:
        warnings.append(f"STALE_PG_RUNS:{stale_pg_runs}")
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
    nat = state["native"]
    api_h = nat.get("api_health", {}).get("code", "ERR")
    api_r = "ready" if nat.get("api_ready", {}).get("ok") else str(nat.get("api_ready", {}).get("code", "ERR"))
    web_c = nat.get("web", {}).get("code", "ERR")
    pg_p = nat.get("postgres_port", "ERR")
    rw_s = nat.get("rakazo_worker", {}).get("status", "ERR")
    vb_c = nat.get("voicebox", {}).get("code", "ERR")
    cr_c = nat.get("crawler", {}).get("code", "ERR")
    lines = ["HT-GROUP | "+state["timestamp"]+" | cycle "+str(state["duration_seconds"])+"s",
             f"API {api_h}/{api_r} | WEB {web_c} | PG {pg_p} | RAKAZO_WORKER {rw_s} | VOICEBOX {vb_c} | CRAWLER {cr_c}",
             "WORKER "+str(state["worker"]),
             "JOBS:"]
    for j in state["pipeline"].get("jobs",[]):
        lines.append("  "+j["slot"]+" | "+j["state"]+" | "+str(j["reason"] or "-")+" | age "+str(j["age_seconds"])+"s")
    lines.append("BOTS: "+str(state["bots"]))
    lines.append("WARNINGS: "+(" | ".join(warnings) if warnings else "NONE"))
    atomic(out/"latest.txt","\n".join(lines)+"\n")
if __name__ == "__main__":
    main()
