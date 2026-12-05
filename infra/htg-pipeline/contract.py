"""Versioned, fail-closed Trang -> Huy -> Duy file contract.

The trusted dispatcher provides admission.json and the asset root; never take
those from source metadata, chat or research content.
"""
from __future__ import annotations
import hashlib
import json
import math
import os
import re
import subprocess
from pathlib import Path

PACKAGE_VERSION = "htg.production-package.v1"
PLAN_VERSION = "htg.edit-plan.v3"
MANIFEST_VERSION = "htg.edit-manifest.v1"
MIN_SECONDS, MAX_SECONDS = 1200, 1500
MAX_EXTENSION_SECONDS = 1740
# Bot 3 (Huy) policy: retain 30-40% of each source video's core duration,
# standard output 20-25 minutes (1200-1500s), max extension 29 minutes (1740s)
# if script is unfinished; no fixed 240s outro.
MAX_CONTINUOUS_SECONDS = 180.0
MIN_KEPT_SECONDS = 20.0
TARGET_MIN_RATIO = .30
TARGET_MAX_RATIO = .40
RATIO_ROUNDING_TOLERANCE = .05
RATIO_TOLERANCE = .05
MIN_RATIO = .30
MAX_RATIO = .40
MAX_KEPT_RATIO = TARGET_MAX_RATIO
EDIT_POLICY_REVISION = 2
NEW_MIN_RATIO, NEW_MAX_RATIO = .30, .40

def strict_edit_policy(package):
    return type(package.get("config_revision")) is int and package["config_revision"] >= EDIT_POLICY_REVISION

def retention_limits(package):
    return (NEW_MIN_RATIO, NEW_MAX_RATIO) if strict_edit_policy(package) else (MIN_RATIO, MAX_RATIO)

def target_retention_limits(package):
    return (NEW_MIN_RATIO, NEW_MAX_RATIO) if strict_edit_policy(package) else (TARGET_MIN_RATIO, TARGET_MAX_RATIO)

PARALLEL_EDIT_REVISION = 3

def parallel_edit_policy(package):
    return type(package.get("config_revision")) is int and package["config_revision"] >= PARALLEL_EDIT_REVISION

def programme_limits(package):
    # Standard output 20-25 minutes (1200-1500s); allow up to 29 minutes (1740s) if script is unfinished.
    return (MIN_SECONDS, MAX_EXTENSION_SECONDS) if parallel_edit_policy(package) else (MIN_SECONDS, MAX_SECONDS)

def outro_limits(package):
    return (0.0, OUTRO_TARGET_SECONDS, OUTRO_MAX_SECONDS)

OUTRO_TARGET_SECONDS = 15.0
OUTRO_MIN_SECONDS = 12.0
OUTRO_MAX_SECONDS = 18.0
COMMENTARY_MIN_SHARE, COMMENTARY_MAX_SHARE = .20, .42
MIN_COMMENTARY_SECONDS = 8.0
MIN_SOURCE_CLIP_SECONDS = 1.0
RATIO_ROUNDING_SECONDS = .001
TIME_TOLERANCE = .15
# Chính sách dung sai (LỆNH KHẨN 01/12/2026): lệch nhỏ về thời lượng, tỷ lệ cắt ghép,
# lời dẫn và hình thức là CẢNH BÁO, không phải lý do dựng lại cả bộ phim.
DURATION_TOLERANCE = .05
AV_SYNC_TOLERANCE = .5


def band(low, high, tolerance):
    """Mở rộng một khoảng đóng theo dung sai tương đối."""
    return low * (1 - tolerance), high * (1 + tolerance)


def classify(value, low, high, tolerance):
    """ok = trong khoảng gốc · warn = trong dung sai tương đối · fail = ngoài dung sai."""
    keep_low, keep_high = band(low, high, tolerance)
    if low <= value <= high:
        return "ok"
    if keep_low <= value <= keep_high:
        return "warn"
    return "fail"


