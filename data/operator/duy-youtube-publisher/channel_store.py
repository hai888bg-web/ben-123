"""Private, operator-owned YouTube channel registry. Never expose credentials to bots."""
import json, os, pathlib, re, sqlite3, tempfile, threading, uuid
from contextvars import ContextVar
from contextlib import contextmanager
from urllib.parse import urlsplit
from datetime import datetime, timezone, timedelta, date, time

ROOT = pathlib.Path(__file__).resolve().parent
STATE = pathlib.Path(os.environ.get("DUY_STATE_DIR", str(ROOT / "state"))).resolve()
_ACTIVE_STATE = ContextVar("duy_tenant_state", default=None)
def current_state():
    return _ACTIVE_STATE.get() or STATE
@contextmanager
def tenant_state(state):
    token = _ACTIVE_STATE.set(state)
    try: yield
    finally: _ACTIVE_STATE.reset(token)

LOCK = threading.RLock()
ACCOUNT = re.compile(r"yt-[0-9a-f]{16}\Z")
CHANNEL = re.compile(r"UC[A-Za-z0-9_-]{22}\Z")
CLIENT = re.compile(r"[A-Za-z0-9_-]+\.apps\.googleusercontent\.com\Z")
PROJECT = re.compile(r"[a-z][a-z0-9-]{4,62}\Z")
SCOPE_UPLOAD = "https://www.googleapis.com/auth/youtube.upload"
SCOPE_READ = "https://www.googleapis.com/auth/youtube.readonly"
SCOPE_PUBLIC = "https://www.googleapis.com/auth/youtube.force-ssl"
PUBLIC_ORIGIN = os.environ.get("DUY_PUBLIC_ORIGIN", "").rstrip("/")
WEB_REDIRECT = PUBLIC_ORIGIN + "/duy-youtube/oauth/callback" if PUBLIC_ORIGIN else ""
EXTRA_PUBLIC_ORIGINS = frozenset(v.strip().rstrip("/") for v in os.environ.get("DUY_PUBLIC_ORIGINS","").split(",") if v.strip())
PUBLIC_ORIGINS = frozenset(v for v in (PUBLIC_ORIGIN,*EXTRA_PUBLIC_ORIGINS) if v)
for origin in PUBLIC_ORIGINS:
    parts=urlsplit(origin)
    if parts.scheme!="https" or not parts.hostname or parts.username or parts.password or parts.path or parts.query or parts.fragment:
        raise ValueError("Invalid configured Duy public origin")
def web_redirects():
    return frozenset(v for v in (WEB_REDIRECT,*(o+"/duy-youtube/oauth/callback" for o in EXTRA_PUBLIC_ORIGINS)) if v)

class RegistryError(Exception): pass

def check(ok, message):
    if not ok: raise RegistryError(message)

def read(path):
    with path.open(encoding="utf-8") as f: return json.load(f)

def write(path, obj):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".write-", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)

def dir_for(account_id, state=None):
    state = state if state is not None else current_state()
    check(isinstance(account_id, str) and ACCOUNT.fullmatch(account_id), "Mã hồ sơ không hợp lệ.")
    root = state / "channels"
    p = root / account_id
    check(not root.is_symlink() and root.resolve().parent == state.resolve() and p.resolve().parent == root.resolve() and not p.is_symlink(), "Đường dẫn hồ sơ không hợp lệ.")
    return p

def get(account_id, state=None):
    state = state if state is not None else current_state()
    p = dir_for(account_id, state)
    check((p / "config.json").is_file(), "Không tìm thấy hồ sơ kênh.")
    cfg = read(p / "config.json")
    check(cfg.get("account_id") == account_id, "Mã hồ sơ không khớp.")
    return p, cfg

def all_configs(state=None):
    state = state if state is not None else current_state()
    root = state / "channels"
    if not root.exists(): return []
    check(root.resolve().parent == state.resolve(), "Đường dẫn danh sách kênh không hợp lệ.")
    rows = []
    for p in sorted(root.iterdir()):
        if ACCOUNT.fullmatch(p.name) and not p.is_symlink() and (p/"config.json").is_file():
            rows.append(get(p.name, state))
    return rows

def safe_text(value, name, limit, optional=False):
    check(isinstance(value, str), f"{name} không hợp lệ.")
    value = value.strip()
    check((optional or bool(value)) and len(value) <= limit and not any(ord(c)<32 for c in value), f"{name} không hợp lệ.")
    return value

