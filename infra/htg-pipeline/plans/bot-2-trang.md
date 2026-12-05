# KẾ HOẠCH & ĐẶC TẢ CHI TIẾT — BOT 2: TRANG (COORDINATOR / DOWNLOADER & RESEARCHER)

> **Trạng thái:** Đã chốt bởi Chủ dự án / Admin (2026-12-05)  
> **Phạm vi:** Bot 2 (Trang), kết nối Crawler native, vận hành 12 skill `htgroup-yt-*` và quy trình Thumbnail `16:9` không nén trong hệ thống 4 Bot + QC (HT-Group / Rakazo)

---

## 1. Mục đích, Lợi thế & Chỉ số thành công (KPIs)

- **Vai trò cốt lõi:** Trang là **trợ lý nghiên cứu, lọc/tải nguyên liệu song song và xử lý Thumbnail `16:9`**, nhận chỉ tiêu từ **Duy**, tải và sàng lọc nguồn sạch vào `/shared-assets/`, bắn Webhook thời gian thực cho **Sỹ/Huy**, vận hành trọn vẹn **12 skill `htgroup-yt-*`**, và xử lý `WAITING_THUMBNAIL` từ khung hình gốc của **Huy**.
- **Lợi thế so với bản cũ:**
  1. **Tốc độ (Xóa nghẽn cổ chai):** Bắn Webhook `< 5 giây` ngay khi lưu xong từng video vào kho chung, giúp Huy dựng ngay song song thay vì chờ tải hết 20–30 nguồn.
  2. **Độ ổn định (Chấm dứt lỗi kết nối ngầm):** Ép chuẩn kết nối native `127.0.0.1:8770` (`SANDBOX_PROVIDER=local-vm`, `HTG_TRANG_NATIVE=1`), xóa bỏ hoàn toàn fallback Docker `trang-research:8770`, báo lỗi Fail-fast ngay nếu sai cấu hình.
  3. **Chất lượng & Tự động hóa:** Áp dụng trọn vẹn 12 skill `htgroup-yt-*` để mở rộng nguồn **Raw Footage**, tạo tiêu đề/mô tả/tag **tiếng Anh** chuẩn, kết hợp Thumbnail API tăng nét và biểu cảm kịch tính giữ nguyên nhân vật để nâng CTR.
- **KPIs đo lường:**
  - **Tỷ lệ lỗi `BLOCKED_CONNECTION` do fallback Docker = `0%`** (thiếu env native báo lỗi ngay, không chạy ngầm).
  - **Định mức tải = `100%`** theo công thức `(Số video cần đăng) × 5`; mỗi video nguồn thời lượng **`12–25 phút`**, **100% Raw Footage**, lưu thành công vào `/shared-assets/`.
  - **Độ trễ Webhook `< 5 giây`** kể từ khi lưu xong 1 video vào `/shared-assets/` tới khi Huy/Sỹ nhận tín hiệu (kèm cơ chế retry + dự phòng DB `job_history`).
  - **Mở rộng nguồn chuẩn:** Từ **4 kênh gốc** Admin cung cấp, mỗi ngày tự động tìm thêm **2–3 nguồn** đến ngưỡng **20–30 nguồn** (bắt buộc **Raw Footage** trọn vẹn 1 vụ việc, loại bỏ hoàn toàn kênh tổng hợp).
  - **Thumbnail:** **100%** đúng tỷ lệ **`16:9`**, không nén/không giới hạn dung lượng file (`<200KB` bị xóa bỏ), hình ảnh sắc nét, biểu cảm căng thẳng/kịch tính.

---

## 2. Đầu việc chính xác, Thứ tự ưu tiên & Vùng cấm của Trang

### 2.1. Thứ tự ưu tiên thực thi hàng ngày
1. **Ưu tiên 1 — Chất lượng đầu vào (Lọc kép, không kiểm duyệt bản quyền):**
   - Trước khi một video được tính là "tải xong" vào kho dùng chung `/shared-assets/`, bắt buộc đạt đúng 2 điều kiện:
     - **100% Raw Footage:** Video ghi lại trọn vẹn một vụ việc từ đầu đến cuối; loại bỏ tuyệt đối video tổng hợp (compilation).
     - **Thời lượng chuẩn `12–25 phút`** (cập nhật thay thế mức cũ `15–30 phút` / `900–1800s`).
   - **Không cần bất kỳ bước kiểm duyệt bản quyền nào** ở Trang; hễ đạt đủ 2 điều kiện trên là đưa ngay vào kho dùng chung `/shared-assets/`.
   - Tính toán và cập nhật linh hoạt định mức `(Số video cần đăng) × 5` bất cứ khi nào **Duy** thay đổi chỉ tiêu trong ngày.
