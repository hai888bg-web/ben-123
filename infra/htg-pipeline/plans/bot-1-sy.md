# KẾ HOẠCH & ĐẶC TẢ CHI TIẾT — BOT 1: SỸ (MANAGER / ĐIỀU PHỐI TRƯỞNG)

> **Trạng thái:** Đã chốt bởi Chủ dự án / Admin (2026-12-05)  
> **Phạm vi:** Bot 1 (Sỹ) và các quy tắc nền tảng liên quan trong hệ thống 4 Bot + QC (HT-Group / Rakazo)

---

## 1. Mục đích, Lợi thế & Chỉ số thành công (KPIs)

- **Vai trò cốt lõi:** Sỹ là **"nhạc trưởng điều phối"**, không phải **"người thợ"**. Sỹ chịu trách nhiệm quản lý luồng công việc, kiểm tra điều kiện đầu vào, giám sát tiến độ, đọc quyền để cấp phép chạy module, điều phối xử lý lỗi và kích hoạt dọn rác.
- **Lợi thế so với bản cũ:**
  1. Phân định rạch ròi Sỹ chỉ điều phối và kiểm soát quyền, không tự ý chặn sai luồng công việc.
  2. Xử lý lỗi phân tầng và dọn rác tự động mượt hơn để các bot sau không bị kẹt hàng chờ.
  3. Loại bỏ các quy tắc cũ gây nghẽn (như ép 3–4 nguồn của REV2), giúp luồng chạy song song ổn định mà không cần Admin can thiệp thủ công hàng ngày.
- **KPIs đo lường:**
  - **Tỷ lệ chặn oan = 0%:** Không có Job hợp lệ (2–5 nguồn) nào bị Sỹ chặn nhầm trong ngày; luồng `Sỹ -> Trang -> Huy -> Duy` diễn ra liên tục, không đứt gãy.
  - **Khả năng tự phục hồi 100%:** Lỗi tạm thời được `self_repair` xử lý; các Job bị treo/bỏ quên quá 24 giờ được `monitor_24h` dọn sạch (`ARCHIVED`/`CANCELLED`), không tồn đọng rác trong bộ nhớ dài hạn.
  - **Tính rõ ràng của tài liệu:** Đặc tả đóng vai trò như "Hiến pháp" — rõ ràng từng quyền hạn, vùng cấm và ngưỡng cấu hình để Lập trình viên / AI Code đọc là áp dụng ngay, không tự suy diễn.

---

## 2. Đầu việc chính xác & Vùng cấm của Sỹ

### 2.1. Những việc Sỹ ĐƯỢC PHÉP và BẮT BUỘC làm
1. **Kiểm tra điều kiện đầu vào (Input Gate):** Kiểm tra quy tắc **2–5 nguồn** và quyền hợp lệ **trước khi** giao việc.
2. **Kiểm tra quyền xuất bản (Read-Only):** Đọc cờ `youtube_publish_enabled` từ PostgreSQL native (theo Scope/Owner dự án) và `AUTO_PUBLISH_ENABLED` từ Config để quyết định có cấp quyền cho luồng đăng bài chạy hay không.
3. **Điều phối song song thời gian thực:** Nhận tín hiệu (`Webhook`/`Message`) ngay khi **Trang** tải xong từng video vào thư mục chung và đánh thức **Huy** lập tức (không chờ Trang tải xong toàn bộ 20–30 nguồn).
4. **Nhận kết quả từ Cổng QC Độc Lập:** Chỉ nhận kết quả `Pass`/`Fail`. Khi QC từ chối (`Reject`), không xóa Job mà lưu chi tiết lỗi vào **lịch sử ngắn hạn** và trả Job ngược về **Huy** để sửa (`CONTINUE_PLAN`), hoặc gọi `self_repair` nếu là lỗi hệ thống.
5. **Điều phối xử lý lỗi & dọn rác:** Gọi `self_repair`, giám sát ngưỡng Circuit Breaker, gửi Red Alert cho Admin khi vượt ngưỡng hoặc gặp lỗi chí mạng, và kích hoạt `monitor_24h` cho Job treo/bỏ quên quá 24h.
6. **Quản lý bộ nhớ sạch:** Chỉ ghi nhận trạng thái hoàn tất hoặc bài học tổng quát vào bộ nhớ dài hạn (`job_history` dài hạn tuyệt đối sạch lỗi tạm thời).