def classify_points(value, low, high, points):
    """Như `classify` nhưng dung sai tính bằng điểm phần trăm tuyệt đối."""
    if low - 1e-9 <= value <= high + 1e-9:
        return "ok"
    if low - points - 1e-9 <= value <= high + points + 1e-9:
        return "warn"
    return "fail"
ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
HASH_RE = re.compile(r"^[0-9a-f]{64}$")
VIETNAMESE_DIACRITICS_RE = re.compile(r"[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴÈÉẸẺẼÊỀẾỆỂỄÌÍỊỈĨÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠÙÚỤỦŨƯỪỨỰỬỮỲÝỴỶỸĐ]")
NON_LATIN_LETTER_RE = re.compile(r"[^\x00-\x7F\u2010-\u2027\u2030-\u205E]")


def is_english_script(text, language=None):
    """Return True only when commentary text is non-empty English before Voice API dispatch."""
    if language is not None and str(language).strip().lower() != "en":
        return False
    if not isinstance(text, str) or not text.strip():
        return False
    if VIETNAMESE_DIACRITICS_RE.search(text):
        return False
    # Allow ASCII letters, digits, punctuation, and common typographic dashes/quotes; reject non-ASCII letters.
    for ch in text:
        if ord(ch) > 127 and ch.isalpha():
            return False
    return bool(re.search(r"[A-Za-z]", text))


class Blocked(ValueError):
    """An actionable invalid/incomplete job. Never publish from this state."""


def require(ok, reason):
    if not ok:
        raise Blocked(reason)


def mapping(value, name):
    require(isinstance(value, dict), f"INVALID_OBJECT:{name}")
    return value


def seq(value, name, minimum=1):
    require(isinstance(value, list) and len(value) >= minimum, f"MISSING_LIST:{name}")
    return value


def string(value, name):
    require(isinstance(value, str) and bool(value.strip()), f"MISSING_TEXT:{name}")
    return value


def ident(value, name):
    require(isinstance(value, str) and ID_RE.fullmatch(value), f"INVALID_ID:{name}")
    return value


def number(value, name):
    require(type(value) in (int, float) and math.isfinite(value), f"INVALID_NUMBER:{name}")
    return float(value)


def digest(value, name):
    require(isinstance(value, str) and HASH_RE.fullmatch(value), f"INVALID_HASH:{name}")
    return value


