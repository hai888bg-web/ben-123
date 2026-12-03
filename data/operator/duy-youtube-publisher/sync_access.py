"""Trusted, portable grant synchronization for Duy. Fails closed when unavailable."""
import base64
import json
import os
import pathlib
import re
import shutil
import stat
import subprocess
import sys
import time
from urllib.parse import parse_qs, unquote, urlsplit

import channel_store as registry
import tenant_access as tenant

BASE = pathlib.Path(__file__).resolve().parent
DEFAULT_SYNC_TIMEOUT = 60
DEFAULT_PG_PORT = "5433"
DEFAULT_PG_USER = "rakazo_native_admin"
STATUS_FILENAME = "access_sync_status.json"

_OWNER_RE = re.compile(r"^[A-Za-z0-9._:@-]{1,200}\Z")
_DBNAME_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}\Z")
_URI_SECRET_RE = re.compile(r"(postgres(?:ql)?://)([^\s'\"@]+@)", re.IGNORECASE)
_KV_SECRET_RE = re.compile(
    r"((?:POSTGRES_(?:APP_)?PASSWORD|PGPASSWORD|PASSWORD|SECRET|TOKEN|API_KEY)\s*[=:]\s*)([^\s,;'\"]+)",
    re.IGNORECASE,
)

_PG_PROBE_SQL = """
WITH tbls AS (
  SELECT
    to_regclass('public.bots') IS NOT NULL AS has_bots,
    to_regclass('public.spaces') IS NOT NULL AS has_spaces,
    to_regclass('public.employee_licenses') IS NOT NULL AS has_licenses,
    to_regclass('public.runs') IS NOT NULL AS has_runs
)
SELECT CASE
  WHEN NOT (SELECT has_bots AND has_spaces FROM tbls) THEN '0|0'
  ELSE (
    SELECT
      CASE
        WHEN count(*) = 1 AND bool_and(s."deletingAt" IS NULL) THEN
          '1|' || GREATEST(
            COALESCE((SELECT extract(epoch FROM max("updatedAt")) FROM bots), 0),
            CASE WHEN (SELECT has_licenses FROM tbls)
              THEN COALESCE((SELECT extract(epoch FROM max("updatedAt")) FROM employee_licenses), 0)
              ELSE 0 END,
            CASE WHEN (SELECT has_runs FROM tbls)
              THEN COALESCE((SELECT extract(epoch FROM max("createdAt")) FROM runs), 0)
              ELSE 0 END
          )::text
        ELSE '0|0'
      END
    FROM bots b
    JOIN spaces s ON s.id = b."spaceId"
    WHERE b."userId" = :'owner_id'
      AND b.name = 'Duy'
      AND b."archivedAt" IS NULL
      AND strpos(COALESCE(b.instructions, ''), 'name: htgroup-duy-youtube-publisher') > 0
  )
END;
""".strip()

