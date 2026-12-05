#!/usr/bin/env python3
"""Bộ điều hành HT-GROUP: đọc trạng thái thật của job rồi QUYẾT ĐỊNH HÀNH ĐỘNG.

Khác minute_monitor.py (chỉ đọc và ghi cảnh báo), mô-đun này phân loại lỗi, chọn hành động
và — khi được phép — sửa trạng thái job trong jobs.sqlite để công việc không bị bỏ quên.

Ba nhóm lỗi theo LỆNH 07:
  A. Có thể khắc phục  -> thử lại, hoặc phục hồi từ checkpoint.
  B. Không quan trọng  -> bỏ qua trong dung sai đã cấu hình, không dừng sản xuất.
  C. Không thể tiếp tục nhiệm vụ hiện tại -> loại nguồn/nhiệm vụ, tạo nhiệm vụ thay thế.

Quy tắc cứng: cùng một lỗi lặp lại 3 lần thì không được thử lại cùng phương án; quyền sử dụng
nguồn, toàn vẹn dữ liệu, bảo mật và đăng trùng thì không bao giờ được bỏ qua.

Mặc định chỉ chạy thử (dry-run). Muốn ghi thật phải truyền --act; muốn resume ở bước render
(có thể tốn hàng giờ) phải truyền thêm --allow-render.
"""
import argparse
import datetime
import fnmatch
import hashlib
import json
import os
import pathlib
import re
import sqlite3
import sys
import time

# ---------------------------------------------------------------------------
# Quy tắc phân loại
# ---------------------------------------------------------------------------

# Không bao giờ được bỏ qua, dù lỗi có nhỏ tới đâu.
NEVER_SKIPPABLE = (
    "RIGHTS",
    "HASH_UNVERIFIED",
    "HASH_MISMATCH",
    "SECURITY",
    "PIRACY",
    "DUPLICATE",
    "ALREADY_PUBLISHED",
)

# Job kết thúc bình thường vì đã có job khác thay chỗ. Không phải lỗi.
NORMAL_END = ("SUPERSEDED_BY",)  # SUPERSEDED_BY_SLOT_BOUND, SUPERSEDED_BY_V3, ...

# Đã xong thật.
DONE_STATES = ("PUBLISHED", "PREVIEW_READY", "ARCHIVED", "CANCELLED")

# Đã qua khung giờ đăng: trạng thái kết thúc, không tự dời lịch hay chạy lại.
MISSED_STATES = ("MISSED",)

# Chỉ những trạng thái này mới được coi là "chết" và được phép can thiệp.
# Mọi trạng thái khác là job đang chạy hoặc đang chờ hợp lệ: tuyệt đối không đụng vào.
DEAD_STATES = (
    "BLOCKED_ASSET",
    "BLOCKED_RIGHTS",
    "BLOCKED_RUNTIME",
    "BLOCKED_QC",
    "BLOCKED_TIMEOUT",
    "BLOCKED_UPLOAD_UNCERTAIN",
    "FAILED",
)

# Lặp lại chừng này lần thì cấm thử lại cùng phương án.
REPEAT_LIMIT = 3

# Dung sai tỷ lệ thời lượng giữ nguồn: mục tiêu 10-35%, biên chấp nhận 5-40%.
RETENTION_TARGET = (10.0, 35.0)
RETENTION_TOLERANCE_PERCENT = 5.0

# Bước nên quay về khi thử lại, theo loại lỗi.
RESUME_STAGE = {
    "runtime": "RESEARCHING",
    "admission": "RESEARCHING",
    "worker": "RENDERING",
    "timeout": None,  # lấy theo retry_stage đã ghi
    "retention_minor": None,
    "source_unsafe": "RESEARCHING",
    "rights": "RESEARCHING",
    "unknown": None,
}

# Bước đắt tiền: chạy lại có thể tốn hàng giờ CPU.
EXPENSIVE_STAGES = ("RENDERING", "ANALYZING")

# Hậu tố phiên bản của một chỗ: -vN là bản làm lại của slot, -rN là nhiệm vụ thay thế.
CASE_SUFFIX = re.compile(r"-(?:r|v)\d+$")


def case_key(slot):
    """Gom mọi phiên bản của cùng một chỗ về một khóa.

    Bỏ hậu tố `-rN` (nhiệm vụ thay thế) rồi `-vN` (bản làm lại), lặp lại đến khi
    không còn hậu tố nào: `preview:lenh06-case03-v1-r1` -> `preview:lenh06-case03`.
    Nhờ vậy 12 phiên bản `-v1..-v12` của một chỗ chỉ sinh đúng một việc cần làm.
    """
    key = str(slot or "")
    while True:
        stripped = CASE_SUFFIX.sub("", key)
        if stripped == key:
            return key
        key = stripped


def retention_percent(reason):
    """Đọc phần trăm trong mã lỗi kiểu RETENTION_OUT_OF_BAND:src-1,34.99%.

    Trả None nếu không tìm thấy số đo. Hàm chỉ đọc số đã có trong mã lỗi,
    không tự suy ra tỷ lệ thật của video.
    """
    text = str(reason or "")
    if "RETENTION_OUT_OF_BAND" not in text:
        return None
    tail = text.rsplit(",", 1)[-1].strip()
    for ch in "% ":  # cắt hậu tố
        tail = tail.split(ch)[0]
    try:
        return float(tail)
    except ValueError:
        return None