def sha256(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def read_json(path):
    return mapping(json.loads(Path(path).read_text(encoding="utf8")), str(path))


def write_json(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp")
    with temp.open("x", encoding="utf8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False, allow_nan=False)
        f.write("\n")
    try:
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def probe(path):
    result = subprocess.run(
        ["ffprobe","-v","error","-show_streams","-show_format","-of","json",str(path)],
        check=True, capture_output=True, text=True,
    )
    data = json.loads(result.stdout)
    video = next((s for s in data["streams"] if s["codec_type"] == "video"), None)
    audio = next((s for s in data["streams"] if s["codec_type"] == "audio"), None)
    duration = float(data["format"]["duration"])
    require(math.isfinite(duration) and duration > 0, "INVALID_MEDIA_DURATION")
    return {"duration_s":duration, "video":video, "audio":audio}


def resolve_asset(root, relative):
    """Resolve only dispatcher-selected paths under a single job asset root."""
    root = Path(root).resolve(strict=True)
    rel = Path(string(relative,"asset_path"))
    require(not rel.is_absolute() and ".." not in rel.parts, "INVALID_ASSET_PATH")
    current = root
    for part in rel.parts:
        current = current / part
        require(not current.is_symlink(), "ASSET_SYMLINK")
    path = current.resolve(strict=True)
    require(root in path.parents and path.is_file(), "ASSET_OUTSIDE_ROOT")
    return path


def intervals(rows, duration, name):
    pairs = []
    for row in seq(rows,name):
        row = mapping(row,name)
        s,e = number(row.get("start"),name),number(row.get("end"),name)
        require(0 <= s < e <= duration and e-s > .5, f"RANGE_BOUNDS:{name}")
        pairs.append((s,e))
    ordered = sorted(pairs)
    require(all(a[1] <= b[0] for a,b in zip(ordered,ordered[1:])),f"OVERLAP_OR_DUPLICATE:{name}")
    return sum(e-s for s,e in pairs)


def check_usage(kept, duration, name, package=None):
    """New jobs retain 20–40% of each original source; old admitted packages stay readable."""
    low, high = retention_limits(package or {})
    require(kept > 0,f"NO_SOURCE_FOOTAGE:{name}")
    require(kept >= low*duration-RATIO_ROUNDING_SECONDS,f"KEPT_TOO_LITTLE:{name}")
    require(kept <= high*duration+RATIO_ROUNDING_SECONDS,f"KEPT_TOO_MUCH:{name}")


check_ratio = check_usage


def check_continuous(ranges, name):
    for start, end in ranges:
        require(end-start <= MAX_CONTINUOUS_SECONDS*(1+RATIO_TOLERANCE)+.001,f"UNLICENSED_RUN:{name}:{end-start:.0f}s")


def validate_package(package, admission, package_sha, asset_root=None, verify_media=True):
    p, a = mapping(package,"package"), mapping(admission,"admission")
    require(p.get("schema_version")==PACKAGE_VERSION,"PACKAGE_VERSION")
    require(p.get("readiness")=="READY","PACKAGE_NOT_READY")
    require(a.get("schema_version")=="htg.editor-admission.v1" and a.get("decision")=="ALLOW","ADMISSION_REQUIRED")
    require(digest(a.get("package_sha256"),"admission.package_sha256")==package_sha,"PACKAGE_HASH_MISMATCH")
    for key in ("batch_id","ticket_id","video_id","topic_id","config_revision"):
        if key=="config_revision" and type(p.get(key)) is int:
            require(p[key]>0,"CONFIG_REVISION")
        else:
            ident(p.get(key),key)
        require(a.get(key)==p[key],f"ADMISSION_SCOPE:{key}")
    require(p.get("format")=="bodycam_compilation","FORMAT")
    target=number(p.get("target_duration_seconds"),"target_duration_seconds")
    min_seconds,max_seconds=programme_limits(p)
    require(min_seconds<=target<=max_seconds,"TARGET_DURATION")
    if parallel_edit_policy(p):
        require(2<=len(seq(p.get("sources"),"sources",2))<=5,"SOURCE_COUNT_MUST_BE_2_TO_5")
    files = mapping(a.get("assets"),"admission.assets")
    sources={}
    hashes=set()
    planned=0.
    total=0.
    for row in seq(p.get("sources"),"sources",1):
        row=mapping(row,"source")
        sid=ident(row.get("source_id"),"source_id")
        ref=ident(row.get("asset_ref"),"asset_ref")
        h=digest(row.get("file_sha256"),"file_sha256")
        require(sid not in sources and h not in hashes,"DUPLICATE_SOURCE")
        hashes.add(h)
        duration=number(row.get("duration_seconds"),"duration_seconds")
        require(720<=duration<=1500 if parallel_edit_policy(p) else duration>=2,"SOURCE_DURATION")
        require(row.get("raw_classification")=="CONTINUOUS","NOT_CONTINUOUS")
        string(row.get("canonical_ref"),"canonical_ref")
        evidence=string(row.get("rights_evidence_ref"),"rights_evidence_ref")
        string(row.get("attribution"),"attribution")
        trusted=mapping(files.get(ref),ref)
        require(trusted.get("rights_verified") is True
                and trusted.get("rights_evidence_ref")==evidence
                and trusted.get("file_sha256")==h,"RIGHTS_OR_HASH_NOT_VERIFIED")
        kept=number(row.get("planned_excerpt_seconds"),"planned_excerpt_seconds")
        check_usage(kept,duration,sid,p)
        if row.get("planned_excerpt_ranges"):
            pairs=[(number(r.get("start"),"range.start"),number(r.get("end"),"range.end"))
                   for r in seq(row["planned_excerpt_ranges"],"planned_excerpt_ranges")]
            require(abs(intervals(row["planned_excerpt_ranges"],duration,sid)-kept)<.01,"PLANNED_RANGE_TOTAL")
            check_continuous(pairs,sid)
        info=dict(row)
        if verify_media:
            path=resolve_asset(asset_root,trusted.get("relative_path"))
            require(sha256(path)==h,f"SOURCE_HASH_MISMATCH:{sid}")
            media=probe(path)
            require(media["video"] and media["audio"],f"SOURCE_STREAMS_MISSING:{sid}")
            require(abs(media["duration_s"]-duration)<=TIME_TOLERANCE,f"SOURCE_DURATION_MISMATCH:{sid}")
            info["path"]=path
            info["actual_duration"]=media["duration_s"]
        sources[sid]=info
        total+=duration
        planned+=kept
    require(abs(total-number(p.get("source_total_seconds"),"source_total_seconds"))<.01,"SOURCE_TOTAL_MISMATCH")
    require(abs(planned-number(p.get("planned_excerpt_total_seconds"),"planned_excerpt_total_seconds"))<.01,"PLANNED_TOTAL_MISMATCH")
    contribution=mapping(p.get("original_contribution_plan"),"original_contribution_plan")
    string(contribution.get("description"),"original_contribution_plan.description")
    extra=number(contribution.get("estimated_seconds"),"original_contribution_plan.estimated_seconds")
    require(extra>0 and min_seconds<=planned+extra<=max_seconds,"PLANNED_TOTAL_OUT_OF_BAND")
    if parallel_edit_policy(p):
        prior=False
        for source in p["sources"]:
            carry=source.get("carryover")
            require(type(carry) is bool,"SOURCE_FIFO_PROVENANCE")
            require(not prior or carry,"SOURCE_FIFO_TIMELINE_ORDER")
            prior=prior or carry
    op=mapping(p.get("opener"),"opener")
    opener=ident(op.get("source_id"),"opener.source_id")
    require(opener in sources and next(iter(sources))==opener,"OPENER_SOURCE_ORDER")
    anchor=number(op.get("thumbnail_anchor_seconds"),"opener.thumbnail_anchor_seconds")
    require(0 <= anchor < sources[opener]["duration_seconds"],"THUMBNAIL_ANCHOR")
    string(op.get("hook_rationale"),"opener.hook_rationale")
    string(op.get("event_promise"),"opener.event_promise")
    meta=mapping(p.get("publish_metadata"),"publish_metadata")
    titles=[]
    for candidate in seq(meta.get("title_candidates"),"title_candidates",5):
        candidate=mapping(candidate,"title_candidate")
        title=string(candidate.get("title"),"title")
        require(title not in titles and 0<=number(candidate.get("score"),"title.score")<=100,"TITLE_CANDIDATE")
        titles.append(title)
    require(meta.get("selected_title") in titles,"SELECTED_TITLE")
    string(meta.get("description"),"description")
    require(meta.get("language")=="en","LANGUAGE")
    string(meta.get("category"),"category")
    for key in ("hashtags","tags"):
        for entry in seq(meta.get(key),key,0):
            string(entry,key)
    thumb_id=ident(meta.get("selected_thumbnail_id"),"selected_thumbnail_id")
    variants={}
    for thumb in seq(meta.get("thumbnail_variants"),"thumbnail_variants"):
        thumb=mapping(thumb,"thumbnail")
        tid=ident(thumb.get("thumbnail_id"),"thumbnail_id")
        require(tid not in variants,"DUPLICATE_THUMBNAIL")
        variants[tid]=thumb
    require(thumb_id in variants,"THUMBNAIL_SELECTED_MISSING")
    thumb=variants[thumb_id]
    require(thumb.get("source_id")==opener and abs(number(thumb.get("anchor_seconds"),"thumbnail_anchor")-anchor)<.01,"THUMBNAIL_OPENER_MISMATCH")
    require(thumb.get("status")=="READY","THUMBNAIL_NOT_READY")
    t_ref=ident(thumb.get("asset_ref"),"thumbnail.asset_ref")
    t_hash=digest(thumb.get("file_sha256"),"thumbnail.file_sha256")
    t_asset=mapping(files.get(t_ref),"thumbnail authorized asset")
    require(t_asset.get("file_sha256")==t_hash and t_asset.get("rights_verified") is True,"THUMBNAIL_NOT_VERIFIED")
    if verify_media:
        from PIL import Image
        path=resolve_asset(asset_root,t_asset.get("relative_path"))
        require(sha256(path)==t_hash,"THUMBNAIL_HASH")
        with Image.open(path) as image:
            w,h=image.size
            require(w>0 and h>0 and abs(w/h-16/9)<.02,"THUMBNAIL_DIMENSIONS")
            require((w,h)==(thumb.get("width"),thumb.get("height")),"THUMBNAIL_DECLARED_DIMENSIONS")
    mapping(p.get("publish_guidance"),"publish_guidance") # not publish permission
    return sources


def validate_plan(plan, package, package_sha, sources, commentary_seconds=None):
    """Validate the v3 plan: kept beats with their own sound, commentary that
    explains what was skipped, and a clean picture throughout.

    A commentary segment is a real piece of programme whose picture bed comes
    from the case it comments on, so it may run longer than the footage kept
    from that source. That is the whole point of the format.
    """
    p=mapping(plan,"plan")
    require(p.get("schema_version")==PLAN_VERSION,"PLAN_VERSION")
    for key in ("batch_id","ticket_id","video_id","config_revision"):
        require(p.get(key)==package[key],f"PLAN_SCOPE:{key}")
    require(p.get("package_sha256")==package_sha,"PLAN_PACKAGE_HASH")
    rows=seq(p.get("timeline"),"timeline",3)
    grouped={sid:[] for sid in sources}
    spoken_by_source={sid:[] for sid in sources}
    used_ids=set()
    raw=0.
    prev_src=None
    finished_sources=set()
    first_source=None
    limit_of=lambda sid: min(sources[sid]["duration_seconds"],sources[sid].get("actual_duration",float("inf")))
    for index,row in enumerate(rows):
        row=mapping(row,"timeline item")
        rid=ident(row.get("id"),"timeline.id")
        require(rid not in used_ids,"DUPLICATE_SEGMENT_ID")
        used_ids.add(rid)
        require(not row.get("badge") and not row.get("overlay"),"OVERLAY_DISABLED")
        kind=row.get("type")
        if kind=="source":
            sid=ident(row.get("source_id"),"timeline.source_id")
            require(sid in sources,"UNKNOWN_SOURCE")
            if prev_src!=sid:
                require(sid not in finished_sources,"INTERLEAVED_CASES")
                if prev_src: finished_sources.add(prev_src)
                prev_src=sid
            if first_source is None:
                require(index==0 and sid==package["opener"]["source_id"],"OPENER_NOT_FIRST")
                first_source=sid
                anchor=package["opener"]["thumbnail_anchor_seconds"]
                require(number(row.get("start"),"start")<=anchor<number(row.get("end"),"end"),"OPENER_ANCHOR_REMOVED")
            d=intervals([row],limit_of(sid),sid)
            require(d>=MIN_SOURCE_CLIP_SECONDS,"SOURCE_CLIP_TOO_SHORT")
            require(d<=MAX_CONTINUOUS_SECONDS*(1+RATIO_TOLERANCE)+.001,f"UNLICENSED_RUN:{sid}:{d:.0f}s")
            grouped[sid].append(row)
            raw+=d
        elif kind=="commentary":
            require(prev_src is not None and row.get("source_id")==prev_src,"COMMENTARY_CASE_SCOPE")
            require(row.get("language")=="en" and row.get("voice_profile") not in ("HTG-01","local"),"NARRATION_VOICE")
            text=string(row.get("text"),"commentary.text")
            require(is_english_script(text, row.get("language")),"COMMENTARY_MUST_BE_ENGLISH")
            raw_refs=row.get("evidence_refs")
            refs=seq([] if raw_refs is None else raw_refs,"commentary.evidence_refs",0)
            for ref in refs: string(ref,"commentary.evidence_refs")
            bed=mapping(row.get("bed"),"commentary.bed")
            bsid=ident(bed.get("source_id"),"bed.source_id")
            require(bsid==row["source_id"],"BED_SOURCE_MISMATCH")
            b0=number(bed.get("start"),"bed.start")
            b1=number(bed.get("end"),"bed.end")
            require(0<=b0<b1<=limit_of(bsid),"BED_BOUNDS")
            require(b1-b0<=240*(1+DURATION_TOLERANCE),"BED_TOO_LONG")
            estimate=len(text.split())/3.3+0.5
            need=number(commentary_seconds[row["id"]],"commentary duration") if commentary_seconds is not None else estimate
            require(need>0,"INVALID_COMMENTARY_DURATION")
            require(b1-b0>=need+.30,f"BED_TOO_SHORT:{rid}")
            # Excess bed time is a presentation choice, not an invalid artifact.
            spoken_by_source[sid].append(row)
        else:
            raise Blocked("UNKNOWN_TIMELINE_TYPE")
    require(prev_src is not None,"TIMELINE_EMPTY")
    actual_order=list(dict.fromkeys(r["source_id"] for r in rows if r["type"]=="source"))
    require(actual_order==list(sources),"SOURCE_ORDER_MISMATCH")
    retained={}
    for sid,segments in grouped.items():
        require(segments,f"COMMENTARY_REQUIRED:{sid}")
        require(spoken_by_source[sid],f"COMMENTARY_REQUIRED:{sid}")
        unique=intervals(segments,limit_of(sid),sid)
        check_usage(unique,limit_of(sid),sid,package)
        retained[sid]=unique
    outro=mapping(p.get("outro_card"),"outro_card")
    outro_min,outro_target,outro_max=outro_limits(package)
    outro_d=outro_target if outro.get("duration") is None else number(outro.get("duration"),"outro.duration")
    require(outro_min<=outro_d<=outro_max,"OUTRO_DURATION")
    require(1<=len(seq(outro.get("bullets"),"outro.bullets"))<=3,"OUTRO_BULLET_COUNT")
    string(outro.get("title"),"outro.title")
    bed_seconds=sum(number(r["bed"]["end"],"bed.end")-number(r["bed"]["start"],"bed.start")
                    for r in rows if r.get("type")=="commentary")
    total=raw+bed_seconds+outro_d
    require(total>0 and raw>0,"INVALID_PROGRAMME_DURATION")
    # New packages may not ship short or rely on filler/looping. Allow only
    # sub-frame numerical drift; measured narration is rechecked by renderer.
    if strict_edit_policy(package):
        min_seconds,max_seconds=programme_limits(package)
        require(min_seconds-TIME_TOLERANCE <= total <= max_seconds+TIME_TOLERANCE,
                "PROGRAMME_DURATION_OUT_OF_BAND")
    # Historical revision 1 packages retain their previous advisory policy.
    return {"raw_seconds":raw,"bed_seconds":bed_seconds,"retained_by_source":retained,
            "commentary_ids":[r["id"] for r in rows if r.get("type")=="commentary"],
            "outro_seconds":outro_d,"total_seconds":total}