def expected_channel(value):
    value = safe_text(value, "Link hoặc ID kênh", 300, True)
    if not value: return "", ""
    if CHANNEL.fullmatch(value): return value, "https://www.youtube.com/channel/"+value
    if value.startswith("@"): value = "https://www.youtube.com/"+value
    url = urlsplit(value)
    check(url.scheme == "https" and url.netloc in ("www.youtube.com","youtube.com","m.youtube.com") and not url.query and not url.fragment, "Nhập link kênh YouTube dạng https://www.youtube.com/@tenkenh hoặc ID UC…")
    parts = url.path.strip("/").split("/")
    if len(parts)==2 and parts[0]=="channel" and CHANNEL.fullmatch(parts[1]): return parts[1], value
    check(len(parts)==1 and parts[0].startswith("@") and len(parts[0])>1, "Chỉ nhận link kênh /@tenkenh hoặc /channel/UC…, không nhận link video.")
    return "", value

def validate_client(data, *, require_redirect=True):
    check(isinstance(data, dict), "Cần tệp OAuth JSON tải từ Google Cloud.")
    kind = "web" if isinstance(data.get("web"), dict) else "installed" if isinstance(data.get("installed"),dict) else ""
    check(bool(kind), "Cần OAuth Web application hoặc Desktop JSON, không phải API key.")
    c = data[kind]
    check(isinstance(c.get("client_id"),str) and CLIENT.fullmatch(c["client_id"]), "OAuth Client ID không hợp lệ.")
    check(isinstance(c.get("client_secret"),str) and 12 <= len(c["client_secret"]) <= 256 and not c["client_secret"].startswith("*"), "Tệp thiếu Client Secret hợp lệ.")
    check(isinstance(c.get("project_id"),str) and PROJECT.fullmatch(c["project_id"]), "Google Cloud Project ID không hợp lệ.")
    check(c.get("auth_uri") in ("https://accounts.google.com/o/oauth2/auth","https://accounts.google.com/o/oauth2/v2/auth") and c.get("token_uri")=="https://oauth2.googleapis.com/token", "Tệp OAuth có endpoint ngoài Google.")
    redirects = ["http://localhost"]
    if kind == "web":
        if require_redirect:
            supplied=c.get("redirect_uris")
            check(isinstance(supplied,list),"OAuth Web thiếu redirect URI của bảng quản lý.")
            redirects=sorted(uri for uri in web_redirects() if uri in supplied)
            check(bool(redirects),"OAuth Web chưa đăng ký chính xác redirect URI của bảng quản lý.")
        else:
            # Refreshing an existing grant does not use a redirect URI.
            # Never use this path to start or complete a new authorization.
            redirects=[]
    return {kind: {"client_id":c["client_id"],"project_id":c["project_id"],"client_secret":c["client_secret"],
              "auth_uri":"https://accounts.google.com/o/oauth2/auth","token_uri":"https://oauth2.googleapis.com/token",
              "auth_provider_x509_cert_url":"https://www.googleapis.com/oauth2/v1/certs","redirect_uris":redirects}}

def client_kind(data):
    return "web" if "web" in data else "installed"

def client_info(data):
    return data[client_kind(data)]

def service_web_client():
    """Administrator-managed OAuth app identity, shared server-side only.
    Channel profiles and user authorization tokens remain tenant-specific.
    """
    p=STATE/"service_web_client.json"
    if not p.is_file() or p.is_symlink() or (p.stat().st_mode & 0o077): return None
    try:
        client=validate_client(read(p))
        return client if client_kind(client)=="web" else None
    except (RegistryError, ValueError, OSError): return None

def default_client(state=None):
    state = state if state is not None else current_state()
    service=service_web_client()
    if service is not None: return service
    for name in ("shared_web_client.json","client_secrets.json"):
        p=state/name
        if not p.is_file() or p.is_symlink() or (p.stat().st_mode & 0o077): continue
        try: return validate_client(read(p))
        except (RegistryError, ValueError, OSError): continue
    return None

def revision(): return uuid.uuid4().hex

MINIMUM_LEAD_MINUTES = 300

def minimum_lead_minutes(cfg):
    value=cfg.get("minimum_lead_minutes",MINIMUM_LEAD_MINUTES)
    return max(30,value) if type(value) is int else MINIMUM_LEAD_MINUTES

