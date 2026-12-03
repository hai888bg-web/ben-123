"""Trusted deployment-owned scope registration; no tenant IDs are compiled in."""
import hashlib, json, os, pathlib, re
KEY=re.compile(r"[0-9a-f]{64}\Z")
ROLES={"Sỹ","Trang","Huy","Duy"}
def key(user_id,space_id):
 if not all(isinstance(x,str) and 0<len(x)<=200 and "|" not in x for x in (user_id,space_id)):raise ValueError("INVALID_SCOPE")
 return hashlib.sha256((user_id+"|"+space_id).encode()).hexdigest()
def get(bridge,scope):
 if not KEY.fullmatch(scope):raise ValueError("INVALID_SCOPE")
 p=bridge/"scopes"/(scope+".json")
 if not p.is_file() or p.is_symlink() or p.stat().st_mode&0o077:raise ValueError("SCOPE_NOT_REGISTERED")
 s=json.loads(p.read_text())
 if s.get("version")!=1 or key(s["userId"],s["spaceId"])!=scope or set(s.get("bots",{}).values())!=ROLES or len(s["bots"])!=4:raise ValueError("INVALID_SCOPE_REGISTRY")
 return s
def registered(bridge):
 for p in (bridge/"scopes").glob("*.json"):
  try:yield p.stem,get(bridge,p.stem)
  except (OSError,ValueError,KeyError,TypeError):continue
