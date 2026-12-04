#!/usr/bin/env python3
"""4-state asset warehouse inside tenants/<scope>/ (no new DB or container).

Lifecycle:
  newly_found -> eligible -> downloaded -> ready_for_handoff
  (per-item failures isolate to blocked_rights / blocked_asset without halting others)
"""
from __future__ import annotations

import argparse, contextlib, copy, datetime, fcntl, hashlib, json, math, os
import pathlib, re, shutil, subprocess, sys, tempfile, threading, time
import urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

import self_repair
import workflow as w

ASSET_STATES = ("newly_found", "eligible", "downloaded", "ready_for_handoff", "blocked_rights", "blocked_asset")
SCOPE_RE = re.compile(r"^[0-9a-f]{64}\Z")
SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\Z")
SAFE_EXT_RE = re.compile(r"^\.[a-z0-9]{1,10}\Z")
_WAREHOUSE_FILES = ("source-catalog.json", "approved-assets.json", "rights-evidence.json")
_YOUTUBE_HOSTS = frozenset({
    "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com",
    "youtu.be", "youtube-nocookie.com", "www.youtube-nocookie.com",
})

_LOCK_GUARD = threading.Lock()
_SCOPE_LOCKS: dict[str, threading.RLock] = {}
_BG_EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="htg-ingest-bg")
_BG_FUTURES: dict[str, list] = {}
_INFLIGHT: set[tuple[str,str]] = set()
_INFLIGHT_LOCK = threading.Lock()


def _utc_now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def _validate_scope(scope: str) -> str:
    if not isinstance(scope, str) or not SCOPE_RE.fullmatch(scope):
        raise ValueError("INVALID_SCOPE")
    return scope


def _tenant_dir(scope: str, base_root: pathlib.Path | None = None) -> pathlib.Path:
    _validate_scope(scope)
    tenants_root = (base_root or w.ROOT) / "tenants"
    if tenants_root.is_symlink():
        raise ValueError("TENANT_SYMLINK")
    tenants_root.mkdir(mode=0o700, parents=True, exist_ok=True)
    tenant = tenants_root / scope
    if tenant.is_symlink():
        raise ValueError("TENANT_SYMLINK")
    return tenant


def _local_scope_lock(key: str) -> threading.RLock:
    with _LOCK_GUARD:
        return _SCOPE_LOCKS.setdefault(key, threading.RLock()) if key not in _SCOPE_LOCKS else _SCOPE_LOCKS[key]


@contextlib.contextmanager
def _flock_tenant(tenant: pathlib.Path, lock_key: str):
    tenant.mkdir(mode=0o700, exist_ok=True)
    lock_path = tenant / ".warehouse.lock"
    if lock_path.is_symlink():
        raise ValueError("LOCK_SYMLINK")
    with _local_scope_lock(lock_key):
        fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            os.chmod(lock_path, 0o600)
            fcntl.flock(fd, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


@contextlib.contextmanager
def tenant_lock(scope: str):
    """Per-scope RLock + fcntl.flock; delegates to w.tenant_lock if available."""
    _validate_scope(scope)
    w_lock = getattr(w, "tenant_lock", None)
    if callable(w_lock):
        with w_lock(scope):
            yield
        return
    with _flock_tenant(_tenant_dir(scope), scope):
        yield


@contextlib.contextmanager
def _scope_lock_at(base_root: pathlib.Path, scope: str):
    _validate_scope(scope)
    if base_root.resolve() == pathlib.Path(w.ROOT).resolve():
        with tenant_lock(scope):
            yield
        return
    with _flock_tenant(_tenant_dir(scope, base_root), f"{base_root.resolve()}:{scope}"):
        yield


def jsonwrite(path: pathlib.Path, data) -> None:
    """Atomic unique-tempfile write with fsync and 0o600 permissions."""
    path = pathlib.Path(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    tmp_path = pathlib.Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n"); handle.flush(); os.fsync(handle.fileno())
        os.chmod(tmp_path, 0o600); os.replace(tmp_path, path)
    except BaseException:
        tmp_path.unlink(missing_ok=True); raise


def _sha256(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _probe_media(path: pathlib.Path) -> dict:
    proc = subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)], check=True, capture_output=True, text=True, timeout=60)
    # ffprobe may exit 0 with valid stream metadata even when the decoder
    # reported corrupt frames. At -v error, nonempty stderr is real media
    # trouble; never promote such a file to ready_for_handoff.
    if proc.stderr.strip():
        raise ValueError("SOURCE_PROBE_DECODE_ERROR")
    info = json.loads(proc.stdout)
    streams = info.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    duration = float((info.get("format") or {}).get("duration") or 0.0)
    if not video or not audio:
        raise ValueError("SOURCE_STREAMS_MISSING")
    if not math.isfinite(duration) or duration < 2.0:
        raise ValueError("INVALID_MEDIA_DURATION")
    dec = subprocess.run(
        ["ffmpeg", "-v", "error", "-xerror", "-ss", "0", "-t", "2", "-i", str(path), "-f", "null", "-"],
        capture_output=True, text=True, timeout=30,
    )
    if dec.returncode != 0:
        raise ValueError("SOURCE_DECODE_FAILED")
    return {"duration_seconds": round(duration, 3), "video_codec": video.get("codec_name"), "audio_codec": audio.get("codec_name"), "width": video.get("width"), "height": video.get("height")}


def _directive_text(directive) -> str:
    if isinstance(directive, dict):
        return str(directive.get("text") or "").strip()
    return directive.strip() if isinstance(directive, str) else ""


def _read_optional_json(path: pathlib.Path, default=None):
    try:
        return w.read(path) if path.is_file() and not path.is_symlink() else default
    except (OSError, ValueError):
        return default


def _resolve_default_operator_directive(base_root: pathlib.Path) -> dict | None:
    env_dir = os.environ.get("HTG_DEFAULT_OPERATOR_DIRECTIVE", "").strip()
    if env_dir:
        return {"recorded_at": _utc_now(), "text": env_dir}
    env_tpl = os.environ.get("HTG_RIGHTS_EVIDENCE_TEMPLATE", "").strip()
    candidates = ([pathlib.Path(env_tpl)] if env_tpl else []) + [base_root / "rights-evidence.json"]
    for tpl_path in candidates:
        doc = _read_optional_json(tpl_path)
        if isinstance(doc, dict) and _directive_text(doc.get("operator_directive")):
            raw = doc["operator_directive"]
            return copy.deepcopy(raw) if isinstance(raw, dict) else {"recorded_at": _utc_now(), "text": str(raw).strip()}
    return None


def _inspect_master_candidate(tenant_dir: pathlib.Path, *, require_populated: bool) -> tuple[int, int, int, str] | None:
    if tenant_dir.is_symlink() or not tenant_dir.is_dir() or not SCOPE_RE.fullmatch(tenant_dir.name):
        return None
    inv_p, rights_p, cat_p = tenant_dir / "approved-assets.json", tenant_dir / "rights-evidence.json", tenant_dir / "source-catalog.json"
    inv, rights = _read_optional_json(inv_p), _read_optional_json(rights_p)
    if not isinstance(inv, dict) or not isinstance(rights, dict) or not _directive_text(rights.get("operator_directive")):
        return None
    cat = _read_optional_json(cat_p, {})
    has_assets, has_sources = bool(inv.get("assets")), bool(rights.get("sources"))
    has_cases = bool(isinstance(cat, dict) and cat.get("cases"))
    if require_populated and not (has_assets or has_sources or has_cases):
        return None
    try:
        mtime_ns = rights_p.stat().st_mtime_ns
    except OSError:
        mtime_ns = 0
    return (0 if has_assets else 1, 0 if has_sources else 1, mtime_ns, tenant_dir.name)


