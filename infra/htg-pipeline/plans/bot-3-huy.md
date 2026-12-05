# KẾ HOẠCH & ĐẶC TẢ CHI TIẾT — BOT 3: HUY (EDITOR / DỰNG PHIM) & CỔNG QC

> **Trạng thái:** Đã chốt bởi Chủ dự án / Admin (2026-12-06)  
> **Phạm vi:** Bot 3 (Huy), quy trình Voice API tiếng Anh, che mờ logo tự động nội bộ và đại tu Cổng QC không đánh trượt / không chặn luồng trong hệ thống 4 Bot + QC (HT-Group / Rakazo)

---

## 1. Mục đích, Lợi thế & Chỉ số thành công (KPIs)

- **Vai trò cốt lõi:** Huy là **Editor / Dựng phim trung tâm chạy song song và thông suốt**, lắng nghe tín hiệu Webhook hoặc DB (`job_history`) để dựng ngay khi có đủ nguồn hợp lệ từ **Trang**, khóa nguồn đang xử lý, lọc cốt lõi **30%–40%** mỗi video gốc, tự động che mờ **100%** logo/tên kênh gốc, lồng tiếng **tiếng Anh** qua **Voice API**, ghép thành phẩm chuẩn **20–25 phút** (ân hạn tối đa `+4 phút` lên `29 phút` chỉ khi kịch bản chưa kết thúc), đẩy thẳng qua **Cổng QC -> Duy** không bị chặn luồng, trích xuất **1 Raw Frame sạch** gửi Trang làm Thumbnail dự phòng và xóa sạch file nguồn thô của Job đã hoàn tất.
- **Lợi thế so với bản cũ:**
  1. **Tốc độ dựng song song & bỏ thao tác thừa:** Nhận tín hiệu Webhook/DB có đủ 2 nguồn là dựng ngay (`< 5 giây`), xóa bỏ bước kiểm tra quyền tái sử dụng vô nghĩa và xóa bỏ việc chèn cố định 4 phút outro gượng ép.
  2. **Chất lượng nội dung, hình ảnh & âm thanh chuẩn quốc tế:** Lọc **30%–40%** phần đắt giá của từng vụ việc giúp mạch kể liền lạc và đủ thời lượng ngay cả với nguồn ngắn `15 phút`; tự động quét & che mờ **100%** logo tĩnh/động nội bộ giữ chân người xem ở lại kênh Admin; dùng **Voice API tiếng Anh** thay hoàn toàn giọng Local (`Local Qwen` / `HTG-01`).
  3. **Dây chuyền chạy bằng mọi giá & giải phóng ổ cứng:** Loại bỏ hoàn toàn cơ chế QC đánh trượt / `CONTINUE_PLAN` / giữ Job chờ API, đảm bảo luồng sản xuất số lượng lớn không bao giờ tắc; xóa nguồn cũ ngay sau khi render và bàn giao xong.
- **KPIs đo lường:**
  - **Đúng thông số đầu ra (`100%`):** Thành phẩm dài **`20–25 phút`** (`0 giây` outro cố định; tối đa **`29 phút`** chỉ khi kịch bản chưa kết thúc ở phút 25); mỗi video gốc giữ đúng **`30%–40%`** cốt lõi (bác bỏ mức `20%` và bỏ điều kiện tổng `50%–85%`); timeline xếp **video mới trước, video cũ tồn kho sau**.
  - **Âm thanh (`Voice API`):** **`0`** lần fallback giọng Local (`Local Qwen`, `LOCAL_READY`, `HTG-01`); thử API tối đa **5 lần**, sập hoàn toàn vẫn xuất video + gửi Yellow Alert chứ không giữ Job.
  - **Tốc độ & An toàn xử lý:** Khởi chạy dựng **`< 5 giây`** sau khi nhận tín hiệu; lỗi kỹ thuật render thử lại tối đa **3 lần** trước khi gửi Yellow Alert cho Sỹ (không xóa dữ liệu đang dựng).
  - **Hình ảnh, Lưu thông & Dọn kho:** Che mờ **`100%`** logo/tên kênh gốc tĩnh và động ngay khi render trên máy; **`0`** lần bị Cổng QC đánh trượt hay chặn luồng; bàn giao đủ **1 Raw Frame sạch** cho Trang và xóa sạch raw source ngay sau khi render & bàn giao xong.