_PG_GRANTS_SQL = """
WITH owner_bots AS (
  SELECT b.id AS bot_id, b."userId" AS owner_id, s."organizationId" AS org_id, s."deletingAt" AS deleting_at
  FROM bots b
  JOIN spaces s ON s.id = b."spaceId"
  WHERE b."userId" = :'owner_id'
    AND b.name = 'Duy'
    AND b."archivedAt" IS NULL
    AND strpos(COALESCE(b.instructions, ''), 'name: htgroup-duy-youtube-publisher') > 0
),
owner_bot_check AS (
  SELECT
    count(*) AS bot_count,
    bool_and(deleting_at IS NULL) AS not_deleting,
    min(bot_id) AS bot_id,
    min(owner_id) AS owner_id,
    min(org_id) AS org_id
  FROM owner_bots
),
granted_users AS (
  SELECT DISTINCT dm."userId" AS user_id
  FROM owner_bot_check ob
  JOIN department_bot_grants dbg ON dbg."botId" = ob.bot_id
  JOIN departments d ON d.id = dbg."departmentId"
  JOIN department_members dm ON dm."departmentId" = d.id
  WHERE ob.bot_count = 1
    AND ob.not_deleting
    AND dbg.enabled = TRUE
    AND dbg."allowAutomation" = TRUE
    AND d."organizationId" = ob.org_id
    AND d."isActive" = TRUE
),
employee_bot_users AS (
  SELECT DISTINCT b."userId" AS user_id
  FROM owner_bot_check ob
  JOIN spaces s ON s."organizationId" = ob.org_id AND s."deletingAt" IS NULL
  JOIN bots b ON b."spaceId" = s.id
  WHERE ob.bot_count = 1
    AND ob.not_deleting
    AND b.name = 'Duy'
    AND b."archivedAt" IS NULL
    AND (
      (b."spawnKey" LIKE 'htgroup:%:Duy')
      OR strpos(COALESCE(b.instructions, ''), 'name: htgroup-duy-youtube-publisher') > 0
    )
    AND (
      b."spawnKey" IS NULL
      OR b."spawnKey" = ''
      OR b."spawnKey" = ('htgroup:' || b."userId" || ':Duy')
    )
),
candidates AS (
  SELECT owner_id AS user_id FROM owner_bot_check WHERE bot_count = 1 AND not_deleting
  UNION
  SELECT user_id FROM granted_users
  UNION
  SELECT user_id FROM employee_bot_users
),
active_licensed AS (
  SELECT DISTINCT el."userId" AS user_id
  FROM owner_bot_check ob
  JOIN candidates c ON TRUE
  JOIN employee_licenses el ON el."organizationId" = ob.org_id AND el."userId" = c.user_id
  WHERE ob.bot_count = 1
    AND ob.not_deleting
    AND el.status = 'ACTIVE'
    AND el."revokedAt" IS NULL
    AND (el."startsAt" IS NULL OR el."startsAt" <= (NOW() AT TIME ZONE 'UTC'))
    AND (el."expiresAt" IS NULL OR el."expiresAt" > (NOW() AT TIME ZONE 'UTC'))
),
verified_owner AS (
  SELECT m."userId" AS user_id
  FROM owner_bot_check ob
  JOIN member m ON m."organizationId" = ob.org_id AND m."userId" = ob.owner_id AND m.role = 'owner'
  WHERE ob.bot_count = 1
    AND ob.not_deleting
  LIMIT 1
),
software_licensed AS (
  SELECT DISTINCT el."userId" AS user_id
  FROM owner_bot_check ob
  JOIN employee_licenses el ON el."organizationId" = ob.org_id
  WHERE ob.bot_count = 1
    AND ob.not_deleting
    AND el.status = 'ACTIVE'
    AND el."revokedAt" IS NULL
    AND (el."startsAt" IS NULL OR el."startsAt" <= (NOW() AT TIME ZONE 'UTC'))
    AND (el."expiresAt" IS NULL OR el."expiresAt" > (NOW() AT TIME ZONE 'UTC'))
  UNION
  SELECT user_id FROM verified_owner
),
authorized AS (
  SELECT user_id FROM active_licensed
  UNION
  SELECT user_id FROM verified_owner
)
SELECT json_build_object(
  'version', 1,
  'bot_count', (SELECT bot_count FROM owner_bot_check),
  'not_deleting', COALESCE((SELECT not_deleting FROM owner_bot_check), FALSE),
  'issued_at', extract(epoch FROM clock_timestamp()),
  'users', COALESCE((SELECT json_agg(user_id ORDER BY user_id) FROM authorized), '[]'::json),
  'software_users', COALESCE((SELECT json_agg(user_id ORDER BY user_id) FROM software_licensed), '[]'::json)
)::text;
""".strip()