def resolve_master_warehouse_scope(root: pathlib.Path | str | None = None, *, exclude_scope: str | None = None) -> str | None:
    """Resolve Master Warehouse scope from HTG_MASTER_WAREHOUSE_SCOPE or populated tenants/."""
    base_root = pathlib.Path(root) if root is not None else pathlib.Path(w.ROOT)
    tenants_root = base_root / "tenants"
    if tenants_root.is_symlink() or not tenants_root.is_dir():
        return None
    env_scope = os.environ.get("HTG_MASTER_WAREHOUSE_SCOPE", "").strip().lower()
    if SCOPE_RE.fullmatch(env_scope) and env_scope != exclude_scope:
        if _inspect_master_candidate(tenants_root / env_scope, require_populated=False) is not None:
            return env_scope
    best_score, best_scope = None, None
    for entry in sorted(tenants_root.iterdir(), key=lambda p: p.name):
        if entry.name == exclude_scope:
            continue
        score = _inspect_master_candidate(entry, require_populated=True)
        if score is not None and (best_score is None or score < best_score):
            best_score, best_scope = score, entry.name
    return best_scope


def clone_warehouse(source_scope: str, target_scope: str, root: pathlib.Path | str | None = None, *, overwrite: bool = False) -> dict:
    """Clone Master Warehouse allowlisted catalog, inventory, rights, and assets/* into target_scope."""
    _validate_scope(source_scope); _validate_scope(target_scope)
    if source_scope == target_scope:
        raise ValueError("SAME_WAREHOUSE_SCOPE")
    base_root = pathlib.Path(root) if root is not None else pathlib.Path(w.ROOT)
    tenants_root = base_root / "tenants"
    if tenants_root.is_symlink():
        raise ValueError("TENANT_SYMLINK")
    tenants_root.mkdir(mode=0o700, parents=True, exist_ok=True)
    src_dir, dst_dir = tenants_root / source_scope, tenants_root / target_scope
    if src_dir.is_symlink() or dst_dir.is_symlink():
        raise ValueError("TENANT_SYMLINK")
    if not src_dir.is_dir():
        raise ValueError("MASTER_WAREHOUSE_MISSING")

    staging = pathlib.Path(tempfile.mkdtemp(dir=str(tenants_root), prefix=f".clone-{target_scope[:12]}-"))
    os.chmod(staging, 0o700)
    try:
        staged_assets = staging / "assets"
        staged_assets.mkdir(mode=0o700, exist_ok=True)
        copied_files: list[pathlib.Path] = []
        with _scope_lock_at(base_root, source_scope):
            inv_p, rights_p, cat_p = src_dir / "approved-assets.json", src_dir / "rights-evidence.json", src_dir / "source-catalog.json"
            if not inv_p.is_file() or not rights_p.is_file() or inv_p.is_symlink() or rights_p.is_symlink():
                raise ValueError("MASTER_WAREHOUSE_INCOMPLETE")
            inventory, rights = copy.deepcopy(w.read(inv_p)), copy.deepcopy(w.read(rights_p))
            if not isinstance(rights, dict) or not _directive_text(rights.get("operator_directive")):
                raise ValueError("NO_OPERATOR_DIRECTIVE")
            catalog = copy.deepcopy(w.read(cat_p)) if (cat_p.is_file() and not cat_p.is_symlink()) else {
                "version": 1, "scope": target_scope, "recorded_at": _utc_now(), "cases": {}, "research_candidates": {},
            }
            src_assets = src_dir / "assets"
            if src_assets.is_symlink():
                raise ValueError("TENANT_SUBDIR_SYMLINK")
            if src_assets.is_dir():
                for item in sorted(src_assets.rglob("*")):
                    if item.is_symlink() or any(part.startswith(".") for part in item.relative_to(src_assets).parts) or not item.is_file():
                        continue
                    rel = item.relative_to(src_assets)
                    dest = staged_assets / rel
                    dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                    shutil.copyfile(item, dest)
                    os.chmod(dest, 0o600)
                    copied_files.append(rel)

        with _scope_lock_at(base_root, target_scope):
            if dst_dir.is_symlink():
                raise ValueError("TENANT_SYMLINK")
            if not overwrite and all((dst_dir / f).is_file() for f in _WAREHOUSE_FILES):
                existing_cat = _read_optional_json(dst_dir / "source-catalog.json", {})
                return {"status": "ALREADY_INITIALIZED", "source_scope": source_scope, "target_scope": target_scope, "assets_copied": 0, "cases_count": len((existing_cat or {}).get("cases") or {})}
            dst_dir.mkdir(mode=0o700, parents=True, exist_ok=True); _ensure_subdirs(dst_dir)
            installed = 0
            for rel in copied_files:
                dst_file = dst_dir / "assets" / rel
                dst_file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                if overwrite or not dst_file.exists():
                    os.replace(staged_assets / rel, dst_file); os.chmod(dst_file, 0o600); installed += 1
            catalog.setdefault("version", 1); catalog["scope"] = target_scope
            catalog.setdefault("cases", {}); catalog.setdefault("research_candidates", {})
            for case_obj in (catalog.get("cases") or {}).values():
                if isinstance(case_obj, dict):
                    case_obj.pop("used_by", None)
            inventory.setdefault("version", 1); inventory["scope"] = target_scope; inventory.setdefault("assets", {})
            rights.setdefault("schema_version", "htg.rights-evidence.v1"); rights.setdefault("sources", {})
            jsonwrite(dst_dir / "source-catalog.json", catalog)
            jsonwrite(dst_dir / "approved-assets.json", inventory)
            jsonwrite(dst_dir / "rights-evidence.json", rights)
            return {"status": "WAREHOUSE_CLONED", "source_scope": source_scope, "target_scope": target_scope, "assets_copied": installed, "cases_count": len(catalog.get("cases") or {})}
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def _ensure_subdirs(tenant: pathlib.Path) -> None:
    tenant.mkdir(mode=0o700, exist_ok=True); os.chmod(tenant, 0o700)
    for d in (tenant / "assets", tenant / "source-review"):
        if d.is_symlink(): raise ValueError("TENANT_SUBDIR_SYMLINK")
        d.mkdir(mode=0o700, exist_ok=True); os.chmod(d, 0o700)


def _ensure_tenant_files(scope: str) -> tuple[pathlib.Path, dict, dict, dict]:
    tenant = _tenant_dir(scope)
    _ensure_subdirs(tenant)
    now_iso = _utc_now()
    default_dir = None if (tenant / "rights-evidence.json").is_file() else _resolve_default_operator_directive(pathlib.Path(w.ROOT))
    defaults = {
        "source-catalog.json": {"version": 1, "scope": scope, "recorded_at": now_iso, "cases": {}, "research_candidates": {}},
        "approved-assets.json": {"version": 1, "scope": scope, "recorded_at": now_iso, "basis": "", "assets": {}},
        "rights-evidence.json": {"schema_version": "htg.rights-evidence.v1", "recorded_at": now_iso, "sources": {}, "operator_directive": default_dir},
    }
    loaded = {}
    for fname, default_doc in defaults.items():
        fpath = tenant / fname
        if fpath.is_file():
            loaded[fname] = w.read(fpath)
        else:
            loaded[fname] = default_doc; jsonwrite(fpath, default_doc)
    catalog, inventory, rights = loaded["source-catalog.json"], loaded["approved-assets.json"], loaded["rights-evidence.json"]
    catalog.setdefault("version", 1); catalog.setdefault("scope", scope); catalog.setdefault("cases", {}); catalog.setdefault("research_candidates", {})
    inventory.setdefault("version", 1); inventory.setdefault("scope", scope); inventory.setdefault("assets", {})
    rights.setdefault("schema_version", "htg.rights-evidence.v1"); rights.setdefault("sources", {})
    return tenant, catalog, inventory, rights