def settings(data):
    privacy="unlisted"
    check(data.get("privacy","unlisted")=="unlisted", "Chỉ tải video ở chế độ Không công khai.")
    daily=data.get("daily_limit",0)
    check(type(daily) is int and 0<=daily<=100, "Giới hạn video/ngày phải từ 0 đến 100.")
    times=data.get("release_times",[])
    check(isinstance(times,list) and len(times)==daily and all(isinstance(t,str) and re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]",t) for t in times) and len(set(times))==len(times), "Nhập đúng một giờ công khai khác nhau cho mỗi video/ngày (giờ Việt Nam).")
    kids=data.get("made_for_kids")
    check(kids is None or type(kids) is bool, "Hãy chọn đối tượng khán giả.")
    category=data.get("category_id","22")
    check(isinstance(category,str) and re.fullmatch(r"[0-9]{1,3}",category), "Mã thể loại không hợp lệ.")
    return {"privacy":privacy,"daily_limit":daily,"release_times":sorted(times),"made_for_kids":kids if kids is not None else False,
            "audience_confirmed":kids is not None,"category_id":category,"notify_subscribers":False,"minimum_lead_minutes":minimum_lead_minutes(data)}

def create(data, state=None):
    state = state if state is not None else current_state()
    with LOCK:
        check(len(all_configs(state))<100, "Đã đạt giới hạn 100 hồ sơ.")
        label=safe_text(data.get("label",""),"Tên hồ sơ",80)
        email=safe_text(data.get("email",""),"Gmail gợi nhớ",150,True)
        check(not email or re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+",email), "Email không hợp lệ.")
        target, link=expected_channel(data.get("channel_url",""))
        client=validate_client(data["oauth"]) if data.get("oauth") is not None else default_client(state)
        check(client is not None, "Chọn tệp OAuth Desktop JSON hoặc tệp dùng chung đã cài.")
        if target:
            check(not any(cfg.get("channel_id")==target or cfg.get("expected_channel_id")==target for _,cfg in all_configs(state)),"Kênh này đã có hồ sơ.")
        account="yt-"+uuid.uuid4().hex[:16]; p=dir_for(account,state)
        p.mkdir(mode=0o700,parents=True,exist_ok=False)
        cfg={"account_id":account,"label":label,"email_hint":email,"expected_channel_id":target,"channel_url":link,"channel_id":"",
             "channel_title":"","enabled":False,"config_revision":revision(),"oauth_project":client_info(client)["project_id"],
             "oauth_kind":client_kind(client),"oauth_scopes":[],"created_at":datetime.now(timezone.utc).isoformat(),**settings({**data,"minimum_lead_minutes":MINIMUM_LEAD_MINUTES})}
        write(p/"client_secrets.json",client); write(p/"config.json",cfg)
        return account

def safe_avatar(value):
    if not isinstance(value,str) or len(value)>1500: return ""
    u=urlsplit(value)
    return value if u.scheme=="https" and u.netloc in ("yt3.ggpht.com","yt3.googleusercontent.com") and not u.username and not u.fragment else ""

def create_connected(channel, scopes, token, client, state=None):
    state = state if state is not None else current_state()
    """Commit a new, disabled profile only after Google has authenticated its channel."""
    with LOCK:
        client=validate_client(client)
        check(client_kind(client)=="web","Máy chủ chưa cấu hình kết nối Google.")
        check(len(all_configs(state))<100,"Đã đạt giới hạn 100 hồ sơ.")
        cid=channel.get("id","")
        check(isinstance(cid,str) and CHANNEL.fullmatch(cid),"ID kênh Google trả về không hợp lệ.")
        title=safe_text(channel.get("title",""),"Tên kênh",200)
        check(not any(c.get("channel_id")==cid or c.get("expected_channel_id")==cid for _,c in all_configs(state)),
              "Kênh này đã có hồ sơ. Hãy dùng Kết nối lại trên hồ sơ hiện có.")
        defaults=settings({})
        check(set(needed_scopes(defaults)).issubset(set(scopes)) and token.get("refresh_token"),"Google chưa cấp đủ quyền.")
        account="yt-"+uuid.uuid4().hex[:16]
        p=dir_for(account,state)
        p.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
        cfg={"account_id":account,"label":title[:80],"email_hint":"","channel_id":cid,"expected_channel_id":cid,
             "channel_title":title,"channel_url":"https://www.youtube.com/channel/"+cid,"channel_avatar":safe_avatar(channel.get("avatar")),
             "enabled":False,"config_revision":revision(),"oauth_project":client_info(client)["project_id"],"oauth_kind":"web",
             "oauth_scopes":list(scopes),"created_at":datetime.now(timezone.utc).isoformat(),**defaults}
        with tempfile.TemporaryDirectory(prefix=".connect-",dir=p.parent) as temp:
            staging=pathlib.Path(temp)/"profile"; staging.mkdir(mode=0o700)
            write(staging/"client_secrets.json",client)
            write(staging/"token.json",token)
            write(staging/"config.json",cfg)
            os.rename(staging,p)
        return account

def needed_scopes(cfg):
    return [SCOPE_UPLOAD,SCOPE_READ,SCOPE_PUBLIC]

def change(account,data,state=None):
    state = state if state is not None else current_state()
    with LOCK:
        p,cfg=get(account,state)
        requested,link=expected_channel(data.get("channel_url",cfg.get("channel_url","")))
        if cfg.get("channel_id"):
            check(not requested or requested==cfg["channel_id"],"Không đổi ID kênh đã liên kết. Tạo hồ sơ mới cho kênh khác.")
            check(not link or link==cfg.get("channel_url") or requested==cfg["channel_id"],"Kênh đã xác minh: không đổi sang link chưa xác minh. Tạo hồ sơ mới.")
            requested=cfg["channel_id"]; link="https://www.youtube.com/channel/"+requested
        email=safe_text(data.get("email",cfg.get("email_hint","")),"Gmail gợi nhớ",150,True)
        check(not email or re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+",email), "Email không hợp lệ.")
        new_settings=settings({**data,"minimum_lead_minutes":minimum_lead_minutes(cfg)})
        cfg.update(label=safe_text(data.get("label",cfg["label"]),"Tên hồ sơ",80),email_hint=email,expected_channel_id=requested,channel_url=link,**new_settings)
        # Any config edit invalidates old approvals and pauses publishing.
        cfg.update(enabled=False, config_revision=revision())
        if data.get("oauth") is not None:
            client=validate_client(data["oauth"])
            write(p/"client_secrets.json",client)
            cfg.update(oauth_project=client_info(client)["project_id"],oauth_kind=client_kind(client),oauth_scopes=[],reauth_required=True)
        write(p/"config.json",cfg)
        return cfg

def start_snapshot(account,state=None):
    state = state if state is not None else current_state()
    with LOCK:
        p,cfg=get(account,state)
        check(not cfg.get("enabled"), "Tạm dừng hồ sơ trước khi kết nối lại.")
        check((p/"client_secrets.json").is_file() and not (p/"client_secrets.json").is_symlink() and (p/"client_secrets.json").stat().st_mode & 0o077 == 0,"Thiếu tệp OAuth riêng tư.")
        return p,cfg

def set_pending(account, channel, scopes, token, started_revision, state=None):
    state = state if state is not None else current_state()
    with LOCK:
        p,cfg=get(account,state)
        check(cfg["config_revision"]==started_revision,"Hồ sơ đã đổi trong khi cấp quyền. Kết nối lại.")
        cid=channel.get("id","")
        check(isinstance(cid,str) and CHANNEL.fullmatch(cid),"ID kênh Google trả về không hợp lệ.")
        check(not cfg.get("expected_channel_id") or cid==cfg["expected_channel_id"],"Google trả về kênh khác với ID yêu cầu.")
        check(not cfg.get("channel_id") or cid==cfg["channel_id"],"Không thể kết nối một kênh khác vào hồ sơ đã xác minh.")
        check(not any(c.get("account_id")!=account and c.get("channel_id")==cid for _,c in all_configs(state)),"Kênh này đã được kết nối vào hồ sơ khác.")
        check(set(needed_scopes(cfg)).issubset(set(scopes)) and token.get("refresh_token"),"Google chưa cấp đủ quyền hoặc thiếu refresh token.")
        title=safe_text(channel.get("title",""),"Tên kênh",200)
        write(p/"token.pending.json",token)
        write(p/"pending.json",{"channel_id":cid,"title":title,"scopes":list(scopes),"config_revision":started_revision})

def confirm(account, channel_id, state=None):
    state = state if state is not None else current_state()
    with LOCK:
        p,cfg=get(account,state)
        check((p/"pending.json").is_file() and (p/"token.pending.json").is_file(), "Chưa có kênh chờ xác nhận.")
        pending=read(p/"pending.json")
        check(pending["channel_id"]==channel_id and pending["config_revision"]==cfg["config_revision"],"Kênh hoặc cấu hình chờ xác nhận đã thay đổi.")
        check(not any(c.get("account_id")!=account and c.get("channel_id")==channel_id for _,c in all_configs(state)), "Kênh này đã được xác nhận ở hồ sơ khác.")
        # Config is disabled throughout; install token before updating the identity.
        os.chmod(p/"token.pending.json",0o600)
        os.replace(p/"token.pending.json",p/"token.json")
        cfg.update(channel_id=channel_id,channel_title=pending["title"],expected_channel_id=channel_id,channel_url="https://www.youtube.com/channel/"+channel_id,
                   oauth_scopes=pending["scopes"],reauth_required=False,enabled=False,config_revision=revision())
        write(p/"config.json",cfg)
        (p/"pending.json").unlink(missing_ok=True)
        return cfg

def set_enabled(account, enable, state=None):
    state = state if state is not None else current_state()
    with LOCK:
        p,cfg=get(account,state)
        check(type(enable) is bool,"Trạng thái không hợp lệ.")
        if enable:
            check(cfg.get("channel_id") and (p/"token.json").is_file() and (p/"token.json").stat().st_mode & 0o077 == 0 and not cfg.get("reauth_required"),"Chưa xác minh OAuth đúng kênh.")
            check(set(needed_scopes(cfg)).issubset(cfg.get("oauth_scopes",[])), "Quyền OAuth chưa đủ. Kết nối Google lại.")
            check(cfg.get("privacy")=="unlisted" and len(cfg.get("release_times",[]))==cfg.get("daily_limit") and bool(cfg.get("release_times")), "Lưu đủ khung giờ công khai của kênh trước khi chọn.")
            check(cfg.get("audience_confirmed") and cfg.get("daily_limit",0)>0,"Chọn đối tượng khán giả và giới hạn video/ngày lớn hơn 0.")
        cfg.update(enabled=enable,config_revision=revision())
        write(p/"config.json",cfg)
        return cfg

def can_archive(p,cfg):
    return not cfg.get("enabled") and not cfg.get("channel_id") and not any(
        os.path.lexists(p/name) for name in ("token.json","token.pending.json","pending.json"))

def removal_blocker(p, cfg, state=None):
    """Fail closed for enabled channels, incomplete handoffs, or unsettled uploads."""
    state = state if state is not None else p.parent.parent
    if cfg.get("enabled"):
        return "Bỏ chọn kênh trước khi xóa."
    if any(os.path.lexists(p/name) for name in ("token.pending.json", "pending.json")):
        return "Kênh đang chờ xác nhận kết nối. Hoàn tất kết nối trước khi xóa."
    if not cfg.get("channel_id"):
        return None if can_archive(p,cfg) else "Hồ sơ chưa kết nối còn dữ liệu cấp quyền."
    account = cfg.get("account_id")
    terminal = ("PUBLISHED", "CANCELLED", "MISSED", "BLOCKED")
    try:
        ledger = state/"ledger.sqlite"
        if ledger.is_symlink():
            return "Không xác minh được hàng đợi của kênh."
        if ledger.is_file():
            with sqlite3.connect(ledger.resolve().as_uri()+"?mode=ro",uri=True,timeout=2) as conn:
                tables={r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                if "release_queue" in tables and conn.execute(
                    "SELECT 1 FROM release_queue WHERE account=? AND phase NOT IN ('PUBLISHED','CANCELLED','MISSED','BLOCKED') LIMIT 1",(account,)
                ).fetchone():
                    return "Kênh còn video chờ công khai hoặc đang xử lý."
                if "jobs" in tables:
                    for k,phase in conn.execute("SELECT k,phase FROM jobs WHERE account=?",(account,)):
                        if phase in terminal:continue
                        if phase=="UPLOADED_UNLISTED" and "release_queue" in tables and conn.execute(
                            "SELECT 1 FROM release_queue WHERE k=? AND account=? AND phase IN ('PUBLISHED','CANCELLED','MISSED','BLOCKED')",(k,account)
                        ).fetchone():continue
                        return "Kênh còn lượt tải lên chưa kết thúc hoặc chưa được xác minh."
        inbox=state/"inbox"
        if inbox.is_symlink():return "Không xác minh được hàng đợi giao việc."
        if inbox.is_dir():
            for job in inbox.iterdir():
                if not job.is_dir() or job.is_symlink() or not (job/"READY").is_file() or (job/"dispatch_receipt.json").is_file():continue
                handoff=job/"handoff.json"
                if handoff.is_symlink() or not handoff.is_file():return "Không xác minh được công việc đang chờ."
                if read(handoff).get("account_id")==account:return "Kênh còn công việc chưa được Duy xử lý."
    except (OSError,ValueError,TypeError,sqlite3.Error,AttributeError):
        return "Không xác minh được hàng đợi. Hãy làm mới rồi thử lại."
    return None

def remove_link(account, expected_revision, state=None):
    """Remove from the active registry, preserving the private profile and job receipts."""
    state = state if state is not None else current_state()
    with LOCK:
        p,cfg=get(account,state)
        check(cfg.get("config_revision")==expected_revision,"Hồ sơ đã thay đổi. Làm mới danh sách rồi thử lại.")
        blocker=removal_blocker(p,cfg,state)
        check(blocker is None,blocker or "Không thể xóa kênh.")
        root=state/"archived_channels"
        root.mkdir(mode=0o700,exist_ok=True)
        check(not root.is_symlink() and root.resolve().parent==state.resolve(),"Đường dẫn lưu trữ không hợp lệ.")
        destination=root/(account+"-"+revision())
        os.rename(p,destination)
        return destination

def archive(account, expected_revision, state=None):
    state = state if state is not None else current_state()
    with LOCK:
        p,cfg=get(account,state)
        check(cfg.get("config_revision")==expected_revision,"Hồ sơ đã thay đổi. Làm mới danh sách rồi thử lại.")
        check(can_archive(p,cfg),"Chỉ xóa hồ sơ chưa kết nối Google và chưa bật đăng.")
        root=state/"archived_channels"
        root.mkdir(mode=0o700,exist_ok=True)
        check(not root.is_symlink() and root.resolve().parent==state.resolve(),"Đường dẫn lưu trữ không hợp lệ.")
        destination=root/(account+"-"+revision())
        # Move the private settings out of the active registry; do not delete channel or OAuth shared settings.
        os.rename(p,destination)
        return destination

def summary(p,cfg):
    out={k:cfg.get(k) for k in ("account_id","label","email_hint","expected_channel_id","channel_url","channel_id","channel_title","channel_avatar","enabled","config_revision","oauth_project","oauth_kind","privacy","daily_limit","release_times","category_id","made_for_kids","audience_confirmed")}
    out["privacy"]="unlisted"
    out["release_times"]=cfg.get("release_times") or []
    out["can_archive"] = can_archive(p,cfg)
    out["remove_blocker"] = removal_blocker(p,cfg)
    out["can_remove"] = out["remove_blocker"] is None
    out["oauth_ready"] = bool(cfg.get("channel_id") and (p/"token.json").is_file() and not cfg.get("reauth_required") and set(needed_scopes(cfg)).issubset(cfg.get("oauth_scopes") or []))
    if (p/"pending.json").is_file() and (p/"token.pending.json").is_file():
        pending=read(p/"pending.json")
        if pending.get("config_revision")==cfg.get("config_revision"): out["pending"]={k:pending[k] for k in ("channel_id","title")}
    return out

def production_plan(state=None,day=None):
    state = state if state is not None else current_state()
    local=timezone(timedelta(hours=7))
    day=day or datetime.now(local).date()
    if isinstance(day,str): day=date.fromisoformat(day)
    channels=[]; slots=[]
    for _,cfg in all_configs(state):
        if not cfg.get("enabled") or cfg.get("privacy")!="unlisted": continue
        try:
            valid=settings(cfg)
        except RegistryError:
            continue
        if not valid["daily_limit"]: continue
        for clock in valid["release_times"]:
            when=datetime.combine(day,time.fromisoformat(clock),tzinfo=local)
            slots.append({"slot_id":cfg["account_id"]+":"+day.isoformat()+":"+clock,"account_id":cfg["account_id"],"channel_id":cfg["channel_id"],"config_revision":cfg["config_revision"],"scheduled_at":when.isoformat(),"upload_complete_by":(when-timedelta(minutes=valid["minimum_lead_minutes"])).isoformat()})
        channels.append({"account_id":cfg["account_id"],"channel_id":cfg["channel_id"],
            "label":cfg.get("channel_title") or cfg["label"],"config_revision":cfg["config_revision"],
            "daily_limit":valid["daily_limit"],"release_times":valid["release_times"]})
    return {"timezone":"Asia/Ho_Chi_Minh","date":day.isoformat(),"channels":channels,"slots":sorted(slots,key=lambda x:x["upload_complete_by"]),"total_videos_per_day":len(slots)}
