#!/usr/bin/env python3
"""Build a clean ZIP from a pinned official Kiri and explicit runtime allowlist."""
import argparse,hashlib,json,os,pathlib,subprocess,tempfile,zipfile
from concurrent.futures import ThreadPoolExecutor
HERE=pathlib.Path(__file__).resolve().parent
ROOT=HERE.parent.parent
DEFAULT=ROOT/"data/operator/htg-pipeline-v3-20261130"
FILES=("requirements.lock","scripts/analyze_package.py","scripts/analyze_source.py","scripts/contract.py","scripts/render_edit.py","scripts/cutpoints.py","scripts/subtitles.py","scripts/commentary.py","scripts/narrate.py","asr-model/config.json","asr-model/model.bin","asr-model/tokenizer.json","asr-model/vocabulary.txt")
TOP=("worker.py","Dockerfile","compose.yml","Install-Windows.ps1","Install-Mac.command","README.md")
# SHA256: official GitHub v0.3.0 release asset digests. Windows also cross-checked with official update feed.
KIRI_BASE="https://download.runkiri.com/"
KIRI_TAG="https://raw.githubusercontent.com/libracoder/kiri/v0.3.0/"
KIRI={
    "Kiri-0.3.0-arm64.dmg":(KIRI_BASE,"efa89acd6fa0223b417a23d36e86eaa3f03c32f5ec348b15ab9a0ac703ef1282",55707673),
    "Kiri-0.3.0-x86_64.dmg":(KIRI_BASE,"3e5edd4b944a5de487cdecf3c3900e5c072e4744a58cb121817aeb9b6953e03d",66740273),
    "Kiri-0.3.0-arm64.msi":(KIRI_BASE,"ea0429774511c8076e73836203a08db44ea03c6a850482b2e54298b4aa4b0451",66084864),
    "Kiri-0.3.0-x86_64.msi":(KIRI_BASE,"54a4908b9d8818cf6d5c6d9d4e4574513bf67e04463794c4587c68d6a83c5de7",73482240),
    "LICENSE":(KIRI_TAG,"cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",None),
    "NOTICE":(KIRI_TAG,"f4c3e8b28e65ac380dc8d4a8dfd55b91c5b7d6cb88fe0794bcea31977b9ceeb0",None),
}
README_TEXT=r'''# HT-GROUP Worker — bộ cài Mac và Windows

## Bộ cài gồm những gì?

- **Kiri 0.3.0** cho Mac Apple Silicon, Mac Intel, Windows x64 và Windows ARM64. Kiri là thành phần bắt buộc để chạy container: nó cung cấp Docker-compatible Engine, Docker CLI và Docker Compose. Bộ cài đã kèm Kiri; khách không phải tự tải runtime.
- **HT-GROUP Worker** chạy trong container Kiri; Python, FFmpeg, thư viện và model ASR đã được đóng gói. Phần giọng đọc/TTS sử dụng API giọng đọc riêng bên ngoài (không đóng gói dịch vụ giọng đọc cục bộ).

**Không cần cài Docker Desktop trên máy khách.** Kiri là runtime được chọn cho bộ cài này và được cấu hình qua Docker context `kiri`. Không cài đồng thời Docker Desktop để tránh nhầm context/engine.

## Cài đặt trên máy khách

1. Giải nén toàn bộ `HT-GROUP-Worker.zip` vào thư mục cố định; không chạy trực tiếp bên trong ZIP.
2. Cài và mở Kiri từ thư mục `kiri/` đúng hệ điều hành. Hoàn tất thiết lập Kiri Linux/WSL2 nếu được hỏi, chờ Kiri báo Ready.
3. Chạy `Install-Mac.command` trên macOS hoặc `Install-Windows.ps1` trên Windows. Script kiểm tra Kiri, build Worker, chạy preflight, ghép thiết bị với máy chủ HT-GROUP và cấu hình tự khởi động.
4. Ghép nối bằng tài khoản nhân viên hoặc mã ghép nối do Admin cấp. Mỗi máy có token thiết bị riêng; token không nằm trong ZIP.

## AI cục bộ

Worker cung cấp Local AI Gateway và chuyển tiếp có giới hạn tới dịch vụ AI do nhân viên cấu hình trên chính máy đó (ví dụ CLIProxyAPI `8317`, Ollama `11434`, LM Studio `1234`). Không đưa API key, mật khẩu hay tài khoản của chủ vào bộ cài. Không có nhà cung cấp AI cục bộ thì Worker vẫn có thể kết nối/nhận diện trạng thái, nhưng tác vụ cần AI sẽ không chạy đủ.

## Yêu cầu tài nguyên

- macOS 14 trở lên hoặc Windows 10/11 64-bit; Windows cần bật ảo hóa/WSL2 cho Kiri.
- Cần Internet để ghép nối, tải nguồn và tải model lần đầu.

## Cập nhật và bảo toàn dữ liệu

- Giữ nguyên thư mục cài đặt để Worker đọc được model ASR.
- Chỉ cập nhật khi Worker không xử lý video.
- Không chạy `docker compose down -v`; thao tác đó có thể xóa volume chứa token thiết bị.
- Tạm khóa/hết hạn license: Worker tự chờ và kết nối lại khi Admin mở lại. Thu hồi thiết bị: server ngắt quyền thiết bị.

## Không có trong ZIP

Không chứa mã nguồn Admin/API, skill bí mật, dữ liệu đăng kênh, video của khách, API key, mật khẩu, token ghép nối hoặc dịch vụ giọng đọc cục bộ.

## Kiểm tra nhanh

- macOS: `bash Install-Mac.command --check`
- Windows: `.\Install-Windows.ps1 -CheckOnly`
- Worker: `docker --context kiri compose -p htg-worker ps`
- Log: `docker --context kiri compose -p htg-worker logs --tail 50 worker`

Nguồn chính thức: Kiri `https://runkiri.com/releases/`.
'''
# Heavy host-only assets never enter the container build context.
DOCKERIGNORE=b"kiri/\nruntime/asr-model/\nInstall-*.command\nInstall-*.ps1\nREADME.md\n"
def digest(p):
    h=hashlib.sha256()
    with p.open("rb") as f:
        for b in iter(lambda:f.read(1024*1024),b""):h.update(b)
    return h.hexdigest()
