"""Host-only bridge. No subprocess execution of media on Admin."""
import hashlib, json, os, pathlib, re, shutil, stat, tempfile, time, zipfile
LIMIT=8*1024**3
HEX=re.compile(r"[a-f0-9]{64}\Z")
SAFE=re.compile(r"[A-Za-z0-9_.-]+\Z")
def digest(p):
    h=hashlib.sha256()
    with p.open("rb") as f:
        for b in iter(lambda:f.read(1024*1024),b""):h.update(b)
    return h.hexdigest()
def read(p):return json.loads(p.read_text())
def safe_parts(s):
    parts=s.split("/")
    if not parts or any(not SAFE.fullmatch(x) or x in (".","..") for x in parts):raise ValueError("UNSAFE_PATH")
    return parts
def checked_file(p):
    if p.is_symlink() or not p.is_file():raise ValueError("INVALID_MEDIA_FILE")
    return p
def archive_files(z,root,files):
    total=0
    for p in sorted(files):
        checked_file(p);name=p.relative_to(root).as_posix();safe_parts(name)
        total+=p.stat().st_size
        if total>LIMIT:raise ValueError("WORKER_INPUT_TOO_LARGE")
        z.write(p,name)
def extract_output(zpath,dest):
    total=0;seen=set()
    with zipfile.ZipFile(zpath) as z:
        for entry in z.infolist():
            parts=safe_parts(entry.filename);key=entry.filename.casefold()
            if key in seen or entry.is_dir() or stat.S_ISLNK(entry.external_attr>>16):raise ValueError("UNSAFE_WORKER_RESULT")
            total+=entry.file_size;seen.add(key)
            if len(seen)>20000 or total>LIMIT:raise ValueError("WORKER_RESULT_TOO_LARGE")
            p=dest.joinpath(*parts);p.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
            with z.open(entry) as src,p.open("xb") as dst:shutil.copyfileobj(src,dst,1024*1024)
            p.chmod(0o600)
def release_revision(bridge,runtime):
    manifest=read(bridge/"worker-v1/release/revision.json")
    rev=manifest.get("revision","")
    if not HEX.fullmatch(rev):raise ValueError("WORKER_RELEASE_NOT_READY")
    for name,expected in manifest["files"].items():
        if name.startswith("asr-model/"):continue
        p=runtime.joinpath(*safe_parts(name))
        if digest(checked_file(p))!=expected:raise ValueError("WORKER_RELEASE_OUTDATED")
    return rev
def compute_task_id(job,scope,stage,attempt,deadline,rev,source_sha,admission_sha,plan_sha=None):
    identity=json.dumps([job,scope,stage,attempt,float(deadline),rev,source_sha,admission_sha,plan_sha])
    return hashlib.sha256(identity.encode()).hexdigest()
def read_task_lease(bridge,task_id):
    if not HEX.fullmatch(str(task_id or "")):return None
    p=pathlib.Path(bridge)/"worker-v1/tasks"/task_id/"lease.json"
    try:
        if p.is_symlink() or not p.is_file():return None
        data=read(p)
        return data if isinstance(data,dict) else None
    except (OSError,ValueError):return None
def read_lease(bridge,runtime,jobdir,job,scope,stage,attempt,deadline):
    if deadline is None:return None
    try:
        rev=release_revision(bridge,runtime)
        source_sha=digest(checked_file(jobdir/"production_package.json"))
        admission_sha=digest(checked_file(jobdir/"admission.json"))
        plan_sha=digest(checked_file(jobdir/"edit_plan.json")) if stage=="RENDERING" else None
        tid=compute_task_id(job,scope,stage,attempt,deadline,rev,source_sha,admission_sha,plan_sha)
    except (OSError,ValueError):return None
    return read_task_lease(bridge,tid)
