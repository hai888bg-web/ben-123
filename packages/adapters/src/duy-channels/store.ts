import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { bestEffort } from "@rakazo/logging";
import {
  normalizeDailyLimit,
  normalizeLeadMinutes,
  normalizeReleaseTimes,
  vnDateString,
  vnIsoForSlot,
} from "./time.js";
import type {
  ChannelProfile,
  ChannelTokenRecord,
  OAuthClientConfig,
  OAuthPendingFlow,
  ProductionPlan,
  ProductionPlanSlot,
  PublicOAuthClientStatus,
  ReleaseQueueItem,
  RemovalBlocker,
  UploadJobRecord,
} from "./types.js";
import {
  DEFAULT_MINIMUM_LEAD_MINUTES,
  DUY_TIMEZONE,
  DuyChannelError,
  VN_UTC_OFFSET_MS,
} from "./types.js";

const CHANNEL_ID_RE = /^yt-[0-9a-f]{16}$/;
const FLOW_TTL_MS = 10 * 60_000;
const GOOGLE_AUTH_URI = "https://accounts.google.com/o/oauth2/auth";
const GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token";

type ChannelsFile = {
  version: 1;
  userId: string;
  channels: ChannelProfile[];
};

type ReleaseQueueFile = {
  version: 1;
  userId: string;
  items: ReleaseQueueItem[];
};

type JobsFile = {
  version: 1;
  userId: string;
  jobs: UploadJobRecord[];
};

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

async function readJsonOrDefault<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (error) {
    if (isEnoent(error)) return fallback;
    throw error;
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(tempPath, 0o600);
  try {
    await rename(tempPath, filePath);
  } catch (error) {
    await bestEffort("remove temp duy-channels json", rm(tempPath, { force: true }));
    throw error;
  }
}

export function maskClientId(clientId: string): string {
  const trimmed = clientId.trim();
  if (trimmed.length <= 16) return `${trimmed.slice(0, 4)}***`;
  return `${trimmed.slice(0, 10)}...${trimmed.slice(-10)}`;
}

export function parseGoogleOAuthClientJson(rawInput: unknown): OAuthClientConfig {
  let parsed: unknown = rawInput;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (!trimmed) {
      throw new DuyChannelError(
        "BAD_REQUEST",
        "EMPTY_OAUTH_JSON",
        "Vui lòng dán hoặc tải lên nội dung tệp JSON cấu hình Google OAuth.",
      );
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new DuyChannelError(
        "BAD_REQUEST",
        "INVALID_OAUTH_JSON",
        "Nội dung JSON không hợp lệ. Vui lòng kiểm tra lại tệp tải xuống từ Google Cloud Console.",
      );
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DuyChannelError(
      "BAD_REQUEST",
      "INVALID_OAUTH_SHAPE",
      "Cấu trúc JSON OAuth không hợp lệ.",
    );
  }
  const obj = parsed as Record<string, unknown>;
  let clientType: "web" | "installed" | null = null;
  let block: Record<string, unknown> | null = null;
  if (obj.installed && typeof obj.installed === "object" && !Array.isArray(obj.installed)) {
    clientType = "installed";
    block = obj.installed as Record<string, unknown>;
  } else if (obj.web && typeof obj.web === "object" && !Array.isArray(obj.web)) {
    clientType = "web";
    block = obj.web as Record<string, unknown>;
  }
  if (!clientType || !block) {
    throw new DuyChannelError(
      "BAD_REQUEST",
      "UNSUPPORTED_OAUTH_TYPE",
      'Tệp JSON phải chứa mục "installed" (Desktop app) hoặc "web" (Web application) từ Google Cloud.',
    );
  }
  const clientId = typeof block.client_id === "string" ? block.client_id.trim() : "";
  const clientSecret = typeof block.client_secret === "string" ? block.client_secret.trim() : "";
  const authUri =
    typeof block.auth_uri === "string" && block.auth_uri.trim()
      ? block.auth_uri.trim()
      : GOOGLE_AUTH_URI;
  const tokenUri =
    typeof block.token_uri === "string" && block.token_uri.trim()
      ? block.token_uri.trim()
      : GOOGLE_TOKEN_URI;
  const redirectUris = Array.isArray(block.redirect_uris)
    ? block.redirect_uris.filter(
        (item): item is string => typeof item === "string" && item.trim() !== "",
      )
    : [];

  if (!clientId || !clientSecret) {
    throw new DuyChannelError(
      "BAD_REQUEST",
      "MISSING_CLIENT_CREDENTIALS",
      "Tệp OAuth JSON bị thiếu client_id hoặc client_secret.",
    );
  }
  const fingerprint = sha256Hex(`${clientType}:${clientId}:${clientSecret}`).slice(0, 16);
  return {
    clientType,
    clientId,
    clientSecret,
    authUri,
    tokenUri,
    redirectUris,
    fingerprint,
    updatedAt: new Date().toISOString(),
  };
}