def _resolve_safe_asset_path(base_dir: pathlib.Path, rel_path: str) -> pathlib.Path:
    if not isinstance(rel_path, str) or not rel_path.strip():
        raise ValueError("INVALID_ASSET_PATH")
    rel = pathlib.Path(rel_path)
    if rel.is_absolute() or ".." in rel.parts:
        raise ValueError("INVALID_ASSET_PATH")
    root, current = base_dir.resolve(strict=True), base_dir
    for part in rel.parts:
        current = current / part
        if current.is_symlink():
            raise ValueError("ASSET_SYMLINK")
    resolved = current.resolve(strict=True)
    if root not in resolved.parents or not resolved.is_file():
        raise ValueError("ASSET_OUTSIDE_ROOT")
    return resolved


def _is_youtube_url(url: str) -> bool:
    try:
        host = (urllib.parse.urlparse(str(url).strip()).hostname or "").lower()
    except ValueError:
        return False
    return bool(host) and (host in _YOUTUBE_HOSTS or host.endswith(".youtube.com") or host.endswith(".googlevideo.com"))


def _validate_download_target(url: str, tenant: pathlib.Path) -> tuple[str, str]:
    raw = str(url or "").strip()
    if not raw:
        raise ValueError("MISSING_DOWNLOAD_URL")
    if raw.startswith("source-review/"):
        rel = pathlib.Path(raw)
        if ".." in rel.parts:
            raise ValueError("INVALID_ASSET_PATH")
        review_root = (tenant / "source-review").resolve(strict=True)
        candidate = tenant / rel
        if candidate.is_symlink():
            raise ValueError("ASSET_SYMLINK")
        resolved = candidate.resolve(strict=True)
        if review_root not in resolved.parents or not resolved.is_file():
            raise ValueError("SOURCE_REVIEW_FILE_MISSING")
        return "local", raw
    if _is_youtube_url(raw):
        raise ValueError("NON_RECOVERABLE_RIGHTS_YOUTUBE_TOS")
    parsed = urllib.parse.urlparse(raw)
    if parsed.scheme != "https" or not parsed.netloc:
        raise ValueError("INVALID_DOWNLOAD_URL")
    return "https", raw


def _is_thumbnail_ref(ref: str, rec: dict | None) -> bool:
    if isinstance(ref, str) and ref.endswith("-thumb"):
        return True
    if isinstance(rec, dict):
        rel = str(rec.get("relative_path") or "")
        return rel.endswith("-thumb.jpg") or rel == "thumbnail-opener.jpg"
    return False


def infer_asset_state(
    entry: dict | None = None, inventory_record: dict | None = None,
    rights_doc: dict | None = None, tenant_dir: pathlib.Path | None = None,
) -> str:
    """Infer 4-state lifecycle value, backward-compatible with legacy eb85dea2 entries."""
    rec = inventory_record if isinstance(inventory_record, dict) else None
    ent = entry if isinstance(entry, dict) else None
    explicit = rec["asset_state"] if (rec and rec.get("asset_state") in ASSET_STATES) else (
        ent["asset_state"] if (ent and ent.get("asset_state") in ASSET_STATES) else None
    )
    if explicit in ("blocked_rights", "blocked_asset", "newly_found", "eligible", "downloaded"):
        return explicit
    if explicit == "ready_for_handoff":
        if rec is not None:
            if rec.get("rights_verified") is not True: return "blocked_rights"
            if rec.get("media_downloaded") is False: return "eligible"
            if rec.get("integrity_verified") is False: return "downloaded"
        rel = (rec or {}).get("relative_path") or (ent or {}).get("relative_path")
        if rights_doc is not None and rec is not None:
            src_ev = (rights_doc.get("sources") or {}).get(rel or "")
            if not _directive_text(rights_doc.get("operator_directive")) or not isinstance(src_ev, dict) or not str(src_ev.get("basis") or "").strip():
                return "blocked_rights"
        if tenant_dir is not None and rec is not None:
            try: _resolve_safe_asset_path(tenant_dir / "assets", str(rel or ""))
            except (OSError, ValueError): return "blocked_asset"
        return "ready_for_handoff"

    # Legacy record without explicit asset_state (e.g., eb85dea2...)
    if rec is not None:
        if rec.get("rights_verified") is not True: return "newly_found"
        rel, sha_val = rec.get("relative_path") or (ent or {}).get("relative_path"), rec.get("file_sha256") or (ent or {}).get("sha256")
        if not rel or not sha_val or rec.get("media_downloaded") is False: return "eligible"
        if rights_doc is not None:
            src_ev = (rights_doc.get("sources") or {}).get(rel)
            if not _directive_text(rights_doc.get("operator_directive")) or not isinstance(src_ev, dict) or not str(src_ev.get("basis") or "").strip():
                return "blocked_rights"
        if tenant_dir is not None:
            try: _resolve_safe_asset_path(tenant_dir / "assets", str(rel))
            except (OSError, ValueError): return "eligible"
        return "downloaded" if rec.get("integrity_verified") is False else "ready_for_handoff"

    if ent is not None:
        if ent.get("rights_verified") is True and ent.get("media_downloaded") is False: return "eligible"
        rel = ent.get("relative_path")
        if rel and tenant_dir is not None:
            try:
                _resolve_safe_asset_path(tenant_dir / "assets", str(rel))
                return "downloaded"
            except (OSError, ValueError): pass
    return "newly_found"


def _empty_summary(scope: str) -> dict:
    return {
        "scope": scope, "seeded": False, "counts": {s: 0 for s in ASSET_STATES},
        "newly_found": 0, "eligible": 0, "downloaded": 0, "ready_for_handoff": 0,
        "blocked": 0, "blocked_rights": 0, "blocked_asset": 0, "cases": {},
    }


def warehouse_summary(scope: str) -> dict:
    """Summarize warehouse counts and per-case readiness for a tenant scope."""
    _validate_scope(scope)
    tenant = _tenant_dir(scope)
    with _local_scope_lock(scope):
        if not tenant.is_dir():
            return _empty_summary(scope)
    with tenant_lock(scope):
        cat_path, inv_path, rights_path = tenant / "source-catalog.json", tenant / "approved-assets.json", tenant / "rights-evidence.json"
        if not (cat_path.is_file() or inv_path.is_file()):
            return _empty_summary(scope)
        catalog, inventory, rights = _read_optional_json(cat_path, {}), _read_optional_json(inv_path, {}), _read_optional_json(rights_path, None)
        inv_assets = inventory.get("assets") or {}
        counts = {s: 0 for s in ASSET_STATES}
        seen_refs: set[str] = set()
        cases_summary: dict[str, dict] = {}
        for cid, case in (catalog.get("cases") or {}).items():
            files = case.get("files") or []
            file_states = []
            for entry in files:
                ref = entry.get("asset_ref") or entry.get("source_id") or ""
                st = infer_asset_state(entry, inv_assets.get(ref) if ref else None, rights, tenant)
                file_states.append(st)
                key = ref or f"{cid}:{entry.get('source_id', '')}"
                if key not in seen_refs:
                    seen_refs.add(key); counts[st] = counts.get(st, 0) + 1
            ready_files = sum(1 for st in file_states if st == "ready_for_handoff")
            cases_summary[cid] = {"total_files": len(files), "ready_files": ready_files, "ready": bool(files) and ready_files == len(files), "states": file_states}
        for cid_or_vid, cand in (catalog.get("research_candidates") or {}).items():
            ref = cand.get("asset_ref") or f"asset-{cid_or_vid}"
            if ref not in seen_refs:
                seen_refs.add(ref); st = infer_asset_state(cand, inv_assets.get(ref), rights, tenant); counts[st] = counts.get(st, 0) + 1
        for ref, rec in inv_assets.items():
            if ref not in seen_refs and not _is_thumbnail_ref(ref, rec):
                seen_refs.add(ref); st = infer_asset_state(None, rec, rights, tenant); counts[st] = counts.get(st, 0) + 1
        return {
            "scope": scope, "seeded": True, "counts": counts,
            "newly_found": counts["newly_found"], "eligible": counts["eligible"], "downloaded": counts["downloaded"], "ready_for_handoff": counts["ready_for_handoff"],
            "blocked": counts["blocked_rights"] + counts["blocked_asset"], "blocked_rights": counts["blocked_rights"], "blocked_asset": counts["blocked_asset"],
            "cases": cases_summary,
        }