---

## 2. Đầu việc chính xác, Quy tắc dựng phim & Vùng cấm của Huy

### 2.1. Quy trình chuẩn của Bot 3 (Huy)
1. **Nhận nguồn & Bảo vệ dữ liệu (Không kiểm tra quyền):**
   - **Xóa bỏ hoàn toàn** bước kiểm tra quyền tái sử dụng nguồn (`rights_verified` / `rights-evidence.json`) vì mọi video **Trang** đưa vào `/shared-assets/` đã đạt lọc đầu vào.
   - **Listener `< 5 giây` & Đồng bộ DB:** Không chờ Trang tải hết chỉ tiêu ngày. Hễ nhận Webhook (hoặc tự quét trạng thái `"Video đã sẵn sàng"` từ bảng **`job_history`** khi Webhook lỗi mạng — DB là Source of Truth) và thấy đủ tối thiểu **2 nguồn**, Huy khởi chạy dựng ngay.
   - **Khóa tài nguyên (Resource Locking):** Ngay khi nhặt file nguồn nào vào tiến trình dựng, Huy lập tức **Lock** file đó để Trang tuyệt đối không ghi đè hoặc xóa nhầm.
   - **Thứ tự Timeline:** Video **mới** xếp ở phía **trước** timeline; video **cũ tồn kho** (carryover) xếp ở phía **sau**.
2. **Quy tắc Cắt ghép & Thời lượng (ĐÃ SỬA):**
   - **Lọc từng video gốc (`30%–40%`):** Đối với MỖI video gốc, Huy lọc và giữ lại từ **`30%` đến `40%`** thời lượng cốt lõi, đảm bảo giữ trọn ý chính và tính liền mạch vụ việc (**bác bỏ mức sàn `20%`**, **xóa bỏ điều kiện tổng cảnh gốc `50%–85%`**).
   - **Ghép 2–5 nguồn & Bù nguồn dự phòng:** Ghép các đoạn cốt lõi từ `2–5` nguồn để đạt chuẩn **`20–25 phút`**. Nếu đã ghép `2–5` nguồn mà tổng thời lượng vẫn **dưới 20 phút**, Huy **tuyệt đối cấm kéo dãn** quá `40%` trên bất kỳ video gốc nào — thay vào đó tự động lấy thêm **nguồn dự phòng trong kho (cửa sổ 60 ngày)** để ghép đủ `20–25 phút`.
   - **Thời lượng chuẩn & Ân hạn `+4 phút`:** Chuẩn thành phẩm là **`20–25 phút`**. **TUYỆT ĐỐI CẤM** tự động chèn thêm 4 phút (`240s`) outro cố định. Phần **`+4 phút`** (lên tối đa **`29 phút`**) chỉ là **ân hạn tối đa** duy nhất trong trường hợp kịch bản video chưa kết thúc ở mốc phút 25.
3. **Che mờ Logo gốc tự động nội bộ (Phương án a):**
   - Bắt buộc tự động quét các góc và vùng chữ/logo **cả tĩnh lẫn động** bằng thuật toán thị giác máy tính nội bộ, sau đó áp bộ lọc làm mờ (**blur**) trực tiếp trong luồng FFmpeg khi render trên máy (không phụ thuộc dịch vụ đám mây ngoài).
   - Mục đích: Tránh vi phạm bản quyền hình ảnh và giữ chân người xem ở lại kênh của Admin.
