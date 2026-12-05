#!/usr/bin/env python3
"""Private, read-only Trang crawler API. No browser, downloads, cookies or Google keys."""
import datetime, hmac, json, os, pathlib, re, subprocess, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit
if os.environ.get("HTG_TRANG_NATIVE")!="1":
    raise RuntimeError("HTG_TRANG_NATIVE=1 is required; Docker mode is removed.")
CRAWLER=pathlib.Path(__file__).resolve().parent
import stat
envfile=pathlib.Path(os.environ["HTG_TRANG_NATIVE_ENV"])
fd=os.open(envfile,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
with os.fdopen(fd,"r",encoding="utf-8") as handle:
    st=os.fstat(handle.fileno())
    if not stat.S_ISREG(st.st_mode) or st.st_uid!=os.getuid() or st.st_mode&0o077:
        raise PermissionError("UNTRUSTED_NATIVE_ENV")
    values=[line.split("=",1)[1].strip() for line in handle if line.startswith("PRIVATE_MCP_TOKEN=")]
if len(values)!=1:raise ValueError("NATIVE_TOKEN_UNAVAILABLE")
TOKEN=values[0]
assert TOKEN
import scope_registry as scopes
BRIDGE=pathlib.Path(os.environ.get("HTG_BRIDGE_ROOT","/scope"))
def allowed_scope(x):
    try:
        scope=scopes.key(x.get("userId"),x.get("spaceId"))
        config=scopes.get(BRIDGE,scope)
        return config["bots"].get(x.get("botId"))=="Trang"
    except (OSError,KeyError,TypeError,ValueError):return False
LIMIT=threading.BoundedSemaphore(1)
class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def reply(self,code,body):
        raw=json.dumps(body,ensure_ascii=False,separators=(",",":")).encode()
        self.send_response(code);self.send_header("Content-Type","application/json");self.send_header("Content-Length",str(len(raw)));self.send_header("Cache-Control","no-store");self.end_headers();self.wfile.write(raw)
    def do_GET(self):
        if self.path=="/healthz": self.reply(200,{"service":"trang-research","ready":True});return
        self.reply(404,{"status":"NOT_FOUND"})
    def do_POST(self):
        if self.path!="/query": self.reply(404,{"status":"NOT_FOUND"});return
        if not hmac.compare_digest(self.headers.get("Authorization",""),"Bearer "+TOKEN): self.reply(403,{"status":"DENIED"});return
        try:
            n=int(self.headers.get("Content-Length","0"))
            if not 0<n<=8192: raise ValueError()
            x=json.loads(self.rfile.read(n))
            allowed={"requestId","runId","userId","spaceId","botId","mode","target","limit","comments"}
            if not isinstance(x,dict) or set(x)-allowed or not allowed_scope(x): self.reply(403,{"status":"DENIED"});return
            if x.get("mode") not in ("latest","search","detail") or not isinstance(x.get("target"),str) or not 1<=len(x["target"])<=500: raise ValueError()
            if not re.fullmatch(r"[a-f0-9-]{36}",x.get("requestId","")) or not 1<=len(x.get("runId",""))<=256:raise ValueError()
            limit=x.get("limit",10);comments=x.get("comments",0)
            if type(limit) is not int or not 1<=limit<=30 or type(comments) is not int or not 0<=comments<=10:raise ValueError()
        except (ValueError,TypeError,AttributeError,KeyError,UnicodeError): self.reply(400,{"status":"INVALID_INPUT"});return
        if not LIMIT.acquire(blocking=False): self.reply(429,{"status":"BUSY"});return
        try:
            args=[sys.executable,str(CRAWLER/"video-research"),x["mode"],x["target"],"--limit",str(limit),"--comments",str(comments)]
            proc=subprocess.run(args,env={"HOME":os.environ["HTG_TRANG_NATIVE_HOME"],"PATH":"/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin","LANG":"en_US.UTF-8","SSL_CERT_FILE":str(CRAWLER/"ca-certificates.pem"),"PYTHONDONTWRITEBYTECODE":"1","HTG_YTDLP_BIN":os.environ.get("HTG_YTDLP_BIN","/opt/htg/yt-dlp")},capture_output=True,text=True,timeout=52)
            # The child emits only sanitized retry diagnostics; do not log raw external responses.
            for line in proc.stderr.splitlines():
                if re.fullmatch(r"TRANG_RESEARCH [A-Z0-9_]+ (?:attempt=\d+ backoff_seconds=\d+\.\d+|attempts=\d+ retry_exhausted)",line):
                    print(line,file=sys.stderr,flush=True)
            result=json.loads(proc.stdout)
            if not isinstance(result,dict) or not isinstance(result.get("items"),list):raise ValueError()
            if result.get("status")=="SOURCE_READ_FAILED":
                diagnostic=result.get("error_code","UNCLASSIFIED")
                if not isinstance(diagnostic,str) or not re.fullmatch(r"[A-Z0-9_]{1,80}",diagnostic):diagnostic="UNCLASSIFIED"
                print("TRANG_RESEARCH_FAILURE",diagnostic,file=sys.stderr,flush=True)
            result.update(requestId=x["requestId"],runId=x["runId"],mode=x["mode"],provider=("wikimedia-commons" if x["target"].startswith("commons:") else "server-yt-dlp"),rights_verified=False,media_downloaded=False)
            if not result.get("observed_at"):result["observed_at"]=datetime.datetime.now(datetime.timezone.utc).isoformat()
            self.reply(200,result)
        except Exception as error:
            diagnostic="CRAWLER_TIMEOUT" if isinstance(error,subprocess.TimeoutExpired) else "CRAWLER_EXECUTION_FAILED"
            print("TRANG_RESEARCH_FAILURE",diagnostic,file=sys.stderr,flush=True)
            self.reply(200,{"requestId":x["requestId"],"runId":x["runId"],"mode":x["mode"],"status":"SOURCE_READ_FAILED","error_code":diagnostic,"observed_at":datetime.datetime.now(datetime.timezone.utc).isoformat(),"items":[],"provider":"server-yt-dlp","rights_verified":False,"media_downloaded":False})
        finally: LIMIT.release()
ThreadingHTTPServer(("127.0.0.1",8770),Handler).serve_forever()