def _clean_id(value: str, prefix: str = "item") -> str:
    raw = str(value or "").strip()
    if SAFE_ID_RE.fullmatch(raw):
        return raw
    cleaned = re.sub(r"[^A-Za-z0-9_.-]+", "-", raw).strip("-.")[:100]
    return cleaned if (cleaned and SAFE_ID_RE.fullmatch(cleaned)) else f"{prefix}-{hashlib.sha256(raw.encode()).hexdigest()[:12]}"


def _find_case_entry(catalog: dict, source_id: str | None, asset_ref: str | None, case_id: str | None = None):
    cases = catalog.get("cases") or {}
    for cid in ([case_id] if case_id and case_id in cases else list(cases.keys())):
        for entry in cases[cid].get("files") or []:
            if (asset_ref and entry.get("asset_ref") == asset_ref) or (source_id and entry.get("source_id") == source_id):
                return cid, entry
    return None, None


def _update_catalog_entries(catalog: dict, asset_ref: str, fields: dict, clear_blocked: bool = True) -> None:
    entries = [c for c in (catalog.get("research_candidates") or {}).values() if c.get("asset_ref") == asset_ref]
    entries.extend(e for case in (catalog.get("cases") or {}).values() for e in (case.get("files") or []) if e.get("asset_ref") == asset_ref)
    for item in entries:
        item.update(fields)
        if clear_blocked: item.pop("blocked_reason", None)


def _set_blocked_in_memory(inventory: dict, catalog: dict, asset_ref: str, state: str, reason: str) -> None:
    if asset_ref in inventory["assets"]:
        rec = inventory["assets"][asset_ref]
        rec["asset_state"] = state; rec["blocked_reason"] = reason
        if state == "blocked_rights":
            rec["rights_verified"] = False
        if state == "blocked_asset":
            rec["integrity_verified"] = False
            if rec.get("relative_path") is None:
                rec["media_downloaded"] = False
    _update_catalog_entries(catalog, asset_ref, {"asset_state": state, "blocked_reason": reason, **({"rights_verified": False} if state == "blocked_rights" else {"integrity_verified": False})}, clear_blocked=False)


def _mark_blocked(scope: str, asset_ref: str, state: str, reason: str) -> None:
    tenant, catalog, inventory, _ = _ensure_tenant_files(scope)
    _set_blocked_in_memory(inventory, catalog, asset_ref, state, reason)
    jsonwrite(tenant / "approved-assets.json", inventory)
    jsonwrite(tenant / "source-catalog.json", catalog)


def register_research(scope: str, data: dict) -> dict:
    """Step 1: persist trang_research items as `newly_found` in source-catalog.json."""
    _validate_scope(scope)
    items = data.get("items") or data.get("sources")
    if items is None and any(k in data for k in ("video_id", "source_id", "url")):
        items = [data]
    if not isinstance(items, list) or not items:
        return {"status": "INVALID_RESEARCH_ITEMS", "scope": scope, "ok": [], "failed": []}
    case_id = data.get("case_id")
    if case_id is not None and not SAFE_ID_RE.fullmatch(str(case_id)):
        return {"status": "INVALID_CASE_ID", "scope": scope, "ok": [], "failed": []}

    ok, failed = [], []
    with tenant_lock(scope):
        tenant, catalog, _, _ = _ensure_tenant_files(scope)
        candidates, cases, now_iso = catalog["research_candidates"], catalog["cases"], _utc_now()
        for raw in items:
            if not isinstance(raw, dict):
                failed.append({"error": "INVALID_RESEARCH_ITEM"}); continue
            vid = str(raw.get("video_id") or raw.get("source_id") or "").strip()
            if not vid:
                failed.append({"error": "MISSING_VIDEO_ID"}); continue
            if data.get("parallel") is True:
                from source_policy import duration_ok
                if not duration_ok(raw.get("duration_seconds"),3):
                    failed.append({"video_id":vid,"error":"SOURCE_MUST_BE_15_TO_30_MINUTES"}); continue
            sid = _clean_id(str(raw.get("source_id") or vid), "src")
            asset_ref = _clean_id(str(raw.get("asset_ref") or f"asset-{sid}"), "asset")
            existing = candidates.get(vid) or {}
            prev_state = existing.get("asset_state")
            state = prev_state if prev_state in ("eligible", "downloaded", "ready_for_handoff") else "newly_found"
            record = {
                "source_id": sid, "asset_ref": asset_ref, "video_id": vid,
                "url": str(raw.get("url") or f"https://www.youtube.com/watch?v={vid}"),
                "title": raw.get("title"), "channel": raw.get("channel"), "channel_id": raw.get("channel_id"),
                "duration_seconds": raw.get("duration_seconds"), "observed_at": raw.get("observed_at") or data.get("observed_at") or now_iso,
                "research_request_id": raw.get("research_request_id") or data.get("research_request_id"),
                "raw_classification": raw.get("raw_classification") or "CONTINUOUS", "asset_state": state,
                "media_downloaded": bool(existing.get("media_downloaded", False)), "rights_verified": bool(existing.get("rights_verified", False)),
            }
            candidates[vid] = record
            target_case_id = raw.get("case_id") or case_id or (f"case-{sid}" if data.get("parallel") is True else None)
            if target_case_id:
                target_case_id = _clean_id(str(target_case_id), "case")
                case_obj = cases.setdefault(target_case_id, {
                    "agency": str(raw.get("agency") or data.get("agency") or raw.get("channel") or "Unknown Agency"),
                    "incident": str(raw.get("incident") or data.get("incident") or raw.get("title") or target_case_id), "files": [],
                })
                files = case_obj.setdefault("files", [])
                if not any(f.get("source_id") == sid or f.get("asset_ref") == asset_ref for f in files):
                    files.append({
                        "asset_ref": asset_ref, "source_id": sid, "video_id": vid, "relative_path": None, "duration_seconds": raw.get("duration_seconds"),
                        "sha256": None, "bytes": None, "provenance_page": raw.get("provenance_page") or record["url"],
                        "license": raw.get("license") or "", "agency": str(raw.get("agency") or case_obj["agency"]),
                        "asset_state": state, "media_downloaded": False, "rights_verified": False, "integrity_verified": False,
                    })
            ok.append({"video_id": vid, "source_id": sid, "asset_ref": asset_ref, "asset_state": state})
        catalog["recorded_at"] = now_iso
        jsonwrite(tenant / "source-catalog.json", catalog)
    return {"status": "RESEARCH_REGISTERED" if ok else "RESEARCH_FAILED", "scope": scope, "ok": ok, "failed": failed, "warehouse_summary": warehouse_summary(scope)}


