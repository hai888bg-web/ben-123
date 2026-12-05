# Tổng quan dự án HT-Group 4-Bot Pipeline & Bản đồ sửa đổi mã nguồn

> *"Lập kế hoạch và chuẩn hóa đặc tả chi tiết cho toàn bộ hệ thống 4 Bot + QC của HT-Group / Rakazo theo triết lý sản xuất số lượng lớn (SLL), rảnh tay hoàn toàn (Hands-free) và tuyệt đối không chặn luồng."*

## Tóm tắt điều hành

Hệ thống sản xuất & xuất bản video tự động trên workspace `/Users/minim424gbram/BOT/rakazo` (trọng tâm tại `infra/htg-pipeline/`, `packages/adapters/src/runs/tools/` và `data/htgroup-skills/`) hiện đang mang nhiều chốt chặn cứng từ các phiên bản cũ (`REV2`/`REV3`): thời lượng cắt ghép kèm outro `240s` cố định, ép tổng tỷ lệ nguồn `50%–85%`, ép giọng local `HTG-01`/`LOCAL_READY`, fallback Docker `trang-research:8770`, nén Thumbnail `<200KB`, kiểm tra bản quyền `rights_verified`, Cổng QC đánh trượt/sinh `CONTINUE_PLAN`, và khóa xuất bản YouTube chờ Admin bấm duyệt tay. Sau 4 phiên làm rõ tuần tự (`Sỹ → Trang → Huy + Cổng QC → Duy`), toàn bộ quy tắc đã được tái cấu trúc để nối thông dây chuyền **Tìm nguồn song song (`12–25 phút`) → Dựng phim tốc độ cao (`30%–40%` mỗi nguồn, `20–25 phút`, blur logo 100% nội bộ, Voice API tiếng Anh) → QC không chặn luồng → Tự động đăng YouTube đúng lịch (`15 phút` lead time, dời slot linh hoạt, xóa file tạm 100%)**. Trọng tâm còn lại không phải thiết kế mới kiến trúc, mà là gỡ bỏ đồng bộ các hàm chặn cứng hiện hữu và giữ tuyệt đối **Kỷ luật thép** (chạy Native, không tạo bảng DB mới, cô lập từng Bot/Tenant, không xóa backup cũ).

## Mục đích, Lợi thế & Chỉ số thành công

- **Chuyển dịch cốt lõi:** Chuyển từ pipeline "chặn lỗi gắt gao – duyệt tay từng khâu" sang mô hình **SLL thông suốt + Cô lập lỗi tại điểm phát sinh (Fault Isolation)** trên hạ tầng Native (`local-vm`, SQLite `ledger.sqlite` + `job_history`, PostgreSQL native cho phân quyền scoped).
- **Lợi thế đạt được:**
  1. **Không nghẽn cổ chai tải nguồn:** Trang bắn Webhook `<5 giây` sau từng video + lùi cửa sổ `60 ngày` chia đều đa kênh + dùng đủ `12 skill` `htgroup-yt-*` tạo Metadata tiếng Anh + giữ Thumbnail `16:9` không nén.
  2. **Không nghẽn khâu dựng & QC:** Huy khởi chạy `<5 giây` khi có tối thiểu `2 nguồn`, lọc `30%–40%` mỗi nguồn (bù kho 60 ngày nếu `<20 phút`), che mờ `100%` logo tĩnh/động nội bộ, gọi Voice API tiếng Anh max 5 lần (fail-open + Yellow Alert, tuyệt đối cấm `HTG-01`), đi qua Cổng QC **không bao giờ Reject hay `CONTINUE_PLAN`**.
  3. **Tự động hóa khâu cuối (Hands-free) & Cô lập lỗi ở Duy:** Bật tự động đăng (`youtube_publish_enabled` / `AUTO_PUBLISH_ENABLED = true`) riêng cho `Scope/Owner` của Admin; xóa 8 hạng mục QC & hash Thumbnail khắt khe; Retry `429`/mạng 5 lần (`5s, 15s, 45s, 2m, 5m`); trễ slot tự dời kế tiếp/ngày hôm sau; hỏng file vật lý chỉ ghi Yellow Alert gửi Sỹ/Admin và bỏ qua ngay; mất token kênh nào chỉ khóa tạm kênh đó; xóa file tạm sau upload và gửi **Daily Summary** lúc `23:55`.
