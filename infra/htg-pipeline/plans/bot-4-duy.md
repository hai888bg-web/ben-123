# KẾ HOẠCH & ĐẶC TẢ CHI TIẾT — BOT 4: DUY (PUBLISHER / ĐĂNG TẢI)

> **Trạng thái:** Đã chốt bởi Chủ dự án / Admin (2026-12-06)  
> **Phạm vi:** Bot 4 (Duy), tính chỉ tiêu ngày, tiếp nhận đầu vào linh hoạt, lịch phát hành nội bộ và tự động đăng tải YouTube không duyệt tay trong hệ thống 4 Bot + QC (HT-Group / Rakazo)

---

## 1. Mục đích, Lợi thế & Chỉ số thành công (KPIs)

- **Vai trò cốt lõi:** Duy là **Publisher / Đăng tải tự động 100% (Hands-free)** chạy trực tiếp trên máy chủ cục bộ (Native): truy vấn module Quản lý kênh để tính đúng tổng số video cần đăng trong ngày báo cho **Trang**; tiếp nhận thông suốt mọi video từ **Huy** kèm Metadata tiếng Anh + **1 file ảnh Thumbnail** từ **Trang** (dù ảnh API lần 5 hay ảnh Raw Frame dự phòng); xếp lịch và tự động đẩy lên **YouTube** đúng khung giờ cấu hình mà **không bắt Admin bấm duyệt thủ công từng bài**; cô lập lỗi ở mức từng video/từng kênh; và dọn sạch file tạm sau khi đăng xong.
- **Lợi thế so với bản cũ:**
  1. **Tự động hóa khâu cuối hoàn toàn (Hands-free):** Kích hoạt tự động xuất bản cho riêng phạm vi (`Scope/Owner`) của Admin — cấu hình 1 lần rồi rảnh tay hoàn toàn, không còn cảnh kẹt cờ chờ Admin bấm duyệt từng video.
  2. **Chạy thông suốt số lượng lớn (High Throughput):** Đập bỏ hoàn toàn chốt chặn QC 8 hạng mục, bỏ kiểm tra hash Thumbnail khắt khe và bỏ nối chú thích AI tự động, mở thông 100% đầu ra từ Huy/Trang vào hàng chờ xuất bản.
  3. **Cô lập lỗi rõ ràng (Fault Isolation):** File video hỏng vật lý chỉ ghi **Yellow Alert** gửi **Sỹ/Admin** và bỏ qua ngay; video trễ khung giờ tự động dời slot kế tiếp; kênh riêng lẻ mất token chỉ khóa tạm đúng kênh đó — tuyệt đối không chặn cả hàng đợi hay các kênh khác.
- **KPIs đo lường:**
  - **Khớp 100% chỉ tiêu & lịch trình:** Tính đúng tổng số video ngày báo cho Trang; xếp đủ số slot vào lịch nội bộ; đạt **100%** video được đẩy lên YouTube tự động đúng khung giờ với **0 lần** bắt Admin bấm duyệt tay.
  - **Không tắc hàng chờ & nhận linh hoạt:** **0 lần** chặn video vì lỗi QC 8 hạng mục hay kiểm tra hash Thumbnail khắt khe; **100%** video nhận kèm Metadata tiếng Anh + 1 ảnh Thumbnail (kể cả ảnh lần 5 hay Raw Frame dự phòng) đều vào lịch bình thường.
  - **Cô lập lỗi & cảnh báo đúng cấp:** **0 lần** 1 video hỏng làm dừng hay ảnh hưởng các video khác trong hàng chờ (chỉ ghi **Yellow Alert** cho **Sỹ/Admin** và chạy tiếp); chỉ dừng luồng báo **Red Alert** cho **Admin** khi **YouTube API sập hoàn toàn** hoặc **mất kết nối token của kênh** (chỉ khóa tạm kênh lỗi token, các kênh khác vẫn đăng bình thường).

---

## 2. Đầu việc chính xác, Quy tắc xuất bản & Vùng cấm của Duy

