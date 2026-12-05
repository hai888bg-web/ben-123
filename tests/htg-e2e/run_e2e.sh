#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PYTHONDONTWRITEBYTECODE=1
export HTG_ALLOW_LIVE_YOUTUBE_PUBLISH=0

exec python3 -B "${SCRIPT_DIR}/run_e2e.py" "$@"
