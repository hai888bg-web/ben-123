"""Isolated HT-Group bridge, tenant warehouse, Duy channel, and job artifact builders."""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import pathlib
import time
import uuid
from typing import Any

from .isolation import TempSandbox
from .media_factory import MediaFactory, sha256_file

LOCAL_TZ = dt.timezone(dt.timedelta(hours=7))


def scope_key(user_id: str, space_id: str) -> str:
    return hashlib.sha256(f"{user_id}|{space_id}".encode("utf-8")).hexdigest()


def write_private_json(path: pathlib.Path, data: Any) -> pathlib.Path:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.chmod(path, 0o600)
    return path


def setup_scope_and_duy(
    sandbox: TempSandbox,
    *,
    user_id: str = "user-admin-1",
    space_id: str = "space-htg-1",
    bot_ids: dict[str, str] | None = None,
    preview_routine_id: str = "routine-preview-1",
    production_routine_id: str = "routine-daily-1",
    daily_limit: int = 1,
    release_times: list[str] | None = None,
    minimum_lead_minutes: int = 30,
    wakeups_enabled: bool = True,
    wakeups_after: float | None = None,
    account_id: str = "yt-1111222233334444",
    channel_id: str = "UC_HTG_TEST_CHANNEL_0001",
) -> dict[str, Any]:
    """Configure isolated scope registry, software/voice grants, and Duy channel schedule."""
    scope = scope_key(user_id, space_id)
    bots = bot_ids or {
        "bot-sy-1": "Sỹ",
        "bot-trang-1": "Trang",
        "bot-huy-1": "Huy",
        "bot-duy-1": "Duy",
    }
    now_s = time.time()
    after_ts = wakeups_after if wakeups_after is not None else now_s - 60.0

    # 1. Scope registry (0o600)
    scope_doc = {
        "version": 1,
        "userId": user_id,
        "spaceId": space_id,
        "bots": bots,
        "wakeups": {
            "enabled": wakeups_enabled,
            "after": after_ts,
            "previewRoutineId": preview_routine_id,
            "productionRoutineId": production_routine_id,
        },
    }
    write_private_json(sandbox.bridge / "scopes" / f"{scope}.json", scope_doc)

    # 2. Tenant software + voice grants (0o600)
    tenant_dir = sandbox.pipeline / "tenants" / scope
    tenant_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    write_private_json(
        tenant_dir / "software-grant.json",
        {
            "version": 1,
            "scope": scope,
            "authorized": True,
            "plan": "enterprise",
            "expires_at": now_s + 86400,
        },
    )
    voice_sample_hash = hashlib.sha256(b"htg-01-test-voice-sample").hexdigest()
    write_private_json(
        tenant_dir / "voice-grant.json",
        {
            "version": 1,
            "scope": scope,
            "authorized": True,
            "profile": "HTG-01",
            "profile_id": "voice-htg-01",
            "provider": "local",
            "approved_sample_sha256": voice_sample_hash,
            "expires_at": now_s + 86400,
        },
    )

    # 3. Duy state (channel_store + tenant_access + sync_access)
    # Default release_times: pick future slot today in VN timezone (+6 hours) so eligible=True
    if release_times is None:
        future_vn = dt.datetime.now(LOCAL_TZ) + dt.timedelta(hours=6)
        if future_vn.date() != dt.datetime.now(LOCAL_TZ).date():
            # Near midnight VN: fallback to 23:55 today and small lead
            release_times = ["23:55"]
            minimum_lead_minutes = 30
        else:
            release_times = [future_vn.strftime("%H:%M")]

    write_private_json(
        sandbox.duy_state / "access.json",
        {
            "version": 1,
            "issued_at": now_s,
            "users": [user_id],
            "software_users": [user_id],
        },
    )
    proof = hashlib.sha256(json.dumps([scope, bots], sort_keys=True).encode("utf-8")).hexdigest()
    write_private_json(
        sandbox.duy_state / "native_software_access.json",
        {
            "version": 1,
            "issued_at": now_s,
            "scopes": {
                scope: {
                    "expires_at": now_s + 85.0,
                    "proof": proof,
                }
            },
        },
    )
    write_private_json(
        sandbox.duy_state / "dispatcher_status.json",
        {"last_poll": now_s, "version": 1, "owner_only": False, "authorized_count": 1},
    )
    user_hash = hashlib.sha256(user_id.encode("utf-8")).hexdigest()
    user_duy_dir = sandbox.duy_state / "employees" / user_hash
    user_duy_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    channel_cfg = {
        "account_id": account_id,
        "channel_id": channel_id,
        "channel_title": "HT-Group Test Channel",
        "label": "HT-Group Test",
        "enabled": True,
        "schedule_configured": True,
        "privacy": "unlisted",
        "audience_confirmed": True,
        "daily_limit": daily_limit,
        "release_times": release_times,
        "minimum_lead_minutes": minimum_lead_minutes,
        "config_revision": 2,
        "oauth_ready": False,
    }
    if daily_limit > 0 and release_times:
        write_private_json(user_duy_dir / "channels" / account_id / "config.json", channel_cfg)
        write_private_json(
            sandbox.root / "duy-channels" / user_hash / "channels.json",
            {
                "version": 1,
                "userId": user_id,
                "channels": [
                    {
                        "id": account_id,
                        "youtubeChannelId": channel_id,
                        "youtubeChannelTitle": "HT-Group Test Channel",
                        "alias": "HT-Group Test",
                        "configRevision": 2,
                        "privacy": "unlisted",
                        "dailyLimit": daily_limit,
                        "releaseTimes": release_times,
                        "madeForKids": False,
                        "audienceConfirmed": True,
                        "minimumLeadMinutes": minimum_lead_minutes,
                        "enabled": True,
                    }
                ],
            },
        )
    # Also write operator-status.json + worker-heartbeat.json for monitor / bridge status
    write_private_json(
        sandbox.pipeline / "worker-heartbeat.json",
        {"at": now_s, "version": sandbox.archive_sha256, "status": "ONLINE", "control_errors": []},
    )
    write_private_json(
        sandbox.pipeline / "operator-status.json",
        {
            "runtime_checked": now_s,
            "runtime": {
                "ffmpeg": True,
                "python_deps": True,
                "asr_model": True,
                "approved_narration_profile": True,
                "skill_verified": True,
            },
        },
    )

    return {
        "user_id": user_id,
        "user_hash": user_hash,
        "user_duy_dir": user_duy_dir,
        "channel_cfg": channel_cfg,
        "space_id": space_id,
        "scope": scope,
        "bots": bots,
        "tenant_dir": tenant_dir,
        "account_id": account_id,
        "channel_id": channel_id,
        "voice_sample_hash": voice_sample_hash,
        "release_times": release_times,
    }