### 2.1. Quy trình chuẩn của Bot 4 (Duy)
1. **Tính chỉ tiêu ngày & Xếp lịch nội bộ (`Asia/Ho_Chi_Minh`):**
   - Đọc đúng `daily_limit` và các khung giờ phát hành (`release_times`) theo múi giờ Việt Nam của từng kênh đang bật (`enabled = true`) trong đúng phạm vi (`Scope/Owner`) của Admin để tính tổng số video cần đăng trong ngày (`total_videos_per_day`) và báo cho **Trang**.
   - **Tái sử dụng hạ tầng cũ:** Lưu trữ toàn bộ lịch phát hành trong cấu trúc lịch nội bộ hiện có (`release_queue` trong `ledger.sqlite` và `job_history`), **tuyệt đối không tạo bảng Database mới**.
   - **Nới lỏng thời gian chờ (Lead Time):** Giảm `minimum_lead_minutes` xuống tối thiểu **`15 phút`**. Nếu video được Huy giao sát giờ mà vẫn kịp khung giờ đăng, Duy cho đăng ngay lập tức.
   - **Gắn định danh chống đăng trùng lặp:** Mỗi video trong hàng chờ phải gắn **Unique Job/Video ID** duy nhất, đảm bảo một video chỉ được đẩy lên đúng 1 kênh duy nhất 1 lần (tránh YouTube đánh spam).
2. **Tiếp nhận đầu vào thông suốt (Đập bỏ chốt chặn QC & Nới lỏng Thumbnail):**
   - **Đập bỏ hoàn toàn chốt chặn QC cũ (Xóa 8 hạng mục):** Tuyệt đối **không** kiểm tra lại chứng nhận QC (`APPROVE_FOR_PUBLISH`) hay ép buộc đủ 8 hạng mục (`visual`, `audio`, `facts`, `rights`, `thumbnail_title_match`, `retention`, `duration`, `voice`), cũng **không** chặn thời lượng tại Duy. Hễ Huy đẩy video sang là Duy nhận bất kể trạng thái/lỗi gì.
   - **Nới lỏng hoàn toàn điều kiện Thumbnail:** **Không** kiểm tra hash khắt khe, **không** kiểm tra `thumbnail_workflow.verified`, và **không** tự động nối chú thích AI (`"Thumbnail is AI-edited illustration..."`). Chỉ cần nhận đúng **1 file ảnh** từ **Trang** (bất kể ảnh API lần 5 hay ảnh Raw Frame dự phòng của Huy) kèm **Metadata tiếng Anh** (Tiêu đề, Mô tả, Tag) là đưa thẳng vào lịch đăng.
3. **Kích hoạt Tự động đăng bài lên YouTube (Auto-Publish):**
   - Bật cờ tự động đăng bài (`youtube_publish_enabled` / `AUTO_PUBLISH_ENABLED = true`, kèm cờ live publish của scope) **duy nhất cho Scope/Owner hiện tại của Admin**, đồng thời **xóa bỏ hoàn toàn cờ khóa chờ Admin duyệt tay** (`operator_approval_required`).
   - Đẩy video, Thumbnail và Metadata tiếng Anh lên YouTube đúng theo cấu hình từng kênh: đăng **`Public`** ngay đúng giờ slot, hoặc đăng **`Private` / `Unlisted`** kèm **hẹn giờ công khai tự động** (`publishAt`).
   - **Bắt buộc khai báo đối tượng khán giả:** Điền đầy đủ cờ `Made for Kids` (có/không dành cho trẻ em) cho mọi lượt tải lên để tuân thủ chính sách YouTube, tránh bị gậy vô lý.
4. **Cơ chế Retry, Dời slot qua ngày & Cô lập lỗi (Zero-Blocking):**
   - **Lỗi mạng chập chờn hoặc giới hạn API trong ngày (lỗi `429`):** Tự động thử lại (**Retry**) tối đa **`5 lần`** với thời gian giãn cách tăng dần: **`5s` → `15s` → `45s` → `2 phút (120s)` → `5 phút (300s)`**.
   - **Trễ khung giờ hoặc hết 5 lần Retry vẫn lỗi:** Tuyệt đối **không** giữ làm nghẽn hàng chờ hay đánh `MISSED` làm rớt bài. Tự động dời sang **slot trống kế tiếp** trong ngày và ghi **Yellow Alert**; nếu trễ quá slot cuối cùng trong ngày thì **tự động dời sang slot trống đầu tiên của ngày hôm sau** (không làm rớt hay hủy video).
   - **File video hỏng vật lý không đăng được:** Ghi log **Yellow Alert** gửi **Sỹ/Admin** và **lập tức bỏ qua video lỗi đó** để tiếp tục đăng các video hợp lệ tiếp theo trong hàng chờ.
   - **Lỗi mất token / xác thực kênh (`Red Alert`):** Chỉ dừng và báo **Cảnh báo đỏ (Red Alert)** cho Admin khi **YouTube API sập hoàn toàn** hoặc **token kênh hết hạn / bị thu hồi / mất kết nối**. Nếu chỉ một kênh cụ thể bị lỗi token, **chỉ khóa tạm kênh đó** để Admin đăng nhập lại — **các kênh còn lại vẫn tiếp tục đăng bài bình thường**.