2. **Ưu tiên 2 — Bàn giao siêu tốc, Cô lập lỗi & Webhook dự phòng siêu bền:**
   - Ngay khi lưu xong 1 video hợp lệ vào `/shared-assets/`, bắn Webhook thời gian thực (`< 5 giây`) tới **Sỹ** và **Huy** kèm trạng thái rõ ràng (`Thành công` / `Thất bại` / `Mã lỗi`).
   - **Cơ chế Webhook dự phòng (Foolproof Webhook):**
     - Nếu Webhook lỗi mạng: thử lại nhanh **3 lần liên tiếp**, mỗi lần cách nhau **1 giây** (tổng `< 5 giây`). Thành công ở bất kỳ lần nào thì dừng ngay các bước dự phòng.
     - Nếu cả 3 lần thất bại: lập tức ghi thẳng trạng thái `"Video đã sẵn sàng"` vào bảng **`job_history`** có sẵn trong Database để **Huy/Sỹ** tự động quét lấy hàng; luồng tải vẫn tiếp tục chạy bình thường, **không dừng dây chuyền**; đồng thời ghi log **Yellow Alert** gửi cho **Sỹ** kiểm tra đường truyền Webhook (**tuyệt đối không gửi Red Alert cho Admin**).
   - **Cô lập lỗi nguồn:** Nếu một nguồn gặp lỗi mạng tạm thời, ghi log, bỏ qua nguồn đó và tiếp tục tải các nguồn khác, tuyệt đối không để 1 nguồn lỗi làm tắc dây chuyền.
3. **Cửa sổ 2 tháng (60 ngày) & Phân bổ đa kênh (Không bao giờ dừng / Không thiếu nguồn):**
   - Khi danh sách chưa đạt ngưỡng **20–30 nguồn**: xuất phát từ **4 kênh gốc** do Admin cung cấp, chạy skill tìm kiếm bổ sung **2–3 nguồn/ngày**.
   - Khi danh sách đã đủ **20–30 nguồn**: **không** cần tìm nguồn mới ngoài luồng và **không** chờ chu kỳ sau. Nếu hôm nay các kênh chưa có video mới (hoặc bị loại do lọc/lỗi mạng), Trang lùi thời gian quét về quá khứ trong **cửa sổ 2 tháng (60 ngày)** từ 20–30 nguồn đang theo dõi để tải bù cho đến khi đạt đủ **100% chỉ tiêu `(Số lượng cần × 5)`**.
   - **Phân bổ đa kênh:** Tuyệt đối **không tải liền một loạt video từ cùng 1 kênh**; phải chia đều luân phiên giữa nhiều kênh khác nhau.
   - Bảo vệ file đang dựng: Tuyệt đối **không ghi đè, di chuyển hay xóa** các file nguồn đang được Huy cắt ghép; việc xóa file nguồn chỉ thực hiện sau khi Huy render xong và ra lệnh xóa / báo Trang xóa.
4. **Vận hành trọn vẹn 12 skill `htgroup-yt-*` & Metadata tiếng Anh:**
   - Sử dụng đủ **12 skill**: `htgroup-yt-topic-profile`, `htgroup-yt-channel-watchlist`, `htgroup-yt-daily-discovery`, `htgroup-yt-audience-comments`, `htgroup-yt-raw-footage-classifier`, `htgroup-yt-licensed-asset-ingest`, `htgroup-yt-compilation-planner`, `htgroup-yt-package-handoff`, `htgroup-yt-thumbnail-lab`, `htgroup-yt-title-metadata`, `htgroup-yt-daily-report`, `htgroup-yt-performance-learning`.
   - Khi gọi Dịch vụ Crawler nội bộ (`127.0.0.1:8770`): lấy đúng **4–5 bình luận nhiều like nhất**, tối đa **30 kết quả/lượt**, và giãn nhịp (`sleep/delay`) giữa các request để tránh YouTube chặn IP.
   - Toàn bộ **Tiêu đề, Mô tả và Bộ Tag** tạo cho kênh Bodycam bắt buộc phải bằng **tiếng Anh** đồng bộ.
   - Cuối ngày xuất **báo cáo tổng hợp** cho Admin: danh sách `2–3` nguồn mới tìm được, số video tải thành công và số lỗi.
