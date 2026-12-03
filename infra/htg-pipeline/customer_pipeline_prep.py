#!/usr/bin/env python3
"""Multi-tenant customer pipeline verification and internal schedule preparation.

Reuses the existing HT-Group workflow, Employee Worker dispatch checks, independent QC V2,
tenant access isolation, Duy channel store, and internal release_queue.
Never hardcodes customer/channel IDs, never falls back to Admin channels for customers,
and never uploads or publishes to YouTube.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import pathlib
import sqlite3
import subprocess
import sys
import time
from typing import Any

CODE_DIR = pathlib.Path(__file__).resolve().parent
if str(CODE_DIR) not in sys.path:
    sys.path.insert(0, str(CODE_DIR))

import asset_warehouse
import publisher_bridge
import scope_registry as sr
import workflow as w

LOCAL_TZ = dt.timezone(dt.timedelta(hours=7))
UTC = dt.timezone.utc
MAX_SAFE_RETRIES = {"Trang": 3, "Huy": 3, "Duy": 1, "Sỹ": 1}

QC_OWNER_MAP = {
    "plan": "Huy",
    "visual": "Huy",
    "audio": "Huy",
    "facts": "Huy",
    "rights": "Trang",
    "thumbnail_title_match": "Trang",
    "retention": "Huy",
    "duration": "Huy",
    "voice": "Huy",
}


def _duy_modules():
    duy_dir = str(publisher_bridge.DUY)
    if duy_dir not in sys.path:
        sys.path.insert(0, duy_dir)
    import channel_store
    import release_queue
    import sync_access
    import tenant_access

    return channel_store, tenant_access, sync_access, release_queue


def _route_fault(bot: str, code: str, detail: str = "") -> dict[str, Any]:
    owner = bot if bot in MAX_SAFE_RETRIES else "Sỹ"
    action_map = {
        "Trang": "ROUTE_TO_TRANG",
        "Huy": "ROUTE_TO_HUY",
        "Duy": "ROUTE_TO_DUY",
        "Sỹ": "ESCALATE_TO_SY",
    }
    return {
        "responsible_bot": owner,
        "action": action_map[owner],
        "code": str(code),
        "detail": str(detail or "")[:300],
        "max_retries": MAX_SAFE_RETRIES[owner],
    }


def _private_file(path: pathlib.Path) -> bool:
    try:
        return (
            path.is_file()
            and not path.is_symlink()
            and (path.stat().st_mode & 0o077) == 0
            and path.stat().st_uid == os.getuid()
        )
    except OSError:
        return False


def _probe_mp4(path: pathlib.Path) -> dict[str, Any]:
    try:
        proc = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_streams",
                "-show_format",
                "-of",
                "json",
                str(path),
            ],
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        )
        info = json.loads(proc.stdout)
        streams = info.get("streams") or []
        has_video = any(s.get("codec_type") == "video" for s in streams)
        has_audio = any(s.get("codec_type") == "audio" for s in streams)
        duration = float((info.get("format") or {}).get("duration") or 0.0)
        return {
            "ok": bool(has_video and has_audio and duration > 0),
            "has_video": has_video,
            "has_audio": has_audio,
            "duration_seconds": round(duration, 3),
        }
    except Exception as exc:
        return {"ok": False, "error": type(exc).__name__}


def resolve_tenant_context(
    bridge: pathlib.Path | None = None,
    *,
    scope: str | None = None,
    user_id: str | None = None,
    space_id: str | None = None,
    session_payload: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Resolve tenant userId, spaceId, scope, and bot roster dynamically from session or registry."""
    bridge_root = (bridge or w.BRIDGE).resolve()
    resolved_uid = (user_id or "").strip()
    resolved_space = (space_id or "").strip()

    if session_payload is not None:
        if not isinstance(session_payload, dict):
            raise ValueError("INVALID_SESSION_PAYLOAD")
        user_obj = session_payload.get("user") or {}
        sess_obj = session_payload.get("session") or {}
        sess_uid = user_obj.get("id") or sess_obj.get("userId")
        if not isinstance(sess_uid, str) or not sess_uid.strip():
            raise ValueError("SESSION_USER_MISSING")
        if sess_obj.get("userId") and sess_obj.get("userId") != sess_uid:
            raise ValueError("SESSION_USER_MISMATCH")
        resolved_uid = sess_uid.strip()
        if not resolved_space:
            cand_space = (
                session_payload.get("spaceId")
                or sess_obj.get("spaceId")
                or sess_obj.get("activeOrganizationId")
                or ""
            )
            if isinstance(cand_space, str) and cand_space.strip():
                resolved_space = cand_space.strip()

    resolved_scope = (scope or "").strip()
    if not resolved_scope:
        if resolved_uid and resolved_space:
            resolved_scope = sr.key(resolved_uid, resolved_space)
        elif resolved_uid:
            matches = [
                (sc, cfg)
                for sc, cfg in sr.registered(bridge_root)
                if cfg.get("userId") == resolved_uid
            ]
            if len(matches) == 1:
                resolved_scope = matches[0][0]
            elif len(matches) > 1:
                raise ValueError("MULTIPLE_SCOPES_FOR_USER_SPECIFY_SPACE_ID")
            else:
                raise ValueError("SCOPE_NOT_REGISTERED_FOR_USER")
        else:
            raise ValueError("TENANT_IDENTIFIER_REQUIRED")

    cfg = sr.get(bridge_root, resolved_scope)
    if resolved_uid and cfg["userId"] != resolved_uid:
        raise ValueError("TENANT_SCOPE_USER_MISMATCH")
    if resolved_space and cfg["spaceId"] != resolved_space:
        raise ValueError("TENANT_SCOPE_SPACE_MISMATCH")
    return {
        "scope": resolved_scope,
        "user_id": cfg["userId"],
        "space_id": cfg["spaceId"],
        "bots": dict(cfg["bots"]),
        "wakeups": dict(cfg.get("wakeups") or {}),
    }