4. **Lồng tiếng Anh qua Voice API (Chạy thông suốt, Cấm giọng Local):**
   - **Gỡ bỏ hoàn toàn** `Local Qwen`, nhánh `LOCAL_READY` và cấu hình giọng cũ `HTG-01`.
   - Huy viết kịch bản lời bình hoàn toàn bằng **tiếng Anh** (`language='en'`), rồi gọi **Voice API** bên ngoài hoặc qua cổng AI nội bộ. Toàn bộ API Key phải lưu trong **biến môi trường** hoặc **file cấu hình phân quyền `0600`** (**cấm hardcode** trong code).
   - **Quy tắc tối đa 5 lần & Fail-Open:**
     - Gọi API tối đa **5 lần/Job**. Nếu lần thứ 5 có bất kỳ file âm thanh nào trả về (dù chưa hoàn hảo), bốc luôn file đó để ghép và đẩy thẳng sang Duy.
     - **Nếu API sập hoàn toàn (sau 5 lần không trả âm thanh nào):** **Tuyệt đối KHÔNG giữ Job hay chờ đợi**, **cấm fallback giọng Local**. Huy vẫn xuất video (dù không tiếng hoặc thiếu tiếng), ghi log **Yellow Alert** báo cho **Sỹ/Admin** và đẩy thẳng video đó sang **Duy**.
5. **An toàn lỗi Render (Fault Tolerance):**
   - Nếu quá trình cắt ghép/render gặp lỗi kỹ thuật (crash, hỏng file), Huy ghi log chi tiết, **giữ nguyên toàn bộ file nguồn đang dựng** và tự động thử lại (**Retry**) tối đa **3 lần**.
   - Nếu quá 3 lần vẫn lỗi mới gửi **Yellow Alert** cho **Sỹ** xử lý; tuyệt đối không tự ý xóa trắng dữ liệu Job đang chạy.
6. **Cổng QC Độc Lập — KHÔNG ĐÁNH TRƯỢT, KHÔNG CHẶN LUỒNG (ĐÃ ĐẠI TU):**
   - **Xóa bỏ hoàn toàn** mọi quy tắc đánh trượt (`Reject`/`Fail`), chặn luồng, **`CONTINUE_PLAN`** và **Re-render**.
   - QC **không được phép đánh trượt bất cứ thứ gì** và **không được phép làm gián đoạn** dây chuyền sản xuất số lượng lớn.
   - Mọi video Huy dựng xong phải được **tự động đẩy thẳng sang Duy**, bất kể file có bị hỏng, lỗi hash, lọt logo hay sai thời lượng/tỷ lệ.
   - QC chỉ kiểm tra lấy lệ (hoặc bỏ qua bước kiểm tra): nếu phát hiện sai lệch/lỗi, chỉ ghi một dòng log báo cáo (**Yellow Alert**) gửi **Sỹ và Admin** để đấy cho biết và rút kinh nghiệm — **tuyệt đối không chặn video hay bắt Huy làm lại**.
   - Duy nhận phải file lỗi thì Duy báo lỗi khi đăng bài hoặc Admin tự xử lý. **Tuyệt đối không vẽ thêm bất kỳ cơ chế bảo vệ hay chặn lỗi nào nữa.**
7. **Hậu kỳ bàn giao Raw Frame & Giải phóng ổ đĩa:**
   - Ngay sau khi render thành công, Huy trích xuất đúng **1 khung hình gốc sắc nét nhất (Raw Frame)** từ video gốc (**chưa bị dính logo hay hiệu ứng blur**) gửi về đường dẫn nhận của **Trang** làm nguồn dự phòng cho quy trình Thumbnail.
   - Huy chỉ được phép xóa đúng những **file nguồn thô (raw video)** của những Job mà Huy đã render xong và bàn giao thành công (tránh đầy ổ cứng để Trang tiếp tục tải bù), tuyệt đối không xóa nhầm nguồn của Job khác hay dữ liệu Trang đang tải.