def _target_filename(asset_ref: str, download_url: str, explicit_name: str | None) -> str:
    if explicit_name:
        clean = pathlib.Path(str(explicit_name)).name
        suffix, stem = pathlib.Path(clean).suffix.lower(), pathlib.Path(clean).stem
        if SAFE_ID_RE.fullmatch(stem) and SAFE_EXT_RE.fullmatch(suffix):
            return f"{stem}{suffix}"
    suffix = pathlib.Path(urllib.parse.urlparse(download_url).path).suffix.lower()
    return f"{asset_ref}{suffix if SAFE_EXT_RE.fullmatch(suffix) else '.webm'}"


def _record_blocked_rights(
    catalog: dict, inventory: dict, raw: dict, data: dict,
    vid: str, sid: str, asset_ref: str, cid: str | None, case_entry: dict | None, err_code: str,
) -> dict:
    if vid and vid in catalog["research_candidates"]:
        catalog["research_candidates"][vid].update({"asset_state": "blocked_rights", "blocked_reason": err_code, "rights_verified": False})
    if case_entry is not None:
        case_entry.update({"asset_state": "blocked_rights", "blocked_reason": err_code, "rights_verified": False})
    elif cid:
        case_obj = catalog["cases"].setdefault(cid, {"agency": str(raw.get("agency") or "Unknown Agency"), "incident": str(raw.get("incident") or data.get("incident") or cid), "files": []})
        case_obj.setdefault("files", []).append({
            "asset_ref": asset_ref, "source_id": sid, "relative_path": None, "duration_seconds": raw.get("duration_seconds"),
            "sha256": None, "bytes": None, "provenance_page": str(raw.get("provenance_page") or ""),
            "license": str(raw.get("license_label") or raw.get("license") or ""), "agency": str(raw.get("agency") or case_obj["agency"]),
            "asset_state": "blocked_rights", "blocked_reason": err_code, "media_downloaded": False, "rights_verified": False, "integrity_verified": False,
        })
    else:
        catalog["research_candidates"][vid or sid or asset_ref] = {
            "source_id": sid, "asset_ref": asset_ref, "video_id": vid or sid, "asset_state": "blocked_rights",
            "blocked_reason": err_code, "media_downloaded": False, "rights_verified": False,
        }
    if asset_ref in inventory["assets"]:
        inventory["assets"][asset_ref].update({"asset_state": "blocked_rights", "rights_verified": False, "blocked_reason": err_code})
    return {"source_id": sid, "asset_ref": asset_ref, "asset_state": "blocked_rights", "error": err_code, "non_recoverable": True}


def verify_rights(scope: str, data: dict) -> dict:
    """Step 2: verify rights provenance/basis/directive; transition to `eligible` or `blocked_rights`."""
    _validate_scope(scope)
    items = data.get("sources") or data.get("items")
    if items is None and any(k in data for k in ("source_id", "asset_ref", "video_id", "download_url", "basis")):
        items = [data]
    if not isinstance(items, list) or not items:
        return {"status": "INVALID_RIGHTS_ITEMS", "scope": scope, "ok": [], "failed": []}

    ok, failed, now_iso = [], [], _utc_now()
    with tenant_lock(scope):
        tenant, catalog, inventory, rights = _ensure_tenant_files(scope)
        top_dir = data.get("operator_directive")
        if top_dir is not None and _directive_text(top_dir):
            rights["operator_directive"] = top_dir if isinstance(top_dir, dict) else {"recorded_at": now_iso, "text": str(top_dir).strip()}

        for raw in items:
            if not isinstance(raw, dict):
                failed.append({"error": "INVALID_RIGHTS_ITEM", "non_recoverable": True}); continue
            vid = str(raw.get("video_id") or "").strip()
            sid_seed = raw.get("source_id") or vid or raw.get("asset_ref") or ""
            sid = _clean_id(str(sid_seed), "src") if sid_seed else ""
            asset_ref = _clean_id(str(raw.get("asset_ref") or (f"asset-{sid}" if sid else "")), "asset") if (raw.get("asset_ref") or sid) else ""
            if not sid and not asset_ref:
                failed.append({"error": "MISSING_SOURCE_ID", "non_recoverable": True}); continue
            item_dir = raw.get("operator_directive")
            effective_dir = item_dir if _directive_text(item_dir) else rights.get("operator_directive")
            if item_dir is not None and _directive_text(item_dir) and not _directive_text(rights.get("operator_directive")):
                rights["operator_directive"] = item_dir if isinstance(item_dir, dict) else {"recorded_at": now_iso, "text": str(item_dir).strip()}
            download_url = str(raw.get("download_url") or raw.get("source_url") or raw.get("source_review_file") or raw.get("url") or "").strip()
            err_code, target_kind, target_val = None, None, None
            try:
                target_kind, target_val = _validate_download_target(download_url, tenant)
            except ValueError as exc:
                err_code = str(exc)
            if err_code is None:
                checks = (
                    (_directive_text(effective_dir), "NO_OPERATOR_DIRECTIVE"), (str(raw.get("basis") or "").strip(), "NO_RIGHTS_BASIS"),
                    (str(raw.get("agency") or "").strip(), "MISSING_AGENCY"), (str(raw.get("provenance_page") or "").strip(), "MISSING_PROVENANCE_PAGE"),
                    (str(raw.get("license_label") or raw.get("license") or "").strip(), "MISSING_LICENSE_LABEL"), (str(raw.get("limits") or "").strip(), "MISSING_RIGHTS_LIMITS"),
                )
                err_code = next((code for val, code in checks if not val), None)
            cid = _clean_id(str(raw.get("case_id") or data.get("case_id")), "case") if (raw.get("case_id") or data.get("case_id")) else None
            _, case_entry = _find_case_entry(catalog, sid, asset_ref, cid)
            if err_code is not None:
                failed.append(_record_blocked_rights(catalog, inventory, raw, data, vid, sid, asset_ref, cid, case_entry, err_code))
                continue

            planned_name = _target_filename(asset_ref, target_val, raw.get("relative_path"))
            license_label = str(raw.get("license_label") or raw.get("license")).strip()
            agency, provenance_page = str(raw.get("agency")).strip(), str(raw.get("provenance_page")).strip()
            basis, limits = str(raw.get("basis")).strip(), str(raw.get("limits")).strip()
            rights["sources"][planned_name] = {
                "agency": agency, "basis": basis, "limits": limits, "license_label": license_label,
                "provenance_page": provenance_page, "verified_at": now_iso,
                "verified_by": str(raw.get("verified_by") or data.get("verified_by") or "trang-verify-rights"),
            }
            if not str(inventory.get("basis") or "").strip():
                inventory["basis"] = "Verified per-source rights evidence recorded in rights-evidence.json."
            existing_inv = inventory["assets"].get(asset_ref) or {}
            prev_state = existing_inv.get("asset_state")
            next_state = prev_state if prev_state in ("downloaded", "ready_for_handoff") else "eligible"
            inventory["assets"][asset_ref] = {
                **existing_inv, "asset_state": next_state,
                "relative_path": existing_inv.get("relative_path") if next_state in ("downloaded", "ready_for_handoff") else None,
                "planned_relative_path": planned_name, "file_sha256": existing_inv.get("file_sha256") if next_state == "ready_for_handoff" else None,
                "rights_verified": True, "rights_evidence_ref": "rights-evidence.json", "download_url": target_val, "download_kind": target_kind,
                "media_downloaded": bool(existing_inv.get("media_downloaded", False)) if next_state in ("downloaded", "ready_for_handoff") else False,
                "integrity_verified": bool(existing_inv.get("integrity_verified", False)) if next_state == "ready_for_handoff" else False,
            }
            inventory["assets"][asset_ref].pop("blocked_reason", None)
            if vid and vid in catalog["research_candidates"]:
                cand = catalog["research_candidates"][vid]
                cand.update({"asset_state": next_state, "rights_verified": True, "asset_ref": asset_ref, "download_url": target_val})
                cand.pop("blocked_reason", None)
            if case_entry is None and cid:
                case_obj = catalog["cases"].setdefault(cid, {"agency": agency, "incident": str(raw.get("incident") or data.get("incident") or cid), "files": []})
                case_entry = {
                    "asset_ref": asset_ref, "source_id": sid, "relative_path": planned_name, "duration_seconds": raw.get("duration_seconds"),
                    "sha256": raw.get("expected_sha256"), "bytes": None, "provenance_page": provenance_page, "license": license_label, "agency": agency,
                }
                case_obj.setdefault("files", []).append(case_entry)
            if case_entry is not None:
                case_entry.update({"asset_state": next_state, "rights_verified": True, "provenance_page": provenance_page, "license": license_label, "agency": agency, "download_url": target_val})
                if not case_entry.get("relative_path"):
                    case_entry["relative_path"] = planned_name
                case_entry.pop("blocked_reason", None)
            ok.append({"source_id": sid, "asset_ref": asset_ref, "asset_state": next_state, "planned_relative_path": planned_name})

        rights["recorded_at"] = inventory["recorded_at"] = catalog["recorded_at"] = now_iso
        jsonwrite(tenant / "rights-evidence.json", rights)
        jsonwrite(tenant / "approved-assets.json", inventory)
        jsonwrite(tenant / "source-catalog.json", catalog)

    status = "RIGHTS_VERIFIED" if ok and not failed else ("RIGHTS_PARTIAL" if ok else "BLOCKED_RIGHTS")
    return {"status": status, "scope": scope, "ok": ok, "failed": failed, "warehouse_summary": warehouse_summary(scope)}


