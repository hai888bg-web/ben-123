export const DUY_CONSOLE_HTML = `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Quản lý kênh YouTube</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f8fafc;
      --surface: #ffffff;
      --surface-2: #f1f5f9;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #64748b;
      --accent: #2563eb;
      --accent-hover: #1d4ed8;
      --ok-bg: #dcfce7;
      --ok-fg: #166534;
      --warn-bg: #fef3c7;
      --warn-fg: #92400e;
      --err-bg: #fee2e2;
      --err-fg: #991b1b;
      --radius: 12px;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b0f17;
        --surface: #111827;
        --surface-2: #1e293b;
        --border: #1f2937;
        --text: #f1f5f9;
        --muted: #94a3b8;
        --accent: #3b82f6;
        --accent-hover: #2563eb;
        --ok-bg: rgba(22, 163, 74, 0.18);
        --ok-fg: #86efac;
        --warn-bg: rgba(217, 119, 6, 0.2);
        --warn-fg: #fcd34d;
        --err-bg: rgba(220, 38, 38, 0.2);
        --err-fg: #fca5a5;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      font-size: 14px;
      line-height: 1.5;
    }
    .wrap {
      max-width: 1120px;
      margin: 0 auto;
      padding: 20px;
    }
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 18px;
    }
    .title {
      margin: 0;
      font-size: 20px;
      font-weight: 700;
    }
    .subtitle {
      margin: 2px 0 0;
      color: var(--muted);
      font-size: 13px;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    button, .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      padding: 7px 13px;
      border-radius: 9px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      text-decoration: none;
    }
    button:hover, .btn:hover { background: var(--surface-2); }
    button.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #ffffff;
    }
    button.primary:hover { background: var(--accent-hover); }
    button.danger {
      color: var(--err-fg);
      border-color: transparent;
      background: var(--err-bg);
    }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .stats {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }
    .stat {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 12px 14px;
    }
    .stat-label { color: var(--muted); font-size: 12px; }
    .stat-val { font-size: 22px; font-weight: 700; margin-top: 4px; }
    .banner {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 14px;
      border-radius: var(--radius);
      margin-bottom: 14px;
      border: 1px solid var(--border);
      background: var(--surface);
    }
    .banner.warn { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; }
    .banner.err { background: var(--err-bg); color: var(--err-fg); border-color: transparent; }
    .banner.ok { background: var(--ok-bg); color: var(--ok-fg); border-color: transparent; }
    .tabs {
      display: flex;
      gap: 6px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 16px;
    }
    .tab {
      border: none;
      background: transparent;
      border-bottom: 2px solid transparent;
      border-radius: 0;
      padding: 9px 14px;
      color: var(--muted);
    }
    .tab.active {
      color: var(--text);
      border-bottom-color: var(--accent);
      font-weight: 600;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(330px, 1fr));
      gap: 14px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 15px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .card-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
    }
    .card-title { font-weight: 600; font-size: 15px; margin: 0; }
    .card-sub { color: var(--muted); font-size: 12px; margin-top: 2px; word-break: break-all; }
    .badges { display: flex; flex-wrap: wrap; gap: 6px; }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: var(--surface-2);
      color: var(--text);
    }
    .badge.ok { background: var(--ok-bg); color: var(--ok-fg); }
    .badge.warn { background: var(--warn-bg); color: var(--warn-fg); }
    .badge.err { background: var(--err-bg); color: var(--err-fg); }
    .meta {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px 10px;
      font-size: 12px;
      padding: 10px;
      border-radius: 8px;
      background: var(--surface-2);
    }
    .meta span.lbl { color: var(--muted); display: block; font-size: 11px; }
    .card-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: auto;
      padding-top: 4px;
    }
    .empty {
      text-align: center;
      padding: 36px 16px;
      border: 1px dashed var(--border);
      border-radius: var(--radius);
      color: var(--muted);
    }
    table {
      width: 100%;
      border-collapse: collapse;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
    }
    th, td {
      padding: 10px 12px;
      text-align: left;
      border-bottom: 1px solid var(--border);
      font-size: 13px;
      vertical-align: top;
    }
    th { background: var(--surface-2); color: var(--muted); font-weight: 600; font-size: 12px; }
    tr:last-child td { border-bottom: none; }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.55);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      z-index: 50;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: 100%;
      max-width: 540px;
      max-height: 90vh;
      overflow-y: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 18px;
    }
    .modal h2 { margin: 0 0 10px; font-size: 17px; }
    .field { margin-bottom: 12px; }
    .field label { display: block; font-size: 12px; font-weight: 600; margin-bottom: 4px; }
    .field input[type="text"],
    .field input[type="number"],
    .field select,
    .field textarea {
      width: 100%;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font-size: 13px;
      font-family: inherit;
    }
    .field small { display: block; color: var(--muted); font-size: 11px; margin-top: 4px; }
    .codebox {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      background: var(--surface-2);
      padding: 8px 10px;
      border-radius: 8px;
      word-break: break-all;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .modal-foot {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 14px;
    }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div>
        <h1 class="title">Quản lý kênh YouTube</h1>
        <p class="subtitle">Cấu hình lịch đăng theo giờ Việt Nam, tải video Không công khai và chuyển Công khai đúng khung giờ</p>
      </div>
      <div class="actions">
        <button id="btn-add-channel" class="primary" type="button">+ Thêm kênh</button>
        <button id="btn-oauth-cfg" type="button">Cấu hình Google</button>
        <button id="btn-guide" type="button">Hướng dẫn</button>
        <button id="btn-refresh" type="button">Làm mới</button>
      </div>
    </div>

    <div id="oauth-warning" class="banner warn hidden">
      <span>Chưa cấu hình khóa ứng dụng Google OAuth cho không gian làm việc này. Cần cấu hình trước khi kết nối kênh.</span>
      <button id="btn-oauth-warning-open" class="primary" type="button">Cấu hình ngay</button>
    </div>

    <div id="oauth-pending-banner" class="banner ok hidden">
      <span id="oauth-pending-text">Đang chờ xác nhận đăng nhập Google từ trình duyệt...</span>
      <div class="actions">
        <a id="oauth-open-link" class="btn hidden" href="#" target="_blank" rel="noopener noreferrer" style="display:inline-flex;align-items:center;padding:6px 10px;border-radius:8px;border:1px solid var(--border);text-decoration:none;color:inherit;font-size:12px;font-weight:600">Mở trang đăng nhập Google</a>
        <button id="btn-oauth-cancel-watch" type="button">Đóng thông báo</button>
      </div>
    </div>

    <div id="toast-banner" class="banner hidden">
      <span id="toast-text"></span>
      <button id="btn-toast-close" type="button">Đóng</button>
    </div>

    <div class="stats" id="stats-row"></div>

    <div class="tabs">
      <button class="tab active" data-tab="channels" type="button">Danh sách kênh</button>
      <button class="tab" data-tab="plan" type="button">Kế hoạch hôm nay</button>
      <button class="tab" data-tab="queue" type="button">Hàng đợi xuất bản</button>
    </div>

    <div id="tab-channels"></div>
    <div id="tab-plan" class="hidden"></div>
    <div id="tab-queue" class="hidden"></div>
  </div>

  <!-- Modal: Google OAuth JSON -->
  <div id="modal-oauth" class="modal-backdrop">
    <div class="modal">
      <h2>Cấu hình Google OAuth</h2>
      <p class="subtitle" style="margin-bottom:12px">Dữ liệu được lưu cục bộ riêng tư trong thư mục dữ liệu ứng dụng mới.</p>
      <div id="oauth-status-box" class="banner hidden" style="margin-bottom:12px"></div>
      <div class="field">
        <label>Callback URL của ứng dụng này</label>
        <div class="codebox">
          <span id="oauth-redirect-uri"></span>
          <button id="btn-copy-redirect" type="button">Sao chép</button>
        </div>
        <small>Khuyến nghị dùng loại Desktop app trong Google Cloud Console để không bị lệ thuộc cổng mạng. Nếu dùng Web application, cần thêm đúng đường dẫn trên vào Authorized redirect URIs.</small>
      </div>
      <div class="field">
        <label for="oauth-file-input">Tải lên tệp JSON từ máy</label>
        <input id="oauth-file-input" type="file" accept=".json,application/json" />
      </div>
      <div class="field">
        <label for="oauth-json-text">Hoặc dán trực tiếp nội dung JSON</label>
        <textarea id="oauth-json-text" rows="7" placeholder='{"installed":{"client_id":"...","client_secret":"..."}}'></textarea>
      </div>
      <div class="modal-foot">
        <button id="btn-oauth-clear" class="danger hidden" type="button">Xóa cấu hình</button>
        <button data-close="modal-oauth" type="button">Đóng</button>
        <button id="btn-oauth-save" class="primary" type="button">Lưu cấu hình Google</button>
      </div>
    </div>
  </div>

  <!-- Modal: Edit Channel Settings -->
  <div id="modal-channel" class="modal-backdrop">
    <div class="modal">
      <h2 id="channel-modal-title">Cài đặt kênh</h2>
      <input id="edit-channel-id" type="hidden" />
      <div class="field">
        <label for="edit-alias">Tên gợi nhớ kênh</label>
        <input id="edit-alias" type="text" maxlength="80" />
      </div>
      <div class="field">
        <label for="edit-limit">Số video tối đa mỗi ngày (0 đến 100)</label>
        <input id="edit-limit" type="number" min="0" max="100" />
      </div>
      <div class="field">
        <label for="edit-times">Khung giờ Công khai theo giờ Việt Nam (cách nhau bằng dấu phẩy)</label>
        <input id="edit-times" type="text" placeholder="09:00, 18:00" />
        <small>Hệ thống sẽ tải video Không công khai trước khung giờ này và chỉ chuyển Công khai đúng khung giờ đã đặt.</small>
      </div>
      <div class="field">
        <label for="edit-lead">Tải lên trước giờ hẹn tối thiểu (phút)</label>
        <input id="edit-lead" type="number" min="15" max="720" />
      </div>
      <div class="field">
        <label for="edit-category">Danh mục YouTube mặc định</label>
        <select id="edit-category"></select>
      </div>
      <div class="field">
        <label for="edit-kids">Đối tượng khán giả</label>
        <select id="edit-kids">
          <option value="false">Không, video không dành cho trẻ em</option>
          <option value="true">Có, nội dung dành cho trẻ em</option>
        </select>
      </div>
      <div class="field">
        <label style="display:flex;align-items:center;gap:8px;font-weight:500">
          <input id="edit-audience-confirmed" type="checkbox" />
          <span>Tôi xác nhận cài đặt đối tượng khán giả cho kênh này là chính xác</span>
        </label>
      </div>
      <div class="modal-foot">
        <button data-close="modal-channel" type="button">Hủy</button>
        <button id="btn-channel-save" class="primary" type="button">Lưu cài đặt</button>
      </div>
    </div>
  </div>

  <!-- Modal: Enqueue / Upload Unlisted Video -->
  <div id="modal-upload" class="modal-backdrop">
    <div class="modal">
      <h2>Tải video Không công khai vào hàng đợi</h2>
      <div class="field">
        <label for="up-channel">Chọn kênh YouTube đã kết nối và đang bật</label>
        <select id="up-channel"></select>
      </div>
      <div class="field">
        <label for="up-slot">Khung giờ xuất bản mục tiêu</label>
        <input id="up-slot" type="text" placeholder="Để trống để tự chọn khung giờ trống kế tiếp hôm nay" />
        <small>Định dạng ISO +07:00, ví dụ 2026-12-03T18:00:00+07:00, hoặc để trống.</small>
      </div>
      <div class="field">
        <label for="up-video-path">Đường dẫn tệp video MP4 trên máy</label>
        <input id="up-video-path" type="text" placeholder="/duong/dan/toi/video.mp4" />
      </div>
      <div class="field">
        <label for="up-thumb-path">Đường dẫn ảnh đại diện PNG/JPG (tùy chọn)</label>
        <input id="up-thumb-path" type="text" placeholder="/duong/dan/toi/thumb.png" />
      </div>
      <div class="field">
        <label for="up-title">Tiêu đề video (tối đa 100 ký tự)</label>
        <input id="up-title" type="text" maxlength="100" />
      </div>
      <div class="field">
        <label for="up-desc">Mô tả video</label>
        <textarea id="up-desc" rows="3"></textarea>
      </div>
      <div class="field">
        <label for="up-tags">Từ khóa (cách nhau bằng dấu phẩy)</label>
        <input id="up-tags" type="text" placeholder="tag1, tag2" />
      </div>
      <div class="modal-foot">
        <button data-close="modal-upload" type="button">Hủy</button>
        <button id="btn-upload-submit" class="primary" type="button">Tải Không công khai</button>
      </div>
    </div>
  </div>

  <!-- Modal: Guide -->
  <div id="modal-guide" class="modal-backdrop">
    <div class="modal">
      <h2>Hướng dẫn 4 bước</h2>
      <ol style="padding-left:18px;margin:0;display:grid;gap:10px">
        <li><b>Bật YouTube Data API v3 trên Google Cloud:</b> Tạo OAuth Client ID loại <b>Desktop app</b> (hoặc Web app kèm Callback URL của ứng dụng) và tải xuống tệp JSON.</li>
        <li><b>Nạp JSON vào mục Cấu hình Google:</b> Tải tệp hoặc dán nội dung JSON. Mọi khóa được lưu cô lập riêng trong thư mục dữ liệu ứng dụng hiện tại.</li>
        <li><b>Thêm và kết nối từng kênh:</b> Nhấn <b>+ Thêm kênh</b>, đăng nhập Google chọn đúng kênh YouTube cần cấp quyền, sau đó vào <b>Cài đặt</b> đặt hạn mức ngày, khung giờ Việt Nam và xác nhận đối tượng khán giả.</li>
        <li><b>Bật kênh để chạy tự động:</b> Trợ lý sẽ lấy kế hoạch ngày thật từ máy chủ, tải video ở chế độ Không công khai trước giờ hẹn, và dịch vụ nền sẽ tự mở Công khai đúng khung giờ (quá hạn 15 phút sẽ đánh dấu Lỡ giờ, không tự đăng bù).</li>
      </ol>
      <div class="modal-foot">
        <button data-close="modal-guide" class="primary" type="button">Đã hiểu</button>
      </div>
    </div>
  </div>

  <script src="/duy-youtube/app.js"></script>
</body>
</html>
`;

export const DUY_PRIVACY_HTML = `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Chính sách quyền riêng tư - Quản lý kênh</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 720px; margin: 40px auto; padding: 0 18px; line-height: 1.6; color: #1e293b; }
    h1 { font-size: 22px; }
  </style>
</head>
<body>
  <h1>Chính sách quyền riêng tư</h1>
  <p>Ứng dụng HT-Group sử dụng Google OAuth 2.0 và YouTube Data API v3 theo sự ủy quyền trực tiếp của người dùng để kiểm tra thông tin kênh, tải video ở trạng thái Không công khai và chuyển sang Công khai đúng khung giờ cấu hình.</p>
  <p>Mọi thông tin cấu hình và mã ủy quyền kênh được lưu trữ cục bộ trong thư mục dữ liệu riêng của phiên bản ứng dụng hiện tại, tách biệt theo từng tài khoản và có thể ngắt kết nối bất cứ lúc nào.</p>
</body>
</html>
`;
