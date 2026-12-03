"""Trusted, portable Docker-host grant synchronization. Fails closed when unavailable."""
import os, shutil, subprocess, json, pathlib, re, time, sys
import channel_store as registry
BASE=pathlib.Path(__file__).resolve().parent
DEFAULT_SYNC_TIMEOUT=60
def _load_runtime_env():
    env=dict(os.environ)
    env_path=BASE/"runtime.env"
    if env_path.is_file():
        for line in env_path.read_text().splitlines():
            line=line.strip()
            if not line or line.startswith("#") or "=" not in line:continue
            k,v=line.split("=",1)
            k=k.strip()
            if k and k not in env:
                env[k]=v.strip().strip('"').strip("'")
    return env
def _project_root(env=None):
    env=env if env is not None else _load_runtime_env()
    raw=env.get("DUY_PROJECT_ROOT","").strip()
    return pathlib.Path(raw).expanduser().resolve() if raw else BASE.parents[2]
PROJECT=_project_root()
def _sync_timeout(env):
    raw=env.get("DUY_ACCESS_SYNC_TIMEOUT","").strip()
    if raw:
        try:
            val=float(raw)
            if val>=5:return val
        except ValueError:pass
    return DEFAULT_SYNC_TIMEOUT
def _docker_bin(env):
    found=shutil.which("docker",path=env.get("PATH"))
    if found:return found
    for cand in ("/opt/homebrew/bin/docker","/usr/local/bin/docker","/Applications/Docker.app/Contents/Resources/bin/docker"):
        if pathlib.Path(cand).is_file():return cand
    return "docker"
def parse_owners():
    for line in (BASE/"runtime.env").read_text().splitlines():
        if line.startswith("DUY_ALLOWED_USER_IDS="):
            values=line.split("=",1)[1].strip().strip('"').split(",")
            if len(values)==1 and values[0]:return values
    raise RuntimeError("Legacy owner configuration missing")
def _discover_api_container(docker_bin,service,project,env):
    try:
        proc=subprocess.run(
            [docker_bin,"ps","--filter","status=running","--filter",f"label=com.docker.compose.service={service}","--format","{{.Names}}\t{{.Label \"com.docker.compose.project.working_dir\"}}"],
            capture_output=True,text=True,timeout=8,env=env,
        )
    except (OSError,subprocess.TimeoutExpired):
        return ""
    if proc.returncode!=0 or not proc.stdout.strip():
        return ""
    project_str=str(project)
    fallback=""
    for line in proc.stdout.splitlines():
        name,_,workdir=line.partition("\t")
        name=name.strip()
        if not name:continue
        if workdir.strip()==project_str:return name
        if not fallback:fallback=name
    return fallback
def _resolve_compose_files(project,env):
    compose_raw=env.get("DUY_COMPOSE_FILES","").strip()
    if compose_raw:
        return [p.strip() for p in re.split(r"[:,]",compose_raw) if p.strip()]
    for cand in (project/"docker-compose.yml",project/"infra/compose/docker-compose.yml"):
        if cand.is_file():return [str(cand)]
    return [str(project/"docker-compose.yml")]
def _resolve_env_file(project,env):
    raw=env.get("DUY_COMPOSE_ENV_FILE","").strip()
    if raw:return raw
    for cand in (project/".env.local",project/".env"):
        if cand.is_file():return str(cand)
    return str(project/".env.local")
def _docker_command(owners,env=None,project=None):
    env=env if env is not None else _load_runtime_env()
    project=project if project is not None else _project_root(env)
    docker_bin=_docker_bin(env)
    container=env.get("DUY_API_CONTAINER","").strip()
    service=env.get("DUY_API_SERVICE","api").strip() or "api"
    if not container:
        container=_discover_api_container(docker_bin,service,project,env)
    if container:
        return [docker_bin,"exec","-i","-u","0","-e","DUY_LEGACY_OWNERS="+owners,container,"node","--import","tsx","--input-type=module","-"]
    compose_files=_resolve_compose_files(project,env)
    if not any(pathlib.Path(f).is_file() for f in compose_files):
        raise RuntimeError("Docker compose file not found and no running API container discovered")
    env_file=_resolve_env_file(project,env)
    cmd=[docker_bin,"compose"]
    if env_file and pathlib.Path(env_file).is_file():
        cmd.extend(["--env-file",env_file])
    for f in compose_files:
        if pathlib.Path(f).is_file():
            cmd.extend(["-f",f])
    cmd.extend(["exec","-T","-u","0","-e","DUY_LEGACY_OWNERS="+owners,service,"node","--import","tsx","--input-type=module","-"])
    return cmd
def sync_once():
    owners=",".join(parse_owners())
    env=_load_runtime_env()
    project=_project_root(env)
    timeout=_sync_timeout(env)
    # Prefer direct docker exec on the running API container to avoid docker compose startup overhead.
    command=_docker_command(owners,env=env,project=project)
    proc=subprocess.run(command,cwd=project,input=(BASE/"sync_access.mjs").read_text(),capture_output=True,text=True,timeout=timeout,env=env)
    if proc.returncode:
        detail=(proc.stderr or proc.stdout or "").strip().splitlines()
        raise RuntimeError("Grant lookup failed" + (": " + detail[-1][:160] if detail else ""))
    lines=[ln for ln in proc.stdout.strip().splitlines() if ln.strip()]
    if not lines:raise RuntimeError("Empty grant snapshot")
    result=json.loads(lines[-1])
    if result.get("version")!=1 or not isinstance(result.get("users"),list):raise RuntimeError("Invalid grant snapshot")
    registry.write(registry.STATE/"access.json",result)
    return len(result["users"])
if __name__=="__main__":
    while True:
        try: print("DUY_ACCESS_SYNC_OK",sync_once(),flush=True)
        except Exception as e: print("DUY_ACCESS_SYNC_FAILED",type(e).__name__,flush=True)
        if "--once" in sys.argv:break
        time.sleep(15)