def fetch(name,directory,existing_zip=None):
    base,expected,size=KIRI[name]
    target=directory/name
    if existing_zip is not None and existing_zip.is_file():
        entry="HT-GROUP-Worker/kiri/"+name
        try:
            with zipfile.ZipFile(existing_zip) as z:
                with z.open(entry) as src,target.open("wb") as dst:
                    for chunk in iter(lambda:src.read(1024*1024),b""):dst.write(chunk)
            if (size is None or target.stat().st_size==size) and digest(target)==expected:
                print("KIRI_REUSED",name,target.stat().st_size,expected,flush=True)
                return name,target
        except (KeyError,OSError,zipfile.BadZipFile):
            pass
        target.unlink(missing_ok=True)
    subprocess.run(["curl","--fail","--silent","--show-error","--location","--proto","=https","--proto-redir","=https","--retry","2","--max-time","300","--output",str(target),base+name],check=True)
    if (size is not None and target.stat().st_size!=size) or digest(target)!=expected:
        raise RuntimeError("Kiri official checksum/size mismatch: "+name)
    print("KIRI_VERIFIED",name,target.stat().st_size,expected,flush=True)
    return name,target
def resolve_paths(pipeline=None,runtime=None,bridge=None,output=None,env=None):
    environ=os.environ if env is None else env
    pipe_val=pipeline or environ.get("HTG_PIPELINE_ROOT","").strip() or DEFAULT
    pipe_path=pathlib.Path(pipe_val).expanduser().resolve()
    rt_val=runtime or environ.get("HTG_RUNTIME_DIR","").strip()
    rt_path=pathlib.Path(rt_val).expanduser().resolve() if rt_val else (pipe_path/"runtime")
    if output:
        dest=pathlib.Path(output).expanduser().resolve()
    else:
        br_val=bridge or environ.get("HTG_BRIDGE_ROOT","").strip()
        br_path=pathlib.Path(br_val).expanduser().resolve() if br_val else (pipe_path/"bridge")
        dest=br_path/"worker-v1/release"
    return pipe_path,rt_path,dest