def _default_downloader(url: str, dest: pathlib.Path) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "HTG-Warehouse/1.0"})
    with urllib.request.urlopen(req, timeout=60) as resp, dest.open("wb") as out:
        while chunk := resp.read(1 << 20):
            out.write(chunk)
        out.flush(); os.fsync(out.fileno())


def _ingest_single(scope: str, target: dict, *, downloader=None, sleep=None, prober=None) -> dict:
    asset_ref, tenant = target["asset_ref"], _tenant_dir(scope)
    assets_dir, target_name, download_url = tenant / "assets", target["target_name"], target["download_url"]
    sleep_fn, dl_fn = sleep or time.sleep, downloader or _default_downloader

    if _is_youtube_url(download_url):
        with tenant_lock(scope):
            _mark_blocked(scope, asset_ref, "blocked_rights", "NON_RECOVERABLE_RIGHTS_YOUTUBE_TOS")
        return {"asset_ref": asset_ref, "asset_state": "blocked_rights", "error": "NON_RECOVERABLE_RIGHTS_YOUTUBE_TOS", "non_recoverable": True, "ok": False}

    final_path = assets_dir / target_name
    if final_path.is_symlink():
        with tenant_lock(scope):
            _mark_blocked(scope, asset_ref, "blocked_asset", "ASSET_SYMLINK")
        return {"asset_ref": asset_ref, "asset_state": "blocked_asset", "error": "ASSET_SYMLINK", "non_recoverable": True, "ok": False}

    fd, tmp_name = tempfile.mkstemp(dir=str(assets_dir), prefix=f".dl-{asset_ref}-", suffix=".tmp")
    os.close(fd)
    tmp_path = pathlib.Path(tmp_name)
    try:
        if target["download_kind"] == "local":
            shutil.copyfile(_resolve_safe_asset_path(tenant, download_url), tmp_path)
            retries = 1
        else:
            def _attempt():
                tmp_path.write_bytes(b"")
                dl_fn(download_url, tmp_path)
                if not tmp_path.is_file() or tmp_path.stat().st_size <= 0:
                    raise OSError("EMPTY_DOWNLOAD")
                return True

            _, retries = self_repair.retry_network(_attempt, attempts=5, base_delay=30.0, sleep=sleep_fn)
        if tmp_path.is_symlink():
            raise ValueError("ASSET_SYMLINK")
        os.chmod(tmp_path, 0o600); os.replace(tmp_path, final_path); os.chmod(final_path, 0o600)
        size = final_path.stat().st_size
    except self_repair.RetryExhausted as exc:
        tmp_path.unlink(missing_ok=True); code = f"DOWNLOAD_RETRY_EXHAUSTED:{exc.tries}"
        with tenant_lock(scope):
            _mark_blocked(scope, asset_ref, "blocked_asset", code)
        return {"asset_ref": asset_ref, "asset_state": "blocked_asset", "error": code, "retries": exc.tries, "ok": False}
    except Exception as exc:
        tmp_path.unlink(missing_ok=True); http_status = self_repair._http_status(exc)
        code = f"SOURCE_DELETED_OR_FORBIDDEN:{http_status}" if http_status in (401, 403, 404, 410) else (str(exc) or type(exc).__name__)
        with tenant_lock(scope):
            _mark_blocked(scope, asset_ref, "blocked_asset", code)
        return {"asset_ref": asset_ref, "asset_state": "blocked_asset", "error": code, "non_recoverable": http_status in (401, 403, 404, 410), "ok": False}

    with tenant_lock(scope):
        tenant, catalog, inventory, rights = _ensure_tenant_files(scope)
        rec = inventory["assets"].get(asset_ref) or {}
        old_key = rec.get("planned_relative_path")
        if old_key and old_key != target_name and old_key in rights["sources"] and target_name not in rights["sources"]:
            rights["sources"][target_name] = dict(rights["sources"][old_key])
            jsonwrite(tenant / "rights-evidence.json", rights)
        rec.update({"asset_state": "downloaded", "relative_path": target_name, "media_downloaded": True, "integrity_verified": False, "bytes": size})
        rec.pop("blocked_reason", None); inventory["assets"][asset_ref] = rec
        _update_catalog_entries(catalog, asset_ref, {"asset_state": "downloaded", "relative_path": target_name, "media_downloaded": True, "integrity_verified": False, "bytes": size})
        jsonwrite(tenant / "approved-assets.json", inventory); jsonwrite(tenant / "source-catalog.json", catalog)

    ver = verify_integrity(scope, {"asset_refs": [asset_ref], "parallel": target.get("parallel") is True}, prober=prober)
    if ver["ok"]:
        from parallel_pipeline import asset_ready
        asset_ready()
        return {**ver["ok"][0], "ok": True, "retries": retries}
    fail = dict(ver["failed"][0]) if ver["failed"] else {"asset_ref": asset_ref, "asset_state": "blocked_asset", "error": "INTEGRITY_FAILED"}
    return {**fail, "ok": False, "retries": retries}


def _parse_requested_refs(data: dict) -> list[str]:
    refs: list[str] = [str(x) for x in data["asset_refs"]] if isinstance(data.get("asset_refs"), list) else []
    for key in ("sources", "items"):
        for item in (data.get(key) if isinstance(data.get(key), list) else ()):
            if isinstance(item, dict):
                ref = item.get("asset_ref") or (f"asset-{_clean_id(str(item['source_id']), 'src')}" if item.get("source_id") else None)
                if ref: refs.append(str(ref))
            elif isinstance(item, str): refs.append(item)
    if not refs and data.get("asset_ref"): refs.append(str(data["asset_ref"]))
    return refs


