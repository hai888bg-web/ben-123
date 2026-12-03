# HT-Group portable server-side pipeline

Mã nguồn dùng chung. Nhân viên truy cập web/API, không cần cài trình dựng, đăng nhập OS admin, VM hay dùng Gmail admin. Một deployment phục vụ nhiều khách hàng/Space; quyền OAuth, assets, slots và tác vụ tách biệt.

## Deployment

- Core API + worker có native tools htg_job_status và htg_job_submit, mount duy nhất thư mục bridge. HTG_PIPELINE_DATA_DIR là cấu hình deploy; không đưa registry, dữ liệu, SSH/OAuth vào git/image.
- Worker dựng video dùng chung: HTG_PIPELINE_ROOT, HTG_RUNTIME_DIR, HTG_WORKER_PYTHON, HTG_BRIDGE_ROOT, HTG_DUY_ROOT, HTG_SKILL_MANIFEST, HTG_SKILL_ARCHIVE. Server hiện tại có LaunchAgent; Linux/Docker có cấu hình tùy chọn compose.yml. Phải chuẩn bị skill ZIP/manifest đã xác minh, model ASR, thư viện và dữ liệu nguồn; file requirements.lock đã được kiểm trên Mac server hiện tại, cấu hình Docker/Linux cần build và kiểm thật trước production. Phần giọng đọc/TTS sử dụng API giọng đọc riêng bên ngoài (đã tách khỏi repo này).
- Dữ liệu mỗi deployment: jobs.sqlite, jobs/<job-id>/, versions/, runtime/, tenants/<scope-hash>/, bridge/scopes/<scope-hash>.json, bridge/status/<scope-hash>.json, bridge/requests/, bridge/receipts/. Owner-only 0700/0600. Scope hash SHA256(userId + "|" + spaceId). Registry do backend quản trị xuất từ đăng ký chính thức; chỉ 4 bot đúng vai trò, không tự đăng ký bằng tool. Mọi yêu cầu đều đối chiếu user/space/bot, mọi trạng thái đều lọc scope; không chép token hay kênh giữa các khách hàng.
- Status heartbeat và state chuyển theo dữ liệu thực. Start dựa trên scope + slot + mode, tránh trùng; production khóa cho tới khi preview đúng version ở PREVIEW_READY và operator tạo gate theo từng scope. Mỗi bot chỉ nộp request đúng vai trò; việc nộp candidate package không phải quyền sử dụng nội dung.
- Một worker render mỗi deployment, cùng SQLite/volume cục bộ. Nhiều máy chủ độc lập dùng cùng source, cấu hình và state riêng. Nếu muốn nhiều máy render song song cùng workload trên mạng, cần chuyển job lease sang PostgreSQL và dùng object storage/volume chia sẻ phù hợp; không chia sẻ SQLite qua mạng.
## Real gates

Source admission backend phải xác nhận quyền và hash cho candidate package, asset registry. Trusted QC backend phải tạo trusted-qc.json theo hợp đồng và khớp hash video, thumbnail, manifest. Preview không gọi Duy. Production gate riêng tenant chỉ bật khi preview đã được nghiệm thu. Upload không tự retry nếu kết quả mơ hồ; xác minh receipt/ledger riêng tenant.

Admin enrollment: `register-scope.mjs` validates the explicit account and Space membership, active license and four unique role bots using the database. It writes only that scope registration, refuses conflicts, and never enrolls another user implicitly. Existing deployment migrated one verified scope; newly provisioned accounts must have their four role bots provisioned and be registered via this trusted admin operation. No client-side OAuth keys or paths.

Trang crawler: deploy the pinned self-contained yt-dlp executable (verified SHA256 for current deployment: 1fa6733c37ea6fb51c99ad8fe785e7b5f3246c9b980230329d4fb72ed8d4d6) in `HTG_PIPELINE_DATA_DIR/tools/yt-dlp`, marked executable and readable by HTG_CRAWLER_USER. Crawler image and UID/GID are configurable and not tied to the current Mac image. Public metadata only; source media rights remain a separate gate.

Trusted media inventory: `tenants/<scope>/approved-assets.json` has version 1, exact scope hash and assets keyed by asset_ref; each record includes relative_path within the tenant asset store, file_sha256, rights_verified=true and independent rights_evidence_ref. Populate via verified licensed-source ingestion/admin. The worker automatically imports the exact candidate asset files and hashes, validates source/thumbnail/duration/retention contract, commits admission and transitions to ASSET_READY. Without this trusted inventory it fails closed; never derives rights solely from crawler metadata.

Control plane runs independently from the render executor. Heartbeat, incoming scoped requests and watchdog remain responsive while a video is rendering; one concurrent render executor per deployment. Status exposes last 100 jobs of the authenticated tenant, full history remains in SQLite.

Voice / narration synthesis is excluded from this repository and handled by the external voice API.

Native state wakeups: trusted per-scope enrollment accepts two explicit Sỹ-owned inactive routine IDs (HTG_ENROLL_PREVIEW_ROUTINE_ID / HTG_ENROLL_PRODUCTION_ROUTINE_ID). Worker publishes current committed state events to wakeups; native backend creates a real scoped Sỹ run with deterministic clientNonce (job, event sequence, stage), identical license and routine ownership checks, and enqueues into the existing Graphile run queue. Terminal or stale events cannot create new work; production requires the tenant gate and active production routine. Preview review is nonpublish only. Sỹ must not start a new job in state-event runs; delegates exactly one Trang/Huy run for actionable state events. The existing security gate admits only explicit operator-enrolled routine IDs with active license; unrelated routines retain their prior policy.

### External voice API exclusion

Voice synthesis and TTS narration adapters are excluded from this repository and provided via an external voice API. No local voice service or commercial TTS adapter is bundled or probed here.

### Owner retention acceptance policy (2026-12-01)

Keep 35–45% as the editing target. The accepted range is 30–50%, with 1 ms rounding tolerance; outside target but within acceptance is evidence only, not failure. Final runtime duration 20–25 minutes, clean footage, voice, rights and all remaining QC checks are unchanged. When extracting the original Bodycam V3 ZIP on a new server, apply `python3 infra/htg-pipeline/retention-policy-override.py <runtime-dir>` before starting the worker. Deploy the matching QC implementation from infra. The V3 archive stays immutable.