- **KPIs hợp nhất:** `0%` lỗi fallback Docker; `100%` video nguồn `12–25 phút` Raw Footage; độ trễ Webhook & kích hoạt dựng `<5 giây`; thành phẩm `20–25 phút` (`+4 phút` ân hạn tối đa khi kịch bản chưa hết, `0s` outro cố định); `0` lần fallback giọng Local; `0%` tỷ lệ bị QC đánh trượt hay Duy chặn bởi 8 hạng mục QC; `100%` video hợp lệ tự động đăng YouTube đúng lịch (`0` lần Admin duyệt tay); chỉ dừng/Red Alert khi sập YouTube API toàn cục hoặc mất token kênh.

## Mục tiêu đã chốt (4 Bot + Cổng QC)

1. **Bot 1 (Sỹ — Điều phối trưởng):** Kiểm tra đầu vào `2–5 nguồn` (`0%` chặn oan), đọc quyền xuất bản `read-only`, điều phối Webhook/DB `job_history` thời gian thực, kích hoạt `self_repair` (`5s, 15s, 45s`) & `monitor_24h` (chỉ dọn Job treo `>24h`), nhận log Yellow Alert từ QC/Huy/Duy mà không ép dựng lại (`CONTINUE_PLAN` bị xóa).
2. **Bot 2 (Trang — Tìm nguồn & Thumbnail):** Cố định Native Crawler `127.0.0.1:8770` (xóa fallback Docker), lọc kép `Raw Footage` `12–25 phút` (`0` kiểm duyệt bản quyền), tải `(Số video cần) × 5` chia đều đa kênh trong cửa sổ `60 ngày`, vận hành `12 skill` `htgroup-yt-*` tạo Metadata tiếng Anh + `WAITING_THUMBNAIL` `16:9` không nén (tối đa 5 lần gọi, fallback ảnh lần 5 hoặc Raw Frame của Huy + Yellow Alert).
3. **Bot 3 (Huy) & Cổng QC Độc Lập:** Dựng song song `<5 giây` (`mới trước, cũ sau`), lọc cốt lõi `30%–40%` mỗi video gốc cho thành phẩm `20–25 phút` (`+4 phút` ân hạn tối đa), blur `100%` logo tĩnh/động nội bộ, lồng tiếng Anh qua Voice API max 5 lần (cấm `Local Qwen`/`HTG-01`), bàn giao 1 Raw Frame sạch cho Trang và xóa raw source của Job xong; đại tu Cổng QC sang chế độ chỉ ghi Yellow Alert và luôn đẩy thẳng sang Duy.
4. **Bot 4 (Duy — Tự động xuất bản):** Tính đúng `total_videos_per_day` báo Trang; nhận video/Metadata/1 ảnh Thumbnail không qua 8 hạng mục QC hay hash khắt khe; hạ `lead time` còn `15 phút`; bật Auto-publish đúng `Scope/Owner`; gắn Unique Job/Video ID chống trùng; Retry `429`/mạng 5 lần; tự dời slot khi trễ (cả sang hôm sau); cô lập file lỗi/kênh mất token; dọn file tạm `100%` và gửi Daily Report `23:55`.

## Các bên liên quan chính

- **Chủ dự án / Admin *(Người phê duyệt)*:** Thiết lập cấu hình, kênh, khung giờ và cấp token YouTube 1 lần; nhận Daily Report `23:55`; chỉ can thiệp khi nhận Red Alert sập API/mất token hoặc lỗi cấu hình Native chí mạng.
- **Bot 1 (Sỹ), Bot 2 (Trang), Bot 3 (Huy), Bot 4 (Duy):** 4 tác nhân thực thi tuần tự theo mô hình hướng sự kiện (`Webhook` + SQLite `job_history` + `release_queue`), cô lập trách nhiệm, cấm can thiệp chéo dữ liệu/mã nguồn.
- **Cổng QC Độc Lập, Module Quản lý kênh & Lịch nội bộ, Voice/Thumbnail/Crawler/YouTube API:** Các dịch vụ nội bộ và cổng API ngoài vận hành dưới giới hạn Circuit Breaker (5 lần) và bảo mật token (`env`/`0600`).
- **Lập trình viên / AI Code:** Triển khai sửa mã nguồn đúng đặc tả đã chốt, giữ Native stack, không tạo bảng DB mới, không xóa backup cũ, không sửa chéo hoặc tự ý thêm rào cản.