# row_security=off makes PostgreSQL error rather than silently filter rows for a
# restricted role, which could otherwise turn an existing license into an owner exemption.
_PG_NATIVE_SQL = """
SET row_security = off;
WITH requested AS (
  SELECT * FROM jsonb_to_recordset(convert_from(decode('{scopes}', 'base64'), 'UTF8')::jsonb)
    AS r(scope text, user_id text, space_id text, bots jsonb)
), eligible AS (
  SELECT r.scope, el."expiresAt"
  FROM requested r
  JOIN public.spaces s ON s.id = r.space_id AND s."deletingAt" IS NULL
  JOIN public.space_members sm ON sm."spaceId" = s.id AND sm."userId" = r.user_id
    AND sm."organizationId" = s."organizationId"
  LEFT JOIN public.employee_licenses el ON el."organizationId" = s."organizationId"
    AND el."userId" = r.user_id AND el.status = 'ACTIVE' AND el."revokedAt" IS NULL
    AND (el."startsAt" IS NULL OR el."startsAt" <= (statement_timestamp() AT TIME ZONE 'UTC'))
    AND (el."expiresAt" IS NULL OR el."expiresAt" > (statement_timestamp() AT TIME ZONE 'UTC'))
  WHERE (el.id IS NOT NULL OR (sm.role = 'owner' AND NOT EXISTS (
    SELECT FROM public.employee_licenses any_license WHERE any_license."organizationId" = s."organizationId"
  ))) AND r.bots = (
    SELECT jsonb_object_agg(b.id, b.name)
    FROM public.bots b
    WHERE b."spaceId" = s.id AND b."userId" = r.user_id AND b."archivedAt" IS NULL
      AND b.name IN ('Sỹ', 'Trang', 'Huy', 'Duy')
  )
)
SELECT jsonb_build_object(
  'issued_at', extract(epoch FROM statement_timestamp()),
  'expires', COALESCE((SELECT jsonb_object_agg(scope, least(
    extract(epoch FROM "expiresAt"), extract(epoch FROM statement_timestamp()) + {ttl}
  )) FROM eligible), '{{}}'::jsonb)
)::text;
""".strip()


def _sanitize_error(text):
    raw = str(text or "").strip()
    if not raw:
        return "UNKNOWN_ERROR"
    first = " ".join(raw.splitlines()[-1].split())
    first = _URI_SECRET_RE.sub(r"\1<redacted>@", first)
    first = _KV_SECRET_RE.sub(r"\1<redacted>", first)
    return first[:200]


def _load_runtime_env():
    env = dict(os.environ)
    env_path = BASE / "runtime.env"
    if env_path.is_file():
        for line in env_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            if k and k not in env:
                env[k] = v.strip().strip('"').strip("'")
    return env


def _project_root(env=None):
    env = env if env is not None else _load_runtime_env()
    raw = env.get("DUY_PROJECT_ROOT", "").strip()
    return pathlib.Path(raw).expanduser().resolve() if raw else BASE.parents[2]


PROJECT = _project_root()


def _sync_timeout(env):
    raw = env.get("DUY_ACCESS_SYNC_TIMEOUT", "").strip()
    if raw:
        try:
            val = float(raw)
            if val >= 5:
                return val
        except ValueError:
            pass
    return DEFAULT_SYNC_TIMEOUT


def _docker_bin(env):
    found = shutil.which("docker", path=env.get("PATH"))
    if found:
        return found
    for cand in (
        "/opt/homebrew/bin/docker",
        "/usr/local/bin/docker",
        "/Applications/Docker.app/Contents/Resources/bin/docker",
    ):
        if pathlib.Path(cand).is_file():
            return cand
    return "docker"


def _psql_bin(env):
    for cand in (
        "/opt/homebrew/opt/postgresql@18/bin/psql",
        shutil.which("psql", path=env.get("PATH")) or "",
        "/opt/homebrew/bin/psql",
        "/usr/local/bin/psql",
        "/usr/bin/psql",
    ):
        if cand and pathlib.Path(cand).is_file():
            return cand
    return ""


def parse_owners():
    for line in (BASE / "runtime.env").read_text(encoding="utf-8").splitlines():
        if line.startswith("DUY_ALLOWED_USER_IDS="):
            values = [v.strip() for v in line.split("=", 1)[1].strip().strip('"').strip("'").split(",")]
            if len(values) == 1 and values[0] and _OWNER_RE.fullmatch(values[0]):
                return values
    raise RuntimeError("Legacy owner configuration missing")


def _discover_api_container(docker_bin, service, project, env):
    try:
        proc = subprocess.run(
            [
                docker_bin,
                "ps",
                "--filter",
                "status=running",
                "--filter",
                f"label=com.docker.compose.service={service}",
                "--format",
                '{{.Names}}\t{{.Label "com.docker.compose.project.working_dir"}}',
            ],
            capture_output=True,
            text=True,
            timeout=8,
            env=env,
        )
    except (OSError, subprocess.TimeoutExpired):
        return ""
    if proc.returncode != 0 or not proc.stdout.strip():
        return ""
    project_str = str(project)
    fallback = ""
    for line in proc.stdout.splitlines():
        name, _, workdir = line.partition("\t")
        name = name.strip()
        if not name:
            continue
        if workdir.strip() == project_str:
            return name
        if not fallback:
            fallback = name
    return fallback


