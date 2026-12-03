import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { retry } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { DuyChannelStore } from "./store.js";
import { vnDateOfIso, vnDateString, vnTimeString } from "./time.js";
import type {
  ChannelProfile,
  ChannelTokenRecord,
  ReleaseQueueItem,
  UploadJobRecord,
} from "./types.js";
import {
  DuyChannelError,
  MAX_TRANSIENT_RETRIES,
  RELEASE_GRACE_MS,
  TRANSIENT_RETRY_DELAY_MS,
} from "./types.js";
import type { YoutubeApiClient } from "./youtube-api.js";
import { YoutubeApiFailure } from "./youtube-api.js";

const logger = getLogger();

export type UploadHandoffInput = {
  channelId: string;
  slotId?: string;
  scheduledAt?: string;
  idempotencyKey?: string;
  handoffId?: string;
  videoPath: string;
  thumbnailPath?: string | null;
  videoSha256?: string;
  thumbnailSha256?: string;
  title: string;
  description?: string;
  tags?: string[];
  categoryId?: string;
  configRevision?: number;
};

export type PublishReceipt = {
  handoffId: string;
  idempotencyKey: string;
  channelId: string;
  youtubeChannelId: string | null;
  slotId: string;
  scheduledAt: string;
  duyStage:
    | "UPLOADED_UNLISTED"
    | "MISSED"
    | "BLOCKED"
    | "AMBIGUOUS_UPLOAD_STOP"
    | "DUPLICATE_VIDEO_STOP";
  duyUpload: {
    status: string;
    videoId: string | null;
    videoUrl: string | null;
    privacy: "unlisted";
    detail: string;
  };
  releaseStatus: "WAITING" | "PUBLISHED" | "MISSED" | "BLOCKED";
  queueItem?: ReleaseQueueItem;
};

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function verifyLocalAsset(
  filePath: string,
  expectedSha256?: string,
  label = "video",
): Promise<void> {
  let info = null;
  try {
    info = await stat(filePath);
  } catch {
    info = null;
  }
  if (!info?.isFile() || info.size <= 0) {
    throw new DuyChannelError(
      "BAD_REQUEST",
      label === "video" ? "MISSING_VIDEO_FILE" : "MISSING_THUMBNAIL_FILE",
      label === "video"
        ? `Không tìm thấy tệp video hợp lệ tại đường dẫn đã khai báo.`
        : `Không tìm thấy tệp ảnh đại diện hợp lệ tại đường dẫn đã khai báo.`,
    );
  }
  if (expectedSha256) {
    const actual = await computeFileSha256(filePath);
    if (actual.toLowerCase() !== expectedSha256.trim().toLowerCase()) {
      throw new DuyChannelError(
        "CONFLICT",
        label === "video" ? "VIDEO_SHA256_MISMATCH" : "THUMBNAIL_SHA256_MISMATCH",
        `Dấu kiểm SHA-256 của ${label === "video" ? "video" : "ảnh đại diện"} không khớp chứng từ kiểm định.`,
      );
    }
  }
}

export async function ensureValidChannelToken(
  store: DuyChannelStore,
  ytApi: YoutubeApiClient,
  userId: string,
  channelId: string,
  nowMs = Date.now(),
): Promise<{ channel: ChannelProfile; token: ChannelTokenRecord }> {
  const channel = await store.requireChannel(userId, channelId);
  const client = await store.getOAuthClient(userId);
  if (!client) {
    throw new DuyChannelError(
      "CONFLICT",
      "OAUTH_CLIENT_MISSING",
      "Chưa cấu hình tệp Google OAuth cho tài khoản này.",
    );
  }
  const token = await store.getToken(userId, channelId);
  if (!token) {
    throw new DuyChannelError(
      "CONFLICT",
      "CHANNEL_TOKEN_MISSING",
      `Kênh "${channel.alias}" chưa được đăng nhập cấp quyền YouTube.`,
    );
  }
  const expiresSoon = token.expiryDate !== null && token.expiryDate - nowMs < 90_000;
  if (!expiresSoon && token.accessToken) {
    return { channel, token };
  }
  try {
    const refreshed = await ytApi.refreshToken({ client, token });
    await store.saveToken(userId, refreshed);
    return { channel, token: refreshed };
  } catch (error) {
    if (error instanceof YoutubeApiFailure && error.kind === "oauth_revoked") {
      await store.updateChannel(userId, channelId, {
        status: "pending",
        enabled: false,
        lastError: error.message,
      });
    }
    throw error;
  }
}

