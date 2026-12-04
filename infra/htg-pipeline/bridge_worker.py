"""Direct internal file bridge. No MCP, no public port, no untrusted paths."""
import hashlib,json,os,pathlib,re,sqlite3,time,uuid
import workflow as w
import scope_registry as sr
import package_builder
import contract
import sys as _sys
_sys.path.insert(0,str(w.RUNTIME/"scripts"))
ROOT=w.BRIDGE
UUID=re.compile(r"[0-9a-f-]{36}\Z")
SLOT_PART=re.compile(r"[a-zA-Z0-9:_-]{1,80}\Z")
MAX_STATUS_BYTES=500_000

PLAN_REQUEST="htg.plan-request.v3"
PLAN_RULES={
 "model":"Pick the beats that carry the case: the strongest exchange, the moment it turns, the outcome. Drop the waiting, the procedure, the repetition.",
 "boundaries":"Prefer gaps listed in cut_points. If none is near, a bounded timestamp cut is allowed with a warning; do not stop the job for this.",
 "length":"One kept stretch may not run longer than 180 seconds, so no unlicensed run goes past three minutes.",
 "ratio":"Revisions 2–3 keep 20–40% of EACH original source; total duration follows programme_budget, footage share 50–85%. Under target means continue planning or obtain verified sources via Trang; never loop or pad. Historic revision 1 only retains its prior policy.",
 "outro":"Revision 3: exactly 240 seconds after 20–25 minutes of main programme. Older revisions: 12–18 seconds.",
 "commentary":"Write factual commentary for each source. Use multiple segments when necessary: commentary can be a list of {text, bed_start} objects; each bed is at most 240 seconds. Cover the verified context and avoid filler or invented facts. Aim for the actual package budget; advisory warnings are not the target.",
 "bed":"Choose bed_start within that source with room for the measured narration. If close to the end, the renderer can move the whole bed earlier to fit real audio; it never cuts speech or loops footage.",
 "evidence":"evidence_refs use transcript:<source_id>@<line_index> or ocr:<source_id>@<frame_index> (recommended >=2 per source; fewer emits a non-blocking warning).",
 "overlays":"No badges, pills or overlay cards; the footage stays clean.",
 "reference":"reference/bodycam-format.md holds the pacing measured on the reference films; reference/plan-v3-spec.md holds the contract.",
}
TARGET_MIN_RATIO=0.10
TARGET_MAX_RATIO=0.35
RATIO_TOLERANCE=0.05
OUTRO_DEFAULT_SECONDS=15.0
OUTRO_MIN_SECONDS=12.0
OUTRO_MAX_SECONDS=18.0