## Phạm vi, Ngoại trừ & Ràng buộc cứng

- **Trong phạm vi triển khai:** Cập nhật logic tìm nguồn/Webhook/Thumbnail của Trang; chính sách thời lượng, tỷ lệ cắt `30%–40%`, Voice API tiếng Anh, che mờ logo nội bộ, trích Raw Frame và xóa raw source của Huy; gỡ bỏ hoàn toàn Reject/chặn luồng/`CONTINUE_PLAN` ở Cổng QC; gỡ bỏ 8 hạng mục QC/duyệt tay/hash Thumbnail, hạ `lead time = 15 phút`, thêm Auto-publish scoped, Retry 5 lần, dời slot qua ngày, cô lập lỗi file/kênh, xóa file tạm sau đăng và Daily Report `23:55` ở Duy.
- **Ngoài phạm vi:** Mọi tính năng dùng Docker (`trang-research:8770`), Render đám mây, giọng Local (`HTG-01`/`LOCAL_READY`), chèn outro cố định `240s`, ép tỷ lệ `50%–85%`, kiểm tra `rights_verified`, nén Thumbnail `<200KB`, tạo bảng Database mới, xóa file backup cũ (`.fix-backups-*`), hardcode/in log token, hoặc áp dụng Auto-publish chéo sang Tenant khác.
- **Ràng buộc hạ tầng & bảo mật:** Chạy hoàn toàn Native trên `local-vm` + PostgreSQL native + SQLite hiện có (`ledger.sqlite` với `job_history`, `release_queue`, `thumbnail-claims`); mọi API Key / OAuth token / `PRIVATE_MCP_TOKEN` đọc từ biến môi trường hoặc tệp cấu hình phân quyền `0600`.

---

## Bản đồ mã nguồn hiện có & Các điểm cần thay đổi chi tiết

Workspace `/Users/minim424gbram/BOT/rakazo` gồm phần nền tảng TypeScript/Node (`apps/`, `packages/adapters/`), kho kỹ năng (`data/htgroup-skills/` đủ 12 skill `htgroup-yt-*`) và lõi pipeline Python (`infra/htg-pipeline/` gồm orchestrator, crawler, admission/warehouse, builder, worker, QC, publisher, monitor, self-repair và bộ test `test_*.py`). Dưới đây là bảng đối chiếu trực tiếp những điểm mã nguồn cần sửa theo 4 bản đặc tả mới:

### 1. Khối Bot 2 (Trang) — Crawler, Nguồn 12–25 phút, Webhook & Thumbnail 16:9