def classify(state, reason):
    """Phân một job thành nhóm A/B/C kèm mã lỗi nội bộ.

    Trả dict: code, failure_class ("A"/"B"/"C"/"none"), never_skippable (bool).
    """
    text = str(reason or "")
    upper = text.upper()

    if state in DONE_STATES:
        return {"code": "done", "failure_class": "none", "never_skippable": False}

    if state in MISSED_STATES:
        return {"code": "missed", "failure_class": "none", "never_skippable": False}

    if state not in DEAD_STATES:
        # Job đang chạy hoặc đang chờ hợp lệ. Không được coi là lỗi.
        return {"code": "active", "failure_class": "none", "never_skippable": False}

    if any(marker in upper for marker in NORMAL_END):
        return {"code": "superseded", "failure_class": "none", "never_skippable": False}

    never = any(marker in upper for marker in NEVER_SKIPPABLE)

    percent = retention_percent(text)
    if percent is not None:
        low = RETENTION_TARGET[0] - RETENTION_TOLERANCE_PERCENT
        high = RETENTION_TARGET[1] + RETENTION_TOLERANCE_PERCENT
        if low - 1e-9 <= percent <= high + 1e-9:
            # Lệch trong dung sai: cảnh báo, không dừng sản xuất.
            return {"code": "retention_minor", "failure_class": "B", "never_skippable": False}
        if never:
            return {"code": "rights", "failure_class": "C", "never_skippable": True}
        return {"code": "retention_hard", "failure_class": "C", "never_skippable": False}

    if never:
        return {"code": "rights", "failure_class": "C", "never_skippable": True}

    if "MISSING_" in text and any(k in text for k in ("python_deps", "ffmpeg", "asr_model", "skill")):
        return {"code": "runtime", "failure_class": "A", "never_skippable": False}
    if state == "BLOCKED_RUNTIME" and any(
        k in upper
        for k in (
            "WORKER_UNAVAILABLE",
            "WORKER_DISCONNECTED",
            "WORKER_DISPATCH_UNAVAILABLE",
            "TEMPORARY_RUNTIME",
            "DUY_DISPATCHER_UNAVAILABLE",
        )
    ):
        return {"code": "runtime", "failure_class": "A", "never_skippable": False}
    if "WORKER_FAILED" in text or "WORKER_EXIT" in text:
        return {"code": "worker", "failure_class": "A", "never_skippable": False}
    if text.startswith("ADMISSION_") or text == "Blocked":
        return {"code": "admission", "failure_class": "A", "never_skippable": False}
    if "NO_SAFE_CUT" in text or "EDITABILITY" in text or text.startswith("SOURCE_"):
        return {"code": "source_unsafe", "failure_class": "C", "never_skippable": False}
    if "TIMEOUT" in upper or "DEADLINE" in upper or state == "BLOCKED_TIMEOUT":
        return {"code": "timeout", "failure_class": "A", "never_skippable": False}

    # Không rõ nguyên nhân: coi là không thể tiếp tục, đừng thử lại mù.
    return {"code": "unknown", "failure_class": "C", "never_skippable": False}


def decide(state, reason, same_reason_seen, attempts, retry_stage, limits=None, resume_stage=None):
    """Chọn hành động cho một job. Hàm thuần, không đụng cơ sở dữ liệu.

    same_reason_seen: số lần ĐÚNG mã lỗi này đã xuất hiện trước đó (tính cả lần hiện tại).
    attempts: số lần đã thử của job.
    Trả dict: action, stage, reason, expensive, note.
    """
    limits = limits or {}
    max_attempts = int(limits.get("max_attempts", 5))
    kind = classify(state, reason)
    if str(reason or "").startswith("JOB_REJECTED:"):
        return {"action":"escalate_to_operator","stage":None,"expensive":False,
                "code":"job_rejected","note":"Explicit hold; no automatic retry or replacement. S\u1ef9 verifies evidence before explicit retry."}
    if str(reason or "").startswith("SOURCE_TOPUP_LIMIT"):
        return {"action":"escalate_to_operator","stage":None,"expensive":False,
                "code":"source_topup_limit","note":"Thiếu nguồn sau số lần bổ sung an toàn; chờ Trang/operator, không tạo job trùng."}

    if kind["code"] in ("done", "superseded", "missed"):
        return {
            "action": "none",
            "stage": None,
            "expensive": False,
            "code": kind["code"],
            "note": "đã xong, hoặc đã bị job khác thay chỗ",
        }

    if kind["code"] == "active":
        return {
            "action": "none",
            "stage": None,
            "expensive": False,
            "code": kind["code"],
            "note": "đang sống, không đụng vào",
        }

    repeated = same_reason_seen >= REPEAT_LIMIT

    if kind["failure_class"] == "B":
        return {
            "action": "accept_with_warning",
            "stage": None,
            "expensive": False,
            "code": kind["code"],
            "note": "lệch trong dung sai, ghi cảnh báo và cho đi tiếp",
        }

    # Trần lượt thử: job đã vượt số lần cho phép thì dừng tự xử lý, chờ người.
    # Thiếu trần này, mỗi lần requeue lại cộng attempt và job hỏng sẽ bị đưa lại mãi.
    if attempts > max_attempts:
        return {
            "action": "escalate_to_operator",
            "stage": None,
            "expensive": False,
            "code": kind["code"],
            "note": "đã vượt trần %d lượt thử (attempt=%d): dừng tự xử lý, chờ người"
            % (max_attempts, attempts),
        }

    # Nhóm C: loại nguồn hoặc nhiệm vụ, tạo nhiệm vụ thay thế.
    if kind["failure_class"] == "C":
        if kind["code"] in ("source_unsafe", "retention_hard") and not kind["never_skippable"]:
            action = "requeue_after_dropping_source"
        else:
            action = "create_replacement"
        if repeated and kind["never_skippable"]:
            return {
                "action": "escalate_to_operator",
                "stage": None,
                "expensive": False,
                "code": kind["code"],
                "note": "lỗi không được bỏ qua đã lặp %d lần: cần người quyết định" % same_reason_seen,
            }
        return {
            "action": action,
            "stage": "RESEARCHING",
            "expensive": False,
            "code": kind["code"],
            "note": "nguồn/nhiệm vụ không dùng tiếp được",
        }

    # Nhóm A: thử lại, nhưng đổi cách nếu đã lặp đủ 3 lần.
    if repeated:
        if kind["code"] == "source_unsafe":
            return {
                "action": "requeue_after_dropping_source",
                "stage": "RESEARCHING",
                "expensive": False,
                "code": kind["code"],
                "note": "cùng lỗi %d lần: bỏ nguồn gây lỗi rồi làm lại" % same_reason_seen,
            }
        return {
            "action": "create_replacement",
            "stage": None,
            "expensive": False,
            "code": kind["code"],
            "note": "cùng lỗi %d lần: đổi nhiệm vụ thay vì thử lại" % same_reason_seen,
        }

    if attempts >= max_attempts:
        return {
            "action": "create_replacement",
            "stage": None,
            "expensive": False,
            "code": kind["code"],
            "note": "hết %d lượt thử" % max_attempts,
        }

    stage = resume_stage or RESUME_STAGE.get(kind["code"]) or retry_stage or "RESEARCHING"
    return {
        "action": "requeue",
        "stage": stage,
        "expensive": stage in EXPENSIVE_STAGES,
        "code": kind["code"],
        "note": "thử lại từ bước %s" % stage,
    }