### 2.2. Ranh giới đỏ & Hạ tầng cứng (Forbidden Zones — CẤM TUYỆT ĐỐI)
- **CẤM** thêm bước kiểm tra quyền tái sử dụng nguồn (`rights_verified` / `rights-evidence.json`) ở Huy hoặc QC.
- **CẤM** tự động chèn `4 phút` outro cố định; **CẤM** ép tỷ lệ tổng cảnh gốc `50%–85%`; **CẤM** cắt dưới `30%` hoặc kéo dãn quá `40%` trên một video gốc.
- **CẤM** sử dụng giọng Local (`Local Qwen`, `LOCAL_READY`, `HTG-01`) dưới mọi hình thức, và **CẤM** giữ Job chờ khi Voice API sập sau 5 lần thử.
- **CẤM** để Cổng QC đánh trượt, chặn luồng, sinh `CONTINUE_PLAN` hay bắt Huy Re-render; **CẤM** tự ý vẽ thêm cơ chế chặn lỗi.
- **CẤM** chạy Docker fallback hoặc thuê dịch vụ render đám mây bên ngoài (chỉ chạy native trên máy trạm); **CẤM** tạo bảng Database PostgreSQL mới; **CẤM** hardcode API Key.
- **CẤM** can thiệp vào module tìm kiếm, danh sách kênh (`watchlist`), file Trang đang tải cho Job khác, hoặc lịch xuất bản và mã nguồn của **Bot 4 (Duy)**.

---

## 3. Ranh giới phối hợp với các bên liên quan

| Bên liên quan | Ranh giới & Giao tiếp với Huy |
| :--- | :--- |
| **Chủ dự án / Admin** | Chủ sở hữu chuẩn sản xuất; nhận báo cáo Yellow Alert (từ Voice API sập hoặc gắn cờ của QC) để rút kinh nghiệm hoặc tự xử lý video lỗi; không bị tắc dây chuyền. |
| **Bot 2 (Trang)** | Chỉ phát tín hiệu Webhook/DB khi 1 nguồn tải xong `100%`; tuyệt đối không sửa/xóa file Huy đã **Lock**. Sau khi Huy render xong, Trang nhận 1 **Raw Frame sạch** (chưa dính logo/blur) làm Thumbnail dự phòng; Huy xóa đúng raw source của Job đã hoàn tất và không chạm vào watchlist hay Job đang tải của Trang. |
| **Bot 1 (Sỹ)** | Giám sát dựa trên `job_history` (Source of Truth khi Webhook lỗi); nhận **Yellow Alert** từ Huy (Render lỗi > 3 lần retry, Voice API sập) và log gắn cờ từ QC để báo Admin/quyết định gia hạn chứ không để lặp vô hạn. **Không** cấp `CONTINUE_PLAN` hay ép Huy dựng lại; không can thiệp tìm nguồn của Trang hay logic của QC. |
| **Cổng QC Độc Lập (Backend)** | **Không đánh trượt, không chặn luồng, bỏ hoàn toàn `CONTINUE_PLAN`/Re-render.** Chỉ kiểm tra lấy lệ hoặc bỏ qua, ghi log **Yellow Alert** gửi Sỹ/Admin nếu thấy bất thường và luôn đẩy thẳng video sang **Duy**. Huy không tự chấm hay chặn QC. |
| **Bot 4 (Duy)** | Nhận thẳng video thành phẩm từ Huy qua QC để đưa vào hàng chờ xếp lịch xuất bản; nếu gặp file lỗi thì Duy báo lỗi khi đăng hoặc Admin xử lý. Huy tuyệt đối không chạm vào lịch đăng hay mã nguồn của Duy. |
| **Voice API (tiếng Anh)** | Gọi qua cổng AI nội bộ hoặc endpoint Voice API ngoài (API Key lưu env/`0600`); tối đa 5 lần; lần 5 có file là dùng; sập hoàn toàn vẫn xuất video + Yellow Alert đẩy thẳng sang Duy (cấm Local Qwen). |
| **Lập trình viên / AI Code** | Được Admin giao quyền sửa đồng bộ mã nguồn **Bot 3 (Huy)** và **gỡ bỏ hoàn toàn cơ chế đánh trượt/chặn luồng/`CONTINUE_PLAN` ở Cổng QC**; nghiêm cấm đụng mã nguồn/logic của **Trang** và **Duy**, cấm tự ý thêm rào cản chặn lỗi. |