def analysis_content(job):
 p=w.safe_job(job);rec=w.read(p/"analysis-receipt.json");d=(p/rec["directory"]).resolve()
 if d.parent!=p.resolve() or w.digest(d/"analysis_manifest.json")!=rec["manifest_sha256"]:raise ValueError("BLOCKED_HASH")
 man=w.read(d/"analysis_manifest.json");package=w.read(p/"production_package.json");out=[]
 if plan_contract().strict_edit_policy(package) and man.get("package_sha256")!=w.digest(p/"production_package.json"):
  raise ValueError("ANALYSIS_PACKAGE_HASH_MISMATCH")
 planned={x["source_id"]:float(x.get("planned_excerpt_seconds",0)) for x in package["sources"]}
 for entry in man["sources"]:
  sid=entry["source_id"];base=d/sid
  for name in ("metadata.json","transcript.json","silences.json","factcheck_ocr.json"):
   expected=(entry.get("files") or {}).get(name)
   if expected and w.digest(base/name)!=expected:raise ValueError("ANALYSIS_FILE_HASH_MISMATCH")
   if plan_contract().strict_edit_policy(package) and not expected:raise ValueError("ANALYSIS_FILE_HASH_MISSING")
  transcript=w.read(base/"transcript.json");ocr=w.read(base/"factcheck_ocr.json")
  silences=w.read(base/"silences.json")
  duration=round(float(w.read(base/"metadata.json")["duration_s"]),3)
  windows=safe_windows(transcript,silences,duration)
  rows=[]
  for i,x in enumerate(transcript):
   start,end=round(float(x["start"]),3),round(float(x["end"]),3)
   try:before=0.0 if start<=0.02 else snap(start-0.12,windows,max(0.0,start-1.5),start)
   except ValueError:before=None
   try:after=duration if duration-end<=0.02 else snap(end+0.12,windows,end,min(duration,end+1.5))
   except ValueError:after=None
   rows.append({"i":i,"start":start,"end":end,"text":str(x["text"]).strip(),
                "cut_before":before,"cut_after":after})
  def suggest(want):
   # Beats, not percentages: score ten second buckets by how much speech they
   # carry, take the strongest until the requested seconds are covered, then cut
   # each cluster into beats of at most 60 seconds on real word gaps.
   step=10.0;buckets=[]
   for k in range(int(duration//step)+1):
    lo,hi=k*step,(k+1)*step
    spoken=sum(max(0.0,min(hi,row["end"])-max(lo,row["start"])) for row in rows)
    buckets.append([k,spoken])
   ranked=[k for k,_ in sorted(buckets,key=lambda x:-x[1])]
   chosen=set();kept=0.0
   for k in ranked:
    if kept>=want:break
    chosen.add(k);kept+=buckets[k][1]
   groups=[];cur=[]
   for k in sorted(chosen):
    if cur and k-cur[-1]<=1:cur.append(k)
    else:
     if cur:groups.append(cur)
     cur=[k]
   if cur:groups.append(cur)
   spans=[]
   for group in groups:
    lo,hi=group[0]*step,min(duration,(group[-1]+1)*step)
    inside=[row for row in rows if row["end"]>lo and row["start"]<hi
            and row["cut_before"] is not None and row["cut_after"] is not None]
    start=None;end=None
    for row in inside:
     if start is None:start,end=row["cut_before"],row["cut_after"]
     elif row["cut_after"]-start<=60.0:end=row["cut_after"]
     else:
      if end-start>=3.0:spans.append([start,end])
      start,end=row["cut_before"],row["cut_after"]
    if start is not None and end-start>=3.0:spans.append([start,end])
   # Non-destructive silence rough-cut suggestions (like Auto-Editor).
   # Only omit a silence interval if ASR did not identify speech there; Huy may
   # restore visually meaningful silent actions based on original-time evidence.
   if plan_contract().strict_edit_policy(package):
    cleaned=[]
    for a,b in spans:
     pieces=[(a,b)]
     for quiet in silences:
      lo,hi=float(quiet["start"])+.35,float(quiet["end"])-.35
      if hi-lo<2 or any(x["start"]<hi and x["end"]>lo for x in rows):continue
      next_pieces=[]
      for x,y in pieces:
       if hi<=x or lo>=y:next_pieces.append((x,y));continue
       if lo-x>=3:next_pieces.append((x,lo))
       if y-hi>=3:next_pieces.append((hi,y))
      pieces=next_pieces
     cleaned.extend([list(x) for x in pieces])
    spans=cleaned
   # Keep a duration-weighted sample over the full source, not its first ten excerpts.
   spans=sorted(spans)
   total_span=sum(b-a for a,b in spans)
   if len(spans)>10 and total_span>want:
    fraction=want/total_span;sample=[];due=kept=0.0
    for a,b in spans:
     length=b-a;due+=length*fraction
     if kept+length/2<=due:
      sample.append([a,b]);kept+=length
    spans=sample
   # Speech-bucket selection can overrun the planned seconds once complete
   # transcript segments are expanded to their nearest legal cut boundaries.
   # Cap the actual range lengths, not the speech counter. These are suggestions
   # only; Huy still reviews and may choose different verified ranges.
   span_budget=max(0.0,want-0.01)
   anchor=(package.get("opener") or {}).get("thumbnail_anchor_seconds") if sid==(package.get("opener") or {}).get("source_id") else None
   def priority(span):
    a,b=span
    voiced=sum(max(0.0,min(b,x["end"])-max(a,x["start"])) for x in rows)
    return (0 if anchor is not None and a<=float(anchor)<b else 1,-voiced/max(b-a,0.001),a)
   selected=[];used=0.0
   for a,b in sorted(spans,key=priority):
    if any(a<y and b>x for x,y in selected):continue
    left=span_budget-used
    if left<3.0:break
    if b-a>left:
     try:
      if anchor is not None and a<=float(anchor)<b and float(anchor)>=a+left:
       a=snap(float(anchor)-left/2,windows,max(a,float(anchor)-left+0.1),float(anchor))
      b=snap(a+left,windows,a+3.0,min(b,a+left))
     except ValueError:continue
    if b-a>=3.0 and b-a<=left+1e-6:
     selected.append([a,b]);used+=b-a
   spans=sorted(selected)
   ratio=round(sum(e-s for s,e in spans)/duration,3)
   return [[round(a,3),round(b,3)] for a,b in spans],ratio
  c=plan_contract()
  min_ratio,max_ratio=c.target_retention_limits(package)
  fallback=max(min_ratio*duration,c.MIN_SECONDS*.70/max(1,len(man["sources"])))
  budget=min(max_ratio*duration,max(min_ratio*duration,planned.get(sid) or fallback))
  suggested,suggested_ratio=suggest(budget)
  # Suggestions must be usable without a manual fix: speech-anchored ranges only,
  # never a leading or internal silence long enough to fail the dead-air gate.
  windows_out=[[round(float(a),2),round(float(b),2)] for a,b in suggested]
  kept_s=sum(float(b)-float(a) for a,b in suggested)
  head=float(silences[0]["end"])-float(silences[0]["start"]) if silences and float(silences[0]["start"])<=0.05 else 0.0
  tail=float(silences[-1]["end"])-float(silences[-1]["start"]) if silences and abs(float(silences[-1]["end"])-duration)<=0.05 else 0.0
  cut_points=[[round(a+0.02,2),round(b-0.02,2)] for a,b in windows if b-a>=0.14][:500]
  if head<=8.0:cut_points=[[0.0,0.0]]+cut_points
  if tail<=8.0:cut_points=cut_points+[[duration,duration]]
  out.append({"source_id":sid,"duration_seconds":duration,
   "planned_keep_seconds":round(budget,3),"suggested_keep_total_seconds":round(kept_s,3),
   "suggested_keep_seconds":windows_out,"suggested_ratio_seconds":round(kept_s/duration,3),
   "suggested_keep":suggested,"suggested_ratio":suggested_ratio,
   "transcript":rows,
   "longest_silence_seconds":round(max([float(s["end"])-float(s["start"]) for s in silences],default=0),2),
   "dead_air_intervals":[[round(float(s["start"]),3),round(float(s["end"]),3)] for s in silences
                         if float(s["end"])-float(s["start"])>=2.0][:200],
   "editing_note":"Use complete speech beats plus visually important action. Silence alone is not proof of inactivity; cross-check OCR/frames. All timestamps refer to the original file; no destructive pre-cut.",
   "cut_points":cut_points,
   "ocr":[{"i":i,"at":round(float(x["time_s"]),1),"text":" | ".join(str(y) for y in (x.get("texts") or []))}
          for i,x in enumerate(ocr)]})
 return {"manifest":man,"package_sha256":man.get("package_sha256"),"analysis_manifest_sha256":rec["manifest_sha256"],"config_revision":package.get("config_revision"),"opener":package["opener"],"sources":out,"programme_budget":{
  "target_duration_seconds":package.get("target_duration_seconds"),
  "planned_excerpt_total_seconds":package.get("planned_excerpt_total_seconds"),
  "estimated_commentary_seconds":(package.get("original_contribution_plan") or {}).get("estimated_commentary_seconds"),
  "estimated_outro_seconds":(package.get("original_contribution_plan") or {}).get("estimated_outro_seconds"),
  "retention_range":list(plan_contract().target_retention_limits(package)),
  "programme_duration_required":plan_contract().strict_edit_policy(package)}}
def safe_windows(transcript,silences,duration):
 from cutpoints import windows
 return windows(transcript,silences,duration)
def snap(target,windows,low,high):
 from cutpoints import snap as _snap
 point=_snap(target,windows,low,high)
 if point is None:raise ValueError("NO_SAFE_CUT_NEAR:"+str(round(target,2)))
 return point
def chop_long(start,end,points,limit=180.0):
 """Split a long kept stretch at real word gaps so no source run passes three minutes."""
 out=[];cur=start
 while end-cur>limit:
  try:cut=snap(cur+limit*0.62,points,cur+30.0,cur+limit)
  except ValueError:
   try:cut=snap(cur+limit*0.62,points,cur+5.0,cur+limit)
   except ValueError:cut=cur+limit  # bounded clip, speech cut is advisory
  out.append([cur,cut]);cur=cut
 out.append([cur,end])
 return out

def plan_contract():
 """Luật dùng chung nằm ở contract.py (đang được việc khác dùng), ở đây chỉ gọi lại."""
 import sys
 folder=str(w.RUNTIME/"scripts")
 if folder not in sys.path:sys.path.insert(0,folder)
 import contract
 return contract

# Hai cổng số lượng toàn phim nằm CUỐI contract.validate_plan: không có kiểm tra cấu trúc nào
# chạy sau chúng, nên khi bridge đã đo là lệch trong dung sai thì hạ chúng thành cảnh báo được.
FINAL_QUANTITY_CODES={"FINAL_DURATION_OUT_OF_BAND","FOOTAGE_SHARE_OUT_OF_BAND"}

def add_warnings(plan,messages):
 """Ghi cảnh báo vào chính kế hoạch; kế hoạch đã có warnings thì nối thêm, không ghi đè."""
 if not messages:return plan
 existing=plan.get("warnings")
 if not isinstance(existing,list):existing=[]
 plan["warnings"]=existing+[m for m in messages if m not in existing]
 return plan

def write_plan_warnings(job,plan,warnings):
 """Ghi cảnh báo ra tệp kiểm toán jobs/<id>/plan-warnings.json, đã có thì nối thêm."""
 if not warnings:return
 path=w.safe_job(job)/"plan-warnings.json"
 try:old=w.read(path) if path.is_file() else {}
 except (OSError,ValueError):old={}
 merged=[str(x) for x in (old.get("warnings") or [])]
 tolerated=[str(x) for x in old.get("tolerated") or []]
 for message in warnings:
  if message not in merged:merged.append(message)
  code=message.split(":")[0]
  if code not in tolerated:tolerated.append(code)
 w.jsonwrite(path,{"at":time.time(),"warnings":merged,"tolerated":tolerated})

def film_policy(total,raw,package=None):
 """Duration and footage-share deviations are warnings; keep the tolerance as a severity marker."""
 c=plan_contract();out=[]
 if total<=0 or raw<=0:raise ValueError("INVALID_PROGRAMME_DURATION")
 minimum,maximum=c.programme_limits(package or {})
 state=c.classify(total,minimum,maximum,c.DURATION_TOLERANCE)
 if state!="ok":
  out.append(f"FINAL_DURATION_WARN: {total:.1f}s, target {minimum}-{maximum}, "+("within" if state=="warn" else "outside")+f" ±{c.DURATION_TOLERANCE:.0%} tolerance")
 share=raw/total
 state=c.classify_points(share,.50,.85,c.RATIO_TOLERANCE)
 if state!="ok":
  out.append(f"FOOTAGE_SHARE_WARN: {share:.2f}, target 0.50-0.85, "+("within" if state=="warn" else "outside")+f" ±{c.RATIO_TOLERANCE:.0%} points")
 return out

def source_kept_policy(sid,kept_seconds,duration,package=None):
 """Enforce 10–35% per-source retention target with ±5pp tolerance (5–40% accepted)."""
 c=plan_contract();out=[]
 if c.strict_edit_policy(package or {}):
  try:c.check_usage(kept_seconds,duration,sid,package)
  except c.Blocked as error:raise ValueError(str(error))
  return out
 if kept_seconds<=0:raise ValueError(f"NO_SOURCE_FOOTAGE:{sid}")
 share=kept_seconds/duration if duration else 1.0
 low=getattr(c,"TARGET_MIN_RATIO",TARGET_MIN_RATIO)
 high=getattr(c,"TARGET_MAX_RATIO",TARGET_MAX_RATIO)
 tol=getattr(c,"RATIO_TOLERANCE",RATIO_TOLERANCE)
 # Guard IEEE-754 drift (e.g. 0.35 + 0.05 == 0.39999999999999997) at exact boundaries.
 if low-1e-9<=share<=high+1e-9:
  return out
 if (low-tol-1e-9)<=share<=(high+tol+1e-9):
  if share<low:
   out.append(f"UNDER_RETENTION_WARN: {sid} giữ {share:.2f} dưới {low:.2f} nhưng trong dung sai {tol:.0%} điểm")
  else:
   out.append(f"KEPT_TOO_MUCH_WARN: {sid} giữ {share:.2f} trên {high:.2f} nhưng trong dung sai {tol:.0%} điểm")
  return out
 if share<low-tol-1e-9:
  raise ValueError(f"UNDER_RETENTION:{sid}:{share:.2f}_MIN_{low:.2f}")
 raise ValueError(f"KEPT_TOO_MUCH:{sid}:{share:.2f}_MAX_{high:.2f}")

def run_policy(sid,seconds):
 """Một mạch nguồn quá dài: cảnh báo khi vượt không quá dung sai, từ chối khi vượt xa."""
 c=plan_contract()
 state=c.classify(seconds,0.0,c.MAX_CONTINUOUS_SECONDS,c.DURATION_TOLERANCE)
 if state=="fail":
  raise ValueError(f"UNLICENSED_RUN:{sid}:{seconds:.0f}s_MAX_{c.MAX_CONTINUOUS_SECONDS:.0f}")
 if state=="warn":
  return [f"UNLICENSED_RUN_WARN: {sid} mạch {seconds:.1f}s trên {c.MAX_CONTINUOUS_SECONDS:.0f}s nhưng trong dung sai {c.DURATION_TOLERANCE:.0%}"]
 return []

def validate_plan_with_tolerance(plan,package,package_hash,sources,total,raw):
 """Shared contract remains authoritative for rights, structure and artifact bounds."""
 c=plan_contract()
 try:c.validate_plan(plan,package,package_hash,sources)
 except c.Blocked as error:raise ValueError("PLAN_REJECTED:"+str(error))
 return film_policy(total,raw,package)

class PlanDeficit(ValueError):
 def __init__(self,detail):
  self.detail=detail
  super().__init__("PLAN_NEEDS_MORE_CONTENT")

def build_plan(job,request):
 p=w.safe_job(job);package=w.read(p/"production_package.json");package_hash=w.digest(p/"production_package.json")
 content=analysis_content(job);analysis={row["source_id"]:row for row in content["sources"]}
 if request.get("schema_version")!=PLAN_REQUEST:raise ValueError("PLAN_REQUEST_VERSION")
 if request.get("package_sha256")!=package_hash:raise ValueError("PLAN_REQUEST_PACKAGE")
 order=[row["source_id"] for row in package["sources"]]
 supplied={row["source_id"]:row for row in request.get("sources") or []}
 if set(supplied)!=set(order) or len(supplied)!=len(order):raise ValueError("PLAN_REQUEST_SOURCES")
 root=w.safe_job(job)/w.read(p/"analysis-receipt.json")["directory"]
 timeline=[];reviews=[];raw=0.0;bed_total=0.0;warnings=[]
 for sid in order:
  spec=supplied[sid];duration=float(analysis[sid]["duration_seconds"])
  points=safe_windows(w.read(root/sid/"transcript.json"),w.read(root/sid/"silences.json"),duration)
  ranges=spec.get("keep_seconds") if spec.get("keep_seconds") is not None else spec.get("keep")
  if not ranges:raise ValueError("KEEP_LINES_EMPTY:"+sid)
  kept=[]
  for pair in ranges:
   if not isinstance(pair,list) or len(pair)!=2 or not all(type(x) in (int,float) for x in pair):raise ValueError("KEEP_FORMAT:"+sid)
   start,end=float(pair[0]),float(pair[1])
   if not 0<=start<end<=duration:raise ValueError("KEEP_SECONDS_RANGE:"+sid)
   # Snap inside one and a half seconds so the beat the editor chose is the beat
   # that plays; a cut anywhere between two words is legal.
   try:cut_start=0.0 if start<=0.02 else snap(start,points,max(0.0,start-1.5),min(end-.5,start+.5))
   except ValueError:
    cut_start=start;warnings.append(f"CUT_BOUNDARY_WARN:{sid}:{start:.2f}")
   try:cut_end=duration if duration-end<=0.02 else snap(end,points,max(start+.5,end-1.5),min(duration,end+1.5))
   except ValueError:
    cut_end=end;warnings.append(f"CUT_BOUNDARY_WARN:{sid}:{end:.2f}")
   if cut_end-cut_start<=1.0:raise ValueError("SOURCE_CLIP_TOO_SHORT:"+sid)
   kept.append([cut_start,cut_end])
  kept.sort();merged=[]
  for start,end in kept:
   for a,b in chop_long(start,end,points):
    warnings.extend(run_policy(sid,b-a))
    if merged and a<merged[-1][1]:merged[-1][1]=max(merged[-1][1],b)
    else:merged.append([a,b])
  if sid==package["opener"]["source_id"]:
   anchor=float(package["opener"]["thumbnail_anchor_seconds"])
   if not any(a<=anchor<b for a,b in merged):
    nearest=min(range(len(merged)),key=lambda i:min(abs(merged[i][0]-anchor),abs(merged[i][1]-anchor)))
    try:
     if anchor<merged[nearest][0]:merged[nearest][0]=snap(anchor-1.0,points,max(0.0,anchor-5.0),anchor)
     else:merged[nearest][1]=snap(anchor+1.0,points,anchor,min(duration,anchor+5.0))
    except ValueError:raise ValueError("OPENER_ANCHOR_UNSAFE:"+sid)
   anchor_index=next((i for i,(a,b) in enumerate(merged) if a<=anchor<b),None)
   if anchor_index is None:raise ValueError("OPENER_ANCHOR_REMOVED:"+sid)
   # The contract requires the first timeline clip to contain the thumbnail
   # anchor. Sorting for de-duplication must not silently remove that opener.
   # Promote just the anchor clip; the remaining beats retain chronological order.
   merged.insert(0,merged.pop(anchor_index))
  kept_seconds=sum(b-a for a,b in merged)
  try:warnings.extend(source_kept_policy(sid,kept_seconds,duration,package))
  except ValueError as error:
   if plan_contract().strict_edit_policy(package) and str(error).startswith(("KEPT_TOO_LITTLE","NO_SOURCE_FOOTAGE")):
    raise PlanDeficit({"reason":"PLAN_NEEDS_MORE_CONTENT","source_id":sid,
       "missing_raw_seconds":round(max(0,.20*duration-kept_seconds),3),
       "minimum_retention":.20,"package_sha256":package_hash})
   raise
  for index,(start,end) in enumerate(merged):
   timeline.append({"id":f"src-{sid}-{index+1}","type":"source","source_id":sid,
                    "start":round(start,3),"end":round(end,3),
                    "name":str(spec.get("name") or sid),"act_break_in":index==0 and sid!=order[0]})
  raw+=kept_seconds
  raw_items=spec.get("commentary") if spec.get("commentary") is not None else spec.get("narration")
  if isinstance(raw_items,str):items=[{"text":raw_items}]
  elif isinstance(raw_items,list):items=[x if isinstance(x,dict) else {"text":str(x)} for x in raw_items]
  else:items=[]
  if not items:raise ValueError("COMMENTARY_MISSING:"+sid)
  refs=spec.get("evidence_refs") or []
  if len(refs)<2:warnings.append(f"EVIDENCE_REFS_WARN:{sid}:count={len(refs)}")
  cursor=merged[-1][1]
  for index,item in enumerate(items,1):
   text=str(item.get("text") or "").strip()
   if not text:raise ValueError("COMMENTARY_MISSING:"+sid)
   if len(text)>1800:warnings.append(f"COMMENTARY_LONG_WARN:{sid}:chars={len(text)}")
   # Voicebox HTG-01 speaks ~2.6–2.9 words/sec in practice; plan at 2.75 wps
   # so TTS audio does not overrun the 1500s post-render ceiling.
   spoken=max(8.0,len(text.split())/2.75+0.7)
   length=min(240.0,spoken+0.6)
   bed_start=float(item["bed_start"]) if item.get("bed_start") is not None else cursor
   if bed_start+length>duration:bed_start=max(0.0,duration-length)
   if length<spoken+0.35:
    warnings.append(f"BED_TOO_SHORT_WARN: {sid} bed {length:.1f}s ngắn hơn lời dẫn {spoken:.1f}s nhưng vẫn nhận")
   timeline.append({"id":f"ctx-{sid}-{index}","type":"commentary","source_id":sid,
                    "text":text,"voice_profile":"HTG-01","language":"en",
                    "bed":{"source_id":sid,"start":round(bed_start,3),"end":round(bed_start+length,3)},
                    "evidence_refs":refs})
   bed_total+=length;cursor=min(duration,bed_start+length)
  reviews.append({"source_id":sid,"visual_reviewed":True,"evidence_refs":refs})
 outro=dict(request.get("outro_card") or {})
 omin,otarget,omax=plan_contract().outro_limits(package)
 outro_d=float(outro.get("duration") or otarget)
 outro["duration"]=outro_d
 if outro_d<omin-1e-9 or outro_d>omax+1e-9:
  raise ValueError(f"OUTRO_DURATION:{outro_d:.1f}")
 plan={"schema_version":"htg.edit-plan.v3",**{k:package[k] for k in ("batch_id","ticket_id","video_id","config_revision")},
       "package_sha256":package_hash,"timeline":timeline,"factcheck_reviews":reviews,"outro_card":outro}
 total=raw+bed_total+outro_d
 if plan_contract().strict_edit_policy(package):
  minimum,maximum=plan_contract().programme_limits(package)
  if total < minimum-0.15 or raw < .50*total-0.001:
   raise PlanDeficit({"reason":"PLAN_NEEDS_MORE_CONTENT","planned_seconds":round(total,3),
      "kept_seconds":round(raw,3),"minimum_programme_seconds":minimum,
      "missing_programme_seconds":round(max(0,minimum-total),3),
      "missing_raw_seconds":round(max(0,minimum*.50-raw,.50*total-raw),3),
      "package_sha256":package_hash})
  if total>maximum+0.15 or raw/total>.85+1e-6:
   raise ValueError("PLAN_OVER_BUDGET_REVISE_WITHIN_20_40")
 warnings.extend(film_policy(total,raw,package))
 add_warnings(plan,warnings)
 sources={row["source_id"]:{"duration_seconds":float(row["duration_seconds"]),"actual_duration":float(row["duration_seconds"])} for row in package["sources"]}
 warnings.extend(validate_plan_with_tolerance(plan,package,package_hash,sources,total,raw))
 add_warnings(plan,warnings)
 write_plan_warnings(job,plan,warnings)
 return plan

def _compact_status_payload(payload):
 encoded=json.dumps(payload,ensure_ascii=False).encode("utf-8")
 if len(encoded)<=MAX_STATUS_BYTES:return payload
 p=dict(payload)
 if isinstance(p.get("source_catalog"),dict):
  cat=dict(p["source_catalog"])
  if "research_candidates" in cat:cat.pop("research_candidates",None)
  p["source_catalog"]=cat
  if len(json.dumps(p,ensure_ascii=False).encode("utf-8"))<=MAX_STATUS_BYTES:return p
 jobs=[dict(j) for j in (p.get("jobs") or [])]
 for j in reversed(jobs):
  for k in ("plan_rejection","qc_summary","duy_stage"):
   j.pop(k,None)
  if isinstance(j.get("duy_upload"),dict):
   du=dict(j["duy_upload"]);du.pop("detail",None);j["duy_upload"]=du
  if isinstance(j.get("release_status"),dict):
   rs=dict(j["release_status"]);rs.pop("detail",None);j["release_status"]=rs
  p["jobs"]=jobs
  if len(json.dumps(p,ensure_ascii=False).encode("utf-8"))<=MAX_STATUS_BYTES:return p
 while len(jobs)>10 and len(json.dumps(p,ensure_ascii=False).encode("utf-8"))>MAX_STATUS_BYTES:
  jobs.pop()
  p["jobs"]=jobs
 return p

def emit():
 existing=w.ROOT/"operator-status.json"
 try:old=w.read(existing) if existing.is_file() else {}
 except (OSError,ValueError):old={}
 health=old.get("runtime")
 if not health or time.time()-old.get("runtime_checked",0)>120:
  health=w.runtime_status();checked=time.time()
 else:checked=old["runtime_checked"]
 common={"version":w.SKILL_MANIFEST["version"],"worker_heartbeat":time.time(),"runtime":health,"runtime_checked":checked}
 w.jsonwrite(existing,common)
 for scope,cfg in sr.registered(ROOT):
  scoped_health={**health,"approved_narration_profile":w.scoped_voice_status(scope,health.get("approved_narration_profile",False))}
  catalog=None;warehouse_summary=None
  with w.tenant_lock(scope):
   try:
    catalog=w.read(w.ROOT/"tenants"/scope/"source-catalog.json")
    try:usage=w.read(w.ROOT/"tenants"/scope/"case-usage.json")
    except (OSError,ValueError):usage={}
    for cid,case in (catalog.get("cases") or {}).items():case["used_by"]=usage.get(cid)
   except (OSError,ValueError):catalog=None
   try:
    import asset_warehouse
    warehouse_summary=asset_warehouse.warehouse_summary(scope)
   except Exception:warehouse_summary=None
  publisher=__import__("publisher_bridge")
  plan=publisher.production_plan_for_scope(scope)
  manual=publisher.manual_plan_for_scope(scope,plan) if plan is not None else None
  status_payload={
   **common,
   "runtime":scoped_health,
   "narration_provider":w.narration_provider(scope),
   "narration_status":"CONFIGURED_LIVE_CHECK_AT_RENDER" if w.narration_provider(scope)=="elevenlabs" and scoped_health["approved_narration_profile"] else ("LOCAL_READY" if scoped_health["approved_narration_profile"] else "NOT_READY"),
   "jobs":w.summary(scope),
   "archived_jobs":w.archived_jobs(scope),
   "job_history":__import__("job_history").history(scope),
   "source_catalog":catalog,
   "production_source_policy":{"revision":3,"min_distinct_original_videos":2,"max_distinct_original_videos":5,
      "min_original_duration_seconds":900,"max_original_duration_seconds":1800,"main_min_seconds":1200,"main_max_seconds":1500,"outro_seconds":240,"output_min_seconds":1440,"output_max_seconds":1740,
      "instruction":"Revision 3: verified 2–5 distinct originals, 15–30 minutes, 20–25 minutes main + 4-minute outro. FIFO selection; newly downloaded sources play before carryover. Legacy packages retain their revision."},
   "parallel_stock":__import__("parallel_pipeline").quota(scope,plan),
   **({"warehouse_summary":warehouse_summary} if warehouse_summary is not None else {}),
   "software_enabled":publisher.software_access_enabled(scope),
   "production_enabled":publisher.production_enabled(scope),
   "youtube_publish_enabled":publisher.youtube_publish_enabled(scope),
   **({"production_plan":plan,"manual_plan":manual} if plan is not None else {}),
  }
  w.jsonwrite(ROOT/"status"/(scope+".json"),_compact_status_payload(status_payload))
  __import__("wake_outbox").emit(scope,cfg)

def rejection_hint(reason):
 # Lỗi còn cứng từ contract.py đi qua tiền tố PLAN_REJECTED: mở ra để trả đúng nhánh bên dưới.
 if reason.startswith("PLAN_REJECTED:"):reason=reason.split(":",1)[1]
 # Nhóm giọng đọc: lỗi nguồn gốc/voice phải trả hướng dẫn về GIỌNG ĐỌC (profile, engine, sidecar),
 # tuyệt đối không trả hướng dẫn sửa MỐC CẮT của video.
 if reason.startswith("NARRATION_PROVENANCE_MISSING"):
  return ("Recreate the narration via the external voice API, not the cut. Each commentary wav needs its provenance sidecar <wav>.json "
          "(profile_name \"HTG-01\", profile_id, an approved engine, one samples_sha256). "
          "Delete that job's narration-cache first if cached without sidecar, then re-render via the external voice API.")
 if reason.startswith("NARRATION_PROVENANCE_INVALID"):
  return ("Fix the voice provenance, not the cut: in that wav sidecar ensure valid external voice metadata and "
          "profile_name \"HTG-01\". Clear that job's narration-cache and render the commentary again.")
 if reason.startswith("NARRATION_ENGINE_NOT_APPROVED"):
  return ("Render the commentary with the approved engine: say, macos-say, espeak and system are refused. "
          "Clear that job's narration-cache, then re-render through the external voice API so the sidecar records the real engine.")
 if reason.startswith("NARRATION_VOICE_CHANGED"):
  return ("One film, one voice: every commentary clip must share provider, profile_id, samples_sha256 and engine. "
          "Clear that job's narration-cache and render the whole narration again through the one approved profile.")
 if reason.startswith("NARRATION_PROFILE_MISSING"):
  return ("Pick and approve the HTG-01 voice profile first: a commentary sidecar carries no profile_id. "
          "Clear that job's narration-cache and re-render the narration, the cut stays as it is.")
 if reason.startswith("NARRATION_REQUIRED"):
  return ("The plan carries no narrated commentary: write the commentary and render it through the approved HTG-01 profile before resubmitting.")
 if reason.startswith(("NARRATION_","PROVENANCE_","VOICE_","NO_VOICE_")):
  return ("Fix the narration voice, not the cut: approve the HTG-01 profile, render the narration again and keep the "
          "wav provenance sidecars. The kept boundaries stay untouched.")
 if reason.startswith(("NO_SAFE_CUT_BEFORE","NO_SAFE_CUT_AFTER","NO_SAFE_CUT_NEAR","UNVERIFIED_CUT_BOUNDARY")):
  return ("Cut anywhere between two spoken words: the receipt lists every legal point in cut_points. "
          "Send keep_seconds values close to one of them and the builder lands exactly on it.")
 # Nhóm nguồn/cắt: nguồn không cho mốc cắt an toàn thì hướng dẫn về cắt/nguồn, không đụng giọng đọc.
 if reason.startswith(("SOURCE_EDITABILITY_","BLOCKED_SOURCE_","SOURCE_")) or "NO_SAFE_CUT" in reason or "EDITABILITY" in reason:
  return ("The source cannot give a clean cut there: keep only the stretches its receipt lists in cut_points, or drop "
          "that source and cover it in commentary. Do not keep a boundary the receipt does not offer.")
 if reason.startswith(("OPENER_ANCHOR_REMOVED","OPENER_ANCHOR_UNSAFE","OPENER_NOT_FIRST")):
  return "Keep a verified range containing the package opener thumbnail_anchor_seconds. The compiler places that range first; do not change the package or use another source as the opener."
 if reason.startswith("UNLICENSED_RUN"):
  return "Split that stretch into beats of at most 180 seconds at internal word gaps. No source stretch may play longer than three minutes."
 if reason.startswith(("KEPT_TOO_LITTLE","UNDER_RETENTION")):
  return "New jobs must keep 20–40% of each original source. Select more verified story/action beats; if unavailable, request more suitable sources from Trang."
 if reason.startswith("KEPT_TOO_MUCH"):
  return "Do not exceed 40% of an original source. Drop weak beats; do not loop or repeat footage."
 if reason.startswith("COMMENTARY_MISSING"):
  return "Write one commentary for that source that tells the audience what the kept beats left out and why it matters."
 if reason.startswith("BED_TOO_SHORT") or reason.startswith("BED_TOO_LONG"):
  return "The commentary must fit its bed with 0.35 to 2 seconds of room: shorten the text or send bed_start at a moment with more footage left."
 if reason.startswith("COMMENTARY_TOO_SHORT"):
  return "A commentary segment must last at least 8 seconds; write the explanation out."
 if reason.startswith("FOOTAGE_SHARE"):
  return "The film must stay footage-led: between half and 85% of the running time is kept footage with its own sound."
 if reason.startswith("FINAL_DURATION_OUT_OF_BAND"):
  return "Match the job programme_budget and the bound revision outro; never pad."
 if reason.startswith("OUTRO_DURATION"):
  return "Set outro_card.duration to ~15 seconds (12.0–18.0s accepted)."
 if reason.startswith("OVERLAY_DISABLED"):
  return "Remove badge and overlay fields: the footage stays clean, only the closing card carries text."
 if reason.startswith("SEGMENT_TOO_LONG"):
  return "Split the kept range at an internal word gap; one source stretch may not exceed 180 seconds."
 if reason.startswith("KEEP_FORMAT"):
  return "Send keep_seconds as [[start_seconds,end_seconds],...] with numbers."
 if reason.startswith("KEEP_SECONDS_RANGE"):
  return "Each kept range must stay inside the source duration and start before it ends."
 if reason=="PLAN_OVER_BUDGET_REVISE_WITHIN_20_40":
  return "Match programme_budget including commentary and the bound outro; revision 2 <=1500s, revision 3 <=1740s. Footage share 50–85%."
 if reason.startswith("PLAN_REQUEST_"):
  return "Read htg_job_status for the current package_sha256 and the exact source ids before submitting."
 return "Read the analysis receipt for this job again and resubmit only boundaries it lists."
def coerce_payload(value):
 """Bot gửi JSON dạng chuỗi hoặc chuỗi hỏng: tự sửa rồi dùng, không từ chối oan."""
 if isinstance(value,dict):return value
 if not isinstance(value,str):return value
 try:import self_repair
 except ImportError:return value
 try:return self_repair.repair_json(value)[0]
 except Exception:return value
def _find_active_case_preview_job(scope,case_id,mode="preview"):
 try:
  with w.tenant_lock(scope):
   usage=w.read(w.ROOT/"tenants"/scope/"case-usage.json")
  existing_id=usage.get(case_id) if isinstance(usage,dict) else None
  if isinstance(existing_id,str) and w.ID.fullmatch(existing_id):
   r=w.state(existing_id)
   if r["scope"]==scope and r["mode"]==mode and r["state"] not in w.TERMINAL:
    return r
 except (OSError,ValueError,TypeError):pass
 try:
  suffix=":"+case_id
  with w.db() as con:
   rows=con.execute("SELECT * FROM jobs WHERE scope=? AND mode=? ORDER BY created DESC",(scope,mode)).fetchall()
  for row in rows:
   r=dict(row)
   if r["state"] not in w.TERMINAL and str(r["slot"]).endswith(suffix):
    return r
 except sqlite3.Error:raise
 except Exception:pass
 return None
def _latest_job_meta(job,fallback=None):
 """Re-query DB for latest job_id and job_revision right before emitting a receipt."""
 try:
  meta=w.latest_job_revision(job)
 except (sqlite3.Error,OSError,ValueError,AttributeError):
  try:
   cur=w.state(job)
   meta={"job_id":cur.get("id") or job,"scope":cur.get("scope"),"state":cur.get("state"),"job_revision":cur.get("job_revision")}
  except (sqlite3.Error,OSError,ValueError):
   fb=fallback if isinstance(fallback,dict) else {}
   meta={"job_id":fb.get("id") or job,"scope":fb.get("scope"),"state":fb.get("state"),"job_revision":fb.get("job_revision")}
 return {"job_id":meta.get("job_id") or job,"scope":meta.get("scope"),"state":meta.get("state"),"job_revision":meta.get("job_revision")}

def handle(req):
 try:
  scope=sr.key(req.get("userId"),req.get("spaceId"));cfg=sr.get(ROOT,scope)
  role=cfg["bots"].get(req.get("botId"))
  if not role:return {"status":"DENIED"}
 except (OSError,KeyError,ValueError,TypeError):return {"status":"DENIED"}
 action=req.get("action");job=req.get("job_id")
 if action=="preview":
  if role!="Sỹ":return {"status":"DENIED"}
  return {"status":"CURRENT_PREVIEW","jobs":[r for r in w.summary(scope) if r["mode"]=="preview"]}
 if action in ("start","retry","warehouse","package","plan","reject","thumbnail_result"):
  import publisher_bridge
  if not publisher_bridge.software_access_enabled(scope):return {"status":"LICENSE_REQUIRED"}
 if action=="warehouse":
  if role!="Trang":return {"status":"DENIED"}
  data=coerce_payload(req.get("payload"))
  if not isinstance(data,dict):return {"status":"INVALID_PAYLOAD"}
  try:
   import asset_warehouse
  except ImportError:
   return {"status":"WAREHOUSE_UNAVAILABLE"}
  try:
   if data.get("op") in ("register_research","ingest_media","verify_integrity"):
    data=dict(data,parallel=True)
    if data["op"]=="ingest_media":
     stock=__import__("parallel_pipeline").quota(scope,publisher_bridge.production_plan_for_scope(scope))
     if stock.get("status")!="READY":return stock
     data.update(download_missing=stock["download_missing"],background=True)
   return asset_warehouse.handle(scope,data)
  except (ValueError,OSError,KeyError) as error:
   return {"status":"WAREHOUSE_REJECTED","reason":str(error)}
 if action=="start":
  if role!="Sỹ":return {"status":"DENIED"}
  payload=coerce_payload(req.get("payload"))
  if job is not None and isinstance(payload,dict) and payload.get("retry") is True:
   if not isinstance(job,str) or not w.ID.fullmatch(job):return {"status":"INVALID_JOB"}
   try:r=w.state(job)
   except ValueError:return {"status":"DENIED"}
   if r["scope"]!=scope:return {"status":"DENIED"}
   import publisher_bridge
   if r["mode"]=="production" and not publisher_bridge.production_enabled(scope):return {"status":"PRODUCTION_GATE_CLOSED"}
   if r["state"] in w.RETRYABLE_BLOCKED_STATES:
    retried=w.manual_retry(job)
    return {"status":"JOB_RETRIED","job_id":retried["id"],"slot":retried["slot"],"state":retried["state"],"reused":True}
   return {"status":"NOT_RETRYABLE_STATE","job_id":r["id"],"slot":r["slot"],"state":r["state"]}
  if not isinstance(payload,dict) or payload.get("mode") not in ("preview","production"):return {"status":"INVALID_MODE"}
  mode=payload["mode"]
  import publisher_bridge
  if mode=="production" and not publisher_bridge.production_enabled(scope):return {"status":"PRODUCTION_GATE_CLOSED"}
  if mode=="preview":
   run=req.get("runId")
   if not isinstance(run,str) or not w.ID.fullmatch(run):return {"status":"INVALID_RUN"}
   count=payload.get("count")
   if count is not None:
    if type(count) is not int or not 1<=count<=20:return {"status":"INVALID_COUNT"}
    jobs_out=[]
    for idx in range(1,count+1):
     s_slot=f"preview:{run}:{idx}"
     r=w.init(scope,s_slot,mode)
     if r["state"]=="QUEUED":r=w.move(r["id"],"RESEARCHING","SLOT_RESERVED",source="QUEUED")
     jobs_out.append({"job_id":r["id"],"slot":r["slot"],"state":r["state"]})
    return {"status":"JOBS_CREATED_OR_REUSED","jobs":jobs_out}
   explicit_slot=payload.get("slot")
   video_key=payload.get("video_key")
   case_id=payload.get("case_id")
   idem_key=payload.get("idempotency_key")
   if case_id is not None:
    if not isinstance(case_id,str) or not SLOT_PART.fullmatch(case_id) or len(case_id)>64:return {"status":"INVALID_SLOT"}
    reused=_find_active_case_preview_job(scope,case_id)
    if reused is not None:
     if reused["state"]=="QUEUED":reused=w.move(reused["id"],"RESEARCHING","SLOT_RESERVED",source="QUEUED")
     return {"status":"JOB_CREATED_OR_REUSED","job_id":reused["id"],"slot":reused["slot"],"state":reused["state"],"reused":True}
   if explicit_slot is not None:
    if not isinstance(explicit_slot,str) or not SLOT_PART.fullmatch(explicit_slot):return {"status":"INVALID_SLOT"}
    slot=explicit_slot if explicit_slot.startswith("preview:") else "preview:"+explicit_slot
   elif video_key is not None:
    if not isinstance(video_key,str) or not SLOT_PART.fullmatch(video_key) or len(video_key)>64:return {"status":"INVALID_SLOT"}
    slot=f"preview:{run}:{video_key}"
   elif case_id is not None:
    slot=f"preview:{run}:{case_id}"
   elif idem_key is not None:
    if not isinstance(idem_key,str) or not SLOT_PART.fullmatch(idem_key) or len(idem_key)>64:return {"status":"INVALID_SLOT"}
    slot=f"preview:idem:{idem_key}"
   else:
    slot="preview:"+run
  else:
   if payload.get("daily") is True:
    is_manual=payload.get("manual") is True
    is_retry=payload.get("retry") is True
    if not set(payload).issubset({"mode","daily","manual","retry"}) or not isinstance(payload.get("manual",False),bool) or not isinstance(payload.get("retry",False),bool):return {"status":"INVALID_DAILY_REQUEST"}
    current=publisher_bridge.production_plan_for_scope(scope)
    if not current or current.get("status")!="READY":return {"status":"DAILY_PLAN_UNAVAILABLE"}
    manual=publisher_bridge.manual_plan_for_scope(scope,current)
    if not current["slots"] and not (manual and manual.get("manual_phase")=="IN_PROGRESS"):
     return {"status":"NO_SCHEDULE_SLOTS_CONFIGURED","date":current.get("date"),"total_videos_per_day":0,"reserved":0,"slots":[]}
    if is_manual:
     plan=publisher_bridge.begin_manual_batch(scope)
     if not plan:return {"status":"MANUAL_PLAN_UNAVAILABLE"}
    else:
     if manual and manual.get("manual_phase") in ("IN_PROGRESS","UNKNOWN"):return {"status":"MANUAL_BATCH_IN_PROGRESS","date":manual.get("date"),"total_videos_per_day":manual.get("total_videos_per_day")}
     plan=current
    if not plan or plan.get("status")!="READY":return {"status":"DAILY_PLAN_UNAVAILABLE"}
    results=publisher_bridge.reserve_daily_slots(scope,plan,retry=is_retry)
    return {"status":"DAILY_SLOTS_RESERVED","manual":is_manual,"retry":is_retry,"date":plan["date"],"total_videos_per_day":plan["total_videos_per_day"],"reserved":sum(x["status"]=="JOB_CREATED_OR_REUSED" for x in results),"slots":results}
   explicit_slot=payload.get("slot")
   if isinstance(explicit_slot,str) and "|" in explicit_slot:
    if not publisher_bridge.valid_production_slot(scope,explicit_slot):return {"status":"INVALID_SLOT"}
    slot=explicit_slot
   else:
    run=req.get("runId")
    count=payload.get("count")
    if count is not None:
     if not isinstance(run,str) or not w.ID.fullmatch(run):return {"status":"INVALID_RUN"}
     if type(count) is not int or not 1<=count<=20:return {"status":"INVALID_COUNT"}
     jobs_out=[]
     for idx in range(1,count+1):
      s_slot=f"production:{run}:{idx}"
      r=w.init(scope,s_slot,mode)
      if r["state"]=="QUEUED":r=w.move(r["id"],"RESEARCHING","SLOT_RESERVED",source="QUEUED")
      jobs_out.append({"job_id":r["id"],"slot":r["slot"],"state":r["state"]})
     return {"status":"JOBS_CREATED_OR_REUSED","jobs":jobs_out}
    video_key=payload.get("video_key")
    case_id=payload.get("case_id")
    idem_key=payload.get("idempotency_key")
    if case_id is not None:
     if not isinstance(case_id,str) or not SLOT_PART.fullmatch(case_id) or len(case_id)>64:return {"status":"INVALID_SLOT"}
     reused=_find_active_case_preview_job(scope,case_id,mode="production")
     if reused is not None:
      if reused["state"]=="QUEUED":reused=w.move(reused["id"],"RESEARCHING","SLOT_RESERVED",source="QUEUED")
      elif payload.get("retry") is True and reused["state"] in w.RETRYABLE_BLOCKED_STATES:
       reused=w.manual_retry(reused["id"])
      return {"status":"JOB_CREATED_OR_REUSED","job_id":reused["id"],"slot":reused["slot"],"state":reused["state"],"reused":True}
    if explicit_slot is not None:
     if not isinstance(explicit_slot,str) or not SLOT_PART.fullmatch(explicit_slot):return {"status":"INVALID_SLOT"}
     slot=explicit_slot if explicit_slot.startswith(("production:","prep:")) else "production:"+explicit_slot
    elif video_key is not None:
     if not isinstance(run,str) or not w.ID.fullmatch(run):return {"status":"INVALID_RUN"}
     if not isinstance(video_key,str) or not SLOT_PART.fullmatch(video_key) or len(video_key)>64:return {"status":"INVALID_SLOT"}
     slot=f"production:{run}:{video_key}"
    elif case_id is not None:
     if not isinstance(run,str) or not w.ID.fullmatch(run):return {"status":"INVALID_RUN"}
     slot=f"production:{run}:{case_id}"
    elif idem_key is not None:
     if not isinstance(idem_key,str) or not SLOT_PART.fullmatch(idem_key) or len(idem_key)>64:return {"status":"INVALID_SLOT"}
     slot=f"production:idem:{idem_key}"
    else:
     if not isinstance(run,str) or not w.ID.fullmatch(run):return {"status":"INVALID_RUN"}
     slot="production:"+run
  r=w.init(scope,slot,mode)
  if r["state"]=="QUEUED":r=w.move(r["id"],"RESEARCHING","SLOT_RESERVED",source="QUEUED")
  elif payload.get("retry") is True and r["state"] in w.RETRYABLE_BLOCKED_STATES:
   r=w.manual_retry(r["id"])
  return {"status":"JOB_CREATED_OR_REUSED","job_id":r["id"],"slot":r["slot"],"state":r["state"]}
 if not isinstance(job,str) or not w.ID.fullmatch(job):return {"status":"INVALID_JOB"}
 try:r=w.state(job)
 except ValueError:return {"status":"DENIED"}
 if r["scope"]!=scope:return {"status":"DENIED"}
 p=w.safe_job(job)
 if action=="thumbnail_result":
  if role!="Trang" or req.get("operator") is not True:return {"status":"DENIED"}
  data=coerce_payload(req.get("payload"))
  if not isinstance(data,dict):return {"status":"INVALID_PAYLOAD"}
  try:return __import__("thumbnail_workflow").accept(job,scope,data)
  except BlockingIOError:return {"status":"JOB_BUSY"}
  except (ValueError,OSError,KeyError) as error:return {"status":"THUMBNAIL_REJECTED","reason":str(error)}
 if action=="cancel":
  # Only the authenticated server's operator endpoint submits cancel; it is
  # intentionally absent from the model-facing action schema.
  if role!="Sỹ" or req.get("operator") is not True:return {"status":"DENIED"}
  payload=coerce_payload(req.get("payload"))
  if not isinstance(payload,dict) or set(payload)!={"expected_job_revision"}:return {"status":"INVALID_PAYLOAD"}
  import job_history
  try:
   job_history.initialize()
   return job_history.retire(job,scope,payload["expected_job_revision"])
  except BlockingIOError:return {"status":"JOB_BUSY","job_id":job}
  except ValueError as error:return {"status":str(error),"job_id":job}
 if action=="reject":
  if role!="Sỹ":return {"status":"DENIED"}
  payload=coerce_payload(req.get("payload"))
  if not isinstance(payload,dict) or set(payload)!={"expected_job_revision","reason_code"}:return {"status":"INVALID_PAYLOAD"}
  try:return w.reject_job(job,scope,payload["expected_job_revision"],payload["reason_code"])
  except BlockingIOError:return {"status":"JOB_BUSY","job_id":job}
  except ValueError as error:
   return {"status":str(error),"job_id":job}
 if action=="retry":
  if role!="Sỹ":return {"status":"DENIED"}
  import publisher_bridge
  if r["mode"]=="production" and not publisher_bridge.production_enabled(scope):return {"status":"PRODUCTION_GATE_CLOSED"}
  retry_payload=coerce_payload(req.get("payload"))
  if r["state"] in w.RETRYABLE_BLOCKED_STATES:
   retried=w.manual_retry(job)
   return {"status":"JOB_RETRIED","job_id":retried["id"],"slot":retried["slot"],"state":retried["state"],"reused":True}
  if r["state"]=="WAITING_EDIT_PLAN" and isinstance(retry_payload,dict) and retry_payload.get("target_stage")=="RESEARCHING":
   with w.job_lock(job):
    cur=w.state(job)
    if cur["state"]!="WAITING_EDIT_PLAN" or (p/"edit_plan.json").exists():
     return {"status":"NOT_RETRYABLE_STATE","job_id":cur["id"],"slot":cur["slot"],"state":cur["state"]}
    try:
     pkg=w.read(p/"production_package.json")
     prev_hashes=[x["file_sha256"] for x in (pkg.get("sources") or []) if isinstance(x,dict) and x.get("file_sha256")]
    except (OSError,ValueError,TypeError):
     prev_hashes=[]
    detail={"reason":str(retry_payload.get("reason") or "NEED_MULTI_SOURCE_PACKAGE")[:120],
            "previous_source_hashes":prev_hashes,"owner":"Trang","job_id":job}
    res=w.return_for_source_topup(job,detail)
    return {**res,"status":"JOB_RETRIED" if res.get("state")=="RESEARCHING" else res.get("status"),
            "job_id":job,"slot":cur["slot"],"state":res.get("state"),"reused":True}
  return {"status":"NOT_RETRYABLE_STATE","job_id":r["id"],"slot":r["slot"],"state":r["state"]}
 if action=="package":
  if role=="Trang" and w.policy_revision(job)>=3:return {"status":"AUTO_PACKAGE_MANAGED","job_id":job,"state":r["state"]}
  if role!="Trang" or r["state"]!="RESEARCHING":return {"status":"BLOCKED_STATE","state":r["state"]}
  data=coerce_payload(req.get("payload"))
  if not isinstance(data,dict) or (p/"production_package.json").exists():return {"status":"INVALID_OR_ALREADY_SUBMITTED"}
  path=p/"candidate-package.json"
  # Never rebuild a committed candidate: a rebuild would change the generated thumbnail
  # after the first hash was recorded and make admission reject an otherwise valid job.
  if path.exists():return {"status":"CANDIDATE_ALREADY_SUBMITTED"}
  if data.get("schema_version")==package_builder.REQUEST or ("case_id" in data and "titles" in data):
   try:data=package_builder.build(job,data)
   except package_builder.source_policy.SourcePolicyError as error:
    import asset_warehouse
    return {"status":"PACKAGE_REJECTED",**error.detail,"job_id":job,"owner":"Trang",
            "warehouse_candidates":asset_warehouse.available_cases(scope,job,[]),
            "hint":"Trang must select distinct original videos according to the job revision (revision 3: 2–5, 900–1800s). Select new verified eligible files and resubmit the same job. Do not split one original into multiple sources."}
   except package_builder.SourceDeficit as error:
    import asset_warehouse
    excluded=[data.get("case_id"),*(data.get("additional_case_ids") or [])]
    detail={**error.detail,"job_id":job,"owner":"Trang","warehouse_candidates":asset_warehouse.available_cases(scope,job,excluded)}
    old={}
    try:old=w.read(p/"source-deficit.json")
    except (OSError,ValueError):pass
    for key in ("previous_source_hashes","topup_number"):
     if key in old:detail[key]=old[key]
    w.jsonwrite(p/"source-deficit.json",detail)
    return {"status":"NEED_MORE_SOURCES",**detail,"hint":"Choose additional_case_ids from this tenant warehouse, or research/verify more sources, then resubmit the same job. No new job."}
   except package_builder.SourceExcess as error:
    import asset_warehouse
    return {
     "status":"PACKAGE_REJECTED",
     **error.detail,
     "job_id":job,
     "owner":"Trang",
     "warehouse_candidates":asset_warehouse.available_cases(scope,job,[]),
     "hint":(
      f"Total source duration {error.detail['total_source_seconds']}s exceeds max "
      f"{error.detail['max_total_source_seconds']}s for {error.detail['source_count']} source(s). "
      f"Select fewer/shorter ready_for_handoff cases (total <= {error.detail['max_total_source_seconds']}s, >= 1500s) "
      "and resubmit the same job."
     ),
    }
   except (ValueError,OSError,KeyError) as error:return {"status":"PACKAGE_REJECTED","reason":str(error)}
  elif r["mode"]=="production":
   return {"status":"PACKAGE_REJECTED","reason":"PRODUCTION_PACKAGE_MUST_USE_VERIFIED_BUILDER"}
  w.jsonwrite(path,data)
  return {"status":"RECEIVED_PENDING_RIGHTS_ADMISSION","state":r["state"],"candidate_sha256":w.digest(path)}
 if action=="plan":
  if role!="Huy" or r["state"]!="WAITING_EDIT_PLAN":return {"status":"BLOCKED_STATE","state":r["state"]}
  try:
   pkg=w.read(p/"production_package.json");package_builder.source_policy.validate_sources(pkg.get("sources"),revision=pkg.get("config_revision",2))
  except package_builder.source_policy.SourcePolicyError as error:
   return {"status":"PLAN_REJECTED",**error.detail,"owner":"Trang","hint":"Invalid input package; Return the same job to Trang; use its bound source policy, not a legacy count."}
  except (OSError,ValueError,AttributeError):return {"status":"PLAN_REJECTED","reason":"PACKAGE_UNVERIFIED"}
  data=coerce_payload(req.get("payload"))
  if not isinstance(data,dict) or (p/"edit_plan.json").exists():return {"status":"INVALID_OR_ALREADY_SUBMITTED"}
  if data.get("schema_version")==PLAN_REQUEST or ("sources" in data and "outro_card" in data and "timeline" not in data):
   data.setdefault("schema_version",PLAN_REQUEST)
   try:data=build_plan(job,data)
   except PlanDeficit as error:
    import asset_warehouse
    pkg=w.read(p/"production_package.json")
    prior={}
    try:prior=w.read(p/"plan-shortage.json")
    except (OSError,ValueError):pass
    repeated=prior.get("package_sha256")==error.detail["package_sha256"]
    if repeated:
     with w.job_lock(job):
      if w.state(job)["state"]!="WAITING_EDIT_PLAN" or (p/"edit_plan.json").exists():
       return {"status":"BLOCKED_STATE","state":w.state(job)["state"]}
      detail={**error.detail,"owner":"Trang","job_id":job,
              "previous_source_hashes":[x["file_sha256"] for x in pkg["sources"]],
              "warehouse_candidates":asset_warehouse.available_cases(scope,job,pkg.get("case_ids") or [pkg.get("case_id")])}
      return w.return_for_source_topup(job,detail)
    w.jsonwrite(p/"plan-shortage.json",error.detail)
    return {"status":"CONTINUE_PLAN",**error.detail,"hint":"Select additional verified non-overlapping beats within 20–40% per source and write factual commentary. If still short on the next submission, the same job automatically returns to Trang for warehouse top-up. No filler, loops, or synthetic completion."}
   except ValueError as error:return {"status":"PLAN_REJECTED","reason":str(error),"hint":rejection_hint(str(error))}
  elif plan_contract().strict_edit_policy(w.read(p/"production_package.json")):
   return {"status":"PLAN_REJECTED","reason":"USE_VERIFIED_PLAN_BUILDER"}
  w.jsonwrite(p/"edit_plan.json",data)
  return {"status":"RECEIVED_NOT_VERIFIED","state":r["state"],"warnings":data.get("warnings") or []}
 if action=="analysis":
  if role not in ("Huy","Sỹ"):return {"status":"DENIED"}
  if not (p/"analysis-receipt.json").is_file():
   if r["state"] in ("ASSET_READY","ANALYZING") or (r["state"]=="RETRY_WAIT" and r.get("retry_stage")=="ANALYZING"):
    return {"status":"ANALYSIS_PENDING","state":r["state"],"reason":"WORKER_ANALYSIS_IN_PROGRESS","hint":"Wait for the worker to commit analysis and transition to WAITING_EDIT_PLAN; no retry or new job is required."}
   return {"status":"BLOCKED_ANALYSIS","state":r["state"],"reason":r.get("reason") or "ANALYSIS_RECEIPT_MISSING"}
  try:content=analysis_content(job)
  except (OSError,ValueError,KeyError) as error:return {"status":"BLOCKED_ANALYSIS","state":r["state"],"reason":"ANALYSIS_RECEIPT_INVALID:"+type(error).__name__}
  identity={k:content.get(k) for k in ("package_sha256","analysis_manifest_sha256","config_revision")}
  query=coerce_payload(req.get("payload"))
  if isinstance(query,dict) and query.get("source_id") is not None:
   sid=query["source_id"]
   src=next((x for x in content["sources"] if x["source_id"]==sid),None)
   if src is None:return {"status":"INVALID_ANALYSIS_SOURCE"}
   try:a,b=float(query["start"]),float(query["end"])
   except (KeyError,TypeError,ValueError):return {"status":"INVALID_ANALYSIS_WINDOW"}
   if not 0<=a<b<=src["duration_seconds"] or b-a>180:return {"status":"INVALID_ANALYSIS_WINDOW"}
   base=p/w.read(p/"analysis-receipt.json")["directory"]/sid
   rows=w.read(base/"transcript.json")
   selected=[{"i":i,**row} for i,row in enumerate(rows) if float(row["end"])>a and float(row["start"])<b]
   points=[[round(max(a,x),3),round(min(b,y),3)] for x,y in safe_windows(rows,w.read(base/"silences.json"),src["duration_seconds"]) if y>=a and x<=b]
   win_meta=_latest_job_meta(job,fallback=r)
   return {"status":"ANALYSIS_WINDOW","job_id":win_meta["job_id"],"scope":win_meta["scope"],
           "job_revision":win_meta["job_revision"],"revision":win_meta["job_revision"],
           **identity,"source_id":sid,"original_range":[a,b],
           "transcript":selected,"cut_points":points[:1000],
           "dead_air_intervals":[x for x in src["dead_air_intervals"] if x[1]>=a and x[0]<=b],
           "ocr":[x for x in src["ocr"] if a<=x["at"]<=b]}
  # A model turn truncates one large receipt. Keep the main receipt small and publish each
  # source under its own read-only receipt that the same bot may fetch by id.
  summary=[]
  for source in content["sources"]:
   rid=str(uuid.uuid4())
   w.jsonwrite(ROOT/"requests"/(rid+".json"),{"request_id":rid,"action":"analysis","job_id":job,
     "botId":req.get("botId"),"spaceId":req.get("spaceId"),"userId":req.get("userId"),"runId":req.get("runId")})
   # Preserve full original transcript on disk for the renderer/QC. A huge
   # model receipt exhausts the turn before a plan is submitted. Return actual
   # representative lines across the source with their original evidence IDs.
   rows=source["transcript"]
   compact=dict(source)
   if len(rows)>80:
    picks=sorted({round(i*(len(rows)-1)/79) for i in range(80)})
    compact["transcript"]=[rows[i] for i in picks]
    compact["transcript_total"]=len(rows)
    compact["transcript_sampled"]=True
   points=source["cut_points"]
   if len(points)>120:
    compact["cut_points"]=[points[round(i*(len(points)-1)/119)] for i in range(120)]
   src_meta=_latest_job_meta(job,fallback=r)
   w.jsonwrite(ROOT/"receipts"/(rid+".json"),{"request_id":rid,"job_id":src_meta["job_id"],
     "job_revision":src_meta["job_revision"],"revision":src_meta["job_revision"],
     "result":{"status":"ANALYSIS_SOURCE","job_id":src_meta["job_id"],"scope":src_meta["scope"],
     "job_revision":src_meta["job_revision"],"revision":src_meta["job_revision"],**identity,"source":compact},"at":time.time()})
   blocks=[]
   step=max(1,len(rows)//6)
   for row in rows[::step][:6]:
    blocks.append({"start":row["start"],"end":row["end"],"text":str(row["text"])[:260]})
   summary.append({"source_id":source["source_id"],"duration_seconds":source["duration_seconds"],
     "planned_keep_seconds":source["planned_keep_seconds"],"suggested_keep_total_seconds":source["suggested_keep_total_seconds"],
     "suggested_keep":source["suggested_keep"],"suggested_ratio":source["suggested_ratio"],
     "suggested_keep_seconds":source.get("suggested_keep_seconds"),
     "suggested_ratio_seconds":source.get("suggested_ratio_seconds"),
     "summary_text":" ".join(str(r["text"]) for r in rows[:6])[:900],
     "blocks":blocks,"receipt_id":rid})
  ready_meta=_latest_job_meta(job,fallback=r)
  return {"status":"ANALYSIS_READY","job_id":ready_meta["job_id"],"scope":ready_meta["scope"],
    "job_revision":ready_meta["job_revision"],"revision":ready_meta["job_revision"],
    **identity,"manifest":content["manifest"],"opener":content["opener"],
    "sources":summary,"plan_rules":PLAN_RULES,"programme_budget":content["programme_budget"],
    "note":"Read each receipt_id; review the actual speech and visual evidence. Use original-time EDL, 20–40% per source on revisions 2–3; obey the package budget and outro (revision 3: 20–25 min main + 4 min outro). No filler/repeating. Select more eligible action/speech within each source if short; a repeated short plan returns the same job to Trang's warehouse. Historic revision 1 remains advisory."}
 return {"status":"INVALID_ACTION"}
def tick():
 for p in [x for x in sorted((ROOT/"requests").glob("*.json")) if not (ROOT/"receipts"/x.name).exists()][:50]:
  out=ROOT/"receipts"/p.name
  if out.exists():continue
  try:
   if p.is_symlink() or not UUID.fullmatch(p.stem) or p.stat().st_size>300_000:continue
   req=w.read(p)
  except FileNotFoundError:continue
  except (OSError,ValueError) as e:
   w.jsonwrite(out,{"request_id":p.stem,"result":{"status":"BLOCKED_INTERNAL","reason":type(e).__name__},"at":time.time()})
   continue
  try:
   if req.get("request_id")!=p.stem:raise ValueError()
   result=handle(req)
  except sqlite3.Error:raise
  except Exception as e:result={"status":"BLOCKED_INTERNAL","reason":type(e).__name__}
  if req.get("action") in ("cancel","thumbnail_result") and result.get("status")=="JOB_BUSY" and time.time()-float(req.get("requested_at") or 0)<300:
   continue  # durable request; retry safely until the current stage releases its job lock
  receipt_doc={"request_id":p.stem,"result":result,"at":time.time()}
  target_job=req.get("job_id") or (result.get("job_id") if isinstance(result,dict) else None)
  if isinstance(target_job,str) and w.ID.fullmatch(target_job) and isinstance(result,dict) and result.get("status") not in ("DENIED","INVALID_JOB"):
   latest=_latest_job_meta(target_job)
   receipt_doc["job_id"]=latest["job_id"]
   if latest.get("job_revision") is not None:
    receipt_doc["job_revision"]=latest["job_revision"]
    receipt_doc["revision"]=latest["job_revision"]
    result["job_id"]=latest["job_id"]
    result["job_revision"]=latest["job_revision"]
    result["revision"]=latest["job_revision"]
  w.jsonwrite(out,receipt_doc)
 emit()