def _resolve_compose_files(project, env):
    compose_raw = env.get("DUY_COMPOSE_FILES", "").strip()
    if compose_raw:
        return [p.strip() for p in re.split(r"[:,]", compose_raw) if p.strip()]
    for cand in (project / "docker-compose.yml", project / "infra/compose/docker-compose.yml"):
        if cand.is_file():
            return [str(cand)]
    return [str(project / "docker-compose.yml")]


def _resolve_env_file(project, env):
    raw = env.get("DUY_COMPOSE_ENV_FILE", "").strip()
    if raw:
        return raw
    for cand in (project / ".env.local", project / ".env"):
        if cand.is_file():
            return str(cand)
    return str(project / ".env.local")


def _docker_command(owners, env=None, project=None):
    env = env if env is not None else _load_runtime_env()
    project = project if project is not None else _project_root(env)
    docker_exec = "docker" if shutil.which("docker", path=env.get("PATH")) else _docker_bin(env)
    container = env.get("DUY_API_CONTAINER", "").strip()
    service = env.get("DUY_API_SERVICE", "api").strip() or "api"
    if not container:
        container = _discover_api_container(_docker_bin(env), service, project, env)
    if container:
        return [
            docker_exec,
            "exec",
            "-i",
            "-u",
            "0",
            "-e",
            "DUY_LEGACY_OWNERS=" + owners,
            container,
            "node",
            "--import",
            "tsx",
            "--input-type=module",
            "-",
        ]
    compose_files = _resolve_compose_files(project, env)
    env_file = _resolve_env_file(project, env)
    cmd = [docker_exec, "compose"]
    if env_file and pathlib.Path(env_file).is_file():
        cmd.extend(["--env-file", env_file])
    for f in compose_files:
        cmd.extend(["-f", f])
    cmd.extend(
        [
            "exec",
            "-T",
            "-u",
            "0",
            "-e",
            "DUY_LEGACY_OWNERS=" + owners,
            service,
            "node",
            "--import",
            "tsx",
            "--input-type=module",
            "-",
        ]
    )
    return cmd


def _parse_database_url(raw_url):
    parts = urlsplit(raw_url.strip())
    if parts.scheme not in ("postgres", "postgresql"):
        raise RuntimeError("Unsupported database URL scheme")
    pg_env = {}
    query = parse_qs(parts.query)
    if parts.hostname:
        pg_env["PGHOST"] = parts.hostname
    elif query.get("host"):
        pg_env["PGHOST"] = query["host"][0]
    if parts.port:
        pg_env["PGPORT"] = str(parts.port)
    if parts.username:
        pg_env["PGUSER"] = unquote(parts.username)
    if parts.password is not None:
        pg_env["PGPASSWORD"] = unquote(parts.password)
    dbname = unquote(parts.path.lstrip("/"))
    if dbname:
        pg_env["PGDATABASE"] = dbname
    if query.get("sslmode"):
        pg_env["PGSSLMODE"] = query["sslmode"][0]
    if not pg_env.get("PGHOST"):
        raise RuntimeError("Database URL missing host")
    return pg_env


def _native_socket_dir(env):
    raw = env.get("DUY_PG_SOCKET_DIR", "").strip()
    if raw:
        return pathlib.Path(raw).expanduser()
    home = env.get("HOME", "").strip()
    base_home = pathlib.Path(home).expanduser() if home else pathlib.Path.home()
    return base_home / "Library/Application Support/RakazoPostgres/socket"