def _check_step1_sy(tenant_ctx: dict[str, Any], *, now_ts: float, allow_safe_sync: bool = True) -> dict[str, Any]:
    scope = tenant_ctx["scope"]
    _, _, sync, _ = _duy_modules()
    faults: list[dict[str, Any]] = []

    bots_by_role = {role: bot_id for bot_id, role in tenant_ctx["bots"].items()}
    missing_roles = sorted({"Sỹ", "Trang", "Huy", "Duy"} - set(bots_by_role))
    if missing_roles:
        faults.append(_route_fault("Sỹ", "BOT_ROSTER_INCOMPLETE", ",".join(missing_roles)))

    heartbeat_ok = False
    heartbeat_age = None
    hb_path = w.ROOT / "worker-heartbeat.json"
    if hb_path.is_file() and not hb_path.is_symlink():
        try:
            hb = w.read(hb_path)
            heartbeat_age = round(max(0.0, now_ts - float(hb.get("at") or 0.0)), 1)
            heartbeat_ok = heartbeat_age <= 90.0 and hb.get("status") == "ONLINE"
        except (OSError, ValueError, TypeError):
            heartbeat_ok = False
    if not heartbeat_ok:
        faults.append(_route_fault("Sỹ", "WORKER_HEARTBEAT_STALE_OR_MISSING", f"age={heartbeat_age}"))

    runtime_flags: dict[str, Any] = {}
    op_path = w.ROOT / "operator-status.json"
    if op_path.is_file() and not op_path.is_symlink():
        try:
            runtime_flags = dict((w.read(op_path) or {}).get("runtime") or {})
        except (OSError, ValueError, TypeError):
            runtime_flags = {}
    bad_runtime = [k for k, v in runtime_flags.items() if v is not True]
    if not runtime_flags or bad_runtime:
        faults.append(
            _route_fault("Sỹ", "RUNTIME_NOT_READY", ",".join(bad_runtime) if bad_runtime else "missing operator-status")
        )

    # Verify Employee Worker release availability (Huy must render on Employee Worker, never fallback to server)
    employee_worker_ready = False
    employee_worker_reason = ""
    try:
        wd = w._worker_dispatch_module()
        rev = wd.release_revision(w.BRIDGE, w.RUNTIME)
        employee_worker_ready = bool(rev)
    except Exception as exc:
        employee_worker_reason = str(exc) or type(exc).__name__
        faults.append(_route_fault("Huy", "EMPLOYEE_WORKER_NOT_READY", employee_worker_reason))

    production_authorized = publisher_bridge.production_enabled(scope)
    sync_attempted = False
    if not production_authorized and allow_safe_sync:
        sync_attempted = True
        try:
            sync.sync_once()
            production_authorized = publisher_bridge.production_enabled(scope)
        except Exception as exc:
            faults.append(_route_fault("Sỹ", "SOFTWARE_ACCESS_SYNC_FAILED", type(exc).__name__))
    if not production_authorized:
        faults.append(_route_fault("Sỹ", "PRODUCTION_ACCESS_REQUIRED", "No valid software grant for this scope"))

    jobs = w.summary(scope)
    return {
        "ok": len(faults) == 0,
        "bots": bots_by_role,
        "worker_heartbeat_ok": heartbeat_ok,
        "worker_heartbeat_age_seconds": heartbeat_age,
        "runtime": runtime_flags,
        "employee_worker_ready": employee_worker_ready,
        "employee_worker_reason": employee_worker_reason,
        "production_authorized": production_authorized,
        "sync_attempted": sync_attempted,
        "job_count": len(jobs),
        "faults": faults,
    }


def _job_bound_account(slot: str) -> str | None:
    if "|" in str(slot or ""):
        _, _, acct = str(slot).partition("|")
        if acct.startswith("yt-"):
            return acct
    return None


def _select_candidate_jobs(scope: str, account_id: str | None = None, explicit_job_id: str | None = None) -> list[dict[str, Any]]:
    with w.db() as con:
        if explicit_job_id:
            row = con.execute("SELECT * FROM jobs WHERE id=? AND scope=?", (explicit_job_id, scope)).fetchone()
            if not row:
                return []
            item = dict(row)
            bound = _job_bound_account(item.get("slot") or "")
            if account_id and bound and bound != account_id:
                return []
            return [item]
        rows = [
            dict(r)
            for r in con.execute(
                "SELECT * FROM jobs WHERE scope=? ORDER BY updated DESC",
                (scope,),
            ).fetchall()
        ]
    if account_id:
        exact = [r for r in rows if _job_bound_account(r.get("slot") or "") == account_id]
        if exact:
            return exact
        # Never steal a production job bound to a different channel of the same tenant.
        return [r for r in rows if _job_bound_account(r.get("slot") or "") is None]
    prod = [r for r in rows if r["mode"] == "production"]
    return prod if prod else rows