def setup_warehouse_sources(
    sandbox: TempSandbox,
    scope: str,
    *,
    num_cases: int = 1,
    sources_per_case: int = 2,
    source_duration_s: int = 750,
    title_words: str = "Incident Report Patrol Highway 2026",
) -> dict[str, Any]:
    """Generate fresh synthetic source MP4s and populate tenant warehouse catalog/rights."""
    tenant_dir = sandbox.pipeline / "tenants" / scope
    assets_dir = tenant_dir / "assets"
    assets_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    mf = MediaFactory(assets_dir)

    cases: dict[str, Any] = {}
    inv_assets: dict[str, Any] = {}
    rights_sources: dict[str, Any] = {}
    created_cases: list[dict[str, Any]] = []

    for c_idx in range(num_cases):
        case_id = f"case-e2e-{c_idx + 1}-{uuid.uuid4().hex[:8]}"
        case_files: list[dict[str, Any]] = []
        for s_idx in range(sources_per_case):
            asset_ref = f"asset_{c_idx + 1}_{s_idx + 1}_{uuid.uuid4().hex[:8]}"
            source_id = f"src_{c_idx + 1}_{s_idx + 1}"
            fname = f"{asset_ref}.mp4"
            meta = mf.create_source_mp4(
                fname,
                duration_seconds=source_duration_s,
                freq=440 + (c_idx * 40) + (s_idx * 30),
            )
            ev_ref = "rights-evidence.json"
            prov_url = f"https://records.example.invalid/{case_id}/{source_id}"
            case_files.append(
                {
                    "asset_ref": asset_ref,
                    "source_id": source_id,
                    "sha256": meta["sha256"],
                    "relative_path": fname,
                    "duration_seconds": round(meta["duration_seconds"], 3),
                    "asset_state": "ready_for_handoff",
                    "rights_evidence_ref": ev_ref,
                    "provenance_page": prov_url,
                    "agency": "Metro Police Records",
                    "origin_url": prov_url,
                }
            )
            inv_assets[asset_ref] = {
                "asset_state": "ready_for_handoff",
                "rights_verified": True,
                "media_downloaded": True,
                "integrity_verified": True,
                "file_sha256": meta["sha256"],
                "relative_path": fname,
                "rights_evidence_ref": ev_ref,
            }
            rights_sources[fname] = {
                "basis": f"Verified public records release for {title_words}",
                "evidence_ref": ev_ref,
                "verified_at": dt.datetime.now(dt.timezone.utc).isoformat(),
            }
        cases[case_id] = {
            "agency": "Metro Police Records",
            "incident": f"Verified highway patrol public records incident ({case_id})",
            "files": case_files,
        }
        created_cases.append({"case_id": case_id, "files": case_files})

    write_private_json(tenant_dir / "source-catalog.json", {"version": 1, "cases": cases})
    write_private_json(
        tenant_dir / "approved-assets.json",
        {"version": 1, "scope": scope, "assets": inv_assets},
    )
    write_private_json(
        tenant_dir / "rights-evidence.json",
        {
            "version": 1,
            "operator_directive": "Approved bodycam public records compilation with factual commentary.",
            "sources": rights_sources,
        },
    )
    return {"cases": created_cases, "assets_dir": assets_dir, "media_factory": mf}