| Tệp mã nguồn | Hiện trạng đang chạy (Cũ) | Thay đổi bắt buộc theo đặc tả mới |
| :--- | :--- | :--- |
| `packages/adapters/src/runs/tools/run-tools-private-trang.ts` | Dòng `57` fallback sang `http://trang-research:8770/query` khi `SANDBOX_PROVIDER !== "local-vm"`; dòng `89` kiểm tra `proof.rights_verified !== false`. | Xóa bỏ hoàn toàn nhánh fallback `trang-research:8770`; ép Fail-fast + Red Alert nếu thiếu `SANDBOX_PROVIDER=local-vm` hoặc `HTG_TRANG_NATIVE=1`. Đảm bảo trả metadata đầy đủ cho luồng 12 skill. |
| `packages/adapters/src/runs/tools/htg-thumbnail.ts` | Dòng `58`, `110` giới hạn kích thước JPEG `<= 200_000` bytes và kiểm tra hash khắt khe. | Gỡ bỏ giới hạn `200_000` (`200KB`) và mọi bước nén làm giảm chất lượng; giữ chuẩn `16:9`. |
| `infra/htg-pipeline/thumbnail_workflow.py` | Dòng `9` đặt `MAX_JPEG=200_000`, dòng `30` chặn nếu vượt `MAX_JPEG`. | Xóa `MAX_JPEG = 200_000` và điều kiện kiểm tra trần dung lượng; giữ nguyên khóa `thumbnail-claims`, tối đa **5 lần/Job**, fail-open đẩy ảnh lần 5 hoặc **Raw Frame** của Huy + Yellow Alert gửi Sỹ (không dừng Job). |
| `infra/htg-pipeline/source_policy.py` | Dòng `5`: `MIN_SOURCE_SECONDS, MAX_SOURCE_SECONDS = 900.0, 1800.0` (`15–30 phút`). | Đổi sang `720.0, 1500.0` (`12–25 phút`), lọc 100% **Raw Footage** (cấm compilation), bỏ bước kiểm duyệt bản quyền tại Trang. |
| `infra/htg-pipeline/crawler/server.py`, `job_history.py`, `worker_dispatch.py` | Crawler bind `127.0.0.1:8770`; thiếu cơ chế Webhook `<5s` retry 3 lần cách `1s` fallback ghi `"Video đã sẵn sàng"` vào `job_history` + cửa sổ 60 ngày chia đều đa kênh. | Bổ sung phân bổ đều đa kênh trong **cửa sổ 60 ngày** (`20–30 nguồn`), Webhook `<5s` (retry `3×1s` -> fallback ghi thẳng `job_history` + Yellow Alert cho Sỹ, không Red Alert Admin), bảo vệ file Huy đang Lock. |

### 2. Khối Bot 3 (Huy) & Cổng QC Độc Lập — Dựng phim, Voice API & Không chặn luồng

| Tệp mã nguồn | Hiện trạng đang chạy (Cũ) | Thay đổi bắt buộc theo đặc tả mới |
| :--- | :--- | :--- |
| `infra/htg-pipeline/parallel_pipeline.py` & `asset_warehouse.py` & `asset_admission.py` | `parallel_pipeline.py:74`, `asset_warehouse.py:397`, `asset_admission.py:104` chặn nếu `rights_verified is not True` (`blocked_rights`). | Gỡ bỏ hoàn toàn kiểm tra `rights_verified` / `rights-evidence.json`; giữ thứ tự mới trước/cũ sau (`order_files`), bổ sung **Lock** file nguồn đang dựng, Listener `<5s` qua Webhook/DB `job_history` (đủ `2 nguồn` dựng ngay), cho phép lấy thêm nguồn bù từ kho 60 ngày nếu `2–5` nguồn vẫn `<20 phút`. |
| `infra/htg-pipeline/package_builder.py` & `contract.py` | `package_builder.py:25–26` đặt `MIN_RETENTION_RATIO = 0.20`, `MAX_RETENTION_RATIO = 0.40`; dòng `116, 198, 469` cộng `outro_seconds = 240.0`; dòng `340` kiểm tra `rights_verified`. `contract.py:18, 253, 282, 324` ép `VOICE_PROFILE = "HTG-01"`, `rights_verified`, `estimated_outro_seconds == 240`. | Cập nhật `MIN_RETENTION_RATIO = 0.30` (giữ `0.40` cho **từng** video gốc, xóa bỏ ép tổng `50%–85%`); đặt `outro_seconds = 0`, chuẩn `1200–1500s` (`20–25 phút`, tối đa `+240s` ân hạn chỉ khi kịch bản chưa kết thúc ở phút 25); bỏ `rights_verified` và `HTG-01`. |
| `infra/htg-pipeline/bridge_worker.py` & `workflow.py` | `bridge_worker.py:371–380, 467, 473, 492–509, 877` ép `HTG-01`, `LOCAL_READY`, `outro_seconds: 240`, `min/max_original 900–1800`, `output 1440–1740`, trả `CONTINUE_PLAN`. `workflow.py:107, 486, 500` chặn `REMOTE_VOICE_REQUIRES_LOCAL_HTG_01` và kiểm tra profile `HTG-01`. | Xóa hoàn toàn `LOCAL_READY`, `HTG-01`, `REMOTE_VOICE_REQUIRES_LOCAL_HTG_01`, nhánh `CONTINUE_PLAN` và chính sách outro `240s` cũ; ép lời bình **tiếng Anh** qua **Voice API** tối đa **5 lần** (fail-open vẫn xuất video + Yellow Alert cho Sỹ/Admin, không giữ Job); tích hợp CV + FFmpeg che mờ **100% logo tĩnh/động**, retry render max **3 lần**, xuất **1 Raw Frame sạch** về Trang và xóa raw source của Job đã hoàn tất. |
| `infra/htg-pipeline/qc_review.py` | Lớp `Rejected`, hàm ghi `FAIL` (`118–125`), kiểm tra `OUT_OF_1200_1500` (`163`), `outro_limits` (`540–544`), `THUMBNAIL_HASH` (`855`), `HTG-01` (`261–283, 954–1006`) đánh trượt và chặn đẩy sang Duy. | **Đại tu toàn diện:** Tắt/gỡ bỏ mọi nhánh đánh trượt (`Reject`/`FAIL`/`QC_REJECTED`) và chặn luồng; chỉ kiểm tra nhẹ (hoặc bỏ qua) rồi ghi log **Yellow Alert** gửi **Sỹ/Admin** khi có bất thường, **luôn tự động đẩy thẳng** mọi thành phẩm sang hàng chờ của Duy. |