def _check_step2_trang(scope: str, job_row: dict[str, Any] | None) -> dict[str, Any]:
    tenant_dir = w.ROOT / "tenants" / scope
    faults: list[dict[str, Any]] = []
    warehouse = None
    try:
        warehouse = asset_warehouse.warehouse_summary(scope)
    except Exception as exc:
        faults.append(_route_fault("Trang", "WAREHOUSE_UNAVAILABLE", str(exc)))

    rights_path = tenant_dir / "rights-evidence.json"
    inv_path = tenant_dir / "approved-assets.json"
    cat_path = tenant_dir / "source-catalog.json"
    usage_path = tenant_dir / "case-usage.json"

    for label, path in (
        ("SOURCE_CATALOG_MISSING", cat_path),
        ("APPROVED_ASSETS_MISSING", inv_path),
        ("RIGHTS_EVIDENCE_MISSING", rights_path),
    ):
        if not path.is_file() or path.is_symlink():
            faults.append(_route_fault("Trang", label, path.name))

    usage: dict[str, Any] = {}
    if usage_path.is_file() and not usage_path.is_symlink():
        try:
            loaded = w.read(usage_path)
            if isinstance(loaded, dict):
                usage = loaded
        except (OSError, ValueError):
            faults.append(_route_fault("Trang", "CASE_USAGE_CORRUPTED", usage_path.name))

    if warehouse and int(warehouse.get("ready_for_handoff") or 0) <= 0:
        faults.append(
            _route_fault(
                "Trang",
                "NO_READY_SOURCE_ASSETS",
                f"ready={warehouse.get('ready_for_handoff')} blocked_asset={warehouse.get('blocked_asset')} blocked_rights={warehouse.get('blocked_rights')}",
            )
        )

    package_verified = False
    admission_verified = False
    source_hashes_verified = False
    source_reuse_clean = True
    package_summary: dict[str, Any] = {}

    if job_row is None:
        faults.append(_route_fault("Sỹ", "NO_REAL_JOB_FOR_TENANT", "No job found in jobs.sqlite for tenant scope"))
    else:
        job_id = job_row["id"]
        job_dir = w.safe_job(job_id)
        pkg_path = job_dir / "production_package.json"
        adm_path = job_dir / "admission.json"
        assets_dir = job_dir / "assets"

        if not _private_file(pkg_path):
            faults.append(_route_fault("Trang", "PRODUCTION_PACKAGE_MISSING", f"job={job_id}"))
        if not _private_file(adm_path):
            faults.append(_route_fault("Trang", "ADMISSION_MISSING", f"job={job_id}"))
        if not assets_dir.is_dir() or assets_dir.is_symlink():
            faults.append(_route_fault("Trang", "JOB_ASSETS_DIR_MISSING", f"job={job_id}"))

        if _private_file(pkg_path) and _private_file(adm_path) and assets_dir.is_dir() and not assets_dir.is_symlink():
            try:
                pkg = w.read(pkg_path)
                adm = w.read(adm_path)
                pkg_sha = w.digest(pkg_path)
                if adm.get("decision") != "ALLOW":
                    faults.append(_route_fault("Trang", "ADMISSION_NOT_ALLOWED", str(adm.get("decision"))))
                elif adm.get("package_sha256") != pkg_sha:
                    faults.append(_route_fault("Trang", "ADMISSION_PACKAGE_HASH_MISMATCH", job_id))
                else:
                    admission_verified = True

                sources = pkg.get("sources") or []
                if not isinstance(sources, list) or not sources:
                    faults.append(_route_fault("Trang", "PACKAGE_NO_SOURCES", job_id))
                else:
                    all_ok = True
                    pkg_source_hashes: set[str] = set()
                    for src in sources:
                        ref = src.get("asset_ref")
                        expected_sha = src.get("file_sha256")
                        adm_entry = (adm.get("assets") or {}).get(ref)
                        if not adm_entry or adm_entry.get("rights_verified") is not True:
                            faults.append(_route_fault("Trang", "SOURCE_RIGHTS_UNVERIFIED", str(ref)))
                            all_ok = False
                            continue
                        rel = adm_entry.get("relative_path")
                        asset_file = (assets_dir / str(rel)).resolve()
                        if (
                            assets_dir.resolve() not in asset_file.parents
                            or not asset_file.is_file()
                            or asset_file.is_symlink()
                            or w.digest(asset_file) != expected_sha
                            or adm_entry.get("file_sha256") != expected_sha
                        ):
                            faults.append(_route_fault("Trang", "SOURCE_FILE_HASH_MISMATCH", str(ref)))
                            all_ok = False
                            continue
                        pkg_source_hashes.add(str(expected_sha))

                    # Check anti-reuse against other jobs in the same tenant
                    with w.db() as con:
                        other_jobs = [
                            r["id"]
                            for r in con.execute(
                                "SELECT id FROM jobs WHERE scope=? AND id<>? AND mode='production' AND state NOT IN ('FAILED','BLOCKED_ASSET','BLOCKED_RIGHTS','BLOCKED_TIMEOUT')",
                                (scope, job_id),
                            ).fetchall()
                        ]
                    for other_id in other_jobs:
                        other_pkg = w.safe_job(other_id) / "production_package.json"
                        if other_pkg.is_file() and not other_pkg.is_symlink():
                            try:
                                other_hashes = {
                                    str(s.get("file_sha256"))
                                    for s in (w.read(other_pkg).get("sources") or [])
                                    if s.get("file_sha256")
                                }
                                if pkg_source_hashes & other_hashes:
                                    source_reuse_clean = False
                                    faults.append(
                                        _route_fault("Trang", "SOURCE_REUSED_ACROSS_JOBS", f"{job_id} overlaps {other_id}")
                                    )
                            except (OSError, ValueError):
                                pass

                    # Verify case-usage ownership does not belong to a different job
                    for cid, owner_job in usage.items():
                        if owner_job and owner_job != job_id and cid in str(pkg.get("video_id") or ""):
                            source_reuse_clean = False
                            faults.append(
                                _route_fault("Trang", "CASE_ALREADY_USED_BY_OTHER_JOB", f"{cid}->{owner_job}")
                            )

                    source_hashes_verified = all_ok and source_reuse_clean
                    package_verified = admission_verified and source_hashes_verified
                    meta = pkg.get("publish_metadata") or {}
                    package_summary = {
                        "video_id": pkg.get("video_id"),
                        "selected_title": meta.get("selected_title"),
                        "source_count": len(sources),
                        "package_sha256": pkg_sha,
                    }
            except Exception as exc:
                faults.append(_route_fault("Trang", "PACKAGE_VERIFICATION_ERROR", str(exc)))

    return {
        "ok": package_verified and admission_verified and source_hashes_verified and source_reuse_clean and not faults,
        "warehouse_ready_count": int((warehouse or {}).get("ready_for_handoff") or 0),
        "warehouse_blocked_count": int((warehouse or {}).get("blocked") or 0),
        "package_verified": package_verified,
        "admission_verified": admission_verified,
        "source_hashes_verified": source_hashes_verified,
        "source_reuse_clean": source_reuse_clean,
        "package_summary": package_summary,
        "faults": faults,
    }


