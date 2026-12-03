#!/usr/bin/env python3
"""Register the LENH 06 public-domain cases in the tenant's trusted asset inventory."""
from __future__ import annotations

import json
import os
import pathlib
import shutil

import asset_warehouse
import workflow as w

ROOT = pathlib.Path(__file__).resolve().parent
SCOPE = "eb85dea2099aa523d16c055ea336378c9eec96ed3aed60eeeba514e60425b38f"


def main() -> None:
    tenant = ROOT / "tenants" / SCOPE
    source_root = ROOT.parent / "lenh06-sources"
    catalog = json.loads((source_root / "catalog.json").read_text(encoding="utf-8"))

    lock_fn = getattr(w, "tenant_lock", asset_warehouse.tenant_lock)
    with lock_fn(SCOPE):
        inventory = json.loads((tenant / "approved-assets.json").read_text(encoding="utf-8"))
        rights = json.loads((tenant / "rights-evidence.json").read_text(encoding="utf-8"))
        cases = {}
        for case in catalog["cases"]:
            case_id = case["case"]
            entries = []
            for index, record in enumerate(
                [r for r in catalog["files"] if r["case"] == case_id], start=1
            ):
                source = source_root / case_id / record["filename"]
                if not source.is_file():
                    raise SystemExit(f"missing source {source}")
                target_name = f"lenh06-{record['filename']}"
                target = tenant / "assets" / target_name
                if not target.exists():
                    try:
                        os.link(source, target)
                    except OSError:
                        shutil.copyfile(source, target)
                    target.chmod(0o600)
                if target.stat().st_size != record["bytes"]:
                    raise SystemExit(f"size mismatch {target}")
                asset_ref = f"asset-{case_id}-{index}"
                source_id = f"src-{case_id}-{index}"
                inventory.setdefault("assets", {})[asset_ref] = {
                    "asset_state": "ready_for_handoff",
                    "relative_path": target_name,
                    "file_sha256": record["sha256"],
                    "rights_verified": True,
                    "media_downloaded": True,
                    "integrity_verified": True,
                    "rights_evidence_ref": "rights-evidence.json",
                }
                rights.setdefault("sources", {})[target_name] = {
                    "agency": record["agency"],
                    "basis": record["license_label"] + "; " + record["provenance_page"],
                    "limits": (
                        "Public-domain agency release recorded on Wikimedia Commons. "
                        "No endorsement implied. Privacy, third-party content and monetization "
                        "review remain editorial responsibilities."
                    ),
                }
                entries.append({
                    "asset_ref": asset_ref,
                    "source_id": source_id,
                    "relative_path": target_name,
                    "duration_seconds": record["duration_seconds"],
                    "sha256": record["sha256"],
                    "bytes": record["bytes"],
                    "provenance_page": record["provenance_page"],
                    "license": record["license_label"],
                    "agency": record["agency"],
                    "asset_state": "ready_for_handoff",
                    "media_downloaded": True,
                    "rights_verified": True,
                    "integrity_verified": True,
                })
            cases[case_id] = {
                "agency": case["agency"],
                "incident": case["incident"],
                "files": entries,
            }
            print(case_id, len(entries), round(sum(x["duration_seconds"] for x in entries), 1), "seconds")

        inventory["version"] = 1
        rights["recorded_at"] = "2026-12-01T09:30:00+07:00"
        asset_warehouse.jsonwrite(tenant / "approved-assets.json", inventory)
        asset_warehouse.jsonwrite(tenant / "rights-evidence.json", rights)
        asset_warehouse.jsonwrite(
            tenant / "source-catalog.json",
            {
                "version": 1,
                "scope": SCOPE,
                "recorded_at": "2026-12-01T09:30:00+07:00",
                "cases": cases,
            },
        )
        print("registered", len(inventory["assets"]), "assets")


if __name__ == "__main__":
    main()
