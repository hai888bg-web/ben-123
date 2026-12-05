"""Strict temporary sandbox isolation and live-path canary guards."""
from __future__ import annotations

import hashlib
import importlib
import json
import os
import pathlib
import re
import shutil
import sqlite3
import sys
import tempfile
import zipfile
from typing import Any

REPO_ROOT = pathlib.Path(__file__).resolve().parents[3]
PIPELINE_SRC = REPO_ROOT / "infra" / "htg-pipeline"
WORKER_SRC = REPO_ROOT / "tools" / "htg-worker"
DUY_SRC = REPO_ROOT / "data" / "operator" / "duy-youtube-publisher"
KIRI_RUNTIME_SCRIPTS = pathlib.Path(
    "/Volumes/KIRI_DATA/.rakazo/data/operator/htg-pipeline-v3-20261130/runtime/scripts"
)

SCRUB_ENV_KEYS = (
    "PGHOST",
    "PGPORT",
    "PGUSER",
    "PGDATABASE",
    "PGPASSWORD",
    "DATABASE_URL",
    "DATABASE_MIGRATION_URL",
    "REALTIME_DATABASE_URL",
    "DUY_DATABASE_URL",
    "HTG_BRIDGE_REMOTE_URL",
    "HTG_BRIDGE_REMOTE_TOKEN",
    "HTG_DOCKER_PREFIX",
    "HTG_ADMIN_URL",
    "HTG_EMPLOYEE_URL",
    "HTG_MONITOR_SPACE_ID",
    "HTG_MONITOR_BOT_1",
    "HTG_MONITOR_BOT_2",
    "HTG_MONITOR_BOT_3",
    "HTG_MONITOR_BOT_4",
    "HTG_WORKER_DISPATCH_DIR",
    "HTG_REQUIRE_LOCAL_RENDER_DEPS",
    "HTG_STACK_DIR",
    "HTG_RAKAZO_WORKER_HEALTH",
    "HTG_NARRATION_URL",
    "HTG_CRAWLER_URL",
    "RAKAZO_ADMIN_EMAILS",
    "DUY_PUBLIC_ORIGINS",
)