---

## 4. Điểm đồng bộ mã nguồn đã xác minh (cho giai đoạn triển khai)

- `infra/htg-pipeline/parallel_pipeline.py`:
  - Gỡ bỏ kiểm tra `rec.get("rights_verified") is True` và `rights-evidence.json` (dòng `71–76`).
  - Giữ cơ chế sắp xếp timeline video mới trước, video cũ tồn kho sau (`order_files`, dòng `38–46`, `84–109`), bổ sung **Lock** file nguồn đang dựng, khởi chạy `< 5 giây` qua Webhook/DB `job_history`, và cho phép tự động lấy thêm nguồn dự phòng từ kho 60 ngày nếu `2–5` nguồn vẫn `< 20 phút`.
- `infra/htg-pipeline/package_builder.py`:
  - Cập nhật `MIN_RETENTION_RATIO = 0.30` (bỏ `0.20`), giữ `MAX_RETENTION_RATIO = 0.40` cho **từng** video gốc.
  - Sửa `plan_parallel_timing` (dòng `94–118`): **xóa bỏ** cộng cố định `240s` outro và **xóa bỏ** điều kiện tổng cảnh gốc `50%–85%`; áp chuẩn `1200–1500s` (`20–25 phút`) với ân hạn tối đa `+240s` (tổng `<= 1740s` / `29 phút`) chỉ khi kịch bản chưa kết thúc ở phút 25.
- `infra/htg-pipeline/bridge_worker.py` & `infra/htg-pipeline/workflow.py`:
  - Gỡ bỏ hoàn toàn nhánh `LOCAL_READY` (`bridge_worker.py:467`), `provider == "local"`, `HTG-01` và lỗi `REMOTE_VOICE_REQUIRES_LOCAL_HTG_01` (`workflow.py:482–514`); ép viết lời bình tiếng Anh qua Voice API với max 5 lần thử + cơ chế fail-open (API sập hoàn toàn vẫn xuất video + Yellow Alert cho Sỹ/Admin, không giữ Job).
  - Cập nhật cấu hình cứng `outro_seconds = 0`, `output_min_seconds = 1200`, `output_max_seconds = 1500` (+240s ân hạn khi kịch bản chưa hết).
  - **Xóa bỏ hoàn toàn** luồng `CONTINUE_PLAN` / `edit-plan-rejected-*.json` / `rejection_hint` (`bridge_worker.py:485–550`, `workflow.py:265–301`) để không bao giờ chặn hoặc bắt Huy Re-render.
- `infra/htg-pipeline/qc_review.py`:
  - **Tắt/gỡ bỏ toàn bộ cơ chế đánh trượt (`Reject`/`Fail`) và chặn luồng** (`rights-evidence.json`, `rights_verified`, `outro_limits`, `OUT_OF_1200_1500`, `ratio_warning`); chuyển toàn bộ sang cơ chế ghi nhận log **Yellow Alert** cho Sỹ/Admin và tự động đẩy thẳng video sang **Duy**.
- Bộ lọc dựng phim FFmpeg + CV nội bộ (thêm mới vào pipeline render của Huy):
  - Tự động phát hiện và che mờ (`blur`) **100%** logo/tên kênh tĩnh & động của video gốc ngay trên máy, trích xuất **1 Raw Frame sạch** (chưa blur/logo) gửi Trang, retry render tối đa 3 lần (không xóa dữ liệu đang dựng), và xóa sạch file nguồn thô chỉ sau khi render + bàn giao hoàn tất.
