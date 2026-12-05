#!/usr/bin/env python3
"""Unified isolated Tier 1-4 E2E runner for HT-Group 4-bot orchestration."""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from typing import Any

HERE = pathlib.Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from lib.isolation import LivePathCanary, TempSandbox  # noqa: E402
from lib.media_factory import MediaFactory  # noqa: E402

PY_TIER_FILES = {
    1: HERE / "py" / "test_tier1_features.py",
    2: HERE / "py" / "test_tier2_boundaries.py",
    3: HERE / "py" / "test_tier3_cross_feature.py",
    4: HERE / "py" / "test_tier4_scenarios.py",
}

TS_TIER_FILES = {
    1: HERE / "ts" / "tier1_features.test.ts",
    2: HERE / "ts" / "tier2_boundaries.test.ts",
    3: HERE / "ts" / "tier3_cross_feature.test.ts",
    4: HERE / "ts" / "tier4_scenarios.test.ts",
}


def _parse_tiers(raw: str) -> list[int]:
    tiers: list[int] = []
    for part in raw.split(","):
        s = part.strip()
        if not s:
            continue
        if s not in ("1", "2", "3", "4"):
            raise ValueError(f"Invalid tier {s!r}; expected comma-separated values from 1..4")
        t = int(s)
        if t not in tiers:
            tiers.append(t)
    if not tiers:
        raise ValueError("No tiers selected")
    return tiers


def run_self_test(verbose: bool = False) -> int:
    print("[self-test] Checking toolchain availability and sandbox isolation...")
    required_bins = ("ffmpeg", "ffprobe", "node", "pnpm")
    for b in required_bins:
        if not shutil.which(b):
            print(f"[self-test] ERROR: missing required binary: {b}", file=sys.stderr)
            return 2

    canary = LivePathCanary()
    canary.start()

    with TempSandbox("self-test") as sb:
        if os.environ.get("HTG_ALLOW_LIVE_YOUTUBE_PUBLISH") != "0":
            print("[self-test] ERROR: HTG_ALLOW_LIVE_YOUTUBE_PUBLISH != 0", file=sys.stderr)
            return 2
        if os.environ.get("PYTHONDONTWRITEBYTECODE") != "1":
            print("[self-test] ERROR: PYTHONDONTWRITEBYTECODE != 1", file=sys.stderr)
            return 2
        if os.environ.get("DATABASE_URL") or os.environ.get("PGHOST"):
            print("[self-test] ERROR: PG/DATABASE_URL env not scrubbed", file=sys.stderr)
            return 2

        mods = sb.bind_modules()
        if not mods["workflow"].skill_verified():
            print("[self-test] ERROR: sandbox skill_verified() returned False", file=sys.stderr)
            return 2
        if mods["publisher_bridge"].live_publish_stage_enabled():
            print("[self-test] ERROR: live_publish_stage_enabled() is True", file=sys.stderr)
            return 2
        if pathlib.Path(mods["channel_store"].STATE).resolve() != sb.duy_state.resolve():
            print("[self-test] ERROR: channel_store.STATE not bound to sandbox", file=sys.stderr)
            return 2

        mf = MediaFactory(sb.root / "self-media")
        clip = mf.create_source_mp4("self.mp4", duration_seconds=5)
        thumb = mf.create_thumbnail_jpg(clip["path"], 1.0, sb.root / "self-media" / "thumb.jpg")
        if clip["bytes"] <= 0 or thumb["bytes"] <= 0:
            print("[self-test] ERROR: MediaFactory failed to synthesize clip/thumb", file=sys.stderr)
            return 2

        # Verify LivePathCanary detects unauthorized file mutation AND UUID/htg-* prefix-dir leaks
        canary_target = sb.root / "canary_probe.txt"
        canary_target.write_text("before", encoding="utf-8")
        canary_prefix_dir = sb.root / "canary_prefix_dir"
        canary_prefix_dir.mkdir(parents=True, mode=0o700)
        probe_canary = LivePathCanary(extra_files=[canary_target], prefix_dirs=[canary_prefix_dir])
        probe_canary.start()
        canary_target.write_text("after-mutation", encoding="utf-8")
        (canary_prefix_dir / "11111111-2222-4333-8444-555555555555.json").write_text("{}", encoding="utf-8")
        (canary_prefix_dir / f"htg-{'a' * 32}").mkdir(mode=0o700)
        detected = probe_canary.verify()
        if len(detected) < 3:
            print(f"[self-test] ERROR: LivePathCanary failed to detect file/UUID/htg-* leaks: {detected}", file=sys.stderr)
            return 2

        if verbose:
            print(f"[self-test] Sandbox root={sb.root}, clip_sha={clip['sha256'][:12]}, canary_detected={len(detected)}")

    violations = canary.verify()
    if violations:
        print("[self-test] CANARY VIOLATION:", file=sys.stderr)
        for v in violations:
            print(f"  - {v}", file=sys.stderr)
        return 2

    print("[self-test] PASS: isolation, MediaFactory, skill manifest, and LivePathCanary verified CLEAN.")
    return 0


def run_python_tier(tier: int, verbose: bool) -> dict[str, Any]:
    test_file = PY_TIER_FILES[tier]
    started = time.monotonic()
    loader = unittest.TestLoader()
    suite = loader.discover(
        start_dir=str(test_file.parent),
        pattern=test_file.name,
        top_level_dir=str(test_file.parent),
    )
    verbosity = 2 if verbose else 1
    runner = unittest.TextTestRunner(stream=sys.stdout, verbosity=verbosity)
    result = runner.run(suite)
    duration = round(time.monotonic() - started, 2)
    failed = len(result.failures) + len(result.errors)
    passed = max(0, result.testsRun - failed - len(result.skipped))
    return {
        "tier": tier,
        "suite": "python",
        "file": str(test_file.relative_to(REPO_ROOT)),
        "total": result.testsRun,
        "passed": passed,
        "failed": len(result.failures),
        "errors": len(result.errors),
        "skipped": len(result.skipped),
        "duration_s": duration,
        "ok": result.wasSuccessful(),
    }