JOBS_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  slot TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('preview','production')),
  version TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  retry_stage TEXT,
  wake_at REAL,
  heartbeat REAL,
  deadline REAL,
  created REAL NOT NULL,
  updated REAL NOT NULL,
  UNIQUE(scope, slot, mode)
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job TEXT NOT NULL,
  at REAL NOT NULL,
  old_state TEXT,
  new_state TEXT NOT NULL,
  reason TEXT,
  artifact_sha256 TEXT
);
"""


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class TempSandbox:
    """Ephemeral isolated filesystem + environment sandbox for HT-Group tests."""

    def __init__(self, name: str = "htg-e2e") -> None:
        self.name = name
        self._tmp: tempfile.TemporaryDirectory[str] | None = None
        self.root: pathlib.Path = pathlib.Path()
        self.pipeline: pathlib.Path = pathlib.Path()
        self.bridge: pathlib.Path = pathlib.Path()
        self.runtime: pathlib.Path = pathlib.Path()
        self.duy_state: pathlib.Path = pathlib.Path()
        self.worker_state: pathlib.Path = pathlib.Path()
        self.worker_runtime: pathlib.Path = pathlib.Path()
        self.private_skills: pathlib.Path = pathlib.Path()
        self.data_dir: pathlib.Path = pathlib.Path()
        self.tmp_dir: pathlib.Path = pathlib.Path()
        self.monitor_out: pathlib.Path = pathlib.Path()
        self.manifest_path: pathlib.Path = pathlib.Path()
        self.archive_path: pathlib.Path = pathlib.Path()
        self.archive_sha256: str = ""
        self._saved_env: dict[str, str | None] = {}
        self._saved_sys_path: list[str] = []

    def __enter__(self) -> "TempSandbox":
        self._tmp = tempfile.TemporaryDirectory(prefix=f"{self.name}-")
        self.root = pathlib.Path(self._tmp.name).resolve()
        self.pipeline = self.root / "pipeline"
        self.bridge = self.root / "bridge"
        self.runtime = self.pipeline / "runtime"
        self.duy_state = self.root / "duy-state"
        self.worker_state = self.root / "worker-state"
        self.worker_runtime = self.root / "worker-runtime"
        self.private_skills = self.root / "private-skills"
        self.data_dir = self.root / "data"
        self.tmp_dir = self.root / "tmp"
        self.monitor_out = self.root / "monitor-out"

        for d in (
            self.pipeline,
            self.pipeline / "jobs",
            self.pipeline / "tenants",
            self.pipeline / "versions",
            self.runtime,
            self.runtime / "scripts",
            self.bridge,
            self.bridge / "scopes",
            self.bridge / "status",
            self.bridge / "requests",
            self.bridge / "receipts",
            self.bridge / "wakeups",
            self.bridge / "wake-receipts",
            self.duy_state,
            self.worker_state,
            self.worker_runtime,
            self.private_skills,
            self.data_dir,
            self.tmp_dir,
            self.monitor_out,
        ):
            d.mkdir(parents=True, exist_ok=True, mode=0o700)
            os.chmod(d, 0o700)

        # Link canonical contract.py and optional external runtime scripts into runtime/scripts
        contract_dst = self.runtime / "scripts" / "contract.py"
        if not contract_dst.exists():
            os.symlink(PIPELINE_SRC / "contract.py", contract_dst)
        if KIRI_RUNTIME_SCRIPTS.is_dir():
            for script_name in ("cutpoints.py", "publish_handoff.py"):
                src = KIRI_RUNTIME_SCRIPTS / script_name
                dst = self.runtime / "scripts" / script_name
                if src.is_file() and not dst.exists():
                    os.symlink(src, dst)

        # Build valid skill archive + matching manifest inside sandbox
        self.archive_path = self.pipeline / "versions" / "bodycam-v3.0.0.zip"
        with zipfile.ZipFile(self.archive_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr(
                "SKILL.md",
                "# Bodycam HT-Group Skill\nDirect non-MCP skill for Huy.\n",
            )
            zf.writestr(
                "references/bodycam-format.md",
                "# Bodycam Format\nTarget 1920x1080 30fps, 20-25 min, clean footage.\n",
            )
            zf.writestr(
                "references/plan-v3-spec.md",
                "# Plan v3 Spec\n20-40% per source, factual commentary + bed.\n",
            )
        os.chmod(self.archive_path, 0o600)
        self.archive_sha256 = _sha256_bytes(self.archive_path.read_bytes())
        self.manifest_path = self.pipeline / "versions" / "manifest-v3.json"
        self.manifest_path.write_text(
            json.dumps({"version": "3.0.0", "archive_sha256": self.archive_sha256}, indent=2),
            encoding="utf-8",
        )
        os.chmod(self.manifest_path, 0o600)

        # Initialize isolated jobs.sqlite
        with sqlite3.connect(self.pipeline / "jobs.sqlite") as conn:
            conn.executescript(JOBS_SCHEMA_SQL)
        os.chmod(self.pipeline / "jobs.sqlite", 0o600)

        # Scrub and set isolated env
        env_updates = {
            "PYTHONDONTWRITEBYTECODE": "1",
            "HTG_ALLOW_LIVE_YOUTUBE_PUBLISH": "0",
            "HTG_NATIVE_SCOPED_ACCESS": "1",
            "HTG_WORKER_ALLOW_LOOPBACK_HTTP": "1",
            "HTG_AI_GATEWAY_ENABLED": "0",
            "HTG_WORKER_MODE": "1",
            "DUY_PUBLIC_ORIGIN": "https://test.invalid",
            "HTG_PIPELINE_ROOT": str(self.pipeline),
            "HTG_BRIDGE_ROOT": str(self.bridge),
            "HTG_RUNTIME_DIR": str(self.runtime),
            "HTG_SKILL_MANIFEST": str(self.manifest_path),
            "HTG_SKILL_ARCHIVE": str(self.archive_path),
            "HTG_WORKER_PYTHON": sys.executable,
            "HTG_DUY_ROOT": str(DUY_SRC),
            "DUY_STATE_DIR": str(self.duy_state),
            "HTG_WORKER_STATE": str(self.worker_state),
            "HTG_WORKER_RUNTIME": str(self.worker_runtime),
            "HTG_WORKER_SERVER": "http://127.0.0.1:18999",
            "PRIVATE_SKILLS_DIR": str(self.private_skills),
            "DATA_DIR": str(self.data_dir),
            "TMPDIR": str(self.tmp_dir),
        }
        all_keys = set(SCRUB_ENV_KEYS) | set(env_updates)
        for k in all_keys:
            self._saved_env[k] = os.environ.get(k)
        for k in SCRUB_ENV_KEYS:
            os.environ.pop(k, None)
        for k, v in env_updates.items():
            os.environ[k] = v

        self._saved_sys_path = list(sys.path)
        for p in (str(PIPELINE_SRC), str(DUY_SRC), str(self.runtime / "scripts")):
            if p not in sys.path:
                sys.path.insert(0, p)

        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        sys.path[:] = self._saved_sys_path
        for k, old in self._saved_env.items():
            if old is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = old
        if self._tmp is not None:
            self._tmp.cleanup()
            self._tmp = None

    def child_env(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        env = dict(os.environ)
        for k in SCRUB_ENV_KEYS:
            env.pop(k, None)
        env.update(
            {
                "PYTHONDONTWRITEBYTECODE": "1",
                "HTG_ALLOW_LIVE_YOUTUBE_PUBLISH": "0",
                "HTG_NATIVE_SCOPED_ACCESS": "1",
                "HTG_WORKER_ALLOW_LOOPBACK_HTTP": "1",
                "HTG_AI_GATEWAY_ENABLED": "0",
                "HTG_WORKER_MODE": "1",
                "DUY_PUBLIC_ORIGIN": "https://test.invalid",
                "HTG_PIPELINE_ROOT": str(self.pipeline),
                "HTG_BRIDGE_ROOT": str(self.bridge),
                "HTG_RUNTIME_DIR": str(self.runtime),
                "HTG_SKILL_MANIFEST": str(self.manifest_path),
                "HTG_SKILL_ARCHIVE": str(self.archive_path),
                "HTG_WORKER_PYTHON": sys.executable,
                "HTG_DUY_ROOT": str(DUY_SRC),
                "DUY_STATE_DIR": str(self.duy_state),
                "HTG_WORKER_STATE": str(self.worker_state),
                "HTG_WORKER_RUNTIME": str(self.worker_runtime),
                "PRIVATE_SKILLS_DIR": str(self.private_skills),
                "DATA_DIR": str(self.data_dir),
                "TMPDIR": str(self.tmp_dir),
            }
        )
        if extra:
            env.update(extra)
        return env

    def bind_modules(self) -> dict[str, Any]:
        """Import and re-bind pipeline + Duy modules strictly to this sandbox."""
        # Ensure DUY_STATE_DIR is set before importing Duy modules
        os.environ["DUY_STATE_DIR"] = str(self.duy_state)
        os.environ["HTG_PIPELINE_ROOT"] = str(self.pipeline)
        os.environ["HTG_BRIDGE_ROOT"] = str(self.bridge)
        os.environ["HTG_RUNTIME_DIR"] = str(self.runtime)
        os.environ["HTG_SKILL_MANIFEST"] = str(self.manifest_path)
        os.environ["HTG_SKILL_ARCHIVE"] = str(self.archive_path)
        os.environ["HTG_ALLOW_LIVE_YOUTUBE_PUBLISH"] = "0"

        for mod_name in (
            "workflow",
            "bridge_worker",
            "publisher_bridge",
            "wake_outbox",
            "scope_registry",
            "asset_warehouse",
            "asset_admission",
            "package_builder",
            "qc_review",
            "channel_store",
            "tenant_access",
            "publisher",
            "release_queue",
            "dispatcher",
            "sync_access",
        ):
            if mod_name in sys.modules:
                importlib.reload(sys.modules[mod_name])
            else:
                importlib.import_module(mod_name)

        w = sys.modules["workflow"]
        bw = sys.modules["bridge_worker"]
        pb = sys.modules["publisher_bridge"]
        cs = sys.modules["channel_store"]
        pub = sys.modules["publisher"]

        # Reinforce paths in case modules were already imported elsewhere
        w.ROOT = self.pipeline
        w.JOBS = self.pipeline / "jobs"
        w.DB = self.pipeline / "jobs.sqlite"
        w.RUNTIME = self.runtime
        w.BRIDGE = self.bridge
        w.PYTHON = pathlib.Path(sys.executable)
        w.MANIFEST = self.manifest_path
        w.VERSION = self.archive_sha256
        w.ARCHIVE = self.archive_path
        bw.ROOT = self.bridge
        cs.STATE = self.duy_state
        pub.ROOT = DUY_SRC

        return {
            "workflow": w,
            "bridge_worker": bw,
            "publisher_bridge": pb,
            "wake_outbox": sys.modules["wake_outbox"],
            "scope_registry": sys.modules["scope_registry"],
            "asset_warehouse": sys.modules["asset_warehouse"],
            "asset_admission": sys.modules["asset_admission"],
            "package_builder": sys.modules["package_builder"],
            "qc_review": sys.modules["qc_review"],
            "channel_store": cs,
            "tenant_access": sys.modules["tenant_access"],
            "registry": cs,
            "publisher": pub,
            "release_queue": sys.modules["release_queue"],
            "dispatcher": sys.modules["dispatcher"],
        }


def _stat_file(path: pathlib.Path) -> dict[str, Any]:
    if not path.exists() and not path.is_symlink():
        return {"exists": False}
    st = path.lstat()
    return {
        "exists": True,
        "is_symlink": path.is_symlink(),
        "size": st.st_size,
        "mtime_ns": st.st_mtime_ns,
    }


def _sqlite_summary(db_path: pathlib.Path, table: str) -> dict[str, Any]:
    if not db_path.is_file():
        return {"exists": False}
    try:
        with sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True, timeout=2) as conn:
            count = conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            extra = {}
            if table == "jobs":
                row = conn.execute(
                    "SELECT state, updated FROM jobs WHERE id LIKE 'htg-4388bc2e%'"
                ).fetchone()
                if row:
                    extra["htg_4388bc2e"] = {"state": row[0], "updated": row[1]}
            return {"exists": True, "count": count, **extra}
    except sqlite3.Error as exc:
        return {"exists": True, "sqlite_error": str(exc)}


def _list_dir_names(path: pathlib.Path) -> list[str]:
    if not path.is_dir():
        return []
    return sorted(p.name for p in path.iterdir())


class LivePathCanary:
    """Snapshots static protected live paths and detects unauthorized mutations."""

    DEFAULT_STATIC_FILES = (
        pathlib.Path("/Volumes/KIRI_DATA/.rakazo/data/operator/duy-youtube-publisher/state/ledger.sqlite"),
        pathlib.Path("/Users/minim424gbram/BOT/rakazo/data/operator/duy-youtube-publisher/state/ledger.sqlite"),
    )
    DEFAULT_STATIC_DIRS = (
        pathlib.Path("/Users/minim424gbram/BOT/HT-Group-Data/stack/data/htg-bridge/scopes"),
        pathlib.Path("/Users/minim424gbram/BOT/HT-Group-Data/stack/data/duy-channels"),
        pathlib.Path("/Users/minim424gbram/BOT/rakazo/private-skills"),
        pathlib.Path("/Volumes/KIRI_DATA/.rakazo/data/operator/htg-pipeline-v3-20261130/tenants"),
    )
    TEST_PREFIX_DIRS = (
        pathlib.Path("/Users/minim424gbram/BOT/HT-Group-Data/stack/data/htg-bridge/requests"),
        pathlib.Path("/Users/minim424gbram/BOT/HT-Group-Data/stack/data/htg-bridge/receipts"),
        pathlib.Path("/Users/minim424gbram/BOT/HT-Group-Data/stack/data/htg-bridge/wakeups"),
        pathlib.Path("/Users/minim424gbram/BOT/HT-Group-Data/stack/data/htg-bridge/wake-receipts"),
        pathlib.Path("/Volumes/KIRI_DATA/.rakazo/data/operator/htg-pipeline-v3-20261130/jobs"),
    )
    PYCACHE_WATCH_ROOTS = (
        REPO_ROOT / "infra",
        REPO_ROOT / "tools",
        REPO_ROOT / "data",
        REPO_ROOT / "apps",
        REPO_ROOT / "packages",
        REPO_ROOT / "tests",
    )

    LEAK_NAME_RE = re.compile(
        r"^(?:htg-e2e-.*|test-.*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json|htg-[0-9a-f]{32}(?:\..*)?|[0-9a-f]{64}\.json)$",
        re.IGNORECASE,
    )

    def __init__(
        self,
        extra_files: list[pathlib.Path] | None = None,
        prefix_dirs: list[pathlib.Path] | None = None,
    ) -> None:
        self.extra_files = list(extra_files or [])
        self.prefix_dirs = list(prefix_dirs) if prefix_dirs is not None else list(self.TEST_PREFIX_DIRS)
        self.before: dict[str, Any] = {}

    def capture(self) -> dict[str, Any]:
        files = {str(p): _stat_file(p) for p in (*self.DEFAULT_STATIC_FILES, *self.extra_files)}
        # Include live channel configs if present
        duy_channels = pathlib.Path("/Users/minim424gbram/BOT/HT-Group-Data/stack/data/duy-channels")
        if duy_channels.is_dir():
            for child in sorted(duy_channels.rglob("channels.json")):
                files[str(child)] = _stat_file(child)
            for child in sorted(duy_channels.rglob("ledger.sqlite")):
                files[str(child)] = _stat_file(child)
        kiri_tenants = pathlib.Path("/Volumes/KIRI_DATA/.rakazo/data/operator/htg-pipeline-v3-20261130/tenants")
        if kiri_tenants.is_dir():
            for child in sorted(kiri_tenants.rglob("approved-assets.json")):
                files[str(child)] = _stat_file(child)

        dirs = {str(d): _list_dir_names(d) for d in self.DEFAULT_STATIC_DIRS}
        prefix_dirs = {str(d): _list_dir_names(d) for d in self.prefix_dirs}
        kiri_db = pathlib.Path("/Volumes/KIRI_DATA/.rakazo/data/operator/htg-pipeline-v3-20261130/jobs.sqlite")
        pycaches = sorted(
            str(p)
            for root in self.PYCACHE_WATCH_ROOTS
            if root.is_dir()
            for p in root.rglob("__pycache__")
        )
        return {
            "files": files,
            "dirs": dirs,
            "prefix_dirs": prefix_dirs,
            "kiri_jobs_sqlite": _sqlite_summary(kiri_db, "jobs"),
            "pycaches": pycaches,
        }

    def start(self) -> None:
        self.before = self.capture()

    def verify(self) -> list[str]:
        after = self.capture()
        violations: list[str] = []

        for path_str, prev in self.before.get("files", {}).items():
            curr = after["files"].get(path_str)
            if curr != prev:
                violations.append(f"LIVE_FILE_CHANGED: {path_str} before={prev} after={curr}")

        for dir_str, prev_names in self.before.get("dirs", {}).items():
            curr_names = after["dirs"].get(dir_str, [])
            if curr_names != prev_names:
                violations.append(
                    f"LIVE_DIR_CHANGED: {dir_str} added={set(curr_names)-set(prev_names)} removed={set(prev_names)-set(curr_names)}"
                )

        if after["kiri_jobs_sqlite"] != self.before.get("kiri_jobs_sqlite"):
            violations.append(
                f"LIVE_JOBS_SQLITE_CHANGED: before={self.before.get('kiri_jobs_sqlite')} after={after['kiri_jobs_sqlite']}"
            )

        for watch_dir in self.prefix_dirs:
            dir_str = str(watch_dir)
            prev_names = set(self.before.get("prefix_dirs", {}).get(dir_str, []))
            curr_names = set(after.get("prefix_dirs", {}).get(dir_str, []))
            for name in sorted(curr_names):
                if name.startswith(("htg-e2e-", "test-")):
                    violations.append(f"TEST_ARTIFACT_IN_LIVE_DIR: {watch_dir / name}")
                elif name not in prev_names and self.LEAK_NAME_RE.match(name):
                    violations.append(f"NEW_TEST_ARTIFACT_IN_LIVE_DIR: {watch_dir / name}")

        new_pycaches = set(after["pycaches"]) - set(self.before.get("pycaches", []))
        for pyc in sorted(new_pycaches):
            violations.append(f"NEW_PYCACHE_IN_REPO: {pyc}")

        return violations
