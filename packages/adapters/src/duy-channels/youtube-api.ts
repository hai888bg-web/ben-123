import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { bestEffort } from "@rakazo/logging";
import type { ChannelTokenRecord, OAuthClientConfig } from "./types.js";
import {
  DuyChannelError,
  YOUTUBE_ALL_SCOPES,
  YOUTUBE_READ_SCOPES,
  YOUTUBE_REQUIRED_UPLOAD_SCOPE,
} from "./types.js";

const YOUTUBE_API_BASE = "https://www.googleapis.com/youtube/v3";
const YOUTUBE_UPLOAD_BASE = "https://www.googleapis.com/upload/youtube/v3";

export type YoutubeApiErrorKind =
  | "oauth_revoked"
  | "missing_youtube_scope"
  | "no_youtube_channel"
  | "wrong_channel"
  | "transient"
  | "ambiguous_upload"
  | "permanent";

export class YoutubeApiFailure extends Error {
  readonly kind: YoutubeApiErrorKind;
  readonly statusCode: number | null;
  readonly reasonCode: string;

  constructor(
    kind: YoutubeApiErrorKind,
    reasonCode: string,
    message: string,
    statusCode: number | null = null,
  ) {
    super(message);
    this.name = "YoutubeApiFailure";
    this.kind = kind;
    this.reasonCode = reasonCode;
    this.statusCode = statusCode;
  }
}

export type AuthenticatedYoutubeChannel = {
  channelId: string;
  title: string;
};

export type YoutubeVideoSummary = {
  id: string;
  channelId: string | null;
  title: string | null;
  privacyStatus: string | null;
  uploadStatus: string | null;
  processingStatus: string | null;
};

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(48).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

export function buildGoogleAuthUrl(params: {
  client: OAuthClientConfig;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  forceConsent?: boolean;
}): string {
  const url = new URL(params.client.authUri);
  url.searchParams.set("client_id", params.client.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", YOUTUBE_ALL_SCOPES.join(" "));
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("include_granted_scopes", "true");
  if (params.forceConsent !== false) {
    url.searchParams.set("prompt", "consent select_account");
  }
  return url.toString();
}

export function hasRequiredYoutubeScopes(scopeText: string): boolean {
  const scopes = new Set(
    scopeText
      .split(/\s+/)
      .map((item) => item.trim())
      .filter(Boolean),
  );
  if (!scopes.has(YOUTUBE_REQUIRED_UPLOAD_SCOPE)) return false;
  return YOUTUBE_READ_SCOPES.some((item) => scopes.has(item));
}

function extractGoogleErrorReason(payload: unknown): { reason: string; message: string } {
  if (!payload || typeof payload !== "object") return { reason: "", message: "" };
  const record = payload as Record<string, unknown>;
  if (typeof record.error === "string") {
    const desc =
      typeof record.error_description === "string" ? record.error_description : record.error;
    return { reason: record.error, message: desc };
  }
  if (record.error && typeof record.error === "object") {
    const errObj = record.error as Record<string, unknown>;
    const message = typeof errObj.message === "string" ? errObj.message : "";
    const errors = Array.isArray(errObj.errors) ? errObj.errors : [];
    const first = errors[0];
    const reason =
      first &&
      typeof first === "object" &&
      typeof (first as { reason?: unknown }).reason === "string"
        ? (first as { reason: string }).reason
        : "";
    return { reason, message };
  }
  return { reason: "", message: "" };
}

function classifyHttpFailure(status: number, bodyText: string): YoutubeApiFailure {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    parsed = null;
  }
  const { reason, message } = extractGoogleErrorReason(parsed);
  if (reason === "invalid_grant" || status === 401) {
    return new YoutubeApiFailure(
      "oauth_revoked",
      "OAUTH_REVOKED",
      message || "Phiên đăng nhập Google đã hết hạn hoặc bị thu hồi. Vui lòng kết nối lại kênh.",
      status,
    );
  }
  if (status === 403 && /insufficient/i.test(`${reason} ${message}`)) {
    return new YoutubeApiFailure(
      "missing_youtube_scope",
      "MISSING_YOUTUBE_SCOPE",
      "Tài khoản Google chưa cấp đủ quyền tải video và đọc kênh YouTube.",
      status,
    );
  }
  if (status === 408 || status === 429 || status >= 500 || reason === "rateLimitExceeded") {
    return new YoutubeApiFailure(
      "transient",
      `HTTP_${status}`,
      message || `Lỗi tạm thời từ Google API (HTTP ${status}).`,
      status,
    );
  }
  return new YoutubeApiFailure(
    "permanent",
    reason || `HTTP_${status}`,
    message || `Google API từ chối yêu cầu (HTTP ${status}).`,
    status,
  );
}