5. **Tự động dọn dẹp ổ cứng & Báo cáo cuối ngày:**
   - Ngay sau khi YouTube xác nhận tải lên thành công, tự động xóa **`100%`** các file video và ảnh Thumbnail tạm trong thư mục chờ (`inbox/<job_id>/`) để giải phóng dung lượng ổ cứng cho các video tiếp theo.
   - Giữ nguyên **`100%`** các bản sao lưu (`backup`) cũ của hệ thống, tuyệt đối không xóa.
   - Gửi **Báo cáo tổng hợp cuối ngày (Daily Report / Daily Summary)** cố định vào lúc **`23:55` hàng ngày (`Asia/Ho_Chi_Minh`)** cho Admin gồm:
     - Tổng số video đã đăng thành công trong ngày;
     - Số lượng / danh sách video bị bỏ qua kèm lý do **Yellow Alert**;
     - Danh sách các video bị dời sang slot kế tiếp / ngày hôm sau.

### 2.2. Ranh giới đỏ & Kỷ luật thép (Forbidden Zones — CẤM TUYỆT ĐỐI)
- **CẤM** giữ lại bất kỳ bước kiểm tra 8 hạng mục QC, chặn thời lượng, kiểm tra hash Thumbnail khắt khe, nối ghi chú AI rườm rà, hoặc bắt Admin bấm duyệt thủ công từng bài tại Duy.
- **CẤM** rò rỉ dữ liệu, chia sẻ token OAuth hay bật cờ `AUTO_PUBLISH_ENABLED` chéo sang các Scope / Tenant khác ngoài Scope/Owner hiện tại của Admin (**Tenant Isolation**).
- **CẤM** hardcode OAuth token YouTube vào mã nguồn hoặc in token ra log hệ thống (chỉ nạp từ biến môi trường hoặc tệp cấu hình riêng có phân quyền hạn chế `0600`).
- **CẤM** dừng toàn hàng đợi vì 1 file video hỏng vật lý; **CẤM** dừng các kênh khác khi chỉ 1 kênh cụ thể bị mất token.
- **CẤM** tạo bảng Database mới, dựng thêm dịch vụ container nặng (bắt buộc chạy **Native** trên máy chủ cục bộ), hoặc xóa các file sao lưu (`backup`) cũ.
- **CẤM** AI Code tự ý sửa chéo mã nguồn tìm nguồn của **Trang** hay dựng phim của **Huy**, và **CẤM** tự ý vẽ thêm rào cản kiểm duyệt làm nghẽn luồng đăng bài tự động.

---

## 3. Ranh giới phối hợp với các bên liên quan

| Bên liên quan | Ranh giới & Giao tiếp với Duy |
| :--- | :--- |
| **Chủ dự án / Admin** | Cấu hình kênh, khung giờ, chế độ hiển thị và cấp token YouTube một lần đầu rồi rảnh tay hoàn toàn; nhận **Daily Summary lúc `23:55`** (`Asia/Ho_Chi_Minh`); chỉ nhận **Red Alert** khi YouTube API sập toàn cục hoặc mất kết nối token kênh; yêu cầu **Tenant Isolation** tuyệt đối cho Scope/Owner hiện tại. |
| **Bot 2 (Trang)** | Nhận chính xác tổng chỉ tiêu video cần đăng trong ngày (`total_videos_per_day`) từ Duy; cung cấp Metadata tiếng Anh và đúng **1 file ảnh Thumbnail** (ảnh API lần 5 hoặc ảnh Raw Frame dự phòng từ Huy). Duy không chặn vì hash hay chú thích AI. |
| **Bot 3 (Huy)** | Đẩy video đã dựng xong qua Cổng QC không chặn vào hàng chờ của Duy. Huy không can thiệp lịch đăng của Duy; Duy nhận mọi video Huy đẩy sang (gặp file hỏng vật lý thì báo Yellow Alert và bỏ qua ngay). |
| **Cổng QC Độc Lập (Backend)** | Chỉ chuyển tiếp thông suốt, không đánh trượt hay chặn luồng. Duy xóa bỏ hoàn toàn việc kiểm tra lại chứng nhận QC 8 hạng mục trước khi xếp lịch/đăng. |
| **Bot 1 (Sỹ)** | Nhận **Yellow Alert** cùng Admin khi Duy gặp file hỏng vật lý hoặc vượt quá 5 lần Retry phải dời slot, để theo dõi vận hành chung mà không cản trở các video hợp lệ khác. |
| **Module Quản lý kênh & Lịch nội bộ** | Cung cấp hạn mức ngày và khung giờ `Asia/Ho_Chi_Minh` của từng kênh đang bật; nới `lead time` xuống **15 phút**; tái sử dụng `release_queue` (`ledger.sqlite`) & `job_history` (không tạo bảng mới), bỏ cờ duyệt tay, hỗ trợ dời slot kể cả sang ngày hôm sau và gắn **Unique Job/Video ID** chống trùng. |
| **YouTube API / Kênh xuất bản** | Tiếp nhận video, Thumbnail, Metadata tiếng Anh, khai báo `Made for Kids` và chế độ `Public` / `Private`/`Unlisted` + hẹn giờ; thực thi **Retry 5 lần** (`5s, 15s, 45s, 2m, 5m`) cho lỗi mạng/429; khóa tạm đúng kênh lỗi token khi xảy ra lỗi xác thực từng kênh. |
| **Lập trình viên / AI Code** | Tuân thủ kỷ luật thép: được Admin phê duyệt sửa đúng phần xếp lịch và xuất bản của **Duy**; bảo mật token tuyệt đối, giữ backup cũ, giữ hạ tầng Native; cấm sửa chéo Trang/Huy và cấm vẽ thêm rào cản chặn luồng. |