def build_candidate_package_request(
    case_id: str,
    *,
    title: str = "Highway Patrol Incident Report 2026 Review",
    anchor_seconds: float = 5.0,
) -> dict[str, Any]:
    return {
        "schema_version": "htg.package-request.v1",
        "case_id": case_id,
        "titles": [
            title,
            "Highway Patrol Stop Footage Analysis 2026",
            "Patrol Highway Incident Timeline Breakdown",
            "Officer Highway Traffic Stop Public Record",
            "Verified Highway Incident Dispatch Review",
        ],
        "selected_title": title,
        "description": "Factual review of verified public bodycam records with neutral commentary.",
        "tags": ["bodycam", "patrol", "public record"],
        "hashtags": ["#bodycam", "#publicrecord"],
        "opener": {"file_index": 0, "anchor_seconds": anchor_seconds},
    }


def synthesize_analysis_and_render(
    sandbox: TempSandbox,
    job_id: str,
    voice_sample_hash: str,
    *,
    attempt: int = 0,
    total_duration_s: int = 1260,
    wrong_size: bool = False,
    silent_audio: bool = False,
) -> dict[str, Any]:
    """Create valid analysis_manifest, edit_plan, rendered final-0.mp4, edit_manifest, and render-receipt."""
    job_dir = sandbox.pipeline / "jobs" / job_id
    pkg = json.loads((job_dir / "production_package.json").read_text(encoding="utf-8"))
    pkg_sha = sha256_file(job_dir / "production_package.json")
    sources = pkg["sources"]

    # 1. Analysis directory
    analysis_dir = job_dir / f"analysis-{attempt}"
    analysis_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    manifest_sources_entry: list[dict[str, Any]] = []
    timeline: list[dict[str, Any]] = []
    manifest_sources_meta: dict[str, Any] = {}

    out_cursor = 0.0
    commentary_items: list[dict[str, Any]] = []

    for idx, src in enumerate(sources):
        sid = src["source_id"]
        src_dir = analysis_dir / sid
        src_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        dur = float(src["duration_seconds"])
        # Keep 300s per source (40% of 750s: within 20%-40% rev2 contract) in two <=150s slices
        seg1_s, seg1_e = 0.0, 150.0
        seg2_s, seg2_e = 170.0, 320.0
        retained = (seg1_e - seg1_s) + (seg2_e - seg2_s)  # 300.0s

        transcript_rows = [
            {
                "start": 0.0,
                "end": 12.0,
                "text": "Highway Patrol Incident Report 2026 Review patrol stop on interstate route.",
            },
            {
                "start": 122.0,
                "end": 135.0,
                "text": "Officer verifies registration, roadside inspection, and dispatch timeline records.",
            },
            {
                "start": 170.0,
                "end": 195.0,
                "text": "Driver cooperates during standard roadside review and safety inspection.",
            },
        ]
        silences = [{"start": 60.0, "end": 61.5}, {"start": 180.0, "end": 181.5}]
        ocr_rows = [{"at": 5.0, "texts": ["METRO PATROL UNIT 2026 HIGHWAY INCIDENT"]}]
        meta_doc = {"source_id": sid, "duration_s": dur}

        p_meta = write_private_json(src_dir / "metadata.json", meta_doc)
        p_tr = write_private_json(src_dir / "transcript.json", transcript_rows)
        p_sil = write_private_json(src_dir / "silences.json", silences)
        p_ocr = write_private_json(src_dir / "factcheck_ocr.json", ocr_rows)

        manifest_sources_entry.append(
            {
                "source_id": sid,
                "duration_seconds": dur,
                "files": {
                    "metadata.json": sha256_file(p_meta),
                    "transcript.json": sha256_file(p_tr),
                    "silences.json": sha256_file(p_sil),
                    "factcheck_ocr.json": sha256_file(p_ocr),
                },
            }
        )

        # Build timeline rows (source + commentary with bed)
        r1_out_start = out_cursor
        out_cursor += seg1_e - seg1_s
        r2_out_start = out_cursor
        out_cursor += seg2_e - seg2_s

        timeline.append(
            {
                "id": f"src-{idx}-1",
                "type": "source",
                "source_id": sid,
                "start": seg1_s,
                "end": seg1_e,
                "output_start_seconds": r1_out_start,
            }
        )
        timeline.append(
            {
                "id": f"src-{idx}-2",
                "type": "source",
                "source_id": sid,
                "start": seg2_s,
                "end": seg2_e,
                "output_start_seconds": r2_out_start,
            }
        )
        c_text = (
            "In this verified Highway Patrol Incident Report 2026 Review segment, the officer "
            "conducts a standard roadside review and confirms dispatch records."
        )
        c_row = {
            "id": f"comm-{idx}-1",
            "type": "commentary",
            "source_id": sid,
            "text": c_text,
            "bed": {"source_id": sid, "start": 340.0, "end": 640.0},
            "evidence_refs": [f"transcript:{sid}@0", f"ocr:{sid}@0"],
        }
        timeline.append(c_row)
        commentary_items.append({"id": c_row["id"], "source_id": sid, "text": c_text})
        manifest_sources_meta[sid] = {
            "source_id": sid,
            "asset_ref": src["asset_ref"],
            "source_duration_seconds": dur,
            "file_sha256": src["file_sha256"],
            "retained_seconds": retained,
            "ranges": [
                {"start": seg1_s, "end": seg1_e, "output_start_seconds": r1_out_start},
                {"start": seg2_s, "end": seg2_e, "output_start_seconds": r2_out_start},
            ],
        }

    analysis_manifest_path = write_private_json(
        analysis_dir / "analysis_manifest.json",
        {
            "schema_version": "htg.analysis-manifest.v1",
            "job_id": job_id,
            "package_sha256": pkg_sha,
            "sources": manifest_sources_entry,
        },
    )
    write_private_json(
        job_dir / "analysis-receipt.json",
        {
            "directory": analysis_dir.name,
            "manifest_sha256": sha256_file(analysis_manifest_path),
        },
    )

    # 2. Edit plan
    edit_plan = {
        "schema_version": "htg.edit-plan.v3",
        "job_id": job_id,
        "timeline": timeline,
        "factcheck_reviews": [
            {
                "source_id": src["source_id"],
                "visual_reviewed": True,
                "evidence_refs": [
                    f"transcript:{src['source_id']}@0",
                    f"ocr:{src['source_id']}@0",
                ],
            }
            for src in sources
        ],
        "outro_card": {"duration": 15.0, "text": "End of public record review."},
    }
    write_private_json(job_dir / "edit_plan.json", edit_plan)

    # 3. Synthesize fresh rendered MP4 (opener frame matches source[0] at anchor)
    opener_asset_rel = pkg["sources"][0]["asset_ref"]
    # Find opener file in job assets
    opener_files = list((job_dir / "assets").glob(f"{opener_asset_rel}.*"))
    opener_path = opener_files[0] if opener_files else next((job_dir / "assets").glob("*.mp4"))

    final_mp4 = job_dir / f"final-{attempt}.mp4"
    mf = MediaFactory(job_dir)
    rendered_meta = mf.create_rendered_mp4_from_opener(
        opener_path,
        final_mp4,
        total_seconds=total_duration_s,
        width=1280 if wrong_size else 1920,
        height=720 if wrong_size else 1080,
        silent=silent_audio,
    )

    render_dir = job_dir / f"render-{attempt}"
    render_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    edit_manifest_path = write_private_json(
        render_dir / "edit_manifest.json",
        {
            "schema_version": "htg.edit-manifest.v1",
            "status": "AWAITING_QC",
            "worker_mode": True,
            "qc": {"frames": []},
            "artifact": {
                "path": final_mp4.name,
                "sha256": rendered_meta["sha256"],
                "bytes": rendered_meta["bytes"],
                "duration_seconds": rendered_meta["duration_seconds"],
            },
            "voice": {
                "provider": "local",
                "engine": "qwen3-tts",
                "profile_name": "HTG-01",
                "profile_id": "voice-htg-01",
                "samples_sha256": voice_sample_hash,
            },
            "sources": list(manifest_sources_meta.values()),
            "commentary": commentary_items,
        },
    )
    render_receipt_path = write_private_json(
        job_dir / "render-receipt.json",
        {
            "video": final_mp4.name,
            "manifest": str(edit_manifest_path.relative_to(job_dir)),
            "manifest_sha256": sha256_file(edit_manifest_path),
            "sha256": rendered_meta["sha256"],
            "bytes": rendered_meta["bytes"],
            "worker_mode": True,
        },
    )

    return {
        "final_mp4": final_mp4,
        "rendered_meta": rendered_meta,
        "edit_manifest": edit_manifest_path,
        "render_receipt": render_receipt_path,
    }


