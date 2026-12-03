import type { ChannelProfile, OAuthClientConfig, OAuthPendingFlow } from "@rakazo/adapters";
import {
  buildGoogleAuthUrl,
  createPkcePair,
  DuyChannelError,
  DuyChannelStore,
  enqueueAndUploadVideo,
  processDueReleasesForUser,
  testChannelConnection,
  YOUTUBE_CATEGORIES,
  YoutubeApiClient,
  YoutubeApiFailure,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import { readBoundedBody } from "../http/http-body.js";
import { DUY_CONSOLE_JS } from "./console-script.js";
import { DUY_CONSOLE_HTML, DUY_PRIVACY_HTML } from "./console-ui.js";

const MAX_JSON_BODY_BYTES = 256 * 1024;
const DEFAULT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; frame-ancestors 'self'";

export type DuyYoutubeRouteDeps = {
  dataDir: string;
  webOrigin: string;
  sessionActor: (request: Request) => Promise<Actor | null>;
  trustedOrigin: (origin: string) => boolean;
  youtubeApi?: YoutubeApiClient;
};

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

function resolvePublicOrigin(
  c: Context,
  deps: DuyYoutubeRouteDeps,
  preferredOrigin?: string,
): string {
  const candidates = [
    preferredOrigin,
    c.req.header("origin"),
    (() => {
      const ref = c.req.header("referer");
      try {
        return ref ? new URL(ref).origin : undefined;
      } catch {
        return undefined;
      }
    })(),
    deps.webOrigin,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (deps.trustedOrigin(parsed.origin) || isLoopbackOrigin(parsed.origin)) {
        return parsed.origin;
      }
    } catch {}
  }
  return deps.webOrigin;
}

function originAllowedForMutation(c: Context, deps: DuyYoutubeRouteDeps): boolean {
  const origin = c.req.header("origin");
  if (origin) {
    return deps.trustedOrigin(origin) || isLoopbackOrigin(origin);
  }
  const referer = c.req.header("referer");
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      return deps.trustedOrigin(refOrigin) || isLoopbackOrigin(refOrigin);
    } catch {
      return false;
    }
  }
  return false;
}

async function readJsonPayload(c: Context): Promise<Record<string, unknown>> {
  const raw = await readBoundedBody(c.req.raw, MAX_JSON_BODY_BYTES);
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new DuyChannelError(
        "BAD_REQUEST",
        "INVALID_JSON",
        "Dữ liệu gửi lên phải là JSON object.",
      );
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof DuyChannelError) throw error;
    throw new DuyChannelError("BAD_REQUEST", "INVALID_JSON", "Dữ liệu JSON gửi lên không hợp lệ.");
  }
}

function mapRouteError(c: Context, error: unknown) {
  if (error instanceof DuyChannelError) {
    const status =
      error.kind === "NOT_FOUND"
        ? 404
        : error.kind === "CONFLICT"
          ? 409
          : error.kind === "FORBIDDEN"
            ? 403
            : error.kind === "TOO_MANY_REQUESTS"
              ? 429
              : 400;
    return c.json({ error: error.message, code: error.code }, status);
  }
  if (error instanceof YoutubeApiFailure) {
    const status =
      error.kind === "oauth_revoked" || error.kind === "missing_youtube_scope"
        ? 403
        : error.kind === "transient"
          ? 503
          : 400;
    return c.json({ error: error.message, code: error.reasonCode }, status);
  }
  const message = error instanceof Error ? error.message : "Đã xảy ra lỗi không mong muốn.";
  return c.json({ error: message, code: "INTERNAL_ERROR" }, 500);
}

function pickRedirectUri(
  origin: string,
  oauthClient: OAuthClientConfig,
): { redirectUri: string; warning: string | null } {
  const localCallback = `${origin}/duy-youtube/oauth/callback`;
  if (oauthClient.clientType === "installed") {
    return { redirectUri: localCallback, warning: null };
  }
  if (oauthClient.redirectUris.includes(localCallback)) {
    return { redirectUri: localCallback, warning: null };
  }
  throw new DuyChannelError(
    "BAD_REQUEST",
    "REDIRECT_URI_MISMATCH",
    `Cấu hình Google Web OAuth chưa đăng ký Callback URL "${localCallback}". Hãy thêm đúng đường dẫn này vào Authorized redirect URIs trong Google Cloud Console hoặc dùng tệp JSON loại Desktop app.`,
  );
}