### 3. Khối Bot 4 (Duy) & Bot 1 (Sỹ) — Tự động đăng tải, Xếp lịch & Cô lập lỗi

| Tệp mã nguồn | Hiện trạng đang chạy (Cũ) | Thay đổi bắt buộc theo đặc tả mới |
| :--- | :--- | :--- |
| `infra/htg-pipeline/publisher_bridge.py` | Dòng `40–97, 300–327, 521–536, 677, 730–738` ép `trusted-qc.json` đạt `APPROVE_FOR_PUBLISH` + 8 hạng mục `QC_CHECKS`, kiểm tra `thumbnail_workflow.verified` và tự nối chuỗi AI-edited; dòng `219–236` tắt live publish mặc định (`HTG_ALLOW_LIVE_YOUTUBE_PUBLISH='0'`) và khóa `operator_approval_required`; dòng `453, 477` ép `lead >= 30` (mặc định `300`); dòng `761–820` đánh `MISSED` khi `MISSED_PUBLISH_WINDOW`. | Xóa bỏ hoàn toàn kiểm tra 8 hạng mục `QC_CHECKS`, thời lượng và hash Thumbnail/chuỗi AI; bật `youtube_publish_enabled` / `AUTO_PUBLISH_ENABLED = true` **duy nhất cho `Scope/Owner` của Admin** và xóa cờ `operator_approval_required`; tải đúng chế độ kênh (`Public` hoặc `Private`/`Unlisted` + hẹn giờ) kèm bắt buộc `Made for Kids`; hạ `minimum_lead_minutes = 15`; thay `MISSED` bằng tự động dời slot kế tiếp/ngày hôm sau; gắn **Unique Job/Video ID** chống trùng; Retry mạng/`429` **5 lần** (`5s, 15s, 45s, 2m, 5m`); cô lập lỗi từng file (Yellow Alert Sỹ/Admin + bỏ qua ngay) & từng kênh mất token (khóa tạm kênh lỗi + Red Alert); tự xóa `100%` file tạm sau khi upload xong; thêm **Daily Report `23:55`** (`Asia/Ho_Chi_Minh`). |
| `infra/htg-pipeline/orchestrator.py`, `monitor_24h.py`, `self_repair.py`, `customer_pipeline_prep.py` | Chưa đồng bộ hết ngưỡng Retry (`5s, 15s, 45s`), cô lập Yellow/Red Alert mới và vẫn còn kiểm tra `rights_verified` (`customer_pipeline_prep.py:385`), `CONTINUE_PLAN` / `MISSED` cũ (`orchestrator.py` / `test_orchestrator.py`). | Giữ nguyên cấu trúc DB (`ledger.sqlite`, `job_history`, `release_queue`), cập nhật đồng bộ quy tắc không đánh trượt QC, bảo vệ `self_repair` (`3 lần: 5s, 15s, 45s`), `monitor_24h` chỉ dọn job treo `>24h`, gỡ `rights_verified`. |
| Bộ kiểm thử (`infra/htg-pipeline/test_*.py` & `packages/adapters/src/runs/tools/run-tools-private-htg.test.ts`) | Các test hiện tại đang assert đúng hành vi cũ (`HTG_ALLOW_LIVE_YOUTUBE_PUBLISH='0'`, `APPROVE_FOR_PUBLISH`, `MISSED_PUBLISH_WINDOW`, `rights_verified=True`, `MAX_JPEG=200_000`, `lead=30`). | Cập nhật bộ test đồng bộ với các đặc tả mới sau khi sửa mã nguồn để xác minh hồi quy đầy đủ (`test_permission_separation.py`, `test_native_scoped_access.py`, `test_parallel_pipeline.py`, `test_customer_pipeline_prep.py`, `test_production_policy.py`, `test_m2_retry_and_monitor.py`, `test_orchestrator.py`, `test_source_policy.py`). |