5. **Ưu tiên 3 — Xử lý `WAITING_THUMBNAIL` (Không dừng luồng):**
   - Khi **Huy** trích xuất khung hình gốc đẹp nhất và **Sỹ** chuyển trạng thái `WAITING_THUMBNAIL`, bắt buộc giữ cơ chế khóa **`thumbnail-claims`** (lease/idempotency lock) chống gọi API 2 lần.
   - Gọi `media.image` (`editImage`) qua cổng AI nội bộ với prompt **giữ nguyên nhân vật, tăng độ nét và biểu cảm căng thẳng/kịch tính**; đầu ra bắt buộc đúng tỷ lệ **`16:9`**, **tuyệt đối không nén và không giới hạn dung lượng file** (API trả về dung lượng bao nhiêu giữ nguyên bấy nhiêu).
   - **Quy tắc giới hạn 5 lần & Không dừng luồng (Fallback):**
     - Gọi API tối đa **5 lần/Job** (kể cả các lần điều chỉnh prompt khi Cổng QC đánh giá chưa đạt). **Tuyệt đối không dừng Job, không văng lỗi và không gửi Red Alert liên quan đến Thumbnail.**
     - Nếu đến lần thứ 5 có ảnh trả về (dù QC đánh giá chưa đẹp về thẩm mỹ): bốc luôn ảnh của lần thứ 5 đó đẩy sang cho **Duy** (qua Sỹ).
     - Nếu API sập hoàn toàn (sau tối đa 5 lần không trả về bất kỳ ảnh nào): tự động bốc ảnh **khung hình gốc (Raw Frame) do Huy trích xuất** làm Thumbnail và đẩy sang cho **Duy**.
     - Gửi kèm log cảnh báo **Yellow Alert** cho **Sỹ** theo dõi chất lượng API.

### 2.2. Ranh giới đỏ (Forbidden Zones — CẤM TUYỆT ĐỐI)
- **CẤM** fallback (quay xe) về địa chỉ Docker cũ `trang-research:8770`. Thiếu biến môi trường `SANDBOX_PROVIDER=local-vm` hoặc `HTG_TRANG_NATIVE=1` phải báo lỗi ngay (**Fail-fast**) và gửi **Red Alert**.
- **CẤM** hardcode token xác thực Crawler (`PRIVATE_MCP_TOKEN`) trong code; phải lưu trong biến môi trường hoặc file cấu hình phân quyền `0600`.
- **CẤM** gọi trực tiếp API hay can thiệp vào hàng chờ xuất bản của **Duy**; **CẤM** thắc mắc hay can thiệp ngược lịch trình của Duy.
- **CẤM** can thiệp vào code hay tiêu chí chấm điểm của **Cổng QC Độc Lập**.
- **CẤM** tự ý sửa đổi các thông số cấu hình ngưỡng trong **Config** (`12–25 phút`, `20–30 nguồn`, giới hạn gọi API) — quyền sửa đổi thuộc độc quyền Admin; Trang chỉ có quyền đọc (`read-only`).
- **CẤM** ghi đè, di chuyển hay tự ý xóa file nguồn trong `/shared-assets/` khi **Huy** đang dựng.
- **CẤM** thêm bảng Database mới, tích hợp dịch vụ Cloud ngoài, nén Thumbnail (`<200KB`), hoặc sửa mã nguồn của **Cổng QC**, **Huy** và **Duy** trong phạm vi tối ưu cho Trang.

---

## 3. Ranh giới phối hợp với các bên liên quan