def _resolve_pg_connection(env):
    db_url = (env.get("DUY_DATABASE_URL") or env.get("DATABASE_URL") or "").strip()
    if db_url:
        pg_env = _parse_database_url(db_url)
        return {
            "source": "postgres_url",
            "pg_env": pg_env,
            "database": pg_env.get("PGDATABASE", ""),
        }

    explicit_host = (env.get("DUY_PGHOST") or env.get("PGHOST") or "").strip()
    port = (env.get("DUY_PGPORT") or env.get("PGPORT") or DEFAULT_PG_PORT).strip()
    explicit_db = (env.get("DUY_PGDATABASE") or env.get("PGDATABASE") or "").strip()
    if explicit_host:
        user = (env.get("DUY_PGUSER") or env.get("PGUSER") or DEFAULT_PG_USER).strip()
        pg_env = {"PGHOST": explicit_host, "PGPORT": port, "PGUSER": user}
        if explicit_db:
            pg_env["PGDATABASE"] = explicit_db
        if env.get("PGPASSWORD"):
            pg_env["PGPASSWORD"] = env["PGPASSWORD"]
        if env.get("PGSSLMODE"):
            pg_env["PGSSLMODE"] = env["PGSSLMODE"]
        return {
            "source": "postgres_env",
            "pg_env": pg_env,
            "database": explicit_db,
        }

    socket_dir = _native_socket_dir(env)
    socket_file = socket_dir / f".s.PGSQL.{port}"
    if socket_file.exists():
        user = (env.get("DUY_PGUSER") or env.get("PGUSER") or DEFAULT_PG_USER).strip()
        pg_env = {"PGHOST": str(socket_dir), "PGPORT": port, "PGUSER": user}
        if explicit_db:
            pg_env["PGDATABASE"] = explicit_db
        return {
            "source": "postgres_native_socket",
            "pg_env": pg_env,
            "database": explicit_db,
        }
    return None


def _run_psql(psql_bin, base_env, pg_env, database, sql, timeout, variables=None):
    run_env = dict(base_env)
    for key in ("PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE", "PGSSLMODE", "PGSERVICE"):
        run_env.pop(key, None)
    run_env.update(pg_env)
    run_env["PGDATABASE"] = database
    run_env["PGTZ"] = "UTC"
    run_env["PGCONNECT_TIMEOUT"] = "5"
    stmt_ms = max(2000, min(int(timeout * 1000), 30000))
    run_env["PGOPTIONS"] = f"-c default_transaction_read_only=on -c statement_timeout={stmt_ms}"
    cmd = [psql_bin, "-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1"]
    for k, v in (variables or {}).items():
        cmd.extend(["-v", f"{k}={v}"])
    return subprocess.run(
        cmd,
        input=sql,
        capture_output=True,
        text=True,
        timeout=timeout,
        env=run_env,
    )


def _discover_pg_database(psql_bin, base_env, pg_env, owner, timeout):
    list_sql = (
        "SELECT datname FROM pg_database "
        "WHERE datistemplate = FALSE AND datallowconn = TRUE AND datname <> 'postgres' "
        "ORDER BY datname;"
    )
    proc = _run_psql(psql_bin, base_env, pg_env, "postgres", list_sql, min(timeout, 15.0))
    if proc.returncode != 0:
        raise RuntimeError("PostgreSQL database discovery failed: " + _sanitize_error(proc.stderr or proc.stdout))
    candidates = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip() and _DBNAME_RE.fullmatch(ln.strip())]
    if not candidates:
        raise RuntimeError("No accessible PostgreSQL databases found")

    best = None
    for dbname in candidates:
        probe = _run_psql(
            psql_bin,
            base_env,
            pg_env,
            dbname,
            _PG_PROBE_SQL,
            min(timeout, 15.0),
            variables={"owner_id": owner},
        )
        if probe.returncode != 0:
            continue
        lines = [ln.strip() for ln in probe.stdout.splitlines() if ln.strip()]
        if not lines or "|" not in lines[-1]:
            continue
        matched, _, epoch_raw = lines[-1].partition("|")
        if matched != "1":
            continue
        try:
            activity = float(epoch_raw)
        except ValueError:
            activity = 0.0
        rank = (activity, dbname)
        if best is None or rank > best[0]:
            best = (rank, dbname)
    if best is None:
        raise RuntimeError("Managed Duy database not found on active PostgreSQL")
    return best[1]