def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--pipeline",type=pathlib.Path,default=None)
    parser.add_argument("--runtime",type=pathlib.Path,default=None)
    parser.add_argument("--bridge",type=pathlib.Path,default=None)
    parser.add_argument("--output",type=pathlib.Path,default=None)
    parser.add_argument("--existing-zip",type=pathlib.Path,default=None)
    a=parser.parse_args()
    _,runtime,dest=resolve_paths(a.pipeline,a.runtime,a.bridge,a.output)
    approved_contract=ROOT/"infra/htg-pipeline/contract.py"
    if digest(runtime/"scripts/contract.py")!=digest(approved_contract) or "programme_limits(package)" not in (runtime/"scripts/render_edit.py").read_text():
        raise RuntimeError("Prepare the stopped/staged runtime with prepare-parallel-runtime.py before building revision 3")
    dest.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
    dest.mkdir(mode=0o700,parents=True,exist_ok=True)
    data={}
    for name in FILES:
        p=runtime/name
        if not p.is_file() or p.is_symlink():raise RuntimeError("Missing approved runtime file: "+name)
        data[name]=digest(p)
    client_files={name:digest(HERE/name) for name in TOP}
    client_files["README.md"]=hashlib.sha256(README_TEXT.encode()).hexdigest()
    client_files[".dockerignore"]=hashlib.sha256(DOCKERIGNORE).hexdigest()
    client_files.update({"kiri/"+name:spec[1] for name,spec in KIRI.items()})
    revision=hashlib.sha256(json.dumps({"runtime":data,"client":client_files},sort_keys=True,separators=(",",":")).encode()).hexdigest()
    manifest={"revision":revision,"files":data,"client_files":client_files}
    archive=dest/"HT-GROUP-Worker.zip"
    existing_zip=a.existing_zip or archive
    with tempfile.TemporaryDirectory(dir=dest,prefix="new-") as td:
        d=pathlib.Path(td);zpath=d/archive.name
        with ThreadPoolExecutor(max_workers=2) as pool:
            kiri_files=dict(pool.map(lambda name:fetch(name,d,existing_zip),KIRI))
        with zipfile.ZipFile(zpath,"w",zipfile.ZIP_DEFLATED,compresslevel=1,allowZip64=True) as z:
            for name in TOP:
                if name=="README.md": z.writestr("HT-GROUP-Worker/README.md",README_TEXT)
                else: z.write(HERE/name,"HT-GROUP-Worker/"+name)
            z.writestr("HT-GROUP-Worker/.dockerignore",DOCKERIGNORE)
            for name,p in kiri_files.items():z.write(p,"HT-GROUP-Worker/kiri/"+name,compress_type=zipfile.ZIP_STORED)
            for name in FILES:z.write(runtime/name,"HT-GROUP-Worker/runtime/"+name)
            z.writestr("HT-GROUP-Worker/runtime/revision.json",json.dumps(manifest,sort_keys=True))
        with zipfile.ZipFile(zpath) as z:
            assert len(z.namelist())==len(TOP)+len(FILES)+len(KIRI)+2
            bad=z.testzip()
            if bad:raise RuntimeError("CRC mismatch: "+bad)
            for name,expected in client_files.items():
                h=hashlib.sha256()
                with z.open("HT-GROUP-Worker/"+name) as f:
                    for b in iter(lambda:f.read(1024*1024),b""):h.update(b)
                if h.hexdigest()!=expected:raise RuntimeError("Client digest mismatch: "+name)
        info=d/"revision.json";info.write_text(json.dumps(manifest,sort_keys=True))
        zpath.chmod(0o600);info.chmod(0o600)
        print("RELEASE",revision,"ZIP_BYTES",zpath.stat().st_size,"SHA256",digest(zpath),flush=True)
        os.replace(zpath,archive);os.replace(info,dest/"revision.json")
    print(archive,flush=True)
if __name__=="__main__":main()