def _check_step3_huy(job_row: dict[str, Any] | None, *, probe_media: bool = True) -> dict[str, Any]:
    faults: list[dict[str, Any]] = []
    if job_row is None:
        return {
            "ok": False,
            "mp4_verified": False,
            "manifest_verified": False,
            "employee_worker_enforced": True,
            "faults": [_route_fault("Huy", "NO_JOB_FOR_RENDER", "Missing job")],
        }

    job_id = job_row["id"]
    job_dir = w.safe_job(job_id)
    receipt_path = job_dir / "render-receipt.json"
    mp4_verified = False
    manifest_verified = False
    mp4_info: dict[str, Any] = {}
    receipt_info: dict[str, Any] = {}

    if not _private_file(receipt_path):
        faults.append(_route_fault("Huy", "RENDER_RECEIPT_MISSING", f"job={job_id} state={job_row['state']}"))
    else:
        try:
            rec = w.read(receipt_path)
            video_path = (job_dir / str(rec.get("video") or "")).resolve()
            manifest_path = (job_dir / str(rec.get("manifest") or "")).resolve()
            if video_path.parent != job_dir.resolve() or video_path.suffix.lower() != ".mp4":
                faults.append(_route_fault("Huy", "INVALID_MP4_PATH", str(rec.get("video"))))
            elif not video_path.is_file() or video_path.is_symlink() or video_path.stat().st_size <= 0:
                faults.append(_route_fault("Huy", "MP4_FILE_MISSING_OR_EMPTY", video_path.name))
            elif w.digest(video_path) != rec.get("sha256"):
                faults.append(_route_fault("Huy", "MP4_SHA256_MISMATCH", video_path.name))
            else:
                if probe_media:
                    mp4_info = _probe_mp4(video_path)
                    if not mp4_info.get("ok"):
                        faults.append(_route_fault("Huy", "MP4_MEDIA_INVALID", str(mp4_info)))
                    else:
                        mp4_verified = True
                else:
                    mp4_verified = True

            if job_dir.resolve() not in manifest_path.parents or not manifest_path.is_file() or manifest_path.is_symlink():
                faults.append(_route_fault("Huy", "RENDER_MANIFEST_MISSING", str(rec.get("manifest"))))
            elif w.digest(manifest_path) != rec.get("manifest_sha256"):
                faults.append(_route_fault("Huy", "RENDER_MANIFEST_HASH_MISMATCH", manifest_path.name))
            else:
                manifest = w.read(manifest_path)
                if manifest.get("artifact", {}).get("sha256") != rec.get("sha256"):
                    faults.append(_route_fault("Huy", "MANIFEST_ARTIFACT_HASH_MISMATCH", manifest_path.name))
                else:
                    manifest_verified = True

            receipt_info = {
                "video": video_path.name,
                "bytes": video_path.stat().st_size if video_path.is_file() else 0,
                "sha256": rec.get("sha256"),
                "manifest_sha256": rec.get("manifest_sha256"),
            }
        except Exception as exc:
            faults.append(_route_fault("Huy", "RENDER_VERIFICATION_ERROR", str(exc)))

    return {
        "ok": mp4_verified and manifest_verified and not faults,
        "mp4_verified": mp4_verified,
        "manifest_verified": manifest_verified,
        "employee_worker_enforced": True,
        "mp4_probe": mp4_info,
        "render_receipt": receipt_info,
        "faults": faults,
    }