## Điểm chưa rõ & Lưu ý triển khai

- **Không còn mâu thuẫn thiết kế chưa giải quyết:** Mọi thông số cứng (`12–25 phút`, `30%–40%`, `20–25 phút` + `4 phút` ân hạn, `5` lần API Voice/Thumbnail/Retry `429`, `15 phút` lead time, `23:55` Daily Report) đều đã được Admin chốt dứt khoát.
- **Điểm cần kiểm tra khi bắt đầu sửa code:**
  - Xác nhận biến môi trường & đường dẫn lưu OAuth token / API Key thực tế trên máy trạm `local-vm` (`0600`) để không làm gãy Scope đang chạy.
  - Chuẩn bị bộ lọc CV/FFmpeg nội bộ cho **Huy** sao cho phát hiện được cả logo tĩnh lẫn động mà vẫn đảm bảo tốc độ render song song.
  - Kiểm tra lại các script/tác vụ nền xem việc tự động bật `AUTO_PUBLISH_ENABLED = true` đã khóa chặt theo đúng `Scope/Owner` của Admin trước khi chạy thử nghiệm thật.

## Thống kê phiên làm rõ

Số liệu chính thức từ phiên làm rõ cuối cùng (**Bot 4: Duy**, mã phiên `ymqdsb`) cùng tổng hợp cả chuỗi 4 phiên đã hoàn tất:

| Chỉ số | Giá trị (Phiên Bot 4 — Duy) | Ghi chú toàn chuỗi 4 Bot |
| :--- | :--- | :--- |
| Trạng thái phiên | Hoàn tất (`completed`) | Cả 4 phiên (`boquxg`, `hxsthp`, `i6fu8u`, `ymqdsb`) đều đã hoàn tất |
| Số lượt phản hồi câu hỏi của Admin | 20 lượt | Tổng cộng 89 lượt trên cả 4 phiên (`22 + 25 + 22 + 20`) |
| Trường Mục đích đã thu thập | 3/3 (Purpose, Advantage, Measurement) | Đầy đủ `3/3` cho từng Bot |
| Số Mục tiêu đã chốt | 3 | Tổng cộng 12+ mục tiêu phân vai rõ giữa 4 Bot & QC |
| Số Bên liên quan đã lập hồ sơ | 9 | Bao trùm 4 Bot, QC, Admin, APIs, Quản lý kênh & AI Code |
| Mục Phạm vi (Trong / Ngoài phạm vi) | 8 Trong phạm vi / 4 Ngoài phạm vi | Đã gom 1 mục còn lại (`dời slot qua ngày`) vào Trong phạm vi |
| Ràng buộc cứng đã chốt | 7 | Cố định `15 phút`, Retry `5 lần`, `23:55`, Native, Bảo mật, Xóa tạm |
| Giả định / Phát hiện tồn đọng | 0 Giả định / 0 Phát hiện chưa xử lý | Mọi điểm nghi vấn mã nguồn từ bản audit đã được giải quyết hết |