def dispatch(bridge,runtime,jobdir,job,scope,stage,attempt,deadline,analysis=None,output=None,work=None):
    import scope_registry
    owner=scope_registry.get(bridge,scope)["userId"]
    rev=release_revision(bridge,runtime)
    expires=float(deadline or time.time()+7200)
    if expires<=time.time():raise TimeoutError("WORKER_DEADLINE")
    source=checked_file(jobdir/"production_package.json")
    admission=checked_file(jobdir/"admission.json")
    plan=checked_file(jobdir/"edit_plan.json") if stage=="RENDERING" else None
    task=compute_task_id(job,scope,stage,attempt,expires,rev,digest(source),digest(admission),digest(plan) if plan else None)
    base=bridge/"worker-v1/tasks";base.mkdir(mode=0o700,parents=True,exist_ok=True)
    d=base/task
    if not (d/"request.json").is_file():
        if d.exists():raise RuntimeError("INCOMPLETE_WORKER_DISPATCH")
        expected_bytes=sum(x.stat().st_size for x in (jobdir/"assets").rglob("*") if x.is_file())
        if analysis is not None and stage=="RENDERING":
            expected_bytes+=sum(x.stat().st_size for x in analysis.rglob("*") if x.is_file())
        if expected_bytes>LIMIT or shutil.disk_usage(base).free<expected_bytes+2*1024**3:
            raise ValueError("WORKER_SPOOL_STORAGE_LOW")
        with tempfile.TemporaryDirectory(prefix="stage-",dir=base) as folder:
            tmp=pathlib.Path(folder);ready=tmp/"ready";ready.mkdir(mode=0o700)
            package=ready/"input.zip"
            with zipfile.ZipFile(package,"x",compression=zipfile.ZIP_STORED,allowZip64=True) as z:
                z.writestr("request-spec.json",json.dumps({"stage":stage,"outputName":output.name if output else None}))
                archive_files(z,jobdir,[source,admission]+[p for p in (jobdir/"assets").rglob("*") if p.is_file()])
                if plan:
                    archive_files(z,jobdir,[plan])
                    for p in sorted(analysis.rglob("*")):
                        if p.is_file():
                            checked_file(p);rel=p.relative_to(analysis).as_posix();safe_parts(rel)
                            z.write(p,"analysis/"+rel)
            if package.stat().st_size>LIMIT:raise ValueError("WORKER_INPUT_TOO_LARGE")
            desc={"taskId":task,"jobId":job,"userId":owner,"scope":scope,"stage":stage,"revision":rev,"bytes":package.stat().st_size,"sha256":digest(package),"deadline":expires}
            (ready/"request.json").write_text(json.dumps(desc));(ready/"request.json").chmod(0o600)
            os.rename(ready,d)
    result=d/"result.json"
    if not result.is_file():return False
    r=read(result)
    if r.get("taskId")!=task or not re.fullmatch(r"[a-f0-9-]{36}",r.get("leaseId","")):raise ValueError("INVALID_WORKER_RESULT")
    zpath=checked_file(d/r["leaseId"]/"output.zip")
    if zpath.stat().st_size!=r["bytes"] or digest(zpath)!=r["sha256"]:raise ValueError("WORKER_RESULT_HASH_MISMATCH")
    with tempfile.TemporaryDirectory(prefix="receive-",dir=jobdir) as folder:
        temp=pathlib.Path(folder);extract_output(zpath,temp)
        if (temp/"error.json").is_file():
            stage_log=temp/"stage.log"
            if stage_log.is_file() and not stage_log.is_symlink():
                prefix="render" if stage=="RENDERING" else "analysis"
                log_target=jobdir/f"{prefix}-{attempt}.log"
                try:
                    shutil.copyfile(stage_log,log_target)
                    log_target.chmod(0o600)
                except OSError:
                    pass
            raise RuntimeError(str(read(temp/"error.json").get("error","REMOTE_MEDIA_FAILED"))[:200])
        if stage=="ANALYZING":
            a=temp/"analysis"
            if not (a/"analysis_manifest.json").is_file():raise ValueError("MISSING_REMOTE_ANALYSIS")
            m=read(a/"analysis_manifest.json")
            if m.get("package_sha256")!=digest(source):raise ValueError("ANALYSIS_PACKAGE_HASH_MISMATCH")
            expected={row["source_id"]:row["file_sha256"] for row in read(source)["sources"]}
            entries=m.get("sources",[])
            if len(entries)!=len(expected) or {item["source_id"]:item["source_sha256"] for item in entries}!=expected:
                raise ValueError("ANALYSIS_SOURCE_SET_MISMATCH")
            for item in entries:
                sid=item["source_id"];safe_parts(sid)
                if set(item["files"])!={"metadata.json","transcript.json","silences.json","factcheck_ocr.json"}:
                    raise ValueError("ANALYSIS_EVIDENCE_MISSING")
                for name,h in item["files"].items():
                    safe_parts(name)
                    if digest(checked_file(a/sid/name))!=h:raise ValueError("ANALYSIS_FILE_HASH_MISMATCH")
            if analysis.exists():raise ValueError("ANALYSIS_ALREADY_EXISTS")
            os.rename(a,analysis)
        else:
            vid=checked_file(temp/output.name);render=temp/"render";m=read(render/"edit_manifest.json")
            if m.get("status")!="AWAITING_QC" or m.get("publication_ready") is not False or m.get("package_sha256")!=digest(source) or m.get("plan_sha256")!=digest(plan) or m.get("artifact",{}).get("sha256")!=digest(vid):raise ValueError("REMOTE_RENDER_MANIFEST_MISMATCH")
            if output.exists() or work.exists():raise ValueError("OUTPUT_ALREADY_EXISTS")
            os.rename(render,work);os.rename(vid,output)
    # Preserve result evidence. A consumed marker stops it being offered again.
    (d/"consumed").touch(mode=0o600)
    # Only remove our temporary transfer copies, after the verified artifacts are in
    # the original job directory. Keep both JSON receipts; never delete job media.
    for copy in (d/"input.zip",zpath):
        try:copy.unlink()
        except OSError:pass
    return True