def _check_step4_qc(job_row: dict[str, Any] | None) -> dict[str, Any]:
    faults: list[dict[str, Any]] = []
    if job_row is None:
        return {
            "ok": False,
            "qc_v2_approved": False,
            "schema_version": None,
            "faults": [_route_fault("Sỹ", "NO_JOB_FOR_QC", "Missing job")],
        }

    job_id = job_row["id"]
    job_dir = w.safe_job(job_id)
    cert_path = job_dir / "trusted-qc.json"
    report_path = job_dir / "qc-report.json"

    if not _private_file(cert_path):
        # If qc-report.json exists with failures, classify back to Trang or Huy.
        if report_path.is_file() and not report_path.is_symlink():
            try:
                rep = w.read(report_path)
                for failure in rep.get("failures") or []:
                    check_name = str(failure.get("check") or "unknown")
                    owner = str(failure.get("owner") or QC_OWNER_MAP.get(check_name, "Huy"))
                    faults.append(_route_fault(owner, f"QC_FAILED:{check_name}", str(failure.get("reason") or "")))
            except (OSError, ValueError):
                pass
        if not faults:
            faults.append(_route_fault("Huy", "TRUSTED_QC_CERT_MISSING", f"job={job_id} state={job_row['state']}"))
        return {
            "ok": False,
            "qc_v2_approved": False,
            "schema_version": None,
            "faults": faults,
        }

    try:
        _, _, cert, _, _ = publisher_bridge.verified_qc(job_id, verify_video=True)
        # Verify thumbnail hash matches production_package + trusted-qc.json
        pkg = w.read(job_dir / "production_package.json")
        adm = w.read(job_dir / "admission.json")
        meta = pkg.get("publish_metadata") or {}
        chosen = next(
            t for t in meta.get("thumbnail_variants") or [] if t.get("thumbnail_id") == meta.get("selected_thumbnail_id")
        )
        thumb_rel = (adm.get("assets") or {})[chosen["asset_ref"]]["relative_path"]
        thumb_path = (job_dir / "assets" / thumb_rel).resolve()
        if (
            (job_dir / "assets").resolve() not in thumb_path.parents
            or not thumb_path.is_file()
            or w.digest(thumb_path) != chosen["file_sha256"]
            or cert.get("thumbnail_sha256") != chosen["file_sha256"]
        ):
            faults.append(_route_fault("Trang", "QC_THUMBNAIL_HASH_MISMATCH", job_id))
            return {
                "ok": False,
                "qc_v2_approved": False,
                "schema_version": cert.get("schema_version"),
                "faults": faults,
            }
        return {
            "ok": True,
            "qc_v2_approved": True,
            "schema_version": cert.get("schema_version"),
            "decision": cert.get("decision"),
            "artifact_sha256": cert.get("artifact_sha256"),
            "thumbnail_sha256": cert.get("thumbnail_sha256"),
            "faults": [],
        }
    except Exception as exc:
        code = str(exc) or type(exc).__name__
        owner = "Trang" if any(tok in code for tok in ("rights", "thumbnail", "THUMBNAIL", "PACKAGE")) else "Huy"
        faults.append(_route_fault(owner, code, f"job={job_id}"))
        return {
            "ok": False,
            "qc_v2_approved": False,
            "schema_version": None,
            "faults": faults,
        }