---

## 4. Điểm đồng bộ mã nguồn đã xác minh (cho giai đoạn triển khai)

- `infra/htg-pipeline/publisher_bridge.py`:
  - **Xóa bỏ rào cản QC 8 hạng mục & hash Thumbnail (dòng `40–97`, `300–327`, `521–536`, `730–738`):** Gỡ bỏ chặn cứng từ `QC_CHECKS`, `qc_flags`, `production_duration_error`, `verified_qc`, `verified_qc_bundle`, `APPROVE_FOR_PUBLISH`, `thumbnail_workflow.verified(job)`, và bỏ tự động nối chuỗi `"\nThumbnail is AI-edited illustration; not an unaltered evidence frame."` tại `final_thumbnail` / `approval`.
  - **Kích hoạt Auto-Publish đúng Scope & Bỏ duyệt tay (dòng `219–236`, `300–327`):** Bật cờ `live_publish_stage_enabled()` / `youtube_publish_enabled(scope, account_id)` / `AUTO_PUBLISH_ENABLED = true` duy nhất cho Scope/Owner hiện tại (cô lập tenant chặt chẽ); gỡ bỏ chặn `operator_approval_required is True` trong `internal_schedule_verified` và cho phép cấu hình `Public` đúng slot hoặc `Private`/`Unlisted` kèm hẹn giờ công khai tự động (`publishAt`), điền bắt buộc khai báo đối tượng khán giả (`Made for Kids` / `audience_confirmed`).
  - **Nới Lead Time & Xếp slot qua ngày (dòng `237–298`, `732–829`):** Hạ `minimum_lead_minutes` từ mặc định `300` (tối thiểu `30`) xuống **`15` phút** (giao sát giờ vẫn kịp slot thì đăng ngay); thay thế nhánh đóng `MISSED_PUBLISH_WINDOW` (`MISSED`) bằng logic tự động dời sang slot trống kế tiếp trong ngày (hoặc slot trống đầu tiên của ngày hôm sau nếu trễ quá slot cuối ngày) trong `release_queue` (`ledger.sqlite`) gắn khóa chống đăng trùng **Unique Job/Video ID**.
  - **Retry API, Cô lập lỗi từng video/kênh, Dọn file tạm & Daily Report:** Bổ sung vòng lặp Retry tối đa **5 lần** (`5s, 15s, 45s, 120s, 300s`) cho lỗi mạng/429 trước khi dời slot + ghi Yellow Alert; cô lập file hỏng vật lý (Yellow Alert gửi Sỹ/Admin rồi bỏ qua ngay để không dừng hàng chờ); cô lập mất token ở mức từng kênh (khóa tạm kênh lỗi + Red Alert cho Admin, không dừng các kênh khác); tự động xóa `100%` file video/ảnh tạm trong thư mục chờ (`state/"inbox"/job`) ngay sau khi YouTube xác nhận tải xong (giữ nguyên mọi file backup cũ); và gửi **Daily Summary** cố định **`23:55` (`Asia/Ho_Chi_Minh`)** cho Admin.
- Tài liệu điều phối (`infra/htg-pipeline/PARALLEL-WORKFLOW.md`, `AGENTS.md`, `GEMINI.md`): Đồng bộ hợp đồng làm việc mới của **Duy** (hết duyệt tay, nhận 1 ảnh Thumbnail linh hoạt, bỏ 8 hạng mục QC, giữ `release_queue` / `ledger.sqlite` hiện có) để toàn bộ 4 Bot + QC vận hành nhất quán.