export class DuyChannelStore {
  readonly rootDir: string;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(dataDir: string) {
    this.rootDir = path.join(dataDir, "duy-channels");
  }

  private assertUserId(userId: string): string {
    const trimmed = userId.trim();
    if (!trimmed || trimmed.length > 200) {
      throw new DuyChannelError(
        "FORBIDDEN",
        "INVALID_USER",
        "Không xác định được tài khoản người dùng.",
      );
    }
    return trimmed;
  }

  private assertChannelId(channelId: string): string {
    const trimmed = channelId.trim();
    if (!CHANNEL_ID_RE.test(trimmed)) {
      throw new DuyChannelError("BAD_REQUEST", "INVALID_CHANNEL_ID", "Mã kênh không hợp lệ.");
    }
    return trimmed;
  }

  userDir(userId: string): string {
    return path.join(this.rootDir, sha256Hex(this.assertUserId(userId)));
  }

  private channelsFile(userId: string): string {
    return path.join(this.userDir(userId), "channels.json");
  }

  private oauthClientFile(userId: string): string {
    return path.join(this.userDir(userId), "oauth_client.json");
  }

  private tokenFile(userId: string, channelId: string): string {
    return path.join(this.userDir(userId), "tokens", `${this.assertChannelId(channelId)}.json`);
  }

  private releaseQueueFile(userId: string): string {
    return path.join(this.userDir(userId), "release_queue.json");
  }

  private jobsFile(userId: string): string {
    return path.join(this.userDir(userId), "jobs.json");
  }

  private flowFile(state: string): string {
    return path.join(this.rootDir, "_oauth_flows", `${sha256Hex(state)}.json`);
  }

  async withUserLock<T>(userId: string, work: () => Promise<T>): Promise<T> {
    const key = sha256Hex(this.assertUserId(userId));
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.then(work, work);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(key, tail);
    try {
      return await next;
    } finally {
      if (this.locks.get(key) === tail) {
        this.locks.delete(key);
      }
    }
  }

