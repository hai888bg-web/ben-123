# HT-Group Isolated E2E Test Suite (`tests/htg-e2e/`)

Requirement-driven, opaque-box, strictly isolated Tier 1–4 E2E test suite covering HT-Group 4-bot orchestration (`Sỹ → Trang → Huy → Duy → Sỹ`), event-driven wakeups, restart-safe recovery, direct non-MCP skills, Admin skill protection, post-job `remember` memory boundaries, 1-minute healthchecks, and YouTube publish lock (`HTG_ALLOW_LIVE_YOUTUBE_PUBLISH=0`).

## Quick Start

```bash
cd /Users/minim424gbram/BOT/rakazo

# Harness & isolation self-check
python3 -B tests/htg-e2e/run_e2e.py --self-test

# Full Tier 1-4 run (Python + TypeScript)
python3 -B tests/htg-e2e/run_e2e.py --verbose

# Or via POSIX wrapper
bash tests/htg-e2e/run_e2e.sh --tier 1,2,3,4 --verbose

# TypeScript-only or typecheck
pnpm exec tsrs --noEmit -p tests/htg-e2e/tsconfig.json
pnpm exec vitest run --config tests/htg-e2e/vitest.config.ts
```

## CLI Options (`run_e2e.py`)

- `--tier 1,2,3,4`: Comma-separated subset of tiers to execute (default: `1,2,3,4`).
- `--self-test`: Verify `TempSandbox`, `LivePathCanary`, `MediaFactory` (`ffmpeg` + `PIL`), and toolchain availability without mutating live stores.
- `--only-python` / `--only-ts`: Run only the Python or TypeScript portion of selected tiers.
- `--json-report <path>`: Write structured JSON summary to `<path>` (should be outside repo or in a temp directory).
- `--verbose`: Stream detailed test output.

## Exit Codes

- `0`: All selected Tier 1–4 tests passed AND `LivePathCanary` verified zero unauthorized mutation of live runtime paths.
- `1`: One or more requirement assertions failed.
- `2`: Isolation / `LivePathCanary` violation or runner configuration error.

## Isolation Guarantees

1. **Zero live data mutation**: `TempSandbox` creates isolated `tempfile.TemporaryDirectory()` roots for `HTG_PIPELINE_ROOT`, `HTG_BRIDGE_ROOT`, `HTG_RUNTIME_DIR`, `HTG_SKILL_MANIFEST`, `HTG_SKILL_ARCHIVE`, `DUY_STATE_DIR` (bound before importing `channel_store`), `HTG_WORKER_STATE`, `HTG_WORKER_RUNTIME`, `PRIVATE_SKILLS_DIR`, `DATA_DIR`, and `TMPDIR`, while scrubbing `PG*` / `DATABASE_URL` / `HTG_BRIDGE_REMOTE_URL`.
2. **YouTube publish lock**: `HTG_ALLOW_LIVE_YOUTUBE_PUBLISH=0` is enforced globally across every Python and TypeScript process.
3. **No bytecode pollution**: Runs with `PYTHONDONTWRITEBYTECODE=1` (`python3 -B`).
4. **Fresh synthetic media**: `lib/media_factory.py` synthesizes fresh per-run `ffmpeg` H.264/AAC MP4/WebM + `PIL` 1280×720 JPEG fixtures with unique SHA-256 hashes (never reusing old MP4s).
5. **Pre/Post `LivePathCanary`**: Snapshots live DBs, `htg-bridge`, `duy-channels`, `duy-youtube-publisher/state`, and `private-skills` before and after execution; exits `2` on any unauthorized modification or stray test artifacts.
