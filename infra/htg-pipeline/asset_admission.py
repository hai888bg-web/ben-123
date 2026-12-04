"""Trusted automatic ingest from a tenant's independently verified media inventory.
Agent candidate JSON never grants rights or authorizes reading another tenant's files.
"""
from __future__ import annotations

import os
import pathlib
import re
import shutil
import sys
import tempfile

import asset_warehouse
import workflow as w

EXT_RE = re.compile(r"\.[a-z0-9]{1,10}\Z")


class RightsBlocked(Exception):
    pass


def _directive_text(directive) -> str:
    if isinstance(directive, dict):
        return str(directive.get("text") or "").strip()
    if isinstance(directive, str):
        return directive.strip()
    return ""


def admit(job):
    r = w.state(job)
    p = w.safe_job(job)
    scope = r["scope"]
    tenant = w.ROOT / "tenants" / scope
    candidate = p / "candidate-package.json"
    if not candidate.is_file():
        return False

    registry = tenant / "approved-assets.json"
    rights_path = tenant / "rights-evidence.json"
    store = tenant / "assets"

    package = w.read(candidate)
    if w.policy_revision(job)>=3 and package.get("config_revision")!=3:raise ValueError("WORKFLOW_POLICY_REVISION_MISMATCH")
    from source_policy import validate_sources
    validate_sources(package.get("sources"), revision=package.get("config_revision",2))
    package_hash = w.digest(candidate)
    scripts_dir = str(w.RUNTIME / "scripts")
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    from contract import validate_package

    refs = {s["asset_ref"]: (s["file_sha256"], s["rights_evidence_ref"]) for s in package["sources"]}
    thumb = next(
        x
        for x in package["publish_metadata"]["thumbnail_variants"]
        if x["thumbnail_id"] == package["publish_metadata"]["selected_thumbnail_id"]
    )
    refs[thumb["asset_ref"]] = (thumb["file_sha256"], None)

    admission = {
        "schema_version": "htg.editor-admission.v1",
        "decision": "ALLOW",
        "package_sha256": package_hash,
        **{k: package[k] for k in ("batch_id", "ticket_id", "video_id", "topic_id", "config_revision")},
        "assets": {},
    }

    verified_files: list[tuple[str, pathlib.Path, str, str, str]] = []
    with asset_warehouse.tenant_lock(scope):
        if not registry.is_file() or registry.is_symlink() or registry.stat().st_mode & 0o077:
            raise RightsBlocked("APPROVED_SOURCE_INVENTORY_UNAVAILABLE")
        inv = w.read(registry)
        if inv.get("version") != 1 or inv.get("scope") != scope or not isinstance(inv.get("assets"), dict):
            raise RightsBlocked("SOURCE_INVENTORY_SCOPE_MISMATCH")
        if store.is_symlink() or not store.is_dir():
            raise RightsBlocked("SOURCE_INVENTORY_MISSING")

        if not rights_path.is_file() or rights_path.is_symlink() or rights_path.stat().st_mode & 0o077:
            raise RightsBlocked("RIGHTS_EVIDENCE_UNAVAILABLE")
        try:
            rights_doc = w.read(rights_path)
        except (OSError, ValueError) as exc:
            raise RightsBlocked("RIGHTS_EVIDENCE_UNAVAILABLE") from exc
        if not _directive_text(rights_doc.get("operator_directive")):
            raise RightsBlocked("NO_OPERATOR_DIRECTIVE")
        rights_sources = rights_doc.get("sources")
        if not isinstance(rights_sources, dict):
            raise RightsBlocked("NO_RIGHTS_BASIS")

        store_resolved = store.resolve(strict=True)
        for ref, (expected, evidence) in refs.items():
            if not w.ID.fullmatch(ref):
                raise RightsBlocked("INVALID_ASSET_REF")
            rec = inv["assets"].get(ref)
            if not rec:
                raise RightsBlocked("RIGHTS_OR_HASH_UNVERIFIED")
            if rec.get("asset_state", "ready_for_handoff") != "ready_for_handoff":
                raise RightsBlocked("ASSET_NOT_READY_FOR_HANDOFF")
            if rec.get("media_downloaded") is False:
                raise RightsBlocked("ASSET_NOT_DOWNLOADED")
            if (
                rec.get("rights_verified") is not True
                or rec.get("file_sha256") != expected
                or not rec.get("rights_evidence_ref")
                or (evidence is not None and rec.get("rights_evidence_ref") != evidence)
            ):
                raise RightsBlocked("RIGHTS_OR_HASH_UNVERIFIED")
            rel_path = rec.get("relative_path")
            if not isinstance(rel_path, str) or not rel_path.strip():
                raise RightsBlocked("SOURCE_FILE_HASH_MISMATCH")
            ev_entry = rights_sources.get(rel_path)
            if not isinstance(ev_entry, dict) or not str(ev_entry.get("basis") or "").strip():
                raise RightsBlocked("NO_RIGHTS_BASIS")

            raw = store / rel_path
            if raw.is_symlink():
                raise RightsBlocked("SOURCE_FILE_HASH_MISMATCH")
            try:
                src = raw.resolve(strict=True)
            except OSError as exc:
                raise RightsBlocked("SOURCE_FILE_HASH_MISMATCH") from exc
            if store_resolved not in src.parents or not src.is_file() or w.digest(src) != expected:
                raise RightsBlocked("SOURCE_FILE_HASH_MISMATCH")
            suffix = src.suffix.lower()
            if not EXT_RE.fullmatch(suffix):
                raise RightsBlocked("INVALID_ASSET_EXTENSION")
            name = ref + suffix
            verified_files.append((ref, src, name, rec["rights_evidence_ref"], expected))

    # Use only filenames and rights evidence independently registered by the trusted asset store.
    with tempfile.TemporaryDirectory(prefix=".admit-", dir=p) as tmp:
        assets = pathlib.Path(tmp) / "assets"
        assets.mkdir(mode=0o700)
        for ref, src, name, evidence_ref, expected in verified_files:
            dst = assets / name
            # Same filesystem: a hard link is immutable for the renderer, keeps the tenant store
            # untouched and avoids copying gigabytes per job. Fall back to a copy when linking fails.
            try:
                os.link(src, dst)
            except OSError:
                shutil.copyfile(src, dst)
            dst.chmod(0o600)
            admission["assets"][ref] = {
                "relative_path": name,
                "rights_verified": True,
                "rights_evidence_ref": evidence_ref,
                "file_sha256": expected,
            }
        validate_package(package, admission, package_hash, assets, verify_media=True)
        # Recover partial commit only if exact manifest and files match; never overwrite a committed job.
        if (p / "assets").exists():
            validate_package(package, admission, package_hash, p / "assets", verify_media=True)
        else:
            assets.rename(p / "assets")
        if (p / "production_package.json").exists():
            if w.digest(p / "production_package.json") != package_hash:
                raise RightsBlocked("PACKAGE_CONFLICT")
        else:
            dest = p / ".package-tmp"
            shutil.copyfile(candidate, dest)
            dest.chmod(0o600)
            os.replace(dest, p / "production_package.json")
        asset_warehouse.jsonwrite(p / "admission.json", admission)
    return True