def _find_next_eligible_slot(
    cfg: dict[str, Any],
    duy_state: pathlib.Path,
    *,
    now_utc: dt.datetime,
    target_date: dt.date | None = None,
) -> dt.datetime | None:
    registry, _, _, rq = _duy_modules()
    try:
        valid = registry.settings(cfg)
    except Exception:
        return None
    times = valid.get("release_times") or []
    daily_limit = int(valid.get("daily_limit") or 0)
    lead_minutes = int(valid.get("minimum_lead_minutes") or 0)
    if not times or daily_limit <= 0:
        return None

    ledger_path = duy_state / "ledger.sqlite"
    occupied_slots: set[str] = set()
    counts_by_day: dict[dt.date, int] = {}
    if ledger_path.is_file() and not ledger_path.is_symlink():
        with sqlite3.connect(str(ledger_path), timeout=10) as conn:
            rq.ensure_schema(conn)
            placeholders = ",".join("?" for _ in rq._ACTIVE_SCHEDULE_PHASES)
            rows = conn.execute(
                f"SELECT slot_at FROM release_queue WHERE account=? AND channel_id=? AND phase IN ({placeholders})",
                (cfg["account_id"], cfg["channel_id"], *rq._ACTIVE_SCHEDULE_PHASES),
            ).fetchall()
            for (slot_iso,) in rows:
                try:
                    slot_dt = dt.datetime.fromisoformat(slot_iso).astimezone(UTC)
                    occupied_slots.add(slot_dt.isoformat())
                    d_local = slot_dt.astimezone(LOCAL_TZ).date()
                    counts_by_day[d_local] = counts_by_day.get(d_local, 0) + 1
                except ValueError:
                    continue

    start_day = target_date or now_utc.astimezone(LOCAL_TZ).date()
    days_to_check = [start_day] if target_date is not None else [start_day, start_day + dt.timedelta(days=1)]
    min_allowed_utc = now_utc + dt.timedelta(minutes=lead_minutes)

    for day in days_to_check:
        if counts_by_day.get(day, 0) >= daily_limit:
            continue
        for clock in sorted(times):
            cand_local = dt.datetime.combine(day, dt.time.fromisoformat(clock), tzinfo=LOCAL_TZ)
            cand_utc = cand_local.astimezone(UTC)
            if cand_utc < min_allowed_utc:
                continue
            if cand_utc.isoformat() in occupied_slots:
                continue
            return cand_local
    return None


def _check_step5_duy_channel(
    duy_state: pathlib.Path,
    cfg: dict[str, Any],
    job_row: dict[str, Any] | None,
    *,
    now_utc: dt.datetime,
    target_date: dt.date | None = None,
) -> dict[str, Any]:
    registry, _, _, _ = _duy_modules()
    faults: list[dict[str, Any]] = []

    account_id = str(cfg.get("account_id") or "")
    channel_id = str(cfg.get("channel_id") or "")
    if not registry.ACCOUNT.fullmatch(account_id):
        faults.append(_route_fault("Duy", "INVALID_ACCOUNT_ID", account_id))
    if not registry.CHANNEL.fullmatch(channel_id):
        faults.append(_route_fault("Duy", "INVALID_YOUTUBE_CHANNEL_ID", channel_id or "missing"))

    schedule_configured = cfg.get("enabled") is True or cfg.get("schedule_configured") is True
    if not schedule_configured:
        faults.append(_route_fault("Duy", "INTERNAL_SCHEDULE_NOT_CONFIGURED", account_id))
    if cfg.get("privacy") != "unlisted":
        faults.append(_route_fault("Duy", "CHANNEL_PRIVACY_NOT_UNLISTED", str(cfg.get("privacy"))))
    metadata_ok = False
    metadata_payload: dict[str, Any] = {}
    if job_row is not None:
        job_dir = w.safe_job(job_row["id"])
        pkg_path = job_dir / "production_package.json"
        if _private_file(pkg_path):
            try:
                pkg = w.read(pkg_path)
                meta = pkg.get("publish_metadata") or {}
                title = str(meta.get("selected_title") or "").strip()
                desc = str(meta.get("description") or "").strip()
                thumbs = meta.get("thumbnail_variants") or []
                chosen = next((t for t in thumbs if t.get("thumbnail_id") == meta.get("selected_thumbnail_id")), None)
                if not title or len(title) > 100:
                    faults.append(_route_fault("Trang", "INVALID_VIDEO_TITLE", f"len={len(title)}"))
                elif not chosen:
                    faults.append(_route_fault("Trang", "THUMBNAIL_METADATA_MISSING", job_row["id"]))
                else:
                    metadata_ok = True
                    metadata_payload = {
                        "title": title,
                        "description": desc,
                        "thumbnail_id": chosen.get("thumbnail_id"),
                        "thumbnail_sha256": chosen.get("file_sha256"),
                    }
            except (OSError, ValueError):
                faults.append(_route_fault("Trang", "PACKAGE_METADATA_UNREADABLE", job_row["id"]))

    next_slot = _find_next_eligible_slot(cfg, duy_state, now_utc=now_utc, target_date=target_date)
    if next_slot is None:
        faults.append(_route_fault("Duy", "NO_ELIGIBLE_RELEASE_SLOT_OR_QUOTA_FULL", account_id))

    return {
        "ok": metadata_ok and next_slot is not None and not faults,
        "account_id": account_id,
        "channel_id": channel_id,
        "label": cfg.get("channel_title") or cfg.get("label") or account_id,
        "schedule_configured": schedule_configured,
        "metadata_ok": metadata_ok,
        "metadata": metadata_payload,
        "daily_limit": int(cfg.get("daily_limit") or 0),
        "release_times": list(cfg.get("release_times") or []),
        "next_eligible_slot": next_slot.isoformat() if next_slot else None,
        "youtube_upload_called": False,
        "youtube_publish_called": False,
        "faults": faults,
    }