def synthesize_analysis_and_plan_only(
    sandbox: TempSandbox,
    job_id: str,
    *,
    attempt: int = 0,
) -> dict[str, Any]:
    """Create analysis_manifest + analysis-receipt + edit_plan without pre-creating final-*.mp4."""
    job_dir = sandbox.pipeline / "jobs" / job_id
    pkg = json.loads((job_dir / "production_package.json").read_text(encoding="utf-8"))
    pkg_sha = sha256_file(job_dir / "production_package.json")
    sources = pkg["sources"]

    analysis_dir = job_dir / f"analysis-{attempt}"
    analysis_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    manifest_sources_entry: list[dict[str, Any]] = []
    timeline: list[dict[str, Any]] = []
    manifest_sources_meta: dict[str, Any] = {}
    commentary_items: list[dict[str, Any]] = []
    out_cursor = 0.0

    for idx, src in enumerate(sources):
        sid = src["source_id"]
        src_dir = analysis_dir / sid
        src_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        dur = float(src["duration_seconds"])
        seg1_s, seg1_e = 0.0, 150.0
        seg2_s, seg2_e = 170.0, 320.0
        retained = (seg1_e - seg1_s) + (seg2_e - seg2_s)

        transcript_rows = [
            {
                "start": 0.0,
                "end": 12.0,
                "text": "Highway Patrol Incident Report 2026 Review patrol stop on interstate route.",
            },
            {
                "start": 122.0,
                "end": 135.0,
                "text": "Officer verifies registration, roadside inspection, and dispatch timeline records.",
            },
            {
                "start": 170.0,
                "end": 195.0,
                "text": "Driver cooperates during standard roadside review and safety inspection.",
            },
        ]
        silences = [{"start": 60.0, "end": 61.5}, {"start": 180.0, "end": 181.5}]
        ocr_rows = [{"at": 5.0, "texts": ["METRO PATROL UNIT 2026 HIGHWAY INCIDENT"]}]
        p_meta = write_private_json(src_dir / "metadata.json", {"source_id": sid, "duration_s": dur})
        p_tr = write_private_json(src_dir / "transcript.json", transcript_rows)
        p_sil = write_private_json(src_dir / "silences.json", silences)
        p_ocr = write_private_json(src_dir / "factcheck_ocr.json", ocr_rows)

        manifest_sources_entry.append(
            {
                "source_id": sid,
                "duration_seconds": dur,
                "files": {
                    "metadata.json": sha256_file(p_meta),
                    "transcript.json": sha256_file(p_tr),
                    "silences.json": sha256_file(p_sil),
                    "factcheck_ocr.json": sha256_file(p_ocr),
                },
            }
        )
        r1_out_start = out_cursor
        out_cursor += seg1_e - seg1_s
        r2_out_start = out_cursor
        out_cursor += seg2_e - seg2_s
        timeline.extend(
            [
                {
                    "id": f"src-{idx}-1",
                    "type": "source",
                    "source_id": sid,
                    "start": seg1_s,
                    "end": seg1_e,
                    "output_start_seconds": r1_out_start,
                },
                {
                    "id": f"src-{idx}-2",
                    "type": "source",
                    "source_id": sid,
                    "start": seg2_s,
                    "end": seg2_e,
                    "output_start_seconds": r2_out_start,
                },
            ]
        )
        c_text = (
            "In this verified Highway Patrol Incident Report 2026 Review segment, the officer "
            "conducts a standard roadside review and confirms dispatch records."
        )
        c_row = {
            "id": f"comm-{idx}-1",
            "type": "commentary",
            "source_id": sid,
            "text": c_text,
            "bed": {"source_id": sid, "start": 340.0, "end": 640.0},
            "evidence_refs": [f"transcript:{sid}@0", f"ocr:{sid}@0"],
        }
        timeline.append(c_row)
        commentary_items.append({"id": c_row["id"], "source_id": sid, "text": c_text})
        manifest_sources_meta[sid] = {
            "source_id": sid,
            "asset_ref": src["asset_ref"],
            "source_duration_seconds": dur,
            "file_sha256": src["file_sha256"],
            "retained_seconds": retained,
            "ranges": [
                {"start": seg1_s, "end": seg1_e, "output_start_seconds": r1_out_start},
                {"start": seg2_s, "end": seg2_e, "output_start_seconds": r2_out_start},
            ],
        }

    analysis_manifest_path = write_private_json(
        analysis_dir / "analysis_manifest.json",
        {
            "schema_version": "htg.analysis-manifest.v1",
            "job_id": job_id,
            "package_sha256": pkg_sha,
            "sources": manifest_sources_entry,
        },
    )
    write_private_json(
        job_dir / "analysis-receipt.json",
        {"directory": analysis_dir.name, "manifest_sha256": sha256_file(analysis_manifest_path)},
    )
    write_private_json(
        job_dir / "edit_plan.json",
        {
            "schema_version": "htg.edit-plan.v3",
            "job_id": job_id,
            "timeline": timeline,
            "factcheck_reviews": [
                {
                    "source_id": src["source_id"],
                    "visual_reviewed": True,
                    "evidence_refs": [
                        f"transcript:{src['source_id']}@0",
                        f"ocr:{src['source_id']}@0",
                    ],
                }
                for src in sources
            ],
            "outro_card": {"duration": 15.0, "text": "End of public record review."},
        },
    )
    return {"sources_meta": list(manifest_sources_meta.values()), "commentary": commentary_items}


