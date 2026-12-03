#!/usr/bin/env python3
"""Tổng hợp bằng chứng giám sát 24 giờ từ monitor-24h.jsonl (chỉ đọc).

Xuất: khoảng thời gian, số phút có dữ liệu, số lần bộ điều hành hành động,
số job hồi phục, số job kẹt mới, uptime worker, và kết luận đã đủ 24 giờ hay chưa.

Dùng:
  summarize_24h.py                     # in báo cáo cho người đọc
  summarize_24h.py --json              # in JSON để máy đọc
  summarize_24h.py --out bao-cao.md    # ghi thêm báo cáo ra tệp
"""

import argparse
import datetime as dt
import json
import pathlib
import sys

VN_TZ = dt.timezone(dt.timedelta(hours=7))
TARGET_MINUTES = 1440  # 24 giờ
TARGET_SPAN_SECONDS = 24 * 3600
BLOCKED_PREFIX = "BLOCKED_"


def is_blocked(state):
    text = str(state or "")
    return text.startswith(BLOCKED_PREFIX) or text == "FAILED"


def parse_at(text):
    try:
        return dt.datetime.fromisoformat(str(text))
    except (TypeError, ValueError):
        return None


def load(path):
    records, bad = [], 0
    try:
        with path.open("r", encoding="utf-8") as fh:
            for raw in fh:
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    records.append(json.loads(raw))
                except ValueError:
                    bad += 1
    except OSError:
        return [], 0
    return records, bad


def summarize(records):
    minutes = []
    for rec in records:
        key = rec.get("minute") or str(rec.get("at"))[:16]
        minutes.append(key)
    distinct = sorted(set(minutes))
    moments = [parse_at(r.get("at")) for r in records]
    moments = [m for m in moments if m]
    first = min(moments) if moments else None
    last = max(moments) if moments else None
    span_seconds = (last - first).total_seconds() if first and last else 0.0

    actions, acted_jobs, by_action = 0, set(), {}
    for rec in records:
        for item in rec.get("actions") or []:
            actions += 1
            if item.get("id"):
                acted_jobs.add(item["id"])
            name = str(item.get("action") or "unknown")
            by_action[name] = by_action.get(name, 0) + 1

    recovered, stuck, changes = set(), set(), 0
    for rec in records:
        for item in rec.get("changed") or []:
            changes += 1
            before, after = item.get("from"), item.get("to")
            if is_blocked(before) and not is_blocked(after):
                recovered.add(item.get("id"))
            elif not is_blocked(before) and is_blocked(after):
                stuck.add(item.get("id"))

    online = offline = 0
    longest_offline = 0
    run_offline = 0
    for rec in records:
        status = (rec.get("worker") or {}).get("status")
        if status == "ONLINE":
            online += 1
            run_offline = 0
        else:
            offline += 1
            run_offline += 1
            longest_offline = max(longest_offline, run_offline)
    total = online + offline
    uptime = round(100.0 * online / total, 2) if total else None

    error_codes = {}
    for rec in records:
        for err in rec.get("errors") or []:
            code = str(err.get("code"))
            error_codes[code] = error_codes.get(code, 0) + 1

    last_record = records[-1] if records else {}
    quota = last_record.get("quota") or {}
    needs_action = [r.get("needs_action") for r in records if r.get("needs_action") is not None]

    enough = len(records) >= TARGET_MINUTES and span_seconds >= TARGET_SPAN_SECONDS
    return {
        "lines": len(records),
        "distinct_minutes": len(distinct),
        "bad_lines": 0,
        "first_at": first.isoformat(timespec="seconds") if first else None,
        "last_at": last.isoformat(timespec="seconds") if last else None,
        "span_seconds": round(span_seconds, 1),
        "span_hours": round(span_seconds / 3600.0, 2),
        "actions_total": actions,
        "actions_jobs": len(acted_jobs),
        "actions_by_kind": dict(sorted(by_action.items(), key=lambda kv: -kv[1])),
        "state_changes": changes,
        "jobs_recovered": len(recovered),
        "jobs_newly_stuck": len(stuck),
        "job_count_first": (records[0].get("job_count") if records else None),
        "job_count_last": last_record.get("job_count"),
        "worker_online_lines": online,
        "worker_offline_lines": offline,
        "worker_uptime_percent": uptime,
        "worker_longest_offline_minutes": longest_offline,
        "errors_total": sum(error_codes.values()),
        "errors_top": dict(sorted(error_codes.items(), key=lambda kv: -kv[1])[:10]),
        "needs_action_last": needs_action[-1] if needs_action else None,
        "quota_last": {"qualified": quota.get("qualified"), "target": quota.get("target"),
                       "missing": quota.get("missing")},
        "du_24h": enough,
        "thieu_gi": None if enough else {
            "can_them_phut": max(0, TARGET_MINUTES - len(records)),
            "can_them_gio": round(max(0.0, (TARGET_SPAN_SECONDS - span_seconds) / 3600.0), 2),
        },
    }