def ingest_media(scope: str, data: dict, *, downloader=None, sleep=None, prober=None, wait: bool = True) -> dict:
    """Step 3 (+ auto Step 4): bounded concurrent media download with 5x30s retry."""
    _validate_scope(scope)
    if data.get("background") is True or data.get("async") is True:
        wait = False
    requested_refs, targets, pre_failed = _parse_requested_refs(data), [], []

    with tenant_lock(scope):
        tenant, catalog, inventory, rights = _ensure_tenant_files(scope)
        if not requested_refs and data.get("case_id"):
            case_obj = (catalog.get("cases") or {}).get(str(data["case_id"])) or {}
            requested_refs = [str(f["asset_ref"]) for f in (case_obj.get("files") or []) if f.get("asset_ref")]
        if not requested_refs:
            requested_refs = [ref for ref, rec in inventory["assets"].items() if not _is_thumbnail_ref(ref, rec) and rec.get("asset_state") == "eligible"]

        directive_ok = bool(_directive_text(rights.get("operator_directive")))
        for ref in dict.fromkeys(requested_refs):
            rec = inventory["assets"].get(ref)
            if not rec:
                pre_failed.append({"asset_ref": ref, "asset_state": "newly_found", "error": "ASSET_NOT_ELIGIBLE", "non_recoverable": True}); continue
            st = infer_asset_state(None, rec, rights, tenant)
            if st not in ("eligible", "downloaded", "ready_for_handoff") or rec.get("rights_verified") is not True:
                pre_failed.append({"asset_ref": ref, "asset_state": st, "error": "RIGHTS_NOT_VERIFIED", "non_recoverable": True}); continue
            if not directive_ok:
                _set_blocked_in_memory(inventory, catalog, ref, "blocked_rights", "NO_OPERATOR_DIRECTIVE")
                pre_failed.append({"asset_ref": ref, "asset_state": "blocked_rights", "error": "NO_OPERATOR_DIRECTIVE", "non_recoverable": True}); continue
            if data.get("parallel") is True:
                from source_policy import duration_ok
                if st=="ready_for_handoff":
                    continue
                _, entry = _find_case_entry(catalog, None, ref)
                if not entry or not duration_ok(entry.get("duration_seconds"),3):
                    pre_failed.append({"asset_ref":ref,"error":"SOURCE_MUST_BE_15_TO_30_MINUTES"}); continue
            dl_url = str(rec.get("download_url") or "").strip()
            if not dl_url:
                pre_failed.append({"asset_ref": ref, "asset_state": st, "error": "MISSING_DOWNLOAD_URL", "non_recoverable": True}); continue
            target_name = rec.get("relative_path") or rec.get("planned_relative_path") or _target_filename(ref, dl_url, None)
            targets.append({
                "asset_ref": ref, "download_url": dl_url, "target_name": target_name, "parallel": data.get("parallel") is True,
                "download_kind": rec.get("download_kind") or ("local" if dl_url.startswith("source-review/") else "https"),
            })
        if not directive_ok and pre_failed:
            jsonwrite(tenant / "approved-assets.json", inventory); jsonwrite(tenant / "source-catalog.json", catalog)

    # Claim each in-flight asset once. Count queued work against quota before submission.
    with _INFLIGHT_LOCK:
        targets = [t for t in targets if (scope,t["asset_ref"]) not in _INFLIGHT]
        if data.get("parallel") is True:
            budget = max(0,int(data.get("download_missing",0))-sum(s==scope for s,_ in _INFLIGHT))
            targets = targets[:budget]
        _INFLIGHT.update((scope,t["asset_ref"]) for t in targets)

    def run_target(target):
        try:
            return _ingest_single(scope,target,downloader=downloader,sleep=sleep,prober=prober)
        finally:
            with _INFLIGHT_LOCK:
                _INFLIGHT.discard((scope,target["asset_ref"]))

    def _run_batch() -> tuple[list[dict], list[dict]]:
        ok_list, fail_list = [], list(pre_failed)
        if targets:
            with ThreadPoolExecutor(max_workers=min(4, len(targets)), thread_name_prefix="htg-dl") as pool:
                for fut in as_completed([pool.submit(run_target,t) for t in targets]):
                    res = fut.result()
                    (ok_list if res.get("ok") else fail_list).append(res)
        return ok_list, fail_list

    if not wait:
        _BG_FUTURES[scope] = [f for f in _BG_FUTURES.get(scope,[]) if not f.done()]
        if targets:_BG_FUTURES[scope].append(_BG_EXECUTOR.submit(_run_batch))
        return {"status": "INGEST_QUEUED", "scope": scope, "queued": [t["asset_ref"] for t in targets], "failed": pre_failed, "warehouse_summary": warehouse_summary(scope)}

    ok_list, fail_list = _run_batch()
    status = "INGEST_COMPLETED" if ok_list and not fail_list else ("INGEST_PARTIAL" if ok_list else "BLOCKED_ASSET")
    return {"status": status, "scope": scope, "ok": ok_list, "failed": fail_list, "warehouse_summary": warehouse_summary(scope)}