def _query_grants_postgres(owner, env, timeout, conn):
    psql_bin = _psql_bin(env)
    if not psql_bin:
        raise RuntimeError("psql binary not found for direct PostgreSQL sync")
    database = conn["database"]
    if not database:
        database = _discover_pg_database(psql_bin, env, conn["pg_env"], owner, timeout)
    elif not _DBNAME_RE.fullmatch(database):
        raise RuntimeError("Invalid PostgreSQL database name")

    proc = _run_psql(
        psql_bin,
        env,
        conn["pg_env"],
        database,
        _PG_GRANTS_SQL,
        timeout,
        variables={"owner_id": owner},
    )
    if proc.returncode != 0:
        raise RuntimeError("PostgreSQL grant lookup failed: " + _sanitize_error(proc.stderr or proc.stdout))
    lines = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
    if not lines:
        raise RuntimeError("Empty PostgreSQL grant snapshot")
    payload = json.loads(lines[-1])
    if payload.get("bot_count") != 1 or not payload.get("not_deleting"):
        raise RuntimeError("Managed Duy bot not uniquely identified")
    snapshot = {
        "version": payload.get("version"),
        "issued_at": payload.get("issued_at"),
        "users": payload.get("users"),
    }
    if "software_users" in payload:
        snapshot["software_users"] = payload.get("software_users")
    return snapshot, conn["source"], database


def _query_grants_docker(owners, env, project, timeout):
    docker_bin = _docker_bin(env)
    service = env.get("DUY_API_SERVICE", "api").strip() or "api"
    container = env.get("DUY_API_CONTAINER", "").strip()
    if not container:
        container = _discover_api_container(docker_bin, service, project, env)
    if container:
        command = _docker_command(owners, env={**env, "DUY_API_CONTAINER": container}, project=project)
        source = "docker_exec"
    else:
        env_file = _resolve_env_file(project, env)
        if not env_file or not pathlib.Path(env_file).is_file():
            raise RuntimeError("No active PostgreSQL connection or running API container available")
        compose_files = _resolve_compose_files(project, env)
        if not any(pathlib.Path(f).is_file() for f in compose_files):
            raise RuntimeError("Docker compose file not found and no running API container discovered")
        command = _docker_command(owners, env=env, project=project)
        source = "docker_compose_exec"
    proc = subprocess.run(
        command,
        cwd=project,
        input=(BASE / "sync_access.mjs").read_text(encoding="utf-8"),
        capture_output=True,
        text=True,
        timeout=timeout,
        env=env,
    )
    if proc.returncode:
        raise RuntimeError("Grant lookup failed: " + _sanitize_error(proc.stderr or proc.stdout))
    lines = [ln for ln in proc.stdout.strip().splitlines() if ln.strip()]
    if not lines:
        raise RuntimeError("Empty grant snapshot")
    return json.loads(lines[-1]), source, service


def _validate_snapshot(result):
    if not isinstance(result, dict):
        raise RuntimeError("Invalid grant snapshot")
    if result.get("version") != 1:
        raise RuntimeError("Invalid grant snapshot version")
    issued_at = result.get("issued_at")
    if not isinstance(issued_at, (int, float)) or issued_at <= 0:
        raise RuntimeError("Invalid grant snapshot timestamp")
    users = result.get("users")
    if not isinstance(users, list) or any(not isinstance(u, str) or not u or len(u) > 200 for u in users):
        raise RuntimeError("Invalid grant snapshot users")
    out = {
        "version": 1,
        "issued_at": float(issued_at),
        "users": sorted(set(users)),
    }
    soft = result.get("software_users")
    if soft is not None:
        if not isinstance(soft, list) or any(not isinstance(u, str) or not u or len(u) > 200 for u in soft):
            raise RuntimeError("Invalid grant snapshot software_users")
        out["software_users"] = sorted(set(soft) | set(users))
    return out


def _has_valid_snapshot(state):
    path = state / "access.json"
    try:
        if not path.is_file() or path.is_symlink() or (path.stat().st_mode & 0o077):
            return False
        _validate_snapshot(registry.read(path))
        return True
    except (OSError, ValueError, TypeError, RuntimeError):
        return False


def _read_previous_status(state):
    path = state / STATUS_FILENAME
    try:
        if path.is_file() and not path.is_symlink():
            data = registry.read(path)
            if isinstance(data, dict):
                return data
    except (OSError, ValueError, TypeError):
        pass
    return {}