def resume_point(jobs_dir, job_id):
    """Đoán bước nên quay lại từ bằng chứng thật trên đĩa.

    Không suy từ trạng thái, vì trạng thái đã bị ghi đè lúc chuyển sang BLOCKED_*.
    Có tệp nào thì quay lại đúng bước ngay sau tệp đó.
    """
    if not jobs_dir or not job_id:
        return None
    base = pathlib.Path(jobs_dir) / str(job_id)
    if (base / "render-receipt.json").is_file() and not (base / "trusted-qc.json").is_file():
        return "QC"
    if (base / "edit_plan.json").is_file():
        return "RENDERING"
    if (base / "analysis-receipt.json").is_file():
        return "WAITING_EDIT_PLAN"
    if (base / "admission.json").is_file() and (base / "production_package.json").is_file():
        return "ANALYZING"
    if (base / "production_package.json").is_file():
        return "RESEARCHING"
    return "RESEARCHING"


def audit(jobs, history, limits=None, now=None, jobs_dir=None, context_jobs=None):
    """Duyệt toàn bộ job và trả về danh sách hành động.

    jobs: list dict có id, slot, mode, state, reason, attempt, retry_stage, scope.
    history: dict job_id -> list mã lỗi đã gặp (mới nhất ở cuối).
    jobs_dir: thư mục chứa artifact từng job, để chọn đúng bước quay lại.
    context_jobs: toàn bộ job dùng để xét bản mới nhất và chỗ đã có video xong.
        Khi lọc theo scope/slot, phải truyền danh sách đầy đủ vào đây; nếu không,
        một bản cũ trong tập đã lọc sẽ tưởng là mới nhất và bị hồi sinh.
    """
    now = time.time() if now is None else now
    limits = limits or {}
    max_age_hours = float(limits.get("max_age_hours", 0) or 0)
    pool = jobs if context_jobs is None else context_jobs

    # Chỉ job mới nhất của mỗi CHỖ được quyền hành động. Chỗ được gộp theo
    # case_key: case01-v1..v12 là một chỗ, case03-v1-r1 cũng thuộc case03.
    # Bản cũ hơn là lịch sử: hồi sinh nó sẽ đẻ hai nhiệm vụ cho cùng một chỗ.
    newest = {}
    for job in pool:
        key = (job.get("scope"), case_key(job.get("slot")), job.get("mode"))
        keep = newest.get(key)
        if keep is None or float(job.get("updated") or 0) > float(keep.get("updated") or 0):
            newest[key] = job
    newest_ids = {str(j.get("id")) for j in newest.values()}

    # Chỗ nào đã có video xong thật thì không cần nhiệm vụ thay thế nữa.
    finished_slots = {
        (job.get("scope"), case_key(job.get("slot")), job.get("mode"))
        for job in pool
        if job.get("state") in DONE_STATES
    }
    findings = []
    counts = {"total": 0, "done": 0, "blocked": 0, "waiting": 0, "needs_action": 0, "too_old": 0}
    for job in jobs:
        counts["total"] += 1
        state = job.get("state")
        reason = job.get("reason")
        seen = history.get(job.get("id"), [])
        same = sum(1 for r in seen if r == reason)
        if same == 0:
            same = 1
        decision = decide(
            state,
            reason,
            same,
            int(job.get("attempt") or 0),
            job.get("retry_stage"),
            limits,
            resume_stage=resume_point(jobs_dir, job.get("id")),
        )
        if str(job.get("id")) not in newest_ids and decision["action"] not in ("none", "accept_with_warning"):
            decision = {
                "action": "none",
                "stage": None,
                "expensive": False,
                "code": decision["code"],
                "note": "đã có bản mới hơn cùng chỗ, bản này là lịch sử",
            }
        if decision["action"] == "create_replacement":
            key = (job.get("scope"), case_key(job.get("slot")), job.get("mode"))
            if key in finished_slots:
                decision = {
                    "action": "none",
                    "stage": None,
                    "expensive": False,
                    "code": decision["code"],
                    "note": "chỗ này đã có video xong, không tạo thêm",
                }
        updated = job.get("updated")
        if max_age_hours and decision["action"] not in ("none", "accept_with_warning") and updated:
            if now - float(updated) > max_age_hours * 3600:
                decision = {
                    "action": "none",
                    "stage": None,
                    "expensive": False,
                    "code": decision["code"],
                    "note": "quá %.0f giờ, không hồi sinh job cũ" % max_age_hours,
                }
                counts["too_old"] += 1
        if state in DONE_STATES:
            counts["done"] += 1
        elif str(state).startswith("BLOCKED"):
            counts["blocked"] += 1
        elif state in ("WAITING_EDIT_PLAN", "RETRY_WAIT", "QUEUED"):
            counts["waiting"] += 1
        if decision["action"] not in ("none", "accept_with_warning"):
            counts["needs_action"] += 1
        findings.append(
            {
                "id": job.get("id"),
                "slot": job.get("slot"),
                "mode": job.get("mode"),
                "state": state,
                "attempt": job.get("attempt"),
                "reason": str(reason)[:140] if reason is not None else None,
                "decision": decision,
            }
        )
    # Ưu tiên việc gấp: hết lượt thử và lỗi quyền lên trước.
    order = {"escalate_to_operator": 0, "create_replacement": 1, "requeue_after_dropping_source": 2, "requeue": 3}
    findings.sort(key=lambda f: (order.get(f["decision"]["action"], 9), f["id"] or ""))
    return {"at": now, "counts": counts, "findings": findings, "needs_model": counts["needs_action"] > 0}


