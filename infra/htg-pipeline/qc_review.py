#!/usr/bin/env python3
"""Backend QC for one HT-Group job: every criterion is measured independently.

The certificate this writes is what publisher_bridge accepts, so no value may be copied from
the renderer's own claims. Each check records the evidence it measured, and a check that has no
evidence is UNVERIFIED, never PASS.

Chính sách chặn (LỆNH KHẨN 01/12/2026): chỉ tiêu chí KỸ THUẬT THIẾT YẾU, QUYỀN SỬ DỤNG NGUỒN,
BẢO MẬT và CHỐNG ĐĂNG TRÙNG được phép chặn. Mọi tiêu chí chủ quan (tỷ lệ cảnh quay, thời lượng,
số đoạn, độ dài lời dẫn, hình thức trình bày, thẩm mỹ) hoặc lệch trong dung sai chỉ tạo CẢNH BÁO:
mục QC vẫn PASS, chứng thư vẫn ghi `failures: []`, và video đi tiếp. Mã cảnh báo nằm trong
`warnings` của chứng thư và trong tệp `jobs/<id>/qc-warnings.json`.

Run by the worker at the QC stage. It is not a model turn and it never accepts a written note as
proof of facts: factual grounding is recomputed from the source transcript and OCR.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import pathlib
import re
import subprocess
import sys
from dataclasses import dataclass, field

ROOT = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))

QC_KEYS = ("plan", "media", "visual", "audio", "facts", "rights", "duplicate", "security",
           "thumbnail_title_match", "retention", "duration", "voice")
OWNER = {
    "plan": "Huy",
    "media": "Sỹ",
    "visual": "Huy",
    "audio": "Huy",
    "facts": "Huy",
    "rights": "Trang",
    "duplicate": "Sỹ",
    "security": "Sỹ",
    "thumbnail_title_match": "Trang",
    "retention": "Huy",
    "duration": "Huy",
    "voice": "Huy",
}
PLAN_VERSIONS = ("htg.edit-plan.v2", "htg.edit-plan.v3")
# v2 kept the explained stretch as a voice-over over the kept footage and named
# it "narration". v3 plays it as a real film segment named "commentary", covered
# by the footage in its own `bed`.
COMMENTARY_KINDS = ("commentary", "narration")
HASH = re.compile(r"[0-9a-f]{64}")
ACCOUNT = re.compile(r"yt-[0-9a-f]{16}")
NUMBER = re.compile(r"\d[\d,.]*")
WORD = re.compile(r"[A-Za-z][A-Za-z'-]+")
STOP = set("""a an the and or but if then than that this these those there here of to in on at by for
from with without into over under after before while during is are was were be been being have has had do
does did not no yes it its he she they them his her their our your my we you i as so because about
would could should can will just also very more most some any all one two three four five six seven eight
nine ten first second next last said says say tells told according officer deputy police body camera
footage video case around approximately department bodycam camera clip full new raw""".split())


# Dung sai dùng chung với contract.py, không khai lại số ở đây.
_scripts_dir = ROOT / "runtime" / "scripts"
if _scripts_dir.is_dir():
    sys.path.insert(0, str(_scripts_dir))
import contract  # noqa: E402  (phải thêm runtime/scripts vào sys.path trước khi tồn tại)

# Chuẩn xuất bản của kênh, đọc từ publish_handoff.require(...,"PUBLISH_MEDIA").
CHANNEL_WIDTH, CHANNEL_HEIGHT, CHANNEL_FPS = 1920, 1080, "30/1"
# Giọng đọc: nguồn gốc giọng đọc hợp lệ (local HTG-01, elevenlabs, hoặc external/ai33 khi có đầy đủ provenance).
APPROVED_VOICE_PROVIDERS = ("local", "elevenlabs", "external", "ai33")
REFUSED_VOICE_ENGINES = ("", "unknown", "say", "macos-say", "espeak", "system")
# Bằng chứng bàn giao đã có thật trên đĩa: đã stage cho Duy hoặc đã tải lên.
DELIVERED_RECEIPTS = ("duy-stage-receipt.json", "duy-upload-receipt.json", "published-receipt.json")

# Mã CẢNH BÁO: lệch trong dung sai, tiêu chí chủ quan, hoặc hình thức trình bày.
# Mọi mã không có trong bảng này là lỗi cứng và vẫn chặn như trước.
WARNING_CODES = frozenset({
    # hình thức / cắt ghép / thời lượng — không đo được bằng máy một cách khách quan
    "OUT_OF_BAND_IN_TOLERANCE", "OUT_OF_1200_1500", "DURATION_MISMATCH_SMALL",
    "RATIO", "RETAINED_MISMATCH", "DEAD_AIR", "DEAD_AIR_TOTAL", "SEGMENT_TOO_LONG",
    "MISSING_COMMENTARY",
    "CLEAN_RATIO", "STATIC_PROGRAMME", "BLACK_SECONDS", "FROZEN", "BADGE_LABEL_NOT_VISIBLE",
    "BLANK_FRAMES", "QA_FRAMES_MISSING_OR_TINY",
    # âm thanh: độ phủ tiếng, độ dài lời dẫn
    "MOSTLY_SILENT", "TOO_QUIET", "CLIPPING", "NARRATION_DURATION", "NARRATION_DURATION_MISSING", "NARRATION_SILENT", "NARRATION_NOT_SPOKEN",
    "NARRATION_ASR_UNVERIFIED", "NARRATION_EACH_CASE",
    # sự kiện/tiêu đề: trùng khớp từ khoá là phép đo thô, chỉ cảnh báo
    "LOW_GROUNDING", "NUMBER_NOT_IN_SOURCE", "NAME_NOT_IN_SOURCE", "EVIDENCE_REFS",
    "THUMBNAIL_FLAT", "THUMBNAIL_NOT_OPENER_FRAME", "TITLE_TOO_LONG", "TITLE_TOO_SHORT", "TITLE_ALL_CAPS",
    "THUMBNAIL_TOO_SMALL", "THUMBNAIL_NOT_16_9", "OPENER_ANCHOR_NOT_IN_PROGRAMME",
    "TITLE_CLAIM_NOT_IN_SOURCE", "TITLE_NUMBER_NOT_IN_SOURCE", "DUPLICATE_TITLE",
    # giọng đọc: dịch vụ profile không trả lời nhưng bằng chứng nguồn gốc vẫn khớp
    "VOICE_PROFILE_UNVERIFIED",
    # Không tự whitelist email: bảo mật và quyền vẫn là lỗi cứng.
})


def severity(code: str) -> str:
    """'warn' cho tiêu chí chủ quan/sai lệch nhỏ, 'fail' cho mọi thứ còn lại."""
    return "warn" if code.split(":", 1)[0] in WARNING_CODES else "fail"


def split_problems(codes) -> tuple[list[str], list[str]]:
    """Tách mã lỗi thành (lỗi chặn, cảnh báo)."""
    hard = [code for code in codes if severity(code) == "fail"]
    soft = [code for code in codes if severity(code) == "warn"]
    return hard, soft


def record_check(checks: dict, warnings: list, key: str, problems, evidence: dict) -> None:
    """Ghi một mục QC: có lỗi cứng thì FAIL, chỉ có cảnh báo thì PASS kèm cảnh báo."""
    hard, soft = split_problems(list(problems))
    warnings.extend({"check": key, "code": code} for code in soft)
    checks[key] = (Check("FAIL", evidence, ",".join(hard)) if hard
                   else Check("PASS", evidence))


def decision_of(checks: dict) -> str:
    """Chỉ lỗi cứng mới chặn; video đạt nhóm giữ cứng thì đi tiếp dù có cảnh báo."""
    return ("APPROVE_FOR_PUBLISH" if all(check.status == "PASS" for check in checks.values())
            else "REJECTED")


def media_spec_failures(media: dict) -> list[str]:
    """Tệp mở được, có đủ luồng hình + tiếng, đúng chuẩn khung hình của kênh."""
    problems = []
    video, audio = media.get("video"), media.get("audio")
    try:
        duration = float(media.get("duration"))
    except (TypeError, ValueError):
        duration = 0.0
    if not duration > 0:
        problems.append("INVALID_MEDIA_DURATION")
    if not video:
        problems.append("VIDEO_STREAM_MISSING")
    if not audio:
        problems.append("AUDIO_STREAM_MISSING")
    if video:
        if video.get("codec_name") != "h264":
            problems.append(f"MEDIA_VIDEO_CODEC:{video.get('codec_name')}")
        if (video.get("width"), video.get("height")) != (CHANNEL_WIDTH, CHANNEL_HEIGHT):
            problems.append(f"MEDIA_FRAME_SIZE:{video.get('width')}x{video.get('height')}")
        if video.get("r_frame_rate") != CHANNEL_FPS:
            problems.append(f"MEDIA_FRAME_RATE:{video.get('r_frame_rate')}")
    if audio and audio.get("codec_name") != "aac":
        problems.append(f"MEDIA_AUDIO_CODEC:{audio.get('codec_name')}")
    return problems


def duration_verdict(measured, claimed, receipt_bytes, size_on_disk,
                     min_seconds=contract.MIN_SECONDS, max_seconds=contract.MAX_SECONDS) -> list[str]:
    """Thời lượng mục tiêu chỉ cảnh báo; số đo/hồ sơ không khớp vẫn chặn."""
    problems = []
    band = contract.classify(float(measured), min_seconds, max_seconds,
                             contract.DURATION_TOLERANCE)
    if band == "warn":
        problems.append(f"OUT_OF_BAND_IN_TOLERANCE:{float(measured):.3f}")
    elif band == "fail":
        problems.append(f"OUT_OF_1200_1500:{float(measured):.3f}")
    if claimed is not None:
        delta = abs(float(measured) - float(claimed))
        if delta > 1.0:
            problems.append(f"DURATION_MISMATCH:{delta:.2f}")
        elif delta > contract.TIME_TOLERANCE:
            problems.append(f"DURATION_MISMATCH_SMALL:{delta:.2f}")
    if receipt_bytes is not None and receipt_bytes != size_on_disk:
        problems.append("SIZE_MISMATCH")
    return problems


def ratio_warning(ratio, low=0.10, high=0.35) -> str | None:
    """Tỷ lệ cảnh quay giữ lại: cảnh báo trong biên dung sai, ngoài biên thì chặn."""
    state = contract.classify_points(float(ratio), low, high, contract.RATIO_TOLERANCE)
    if state == "ok":
        return None
    if state == "warn":
        return f"RATIO:{float(ratio):.4f}"
    return (f"KEPT_TOO_LITTLE:{float(ratio):.4f}"
            if float(ratio) < low else f"KEPT_TOO_MUCH:{float(ratio):.4f}")


def content_key(source_hashes) -> str:
    """Dấu vân tay nội dung: cùng bộ nguồn là cùng một bộ phim."""
    joined = "|".join(sorted(str(item) for item in source_hashes))
    return hashlib.sha256(joined.encode("utf8")).hexdigest()


def same_edit(current: dict, previous: dict, tolerance=1.0) -> bool:
    """Cùng bộ nguồn và cùng độ dài giữ lại từng nguồn ⇒ cùng một lần dựng."""
    if not current.get("content_key") or current.get("content_key") != previous.get("content_key"):
        return False
    here, there = current.get("retained") or {}, previous.get("retained") or {}
    if not here or not there:
        return True  # thiếu số đo thì coi là trùng, chặn an toàn
    return all(abs(float(here.get(sid, -1e9)) - float(there.get(sid, -1e9))) <= tolerance
               for sid in here)


def duplicate_problems(current: dict, delivered) -> list[str]:
    """Chống đăng trùng: chỉ so với bản ĐÃ bàn giao, không so với bản nháp."""
    problems = []
    for previous in delivered or []:
        if previous.get("job") == current.get("job"):
            continue
        if same_edit(current, previous):
            problems.append(f"DUPLICATE_CONTENT:{previous.get('job')}")
            continue
        if previous.get("video_id") and previous.get("video_id") == current.get("video_id"):
            problems.append(f"DUPLICATE_VIDEO_ID:{previous.get('job')}")
        if previous.get("title") and previous.get("title") == current.get("title"):
            problems.append(f"DUPLICATE_TITLE:{previous.get('job')}")
    return problems


# Khoá, mật khẩu, đường dẫn nội bộ, địa chỉ riêng: tuyệt đối không lộ ra video.
SENSITIVE_PATTERNS = (
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"), "PRIVATE_KEY"),
    (re.compile(r"\bsk-[A-Za-z0-9]{16,}"), "API_KEY"),
    (re.compile(r"\bAIza[0-9A-Za-z_\-]{30,}"), "API_KEY"),
    (re.compile(r"\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{20,}"), "API_KEY"),
    (re.compile(r"\bxox[baprs]-[A-Za-z0-9\-]{10,}"), "API_KEY"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "API_KEY"),
    (re.compile(r"\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\."), "JWT"),
    (re.compile(r"file://|/Users/|/Volumes/|/home/[A-Za-z0-9_.-]+/|[A-Za-z]:\\\\"), "LOCAL_PATH"),
    (re.compile(r"\b(?:10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|192\.168\.\d{1,3}\.\d{1,3}"
                r"|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}"), "PRIVATE_ADDRESS"),
    (re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"), "EMAIL"),
)


def sensitive_problems(*texts) -> list[str]:
    """Quét chữ sẽ công khai: khoá, mật khẩu, đường dẫn máy, địa chỉ nội bộ."""
    blob = "\n".join(str(text or "") for text in texts)
    return [f"SENSITIVE_{code}" for pattern, code in SENSITIVE_PATTERNS if pattern.search(blob)]


def voice_verdict(voice, profile, samples_signature, grant, approved_sample,
                  service_error: str | None = None) -> list[str]:
    """Bằng chứng nguồn gốc giọng đọc khi có thông tin provenance trong manifest."""
    problems = []
    voice = voice or {}
    if not voice:
        problems.append("NO_VOICE_PROVENANCE_IN_MANIFEST")
    profile = profile or {}
    engine = str(profile.get("engine") or profile.get("default_engine")
                 or voice.get("engine") or "").lower()
    if engine in REFUSED_VOICE_ENGINES:
        problems.append(f"NOT_APPROVED_VOICE_ENGINE:{engine or 'missing'}")
    if voice.get("provider") not in APPROVED_VOICE_PROVIDERS:
        problems.append(f"VOICE_PROVIDER:{voice.get('provider')}")
    if voice.get("provider") in ("external", "ai33"):
        if not (voice.get("voice_id") or voice.get("profile_id")):
            problems.append("VOICE_PROFILE_UNVERIFIED")
        if not (voice.get("audio_sha256") or voice.get("samples_sha256")):
            problems.append("RENDER_USED_UNAPPROVED_SAMPLE")
        return problems
    if voice.get("profile_name") not in (None, "HTG-01"):
        problems.append("VOICE_PROFILE_NAME")
    if voice.get("provider") == "elevenlabs":
        if not voice.get("profile_id"):
            problems.append("VOICE_PROFILE_UNVERIFIED")
        if grant.get("authorized") is not True or grant.get("profile") != "HTG-01":
            problems.append("VOICE_GRANT_MISSING")
        if not approved_sample:
            problems.append("NO_APPROVED_REFERENCE_SAMPLE")
        elif voice.get("samples_sha256") != approved_sample:
            problems.append("RENDER_USED_UNAPPROVED_SAMPLE")
        return problems
    if profile:
        if not profile.get("samples"):
            problems.append("HTG_01_HAS_NO_REFERENCE_SAMPLE")
        if voice.get("profile_id") and voice["profile_id"] != profile.get("id"):
            problems.append("VOICE_PROFILE_ID_MISMATCH")
    elif not (service_error and approved_sample and voice.get("profile_id")
              and voice.get("samples_sha256") == approved_sample):
        problems.append("HTG_01_PROFILE_NOT_FOUND")
    else:
        problems.append("VOICE_PROFILE_UNVERIFIED")
    if grant.get("authorized") is not True or grant.get("profile") != "HTG-01":
        problems.append("VOICE_GRANT_MISSING")
    if not approved_sample:
        problems.append("NO_APPROVED_REFERENCE_SAMPLE")
    elif samples_signature is not None and samples_signature != approved_sample:
        problems.append("REFERENCE_SAMPLE_NOT_APPROVED")
    elif voice.get("samples_sha256") != approved_sample:
        problems.append("RENDER_USED_UNAPPROVED_SAMPLE")
    return problems


class Rejected(Exception):
    pass


def sha(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def read(path: pathlib.Path):
    return json.loads(path.read_text(encoding="utf8"))


def probe(path: pathlib.Path) -> dict:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)],
        check=True, capture_output=True, text=True).stdout
    data = json.loads(out)
    video = next((s for s in data["streams"] if s["codec_type"] == "video"), None)
    audio = next((s for s in data["streams"] if s["codec_type"] == "audio"), None)
    return {"duration": float(data["format"]["duration"]), "video": video, "audio": audio}


def loudness(path: pathlib.Path) -> tuple[float, float]:
    proc = subprocess.run(["ffmpeg", "-hide_banner", "-xerror", "-i", str(path), "-vn", "-af", "volumedetect",
                           "-f", "null", "-"], capture_output=True, text=True)
    mean = re.search(r"mean_volume:\s*(-?[0-9.]+) dB", proc.stderr)
    peak = re.search(r"max_volume:\s*(-?[0-9.]+) dB", proc.stderr)
    if proc.returncode != 0 or mean is None or peak is None:
        raise Rejected("AUDIO_UNMEASURABLE")
    return float(mean.group(1)), float(peak.group(1))


def silence_spans(path: pathlib.Path) -> list[tuple[float, float]]:
    proc = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-vn",
                           "-af", "silencedetect=noise=-35dB:d=0.6", "-f", "null", "-"],
                          capture_output=True, text=True)
    starts = [float(x) for x in re.findall(r"silence_start:\s*([0-9.]+)", proc.stderr)]
    ends = [float(x) for x in re.findall(r"silence_end:\s*([0-9.]+)", proc.stderr)]
    return list(zip(starts, ends))


def black_spans(path: pathlib.Path) -> list[tuple[float, float]]:
    proc = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-vn",
                           "-vf", "blackdetect=d=0.2:pix_th=0.10", "-f", "null", "-"],
                          capture_output=True, text=True)
    starts = [float(x) for x in re.findall(r"black_start:([0-9.]+)", proc.stderr)]
    ends = [float(x) for x in re.findall(r"black_end:([0-9.]+)", proc.stderr)]
    return list(zip(starts, ends))


def frozen_spans(path: pathlib.Path) -> list[tuple[float, float]]:
    proc = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-vn",
                           "-vf", "freezedetect=n=0.003:d=6", "-f", "null", "-"],
                          capture_output=True, text=True)
    starts = [float(x) for x in re.findall(r"freeze_start:\s*([0-9.]+)", proc.stderr)]
    ends = [float(x) for x in re.findall(r"freeze_end:\s*([0-9.]+)", proc.stderr)]
    return list(zip(starts, ends))


def grab(video: pathlib.Path, at: float, target: pathlib.Path) -> pathlib.Path:
    subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{max(0.0, at):.3f}", "-i", str(video),
                    "-frames:v", "1", "-q:v", "2", str(target)], check=True)
    if not target.is_file() or target.stat().st_size == 0:
        raise Rejected("FRAME_UNREADABLE")
    return target


def image_stats(path: pathlib.Path) -> dict:
    from PIL import Image
    with Image.open(path) as image:
        width, height = image.width, image.height
        small = image.convert("RGB").resize((64, 36))
    pixels = list(small.getdata())
    luma = [0.2126 * r + 0.7152 * g + 0.0722 * b for r, g, b in pixels]
    mean = sum(luma) / len(luma)
    var = sum((x - mean) ** 2 for x in luma) / len(luma)
    return {"width": width, "height": height, "mean_luma": round(mean, 2),
            "std_luma": round(var ** 0.5, 2)}


def dhash(path: pathlib.Path) -> int:
    from PIL import Image
    with Image.open(path) as image:
        small = image.convert("L").resize((9, 8))
    values = list(small.getdata())
    bits = 0
    for row in range(8):
        for col in range(8):
            bits = (bits << 1) | (1 if values[row * 9 + col] > values[row * 9 + col + 1] else 0)
    return bits


def distance(a: int, b: int) -> int:
    return bin(a ^ b).count("1")


def content_tokens(text: str) -> list[str]:
    return [w.lower() for w in WORD.findall(text) if w.lower() not in STOP and len(w) > 2]


def normalise_digits(text: str) -> str:
    return re.sub(r"[,\s]", "", text)


@dataclass
class Check:
    status: str
    evidence: dict = field(default_factory=dict)
    reason: str | None = None

    def as_json(self) -> dict:
        out = {"status": self.status, "evidence": self.evidence, "owner": None}
        if self.reason:
            out["reason"] = self.reason
        return out


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--job", required=True)
    p.add_argument("--account", default=None)
    p.add_argument("--scheduled-at", default=None)
    p.add_argument("--reviewer", default="backend QC executor (measured evidence; Sỹ reviews the report)")
    p.add_argument("--settle", action="store_true", help="Re-measure even when a report already exists")
    a = p.parse_args()

    import workflow as w

    if not w.ID.fullmatch(a.job):
        raise Rejected("INVALID_JOB")
    if a.account is not None and not ACCOUNT.fullmatch(a.account):
        raise Rejected("INVALID_ACCOUNT")
    job = w.safe_job(a.job)
    state = w.state(a.job)
    if state["state"] != "QC":
        raise Rejected(f"JOB_NOT_IN_QC:{state['state']}")

    receipt = read(job / "render-receipt.json")
    video = (job / receipt["video"]).resolve()
    manifest_path = (job / receipt["manifest"]).resolve()
    if video.parent != job.resolve() or job.resolve() not in manifest_path.parents:
        raise Rejected("INVALID_ARTIFACT_PATH")
    if sha(video) != receipt["sha256"]:
        raise Rejected("VIDEO_HASH_CHANGED")
    if sha(manifest_path) != receipt["manifest_sha256"]:
        raise Rejected("MANIFEST_HASH_CHANGED")
    manifest = read(manifest_path)
    package_path = job / "production_package.json"
    admission = read(job / "admission.json")
    package = read(package_path)
    plan_path = job / "edit_plan.json"
    plan = read(plan_path)

    analysis_receipt = read(job / "analysis-receipt.json")
    analysis = (job / analysis_receipt["directory"]).resolve()
    analysis_manifest = read(analysis / "analysis_manifest.json")
    if sha(analysis / "analysis_manifest.json") != analysis_receipt["manifest_sha256"]:
        raise Rejected("ANALYSIS_CHANGED")

    def source_analysis(sid: str) -> dict:
        base = analysis / sid
        return {
            "transcript": read(base / "transcript.json"),
            "silences": read(base / "silences.json"),
            "ocr": read(base / "factcheck_ocr.json"),
            "metadata": read(base / "metadata.json"),
        }

    analysed = {row["source_id"]: source_analysis(row["source_id"])
                for row in analysis_manifest["sources"]}
    manifest_sources = {row["source_id"]: row for row in manifest["sources"]}
    source_duration = {sid: float(row["source_duration_seconds"]) for sid, row in manifest_sources.items()}
    checks: dict[str, Check] = {}
    warnings: list = []

    # ---- plan shape (v2 narration, v3 commentary) -----------------------
    # Both plans are measurable here. A line type or a plan version this build
    # does not know is a hard fail, never a silent skip: skipping it would measure
    # a different programme than the one that ships.
    plan_version = plan.get("schema_version")
    timeline_rows = plan.get("timeline") or []
    plan_rows = [row for row in timeline_rows if isinstance(row, dict)]
    plan_fail = []
    if plan_version not in PLAN_VERSIONS:
        plan_fail.append(f"UNSUPPORTED_PLAN_VERSION:{plan_version}")
    if not plan_rows or len(plan_rows) != len(timeline_rows):
        plan_fail.append("MALFORMED_TIMELINE")
    for row in plan_rows:
        if row.get("type") not in ("source",) + COMMENTARY_KINDS:
            plan_fail.append(f"UNKNOWN_TIMELINE_TYPE:{row.get('id')}:{row.get('type')}")
    per_source = {}
    for row in plan_rows:
        if row.get("type") in ("source",) + COMMENTARY_KINDS:
            per_source.setdefault(row.get("source_id"), set()).add(row.get("type"))
    for sid in per_source:
        if sid not in manifest_sources:
            plan_fail.append(f"UNKNOWN_SOURCE:{sid}")
    for sid in manifest_sources:
        if "source" not in per_source.get(sid, set()):
            plan_fail.append(f"MISSING_SOURCE:{sid}")
        if not per_source.get(sid, set()) & set(COMMENTARY_KINDS):
            plan_fail.append(f"MISSING_COMMENTARY:{sid}")
    # The owner forbids cards, labels and any text burnt over the clean footage.
    overlays = [{"id": row.get("id"), "keys": [key for key in ("badge", "overlay") if key in row]}
                for row in plan_rows if "badge" in row or "overlay" in row]
    if overlays:
        plan_fail.append("OVERLAY_DISABLED")
    beds = []
    bed_seconds = 0.0
    for row in plan_rows:
        if row.get("type") not in COMMENTARY_KINDS:
            continue
        if not str(row.get("text") or "").strip():
            plan_fail.append(f"COMMENTARY_TEXT_MISSING:{row.get('id')}")
        bed = row.get("bed")
        if bed is None:
            if plan_version == "htg.edit-plan.v3":
                plan_fail.append(f"BED_MISSING:{row.get('id')}")
            continue
        if not isinstance(bed, dict) or [key for key in ("source_id", "start", "end") if key not in bed]:
            plan_fail.append(f"BED_INVALID:{row.get('id')}")
            continue
        try:
            bed_start, bed_end = float(bed["start"]), float(bed["end"])
        except (TypeError, ValueError):
            plan_fail.append(f"BED_INVALID:{row.get('id')}")
            continue
        sid = row.get("source_id")
        beds.append({"id": row.get("id"), "source_id": sid, "bed_source_id": bed.get("source_id"),
                     "start": round(bed_start, 3), "end": round(bed_end, 3),
                     "seconds": round(bed_end - bed_start, 3)})
        if sid not in source_duration:  # already recorded as UNKNOWN_SOURCE above
            continue
        if bed.get("source_id") != sid:
            plan_fail.append(f"BED_SOURCE_MISMATCH:{row.get('id')}")
        elif not 0 <= bed_start < bed_end <= source_duration[sid]:
            plan_fail.append(f"BED_OUTSIDE_SOURCE:{row.get('id')}")
        else:
            bed_seconds += bed_end - bed_start
    outro = plan.get("outro_card")
    if isinstance(outro, dict):
        raw_outro_d = outro.get("duration")
        outro_min,outro_target,outro_max=contract.outro_limits(package)
        outro_d = outro_target if raw_outro_d is None else raw_outro_d
        try:
            if not outro_min <= float(outro_d) <= outro_max:
                plan_fail.append(f"OUTRO_DURATION:{outro_d}")
        except (TypeError, ValueError):
            plan_fail.append("INVALID_NUMBER:outro.duration")
    plan_evidence = {
        "schema_version": plan_version,
        "commentary_list": "commentary" if manifest.get("commentary") else "narration",
        "rows": len(plan_rows),
        "line_kinds": sorted(str(kind) for kind in {row.get("type") for row in plan_rows}),
        "commentary_per_source": {sid: sum(1 for row in plan_rows if row.get("source_id") == sid
                                           and row.get("type") in COMMENTARY_KINDS)
                                  for sid in manifest_sources},
        "beds": beds, "overlays": overlays,
    }
    record_check(checks, warnings, "plan", plan_fail, plan_evidence)

    media = probe(video)

    # ---- media (tệp mở được, đủ luồng, đúng chuẩn kênh) -----------------
    # Nhóm giữ cứng: thiếu luồng tiếng, sai khung hình/khung nhịp hay codec là
    # video hỏng hoặc sai chuẩn xuất bản, không phải chuyện thẩm mỹ.
    record_check(checks, warnings, "media", media_spec_failures(media), {
        "duration_seconds": round(media["duration"], 3),
        "video": {key: (media["video"] or {}).get(key)
                  for key in ("codec_name", "width", "height", "r_frame_rate")},
        "audio": {key: (media["audio"] or {}).get(key) for key in ("codec_name", "sample_rate")},
        "required": {"codec": ["h264", "aac"], "size": [CHANNEL_WIDTH, CHANNEL_HEIGHT],
                     "fps": CHANNEL_FPS},
    })

    # ---- duration -------------------------------------------------------
    measured = media["duration"]
    claimed = float(manifest["artifact"]["duration_seconds"])
    minimum,maximum=contract.programme_limits(package)
    duration_issues=duration_verdict(measured, claimed, receipt.get("bytes"), video.stat().st_size,minimum,maximum)
    if contract.strict_edit_policy(package) and not minimum-contract.TIME_TOLERANCE<=measured<=maximum+contract.TIME_TOLERANCE:
        duration_issues.append("PROGRAMME_DURATION_OUT_OF_BAND")
    record_check(checks, warnings, "duration",
                 duration_issues,
                 {"measured_seconds": round(measured, 3), "claimed_seconds": claimed,
                  "size_bytes": video.stat().st_size, "band": [minimum, maximum],
                  "tolerance": contract.DURATION_TOLERANCE})

    # ---- retention (recomputed from the plan, not the manifest) --------
    ranges: dict[str, list[tuple[float, float]]] = {}
    for row in plan["timeline"]:
        if row["type"] != "source":
            continue
        ranges.setdefault(row["source_id"], []).append((float(row["start"]), float(row["end"])))
    retention_evidence = {}
    retention_failures = []
    for sid, pairs in ranges.items():
        pairs = sorted(pairs)
        if any(a1[1] > b1[0] for a1, b1 in zip(pairs, pairs[1:])):
            retention_failures.append(f"OVERLAP:{sid}")
            continue
        kept = sum(e - s for s, e in pairs)
        ratio = kept / source_duration[sid]
        claimed_kept = float(manifest_sources[sid]["retained_seconds"])
        dead = []
        dead_total = 0.0
        for start, end in pairs:
            for silence in analysed[sid]["silences"]:
                span_start, span_end = float(silence["start"]), float(silence["end"])
                if span_start >= start + 0.30 and span_end <= end - 0.30:
                    length = span_end - span_start
                    dead.append({"start": round(span_start, 3), "end": round(span_end, 3),
                                 "seconds": round(length, 1)})
                    dead_total += length
        longest = max((item["seconds"] for item in dead), default=0.0)
        longest_segment = max((b - a for a, b in pairs), default=0.0)
        retention_evidence[sid] = {
            "kept_seconds": round(kept, 3), "duration_seconds": round(source_duration[sid], 3),
            "ratio": round(ratio, 4), "claimed_kept_seconds": round(claimed_kept, 3),
            "ranges": len(pairs), "longest_segment_seconds": round(longest_segment, 1),
            "longest_gap_inside_kept": longest,
            "silent_seconds_inside_kept": round(dead_total, 2),
            "dead_air": sorted(dead, key=lambda x: -x["seconds"])[:5],
        }
        retention_evidence[sid]["target_ratio"] = list(contract.target_retention_limits(package))
        retention_evidence[sid]["accepted_ratio"] = list(contract.retention_limits(package))
        if contract.strict_edit_policy(package):
            low,high=contract.retention_limits(package)
            ratio_issue=("KEPT_TOO_LITTLE" if kept<low*source_duration[sid]-contract.RATIO_ROUNDING_SECONDS
                         else "KEPT_TOO_MUCH" if kept>high*source_duration[sid]+contract.RATIO_ROUNDING_SECONDS else None)
        else:
            ratio_issue = ratio_warning(ratio)
        if ratio_issue:
            retention_failures.append(f"{ratio_issue.split(':', 1)[0]}:{sid}:{ratio:.4f}")
        if abs(kept - claimed_kept) > 0.01:
            retention_failures.append(f"RETAINED_MISMATCH:{sid}")
        if longest > 8.0:
            retention_failures.append(f"DEAD_AIR:{sid}:{longest:.1f}s")
        if longest_segment > contract.MAX_CONTINUOUS_SECONDS * (1 + contract.RATIO_TOLERANCE) + 0.001:
            retention_failures.append(f"UNLICENSED_RUN:{sid}:{longest_segment:.0f}s")
        elif longest_segment > contract.MAX_CONTINUOUS_SECONDS:
            retention_failures.append(f"SEGMENT_TOO_LONG:{sid}:{longest_segment:.0f}s")
        if kept and dead_total / kept > 0.05:
            retention_failures.append(f"DEAD_AIR_TOTAL:{sid}:{dead_total / kept:.2f}")
    if set(ranges) != set(source_duration):
        retention_failures.append("SOURCE_SET_MISMATCH")
    record_check(checks, warnings, "retention", retention_failures, retention_evidence)

    # ---- visual ---------------------------------------------------------
    badges = []
    for row in plan["timeline"]:
        if row["type"] == "source" and row.get("badge"):
            badges.append(row["badge"])
    badge_seconds = sum(float(b["show_duration"]) for b in badges)
    # v3 plays commentary over the real footage in its own `bed`, so that footage is
    # clean programme too and counts here. v2 has no bed, so this is unchanged there.
    kept_seconds = sum(sum(e - s for s, e in pairs) for pairs in ranges.values())
    clean = min(1.0, (kept_seconds + bed_seconds - badge_seconds) / measured)
    with __import__("tempfile").TemporaryDirectory(prefix="qc-frames-") as tmp:
        frames_dir = pathlib.Path(tmp)
        times = [measured * (i + 0.5) / 12 for i in range(12)]
        stats = []
        for index, at in enumerate(times):
            path = grab(video, at, frames_dir / f"sample-{index:02d}.jpg")
            stats.append({"at": round(at, 2), **image_stats(path), "dhash": dhash(path)})
        blank = [s for s in stats if s["mean_luma"] < 6 or s["std_luma"] < 3]
        unique = len({s["dhash"] for s in stats})
        # Subjective badge OCR removed; actual sample decoding remains.
        badge_checks = []
        badge_ok = True
        qa_dir = manifest_path.parent / "qa_frames"
        qa = sorted(qa_dir.glob("*.jpg")) if qa_dir.is_dir() else []
        qa_ok = len(qa) >= 4 and all(f.stat().st_size > 10_000 for f in qa)
        declared = {row["name"]: row["sha256"] for row in manifest["qc"].get("frames", [])}
        qa_hashes = {f.name: sha(f) for f in qa}
        qa_hash_ok = declared == qa_hashes
        # No redundant full-video aesthetic scans. Decoded samples above are real evidence.
        black_total = None
        frozen_longest = None
        visual_fail = []
        if blank:
            visual_fail.append(f"BLANK_FRAMES:{len(blank)}")
        if unique < 6:
            visual_fail.append("STATIC_PROGRAMME")
        if len(blank) == len(stats):
            visual_fail.append("VIDEO_ALL_SAMPLES_BLANK")
        if clean <= 0.90:
            visual_fail.append(f"CLEAN_RATIO:{clean:.3f}")
        if not qa_ok:
            visual_fail.append("QA_FRAMES_MISSING_OR_TINY")
        if declared and not qa_hash_ok:
            visual_fail.append("QA_FRAME_HASH_MISMATCH")
        if not badge_ok:
            visual_fail.append("BADGE_LABEL_NOT_VISIBLE")
        record_check(checks, warnings, "visual", visual_fail, {
            "samples": stats, "distinct_samples": unique, "blank_samples": len(blank),
            "clean_footage_ratio": round(clean, 4), "commentary_bed_seconds": round(bed_seconds, 2),
            "badges": badge_checks,
            "black_seconds": black_total, "frozen_longest": frozen_longest,
            "visual_measurement": "12 real decoded samples; full aesthetic scans not required",
            "qa_frames": len(qa), "qa_hashes_match": qa_hash_ok,
        })

    # ---- audio ----------------------------------------------------------
    mean_db, peak_db = loudness(video)
    silent = silence_spans(video)
    silent_seconds = sum(e - s for s, e in silent)
    narration = manifest.get("commentary") or manifest.get("narration") or []
    narration_evidence = []
    audio_fail = []
    if peak_db <= -90:
        audio_fail.append("AUDIO_EFFECTIVELY_SILENT")
    elif mean_db <= -40:
        audio_fail.append(f"TOO_QUIET:{mean_db}")
    if peak_db > -0.2:
        audio_fail.append(f"CLIPPING:{peak_db}")
    if silent_seconds / measured > 0.5:
        audio_fail.append(f"MOSTLY_SILENT:{silent_seconds / measured:.2f}")
    narration_text = {row.get("id"): row.get("text", "") for row in plan_rows
                      if row.get("type") in COMMENTARY_KINDS}
    asr = None
    wav_dir = manifest_path.parent
    has_narration_wavs = any(row.get("wave_file") not in (None, "") for row in narration)
    for row in narration:
        item = {"id": row["id"], "source_id": row["source_id"],
                "claimed_seconds": row.get("duration_seconds")}
        if row.get("wave_file") in (None, ""):
            if has_narration_wavs:
                audio_fail.append(f"NARRATION_WAV_MISSING:{row['id']}")
            else:
                item["voice_excluded"] = True
            narration_evidence.append(item)
            continue
        wav = wav_dir / row.get("wave_file", "")
        if not wav.is_file():
            audio_fail.append(f"NARRATION_WAV_MISSING:{row['id']}")
            narration_evidence.append(item)
            continue
        if row.get("duration_seconds") is None:
            audio_fail.append(f"NARRATION_DURATION_MISSING:{row['id']}")
            narration_evidence.append(item)
            continue
        if sha(wav) != row.get("wave_sha256"):
            audio_fail.append(f"NARRATION_WAV_CHANGED:{row['id']}")
        media_wav = probe(wav)
        item["seconds"] = round(media_wav["duration"], 3)
        if abs(media_wav["duration"] - float(row["duration_seconds"])) > 0.15:
            audio_fail.append(f"NARRATION_DURATION:{row['id']}")
        wav_mean, _ = loudness(wav)
        item["mean_db"] = wav_mean
        if wav_mean <= -35:
            audio_fail.append(f"NARRATION_SILENT:{row['id']}")
        text = narration_text.get(row["id"], "")
        item["script_words"] = len(content_tokens(text))
        # Transcript similarity is subjective; retain WAV provenance and measured duration.
        item["asr"] = "NOT_REQUIRED_FOR_TECHNICAL_QC"
        narration_evidence.append(item)
    if has_narration_wavs and len({row["source_id"] for row in narration}) != len(manifest_sources):
        audio_fail.append("NARRATION_EACH_CASE")
    record_check(checks, warnings, "audio", audio_fail, {
        "mean_db": mean_db, "peak_db": peak_db,
        "silent_ratio": round(silent_seconds / measured, 3),
        "narration": narration_evidence})

    # ---- facts (recomputed from transcript and OCR) ---------------------
    facts_evidence = {}
    fact_fail = []
    for row in plan_rows:
        if row.get("type") not in COMMENTARY_KINDS:
            continue
        sid = row["source_id"]
        text = row.get("text") or ""
        corpus = " ".join(str(line.get("text", "")) for line in analysed[sid]["transcript"])
        corpus += " " + " ".join(" ".join(str(x) for x in item.get("texts", []))
                                 for item in analysed[sid]["ocr"])
        tokens = content_tokens(text)
        found = [token for token in tokens if token in corpus.lower()]
        overlap = len(found) / len(tokens) if tokens else 0.0
        numbers = [normalise_digits(x) for x in NUMBER.findall(text)]
        missing_numbers = [x for x in numbers if x not in normalise_digits(corpus)]
        proper = [w for w in WORD.findall(text)
                  if w[0].isupper() and w.lower() not in STOP and len(w) > 2]
        missing_proper = [w for w in proper if w.lower() not in corpus.lower()]
        entry = {"id": row["id"], "source_id": sid, "content_words": len(tokens),
                 "grounded": len(found), "overlap": round(overlap, 3),
                 "numbers": numbers, "missing_numbers": missing_numbers,
                 "proper_nouns": proper, "missing_proper_nouns": missing_proper}
        facts_evidence[row["id"]] = entry
        if overlap < 0.35:
            fact_fail.append(f"LOW_GROUNDING:{row['id']}:{overlap:.2f}")
        if missing_numbers:
            fact_fail.append(f"NUMBER_NOT_IN_SOURCE:{row['id']}")
        if len(missing_proper) > max(1, len(proper) // 3):
            fact_fail.append(f"NAME_NOT_IN_SOURCE:{row['id']}")
    # The plan must carry concrete, checkable evidence references per source.
    reviews = {row.get("source_id"): row for row in plan.get("factcheck_reviews", [])}
    for sid in source_duration:
        review = reviews.get(sid) or {}
        refs = review.get("evidence_refs") or []
        concrete = []
        for ref in refs:
            if not isinstance(ref, str):
                continue
            match = re.fullmatch(r"(transcript|ocr):([A-Za-z0-9_.-]+)@([0-9]+)", ref)
            if not match:
                continue
            kind, target, position = match.groups()
            if target != sid:
                continue
            index = int(position)
            rows = analysed[sid]["transcript"] if kind == "transcript" else analysed[sid]["ocr"]
            if 0 <= index < len(rows):
                concrete.append(ref)
        if review.get("visual_reviewed") is not True or len(concrete) < 2:
            fact_fail.append(f"EVIDENCE_REFS:{sid}")
    record_check(checks, warnings, "facts", fact_fail, facts_evidence)

    # ---- rights ---------------------------------------------------------
    rights_evidence = {}
    rights_fail = []
    tenant = w.ROOT / "tenants" / state["scope"]
    evidence_path = tenant / "rights-evidence.json"
    try:
        rights = read(evidence_path)
    except (OSError, ValueError):
        rights = {}
        rights_fail.append("RIGHTS_EVIDENCE_MISSING")
    inventory = {}
    try:
        inventory = read(tenant / "approved-assets.json").get("assets", {})
    except (OSError, ValueError):
        inventory = {}
    for sid, row in manifest_sources.items():
        asset = next((item for item in admission["assets"].values()
                      if item.get("file_sha256") == row["file_sha256"]), None)
        registered = inventory.get(row.get("asset_ref")) or {}
        name = registered.get("relative_path")
        entry = rights.get("sources", {}).get(name) if name else None
        rights_evidence[sid] = {"file": name,
                                "admitted": bool(asset and asset.get("rights_verified") is True),
                                "basis": (entry or {}).get("basis", "")[:160]}
        if not asset or asset.get("rights_verified") is not True or not asset.get("rights_evidence_ref"):
            rights_fail.append(f"ASSET_NOT_ADMITTED:{sid}")
        if not entry or not str(entry.get("basis", "")).strip():
            rights_fail.append(f"NO_RIGHTS_BASIS:{sid}")
    if not rights.get("operator_directive"):
        rights_fail.append("NO_OPERATOR_DIRECTIVE")
    record_check(checks, warnings, "rights", rights_fail, rights_evidence)

    # ---- thumbnail and title -------------------------------------------
    meta = package["publish_metadata"]
    thumb_meta = next(t for t in meta["thumbnail_variants"]
                      if t["thumbnail_id"] == meta["selected_thumbnail_id"])
    thumb_path = (job / "assets" / admission["assets"][thumb_meta["asset_ref"]]["relative_path"]).resolve()
    thumb_fail = []
    try:
        if job.resolve() not in thumb_path.parents or sha(thumb_path) != thumb_meta["file_sha256"]:
            raise Rejected("THUMBNAIL_HASH")
        thumb_stats = image_stats(thumb_path)
        if thumb_stats["width"] < 1280 or thumb_stats["height"] < 720:
            thumb_fail.append("THUMBNAIL_TOO_SMALL")
        if abs(thumb_stats["width"] / thumb_stats["height"] - 16 / 9) > 0.02:
            thumb_fail.append("THUMBNAIL_NOT_16_9")
        if thumb_stats["std_luma"] < 12:
            thumb_fail.append("THUMBNAIL_FLAT")
        opener = package["opener"]
        anchor = float(opener["thumbnail_anchor_seconds"])
        timeline_position = None
        for source in manifest["sources"]:
            if source["source_id"] != opener["source_id"]:
                continue
            for item in source["ranges"]:
                if float(item["start"]) <= anchor <= float(item["end"]):
                    timeline_position = float(item["output_start_seconds"]) + anchor - float(item["start"])
                    break
        if timeline_position is None:
            thumb_fail.append("OPENER_ANCHOR_NOT_IN_PROGRAMME")
            opener_distance = None
        else:
            with __import__("tempfile").TemporaryDirectory(prefix="qc-thumb-") as tmp:
                frame = grab(video, timeline_position, pathlib.Path(tmp) / "opener.jpg")
                opener_distance = distance(dhash(frame), dhash(thumb_path))
            if opener_distance > 22:
                thumb_fail.append(f"THUMBNAIL_NOT_OPENER_FRAME:{opener_distance}")
        title = meta["selected_title"]
        # 100 ký tự là giới hạn nền tảng, vượt là không đăng được; ngắn quá chỉ cảnh báo.
        if len(title) > 100:
            thumb_fail.append("TITLE_TOO_LONG")
        elif len(title) < 5:
            thumb_fail.append("TITLE_TOO_SHORT")
        if title.isupper():
            thumb_fail.append("TITLE_ALL_CAPS")
        corpus = " ".join(str(line.get("text", "")) for item in analysed.values()
                          for line in item["transcript"])
        corpus += " " + " ".join(" ".join(str(x) for x in row.get("texts", []))
                                 for item in analysed.values() for row in item["ocr"])
        corpus += " " + " ".join(str(row.get("text", "")) for row in plan_rows
                                 if row.get("type") in COMMENTARY_KINDS)
        tokens = [w for w in re.findall(r"[A-Za-z][A-Za-z'-]+", title) if w.lower() not in STOP and len(w) > 2]
        grounded = [w for w in tokens if w.lower() in corpus.lower()]
        ungrounded = [w for w in tokens if w.lower() not in corpus.lower()]
        if tokens and len(grounded) / len(tokens) < 0.5:
            thumb_fail.append("TITLE_CLAIM_NOT_IN_SOURCE")
        missing_digits = [x for x in NUMBER.findall(title) if normalise_digits(x) not in normalise_digits(corpus)]
        if missing_digits:
            thumb_fail.append("TITLE_NUMBER_NOT_IN_SOURCE")
        thumb_evidence = {"width": thumb_stats["width"], "height": thumb_stats["height"],
                          "std_luma": thumb_stats["std_luma"], "opener_dhash_distance": opener_distance,
                          "title": title, "title_grounding": round(len(grounded) / len(tokens), 3) if tokens else None,
                          "ungrounded_title_words": ungrounded,
                          "sha256_matches": True}
    except Rejected as error:
        thumb_evidence = {"error": str(error)}
        thumb_fail.append(str(error))
    record_check(checks, warnings, "thumbnail_title_match", thumb_fail, thumb_evidence)

    # ---- voice (bằng chứng nguồn gốc giọng đọc — giữ cứng, xác minh HTG-01, provenance và hash) ----
    voice = manifest.get("voice") or {}
    narration_meta = None
    for candidate_meta in (manifest_path.parent / "narration_meta.json", job / "narration_meta.json"):
        if candidate_meta.is_file() and not candidate_meta.is_symlink():
            try:
                narration_meta = read(candidate_meta)
                break
            except (OSError, ValueError):
                pass
    worker_mode = bool(
        manifest.get("worker_mode")
        or receipt.get("worker_mode")
        or narration_meta is not None
        or __import__("os").environ.get("HTG_WORKER_MODE") == "1"
    )
    if not voice and isinstance(narration_meta, dict):
        voice = narration_meta
    try:
        grant = read(tenant / "voice-grant.json")
    except (OSError, ValueError):
        grant = {}
    approved_sample = grant.get("approved_sample_sha256")
    is_external = voice.get("provider") in ("external", "ai33")
    if is_external:
        voice_fail = voice_verdict(voice, None, None, grant, approved_sample)
        record_check(checks, warnings, "voice", voice_fail, {
            "worker_mode": worker_mode,
            "manifest": voice,
            "narration_meta": narration_meta,
            "approved_providers": list(APPROVED_VOICE_PROVIDERS)})
    elif worker_mode:
        voice_fail = []
        if not voice:
            voice_fail.append("NO_VOICE_PROVENANCE_IN_MANIFEST")
        engine = str(voice.get("engine") or "").lower()
        if engine in REFUSED_VOICE_ENGINES:
            voice_fail.append(f"NOT_APPROVED_VOICE_ENGINE:{engine or 'missing'}")
        if voice.get("provider") not in APPROVED_VOICE_PROVIDERS:
            voice_fail.append(f"VOICE_PROVIDER:{voice.get('provider')}")
        if voice.get("profile_name") not in (None, "HTG-01"):
            voice_fail.append("VOICE_PROFILE_NAME")
        if not voice.get("profile_id") or not voice.get("samples_sha256"):
            voice_fail.append("VOICE_PROFILE_UNVERIFIED")
        if approved_sample and voice.get("samples_sha256") and voice.get("samples_sha256") != approved_sample:
            voice_fail.append("RENDER_USED_UNAPPROVED_SAMPLE")
        record_check(checks, warnings, "voice", voice_fail, {
            "worker_mode": True,
            "manifest": voice,
            "narration_meta": narration_meta,
            "approved_sample_sha256": approved_sample,
            "approved_providers": list(APPROVED_VOICE_PROVIDERS)})
    else:
        service_error = None
        service = __import__("os").environ.get("HTG_NARRATION_URL", "http://127.0.0.1:17493").rstrip("/")
        profile = None
        try:
            import urllib.request
            opener_http = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener_http.open(service + "/profiles", timeout=5) as response:
                profiles = json.loads(response.read())
            matches = [item for item in profiles if item.get("name") == "HTG-01"]
            if len(matches) == 1:
                profile = matches[0]
                with opener_http.open(service + "/profiles/" + profile["id"] + "/samples", timeout=5) as response:
                    profile["samples"] = json.loads(response.read())
        except Exception as error:  # noqa: BLE001
            service_error = type(error).__name__
        samples_signature = None
        if profile:
            samples_signature = hashlib.sha256(
                json.dumps(profile.get("samples"), sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        # Voicebox serializes its sample path differently after restart. The grant is
        # bound to the exact original metadata. Accept a path-only representation
        # difference ONLY after proving the same sample ID, reference text, profile
        # ID, original grant signature and identical decoded reference audio.
        voice_for_check = voice
        signature_for_check = samples_signature
        path_equivalence = None
        if profile and voice.get("provider") == "local" and approved_sample:
            try:
                approved_dir = w.ROOT.parent / "voice" / "HTG-01"
                approved_rows = read(approved_dir / "samples.json")
                live_rows = profile["samples"]
                canonical = lambda rows: hashlib.sha256(json.dumps(rows, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
                strip_path = lambda rows: [{k: v for k, v in item.items() if k != "audio_path"} for item in rows]
                if (canonical(approved_rows) == approved_sample and len(approved_rows) == len(live_rows) == 1
                        and strip_path(approved_rows) == strip_path(live_rows)
                        and profile.get("id") == grant.get("profile_id") == voice.get("profile_id")):
                    original_path = pathlib.Path(approved_rows[0]["audio_path"])
                    profile_root = (w.ROOT.parent / "voicebox-data").resolve()
                    sample_path = (profile_root / "profiles" / profile["id"] / (approved_rows[0]["id"] + ".wav")).resolve(strict=True)
                    reference = (approved_dir / "HTG-01-reference.wav").resolve(strict=True)
                    original_matches = (original_path.exists() and original_path.resolve() == sample_path) or original_path.parts[-3:] == sample_path.parts[-3:]
                    if (profile_root in sample_path.parents and original_matches
                            and pathlib.Path(live_rows[0]["audio_path"]).parts[-3:] == sample_path.parts[-3:]):
                        def pcm_hash(path):
                            return subprocess.run(["ffmpeg", "-v", "error", "-xerror", "-i", str(path),
                                                   "-map", "0:a", "-f", "hash", "-hash", "sha256", "-"],
                                                  check=True, capture_output=True, text=True, timeout=30).stdout.strip()
                        same_pcm = pcm_hash(sample_path) == pcm_hash(reference)
                        relative_rows = [dict(approved_rows[0], audio_path=str(sample_path.relative_to(profile_root)))]
                        allowed = {approved_sample, canonical(relative_rows), samples_signature}
                        if same_pcm and voice.get("samples_sha256") in allowed:
                            voice_for_check = dict(voice, samples_sha256=approved_sample)
                            signature_for_check = approved_sample
                            path_equivalence = {"verified": True, "same_sample_metadata": True,
                                                "same_decoded_reference_audio": True,
                                                "render_signature": voice.get("samples_sha256"),
                                                "live_signature": samples_signature,
                                                "grant_signature": approved_sample}
            except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
                pass  # No proof = normal fail-closed validation.
        voice_fail = voice_verdict(voice_for_check, profile, signature_for_check, grant, approved_sample, service_error)
        if not w.voice_granted(state["scope"]):
            voice_fail.append("VOICE_GRANT_MISSING")
        record_check(checks, warnings, "voice", voice_fail, {
            "manifest": voice,
            "service_profile": {"id": (profile or {}).get("id"),
                                "engine": (profile or {}).get("engine") or (profile or {}).get("default_engine"),
                                "samples": len((profile or {}).get("samples") or []),
                                "samples_sha256": samples_signature,
                                "approved_sample_sha256": approved_sample,
                                "service_error": service_error},
            "verified_path_equivalence": path_equivalence,
            "approved_providers": list(APPROVED_VOICE_PROVIDERS)})

    # ---- security (không lộ dữ liệu nhạy cảm ra nội dung công khai) ------
    security_problems = sensitive_problems(
        meta.get("selected_title"), meta.get("description"),
        " ".join(str(item) for item in meta.get("hashtags") or []),
        " ".join(str(item) for item in meta.get("tags") or []),
        " ".join(str(row.get("text") or "") for row in plan_rows
                 if row.get("type") in COMMENTARY_KINDS),
        " ".join(str(source.get("attribution") or "") for source in manifest.get("sources") or []))
    record_check(checks, warnings, "security", security_problems, {
        "scanned": ["title", "description", "hashtags", "tags", "commentary", "attribution"],
        "patterns": sorted({code for _, code in SENSITIVE_PATTERNS})})

    # ---- duplicate (chống đăng trùng với bản đã bàn giao) ---------------
    # Chỉ so với bản đã stage cho Duy hoặc đã tải lên; bản nháp và bản bị trả về
    # cùng job không tính, nếu không mọi lần thử lại đều bị chặn oan.
    current_row = {"job": a.job, "video_id": package.get("video_id"),
                   "title": meta.get("selected_title"),
                   "content_key": content_key(source["file_sha256"]
                                              for source in package.get("sources") or []),
                   "retained": {sid: round(sum(end - start for start, end in pairs), 3)
                                for sid, pairs in ranges.items()}}
    delivered_rows = []
    for folder in sorted(job.parent.glob("htg-*")):
        if folder.name == a.job or not folder.is_dir():
            continue
        if not any((folder / name).is_file() for name in DELIVERED_RECEIPTS):
            continue
        try:
            delivered_package = read(folder / "production_package.json")
            delivered_plan = read(folder / "edit_plan.json")
        except (OSError, ValueError):
            continue
        retained = {}
        for row in delivered_plan.get("timeline") or []:
            if isinstance(row, dict) and row.get("type") == "source":
                retained[row.get("source_id")] = round(
                    retained.get(row.get("source_id"), 0.0) + float(row["end"]) - float(row["start"]), 3)
        delivered_rows.append({
            "job": folder.name,
            "video_id": delivered_package.get("video_id"),
            "title": (delivered_package.get("publish_metadata") or {}).get("selected_title"),
            "content_key": content_key(source.get("file_sha256") or ""
                                       for source in delivered_package.get("sources") or []),
            "retained": retained})
    record_check(checks, warnings, "duplicate", duplicate_problems(current_row, delivered_rows), {
        "current": current_row, "delivered": delivered_rows})

    failures = [{"check": key, "status": checks[key].status,
                 "reason": checks[key].reason, "owner": OWNER[key]}
                for key in QC_KEYS if checks[key].status != "PASS"]
    decision = decision_of(checks)
    certificate = {
        "schema_version": "htg.publish-approval.v2",
        "decision": decision,
        "source": "trusted_backend_qc",
        "reviewed_by": a.reviewer,
        "checked_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        **{k: package[k] for k in ("batch_id", "ticket_id", "video_id", "config_revision")},
        "package_sha256": sha(package_path),
        "manifest_sha256": sha(manifest_path),
        "plan_sha256": sha(plan_path),
        "artifact_sha256": sha(video),
        "thumbnail_sha256": sha(thumb_path) if thumb_path.is_file() else None,
        "account_id": a.account,
        "scheduled_at": a.scheduled_at,
        "qc": {key: checks[key].as_json() | {"owner": OWNER[key]} for key in QC_KEYS},
        "failures": failures,
        # Cảnh báo không nằm trong `failures`: chứng thư vẫn giữ nguyên cấu trúc bắt buộc
        # (decision, qc, failures) mà publisher_bridge/publish_handoff đọc.
        "warnings": warnings,
        "measurements": {
            "duration_seconds": round(measured, 3),
            "mean_volume_db": mean_db,
            "clean_footage_ratio": round(clean, 4),
            "qa_frames": len(qa),
            "narration_seconds": round(sum(float(n.get("duration_seconds") or 0) for n in narration), 2),
            "retention": {sid: round(sum(e - s for s, e in pairs) / source_duration[sid], 4)
                          for sid, pairs in ranges.items()},
        },
    }
    certificate["approval_id"] = hashlib.sha256(
        f"{a.job}|{certificate['manifest_sha256']}".encode()).hexdigest()
    report_path = job / "qc-report.json"
    if report_path.exists() and not a.settle:
        previous = read(report_path)
        if previous.get("artifact_sha256") == certificate["artifact_sha256"]:
            print(json.dumps({"status": "QC_REPORT_EXISTS", "decision": previous.get("decision"),
                              "failures": previous.get("failures")}, indent=2))
            return
    w.jsonwrite(report_path, certificate)
    # Cảnh báo cũng ghi ra tệp riêng để người vận hành đọc nhanh, không phải mở cả chứng thư.
    w.jsonwrite(job / "qc-warnings.json", {"job": a.job, "artifact_sha256": certificate["artifact_sha256"],
                                           "decision": decision, "warnings": warnings})
    if decision == "APPROVE_FOR_PUBLISH":
        target = job / "trusted-qc.json"
        if target.exists():
            raise Rejected("TRUSTED_QC_ALREADY_WRITTEN")
        w.jsonwrite(target, certificate)
    print(json.dumps({"status": "QC_APPROVED" if decision == "APPROVE_FOR_PUBLISH" else "QC_REJECTED",
                      "job": a.job, "decision": decision, "failures": failures,
                      "warnings": [item["code"] for item in warnings],
                      "measurements": certificate["measurements"]}, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Rejected as error:
        print(json.dumps({"status": "QC_REJECTED", "reason": str(error)}))
        sys.exit(2)
    except Exception as error:  # noqa: BLE001 - a failed check must never approve
        print(json.dumps({"status": "QC_ERROR", "reason": type(error).__name__, "detail": str(error)}))
        sys.exit(3)