def _record_sync_status(state, ok, *, source=None, database=None, authorized_count=None, error=None, error_type=None):
    now = time.time()
    prev = _read_previous_status(state)
    if ok:
        payload = {
            "version": 1,
            "status": "OK",
            "source": source,
            "database": database,
            "synced_at": now,
            "authorized_count": authorized_count,
            "last_success_at": now,
            "last_authorized_count": authorized_count,
            "last_error": None,
            "last_error_type": None,
            "last_error_at": None,
            "preserved_previous_snapshot": False,
        }
    else:
        payload = {
            "version": 1,
            "status": "ERROR",
            "source": source or prev.get("source"),
            "database": database or prev.get("database"),
            "synced_at": prev.get("synced_at"),
            "authorized_count": prev.get("authorized_count"),
            "last_success_at": prev.get("last_success_at") or prev.get("synced_at"),
            "last_authorized_count": prev.get("last_authorized_count")
            if prev.get("last_authorized_count") is not None
            else prev.get("authorized_count"),
            "last_error": _sanitize_error(error),
            "last_error_type": error_type or "RuntimeError",
            "last_error_at": now,
            "preserved_previous_snapshot": _has_valid_snapshot(state),
        }
    try:
        registry.write(state / STATUS_FILENAME, payload)
    except OSError:
        pass


def _sync_native_scopes(env):
    state = registry.STATE
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    tenant.trusted_native_directory(state)
    path = state / tenant.NATIVE_SNAPSHOT
    try:
        raw_bridge = env.get("HTG_BRIDGE_ROOT", "")
        if not raw_bridge or not pathlib.Path(raw_bridge).is_absolute():
            raise RuntimeError("NATIVE_BRIDGE_ROOT_REQUIRED")
        bridge = pathlib.Path(raw_bridge)
        tenant.trusted_native_directory(bridge)
        scopes_dir = bridge / "scopes"
        tenant.trusted_native_directory(scopes_dir)
        requested, proofs = [], {}
        for p in scopes_dir.glob("*.json"):
            try:
                entry, proof = tenant.native_scope_entry(bridge, p.stem)
            except (OSError, ValueError, TypeError, KeyError, AttributeError):
                continue
            requested.append({"scope": p.stem, "user_id": entry["userId"],
                              "space_id": entry["spaceId"], "bots": entry["bots"]})
            proofs[p.stem] = proof

        grants = {}
        issued_at = time.time()
        if requested:
            conn = _resolve_pg_connection(env)
            psql = _psql_bin(env)
            if not conn or not psql or not _DBNAME_RE.fullmatch(conn["database"]):
                raise RuntimeError("NATIVE_POSTGRES_CONNECTION_AND_DATABASE_REQUIRED")
            # Encode a safe SQL literal in stdin rather than exposing scope IDs via argv.
            encoded = base64.b64encode(json.dumps(requested).encode()).decode("ascii")
            sql = _PG_NATIVE_SQL.format(scopes=encoded, ttl=tenant.NATIVE_TTL)
            proc = _run_psql(psql, env, conn["pg_env"], conn["database"], sql, _sync_timeout(env))
            if proc.returncode:
                raise RuntimeError("NATIVE_POSTGRES_GRANT_LOOKUP_FAILED")
            snapshot = json.loads(proc.stdout)
            issued_at = snapshot["issued_at"]
            expires = snapshot["expires"]
            if (type(issued_at) not in (int, float)
                    or not time.time() - tenant.NATIVE_TTL < issued_at <= time.time() + 5
                    or not isinstance(expires, dict)):
                raise RuntimeError("INVALID_NATIVE_GRANT_SNAPSHOT")
            for scope, deadline in expires.items():
                if (type(deadline) not in (int, float)
                        or not issued_at < deadline <= issued_at + tenant.NATIVE_TTL):
                    raise RuntimeError("INVALID_NATIVE_GRANT_EXPIRY")
                grants[scope] = {"proof": proofs[scope], "expires_at": deadline}
        registry.write(path, {"version": 1, "issued_at": issued_at, "scopes": grants})
        return len(grants)
    except Exception:
        # A failed verification is not a reason to keep serving the old grant.
        registry.write(path, {"version": 1, "issued_at": time.time(), "scopes": {}})
        raise RuntimeError("NATIVE_SCOPED_SYNC_FAILED") from None


