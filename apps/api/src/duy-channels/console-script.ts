export const DUY_CONSOLE_JS = `(function () {
  var state = null;
  var activeTab = "channels";
  var watchOAuthState = null;
  var watchTimer = null;

  function el(id) { return document.getElementById(id); }

  function esc(val) {
    return String(val == null ? "" : val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showToast(msg, kind) {
    var box = el("toast-banner");
    var txt = el("toast-text");
    box.className = "banner " + (kind || "");
    txt.textContent = msg;
    box.classList.remove("hidden");
  }

  function hideToast() {
    el("toast-banner").classList.add("hidden");
  }

  function openModal(id) {
    el(id).classList.add("open");
  }

  function closeModal(id) {
    el(id).classList.remove("open");
  }

  async function api(path, opts) {
    var res = await fetch(path, {
      credentials: "same-origin",
      headers: opts && opts.body ? { "content-type": "application/json" } : undefined,
      method: opts && opts.method ? opts.method : "GET",
      body: opts && opts.body ? JSON.stringify(opts.body) : undefined
    });
    var data = {};
    try { data = await res.json(); } catch (_e) { data = {}; }
    if (!res.ok) {
      throw new Error(data.error || ("Yêu cầu thất bại (HTTP " + res.status + ")"));
    }
    return data;
  }

  function stopOAuthWatch() {
    watchOAuthState = null;
    if (watchTimer) {
      clearTimeout(watchTimer);
      watchTimer = null;
    }
    var link = el("oauth-open-link");
    link.setAttribute("href", "#");
    link.classList.add("hidden");
    el("oauth-pending-banner").classList.add("hidden");
  }

  async function checkPendingOAuth() {
    if (!watchOAuthState) return;
    try {
      var res = await api("/duy-youtube/api/oauth/flow?state=" + encodeURIComponent(watchOAuthState));
      if (res.status === "completed") {
        stopOAuthWatch();
        showToast("Đã kết nối thành công kênh " + (res.youtubeChannelTitle || "YouTube") + ".", "ok");
        await refresh();
        return;
      }
      if (res.status === "failed") {
        stopOAuthWatch();
        showToast(res.error || "Đăng nhập Google thất bại.", "err");
        await refresh();
        return;
      }
      watchTimer = setTimeout(checkPendingOAuth, 1800);
    } catch (_e) {
      watchTimer = setTimeout(checkPendingOAuth, 2500);
    }
  }

  function startOAuthWatch(flowState, authUrl) {
    stopOAuthWatch();
    watchOAuthState = flowState;
    var link = el("oauth-open-link");
    if (authUrl) {
      link.setAttribute("href", authUrl);
      link.classList.remove("hidden");
    }
    el("oauth-pending-banner").classList.remove("hidden");
    watchTimer = setTimeout(checkPendingOAuth, 1800);
  }

  async function refresh() {
    state = await api("/duy-youtube/api/state");
    renderAll();
  }

  function renderStats() {
    var channels = state.channels || [];
    var queue = state.queue || [];
    var enabledCount = channels.filter(function (c) { return c.enabled; }).length;
    var dailyTotal = channels.reduce(function (sum, c) {
      return sum + (c.enabled && c.status === "connected" && c.audienceConfirmed ? Number(c.dailyLimit || 0) : 0);
    }, 0);
    var waitingCount = queue.filter(function (q) { return q.status === "WAITING"; }).length;
    var publishedCount = queue.filter(function (q) { return q.status === "PUBLISHED"; }).length;
    var missedCount = queue.filter(function (q) { return q.status === "MISSED" || q.status === "BLOCKED"; }).length;
    el("stats-row").innerHTML =
      '<div class="stat"><div class="stat-label">Kênh đang bật</div><div class="stat-val">' + enabledCount + " / " + channels.length + "</div></div>" +
      '<div class="stat"><div class="stat-label">Hạn mức hôm nay</div><div class="stat-val">' + dailyTotal + " video</div></div>" +
      '<div class="stat"><div class="stat-label">Chờ Công khai</div><div class="stat-val">' + waitingCount + "</div></div>" +
      '<div class="stat"><div class="stat-label">Đã Công khai / Lỡ giờ</div><div class="stat-val">' + publishedCount + " / " + missedCount + "</div></div>";
  }

  function renderOAuthBanner() {
    var oauth = state.oauth || {};
    var warn = el("oauth-warning");
    if (!oauth.configured) warn.classList.remove("hidden");
    else warn.classList.add("hidden");
    el("oauth-redirect-uri").textContent = state.callbackUrl || (window.location.origin + "/duy-youtube/oauth/callback");
    var box = el("oauth-status-box");
    var clearBtn = el("btn-oauth-clear");
    if (oauth.configured) {
      box.className = "banner ok";
      box.textContent = "Đã lưu cấu hình " + (oauth.clientType === "installed" ? "Desktop app" : "Web app") + " (" + oauth.clientIdPreview + ")";
      box.classList.remove("hidden");
      clearBtn.classList.remove("hidden");
    } else {
      box.classList.add("hidden");
      clearBtn.classList.add("hidden");
    }
  }

  function buildDispatchPrompt(ch) {
    return [
      "Cấu hình kênh YouTube hiện tại cho quy trình xuất bản:",
      "- Mã hồ sơ kênh: " + ch.id,
      "- Tên kênh: " + (ch.youtubeChannelTitle || ch.alias) + (ch.youtubeChannelId ? " (" + ch.youtubeChannelId + ")" : ""),
      "- Hạn mức mỗi ngày: " + ch.dailyLimit + " video",
      "- Khung giờ Công khai (giờ VN): " + (ch.releaseTimes || []).join(", "),
      "- Phiên bản cấu hình: " + ch.configRevision,
      "- Chế độ tải lên bắt buộc: Không công khai trước giờ hẹn, chuyển Công khai đúng khung giờ."
    ].join("\\n");
  }

  function renderChannels() {
    var root = el("tab-channels");
    var channels = state.channels || [];
    if (!channels.length) {
      root.innerHTML = '<div class="empty"><p>Chưa có kênh YouTube nào trong không gian làm việc này.</p><button id="btn-empty-add" class="primary" type="button">+ Thêm kênh đầu tiên</button></div>';
      var emptyAdd = el("btn-empty-add");
      if (emptyAdd) emptyAdd.addEventListener("click", handleAddChannel);
      return;
    }
    var html = '<div class="grid">';
    channels.forEach(function (ch) {
      var connBadge = ch.status === "connected"
        ? '<span class="badge ok">Đã kết nối</span>'
        : '<span class="badge warn">Chưa kết nối</span>';
      var enBadge = ch.enabled
        ? '<span class="badge ok">Đang bật</span>'
        : '<span class="badge">Đang tắt</span>';
      var audBadge = ch.audienceConfirmed
        ? ""
        : '<span class="badge warn">Chờ xác nhận khán giả</span>';
      var errHtml = ch.lastError
        ? '<div class="banner err" style="margin:0;padding:8px 10px;font-size:12px">' + esc(ch.lastError) + "</div>"
        : "";
      html +=
        '<div class="card">' +
          '<div class="card-head">' +
            '<div><h3 class="card-title">' + esc(ch.alias) + '</h3>' +
            '<div class="card-sub">' + esc(ch.youtubeChannelTitle ? (ch.youtubeChannelTitle + " (" + ch.youtubeChannelId + ")") : ch.id) + "</div></div>" +
            '<div class="badges">' + connBadge + enBadge + audBadge + "</div>" +
          "</div>" +
          errHtml +
          '<div class="meta">' +
            '<div><span class="lbl">Hạn mức ngày</span><b>' + ch.dailyLimit + ' video</b></div>' +
            '<div><span class="lbl">Khung giờ VN</span><b>' + esc((ch.releaseTimes || []).join(", ")) + "</b></div>" +
            '<div><span class="lbl">Khán giả</span><b>' + (ch.madeForKids ? "Dành cho trẻ em" : "Không dành cho trẻ em") + "</b></div>" +
            '<div><span class="lbl">Tải trước ít nhất</span><b>' + ch.minimumLeadMinutes + " phút</b></div>" +
          "</div>" +
          '<div class="card-actions">' +
            '<button class="primary" data-act="connect" data-id="' + esc(ch.id) + '" type="button">' + (ch.status === "connected" ? "Đổi tài khoản Google" : "Kết nối Google") + "</button>" +
            '<button data-act="settings" data-id="' + esc(ch.id) + '" type="button">Cài đặt</button>' +
            '<button data-act="toggle" data-id="' + esc(ch.id) + '" data-next="' + (ch.enabled ? "false" : "true") + '" type="button">' + (ch.enabled ? "Tắt kênh" : "Bật kênh") + "</button>" +
            '<button data-act="test" data-id="' + esc(ch.id) + '" type="button">Kiểm tra</button>' +
            '<button data-act="copy" data-id="' + esc(ch.id) + '" type="button">Sao chép mã</button>' +
            (ch.status === "connected" ? '<button data-act="disconnect" data-id="' + esc(ch.id) + '" type="button">Ngắt kết nối</button>' : "") +
            '<button class="danger" data-act="delete" data-id="' + esc(ch.id) + '" type="button">Xóa</button>' +
          "</div>" +
        "</div>";
    });
    html += "</div>";
    root.innerHTML = html;
    root.querySelectorAll("button[data-act]").forEach(function (btn) {
      btn.addEventListener("click", onChannelAction);
    });
  }

  function renderPlan() {
    var root = el("tab-plan");
    var plan = state.plan || { date: "", slots: [] };
    var header =
      '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">' +
        '<div><b>Lịch xuất bản ngày ' + esc(plan.date) + '</b> (' + esc(plan.timezone || "Asia/Ho_Chi_Minh") + ")</div>" +
        '<button id="btn-plan-upload" class="primary" type="button">+ Tải video vào slot</button>' +
      "</div>";
    if (!plan.slots || !plan.slots.length) {
      root.innerHTML = header + '<div class="empty">Chưa có slot hợp lệ hôm nay. Hãy bật ít nhất một kênh đã kết nối và xác nhận đối tượng khán giả.</div>';
    } else {
      var rows = plan.slots.map(function (s) {
        var link = s.videoUrl ? '<a href="' + esc(s.videoUrl) + '" target="_blank" rel="noopener">' + esc(s.videoId) + "</a>" : "-";
        var action = s.status === "OPEN"
          ? '<button class="primary" data-slot-upload="' + esc(s.channelId) + '" data-slot-at="' + esc(s.scheduledAt) + '" data-slot-id="' + esc(s.slotId) + '" type="button">Tải video</button>'
          : "";
        return "<tr>" +
          "<td><b>" + esc(s.slotTimeVn) + "</b></td>" +
          "<td>" + esc(s.alias) + '<div class="subtitle">' + esc(s.youtubeChannelTitle || s.youtubeChannelId) + "</div></td>" +
          "<td>" + esc(s.uploadCompleteBy) + "</td>" +
          "<td><span class='badge'>" + esc(s.status) + "</span>" + (s.reason ? '<div class="subtitle">' + esc(s.reason) + "</div>" : "") + "</td>" +
          "<td>" + link + "</td>" +
          "<td>" + action + "</td>" +
        "</tr>";
      }).join("");
      root.innerHTML = header + "<table><thead><tr><th>Giờ Công khai</th><th>Kênh</th><th>Hạn tải Không công khai</th><th>Trạng thái</th><th>Video</th><th>Thao tác</th></tr></thead><tbody>" + rows + "</tbody></table>";
    }
    var planUp = el("btn-plan-upload");
    if (planUp) planUp.addEventListener("click", function () { openUploadModal(); });
    root.querySelectorAll("button[data-slot-upload]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        openUploadModal(btn.getAttribute("data-slot-upload"), btn.getAttribute("data-slot-at"));
      });
    });
  }

  function renderQueue() {
    var root = el("tab-queue");
    var queue = (state.queue || []).slice().reverse();
    var jobs = (state.jobs || []).slice().reverse();
    var header =
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:12px">' +
        '<div><b>Hàng đợi chuyển Công khai và lịch sử tải lên</b></div>' +
        '<div style="display:flex;gap:8px">' +
          '<button id="btn-queue-upload" class="primary" type="button">+ Tải video Không công khai</button>' +
          '<button id="btn-process-releases" type="button">Kiểm tra nhả Công khai ngay</button>' +
        "</div>" +
      "</div>";
    var queueHtml = "";
    if (!queue.length && !jobs.length) {
      queueHtml = '<div class="empty">Chưa có video nào trong hàng đợi xuất bản.</div>';
    } else {
      var channelById = {};
      (state.channels || []).forEach(function (c) { channelById[c.id] = c.alias; });
      if (queue.length) {
        queueHtml += "<table><thead><tr><th>Tiêu đề</th><th>Kênh</th><th>Giờ hẹn (VN)</th><th>Trạng thái</th><th>Chi tiết</th></tr></thead><tbody>" +
          queue.map(function (item) {
            var cls = item.status === "PUBLISHED" ? "ok" : (item.status === "WAITING" ? "warn" : "err");
            var link = item.videoUrl ? '<div><a href="' + esc(item.videoUrl) + '" target="_blank" rel="noopener">' + esc(item.videoUrl) + "</a></div>" : "";
            return "<tr>" +
              "<td><b>" + esc(item.title) + "</b>" + link + "</td>" +
              "<td>" + esc(channelById[item.channelId] || item.channelId) + "</td>" +
              "<td>" + esc(item.slotDateVn + " " + item.slotTimeVn) + "</td>" +
              "<td><span class='badge " + cls + "'>" + esc(item.status) + "</span></td>" +
              "<td>" + esc(item.detail || item.reason || "") + "</td>" +
            "</tr>";
          }).join("") + "</tbody></table>";
      }
      if (jobs.length) {
        queueHtml += '<h3 style="margin:18px 0 8px;font-size:14px">Nhật ký tác vụ tải lên</h3><table><thead><tr><th>Mã việc</th><th>Tiêu đề</th><th>Trạng thái</th><th>Số lần thử</th><th>Chi tiết</th></tr></thead><tbody>' +
          jobs.map(function (job) {
            var cls = job.status === "UPLOADED_UNLISTED" ? "ok" : (job.status === "UPLOADING" || job.status === "RETRY_WAIT" ? "warn" : "err");
            return "<tr>" +
              "<td><code>" + esc(job.handoffId) + "</code></td>" +
              "<td>" + esc(job.title) + "</td>" +
              "<td><span class='badge " + cls + "'>" + esc(job.status) + "</span></td>" +
              "<td>" + esc(job.attemptCount) + "</td>" +
              "<td>" + esc(job.detail || job.reason || "") + "</td>" +
            "</tr>";
          }).join("") + "</tbody></table>";
      }
    }
    root.innerHTML = header + queueHtml;
    var upBtn = el("btn-queue-upload");
    if (upBtn) upBtn.addEventListener("click", function () { openUploadModal(); });
    var relBtn = el("btn-process-releases");
    if (relBtn) relBtn.addEventListener("click", async function () {
      try {
        var r = await api("/duy-youtube/api/releases/process", { method: "POST", body: {} });
        showToast("Đã kiểm tra hàng đợi: " + r.published + " Công khai, " + r.waiting + " chờ giờ, " + r.missed + " lỡ giờ.", "ok");
        await refresh();
      } catch (err) {
        showToast(err.message, "err");
      }
    });
  }

  function renderAll() {
    renderStats();
    renderOAuthBanner();
    renderChannels();
    renderPlan();
    renderQueue();
  }

  function openChannelModal(ch) {
    el("channel-modal-title").textContent = "Cài đặt: " + ch.alias;
    el("edit-channel-id").value = ch.id;
    el("edit-alias").value = ch.alias;
    el("edit-limit").value = String(ch.dailyLimit);
    el("edit-times").value = (ch.releaseTimes || []).join(", ");
    el("edit-lead").value = String(ch.minimumLeadMinutes || 300);
    var catSelect = el("edit-category");
    catSelect.innerHTML = (state.categories || []).map(function (c) {
      return '<option value="' + esc(c.id) + '">' + esc(c.label) + "</option>";
    }).join("");
    catSelect.value = ch.categoryId || "22";
    el("edit-kids").value = ch.madeForKids ? "true" : "false";
    el("edit-audience-confirmed").checked = Boolean(ch.audienceConfirmed);
    openModal("modal-channel");
  }

  function openUploadModal(channelId, slotAt) {
    var eligible = (state.channels || []).filter(function (c) {
      return c.status === "connected" && c.enabled && c.audienceConfirmed;
    });
    if (!eligible.length) {
      showToast("Cần có ít nhất một kênh đã kết nối, đã xác nhận khán giả và đang bật.", "warn");
      return;
    }
    var select = el("up-channel");
    select.innerHTML = eligible.map(function (c) {
      return '<option value="' + esc(c.id) + '">' + esc(c.alias + " (" + (c.youtubeChannelTitle || c.youtubeChannelId) + ")") + "</option>";
    }).join("");
    if (channelId) select.value = channelId;
    el("up-slot").value = slotAt || "";
    openModal("modal-upload");
  }

  async function onChannelAction(e) {
    var btn = e.currentTarget;
    var act = btn.getAttribute("data-act");
    var id = btn.getAttribute("data-id");
    var ch = (state.channels || []).find(function (c) { return c.id === id; });
    if (!ch) return;
    try {
      if (act === "settings") {
        openChannelModal(ch);
        return;
      }
      if (act === "copy") {
        await navigator.clipboard.writeText(buildDispatchPrompt(ch));
        showToast("Đã sao chép thông số kênh " + ch.alias + " để giao việc cho trợ lý.", "ok");
        return;
      }
      if (act === "connect") {
        if (!state.oauth || !state.oauth.configured) {
          openModal("modal-oauth");
          showToast("Hãy lưu cấu hình Google OAuth trước khi kết nối kênh.", "warn");
          return;
        }
        var flow = await api("/duy-youtube/api/channels/connect", {
          method: "POST",
          body: { channelId: id, origin: window.location.origin }
        });
        startOAuthWatch(flow.state, flow.authUrl);
        window.open(flow.authUrl, "_blank", "noopener");
        return;
      }
      if (act === "toggle") {
        var nextEnabled = btn.getAttribute("data-next") === "true";
        await api("/duy-youtube/api/channels/enable", {
          method: "POST",
          body: { channelId: id, enabled: nextEnabled }
        });
        showToast(nextEnabled ? "Đã bật kênh " + ch.alias : "Đã tắt kênh " + ch.alias, "ok");
        await refresh();
        return;
      }
      if (act === "test") {
        var testRes = await api("/duy-youtube/api/channels/test", {
          method: "POST",
          body: { channelId: id }
        });
        showToast(testRes.message, testRes.ok ? "ok" : "err");
        await refresh();
        return;
      }
      if (act === "disconnect") {
        await api("/duy-youtube/api/channels/disconnect", {
          method: "POST",
          body: { channelId: id }
        });
        showToast("Đã ngắt kết nối tài khoản Google khỏi kênh " + ch.alias, "ok");
        await refresh();
        return;
      }
      if (act === "delete") {
        await api("/duy-youtube/api/channels/delete", {
          method: "POST",
          body: { channelId: id }
        });
        showToast("Đã xóa hồ sơ kênh " + ch.alias, "ok");
        await refresh();
      }
    } catch (err) {
      showToast(err.message, "err");
    }
  }

  async function handleAddChannel() {
    try {
      var res = await api("/duy-youtube/api/channels/create", { method: "POST", body: {} });
      await refresh();
      if (state.oauth && state.oauth.configured) {
        var flow = await api("/duy-youtube/api/channels/connect", {
          method: "POST",
          body: { channelId: res.channel.id, origin: window.location.origin }
        });
        startOAuthWatch(flow.state, flow.authUrl);
        window.open(flow.authUrl, "_blank", "noopener");
      } else {
        openChannelModal(res.channel);
        showToast("Đã tạo hồ sơ kênh mới. Hãy cấu hình Google OAuth để kết nối tài khoản YouTube.", "warn");
      }
    } catch (err) {
      showToast(err.message, "err");
    }
  }

  function setupEvents() {
    el("btn-add-channel").addEventListener("click", handleAddChannel);
    el("btn-oauth-cfg").addEventListener("click", function () { openModal("modal-oauth"); });
    el("btn-oauth-warning-open").addEventListener("click", function () { openModal("modal-oauth"); });
    el("btn-guide").addEventListener("click", function () { openModal("modal-guide"); });
    el("btn-refresh").addEventListener("click", function () { refresh().catch(function (e) { showToast(e.message, "err"); }); });
    el("btn-toast-close").addEventListener("click", hideToast);
    el("btn-oauth-cancel-watch").addEventListener("click", stopOAuthWatch);

    document.querySelectorAll("[data-close]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        closeModal(btn.getAttribute("data-close"));
      });
    });

    document.querySelectorAll(".tab").forEach(function (tabBtn) {
      tabBtn.addEventListener("click", function () {
        activeTab = tabBtn.getAttribute("data-tab");
        document.querySelectorAll(".tab").forEach(function (b) {
          b.classList.toggle("active", b.getAttribute("data-tab") === activeTab);
        });
        ["channels", "plan", "queue"].forEach(function (name) {
          el("tab-" + name).classList.toggle("hidden", name !== activeTab);
        });
      });
    });

    el("btn-copy-redirect").addEventListener("click", async function () {
      try {
        await navigator.clipboard.writeText(el("oauth-redirect-uri").textContent || "");
        showToast("Đã sao chép Callback URL.", "ok");
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    el("oauth-file-input").addEventListener("change", function (ev) {
      var file = ev.target.files && ev.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () { el("oauth-json-text").value = String(reader.result || ""); };
      reader.readAsText(file);
    });

    el("btn-oauth-save").addEventListener("click", async function () {
      try {
        await api("/duy-youtube/api/oauth-client", {
          method: "POST",
          body: { rawJson: el("oauth-json-text").value }
        });
        closeModal("modal-oauth");
        showToast("Đã lưu cấu hình Google OAuth thành công.", "ok");
        await refresh();
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    el("btn-oauth-clear").addEventListener("click", async function () {
      try {
        await api("/duy-youtube/api/oauth-client/clear", { method: "POST", body: {} });
        el("oauth-json-text").value = "";
        closeModal("modal-oauth");
        showToast("Đã xóa cấu hình Google OAuth.", "ok");
        await refresh();
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    el("btn-channel-save").addEventListener("click", async function () {
      try {
        await api("/duy-youtube/api/channels/update", {
          method: "POST",
          body: {
            channelId: el("edit-channel-id").value,
            alias: el("edit-alias").value,
            dailyLimit: Number(el("edit-limit").value),
            releaseTimes: el("edit-times").value,
            minimumLeadMinutes: Number(el("edit-lead").value),
            categoryId: el("edit-category").value,
            madeForKids: el("edit-kids").value === "true",
            audienceConfirmed: el("edit-audience-confirmed").checked
          }
        });
        closeModal("modal-channel");
        showToast("Đã lưu cài đặt kênh.", "ok");
        await refresh();
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    el("btn-upload-submit").addEventListener("click", async function () {
      var submitBtn = el("btn-upload-submit");
      submitBtn.disabled = true;
      try {
        var tags = (el("up-tags").value || "").split(",").map(function (t) { return t.trim(); }).filter(Boolean);
        var res = await api("/duy-youtube/api/upload", {
          method: "POST",
          body: {
            channelId: el("up-channel").value,
            scheduledAt: el("up-slot").value.trim() || undefined,
            videoPath: el("up-video-path").value.trim(),
            thumbnailPath: el("up-thumb-path").value.trim() || undefined,
            title: el("up-title").value.trim(),
            description: el("up-desc").value,
            tags: tags
          }
        });
        closeModal("modal-upload");
        showToast(res.duyUpload && res.duyUpload.detail ? res.duyUpload.detail : "Đã xử lý tải video.", res.duyStage === "UPLOADED_UNLISTED" ? "ok" : "warn");
        await refresh();
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        submitBtn.disabled = false;
      }
    });

    window.addEventListener("focus", function () {
      if (watchOAuthState) void checkPendingOAuth();
    });
    window.addEventListener("message", function (ev) {
      if (ev && ev.data && ev.data.type === "duy-oauth-done") {
        stopOAuthWatch();
        void refresh();
      }
    });
  }

  setupEvents();
  refresh().catch(function (err) {
    showToast(err.message, "err");
  });
})();
`;