def run_ts_tier(tier: int, verbose: bool) -> dict[str, Any]:
    test_file = TS_TIER_FILES[tier]
    rel = str(test_file.relative_to(HERE))
    started = time.monotonic()

    env = dict(os.environ)
    env["HTG_ALLOW_LIVE_YOUTUBE_PUBLISH"] = "0"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    for k in ("DATABASE_URL", "DATABASE_MIGRATION_URL", "REALTIME_DATABASE_URL", "VERIFY_DATABASE", "VERIFY_PROVIDERS"):
        env.pop(k, None)

    with tempfile.TemporaryDirectory(prefix=f"htg-e2e-ts-tier{tier}-") as td:
        report_path = pathlib.Path(td) / "vitest.json"
        cmd = [
            "pnpm",
            "exec",
            "vitest",
            "run",
            "--config",
            "tests/htg-e2e/vitest.config.ts",
            rel,
            "--reporter=default",
            "--reporter=json",
            f"--outputFile={report_path}",
        ]
        proc = subprocess.run(
            cmd,
            cwd=str(REPO_ROOT),
            env=env,
            capture_output=not verbose,
            text=True,
            timeout=180,
        )
        duration = round(time.monotonic() - started, 2)
        total = passed = failed = skipped = 0
        if report_path.is_file():
            data = json.loads(report_path.read_text(encoding="utf-8"))
            total = int(data.get("numTotalTests", 0))
            passed = int(data.get("numPassedTests", 0))
            failed = int(data.get("numFailedTests", 0))
            skipped = int(data.get("numPendingTests", 0)) + int(data.get("numSkippedTests", 0))
        elif proc.returncode != 0:
            failed = 1
            total = 1
            if not verbose:
                print(proc.stdout)
                print(proc.stderr, file=sys.stderr)

    return {
        "tier": tier,
        "suite": "typescript",
        "file": str(test_file.relative_to(REPO_ROOT)),
        "total": total,
        "passed": passed,
        "failed": failed,
        "errors": 0,
        "skipped": skipped,
        "duration_s": duration,
        "ok": proc.returncode == 0 and failed == 0,
    }


def main() -> int:
    os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
    os.environ["HTG_ALLOW_LIVE_YOUTUBE_PUBLISH"] = "0"

    parser = argparse.ArgumentParser(description="HT-Group Isolated E2E Test Runner (Tiers 1-4)")
    parser.add_argument("--tier", default="1,2,3,4", help="Comma-separated tiers (1,2,3,4)")
    parser.add_argument("--self-test", action="store_true", help="Run harness & isolation self-check only")
    parser.add_argument("--only-python", action="store_true", help="Run Python suites only")
    parser.add_argument("--only-ts", action="store_true", help="Run TypeScript suites only")
    parser.add_argument("--json-report", type=pathlib.Path, default=None, help="Write JSON report to path")
    parser.add_argument("--verbose", action="store_true", help="Verbose output")
    args = parser.parse_args()

    if args.only_python and args.only_ts:
        print("ERROR: --only-python and --only-ts are mutually exclusive", file=sys.stderr)
        return 2

    if args.self_test:
        return run_self_test(verbose=args.verbose)

    try:
        tiers = _parse_tiers(args.tier)
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    canary = LivePathCanary()
    canary.start()
    started_all = time.monotonic()
    results: list[dict[str, Any]] = []

    for tier in tiers:
        if not args.only_ts:
            print(f"\n=== Tier {tier} (Python) ===")
            results.append(run_python_tier(tier, verbose=args.verbose))
        if not args.only_python:
            print(f"\n=== Tier {tier} (TypeScript) ===")
            results.append(run_ts_tier(tier, verbose=args.verbose))

    violations = canary.verify()
    total_duration = round(time.monotonic() - started_all, 2)

    total_cases = sum(r["total"] for r in results)
    total_passed = sum(r["passed"] for r in results)
    total_failed = sum(r["failed"] + r["errors"] for r in results)

    print("\n================ HTG E2E SUMMARY ================")
    for r in results:
        status = "PASS" if r["ok"] else "FAIL"
        print(
            f"Tier {r['tier']} [{r['suite']:10s}] {status:4s} | "
            f"passed={r['passed']}/{r['total']} failed={r['failed']} errors={r['errors']} ({r['duration_s']}s)"
        )
    print(f"TOTAL: passed={total_passed}/{total_cases} failed={total_failed} duration={total_duration}s")
    print(f"CANARY: {'CLEAN' if not violations else f'VIOLATION ({len(violations)})'}")
    if violations:
        for v in violations:
            print(f"  - {v}", file=sys.stderr)

    summary = {
        "ok": len(violations) == 0 and total_failed == 0 and all(r["ok"] for r in results),
        "canary_clean": len(violations) == 0,
        "canary_violations": violations,
        "total": total_cases,
        "passed": total_passed,
        "failed": total_failed,
        "duration_s": total_duration,
        "tiers": results,
    }
    if args.json_report:
        args.json_report.parent.mkdir(parents=True, exist_ok=True)
        args.json_report.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")

    if violations:
        return 2
    return 0 if summary["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