def sync_native_desktop(bridge):
    """Refresh Desktop scope grants from the app-managed native stack, never the legacy DB."""
    try:
        bridge = pathlib.Path(bridge)
        if not bridge.is_absolute() or bridge.name != "htg-bridge" or bridge.parent.name != "data":
            raise ValueError("NATIVE_STACK_LAYOUT_INVALID")
        stack = bridge.parent.parent
        tenant.trusted_native_directory(stack)
        ports = tenant.read_native_private_json(stack / ".native-ports")
        port = ports.get("postgres")
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError("NATIVE_POSTGRES_PORT_INVALID")
        fd = os.open(stack / ".env", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, encoding="utf-8") as file:
            st = os.fstat(file.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
                raise ValueError("NATIVE_STACK_ENV_UNTRUSTED")
            passwords = [line.split("=", 1)[1].strip().strip('"').strip("'")
                         for line in file if line.startswith("POSTGRES_PASSWORD=")]
        # The Desktop bootstrap generates this private owner password. No credential leaves this process.
        if len(passwords) != 1 or not passwords[0]:
            raise ValueError("NATIVE_POSTGRES_CREDENTIAL_MISSING")
        env = _load_runtime_env()
        for key in ("DUY_DATABASE_URL", "DATABASE_URL", "PGSSLMODE"):
            env.pop(key, None)
        env.update(HTG_BRIDGE_ROOT=str(bridge), DUY_PGHOST="127.0.0.1",
                   DUY_PGPORT=str(port), DUY_PGUSER="rakazo", DUY_PGDATABASE="rakazo",
                   PGPASSWORD=passwords[0], PGSSLMODE="disable")
        return _sync_native_scopes(env)
    except Exception:
        # A failed refresh must not keep a stale native grant alive or change legacy grants.
        tenant.trusted_native_directory(registry.STATE)
        registry.write(registry.STATE / tenant.NATIVE_SNAPSHOT,
                       {"version": 1, "issued_at": time.time(), "scopes": {}})
        raise RuntimeError("NATIVE_DESKTOP_SYNC_FAILED") from None


def sync_once():
    state = registry.STATE
    source = None
    database = None
    try:
        owners_list = parse_owners()
        owner = owners_list[0]
        owners = ",".join(owners_list)
        env = _load_runtime_env()
        project = _project_root(env)
        timeout = _sync_timeout(env)

        explicit_container = env.get("DUY_API_CONTAINER", "").strip()
        pg_conn = None if explicit_container else _resolve_pg_connection(env)
        if pg_conn is not None:
            source = pg_conn["source"]
            database = pg_conn.get("database") or None
            raw_result, source, database = _query_grants_postgres(owner, env, timeout, pg_conn)
        else:
            raw_result, source, database = _query_grants_docker(owners, env, project, timeout)

        snapshot = _validate_snapshot(raw_result)
        registry.write(state / "access.json", snapshot)
        _record_sync_status(
            state,
            True,
            source=source,
            database=database,
            authorized_count=len(snapshot["users"]),
        )
        return len(snapshot["users"])
    except Exception as exc:
        safe_msg = _sanitize_error(exc)
        _record_sync_status(
            state,
            False,
            source=source,
            database=database,
            error=safe_msg,
            error_type=type(exc).__name__,
        )
        if isinstance(exc, RuntimeError):
            raise RuntimeError(safe_msg) from None
        raise


if __name__ == "__main__":
    try:
        native = tenant.native_scoped_access()
    except ValueError:
        sys.exit("INVALID_NATIVE_SCOPED_ACCESS_MODE")
    while True:
        try:
            if native:
                _sync_native_scopes(_load_runtime_env())
            else:
                print("DUY_ACCESS_SYNC_OK", sync_once(), flush=True)
        except Exception as e:
            if native:
                if "--once" in sys.argv:
                    sys.exit("NATIVE_SCOPED_SYNC_FAILED")
                print("NATIVE_SCOPED_SYNC_FAILED", flush=True)
            else:
                print("DUY_ACCESS_SYNC_FAILED", type(e).__name__, _sanitize_error(e), flush=True)
        if "--once" in sys.argv:
            break
        time.sleep(15)