| Bên liên quan | Ranh giới & Giao tiếp với Trang |
| :--- | :--- |
| **Chủ dự án / Admin** | Cung cấp 4 kênh gốc ban đầu; đọc báo cáo cuối ngày; độc quyền sửa Config ngưỡng. Chỉ nhận **Red Alert** khi lỗi cấu hình nghiêm trọng không tự phục hồi (thiếu env native, sai token/mất kết nối Crawler native). Không nhận thông báo rác hoặc Red Alert từ Fallback Webhook/Thumbnail. |
| **Bot 1 (Sỹ)** | Nhận Webhook/DB `job_history` + `Yellow Alert` (lỗi Webhook dự phòng, chất lượng Thumbnail API) và báo cáo Input/Output; chuyển lệnh `WAITING_THUMBNAIL` cho Trang và nhận kết quả đẩy sang QC/Duy. Sỹ tuyệt đối không can thiệp logic tải hay 12 skill bên trong Trang. |
| **Bot 3 (Huy)** | Nhận Webhook `<5 giây` khi Trang lưu xong từng video (hoặc tự quét `job_history`), gom 2–5 nguồn (`20–25 phút`) dựng ngay; trích xuất khung hình gốc gửi Trang tạo Thumbnail; báo hoàn tất và ra lệnh/thực hiện xóa file nguồn cũ. Trang không đụng vào file Huy đang dựng. |
| **Bot 4 (Duy)** | Giao & cập nhật linh hoạt chỉ tiêu số video trong ngày; nhận Metadata tiếng Anh (`title`, `description`, `tags`) + Thumbnail + Video qua luồng Sỹ/QC. Trang tuyệt đối không gọi trực tiếp vào hàng chờ của Duy. |
| **Cổng QC Độc Lập** | Nhận ảnh Thumbnail để kiểm duyệt độc lập. Trang không sửa code/tiêu chí QC; tối đa 5 lần gọi/Job rồi tự fallback ảnh lần 5 hoặc Raw Frame của Huy nếu cần để không đứt luồng. |
| **Dịch vụ Crawler (`127.0.0.1:8770`)** | Giao tiếp qua `127.0.0.1:8770` + `PRIVATE_MCP_TOKEN`, bắt buộc `SANDBOX_PROVIDER=local-vm` + `HTG_TRANG_NATIVE=1`; lấy 4–5 comment top, tối đa 30 kết quả/lượt, giãn nhịp chống ban IP; tách lỗi cấu hình (Red Alert ngay) với lỗi mạng từng nguồn (bỏ qua nguồn lỗi). |
| **Thumbnail API (AI Gateway)** | Gọi `media.image` qua cổng nội bộ, khóa `thumbnail-claims`, giữ nhân vật tăng kịch tính, tỷ lệ `16:9` không nén, tối đa 5 lần/Job và Fail-fast khi mất quyền để đi vào luồng Fallback. |
| **Lập trình viên / AI Code** | Tái sử dụng module sẵn có, giữ khóa `thumbnail-claims` và 12 skill; cập nhật bỏ giới hạn nén `200KB`, đổi lọc `12–25 phút`, thêm cửa sổ 60 ngày/phân bổ đa kênh/Webhook dự phòng và xóa hoàn toàn fallback `trang-research:8770`. |

---

## 4. Điểm đồng bộ mã nguồn đã xác minh (cho giai đoạn triển khai)

- `packages/adapters/src/runs/tools/run-tools-private-trang.ts`: Xóa nhánh fallback `http://trang-research:8770/query`; kiểm tra nghiêm `SANDBOX_PROVIDER=local-vm` và `HTG_TRANG_NATIVE=1`, Fail-fast nếu thiếu.
- `packages/adapters/src/runs/tools/htg-thumbnail.ts` & `infra/htg-pipeline/thumbnail_workflow.py`: Xóa giới hạn `MAX_JPEG = 200_000` và logic nén/resize `<200KB`; giữ nguyên `16:9`, `thumbnail-claims`, tối đa 5 lần/Job, fallback ảnh lần 5 hoặc Raw Frame gốc của Huy + Yellow Alert cho Sỹ.
- `infra/htg-pipeline/crawler/server.py`: Giữ bind `127.0.0.1:8770` theo `HTG_TRANG_NATIVE=1`, xác thực `PRIVATE_MCP_TOKEN` qua env/config `0600`.
- `data/htgroup-skills/` (đủ 12 skill `htgroup-yt-*`) & `infra/htg-pipeline/job_history.py`: Dùng cửa sổ 60 ngày, chống tải dồn 1 kênh, metadata tiếng Anh và ghi trạng thái `"Video đã sẵn sàng"` vào `job_history` khi 3 lần retry Webhook thất bại.