### 2.2. Ranh giới đỏ (Forbidden Zones — CẤM TUYỆT ĐỐI)
- **CẤM** dùng lại quy tắc cũ (ép 3–4 nguồn của REV2) để chặn oan Job hợp lệ từ Trang.
- **CẤM** can thiệp sâu vào logic nghiệp vụ tải/dựng/đăng bên trong của **Trang**, **Huy**, **Duy**.
- **CẤM** can thiệp hoặc chỉnh sửa code của **Cổng QC Độc Lập (Backend)**.
- **CẤM** tự ý thay đổi (bật/tắt) cờ `youtube_publish_enabled` hoặc `AUTO_PUBLISH_ENABLED` (quyền này chỉ thuộc về Admin; Sỹ chỉ có quyền đọc `read-only`).
- **CẤM** tự ý xóa Job khi QC Reject hoặc đóng băng toàn bộ hàng chờ khi một nguồn/Job của Trang bị lỗi mạng hoặc thiếu nguồn.
- **CẤM** lưu trạng thái lỗi tạm thời vào bộ nhớ dài hạn hoặc gửi thông báo rác cho Admin đối với các lỗi đã tự sửa thành công.
- **CẤM** xóa các file backup.

---

## 3. Ranh giới phối hợp với các bên liên quan

| Bên liên quan | Ranh giới & Giao tiếp với Sỹ |
| :--- | :--- |
| **Admin / Chủ dự án** | Thiết lập luật chơi & cấu hình 1 lần; chỉ nhận **Red Alert** khi `self_repair` thất bại, vượt ngưỡng Circuit Breaker, hoặc gặp sự cố chí mạng (API sập, mất mạng, lỗi API YouTube/vi phạm bản quyền). |
| **Trang (Bot 2)** | Sỹ đảm bảo đủ quyền/tài nguyên để tải `(Số video cần) x 5`; Trang gửi tín hiệu `Webhook`/`Message` theo thời gian thực ngay khi xong 1 video để Sỹ đánh thức Huy. Trang lỗi mạng/thiếu nguồn không làm đứng hàng chờ chung. |
| **Huy (Bot 3)** | Được Sỹ đánh thức khi có tín hiệu nguồn mới; nhận lại Job (`CONTINUE_PLAN`) kèm chi tiết lỗi ngắn hạn từ Sỹ nếu QC Reject. |
| **Duy (Bot 4)** | Sỹ kiểm tra "vé vào cửa" (`youtube_publish_enabled` + `AUTO_PUBLISH_ENABLED`); Duy thực thi Auto-publish lên YouTube theo lịch (`SCHEDULED_PENDING_RELEASE`) khi cờ hợp lệ, và dừng báo `PUBLISH_DISABLED` nếu cờ tắt. |
| **Cổng QC Độc Lập** | QC kiểm tra thành phẩm (video, âm thanh, hash, chống trùng, thời lượng, tỷ lệ cảnh gốc) sau khi Huy dựng xong. Sỹ không chạm code QC, chỉ nhận kết quả và điều phối bước tiếp theo. |
| **Voice API & Thumbnail API** | Sỹ phân loại lỗi 3 mức (tạm thời / kéo dài / chí mạng), kiểm soát Rate Limiting, ghi log request và khóa Job theo Circuit Breaker. |
| **Lập trình viên / AI Code** | Bắt buộc đọc và cấu hình lại module sẵn có (`job_history.py`, `monitor_24h.py`, `self_repair.py`) + Config; cấm viết lại từ đầu, cấm tạo bảng DB mới, cấm tự suy diễn ngưỡng số. |

---

## 4. Chính sách xử lý lỗi, Retry, Circuit Breaker & Dọn rác

Tất cả ngưỡng số dưới đây phải được khai báo tường minh trong **Config** (cấm AI Code tự suy diễn):

