# HT-GROUP Worker: Video YouTube & Local AI Gateway

Bộ cài dùng chung Windows và macOS, kèm bốn bộ cài Kiri 0.3.0 chính thức (Mac Apple Silicon/Intel, Windows x64/ARM64). Không cần Docker Desktop. Không chứa khóa AI, tài khoản Google, token thiết bị, lịch đăng, video cũ hay skill bí mật. Chỉ chứa chương trình xử lý media, cầu nối AI cục bộ cô lập quyền, model ASR và các bộ cài Kiri nguyên bản. Giấy phép Kiri nằm trong thư mục `kiri/`.

1. Giải nén toàn bộ `HT-GROUP-Worker.zip` vào một thư mục cố định trên **máy nhân viên** (macOS 14 trở lên; Windows 10/11 64-bit bật WSL2 và ảo hóa).
2. Trên macOS mở `Install-Mac.command` (hoặc chạy Terminal: `bash Install-Mac.command`); trên Windows mở PowerShell tại thư mục giải nén và chạy `.\Install-Windows.ps1`. Chỉ sử dụng tệp ZIP chính thức; nếu chính sách hệ thống chặn, liên hệ Admin và không tự tắt bảo vệ hệ điều hành.
3. Script tự nhận diện kiến trúc CPU và đối chiếu SHA-256 chính thức của Kiri. Trên Mac mở DMG và kéo Kiri vào `Applications`; trên Windows cài MSI và hoàn tất thiết lập Kiri Linux/WSL2 (có thể cần khởi động lại máy). Nếu Kiri đã sẵn sàng, bộ cài bỏ qua bước cài lại.
4. Bộ cài chỉ dùng Docker CLI với context `kiri` và builder `kiri-build`, không đổi Docker context mặc định của máy. Quá trình cài tự build image, kiểm tra Python, FFmpeg và model ASR.
5. **Ghép nối thiết bị (hỗ trợ 2 cách)**:
   - **Tự đăng nhập tài khoản (khuyên dùng)**: Nhập trực tiếp **Email và Mật khẩu** tài khoản HT-GROUP (`nv.vuatudong.com`) ngay khi bộ cài hỏi. Worker tự xác thực và gọi `/api/v1/htg-worker/self/pair` để ghép nối tức thì mà không cần chờ Admin cấp mã.
   - **Dùng mã ghép nối từ Admin**: Admin mở Chi tiết nhân viên > HT-GROUP Worker > Tạo mã ghép nối (64 ký tự hex, hiệu lực 15 phút) rồi dán vào bộ cài. Token thiết bị chỉ lưu cục bộ trên volume `worker_state`.
6. **Cầu nối AI cục bộ (Local AI Gateway)**: Sau khi chạy, Worker duy trì kết nối WebSocket `/api/devices/connect` để chuyển tiếp trực tuyến các yêu cầu AI chuẩn OpenAI/Anthropic (`/models`, `/chat/completions`, `/responses`, `/messages`, `/images/generations` kèm tiền tố `/v1`, `/api/v1`, `/v1/openai`, `/openai/v1`, `/v1beta/openai`) tới tổng đài AI đang mở trên máy nhân viên (ví dụ CLIProxyAPI cổng `8317`, Ollama `11434`, LM Studio `1234`). Cầu nối này chặn tuyệt đối lệnh hệ thống, truy cập tệp, chụp màn hình, chuyển hướng HTTP và các cổng quản trị nội bộ.
7. **Giọng đọc / TTS**: Phần giọng đọc sử dụng API giọng đọc riêng bên ngoài (đã tách khỏi Worker này); không cần cài Voicebox trên máy nhân viên. Worker vẫn kết nối AI Gateway và phân tích video bình thường.
8. **Tự khởi động cùng hệ điều hành**: Bộ cài tự cấu hình `restart: unless-stopped` cùng LaunchAgent `~/Library/LaunchAgents/com.htgroup.worker.plist` trên macOS và Scheduled Task `HTGroupWorkerAutoStart` trên Windows (tự chuyển sang thư mục Startup nếu tài khoản giới hạn quyền) để tự bật Kiri và Worker mỗi khi đăng nhập máy.
9. **Cập nhật, Tạm khóa & Thu hồi**:
   - Cập nhật: giải nén bản mới và chạy lại bộ cài khi Worker không xử lý video; giữ nguyên thư mục giải nén vì model ASR được gắn chỉ đọc (`ro`), không chạy `docker compose down -v`.
   - Tạm khóa / hết hạn License nhân viên (`HTTP 403` / WS `4003`): Server ngắt phiên ngay lập tức; Worker tự chờ nền và tự động kết nối lại trong vòng `<= 5 giây` ngay khi Admin mở lại `ACTIVE` mà không cần cài hay ghép nối lại.
   - Thu hồi vĩnh viễn thiết bị (`HTTP 401` / WS `4001`): Worker dừng sạch (`exit 0`). Nếu cần ghép nối lại trên cùng máy, đặt `HTG_PAIR_FORCE=1` (hoặc truyền `--force` cho lệnh `pair`).

Kiểm tra nhanh không cài đặt: macOS `bash Install-Mac.command --check`; Windows `.\Install-Windows.ps1 -CheckOnly`.
Xem trạng thái: `docker --context kiri compose -p htg-worker ps`; xem nhật ký: `docker --context kiri compose -p htg-worker logs --tail 50 worker`.
Nguồn Kiri: https://runkiri.com/releases/ và https://github.com/libracoder/kiri/releases/tag/v0.3.0.