  async listKnownUserIds(): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(this.rootDir);
    } catch (error) {
      if (isEnoent(error)) return [];
      throw error;
    }
    const userIds: string[] = [];
    for (const entry of entries) {
      if (!/^[0-9a-f]{64}$/.test(entry)) continue;
      const channelsPath = path.join(this.rootDir, entry, "channels.json");
      const file = await readJsonOrDefault<Partial<ChannelsFile> | null>(channelsPath, null);
      if (file && typeof file.userId === "string" && file.userId.trim()) {
        userIds.push(file.userId);
      }
    }
    return userIds;
  }

  async getOAuthClient(userId: string): Promise<OAuthClientConfig | null> {
    const cfg = await readJsonOrDefault<OAuthClientConfig | null>(
      this.oauthClientFile(userId),
      null,
    );
    if (!cfg?.clientId || !cfg.clientSecret) return null;
    return cfg;
  }

  async getOAuthClientStatus(userId: string): Promise<PublicOAuthClientStatus> {
    const cfg = await this.getOAuthClient(userId);
    if (!cfg) {
      return {
        configured: false,
        clientType: null,
        clientIdPreview: null,
        redirectUris: [],
        updatedAt: null,
      };
    }
    return {
      configured: true,
      clientType: cfg.clientType,
      clientIdPreview: maskClientId(cfg.clientId),
      redirectUris: cfg.redirectUris,
      updatedAt: cfg.updatedAt,
    };
  }

  async saveOAuthClient(userId: string, rawJson: unknown): Promise<PublicOAuthClientStatus> {
    const parsed = parseGoogleOAuthClientJson(rawJson);
    await this.withUserLock(userId, async () => {
      await writeJsonAtomic(this.oauthClientFile(userId), parsed);
    });
    return {
      configured: true,
      clientType: parsed.clientType,
      clientIdPreview: maskClientId(parsed.clientId),
      redirectUris: parsed.redirectUris,
      updatedAt: parsed.updatedAt,
    };
  }

  async deleteOAuthClient(userId: string): Promise<void> {
    await this.withUserLock(userId, async () => {
      await rm(this.oauthClientFile(userId), { force: true });
    });
  }

  private async readChannelsUnlocked(userId: string): Promise<ChannelsFile> {
    const file = await readJsonOrDefault<Partial<ChannelsFile>>(this.channelsFile(userId), {});
    return {
      version: 1,
      userId: this.assertUserId(userId),
      channels: Array.isArray(file.channels) ? file.channels : [],
    };
  }

  async listChannels(userId: string): Promise<ChannelProfile[]> {
    const file = await this.readChannelsUnlocked(userId);
    return file.channels;
  }

  async getChannel(userId: string, channelId: string): Promise<ChannelProfile | null> {
    const id = this.assertChannelId(channelId);
    const channels = await this.listChannels(userId);
    return channels.find((item) => item.id === id) ?? null;
  }

  async requireChannel(userId: string, channelId: string): Promise<ChannelProfile> {
    const found = await this.getChannel(userId, channelId);
    if (!found) {
      throw new DuyChannelError(
        "NOT_FOUND",
        "CHANNEL_NOT_FOUND",
        "Không tìm thấy kênh YouTube này.",
      );
    }
    return found;
  }

  async startSnapshot(
    userId: string,
    input?: {
      alias?: string;
      dailyLimit?: unknown;
      releaseTimes?: unknown;
      madeForKids?: boolean;
      audienceConfirmed?: boolean;
      categoryId?: string;
      minimumLeadMinutes?: unknown;
    },
  ): Promise<ChannelProfile> {
    return this.withUserLock(userId, async () => {
      const file = await this.readChannelsUnlocked(userId);
      const id = `yt-${randomBytes(8).toString("hex")}`;
      const defaultAlias = `Kênh ${file.channels.length + 1}`;
      const alias =
        typeof input?.alias === "string" && input.alias.trim()
          ? input.alias.trim().slice(0, 80)
          : defaultAlias;
      const dailyLimit =
        input?.dailyLimit !== undefined ? normalizeDailyLimit(input.dailyLimit) : 1;
      const releaseTimes =
        input?.releaseTimes !== undefined ? normalizeReleaseTimes(input.releaseTimes) : ["18:00"];
      const minimumLeadMinutes = normalizeLeadMinutes(
        input?.minimumLeadMinutes,
        DEFAULT_MINIMUM_LEAD_MINUTES,
      );
      const categoryId =
        typeof input?.categoryId === "string" && /^\d{1,3}$/.test(input.categoryId.trim())
          ? input.categoryId.trim()
          : "22";
      const madeForKids = Boolean(input?.madeForKids);
      const audienceConfirmed = Boolean(input?.audienceConfirmed);
      const nowIso = new Date().toISOString();
      const created: ChannelProfile = {
        id,
        alias,
        status: "pending",
        enabled: false,
        privacy: "unlisted",
        dailyLimit,
        releaseTimes,
        timezone: DUY_TIMEZONE,
        madeForKids,
        audienceConfirmed,
        categoryId,
        minimumLeadMinutes,
        configRevision: 1,
        youtubeChannelId: null,
        youtubeChannelTitle: null,
        verifiedAt: null,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      file.channels.push(created);
      await writeJsonAtomic(this.channelsFile(userId), file);
      return created;
    });
  }

  async updateChannel(
    userId: string,
    channelId: string,
    patch: {
      alias?: string;
      dailyLimit?: unknown;
      releaseTimes?: unknown;
      madeForKids?: boolean;
      audienceConfirmed?: boolean;
      categoryId?: string;
      minimumLeadMinutes?: unknown;
      lastError?: string | null;
      enabled?: boolean;
      status?: "pending" | "connected";
    },
  ): Promise<ChannelProfile> {
    const id = this.assertChannelId(channelId);
    return this.withUserLock(userId, async () => {
      const file = await this.readChannelsUnlocked(userId);
      const index = file.channels.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new DuyChannelError(
          "NOT_FOUND",
          "CHANNEL_NOT_FOUND",
          "Không tìm thấy kênh YouTube này.",
        );
      }
      const prev = file.channels[index]!;
      const nextAlias =
        patch.alias !== undefined ? patch.alias.trim().slice(0, 80) || prev.alias : prev.alias;
      const nextDailyLimit =
        patch.dailyLimit !== undefined ? normalizeDailyLimit(patch.dailyLimit) : prev.dailyLimit;
      const nextReleaseTimes =
        patch.releaseTimes !== undefined
          ? normalizeReleaseTimes(patch.releaseTimes)
          : prev.releaseTimes;
      const nextLeadMinutes =
        patch.minimumLeadMinutes !== undefined
          ? normalizeLeadMinutes(patch.minimumLeadMinutes, prev.minimumLeadMinutes)
          : prev.minimumLeadMinutes;
      const nextCategoryId =
        patch.categoryId !== undefined && /^\d{1,3}$/.test(patch.categoryId.trim())
          ? patch.categoryId.trim()
          : prev.categoryId;
      const nextMadeForKids =
        patch.madeForKids !== undefined ? Boolean(patch.madeForKids) : prev.madeForKids;
      const nextAudienceConfirmed =
        patch.audienceConfirmed !== undefined
          ? Boolean(patch.audienceConfirmed)
          : prev.audienceConfirmed;
      const nextStatus = patch.status ?? prev.status;
      const nextEnabled =
        patch.enabled !== undefined
          ? patch.enabled
          : !nextAudienceConfirmed || nextStatus !== "connected"
            ? false
            : prev.enabled;
      if (nextEnabled && nextStatus !== "connected") {
        throw new DuyChannelError(
          "CONFLICT",
          "CHANNEL_NOT_CONNECTED",
          "Cần kết nối tài khoản Google YouTube cho kênh này trước khi bật.",
        );
      }
      if (nextEnabled && !nextAudienceConfirmed) {
        throw new DuyChannelError(
          "CONFLICT",
          "AUDIENCE_NOT_CONFIRMED",
          "Cần xác nhận đối tượng khán giả (Dành cho trẻ em / Không dành cho trẻ em) trước khi bật kênh.",
        );
      }
      const nextLastError = patch.lastError !== undefined ? patch.lastError : prev.lastError;
      const updated: ChannelProfile = {
        ...prev,
        alias: nextAlias,
        dailyLimit: nextDailyLimit,
        releaseTimes: nextReleaseTimes,
        minimumLeadMinutes: nextLeadMinutes,
        categoryId: nextCategoryId,
        madeForKids: nextMadeForKids,
        audienceConfirmed: nextAudienceConfirmed,
        status: nextStatus,
        enabled: nextEnabled,
        lastError: nextLastError,
        configRevision: prev.configRevision + 1,
        updatedAt: new Date().toISOString(),
      };
      file.channels[index] = updated;
      await writeJsonAtomic(this.channelsFile(userId), file);
      return updated;
    });
  }

  async bindConnectedChannel(
    userId: string,
    channelId: string,
    info: {
      youtubeChannelId: string;
      youtubeChannelTitle: string;
      token: ChannelTokenRecord;
    },
  ): Promise<ChannelProfile> {
    const id = this.assertChannelId(channelId);
    return this.withUserLock(userId, async () => {
      const file = await this.readChannelsUnlocked(userId);
      const index = file.channels.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new DuyChannelError(
          "NOT_FOUND",
          "CHANNEL_NOT_FOUND",
          "Không tìm thấy hồ sơ kênh để gắn kết nối.",
        );
      }
      const duplicate = file.channels.find(
        (item) =>
          item.id !== id &&
          item.status === "connected" &&
          item.youtubeChannelId === info.youtubeChannelId,
      );
      if (duplicate) {
        throw new DuyChannelError(
          "CONFLICT",
          "DUPLICATE_YOUTUBE_CHANNEL",
          `Kênh YouTube "${info.youtubeChannelTitle}" đã được kết nối trong hồ sơ "${duplicate.alias}".`,
        );
      }
      const prev = file.channels[index]!;
      const nowIso = new Date().toISOString();
      const updated: ChannelProfile = {
        ...prev,
        alias:
          prev.alias.startsWith("Kênh ") && info.youtubeChannelTitle.trim()
            ? info.youtubeChannelTitle.trim().slice(0, 80)
            : prev.alias,
        status: "connected",
        youtubeChannelId: info.youtubeChannelId,
        youtubeChannelTitle: info.youtubeChannelTitle,
        verifiedAt: nowIso,
        lastError: null,
        configRevision: prev.configRevision + 1,
        updatedAt: nowIso,
      };
      await writeJsonAtomic(this.tokenFile(userId, id), info.token);
      file.channels[index] = updated;
      await writeJsonAtomic(this.channelsFile(userId), file);
      return updated;
    });
  }

  async getToken(userId: string, channelId: string): Promise<ChannelTokenRecord | null> {
    return readJsonOrDefault<ChannelTokenRecord | null>(this.tokenFile(userId, channelId), null);
  }

  async saveToken(userId: string, token: ChannelTokenRecord): Promise<void> {
    await this.withUserLock(userId, async () => {
      await writeJsonAtomic(this.tokenFile(userId, token.channelId), token);
    });
  }

  async readReleaseQueue(userId: string): Promise<ReleaseQueueItem[]> {
    const file = await readJsonOrDefault<Partial<ReleaseQueueFile>>(
      this.releaseQueueFile(userId),
      {},
    );
    return Array.isArray(file.items) ? file.items : [];
  }

  async writeReleaseQueue(userId: string, items: ReleaseQueueItem[]): Promise<void> {
    await writeJsonAtomic(this.releaseQueueFile(userId), {
      version: 1,
      userId: this.assertUserId(userId),
      items,
    } satisfies ReleaseQueueFile);
  }

  async readJobs(userId: string): Promise<UploadJobRecord[]> {
    const file = await readJsonOrDefault<Partial<JobsFile>>(this.jobsFile(userId), {});
    return Array.isArray(file.jobs) ? file.jobs : [];
  }

  async writeJobs(userId: string, jobs: UploadJobRecord[]): Promise<void> {
    await writeJsonAtomic(this.jobsFile(userId), {
      version: 1,
      userId: this.assertUserId(userId),
      jobs,
    } satisfies JobsFile);
  }

  async removalBlocker(userId: string, channelId: string): Promise<RemovalBlocker> {
    const id = this.assertChannelId(channelId);
    const [queue, jobs] = await Promise.all([this.readReleaseQueue(userId), this.readJobs(userId)]);
    const waitingCount = queue.filter(
      (item) => item.channelId === id && item.status === "WAITING",
    ).length;
    const uploadingCount = jobs.filter(
      (job) =>
        job.channelId === id &&
        (job.status === "READY_FOR_PUBLISH" ||
          job.status === "UPLOADING" ||
          job.status === "RETRY_WAIT"),
    ).length;
    const reasons: string[] = [];
    if (waitingCount > 0) {
      reasons.push(`Còn ${waitingCount} video đang chờ chuyển Công khai trong hàng đợi.`);
    }
    if (uploadingCount > 0) {
      reasons.push(`Còn ${uploadingCount} tác vụ đang tải lên cho kênh này.`);
    }
    return {
      blocked: reasons.length > 0,
      reasons,
      waitingCount,
      uploadingCount,
    };
  }

  async disconnectChannel(userId: string, channelId: string): Promise<ChannelProfile> {
    const id = this.assertChannelId(channelId);
    return this.withUserLock(userId, async () => {
      const blocker = await this.removalBlocker(userId, id);
      if (blocker.blocked) {
        throw new DuyChannelError("CONFLICT", "CHANNEL_IN_USE", blocker.reasons.join(" "));
      }
      const file = await this.readChannelsUnlocked(userId);
      const index = file.channels.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new DuyChannelError(
          "NOT_FOUND",
          "CHANNEL_NOT_FOUND",
          "Không tìm thấy kênh YouTube này.",
        );
      }
      await rm(this.tokenFile(userId, id), { force: true });
      const prev = file.channels[index]!;
      const updated: ChannelProfile = {
        ...prev,
        status: "pending",
        enabled: false,
        youtubeChannelId: null,
        youtubeChannelTitle: null,
        verifiedAt: null,
        lastError: null,
        configRevision: prev.configRevision + 1,
        updatedAt: new Date().toISOString(),
      };
      file.channels[index] = updated;
      await writeJsonAtomic(this.channelsFile(userId), file);
      return updated;
    });
  }

  async deleteChannel(userId: string, channelId: string): Promise<void> {
    const id = this.assertChannelId(channelId);
    await this.withUserLock(userId, async () => {
      const blocker = await this.removalBlocker(userId, id);
      if (blocker.blocked) {
        throw new DuyChannelError("CONFLICT", "CHANNEL_IN_USE", blocker.reasons.join(" "));
      }
      const file = await this.readChannelsUnlocked(userId);
      const next = file.channels.filter((item) => item.id !== id);
      if (next.length === file.channels.length) {
        throw new DuyChannelError(
          "NOT_FOUND",
          "CHANNEL_NOT_FOUND",
          "Không tìm thấy kênh YouTube này.",
        );
      }
      await rm(this.tokenFile(userId, id), { force: true });
      file.channels = next;
      await writeJsonAtomic(this.channelsFile(userId), file);
    });
  }

  async createOAuthFlow(
    userId: string,
    channelId: string,
    redirectUri: string,
    codeVerifier: string,
  ): Promise<OAuthPendingFlow> {
    const now = Date.now();
    const flow: OAuthPendingFlow = {
      state: randomBytes(24).toString("base64url"),
      userId: this.assertUserId(userId),
      channelId: this.assertChannelId(channelId),
      redirectUri,
      codeVerifier,
      createdAt: now,
      expiresAt: now + FLOW_TTL_MS,
      status: "pending",
    };
    await writeJsonAtomic(this.flowFile(flow.state), flow);
    return flow;
  }

  async getOAuthFlow(state: string): Promise<OAuthPendingFlow | null> {
    if (!state || state.length > 200) return null;
    return readJsonOrDefault<OAuthPendingFlow | null>(this.flowFile(state), null);
  }

  async updateOAuthFlow(flow: OAuthPendingFlow): Promise<void> {
    await writeJsonAtomic(this.flowFile(flow.state), flow);
  }

  async getProductionPlan(userId: string, nowMs = Date.now()): Promise<ProductionPlan> {
    const dateVn = vnDateString(nowMs);
    const [channels, releaseQueue] = await Promise.all([
      this.listChannels(userId),
      this.readReleaseQueue(userId),
    ]);
    const queueBySlot = new Map<string, ReleaseQueueItem>();
    for (const item of releaseQueue) {
      if (item.slotDateVn === dateVn) {
        queueBySlot.set(item.slotId, item);
      }
    }
    const slots: ProductionPlanSlot[] = [];
    let enabledChannels = 0;
    let totalVideosPerDay = 0;

    for (const channel of channels) {
      if (channel.enabled && channel.status === "connected" && channel.audienceConfirmed) {
        enabledChannels += 1;
      } else {
        continue;
      }
      if (!channel.youtubeChannelId || channel.dailyLimit <= 0) continue;
      const times = channel.releaseTimes.slice(0, channel.dailyLimit);
      totalVideosPerDay += times.length;
      for (const timeVn of times) {
        const { iso, ms } = vnIsoForSlot(dateVn, timeVn);
        const uploadCompleteByMs = ms - channel.minimumLeadMinutes * 60_000;
        const uploadCompleteBy = `${new Date(uploadCompleteByMs + VN_UTC_OFFSET_MS).toISOString().slice(0, 19)}+07:00`;
        const slotId = `${dateVn}:${channel.id}:${timeVn}`;
        const existing = queueBySlot.get(slotId);
        let status: ProductionPlanSlot["status"] = "OPEN";
        let eligible = nowMs <= ms && nowMs <= uploadCompleteByMs;
        let reason: string | null = null;
        if (existing) {
          if (existing.status === "WAITING") status = "UPLOADED_UNLISTED";
          else status = existing.status;
          eligible = false;
          reason = existing.reason;
        } else if (nowMs > ms) {
          status = "TOO_LATE";
          eligible = false;
          reason = `Đã qua giờ hẹn ${timeVn} hôm nay.`;
        } else if (nowMs > uploadCompleteByMs) {
          status = "OPEN";
          eligible = true;
          reason = `Cận giờ hẹn (dưới ${channel.minimumLeadMinutes} phút trước ${timeVn}), vẫn nhận nếu tải kịp trước giờ hẹn.`;
        }
        slots.push({
          slotId,
          channelId: channel.id,
          alias: channel.alias,
          youtubeChannelId: channel.youtubeChannelId,
          youtubeChannelTitle: channel.youtubeChannelTitle,
          slotDateVn: dateVn,
          slotTimeVn: timeVn,
          scheduledAt: iso,
          uploadCompleteBy,
          eligible,
          status,
          videoId: existing?.videoId ?? null,
          videoUrl: existing?.videoUrl ?? null,
          reason,
        });
      }
    }
    slots.sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
    return {
      date: dateVn,
      timezone: DUY_TIMEZONE,
      generatedAt: new Date(nowMs).toISOString(),
      totalChannels: channels.length,
      enabledChannels,
      totalVideosPerDay,
      slots,
    };
  }
}