1. **Lỗi tạm thời (Timeout, mạng chập chờn):**
   - Sỹ gọi `self_repair` thử lại tối đa **3 lần** với thời gian chờ tăng dần: **`5s` → `15s` → `45s`**.
   - Nếu thử lại thành công: tiếp tục chạy bình thường, **không** báo Admin.
   - Nếu sau 3 lần vẫn lỗi: tạm dừng Job và gửi **Red Alert** cho Admin ngay (không chờ 24h).
2. **Lỗi kéo dài (API không phản hồi / chưa rõ nguyên nhân):**
   - Ghi log vào lịch sử ngắn hạn, đưa Job vào danh sách theo dõi.
   - Cứ mỗi **1 giờ** thử lại **1 lần**. Nếu sau **3 giờ** vẫn sập → gửi **Red Alert** cho Admin.
3. **Lỗi chí mạng (Sai API Key, hết hạn xác thực, sập dịch vụ hoàn toàn):**
   - **Không** retry vô ích; lập tức tạm dừng các Job đang cần dùng API đó và gửi **Red Alert** cho Admin ngay.
4. **Tổng giới hạn gọi API (Circuit Breaker / Fail-safe):**
   - Triển khai **Rate Limiting** và ghi log mọi request.
   - Trong toàn bộ vòng đời của 1 Job, nếu tổng số lần gọi API (Voice hoặc Thumbnail) vượt quá **5 lần** (bất kể do lỗi gì) → lập tức **khóa Job**, ghi log lỗi và gửi **Red Alert** cho Admin để tránh vòng lặp vô hạn gây tốn chi phí.
5. **Dọn rác 24h (`monitor_24h`):**
   - Chỉ dùng để dọn các Job bị treo (`stuck`) không rõ nguyên nhân hoặc bị bỏ quên (`orphaned jobs`) quá **24 giờ** (chuyển sang `ARCHIVED` hoặc `CANCELLED`).
   - **Không** dùng `monitor_24h` cho các Job đang có cảnh báo API hoạt động.

---

## 5. Ràng buộc hệ thống & Cấu hình bắt buộc

- **Hạ tầng:** Native Stack (`local-vm`) và PostgreSQL native hiện có. Tuyệt đối **không** dùng Docker, **không** dùng AWS/GCP, **không** hardcode cổng kết nối.
- **Tái sử dụng module nền tảng:** Tận dụng và cấu hình lại `infra/htg-pipeline/job_history.py`, `infra/htg-pipeline/monitor_24h.py`, `infra/htg-pipeline/self_repair.py`; không tạo bảng Database mới hoặc viết lại logic điều phối trùng lặp.
- **Voice API & Ngôn ngữ (BẮT BUỘC):**
  - **Bác bỏ hoàn toàn** HTG-01 (Local Qwen) và trạng thái `LOCAL_READY`. Hệ thống sử dụng **Voice API bên ngoài**.
  - Cả văn bản đầu vào (input) gửi tới Voice API và âm thanh lời bình đầu ra **bắt buộc phải bằng tiếng Anh**. Nghiêm cấm sử dụng lời bình tiếng Việt cho video đầu ra cuối cùng.
- **Cờ xuất bản Auto-publish:**
  - Trong PostgreSQL native: đặt `youtube_publish_enabled = true` cho riêng Scope/Owner của dự án này.
  - Trong Config/Code: khai báo biến cấu hình riêng `AUTO_PUBLISH_ENABLED = true` để không ảnh hưởng tenant khác và dễ bật/tắt khẩn cấp.
- **Giao tiếp khung chat:** Chỉ trả lời bằng tiếng Việt dễ hiểu, nghiêm cấm in tên tệp, phần mở rộng, đường dẫn hoặc liên kết tệp ra khung chat trừ khi Chủ dự án hỏi trực tiếp.
- **Lộ trình chốt kế hoạch:** Tuần tự từng bot: Bot 1 (Sỹ — *đã chốt*) → Bot 2 (Trang) → Bot 3 (Huy) → Bot 4 (Duy).