export async function testChannelConnection(
  store: DuyChannelStore,
  ytApi: YoutubeApiClient,
  userId: string,
  channelId: string,
): Promise<{ ok: boolean; channel: ChannelProfile; message: string }> {
  const current = await store.requireChannel(userId, channelId);
  if (current.status !== "connected") {
    return {
      ok: false,
      channel: current,
      message: "Kênh chưa kết nối tài khoản Google.",
    };
  }
  try {
    const { token } = await ensureValidChannelToken(store, ytApi, userId, channelId);
    const verified = await ytApi.getAuthenticatedChannel(token.accessToken);
    if (current.youtubeChannelId && verified.channelId !== current.youtubeChannelId) {
      const updated = await store.updateChannel(userId, channelId, {
        lastError: `Tài khoản đăng nhập hiện tại trỏ sang kênh ${verified.title}, không khớp kênh đã liên kết ban đầu.`,
      });
      return {
        ok: false,
        channel: updated,
        message: updated.lastError ?? "Sai kênh YouTube đã liên kết.",
      };
    }
    const updated = await store.updateChannel(userId, channelId, {
      lastError: null,
    });
    return {
      ok: true,
      channel: updated,
      message: `Kết nối tốt tới kênh "${verified.title}" (${verified.channelId}).`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Không thể kiểm tra kết nối YouTube.";
    const updated = await store.updateChannel(userId, channelId, {
      lastError: message,
    });
    return { ok: false, channel: updated, message };
  }
}

export async function enqueueAndUploadVideo(
  store: DuyChannelStore,
  ytApi: YoutubeApiClient,
  userId: string,
  input: UploadHandoffInput,
  options?: {
    nowMs?: number;
    retryDelayMs?: number;
    signal?: AbortSignal;
  },
): Promise<PublishReceipt> {
  const nowMs = options?.nowMs ?? Date.now();
  const retryDelayMs = options?.retryDelayMs ?? TRANSIENT_RETRY_DELAY_MS;
  const channel = await store.requireChannel(userId, input.channelId);

  if (channel.status !== "connected" || !channel.youtubeChannelId) {
    throw new DuyChannelError(
      "CONFLICT",
      "CHANNEL_NOT_CONNECTED",
      `Kênh "${channel.alias}" chưa kết nối tài khoản YouTube hợp lệ.`,
    );
  }
  if (!channel.enabled) {
    throw new DuyChannelError(
      "CONFLICT",
      "CHANNEL_DISABLED",
      `Kênh "${channel.alias}" đang tắt. Vui lòng bật kênh trước khi xuất bản.`,
    );
  }
  if (!channel.audienceConfirmed) {
    throw new DuyChannelError(
      "CONFLICT",
      "AUDIENCE_NOT_CONFIRMED",
      `Kênh "${channel.alias}" chưa xác nhận đối tượng khán giả.`,
    );
  }
  if (channel.dailyLimit <= 0) {
    throw new DuyChannelError(
      "CONFLICT",
      "DAILY_LIMIT_ZERO",
      `Kênh "${channel.alias}" đang đặt hạn mức 0 video/ngày.`,
    );
  }
  if (typeof input.configRevision === "number" && input.configRevision !== channel.configRevision) {
    throw new DuyChannelError(
      "CONFLICT",
      "CONFIG_REVISION_STALE",
      `Cấu hình kênh "${channel.alias}" đã thay đổi (phiên bản ${channel.configRevision}), không khớp bản ${input.configRevision}.`,
    );
  }

  let slotAt = input.scheduledAt?.trim() ?? "";
  let slotDateVn = slotAt ? vnDateOfIso(slotAt) : null;
  let slotTimeVn = slotAt ? vnTimeString(Date.parse(slotAt)) : "";
  let slotId = input.slotId?.trim() ?? "";

  if (!slotAt) {
    const plan = await store.getProductionPlan(userId, nowMs);
    const openSlot = plan.slots.find((s) => s.channelId === channel.id && s.status === "OPEN");
    if (!openSlot) {
      throw new DuyChannelError(
        "CONFLICT",
        "NO_OPEN_SLOT",
        `Kênh "${channel.alias}" đã hết khung giờ trống hợp lệ cho hôm nay (${plan.date}).`,
      );
    }
    slotAt = openSlot.scheduledAt;
    slotDateVn = openSlot.slotDateVn;
    slotTimeVn = openSlot.slotTimeVn;
    slotId = openSlot.slotId;
  }

  const slotAtMs = Date.parse(slotAt);
  if (!slotDateVn || !Number.isFinite(slotAtMs)) {
    throw new DuyChannelError(
      "BAD_REQUEST",
      "INVALID_SCHEDULED_AT",
      "Thời điểm hẹn đăng (scheduledAt) không hợp lệ.",
    );
  }
  if (!slotId) {
    slotId = `${slotDateVn}:${channel.id}:${slotTimeVn}`;
  }

  const handoffId = input.handoffId?.trim() || `htg-${randomUUID().replaceAll("-", "")}`;
  const idempotencyKey =
    input.idempotencyKey?.trim() ||
    createHash("sha256")
      .update(`${channel.id}|${slotId}|${input.videoSha256 ?? input.videoPath}`)
      .digest("hex");

  // Check duplicate idempotency key or slot occupation before any upload
  const [existingQueue, existingJobs] = await store.withUserLock(userId, async () =>
    Promise.all([store.readReleaseQueue(userId), store.readJobs(userId)]),
  );

  const dupJob = existingJobs.find(
    (job) =>
      job.idempotencyKey === idempotencyKey &&
      (job.status === "UPLOADED_UNLISTED" ||
        job.status === "UPLOADING" ||
        job.status === "AMBIGUOUS_UPLOAD_STOP"),
  );
  if (dupJob) {
    return {
      handoffId: dupJob.handoffId,
      idempotencyKey,
      channelId: channel.id,
      youtubeChannelId: channel.youtubeChannelId,
      slotId: dupJob.slotId,
      scheduledAt: dupJob.slotAt,
      duyStage: "DUPLICATE_VIDEO_STOP",
      duyUpload: {
        status: dupJob.status,
        videoId: dupJob.videoId,
        videoUrl: dupJob.videoUrl,
        privacy: "unlisted",
        detail: `Khóa chống trùng ${idempotencyKey.slice(0, 12)} đã tồn tại (${dupJob.status}). Dừng để không đăng trùng.`,
      },
      releaseStatus: dupJob.status === "UPLOADED_UNLISTED" ? "WAITING" : "BLOCKED",
    };
  }

  const usedDailyCount = existingQueue.filter(
    (item) =>
      item.channelId === channel.id && item.slotDateVn === slotDateVn && item.status !== "BLOCKED",
  ).length;
  if (usedDailyCount >= channel.dailyLimit) {
    throw new DuyChannelError(
      "CONFLICT",
      "DAILY_LIMIT_REACHED",
      `Kênh "${channel.alias}" đã đủ hạn mức ${channel.dailyLimit} video cho ngày ${slotDateVn}.`,
    );
  }

  if (existingQueue.some((item) => item.slotId === slotId && item.status !== "BLOCKED")) {
    throw new DuyChannelError(
      "CONFLICT",
      "SLOT_ALREADY_OCCUPIED",
      `Khung giờ ${slotTimeVn} ngày ${slotDateVn} của kênh "${channel.alias}" đã có video.`,
    );
  }

  // Must upload BEFORE the configured release time
  if (nowMs >= slotAtMs) {
    const actualIso = new Date(nowMs).toISOString();
    const missedReason = `MISSED_PUBLISH_WINDOW: Đã quá giờ hẹn ${slotAt} trước khi kịp tải video Không công khai (thực tế ${actualIso}).`;
    await store.withUserLock(userId, async () => {
      const jobs = await store.readJobs(userId);
      jobs.push({
        handoffId,
        idempotencyKey,
        channelId: channel.id,
        slotId,
        slotAt,
        title: input.title,
        videoPath: input.videoPath,
        thumbnailPath: input.thumbnailPath ?? null,
        status: "MISSED",
        attemptCount: 0,
        nextRetryAt: null,
        videoId: null,
        videoUrl: null,
        reason: "MISSED_PUBLISH_WINDOW",
        detail: missedReason,
        updatedAt: actualIso,
      });
      await store.writeJobs(userId, jobs);
    });
    return {
      handoffId,
      idempotencyKey,
      channelId: channel.id,
      youtubeChannelId: channel.youtubeChannelId,
      slotId,
      scheduledAt: slotAt,
      duyStage: "MISSED",
      duyUpload: {
        status: "MISSED",
        videoId: null,
        videoUrl: null,
        privacy: "unlisted",
        detail: missedReason,
      },
      releaseStatus: "MISSED",
    };
  }

  await verifyLocalAsset(input.videoPath, input.videoSha256, "video");
  if (input.thumbnailPath) {
    await verifyLocalAsset(input.thumbnailPath, input.thumbnailSha256, "thumbnail");
  }

  const recordJob = async (patch: Partial<UploadJobRecord>) => {
    await store.withUserLock(userId, async () => {
      const jobs = await store.readJobs(userId);
      const idx = jobs.findIndex((j) => j.handoffId === handoffId);
      const next: UploadJobRecord = {
        handoffId,
        idempotencyKey,
        channelId: channel.id,
        slotId,
        slotAt,
        title: input.title,
        videoPath: input.videoPath,
        thumbnailPath: input.thumbnailPath ?? null,
        status: "UPLOADING",
        attemptCount: 0,
        nextRetryAt: null,
        videoId: null,
        videoUrl: null,
        reason: null,
        detail: null,
        updatedAt: new Date().toISOString(),
        ...(idx >= 0 ? jobs[idx] : {}),
        ...patch,
      };
      if (idx >= 0) jobs[idx] = next;
      else jobs.push(next);
      await store.writeJobs(userId, jobs);
    });
  };

  await recordJob({
    status: "UPLOADING",
    attemptCount: 1,
    detail: "Đang tải lên YouTube (Không công khai)...",
  });

  let attemptsUsed = 0;
  try {
    const uploaded = await retry(
      async () => {
        attemptsUsed += 1;
        if (attemptsUsed > 1) {
          await recordJob({
            status: "RETRY_WAIT",
            attemptCount: attemptsUsed,
            detail: `Đang thử lại lần ${attemptsUsed}/${MAX_TRANSIENT_RETRIES}.`,
          });
        }
        const { token } = await ensureValidChannelToken(store, ytApi, userId, channel.id, nowMs);
        return ytApi.resumableUploadUnlistedVideo({
          accessToken: token.accessToken,
          filePath: input.videoPath,
          title: input.title,
          description: input.description ?? "",
          tags: input.tags ?? [],
          categoryId: input.categoryId?.trim() || channel.categoryId,
          madeForKids: channel.madeForKids,
        });
      },
      {
        attempts: MAX_TRANSIENT_RETRIES,
        delayMs: () => retryDelayMs,
        retryable: (error) => error instanceof YoutubeApiFailure && error.kind === "transient",
        signal: options?.signal,
      },
    );

    const { token } = await ensureValidChannelToken(store, ytApi, userId, channel.id, nowMs);
    if (input.thumbnailPath) {
      await retry(
        () =>
          ytApi.uploadThumbnail({
            accessToken: token.accessToken,
            videoId: uploaded.videoId,
            thumbnailPath: input.thumbnailPath!,
          }),
        {
          attempts: MAX_TRANSIENT_RETRIES,
          delayMs: () => retryDelayMs,
          retryable: (error) => error instanceof YoutubeApiFailure && error.kind === "transient",
          signal: options?.signal,
        },
      );
    }

    const verified = await ytApi.verifyVideo({
      accessToken: token.accessToken,
      videoId: uploaded.videoId,
    });
    if (!verified || (verified.channelId && verified.channelId !== channel.youtubeChannelId)) {
      throw new YoutubeApiFailure(
        "wrong_channel",
        "WRONG_CHANNEL",
        "Video đã tải không xác minh được trên đúng kênh YouTube cấu hình.",
      );
    }

    const nowIso = new Date().toISOString();
    const queueItem: ReleaseQueueItem = {
      id: `rel-${randomBytes(8).toString("hex")}`,
      handoffId,
      idempotencyKey,
      channelId: channel.id,
      youtubeChannelId: channel.youtubeChannelId,
      videoId: uploaded.videoId,
      videoUrl: uploaded.videoUrl,
      title: input.title.slice(0, 100),
      description: input.description ?? "",
      tags: input.tags ?? [],
      categoryId: input.categoryId?.trim() || channel.categoryId,
      madeForKids: channel.madeForKids,
      videoPath: input.videoPath,
      thumbnailPath: input.thumbnailPath ?? null,
      slotId,
      slotDateVn,
      slotTimeVn,
      slotAt,
      status: "WAITING",
      attemptCount: 0,
      nextRetryAt: null,
      uploadedAt: nowIso,
      publishedAt: null,
      actualAt: null,
      reason: null,
      detail: `Đã tải lên Không công khai (${uploaded.videoId}), chờ chuyển Công khai lúc ${slotTimeVn} ngày ${slotDateVn}.`,
      configRevision: channel.configRevision,
      updatedAt: nowIso,
    };

    await store.withUserLock(userId, async () => {
      const queue = await store.readReleaseQueue(userId);
      queue.push(queueItem);
      await store.writeReleaseQueue(userId, queue);
    });

    await recordJob({
      status: "UPLOADED_UNLISTED",
      attemptCount: attemptsUsed,
      videoId: uploaded.videoId,
      videoUrl: uploaded.videoUrl,
      reason: null,
      detail: queueItem.detail,
    });

    return {
      handoffId,
      idempotencyKey,
      channelId: channel.id,
      youtubeChannelId: channel.youtubeChannelId,
      slotId,
      scheduledAt: slotAt,
      duyStage: "UPLOADED_UNLISTED",
      duyUpload: {
        status: "UPLOADED_UNLISTED",
        videoId: uploaded.videoId,
        videoUrl: uploaded.videoUrl,
        privacy: "unlisted",
        detail: queueItem.detail ?? "Đã tải Không công khai.",
      },
      releaseStatus: "WAITING",
      queueItem,
    };
  } catch (error) {
    const isAmbiguous = error instanceof YoutubeApiFailure && error.kind === "ambiguous_upload";
    const status = isAmbiguous ? "AMBIGUOUS_UPLOAD_STOP" : "BLOCKED";
    const reasonCode =
      error instanceof YoutubeApiFailure
        ? error.reasonCode
        : error instanceof DuyChannelError
          ? error.code
          : "UPLOAD_FAILED";
    const detail = error instanceof Error ? error.message : "Tải video thất bại.";
    await recordJob({
      status,
      attemptCount: attemptsUsed,
      reason: reasonCode,
      detail,
    });
    if (error instanceof YoutubeApiFailure && error.kind === "oauth_revoked") {
      await store.updateChannel(userId, channel.id, {
        status: "pending",
        enabled: false,
        lastError: detail,
      });
    }
    return {
      handoffId,
      idempotencyKey,
      channelId: channel.id,
      youtubeChannelId: channel.youtubeChannelId,
      slotId,
      scheduledAt: slotAt,
      duyStage: status,
      duyUpload: {
        status,
        videoId: null,
        videoUrl: null,
        privacy: "unlisted",
        detail,
      },
      releaseStatus: "BLOCKED",
    };
  }
}

export async function processDueReleasesForUser(
  store: DuyChannelStore,
  ytApi: YoutubeApiClient,
  userId: string,
  options?: { nowMs?: number; retryDelayMs?: number; signal?: AbortSignal },
): Promise<{ published: number; missed: number; blocked: number; waiting: number }> {
  const nowMs = options?.nowMs ?? Date.now();
  const retryDelayMs = options?.retryDelayMs ?? TRANSIENT_RETRY_DELAY_MS;
  const currentVnDate = vnDateString(nowMs);
  const items = await store.readReleaseQueue(userId);
  const updates = new Map<string, ReleaseQueueItem>();
  let published = 0;
  let missed = 0;
  let blocked = 0;
  let waiting = 0;

  for (const item of items) {
    if (item.status !== "WAITING") continue;

    const slotAtMs = Date.parse(item.slotAt);
    if (!Number.isFinite(slotAtMs)) {
      updates.set(item.id, {
        ...item,
        status: "BLOCKED",
        actualAt: new Date(nowMs).toISOString(),
        reason: "INVALID_SLOT_AT",
        detail: "Mốc giờ xuất bản lưu trong hàng đợi không hợp lệ.",
        updatedAt: new Date(nowMs).toISOString(),
      });
      blocked += 1;
      continue;
    }

    if (nowMs < slotAtMs) {
      waiting += 1;
      continue;
    }

    const overdue = nowMs - slotAtMs > RELEASE_GRACE_MS || currentVnDate > item.slotDateVn;
    if (overdue) {
      const actualIso = new Date(nowMs).toISOString();
      updates.set(item.id, {
        ...item,
        status: "MISSED",
        actualAt: actualIso,
        reason: "MISSED_PUBLISH_WINDOW",
        detail: `Quá khung giờ xuất bản (${item.slotAt}), thời điểm kiểm tra ${actualIso}. Không tự ý dời lịch.`,
        updatedAt: actualIso,
      });
      missed += 1;
      continue;
    }

    const channel = await store.getChannel(userId, item.channelId);
    if (channel?.status !== "connected") {
      const actualIso = new Date(nowMs).toISOString();
      updates.set(item.id, {
        ...item,
        status: "BLOCKED",
        actualAt: actualIso,
        reason: "CHANNEL_DISCONNECTED",
        detail: "Kênh không còn kết nối YouTube tại thời điểm mở Công khai.",
        updatedAt: actualIso,
      });
      blocked += 1;
      continue;
    }

    let attemptsUsed = item.attemptCount;
    try {
      await retry(
        async () => {
          attemptsUsed += 1;
          const attemptNow = options?.nowMs ?? Date.now();
          if (attemptNow - slotAtMs > RELEASE_GRACE_MS) {
            throw new YoutubeApiFailure(
              "permanent",
              "MISSED_PUBLISH_WINDOW",
              "Hết cửa sổ ân hạn 15 phút khi đang thử lại chuyển Công khai.",
            );
          }
          const { token } = await ensureValidChannelToken(
            store,
            ytApi,
            userId,
            item.channelId,
            attemptNow,
          );
          await ytApi.transitionVideoToPublic({
            accessToken: token.accessToken,
            videoId: item.videoId,
            expectedYoutubeChannelId: item.youtubeChannelId,
            madeForKids: channel.madeForKids,
          });
        },
        {
          attempts: MAX_TRANSIENT_RETRIES,
          delayMs: () => retryDelayMs,
          retryable: (error) => error instanceof YoutubeApiFailure && error.kind === "transient",
          signal: options?.signal,
        },
      );
      const doneIso = new Date(options?.nowMs ?? Date.now()).toISOString();
      updates.set(item.id, {
        ...item,
        status: "PUBLISHED",
        attemptCount: attemptsUsed,
        publishedAt: doneIso,
        actualAt: doneIso,
        reason: null,
        detail: `Đã mở Công khai thành công trên kênh "${channel.alias}" lúc ${doneIso}.`,
        updatedAt: doneIso,
      });
      published += 1;
    } catch (error) {
      const failIso = new Date(options?.nowMs ?? Date.now()).toISOString();
      const reasonCode =
        error instanceof YoutubeApiFailure
          ? error.reasonCode
          : error instanceof DuyChannelError
            ? error.code
            : "RELEASE_FAILED";
      const detail = error instanceof Error ? error.message : "Chuyển Công khai thất bại.";
      if (reasonCode === "MISSED_PUBLISH_WINDOW") {
        updates.set(item.id, {
          ...item,
          status: "MISSED",
          attemptCount: attemptsUsed,
          actualAt: failIso,
          reason: "MISSED_PUBLISH_WINDOW",
          detail,
          updatedAt: failIso,
        });
        missed += 1;
      } else {
        updates.set(item.id, {
          ...item,
          status: "BLOCKED",
          attemptCount: attemptsUsed,
          actualAt: failIso,
          reason: reasonCode,
          detail,
          updatedAt: failIso,
        });
        blocked += 1;
      }
    }
  }

  if (updates.size > 0) {
    await store.withUserLock(userId, async () => {
      const latest = await store.readReleaseQueue(userId);
      const merged = latest.map((entry) => updates.get(entry.id) ?? entry);
      await store.writeReleaseQueue(userId, merged);
    });
  }
  return { published, missed, blocked, waiting };
}

export async function processAllUsersDueReleases(
  store: DuyChannelStore,
  ytApi: YoutubeApiClient,
  options?: { nowMs?: number; retryDelayMs?: number; signal?: AbortSignal },
): Promise<void> {
  const userIds = await store.listKnownUserIds();
  for (const userId of userIds) {
    if (options?.signal?.aborted) return;
    try {
      await processDueReleasesForUser(store, ytApi, userId, options);
    } catch (error) {
      logger.warn("duy release worker user sweep failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