def write_render_outputs(
    sandbox: TempSandbox,
    job_id: str,
    voice_sample_hash: str,
    out_mp4: pathlib.Path,
    work_dir: pathlib.Path,
    sources_meta: list[dict[str, Any]],
    commentary_items: list[dict[str, Any]],
    total_duration_s: int = 1260,
) -> dict[str, Any]:
    """Produce final-<attempt>.mp4 and render-<attempt>/edit_manifest.json for remote_dispatch mock."""
    job_dir = sandbox.pipeline / "jobs" / job_id
    pkg = json.loads((job_dir / "production_package.json").read_text(encoding="utf-8"))
    opener_asset_rel = pkg["sources"][0]["asset_ref"]
    opener_files = list((job_dir / "assets").glob(f"{opener_asset_rel}.*"))
    opener_path = opener_files[0] if opener_files else next((job_dir / "assets").glob("*.mp4"))

    mf = MediaFactory(job_dir)
    rendered_meta = mf.create_rendered_mp4_from_opener(
        opener_path, out_mp4, total_seconds=total_duration_s
    )
    work_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    write_private_json(
        work_dir / "edit_manifest.json",
        {
            "schema_version": "htg.edit-manifest.v1",
            "status": "AWAITING_QC",
            "worker_mode": True,
            "qc": {"frames": []},
            "artifact": {
                "path": out_mp4.name,
                "sha256": rendered_meta["sha256"],
                "bytes": rendered_meta["bytes"],
                "duration_seconds": rendered_meta["duration_seconds"],
            },
            "voice": {
                "provider": "local",
                "engine": "qwen3-tts",
                "profile_name": "HTG-01",
                "profile_id": "voice-htg-01",
                "samples_sha256": voice_sample_hash,
            },
            "sources": sources_meta,
            "commentary": commentary_items,
        },
    )
    return rendered_meta