# ---------------------------------------------------------------------------
# Đếm chỉ tiêu: video thật sự đạt
# ---------------------------------------------------------------------------


def sha256_file(path):
    import hashlib

    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def sha256_cached(path, cache):
    """Băm tệp, dùng lại kết quả cũ khi size và mtime chưa đổi.

    Video 1 GB băm lại mỗi vòng làm vòng quét chậm hàng chục giây, không kịp nhịp 60 giây.
    """
    stat = os.stat(path)
    item = cache.get(str(path)) if cache is not None else None
    if (
        isinstance(item, dict)
        and item.get("size") == stat.st_size
        and item.get("mtime") == stat.st_mtime
        and isinstance(item.get("sha256"), str)
    ):
        return item["sha256"]
    digest = sha256_file(path)
    if cache is not None:
        cache[str(path)] = {"size": stat.st_size, "mtime": stat.st_mtime, "sha256": digest}
    return digest


def load_digest_cache(path):
    """Nạp cache băm; hỏng hoặc thiếu thì coi như rỗng."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def save_digest_cache(path, cache):
    """Ghi cache băm, lỗi quyền/đĩa thì bỏ qua (lần sau băm lại)."""
    try:
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except OSError:
        pass


def quota(jobs, jobs_dir, target, digest_cache=None):
    """Đếm video đạt theo LỆNH 07 mục 8.

    Một video chỉ được tính khi: có tệp MP4 thật, có trusted-qc.json, và không trùng
    nội dung với video đã đếm (so sha256). `digest_cache` giúp không băm lại video
    không đổi giữa các vòng quét.
    """
    seen = {}
    qualified = []
    rejected = []
    for job in jobs:
        if job.get("state") not in DONE_STATES:
            continue
        base = pathlib.Path(jobs_dir) / str(job.get("id"))
        qc = base / "trusted-qc.json"
        videos = sorted(base.glob("final-*.mp4"))
        if not videos:
            rejected.append({"id": job.get("id"), "why": "no_mp4"})
            continue
        video = max(videos, key=lambda p: p.stat().st_size)
        if not qc.is_file():
            rejected.append({"id": job.get("id"), "why": "qc_missing"})
            continue
        try:
            digest = sha256_cached(video, digest_cache)
        except OSError:
            rejected.append({"id": job.get("id"), "why": "unreadable_mp4"})
            continue
        if digest in seen:
            rejected.append({"id": job.get("id"), "why": "duplicate_of:" + seen[digest]})
            continue
        seen[digest] = str(job.get("id"))
        qualified.append({"id": job.get("id"), "sha256": digest, "bytes": video.stat().st_size})
    missing = max(0, int(target) - len(qualified))
    return {
        "target": int(target),
        "qualified": qualified,
        "qualified_count": len(qualified),
        "rejected": rejected,
        "missing": missing,
        "replacement_tasks": missing,
        "met": missing == 0,
    }


# ---------------------------------------------------------------------------
# Đọc trạng thái thật
# ---------------------------------------------------------------------------


def read_state(db_path):
    """Đọc jobs và lịch sử lỗi. Chỉ đọc, mở query_only."""
    conn = sqlite3.connect(pathlib.Path(db_path).resolve().as_uri() + "?mode=rw", uri=True, timeout=5)
    try:
        conn.execute("PRAGMA busy_timeout=5000")
        conn.execute("PRAGMA query_only=ON")
        conn.row_factory = sqlite3.Row
        jobs = [dict(r) for r in conn.execute("SELECT * FROM jobs ORDER BY updated DESC")]
        history = {}
        for r in conn.execute("SELECT job,reason FROM events WHERE reason IS NOT NULL ORDER BY seq"):
            history.setdefault(r["job"], []).append(r["reason"])
        return jobs, history
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Chế độ vòng quét 60 giây
# ---------------------------------------------------------------------------

COMPACT_KEEP_BYTES = 25 * 1024 * 1024

ARM_FILE = "orchestrator-arm.json"
# Chỉ những hành động này mới được phép ghi vào jobs.sqlite.
WRITE_ACTIONS = ("requeue", "requeue_after_dropping_source", "create_replacement")
ARM_LIMIT_DEFAULT = 2
ARM_LIMIT_MAX = 5


def parse_expiry(value):
    """Đọc hạn của tệp arm: epoch giây hoặc chuỗi ISO-8601. Trả None nếu không hiểu."""
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    text = str(value).strip()
    try:
        return float(text)
    except ValueError:
        pass
    try:
        moment = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=datetime.timezone.utc)
    return moment.timestamp()


def read_arm(root, now=None):
    """Đọc tệp arm. Không có tệp thì trả rỗng, nghĩa là chỉ chạy thử.

    Chỉ `act: true` khi có `expires_at` đọc được và chưa quá hạn. Thiếu tệp, tệp
    hỏng, thiếu hạn hoặc quá hạn đều bị hạ về chạy thử; lý do ghi vào `_rejected`
    để nhật ký cảnh báo.
    """
    path = pathlib.Path(root) / ARM_FILE
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return {}
    try:
        cfg = json.loads(text)
    except ValueError:
        return {"_invalid": True, "_path": str(path)}
    if not isinstance(cfg, dict):
        return {"_invalid": True, "_path": str(path)}
    cfg = dict(cfg)
    cfg["_path"] = str(path)
    now = time.time() if now is None else now
    expires = parse_expiry(cfg.get("expires_at"))
    cfg["_expires_ts"] = expires
    if not cfg.get("act"):
        return cfg
    if expires is None:
        cfg["_rejected"] = "arm thiếu expires_at hợp lệ"
    elif now >= expires:
        cfg["_rejected"] = "arm đã hết hạn"
    return cfg


def arm_limit(cfg):
    """Số quyết định tối đa xử lý mỗi vòng, kẹp trong [1, ARM_LIMIT_MAX]."""
    try:
        value = int(cfg.get("limit", ARM_LIMIT_DEFAULT))
    except (TypeError, ValueError):
        return ARM_LIMIT_DEFAULT
    return max(1, min(value, ARM_LIMIT_MAX))


def arm_summary(cfg):
    """Bản ghi nhật ký: có được ghi thật hay không và vì sao."""
    armed = bool(cfg.get("act")) and not cfg.get("_invalid") and not cfg.get("_rejected")
    try:
        max_attempts = int(cfg.get("max_attempts") or 5)
    except (TypeError, ValueError):
        max_attempts = 5
    try:
        max_creations = int(cfg.get("max_creations") or 0)
    except (TypeError, ValueError):
        max_creations = 0
    summary = {
        "path": cfg.get("_path"),
        "act": bool(cfg.get("act")),
        "armed": armed,
        "dry_run": not armed,
        "expires_at": cfg.get("expires_at"),
        "armed_at": cfg.get("armed_at"),
        "limit": arm_limit(cfg),
        "max_attempts": max_attempts,
        "max_creations": max_creations,
        "creations_used": 0,
        "slots": [str(p) for p in (cfg.get("slots") or [])],
        "actions": [str(a) for a in (cfg.get("actions") or [])],
        "allow_render": bool(cfg.get("allow_render")),
    }
    if cfg.get("_invalid"):
        summary["warning"] = "tệp arm không đọc được: chỉ chạy thử"
    elif cfg.get("_rejected"):
        summary["warning"] = cfg["_rejected"] + ": tự về chế độ chạy thử"
    return summary


def slot_allowed(slot, patterns):
    """Slot có khớp danh sách mẫu được phép hành động không.

    Không khai báo mẫu nào thì coi như không giới hạn (chỉ dùng cho chạy tay).
    """
    patterns = list(patterns or [])
    if not patterns:
        return True
    return any(fnmatch.fnmatchcase(str(slot or ""), pattern) for pattern in patterns)


def restrict_findings(findings, patterns):
    """Hạ hành động ghi của job ngoài danh sách slot được phép về `none`."""
    kept = []
    for finding in findings:
        decision = finding["decision"]
        if decision["action"] in WRITE_ACTIONS and not slot_allowed(finding.get("slot"), patterns):
            finding = dict(finding)
            finding["decision"] = {
                "action": "none",
                "stage": None,
                "expensive": False,
                "code": decision["code"],
                "note": "ngoài phạm vi được cấp quyền",
            }
        kept.append(finding)
    return kept


def count_replacements(db_path, since):
    """Đếm job thay thế đã tạo trong phiên arm, theo event ORCHESTRATOR_REPLACEMENT."""
    con = sqlite3.connect(str(db_path), timeout=5)
    try:
        con.execute("PRAGMA busy_timeout=5000")
        con.execute("PRAGMA query_only=ON")
        row = con.execute(
            "SELECT COUNT(DISTINCT job) FROM events "
            "WHERE reason='ORCHESTRATOR_REPLACEMENT' AND at>=?",
            (float(since or 0),),
        ).fetchone()
        return int(row[0] or 0)
    finally:
        con.close()


def filter_jobs(jobs, cfg):
    """Lọc theo scope/mode/slot_prefix trong tệp arm; không khai báo thì giữ nguyên."""
    scope = cfg.get("scope")
    mode = cfg.get("mode")
    prefixes = tuple(cfg.get("slot_prefix") or ())
    if scope:
        jobs = [j for j in jobs if j.get("scope") == scope]
    if mode:
        jobs = [j for j in jobs if j.get("mode") == mode]
    if prefixes:
        jobs = [j for j in jobs if str(j.get("slot") or "").startswith(prefixes)]
    return jobs


def apply_report_actions(workflow, report, allowed, limit, allow_render, max_creations=0, creations_used=0):
    """Ghi các quyết định đã được phép vào jobs.sqlite.

    `limit` đếm cả mục bị bỏ qua (replacement_exists, state_changed, ...), để vòng
    sau không dồn sang việc khác chỉ vì lần trước không phải ghi gì.
    `max_creations` là trần số job thay thế cho cả phiên arm; chạm trần thì ghi
    `skipped: max_creations_reached` và không tự nới.
    """
    applied = []
    created = 0
    for finding in report["findings"]:
        decision = finding["decision"]
        if decision["action"] not in WRITE_ACTIONS:
            continue
        if allowed and decision["action"] not in allowed:
            continue
        if limit and len(applied) >= limit:
            break
        if decision["action"] == "create_replacement" and max_creations and creations_used + created >= max_creations:
            applied.append({"id": finding["id"], "skipped": "max_creations_reached"})
            continue
        if decision.get("expensive") and not allow_render:
            applied.append({"id": finding["id"], "skipped": "expensive_needs_allow_render"})
            continue
        try:
            result = apply_action(workflow, finding, decision)
        except Exception as exc:  # noqa: BLE001 - ghi lại rồi đi tiếp job khác
            applied.append({"id": finding["id"], "error": type(exc).__name__ + ":" + str(exc)[:120]})
            continue
        if result.get("created"):
            created += 1
        applied.append(result)
    return applied


def run_cycle(root, parser):
    """Một vòng quét: đọc trạng thái, quyết định, ghi nhật ký gọn.

    Dùng cho LaunchAgent 60 giây. Không ném lỗi ra ngoài: ghi lỗi vào nhật ký rồi thoát.
    """
    started = time.time()
    out = pathlib.Path(os.environ.get("HTG_MONITOR_DIR", str(root.parent.parent / "operator" / "htg-minute-monitor")))
    out.mkdir(parents=True, exist_ok=True)
    cfg = read_arm(root)
    arm = arm_summary(cfg)

    all_jobs, history = read_state(root / "jobs.sqlite")
    jobs = filter_jobs(all_jobs, cfg)

    try:
        max_age_hours = float(cfg.get("max_age_hours", 24))
    except (TypeError, ValueError):
        max_age_hours = 24.0
    limits = {"max_attempts": arm["max_attempts"], "max_age_hours": max_age_hours}
    # context_jobs = toàn bộ job: bản mới nhất và chỗ đã có video xong phải xét trên
    # toàn DB, không phải chỉ tập đã lọc, nếu không một bản cũ sẽ bị hồi sinh.
    report = audit(jobs, history, limits, jobs_dir=root / "jobs", context_jobs=all_jobs)
    cache_path = out / "quota-digests.json"
    digest_cache = load_digest_cache(cache_path)
    report["quota"] = quota(
        jobs,
        root / "jobs",
        int(cfg.get("target", os.environ.get("HTG_QUOTA_TARGET", "3"))),
        digest_cache,
    )
    save_digest_cache(cache_path, digest_cache)
    report["arm"] = arm
    warnings = [arm["warning"]] if arm.get("warning") else []

    # Khoá phạm vi: job ngoài danh sách mẫu không được ghi, dù quyết định là gì.
    slots = [str(p) for p in (cfg.get("slots") or [])]
    if slots:
        report["findings"] = restrict_findings(report["findings"], slots)
        report["counts"]["needs_action"] = sum(
            1
            for f in report["findings"]
            if f["decision"]["action"] not in ("none", "accept_with_warning")
        )
        report["needs_model"] = report["counts"]["needs_action"] > 0

    # Trần số job thay thế cho cả phiên arm, đếm theo event đã tạo.
    try:
        creations_used = count_replacements(root / "jobs.sqlite", cfg.get("armed_at") or 0)
    except (OSError, sqlite3.Error):
        creations_used = 0
    arm["creations_used"] = creations_used
    max_creations = arm["max_creations"]
    if max_creations and creations_used >= max_creations:
        warnings.append(
            "đã chạm trần %d job thay thế trong phiên arm: thôi tạo" % max_creations
        )

    if arm["dry_run"] and report["counts"]["needs_action"]:
        warnings.append(
            "đang chạy thử: %d việc cần hành động chưa được ghi" % report["counts"]["needs_action"]
        )
    report["warnings"] = warnings

    if arm["armed"]:
        try:
            os.environ["HTG_PIPELINE_ROOT"] = str(root)
            code_dir = pathlib.Path(__file__).resolve().parent
            sys.path.insert(0, str(root))
            sys.path.insert(0, str(code_dir))
            import workflow  # nạp muộn: chỉ dùng khi ghi thật
        except Exception as exc:  # noqa: BLE001 - hỏng import vẫn phải để lại nhật ký
            warnings.append("không nạp được workflow: " + type(exc).__name__ + ":" + str(exc)[:120])
            report["applied"] = []
        else:
            allowed = {str(a) for a in arm["actions"]}
            report["applied"] = apply_report_actions(
                workflow,
                report,
                allowed,
                arm["limit"],
                arm["allow_render"],
                max_creations=max_creations,
                creations_used=creations_used,
            )

    report["cycle_seconds"] = round(time.time() - started, 3)
    write_cycle_log(out, report)
    return 0


def write_cycle_log(out, report):
    """Một dòng gọn cho nhật ký; bản đầy đủ ghi đè vào orchestrator-latest.json."""
    latest = out / "orchestrator-latest.json"
    latest.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    os.chmod(latest, 0o600)
    q = report.get("quota") or {}
    line = {
        "at": report.get("at"),
        "cycle_seconds": report.get("cycle_seconds"),
        "arm": report.get("arm"),
        "warnings": report.get("warnings") or [],
        "counts": report.get("counts"),
        "quota": {"qualified": q.get("qualified_count"), "target": q.get("target"), "missing": q.get("missing")},
        "applied": report.get("applied") or [],
        "todo": [
            {"id": f.get("id"), "state": f.get("state"), "action": f["decision"]["action"]}
            for f in report.get("findings", [])
            if f["decision"]["action"] != "none"
        ][:10],
    }
    path = out / "orchestrator.jsonl"
    with path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(line, ensure_ascii=False) + "\n")
    try:
        if path.stat().st_size > COMPACT_KEEP_BYTES:
            keep = path.read_bytes()[-int(COMPACT_KEEP_BYTES * 0.8):]
            path.write_bytes(keep)
    except OSError:
        pass

def main(argv=None):
    parser = argparse.ArgumentParser(description="Bộ điều hành HT-GROUP")
    parser.add_argument("--root", default=os.environ.get("HTG_PIPELINE_ROOT", str(pathlib.Path(__file__).resolve().parent)))
    parser.add_argument("--target", type=int, default=int(os.environ.get("HTG_QUOTA_TARGET", "3")))
    parser.add_argument("--max-attempts", type=int, default=5)
    parser.add_argument("--max-age-hours", type=float, default=24.0,
                        help="không hồi sinh job cũ hơn chừng này giờ (0 = tắt)")
    parser.add_argument("--act", action="store_true", help="ghi thật vào jobs.sqlite")
    parser.add_argument("--allow-render", action="store_true", help="cho phép resume ở bước render/analyze")
    parser.add_argument("--limit", type=int, default=3, help="chỉ xử lý N hành động đầu (0 = tất cả)")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--scope", default=None, help="chỉ xét job của một tenant scope")
    parser.add_argument("--slot-prefix", action="append", default=None,
                        help="chỉ xét job có slot bắt đầu bằng tiền tố này (lặp lại được)")
    parser.add_argument("--mode", choices=("preview", "production"), default=None)
    parser.add_argument("--actions-only", "--only-actions", dest="only_actions", default=None,
                        help="chỉ ghi những hành động này, cách nhau bằng dấu phẩy")
    parser.add_argument("--cycle", action="store_true",
                        help="chế độ vòng quét 60 giây: đọc orchestrator-arm.json rồi ghi nhật ký gọn")
    args = parser.parse_args(argv)

    if args.cycle or args.act:
        print(
            json.dumps(
                {
                    "status": "DEPRECATED",
                    "message": "orchestrator.py --cycle/--act is retired; workflow.py and native wakeups handle same-job retries.",
                },
                ensure_ascii=False,
            )
        )
        return 0

    root = pathlib.Path(args.root)

    if args.cycle:
        return run_cycle(root, parser)

    if args.act and not (args.scope or args.slot_prefix or args.mode):
        parser.error("--act phải kèm --scope, --slot-prefix hoặc --mode để không hồi sinh job lịch sử")
    jobs, history = read_state(root / "jobs.sqlite")
    if args.scope:
        jobs = [j for j in jobs if j.get("scope") == args.scope]
    if args.mode:
        jobs = [j for j in jobs if j.get("mode") == args.mode]
    if args.slot_prefix:
        jobs = [j for j in jobs if str(j.get("slot") or "").startswith(tuple(args.slot_prefix))]
    report = audit(
        jobs,
        history,
        {"max_attempts": args.max_attempts, "max_age_hours": args.max_age_hours},
        jobs_dir=root / "jobs",
    )
    report["quota"] = quota(jobs, root / "jobs", args.target)

    if args.act:
        # workflow.py đọc cấu hình theo vị trí của chính nó, nên phải nạp đúng bản đang chạy.
        os.environ["HTG_PIPELINE_ROOT"] = str(root)
        code_dir = pathlib.Path(__file__).resolve().parent
        sys.path.insert(0, str(root))
        sys.path.insert(0, str(code_dir))
        import workflow  # nạp muộn: chỉ dùng khi ghi thật

        allowed = set(a.strip() for a in (args.only_actions or "").split(",") if a.strip())
        report["applied"] = apply_report_actions(
            workflow, report, allowed, args.limit, args.allow_render
        )

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        c = report["counts"]
        print("JOBS %d | xong %d | blocked %d | chờ %d | cần hành động %d"
              % (c["total"], c["done"], c["blocked"], c["waiting"], c["needs_action"]))
        for f in report["findings"]:
            if f["decision"]["action"] == "none":
                continue
            print("  %-42s %-16s -> %-30s %s"
                  % (f["id"], f["state"], f["decision"]["action"], f["decision"]["note"]))
        q = report["quota"]
        print("QUOTA %d/%d | thiếu %d | loại %d" % (q["qualified_count"], q["target"], q["missing"], len(q["rejected"])))
        if "applied" in report:
            for a in report["applied"]:
                print("  APPLIED", json.dumps(a, ensure_ascii=False))
    return 0


def apply_action(workflow, finding, decision):
    """Ghi một hành động vào jobs.sqlite. Không đụng job đang chạy."""
    job_id = finding["id"]
    current = workflow.state(job_id)
    if current["state"] != finding["state"]:
        return {
            "id": job_id,
            "skipped": "state_changed",
            "state_before": current["state"],
            "expected": finding["state"],
        }
    base = {
        "id": job_id,
        "state_before": current["state"],
        "attempt_before": int(current["attempt"] or 0),
    }

    if decision["action"] == "create_replacement":
        slot = str(current["slot"]) + "-r" + str(int(current["attempt"] or 0) + 1)
        # Idempotent: chạy lại không được đẻ thêm nhiệm vụ trùng.
        with workflow.db() as conn:
            existing = conn.execute(
                "SELECT id FROM jobs WHERE scope=? AND slot=? AND mode=?",
                (current["scope"], slot, current["mode"]),
            ).fetchone()
        if existing:
            return {**base, "skipped": "replacement_exists", "replacement": existing["id"], "slot": slot}
        replacement = create_replacement_job(workflow, current, slot)
        return {**base, "created": replacement["id"], "slot": slot, "state_after": replacement["state"]}

    stage = decision["stage"]
    if decision["action"] == "requeue_after_dropping_source":
        mark_source_dropped(workflow, current, finding["reason"])
    return {**base, "requeued_stage": stage, **requeue(workflow, job_id, stage, decision["code"])}


def create_replacement_job(workflow, current, slot):
    """Tạo nhiệm vụ thay thế ở RESEARCHING ngay trong một lần ghi.

    Không tạo ở QUEUED: bộ đánh thức phía app (htg-native-dispatch.ts) chưa có QUEUED
    trong danh sách trạng thái, nên job sẽ nằm im và không ai được giao việc.
    RESEARCHING có trong danh sách đánh thức của cả phía app và wake_outbox.py.
    """
    job_id = "htg-" + hashlib.sha256(
        (current["scope"] + "|" + slot + "|" + current["mode"]).encode()
    ).hexdigest()[:32]
    # Match workflow.init: the directory must exist before the DB event can
    # be seen by worker/watchdog. Otherwise job_lock fails for every cycle.
    workflow.safe_job(job_id).mkdir(mode=0o700, exist_ok=True)
    moment = time.time()
    timeout = float(getattr(workflow, "TIMEOUT", {}).get("RESEARCHING", 600))
    with workflow.db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        inserted = conn.execute(
            "INSERT OR IGNORE INTO jobs(id,scope,slot,mode,version,state,reason,attempt,"
            "created,updated,heartbeat,deadline) VALUES(?,?,?,?,?,'RESEARCHING',?,0,?,?,?,?)",
            (
                job_id,
                current["scope"],
                slot,
                current["mode"],
                workflow.VERSION,
                "ORCHESTRATOR_REPLACEMENT",
                moment,
                moment,
                moment,
                moment + timeout,
            ),
        ).rowcount
        if inserted:
            conn.execute(
                "INSERT INTO events(job,at,new_state,reason) VALUES(?,?,'RESEARCHING',?)",
                (job_id, moment, "ORCHESTRATOR_REPLACEMENT"),
            )
        found = conn.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone()
    return dict(found) if found else None


def mark_source_dropped(workflow, job, reason):
    """Ghi bằng chứng: nguồn nào bị loại và vì sao. Chỉ ghi tệp, không sửa gói gốc."""
    path = workflow.safe_job(job["id"]) / "source-rejections.json"
    try:
        data = workflow.read(path)
    except (OSError, ValueError):
        data = {"job": job["id"], "rejections": []}
    data["rejections"].append({"at": time.time(), "reason": str(reason)[:200]})
    workflow.jsonwrite(path, data)
    return path


def requeue(workflow, job_id, stage, code):
    """Đưa job từ trạng thái chết về RETRY_WAIT để tick() làm tiếp.

    Ghi một dòng events để giữ vết kiểm toán. Không dùng move() vì BLOCKED_* không
    có chuyển tiếp hợp lệ sang RETRY_WAIT trong bảng TRANSITIONS.
    """
    now = time.time()
    allowed_retry = getattr(workflow, "TRANSITIONS", {}).get("RETRY_WAIT", ())
    if allowed_retry and stage not in allowed_retry:
        stage = "RESEARCHING"
    with workflow.db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = workflow.row(conn, job_id)
        old_state = row["state"]
        target = "RETRY_WAIT"
        delays = getattr(workflow, "RETRY_DELAYS", (30,)) or (30,)
        idx = max(0, min(int(row["attempt"] or 0), len(delays) - 1))
        wake = now + delays[idx]
        # Tăng lượt thử: mỗi lần bộ điều hành đưa job trở lại là một lượt.
        # Không tăng thì job hỏng kiểu "move thẳng sang BLOCKED" sẽ bị đưa lại mãi mãi.
        conn.execute(
            "UPDATE jobs SET state=?, reason=?, retry_stage=?, wake_at=?, deadline=NULL, updated=?, attempt=attempt+1 WHERE id=?",
            (target, "ORCHESTRATOR_REQUEUE:" + str(code), stage, wake, now, job_id),
        )
        conn.execute(
            "INSERT INTO events(job,at,old_state,new_state,reason) VALUES(?,?,?,?,?)",
            (job_id, now, old_state, target, "ORCHESTRATOR_REQUEUE:" + str(code)),
        )
    return {"from": old_state, "to": target}


if __name__ == "__main__":
    sys.exit(main())
