#!/usr/bin/env python3
"""Apply owner-approved 30–50% server acceptance to an extracted V3 runtime.
Run after extracting the original skill ZIP. The original ZIP/checksum is unchanged.
"""
import argparse, os, pathlib, tempfile
def apply(runtime):
    p=pathlib.Path(runtime)/"scripts/contract.py"
    old=p.read_text()
    if "MIN_RATIO, MAX_RATIO = .30, .50" in old:
        print("ALREADY_APPLIED"); return
    target="MIN_RATIO, MAX_RATIO = .35, .45"
    check="MIN_RATIO*duration-1e-6 <= kept <= MAX_RATIO*duration+1e-6"
    if old.count(target)!=1 or old.count(check)!=1:
        raise SystemExit("UNEXPECTED_CONTRACT_VERSION")
    new=old.replace(target,"# Owner policy: target 35–45%; accepted 30–50%.\nTARGET_MIN_RATIO, TARGET_MAX_RATIO = .35, .45\nMIN_RATIO, MAX_RATIO = .30, .50\nRATIO_ROUNDING_SECONDS = .001").replace(check,"MIN_RATIO*duration-RATIO_ROUNDING_SECONDS <= kept <= MAX_RATIO*duration+RATIO_ROUNDING_SECONDS")
    compile(new,str(p),"exec")
    with tempfile.NamedTemporaryFile(dir=p.parent,delete=False) as f:
        f.write(new.encode()); temp=pathlib.Path(f.name)
    temp.chmod(p.stat().st_mode & 0o777)
    os.replace(temp,p)
    print("RETENTION_POLICY_APPLIED")
if __name__=="__main__":
    a=argparse.ArgumentParser();a.add_argument("runtime");apply(a.parse_args().runtime)
