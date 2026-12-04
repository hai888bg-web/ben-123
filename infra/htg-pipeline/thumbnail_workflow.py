"""Trusted post-render thumbnail, bound to one exact QC-approved render."""
import base64
import hashlib
import os
import re
import tempfile
import workflow as w

MAX_JPEG=200_000

def key(scope,job):
    return hashlib.sha256((scope+"|"+job).encode()).hexdigest()

def input_doc(job):
    p=w.safe_job(job);r=w.state(job)
    rec=w.read(p/"render-receipt.json")
    manifest=(p/rec["manifest"]).resolve()
    if p.resolve() not in manifest.parents or w.digest(manifest)!=rec["manifest_sha256"]:
        raise ValueError("THUMBNAIL_RENDER_MISMATCH")
    original=manifest.parent/"thumbnail-original.jpg"
    if original.is_symlink() or not original.is_file():raise ValueError("THUMBNAIL_ORIGINAL_MISSING_FROM_WORKER")
    data=original.read_bytes()
    _jpeg(data)
    return {"job_id":job,"scope":r["scope"],"artifact_sha256":rec["sha256"],
            "original_sha256":hashlib.sha256(data).hexdigest(),
            "package_sha256":w.digest(p/"production_package.json"),
            "image_base64":base64.b64encode(data).decode("ascii")}

def _jpeg(data):
    if not 100<len(data)<=MAX_JPEG or not data.startswith(b"\xff\xd8") or not data.endswith(b"\xff\xd9"):
        raise ValueError("INVALID_THUMBNAIL_JPEG")

def prepare(job):
    doc=input_doc(job)
    w.jsonwrite(w.BRIDGE/"thumbnail-inputs"/(key(doc["scope"],job)+".json"),doc)

def accept(job,scope,payload):
    with w.job_lock(job):
        r=w.state(job)
        if r["scope"]!=scope or r["state"]!="WAITING_THUMBNAIL":raise ValueError("THUMBNAIL_STALE_JOB")
        doc=input_doc(job)
        for field in ("artifact_sha256","original_sha256","package_sha256"):
            if payload.get(field)!=doc[field]:raise ValueError("THUMBNAIL_STALE_RENDER")
        if payload.get("error"):
            w.jsonwrite(w.safe_job(job)/"thumbnail-error.json",{"reason":str(payload["error"])[:100]})
            w.move(job,"BLOCKED_QC","THUMBNAIL_"+str(payload["error"])[:100],source="WAITING_THUMBNAIL")
            return {"status":"BLOCKED_QC"}
        data=base64.b64decode(payload["image_base64"],validate=True);_jpeg(data)
        output=w.safe_job(job)/"thumbnail-ai.jpg"
        receipt_path=w.safe_job(job)/"thumbnail-final.json"
        if receipt_path.is_file():
            verified(job)
            return {"status":"THUMBNAIL_READY"}
        with tempfile.NamedTemporaryFile(dir=output.parent,delete=False) as f:
            tmp=f.name;f.write(data);f.flush();os.fsync(f.fileno())
        os.chmod(tmp,0o600);os.replace(tmp,output)
        receipt={k:doc[k] for k in ("job_id","scope","artifact_sha256","original_sha256","package_sha256")}
        receipt.update({"thumbnail_sha256":w.digest(output),"thumbnail_id":"ai-"+job,
                        "width":1280,"height":720,"ai_edited":True,"created_at":w.now()})
        w.jsonwrite(receipt_path,receipt)
        from parallel_pipeline import asset_ready
        asset_ready()
        return {"status":"THUMBNAIL_READY","thumbnail_sha256":receipt["thumbnail_sha256"]}

def verified(job):
    p=w.safe_job(job);receipt=w.read(p/"thumbnail-final.json");doc=input_doc(job)
    for field in ("job_id","scope","artifact_sha256","original_sha256","package_sha256"):
        if receipt.get(field)!=doc[field]:raise ValueError("THUMBNAIL_STALE_RENDER")
    file=p/"thumbnail-ai.jpg"
    if file.is_symlink() or not file.is_file() or w.digest(file)!=receipt.get("thumbnail_sha256") or receipt.get("ai_edited") is not True:
        raise ValueError("THUMBNAIL_HASH_MISMATCH")
    _jpeg(file.read_bytes())
    return {"thumbnail_id":receipt["thumbnail_id"],"file_sha256":receipt["thumbnail_sha256"],
            "width":1280,"height":720,"ai_edited":True,"status":"READY"},file