def run_customer_pipeline_prep(
    *,
    scope: str | None = None,
    user_id: str | None = None,
    space_id: str | None = None,
    session_payload: dict[str, Any] | None = None,
    job_id: str | None = None,
    target_date: str | None = None,
    dry_run: bool = False,
    probe_media: bool = True,
    allow_safe_sync: bool = True,
    now: dt.datetime | None = None,
) -> dict[str, Any]:
    """Run Sỹ -> Trang -> Huy -> QC -> Duy preflight for one tenant and prepare internal schedules."""
    now_utc = (now or dt.datetime.now(UTC)).astimezone(UTC)
    now_ts = now_utc.timestamp()
    parsed_date = dt.date.fromisoformat(target_date) if target_date else None

    tenant_ctx = resolve_tenant_context(
        w.BRIDGE,
        scope=scope,
        user_id=user_id,
        space_id=space_id,
        session_payload=session_payload,
    )
    resolved_scope = tenant_ctx["scope"]
    uid = tenant_ctx["user_id"]

    registry, tenant, sync, rq = _duy_modules()
    owners = frozenset(sync.parse_owners())
    duy_state = tenant.state_for(uid, owners)
    if uid not in owners and duy_state.resolve() == registry.STATE.resolve():
        raise RuntimeError("TENANT_ISOLATION_VIOLATION_ADMIN_STATE_FALLBACK")

    step1 = _check_step1_sy(tenant_ctx, now_ts=now_ts, allow_safe_sync=allow_safe_sync)
    _, channels = publisher_bridge._tenant_configured_channels(uid, owners, registry, tenant)

    if not channels:
        # Still evaluate Trang/Huy/QC on the latest real job (if any) so diagnostics are complete.
        cand_jobs = _select_candidate_jobs(resolved_scope, None, job_id)
        chosen_job = cand_jobs[0] if cand_jobs else None
        step2 = _check_step2_trang(resolved_scope, chosen_job)
        step3 = _check_step3_huy(chosen_job, probe_media=probe_media)
        step4 = _check_step4_qc(chosen_job)
        no_chan_fault = _route_fault("Duy", "NO_TENANT_CHANNELS_CONFIGURED", f"tenant_state={duy_state.name}")
        return {
            "status": "BLOCKED",
            "tenant_id": uid,
            "space_id": tenant_ctx["space_id"],
            "scope": resolved_scope,
            "checked_at": now_utc.isoformat(),
            "dry_run": dry_run,
            "step1_sy": step1,
            "channels": [],
            "summary": {
                "total_channels": 0,
                "passed_channels": 0,
                "blocked_channels": 1,
                "scheduled_count": 0,
            },
            "job_diagnostics": {
                "job_id": chosen_job["id"] if chosen_job else None,
                "step2_trang": step2,
                "step3_huy": step3,
                "step4_qc": step4,
            },
            "faults": step1["faults"] + step2["faults"] + step3["faults"] + step4["faults"] + [no_chan_fault],
        }

    channel_results: list[dict[str, Any]] = []
    used_job_ids: set[str] = set()

    for cfg in channels:
        account_id = cfg["account_id"]
        cand_jobs = [
            j
            for j in _select_candidate_jobs(resolved_scope, account_id, job_id)
            if j["id"] not in used_job_ids
        ]
        chosen_job = cand_jobs[0] if cand_jobs else None
        if chosen_job is not None:
            used_job_ids.add(chosen_job["id"])

        step2 = _check_step2_trang(resolved_scope, chosen_job)
        step3 = _check_step3_huy(chosen_job, probe_media=probe_media)
        step4 = _check_step4_qc(chosen_job)
        step5 = _check_step5_duy_channel(
            duy_state,
            cfg,
            chosen_job,
            now_utc=now_utc,
            target_date=parsed_date,
        )

        conditions = {
            "1_real_job": chosen_job is not None,
            "2_trang_verified_source": bool(step2["ok"]),
            "3_huy_real_mp4": bool(step3["ok"]),
            "4_qc_v2_approved": bool(step4["ok"]),
            "5_duy_tenant_channel": bool(
                step5["schedule_configured"] and registry.CHANNEL.fullmatch(step5["channel_id"] or "")
            ),
            "6_duy_internal_slot": bool(step5["ok"]),
            "7_internal_schedule_created": False,
        }

        schedule_record = None
        schedule_faults: list[dict[str, Any]] = []
        preconditions_pass = all(
            conditions[k]
            for k in (
                "1_real_job",
                "2_trang_verified_source",
                "3_huy_real_mp4",
                "4_qc_v2_approved",
                "5_duy_tenant_channel",
                "6_duy_internal_slot",
            )
        ) and step1["ok"]

        if preconditions_pass and chosen_job is not None and step5["next_eligible_slot"]:
            if dry_run:
                conditions["7_internal_schedule_created"] = True
                schedule_record = {
                    "dry_run": True,
                    "tenant_id": uid,
                    "scope": resolved_scope,
                    "account_id": account_id,
                    "channel_id": step5["channel_id"],
                    "job_id": chosen_job["id"],
                    "scheduled_at_vn": step5["next_eligible_slot"],
                    "phase": rq.SCHEDULED_PENDING_PHASE,
                    "youtube_upload_called": False,
                    "youtube_publish_called": False,
                }
            else:
                try:
                    ledger_path = duy_state / "ledger.sqlite"
                    ledger_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                    with sqlite3.connect(str(ledger_path), timeout=10) as conn:
                        schedule_record = rq.schedule_pending_release(
                            conn,
                            tenant_id=uid,
                            scope=resolved_scope,
                            job_id=chosen_job["id"],
                            cfg=cfg,
                            when=step5["next_eligible_slot"],
                            metadata={
                                **step5["metadata"],
                                "artifact_sha256": step4.get("artifact_sha256"),
                                "qc_schema_version": step4.get("schema_version"),
                            },
                            now=now_utc,
                            require_connected=False,
                        )
                        conn.commit()
                    os.chmod(ledger_path, 0o600)
                    conditions["7_internal_schedule_created"] = True
                except Exception as exc:
                    schedule_faults.append(_route_fault("Duy", "SCHEDULE_WRITE_FAILED", str(exc)))

        channel_faults = step1["faults"] + step2["faults"] + step3["faults"] + step4["faults"] + step5["faults"] + schedule_faults
        channel_passed = all(conditions.values()) and not channel_faults

        channel_results.append({
            "status": "PASS" if channel_passed else "BLOCKED",
            "account_id": account_id,
            "channel_id": step5["channel_id"],
            "label": step5["label"],
            "job_id": chosen_job["id"] if chosen_job else None,
            "job_state": chosen_job["state"] if chosen_job else None,
            "acceptance_conditions": conditions,
            "step2_trang": step2,
            "step3_huy": step3,
            "step4_qc": step4,
            "step5_duy": step5,
            "schedule": schedule_record,
            "faults": channel_faults,
        })

    passed_count = sum(1 for c in channel_results if c["status"] == "PASS")
    blocked_count = len(channel_results) - passed_count
    scheduled_count = sum(1 for c in channel_results if c["schedule"] is not None)
    overall_status = "PASS" if passed_count > 0 and blocked_count == 0 else ("PARTIAL_PASS" if passed_count > 0 else "BLOCKED")

    return {
        "status": overall_status,
        "tenant_id": uid,
        "space_id": tenant_ctx["space_id"],
        "scope": resolved_scope,
        "checked_at": now_utc.isoformat(),
        "dry_run": dry_run,
        "step1_sy": step1,
        "channels": channel_results,
        "summary": {
            "total_channels": len(channel_results),
            "passed_channels": passed_count,
            "blocked_channels": blocked_count,
            "scheduled_count": scheduled_count,
        },
    }