def verify_integrity(scope: str, data: dict, *, prober=None) -> dict:
    """Step 4: verify rights + non-symlink 0o600 file + SHA-256 + ffprobe -> `ready_for_handoff`."""
    _validate_scope(scope)
    probe_fn, requested_refs, ok, failed, now_iso = prober or _probe_media, _parse_requested_refs(data), [], [], _utc_now()

    with tenant_lock(scope):
        tenant, catalog, inventory, rights = _ensure_tenant_files(scope)
        if not requested_refs and data.get("case_id"):
            case_obj = (catalog.get("cases") or {}).get(str(data["case_id"])) or {}
            requested_refs = [str(f["asset_ref"]) for f in (case_obj.get("files") or []) if f.get("asset_ref")]
        if not requested_refs:
            requested_refs = [ref for ref, rec in inventory["assets"].items() if not _is_thumbnail_ref(ref, rec)]

        directive_ok, assets_dir = bool(_directive_text(rights.get("operator_directive"))), tenant / "assets"
        for ref in dict.fromkeys(requested_refs):
            rec = inventory["assets"].get(ref)
            if not rec:
                failed.append({"asset_ref": ref, "asset_state": "newly_found", "error": "ASSET_NOT_REGISTERED"}); continue
            if rec.get("rights_verified") is not True:
                _set_blocked_in_memory(inventory, catalog, ref, "blocked_rights", "RIGHTS_NOT_VERIFIED")
                failed.append({"asset_ref": ref, "asset_state": "blocked_rights", "error": "RIGHTS_NOT_VERIFIED"}); continue
            if not directive_ok:
                _set_blocked_in_memory(inventory, catalog, ref, "blocked_rights", "NO_OPERATOR_DIRECTIVE")
                failed.append({"asset_ref": ref, "asset_state": "blocked_rights", "error": "NO_OPERATOR_DIRECTIVE"}); continue
            if rec.get("asset_state") in ("newly_found", "eligible") or rec.get("media_downloaded") is False or not rec.get("relative_path"):
                failed.append({"asset_ref": ref, "asset_state": rec.get("asset_state", "eligible"), "error": "MEDIA_NOT_DOWNLOADED"}); continue

            rel_path = str(rec["relative_path"])
            src_ev = (rights.get("sources") or {}).get(rel_path)
            if not isinstance(src_ev, dict) or not str(src_ev.get("basis") or "").strip():
                _set_blocked_in_memory(inventory, catalog, ref, "blocked_rights", "NO_RIGHTS_BASIS")
                failed.append({"asset_ref": ref, "asset_state": "blocked_rights", "error": "NO_RIGHTS_BASIS"}); continue

            try:
                resolved = _resolve_safe_asset_path(assets_dir, rel_path)
                os.chmod(resolved, 0o600)
                if resolved.stat().st_mode & 0o077:
                    raise ValueError("ASSET_MODE_UNSAFE")
                actual_sha = _sha256(resolved)
                if rec.get("file_sha256") and actual_sha != rec["file_sha256"]:
                    raise ValueError("SOURCE_FILE_HASH_MISMATCH")
                _, case_entry = _find_case_entry(catalog, None, ref)
                if case_entry and case_entry.get("sha256") and actual_sha != case_entry["sha256"]:
                    raise ValueError("SOURCE_FILE_HASH_MISMATCH")
                media = probe_fn(resolved)
                duration = float(media["duration_seconds"])
                if not media.get("video_codec") or not media.get("audio_codec"):
                    raise ValueError("SOURCE_STREAMS_MISSING")
                if not math.isfinite(duration) or duration < 2.0:
                    raise ValueError("INVALID_MEDIA_DURATION")
                if data.get("parallel") is True:
                    from source_policy import duration_ok
                    if not duration_ok(duration,3):raise ValueError("SOURCE_MUST_BE_15_TO_30_MINUTES")
                if case_entry and case_entry.get("integrity_verified") and case_entry.get("duration_seconds") is not None and abs(duration - float(case_entry["duration_seconds"])) > 0.2:
                    raise ValueError("SOURCE_DURATION_CHANGED")
            except Exception as exc:
                err_code = "SOURCE_FILE_MISSING" if isinstance(exc, FileNotFoundError) else ("SOURCE_PROBE_FAILED" if isinstance(exc, subprocess.CalledProcessError) else (str(exc) or type(exc).__name__))
                _set_blocked_in_memory(inventory, catalog, ref, "blocked_asset", err_code)
                failed.append({"asset_ref": ref, "asset_state": "blocked_asset", "error": err_code}); continue

            size = resolved.stat().st_size
            rec.update({"asset_state": "ready_for_handoff", "media_downloaded": True, "integrity_verified": True, "file_sha256": actual_sha, "bytes": size, "ffprobe": media, "ready_at": rec.get("ready_at") or now_iso})
            rec.pop("blocked_reason", None); inventory["assets"][ref] = rec
            _update_catalog_entries(catalog, ref, {
                "asset_state": "ready_for_handoff", "relative_path": rel_path, "sha256": actual_sha,
                "bytes": size, "duration_seconds": round(duration, 3), "media_downloaded": True, "rights_verified": True, "integrity_verified": True, "ready_at": rec["ready_at"],
            })
            ok.append({"asset_ref": ref, "asset_state": "ready_for_handoff", "relative_path": rel_path, "file_sha256": actual_sha, "bytes": size, "ffprobe": media})

        inventory["recorded_at"] = catalog["recorded_at"] = now_iso
        jsonwrite(tenant / "approved-assets.json", inventory); jsonwrite(tenant / "source-catalog.json", catalog)

    status = "INTEGRITY_VERIFIED" if ok and not failed else ("INTEGRITY_PARTIAL" if ok else "BLOCKED_ASSET")
    return {"status": status, "scope": scope, "ok": ok, "failed": failed, "warehouse_summary": warehouse_summary(scope)}


def available_cases(scope: str, job: str, exclude=()) -> list[dict]:
    """Only this tenant's verified, unused distinct footage; never use Admin fallback."""
    _validate_scope(scope)
    tenant = _tenant_dir(scope)
    with tenant_lock(scope):
        catalog = _read_optional_json(tenant/"source-catalog.json", {})
        inventory = _read_optional_json(tenant/"approved-assets.json", {})
        rights = _read_optional_json(tenant/"rights-evidence.json", {})
        usage = _read_optional_json(tenant/"case-usage.json", {})
        cases = catalog.get("cases") or {}
        reserved = {e.get("sha256") for cid,c in cases.items() if usage.get(cid) not in (None,job)
                    for e in c.get("files") or [] if e.get("sha256")}
        rows = []
        for cid,case in cases.items():
            if cid in exclude or usage.get(cid) not in (None,job): continue
            files = case.get("files") or []
            hashes = [e.get("sha256") for e in files]
            if not files or not all(hashes) or len(set(hashes)) != len(hashes) or any(h in reserved for h in hashes):continue
            # The builder selects all files in a case; don't suggest an ineligible case.
            from source_policy import duration_ok, MAX_SOURCES, PARALLEL_MAX_SOURCES
            revision=w.policy_revision(job) if job else 2
            if len(files)>(PARALLEL_MAX_SOURCES if revision>=3 else MAX_SOURCES) or any(not duration_ok(e.get("duration_seconds"),revision) for e in files):continue
            records=[(inventory.get("assets") or {}).get(e.get("asset_ref")) for e in files]
            if not all(isinstance(rec,dict) and rec.get("rights_verified") is True
                       and rec.get("file_sha256")==entry.get("sha256") and rec.get("integrity_verified") is True
                       and infer_asset_state(entry,rec,rights,tenant)=="ready_for_handoff"
                       for entry,rec in zip(files,records)):continue
            try:seconds = sum(float(e["duration_seconds"]) for e in files)
            except (KeyError,ValueError,TypeError):continue
            if not math.isfinite(seconds) or seconds<=0:continue
            rows.append({"case_id":cid,"original_seconds":round(seconds,3),
                         "max_keep_seconds":round(seconds*.40,3),"file_count":len(files)})
        return sorted(rows,key=lambda x:(-x["max_keep_seconds"],x["case_id"]))[:30]

def list_warehouse(scope: str) -> dict:
    _validate_scope(scope)
    with tenant_lock(scope):
        cat_path = _tenant_dir(scope) / "source-catalog.json"
        catalog = w.read(cat_path) if cat_path.is_file() else {"cases": {}, "research_candidates": {}}
    return {
        "status": "WAREHOUSE_STATUS", "scope": scope, "warehouse_summary": warehouse_summary(scope),
        "cases": catalog.get("cases") or {}, "research_candidates": catalog.get("research_candidates") or {},
    }


def handle(scope: str, data: dict, *, downloader=None, sleep=None, prober=None, wait: bool = True) -> dict:
    """Dispatch Trang warehouse operations on tenants/<scope>/."""
    _validate_scope(scope)
    if not isinstance(data, dict):
        return {"status": "INVALID_WAREHOUSE_PAYLOAD", "scope": scope}
    op = str(data.get("op") or "").strip()
    ops = {
        "register_research": lambda: register_research(scope, data),
        "verify_rights": lambda: verify_rights(scope, data),
        "ingest_media": lambda: ingest_media(scope, data, downloader=downloader, sleep=sleep, prober=prober, wait=wait),
        "verify_integrity": lambda: verify_integrity(scope, data, prober=prober),
        "list_warehouse": lambda: list_warehouse(scope),
    }
    fn = ops.get(op)
    return fn() if fn else {"status": "INVALID_WAREHOUSE_OP", "scope": scope, "op": op}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="asset_warehouse.py")
    sub = parser.add_subparsers(dest="cmd", required=True)
    cw = sub.add_parser("clone-warehouse", help="Clone Master Warehouse into target employee scope")
    cw.add_argument("--source", default=""); cw.add_argument("--target", required=True)
    cw.add_argument("--root", default=""); cw.add_argument("--overwrite", action="store_true")
    args = parser.parse_args(argv)
    if args.cmd == "clone-warehouse":
        root = pathlib.Path(args.root).resolve() if args.root else None
        source = args.source.strip() or resolve_master_warehouse_scope(root, exclude_scope=args.target)
        if not source: raise SystemExit("MASTER_WAREHOUSE_UNAVAILABLE")
        print(json.dumps(clone_warehouse(source, args.target, root, overwrite=args.overwrite), ensure_ascii=False))
        return 0
    return 1


if __name__ == "__main__": sys.exit(main())