async function readResponseTextSafely(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    await bestEffort("cancel failed youtube response body", response.body?.cancel());
    throw error;
  }
}

export class YoutubeApiClient {
  private readonly fetchFn: typeof fetch;

  constructor(fetchFn: typeof fetch = globalThis.fetch) {
    this.fetchFn = fetchFn;
  }

  async exchangeAuthCode(params: {
    client: OAuthClientConfig;
    code: string;
    codeVerifier: string;
    redirectUri: string;
    channelId: string;
  }): Promise<ChannelTokenRecord> {
    const body = new URLSearchParams({
      client_id: params.client.clientId,
      client_secret: params.client.clientSecret,
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: params.redirectUri,
      grant_type: "authorization_code",
    });
    const response = await this.fetchFn(params.client.tokenUri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(20_000),
    });
    const raw = await readResponseTextSafely(response);
    if (!response.ok) {
      throw classifyHttpFailure(response.status, raw);
    }
    const tokenJson = JSON.parse(raw) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      token_type?: string;
    };
    const accessToken = tokenJson.access_token?.trim() ?? "";
    const scope = tokenJson.scope?.trim() ?? "";
    if (!accessToken) {
      throw new YoutubeApiFailure(
        "oauth_revoked",
        "EMPTY_ACCESS_TOKEN",
        "Google không trả về mã truy cập hợp lệ.",
        response.status,
      );
    }
    if (!hasRequiredYoutubeScopes(scope)) {
      throw new YoutubeApiFailure(
        "missing_youtube_scope",
        "MISSING_YOUTUBE_SCOPE",
        "Vui lòng tích chọn đủ quyền YouTube khi cấp phép đăng nhập.",
        response.status,
      );
    }
    const expiryDate =
      typeof tokenJson.expires_in === "number" && tokenJson.expires_in > 0
        ? Date.now() + tokenJson.expires_in * 1000
        : null;
    return {
      channelId: params.channelId,
      accessToken,
      refreshToken: tokenJson.refresh_token?.trim() || null,
      expiryDate,
      scope,
      tokenType: tokenJson.token_type?.trim() || "Bearer",
      oauthFingerprint: params.client.fingerprint,
      updatedAt: new Date().toISOString(),
    };
  }

  async refreshToken(params: {
    client: OAuthClientConfig;
    token: ChannelTokenRecord;
  }): Promise<ChannelTokenRecord> {
    if (!params.token.refreshToken) {
      throw new YoutubeApiFailure(
        "oauth_revoked",
        "MISSING_REFRESH_TOKEN",
        "Thiếu mã làm mới đăng nhập. Vui lòng kết nối lại tài khoản Google cho kênh này.",
      );
    }
    const body = new URLSearchParams({
      client_id: params.client.clientId,
      client_secret: params.client.clientSecret,
      refresh_token: params.token.refreshToken,
      grant_type: "refresh_token",
    });
    let response: Response;
    try {
      response = await this.fetchFn(params.client.tokenUri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new YoutubeApiFailure(
        "transient",
        "TOKEN_REFRESH_NETWORK",
        error instanceof Error ? error.message : "Lỗi mạng khi làm mới phiên đăng nhập Google.",
      );
    }
    const raw = await readResponseTextSafely(response);
    if (!response.ok) {
      throw classifyHttpFailure(response.status, raw);
    }
    const refreshed = JSON.parse(raw) as {
      access_token?: string;
      expires_in?: number;
      scope?: string;
      token_type?: string;
    };
    const accessToken = refreshed.access_token?.trim() ?? "";
    if (!accessToken) {
      throw new YoutubeApiFailure(
        "oauth_revoked",
        "EMPTY_REFRESHED_TOKEN",
        "Không nhận được mã truy cập mới từ Google.",
      );
    }
    return {
      ...params.token,
      accessToken,
      expiryDate:
        typeof refreshed.expires_in === "number" && refreshed.expires_in > 0
          ? Date.now() + refreshed.expires_in * 1000
          : params.token.expiryDate,
      scope: refreshed.scope?.trim() || params.token.scope,
      tokenType: refreshed.token_type?.trim() || params.token.tokenType,
      updatedAt: new Date().toISOString(),
    };
  }

  async getAuthenticatedChannel(accessToken: string): Promise<AuthenticatedYoutubeChannel> {
    let response: Response;
    try {
      response = await this.fetchFn(`${YOUTUBE_API_BASE}/channels?part=id,snippet&mine=true`, {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new YoutubeApiFailure(
        "transient",
        "CHANNEL_CHECK_NETWORK",
        error instanceof Error ? error.message : "Lỗi mạng khi kiểm tra kênh YouTube.",
      );
    }
    const raw = await readResponseTextSafely(response);
    if (!response.ok) {
      throw classifyHttpFailure(response.status, raw);
    }
    const data = JSON.parse(raw) as {
      items?: Array<{ id?: string; snippet?: { title?: string } }>;
    };
    const first = data.items?.[0];
    const channelId = first?.id?.trim() ?? "";
    if (!channelId) {
      throw new YoutubeApiFailure(
        "no_youtube_channel",
        "NO_YOUTUBE_CHANNEL",
        "Tài khoản Google vừa đăng nhập chưa có kênh YouTube nào.",
      );
    }
    return {
      channelId,
      title: first?.snippet?.title?.trim() || channelId,
    };
  }

  async resumableUploadUnlistedVideo(params: {
    accessToken: string;
    filePath: string;
    title: string;
    description: string;
    tags: string[];
    categoryId: string;
    madeForKids: boolean;
  }): Promise<{ videoId: string; videoUrl: string }> {
    let fileInfo = null;
    try {
      fileInfo = await stat(params.filePath);
    } catch {
      fileInfo = null;
    }
    if (!fileInfo?.isFile() || fileInfo.size <= 0) {
      throw new DuyChannelError(
        "BAD_REQUEST",
        "INVALID_VIDEO_FILE",
        "Không tìm thấy tệp video hợp lệ để tải lên.",
      );
    }

    const metadata = {
      snippet: {
        title: params.title.slice(0, 100),
        description: params.description.slice(0, 5000),
        tags: params.tags.slice(0, 30),
        categoryId: params.categoryId || "22",
      },
      status: {
        privacyStatus: "unlisted",
        selfDeclaredMadeForKids: params.madeForKids,
      },
    };

    let initResponse: Response;
    try {
      initResponse = await this.fetchFn(
        `${YOUTUBE_UPLOAD_BASE}/videos?uploadType=resumable&part=snippet,status`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${params.accessToken}`,
            "content-type": "application/json; charset=UTF-8",
            "x-upload-content-length": String(fileInfo.size),
            "x-upload-content-type": "video/mp4",
          },
          body: JSON.stringify(metadata),
          signal: AbortSignal.timeout(30_000),
        },
      );
    } catch (error) {
      throw new YoutubeApiFailure(
        "transient",
        "UPLOAD_INIT_NETWORK",
        error instanceof Error ? error.message : "Lỗi mạng khi khởi tạo phiên tải video.",
      );
    }
    const initRaw = await readResponseTextSafely(initResponse);
    if (!initResponse.ok) {
      throw classifyHttpFailure(initResponse.status, initRaw);
    }
    const uploadLocation = initResponse.headers.get("location");
    if (!uploadLocation) {
      throw new YoutubeApiFailure(
        "transient",
        "MISSING_UPLOAD_LOCATION",
        "YouTube không trả về địa chỉ phiên tải lên.",
      );
    }

    const bodyStream =
      fileInfo.size <= 8 * 1024 * 1024
        ? await readFile(params.filePath)
        : (Readable.toWeb(createReadStream(params.filePath)) as unknown as BodyInit);

    let putResponse: Response;
    try {
      putResponse = await this.fetchFn(uploadLocation, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${params.accessToken}`,
          "content-length": String(fileInfo.size),
          "content-type": "video/mp4",
        },
        body: bodyStream,
        ...(bodyStream instanceof Buffer ? {} : { duplex: "half" }),
        signal: AbortSignal.timeout(30 * 60_000),
      } as RequestInit);
    } catch (error) {
      // Once PUT payload transmission began, a disconnect leaves YouTube state uncertain.
      throw new YoutubeApiFailure(
        "ambiguous_upload",
        "AMBIGUOUS_UPLOAD_STOP",
        error instanceof Error
          ? `Kết nối bị ngắt khi đang đẩy dữ liệu video (${error.message}). Dừng để tránh tải trùng.`
          : "Kết nối bị ngắt khi đang đẩy dữ liệu video. Dừng để tránh tải trùng.",
      );
    }
    const putRaw = await readResponseTextSafely(putResponse);
    if (!putResponse.ok) {
      const classified = classifyHttpFailure(putResponse.status, putRaw);
      if (classified.kind === "transient" && putResponse.status >= 500) {
        throw new YoutubeApiFailure(
          "ambiguous_upload",
          "AMBIGUOUS_UPLOAD_STOP",
          `YouTube phản hồi ${putResponse.status} sau khi gửi dữ liệu. Dừng kiểm tra lại để tránh đăng trùng.`,
          putResponse.status,
        );
      }
      throw classified;
    }
    const uploaded = JSON.parse(putRaw) as { id?: string };
    const videoId = uploaded.id?.trim() ?? "";
    if (!videoId) {
      throw new YoutubeApiFailure(
        "ambiguous_upload",
        "MISSING_VIDEO_ID",
        "YouTube không trả về mã video sau khi tải lên.",
      );
    }
    return {
      videoId,
      videoUrl: `https://www.youtube.com/watch?v=${videoId}`,
    };
  }

  async uploadThumbnail(params: {
    accessToken: string;
    videoId: string;
    thumbnailPath: string;
  }): Promise<void> {
    const ext = path.extname(params.thumbnailPath).toLowerCase();
    const contentType = ext === ".png" ? "image/png" : "image/jpeg";
    const imageBytes = await readFile(params.thumbnailPath);
    let response: Response;
    try {
      response = await this.fetchFn(
        `${YOUTUBE_UPLOAD_BASE}/thumbnails/set?videoId=${encodeURIComponent(params.videoId)}&uploadType=media`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${params.accessToken}`,
            "content-type": contentType,
            "content-length": String(imageBytes.byteLength),
          },
          body: imageBytes,
          signal: AbortSignal.timeout(60_000),
        },
      );
    } catch (error) {
      throw new YoutubeApiFailure(
        "transient",
        "THUMBNAIL_NETWORK",
        error instanceof Error ? error.message : "Lỗi mạng khi tải ảnh đại diện.",
      );
    }
    const raw = await readResponseTextSafely(response);
    if (!response.ok) {
      throw classifyHttpFailure(response.status, raw);
    }
  }

  async verifyVideo(params: {
    accessToken: string;
    videoId: string;
  }): Promise<YoutubeVideoSummary | null> {
    let response: Response;
    try {
      response = await this.fetchFn(
        `${YOUTUBE_API_BASE}/videos?part=id,snippet,status,processingDetails&id=${encodeURIComponent(params.videoId)}`,
        {
          headers: { authorization: `Bearer ${params.accessToken}` },
          signal: AbortSignal.timeout(20_000),
        },
      );
    } catch (error) {
      throw new YoutubeApiFailure(
        "transient",
        "VERIFY_VIDEO_NETWORK",
        error instanceof Error ? error.message : "Lỗi mạng khi xác minh trạng thái video.",
      );
    }
    const raw = await readResponseTextSafely(response);
    if (!response.ok) {
      throw classifyHttpFailure(response.status, raw);
    }
    const data = JSON.parse(raw) as {
      items?: Array<{
        id?: string;
        snippet?: { channelId?: string; title?: string };
        status?: { privacyStatus?: string; uploadStatus?: string };
        processingDetails?: { processingStatus?: string };
      }>;
    };
    const item = data.items?.[0];
    if (!item?.id) return null;
    return {
      id: item.id,
      channelId: item.snippet?.channelId?.trim() ?? null,
      title: item.snippet?.title?.trim() ?? null,
      privacyStatus: item.status?.privacyStatus?.trim() ?? null,
      uploadStatus: item.status?.uploadStatus?.trim() ?? null,
      processingStatus: item.processingDetails?.processingStatus?.trim() ?? null,
    };
  }

  async transitionVideoToPublic(params: {
    accessToken: string;
    videoId: string;
    expectedYoutubeChannelId: string;
    madeForKids: boolean;
  }): Promise<YoutubeVideoSummary> {
    const existing = await this.verifyVideo({
      accessToken: params.accessToken,
      videoId: params.videoId,
    });
    if (!existing) {
      throw new YoutubeApiFailure(
        "permanent",
        "VIDEO_NOT_FOUND",
        `Không tìm thấy video ${params.videoId} trên YouTube để chuyển Công khai.`,
      );
    }
    if (
      existing.channelId &&
      params.expectedYoutubeChannelId &&
      existing.channelId !== params.expectedYoutubeChannelId
    ) {
      throw new YoutubeApiFailure(
        "wrong_channel",
        "WRONG_CHANNEL",
        `Video ${params.videoId} thuộc kênh ${existing.channelId}, không khớp kênh ${params.expectedYoutubeChannelId}.`,
      );
    }
    if (existing.uploadStatus === "failed" || existing.uploadStatus === "rejected") {
      throw new YoutubeApiFailure(
        "permanent",
        "UPLOAD_REJECTED",
        `Video ${params.videoId} bị YouTube từ chối (${existing.uploadStatus}).`,
      );
    }
    if (existing.processingStatus === "processing") {
      throw new YoutubeApiFailure(
        "transient",
        "VIDEO_STILL_PROCESSING",
        `Video ${params.videoId} vẫn đang được YouTube xử lý.`,
      );
    }

    let response: Response;
    try {
      response = await this.fetchFn(`${YOUTUBE_API_BASE}/videos?part=status`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${params.accessToken}`,
          "content-type": "application/json; charset=UTF-8",
        },
        body: JSON.stringify({
          id: params.videoId,
          status: {
            privacyStatus: "public",
            selfDeclaredMadeForKids: params.madeForKids,
          },
        }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new YoutubeApiFailure(
        "transient",
        "RELEASE_NETWORK",
        error instanceof Error ? error.message : "Lỗi mạng khi chuyển video sang Công khai.",
      );
    }
    const raw = await readResponseTextSafely(response);
    if (!response.ok) {
      throw classifyHttpFailure(response.status, raw);
    }
    const confirmed = await this.verifyVideo({
      accessToken: params.accessToken,
      videoId: params.videoId,
    });
    if (confirmed?.privacyStatus !== "public") {
      throw new YoutubeApiFailure(
        "transient",
        "PUBLIC_STATUS_NOT_CONFIRMED",
        "Đã gửi lệnh chuyển Công khai nhưng YouTube chưa xác nhận trạng thái hiển thị Công khai.",
      );
    }
    return confirmed;
  }
}