def render(summary, source):
    lines = []
    lines.append("BÁO CÁO GIÁM SÁT 24 GIỜ — " + dt.datetime.now(VN_TZ).isoformat(timespec="seconds"))
    lines.append("Nguồn: " + str(source))
    lines.append("")
    lines.append("Khoảng thời gian : " + str(summary["first_at"]) + "  ->  " + str(summary["last_at"]))
    lines.append("Độ dài quan sát : " + str(summary["span_hours"]) + " giờ (" + str(summary["span_seconds"]) + " giây)")
    lines.append("Số phút có dữ liệu: " + str(summary["distinct_minutes"]) + " (mốc phút riêng biệt), "
                 + str(summary["lines"]) + " dòng")
    if summary["bad_lines"]:
        lines.append("Dòng hỏng        : " + str(summary["bad_lines"]))
    lines.append("")
    lines.append("Bộ điều hành hành động : " + str(summary["actions_total"]) + " lần trên "
                 + str(summary["actions_jobs"]) + " job")
    if summary["actions_by_kind"]:
        for name, count in summary["actions_by_kind"].items():
            lines.append("    - " + name + ": " + str(count))
    lines.append("Job đổi trạng thái     : " + str(summary["state_changes"]) + " lần")
    lines.append("Job hồi phục           : " + str(summary["jobs_recovered"]))
    lines.append("Job kẹt mới            : " + str(summary["jobs_newly_stuck"]))
    lines.append("Job đầu / cuối         : " + str(summary["job_count_first"]) + " -> " + str(summary["job_count_last"]))
    lines.append("")
    lines.append("Uptime worker : " + str(summary["worker_uptime_percent"]) + "% ("
                 + str(summary["worker_online_lines"]) + "/"
                 + str(summary["worker_online_lines"] + summary["worker_offline_lines"]) + " phút ONLINE)")
    lines.append("Chuỗi OFFLINE dài nhất: " + str(summary["worker_longest_offline_minutes"]) + " phút")
    lines.append("Lỗi mới ghi nhận      : " + str(summary["errors_total"]))
    for code, count in summary["errors_top"].items():
        lines.append("    - " + code + " x" + str(count))
    q = summary["quota_last"]
    lines.append("")
    lines.append("Quota cuối: " + str(q["qualified"]) + "/" + str(q["target"]) + " (thiếu " + str(q["missing"]) + ")")
    lines.append("needs_action cuối: " + str(summary["needs_action_last"]))
    lines.append("")
    if summary["du_24h"]:
        lines.append("KẾT LUẬN: ĐÃ ĐỦ 24 GIỜ — " + str(summary["lines"]) + " dòng, "
                     + str(summary["span_hours"]) + " giờ quan sát.")
    else:
        lines.append("KẾT LUẬN: CHƯA ĐỦ 24 GIỜ.")
        lines.append("  Đã có " + str(summary["distinct_minutes"]) + " phút dữ liệu thật trong "
                     + str(summary["span_hours"]) + " giờ.")
        lines.append("  Cần thêm " + str(summary["thieu_gi"]["can_them_phut"]) + " dòng phút và "
                     + str(summary["thieu_gi"]["can_them_gio"]) + " giờ quan sát.")
    return "\n".join(lines) + "\n"


def main(argv=None):
    repo = pathlib.Path(__file__).resolve().parents[2]
    parser = argparse.ArgumentParser(description="Tổng hợp bằng chứng giám sát 24 giờ (chỉ đọc)")
    parser.add_argument("--input", type=pathlib.Path,
                        default=repo / "data/operator/lenh07/24h/monitor-24h.jsonl")
    parser.add_argument("--json", action="store_true", help="in JSON thay vì báo cáo chữ")
    parser.add_argument("--out", type=pathlib.Path, default=None,
                        help="ghi báo cáo chữ ra tệp này (không ghi đè dữ liệu nguồn)")
    args = parser.parse_args(argv)
    records, bad = load(args.input)
    summary = summarize(records)
    summary["bad_lines"] = bad
    summary["source"] = str(args.input)
    if args.json:
        text = json.dumps(summary, ensure_ascii=False, indent=2) + "\n"
    else:
        text = render(summary, args.input)
    sys.stdout.write(text)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(text, encoding="utf-8")
        import os
        os.chmod(args.out, 0o600)
    return 0


if __name__ == "__main__":
    sys.exit(main())