def run_all_registered_tenants(
    *,
    dry_run: bool = False,
    target_date: str | None = None,
    probe_media: bool = True,
    allow_safe_sync: bool = True,
) -> dict[str, Any]:
    reports = []
    for scope, _cfg in sorted(sr.registered(w.BRIDGE)):
        try:
            reports.append(
                run_customer_pipeline_prep(
                    scope=scope,
                    dry_run=dry_run,
                    target_date=target_date,
                    probe_media=probe_media,
                    allow_safe_sync=allow_safe_sync,
                )
            )
        except Exception as exc:
            reports.append({
                "status": "BLOCKED",
                "scope": scope,
                "faults": [_route_fault("Sỹ", type(exc).__name__, str(exc))],
            })
    return {
        "checked_at": dt.datetime.now(UTC).isoformat(),
        "dry_run": dry_run,
        "tenant_count": len(reports),
        "passed_tenants": sum(1 for r in reports if r.get("status") == "PASS"),
        "partial_tenants": sum(1 for r in reports if r.get("status") == "PARTIAL_PASS"),
        "blocked_tenants": sum(1 for r in reports if r.get("status") == "BLOCKED"),
        "tenants": reports,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Multi-tenant customer pipeline verification and internal schedule preparation (no YouTube upload/publish)."
    )
    parser.add_argument("--scope", help="Registered 64-hex tenant scope key")
    parser.add_argument("--user-id", help="Tenant userId from active session")
    parser.add_argument("--space-id", help="Tenant spaceId from active session")
    parser.add_argument("--session-json", help="Path to active session JSON payload")
    parser.add_argument("--job-id", help="Optional explicit real job_id to verify")
    parser.add_argument("--date", help="Optional target schedule date YYYY-MM-DD (Asia/Ho_Chi_Minh)")
    parser.add_argument("--all-tenants", action="store_true", help="Evaluate all registered tenants independently")
    parser.add_argument("--dry-run", action="store_true", help="Verify without writing SCHEDULED_PENDING_RELEASE")
    parser.add_argument("--no-sync", action="store_true", help="Do not attempt bounded sync_access refresh")
    args = parser.parse_args(argv)

    if args.all_tenants:
        result = run_all_registered_tenants(
            dry_run=args.dry_run,
            target_date=args.date,
            allow_safe_sync=not args.no_sync,
        )
    else:
        session_payload = None
        if args.session_json:
            session_payload = json.loads(pathlib.Path(args.session_json).read_text(encoding="utf-8"))
        result = run_customer_pipeline_prep(
            scope=args.scope,
            user_id=args.user_id,
            space_id=args.space_id,
            session_payload=session_payload,
            job_id=args.job_id,
            target_date=args.date,
            dry_run=args.dry_run,
            allow_safe_sync=not args.no_sync,
        )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