function callbackHtml(success: boolean, title: string, detail: string): string {
  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0b0f17; color: #f8fafc; display: flex; min-height: 100vh; align-items: center; justify-content: center; margin: 0; padding: 20px; }
    .box { max-width: 460px; width: 100%; background: #111827; border: 1px solid #1f2937; border-radius: 14px; padding: 24px; text-align: center; }
    .badge { display: inline-block; padding: 4px 12px; border-radius: 999px; font-size: 12px; font-weight: 600; margin-bottom: 12px; background: ${success ? "rgba(22,163,74,.2)" : "rgba(220,38,38,.2)"}; color: ${success ? "#86efac" : "#fca5a5"}; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 14px; color: #94a3b8; margin: 0; }
  </style>
</head>
<body>
  <div class="box">
    <span class="badge">${success ? "Thành công" : "Thất bại"}</span>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
  </div>
  <script>
    try {
      if (window.opener) window.opener.postMessage({ type: "duy-oauth-done", ok: ${success} }, "*");
    } catch (_e) {}
  </script>
</body>
</html>`;
}

export function mountDuyYoutubeRoutes(app: Hono, deps: DuyYoutubeRouteDeps): void {
  const store = new DuyChannelStore(deps.dataDir);
  const ytApi = deps.youtubeApi ?? new YoutubeApiClient();

  const requireSignedIn = async (c: Context) => {
    const actor = await deps.sessionActor(c.req.raw);
    if (!actor) return null;
    return actor;
  };

  app.get("/duy-youtube/privacy", (c) => {
    return c.html(DUY_PRIVACY_HTML, 200, {
      "content-security-policy": DEFAULT_CSP,
      "cache-control": "no-store",
    });
  });

  app.get("/duy-youtube", async (c) => {
    const actor = await requireSignedIn(c);
    if (!actor) return c.redirect(deps.webOrigin, 303);
    return c.redirect("/duy-youtube/", 302);
  });

  app.get("/duy-youtube/", async (c) => {
    const actor = await requireSignedIn(c);
    if (!actor) return c.redirect(deps.webOrigin, 303);
    return c.html(DUY_CONSOLE_HTML, 200, {
      "content-security-policy": DEFAULT_CSP,
      "cache-control": "no-store",
    });
  });

  app.get("/duy-youtube/app.js", async (c) => {
    const actor = await requireSignedIn(c);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    return c.body(DUY_CONSOLE_JS, 200, {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "no-store",
    });
  });

  app.get("/duy-youtube/api/state", async (c) => {
    const actor = await requireSignedIn(c);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    try {
      const origin = resolvePublicOrigin(c, deps);
      const [channels, oauth, queue, jobs, plan] = await Promise.all([
        store.listChannels(actor.userId),
        store.getOAuthClientStatus(actor.userId),
        store.readReleaseQueue(actor.userId),
        store.readJobs(actor.userId),
        store.getProductionPlan(actor.userId),
      ]);
      return c.json({
        origin,
        callbackUrl: `${origin}/duy-youtube/oauth/callback`,
        oauth,
        channels,
        queue,
        jobs,
        plan,
        categories: YOUTUBE_CATEGORIES,
      });
    } catch (error) {
      return mapRouteError(c, error);
    }
  });

  app.get("/duy-youtube/api/oauth/flow", async (c) => {
    const actor = await requireSignedIn(c);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    const stateParam = c.req.query("state") ?? "";
    const flow = await store.getOAuthFlow(stateParam);
    if (!flow || flow.userId !== actor.userId) {
      return c.json({ error: "Không tìm thấy phiên đăng nhập Google." }, 404);
    }
    return c.json({
      status: flow.expiresAt < Date.now() && flow.status === "pending" ? "failed" : flow.status,
      error:
        flow.expiresAt < Date.now() && flow.status === "pending"
          ? "Phiên đăng nhập Google đã hết hạn."
          : flow.error,
      youtubeChannelId: flow.youtubeChannelId,
      youtubeChannelTitle: flow.youtubeChannelTitle,
    });
  });

  app.get("/duy-youtube/oauth/callback", async (c) => {
    const stateParam = c.req.query("state") ?? "";
    const code = c.req.query("code") ?? "";
    const oauthError = c.req.query("error") ?? "";

    const flow: OAuthPendingFlow | null = await store.getOAuthFlow(stateParam);
    if (flow?.status !== "pending" || Date.now() > flow.expiresAt) {
      return c.html(
        callbackHtml(
          false,
          "Phiên kết nối không hợp lệ hoặc đã hết hạn",
          "Vui lòng quay lại ứng dụng HT-Group và nhấn Kết nối Google lại.",
        ),
        400,
        { "cache-control": "no-store" },
      );
    }

    if (oauthError) {
      const msg =
        oauthError === "access_denied"
          ? "Bạn đã hủy bước cấp quyền đăng nhập Google."
          : `Google trả về lỗi xác thực (${oauthError}).`;
      await store.updateOAuthFlow({ ...flow, status: "failed", error: msg });
      await store.updateChannel(flow.userId, flow.channelId, { lastError: msg });
      return c.html(callbackHtml(false, "Kết nối Google chưa hoàn tất", msg), 400, {
        "cache-control": "no-store",
      });
    }

    if (!code) {
      const msg = "Google không gửi về mã xác nhận OAuth.";
      await store.updateOAuthFlow({ ...flow, status: "failed", error: msg });
      return c.html(callbackHtml(false, "Thiếu mã xác thực", msg), 400, {
        "cache-control": "no-store",
      });
    }

    try {
      const oauthClient = await store.getOAuthClient(flow.userId);
      if (!oauthClient) {
        throw new DuyChannelError(
          "CONFLICT",
          "OAUTH_CLIENT_MISSING",
          "Cấu hình Google OAuth đã bị xóa trước khi hoàn tất đăng nhập.",
        );
      }
      const token = await ytApi.exchangeAuthCode({
        client: oauthClient,
        code,
        codeVerifier: flow.codeVerifier,
        redirectUri: flow.redirectUri,
        channelId: flow.channelId,
      });
      const ytChannel = await ytApi.getAuthenticatedChannel(token.accessToken);
      const updated = await store.bindConnectedChannel(flow.userId, flow.channelId, {
        youtubeChannelId: ytChannel.channelId,
        youtubeChannelTitle: ytChannel.title,
        token,
      });
      await store.updateOAuthFlow({
        ...flow,
        status: "completed",
        youtubeChannelId: ytChannel.channelId,
        youtubeChannelTitle: ytChannel.title,
      });
      return c.html(
        callbackHtml(
          true,
          `Đã kết nối kênh ${updated.youtubeChannelTitle ?? ytChannel.title}`,
          "Bạn có thể đóng tab trình duyệt này và quay lại cửa sổ HT-Group.",
        ),
        200,
        { "cache-control": "no-store" },
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Không thể hoàn tất kết nối YouTube.";
      await store.updateOAuthFlow({ ...flow, status: "failed", error: detail });
      await bestEffort(
        "record duy oauth failure",
        store.updateChannel(flow.userId, flow.channelId, { lastError: detail }),
      );
      return c.html(callbackHtml(false, "Kết nối kênh YouTube thất bại", detail), 400, {
        "cache-control": "no-store",
      });
    }
  });

  const postAuthed = (
    path: string,
    handler: (c: Context, actor: Actor, body: Record<string, unknown>) => Promise<Response>,
  ) => {
    app.post(path, async (c) => {
      const actor = await requireSignedIn(c);
      if (!actor) return c.json({ error: "Unauthorized" }, 401);
      if (!originAllowedForMutation(c, deps)) {
        return c.json({ error: "Origin không được phép thực hiện thao tác này." }, 403);
      }
      try {
        const body = await readJsonPayload(c);
        return await handler(c, actor, body);
      } catch (error) {
        return mapRouteError(c, error);
      }
    });
  };

  postAuthed("/duy-youtube/api/oauth-client", async (c, actor, body) => {
    const oauth = await store.saveOAuthClient(actor.userId, body.rawJson ?? body);
    return c.json({ oauth });
  });

  postAuthed("/duy-youtube/api/oauth-client/clear", async (c, actor) => {
    await store.deleteOAuthClient(actor.userId);
    return c.json({ ok: true });
  });

  postAuthed("/duy-youtube/api/channels/create", async (c, actor, body) => {
    const channel = await store.startSnapshot(actor.userId, {
      alias: typeof body.alias === "string" ? body.alias : undefined,
      dailyLimit: body.dailyLimit,
      releaseTimes: body.releaseTimes,
      madeForKids: typeof body.madeForKids === "boolean" ? body.madeForKids : undefined,
      audienceConfirmed:
        typeof body.audienceConfirmed === "boolean" ? body.audienceConfirmed : undefined,
      categoryId: typeof body.categoryId === "string" ? body.categoryId : undefined,
      minimumLeadMinutes: body.minimumLeadMinutes,
    });
    return c.json({ channel });
  });

  postAuthed("/duy-youtube/api/channels/connect", async (c, actor, body) => {
    const channelId = typeof body.channelId === "string" ? body.channelId : "";
    const channel: ChannelProfile = await store.requireChannel(actor.userId, channelId);
    const oauthClient = await store.getOAuthClient(actor.userId);
    if (!oauthClient) {
      throw new DuyChannelError(
        "CONFLICT",
        "OAUTH_CLIENT_MISSING",
        "Vui lòng nạp tệp JSON Cấu hình Google trước khi kết nối kênh.",
      );
    }
    const origin = resolvePublicOrigin(
      c,
      deps,
      typeof body.origin === "string" ? body.origin : undefined,
    );
    const { redirectUri } = pickRedirectUri(origin, oauthClient);
    const { codeVerifier, codeChallenge } = createPkcePair();
    const flow = await store.createOAuthFlow(actor.userId, channel.id, redirectUri, codeVerifier);
    const authUrl = buildGoogleAuthUrl({
      client: oauthClient,
      redirectUri,
      state: flow.state,
      codeChallenge,
      forceConsent: true,
    });
    return c.json({ authUrl, state: flow.state, redirectUri });
  });

  postAuthed("/duy-youtube/api/channels/update", async (c, actor, body) => {
    const channelId = typeof body.channelId === "string" ? body.channelId : "";
    const channel = await store.updateChannel(actor.userId, channelId, {
      alias: typeof body.alias === "string" ? body.alias : undefined,
      dailyLimit: body.dailyLimit,
      releaseTimes: body.releaseTimes,
      minimumLeadMinutes: body.minimumLeadMinutes,
      categoryId: typeof body.categoryId === "string" ? body.categoryId : undefined,
      madeForKids: typeof body.madeForKids === "boolean" ? body.madeForKids : undefined,
      audienceConfirmed:
        typeof body.audienceConfirmed === "boolean" ? body.audienceConfirmed : undefined,
    });
    return c.json({ channel });
  });

  postAuthed("/duy-youtube/api/channels/enable", async (c, actor, body) => {
    const channelId = typeof body.channelId === "string" ? body.channelId : "";
    const enabled = Boolean(body.enabled);
    if (enabled) {
      const check = await testChannelConnection(store, ytApi, actor.userId, channelId);
      if (!check.ok) {
        throw new DuyChannelError("CONFLICT", "CONNECTION_CHECK_FAILED", check.message);
      }
    }
    const channel = await store.updateChannel(actor.userId, channelId, { enabled });
    return c.json({ channel });
  });

  postAuthed("/duy-youtube/api/channels/test", async (c, actor, body) => {
    const channelId = typeof body.channelId === "string" ? body.channelId : "";
    const result = await testChannelConnection(store, ytApi, actor.userId, channelId);
    return c.json(result);
  });

  postAuthed("/duy-youtube/api/channels/disconnect", async (c, actor, body) => {
    const channelId = typeof body.channelId === "string" ? body.channelId : "";
    const channel = await store.disconnectChannel(actor.userId, channelId);
    return c.json({ channel });
  });

  postAuthed("/duy-youtube/api/channels/delete", async (c, actor, body) => {
    const channelId = typeof body.channelId === "string" ? body.channelId : "";
    await store.deleteChannel(actor.userId, channelId);
    return c.json({ ok: true });
  });

  postAuthed("/duy-youtube/api/upload", async (c, actor, body) => {
    const channelId = typeof body.channelId === "string" ? body.channelId : "";
    const videoPath = typeof body.videoPath === "string" ? body.videoPath : "";
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) {
      throw new DuyChannelError("BAD_REQUEST", "MISSING_TITLE", "Cần nhập tiêu đề cho video.");
    }
    const receipt = await enqueueAndUploadVideo(store, ytApi, actor.userId, {
      channelId,
      scheduledAt: typeof body.scheduledAt === "string" ? body.scheduledAt : undefined,
      slotId: typeof body.slotId === "string" ? body.slotId : undefined,
      idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
      videoPath,
      thumbnailPath: typeof body.thumbnailPath === "string" ? body.thumbnailPath : undefined,
      videoSha256: typeof body.videoSha256 === "string" ? body.videoSha256 : undefined,
      thumbnailSha256: typeof body.thumbnailSha256 === "string" ? body.thumbnailSha256 : undefined,
      title,
      description: typeof body.description === "string" ? body.description : "",
      tags: Array.isArray(body.tags) ? body.tags.map((item) => String(item)) : [],
      categoryId: typeof body.categoryId === "string" ? body.categoryId : undefined,
      configRevision: typeof body.configRevision === "number" ? body.configRevision : undefined,
    });
    return c.json(receipt);
  });

  postAuthed("/duy-youtube/api/releases/process", async (c, actor) => {
    const summary = await processDueReleasesForUser(store, ytApi, actor.userId);
    return c.json(summary);
  });
}
