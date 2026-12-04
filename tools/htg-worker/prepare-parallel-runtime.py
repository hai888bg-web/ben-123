#!/usr/bin/env python3
"""Prepare revision-3 renderer in an explicitly selected, stopped/staged runtime."""
import argparse
import pathlib
import shutil
import tempfile
import os

REPO=pathlib.Path(__file__).resolve().parents[2]

def transform(render):
    patches=[
        ("MANIFEST_VERSION, VOICE_PROFILE, MIN_SECONDS, MAX_SECONDS, TIME_TOLERANCE,",
         "MANIFEST_VERSION, VOICE_PROFILE, MIN_SECONDS, MAX_SECONDS, TIME_TOLERANCE, programme_limits,"),
        ("verdict=post_render_verdict(duration,concat_delta,concat_total,clean,av_delta)",
         "min_seconds,max_seconds=programme_limits(package)\n    verdict=post_render_verdict(duration,concat_delta,concat_total,clean,av_delta,min_seconds,max_seconds)"),
        ('"min_seconds":MIN_SECONDS,\n                    "max_seconds":MAX_SECONDS,',
         '"min_seconds":min_seconds,\n                    "max_seconds":max_seconds,'),
    ]
    for old,new in patches:
        if new in render:continue
        if render.count(old)!=1:raise RuntimeError("UNSUPPORTED_RUNTIME_RENDERER_REVISION")
        render=render.replace(old,new)
    compile(render,"render_edit.py","exec")
    return render

def prepare(runtime):
    scripts=runtime/"scripts"
    destination=scripts/"contract.py";renderer=scripts/"render_edit.py"
    for file in (destination,renderer):
        if not file.is_file() or file.is_symlink():raise ValueError("INVALID_RUNTIME")
    updated=transform(renderer.read_text())
    contract=(REPO/"infra/htg-pipeline/contract.py").read_text()
    compile(contract,"contract.py","exec")
    # Preserve the original files; caller chooses a stopped/staged runtime.
    for file,content in ((destination,contract),(renderer,updated)):
        backup=file.with_suffix(".py.pre-parallel")
        if not backup.exists():shutil.copy2(file,backup)
        with tempfile.NamedTemporaryFile(dir=scripts,delete=False,mode="w") as f:
            tmp=f.name;f.write(content);f.flush();os.fsync(f.fileno())
        os.chmod(tmp,0o600);os.replace(tmp,file)

if __name__=="__main__":
    p=argparse.ArgumentParser();p.add_argument("--runtime",required=True,type=pathlib.Path)
    a=p.parse_args();prepare(a.runtime.resolve(strict=True))
    print("REVISION_3_RUNTIME_PREPARED")
