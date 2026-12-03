import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type {
  Actor,
  AdminTelemetryEmployeeDetailInput,
  AdminTelemetryEmployeeDetailOutput,
  AdminTelemetryOverviewOutput,
  ChannelPlatform,
  EmployeeVideoCompleteInput,
  EmployeeVideoStartInput,
  LicenseStatus,
  VideoProductionLogDto,
  VideoProductionStatus,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { isUniqueViolation, JsonObject, readJsonColumn, runAsSystem } from "@rakazo/db";
import { resolveAdminOrganizationId } from "./admin-employees.js";
import { resolveHtgBridgeRoot } from "./htg-paths.js";
import { computePresenceStatus } from "./presence.js";
import { startOfUtcDay } from "./token-quota-guard.js";

/**
 * TELEMETRY & VIDEO PRODUCTION REPORTING SERVICE.
 *
 * Liên kết Database:
 * - `video_production_logs`: Lưu sản lượng video, thể loại (`genre`), kênh, thời gian hoàn thành, token & chi phí.
 * - `usage_records`: Nguồn dữ liệu gốc (source of truth) về lượng Token và chi phí USD thực tế của từng LLM call.
 * - `employee_licenses`: Lấy trạng thái Online/Offline (`lastHeartbeatAt`) và License của nhân viên.
 * - `content_channels` & `channel_assignments`: Xác minh quyền kênh và gom nhóm thống kê theo kênh.
 * - `system_error_logs`: Đếm số lỗi chưa xử lý trong ngày cho Admin Dashboard Overview.
 */

const DAY_MS = 86_400_000;
// Match the device gateway's three 25-second heartbeat intervals.
const DEVICE_STALE_AFTER_MS = 75_000;

type DbVideoStatus = "IN_PROGRESS" | "WAITING_REVIEW" | "COMPLETED" | "PUBLISHED" | "FAILED";

function toVideoStatus(raw: string): VideoProductionStatus {
  const normalized = raw.toLowerCase();
  if (
    normalized === "in_progress" ||
    normalized === "waiting_review" ||
    normalized === "completed" ||
    normalized === "published" ||
    normalized === "failed"
  ) {
    return normalized;
  }
  return "in_progress";
}

export function toDbVideoStatus(status: VideoProductionStatus): DbVideoStatus {
  switch (status) {
    case "waiting_review":
      return "WAITING_REVIEW";
    case "completed":
      return "COMPLETED";
    case "published":
      return "PUBLISHED";
    case "failed":
      return "FAILED";
    default:
      return "IN_PROGRESS";
  }
}

function toChannelPlatform(raw: string | null | undefined): ChannelPlatform | null {
  const normalized = raw?.toLowerCase();
  if (normalized === "youtube" || normalized === "facebook" || normalized === "tiktok") {
    return normalized;
  }
  return null;
}

function toLicenseStatus(raw: string): LicenseStatus {
  const normalized = raw.toLowerCase();
  if (
    normalized === "active" ||
    normalized === "suspended" ||
    normalized === "expired" ||
    normalized === "revoked"
  ) {
    return normalized;
  }
  return "suspended";
}

function roundUsd(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return Math.round(amount * 1_000_000) / 1_000_000;
}

/** Tính cửa sổ 24h UTC `[dayStart, dayEnd)` cho ngày `YYYY-MM-DD` (mặc định là ngày hôm nay). */
function resolveUtcDayWindow(
  dateUtc: string | undefined,
  now: Date,
): { dayStart: Date; dayEnd: Date; dateLabel: string } {
  if (!dateUtc) {
    const dayStart = startOfUtcDay(now);
    return {
      dayStart,
      dayEnd: new Date(dayStart.getTime() + DAY_MS),
      dateLabel: dayStart.toISOString().slice(0, 10),
    };
  }
  const parsed = new Date(`${dateUtc}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    throw new ClientError("BAD_REQUEST", `Ngày "${dateUtc}" không hợp lệ (định dạng YYYY-MM-DD).`);
  }
  return {
    dayStart: parsed,
    dayEnd: new Date(parsed.getTime() + DAY_MS),
    dateLabel: dateUtc,
  };
}

const VIDEO_LOG_SELECT = {
  id: true,
  departmentId: true,
  userId: true,
  channelId: true,
  botId: true,
  runId: true,
  clientEventId: true,
  title: true,
  genre: true,
  durationSeconds: true,
  status: true,
  tokensUsed: true,
  estimatedCostUsd: true,
  metadata: true,
  startedAt: true,
  completedAt: true,
  createdAt: true,
  channel: {
    select: { name: true, platform: true },
  },
} satisfies Prisma.VideoProductionLogSelect;

type VideoLogRow = {
  id: string;
  departmentId: string | null;
  userId: string;
  channelId: string | null;
  botId: string | null;
  runId: string | null;
  clientEventId: string | null;
  title: string;
  genre: string;
  durationSeconds: number;
  status: string;
  tokensUsed: number;
  estimatedCostUsd: number;
  metadata: unknown;
  startedAt: Date | null;
  completedAt: Date;
  createdAt: Date;
  channel: { name: string; platform: string } | null;
};

function readVideoMetadata(row: { id: string; metadata: unknown }): Record<string, unknown> {
  return readJsonColumn(
    JsonObject,
    row.metadata,
    { table: "video_production_logs", column: "metadata", id: row.id },
    { fallback: {} },
  );
}

function mapVideoLogDto(row: VideoLogRow): VideoProductionLogDto {
  const meta = readVideoMetadata(row);
  const status = toVideoStatus(row.status);
  const startedAt = row.startedAt ?? row.createdAt;
  const computedWorkSeconds =
    status === "in_progress"
      ? null
      : Math.max(0, Math.round((row.completedAt.getTime() - startedAt.getTime()) / 1000));

  return {
    id: row.id,
    departmentId: row.departmentId ?? "",
    userId: row.userId,
    channelId: row.channelId,
    channelName: row.channel?.name ?? null,
    channelPlatform: toChannelPlatform(row.channel?.platform),
    botId: row.botId,
    runId: row.runId,
    clientEventId: row.clientEventId,
    title: row.title,
    category: row.genre,
    videoDurationSeconds:
      typeof meta.videoDurationSeconds === "number"
        ? meta.videoDurationSeconds
        : row.durationSeconds > 0
          ? row.durationSeconds
          : null,
    status,
    startedAt: startedAt.toISOString(),
    completedAt: status === "in_progress" ? null : row.completedAt.toISOString(),
    workDurationSeconds:
      typeof meta.workDurationSeconds === "number" ? meta.workDurationSeconds : computedWorkSeconds,
    inputTokens: typeof meta.inputTokens === "number" ? meta.inputTokens : 0,
    outputTokens: typeof meta.outputTokens === "number" ? meta.outputTokens : 0,
    totalTokens: row.tokensUsed,
    costUsd: roundUsd(row.estimatedCostUsd),
    externalVideoUrl: typeof meta.externalVideoUrl === "string" ? meta.externalVideoUrl : null,
    syncedFromOffline: meta.syncedFromOffline === true,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Cộng dồn chi phí Token & USD thực tế từ bảng `usage_records` cho một phiên làm video.
 *
 * Tại sao phải lấy từ `usage_records` thay vì tin số client gửi lên?
 * - `usage_records` là bảng bất biến do Backend/Worker trực tiếp ghi sau mỗi lệnh gọi AI Model.
 * - Nếu video gắn với 1 `runId` cụ thể -> tổng hợp đúng theo `runId`.
 * - Nếu nhân viên chat nhiều lượt với Bot trong khoảng `[startedAt, completedAt]` -> tổng hợp
 *   toàn bộ `usage_records` của nhân viên đó (và của `botId` nếu có) trong khung thời gian làm việc.
 */
export async function aggregateUsageForVideoWork(
  prisma: PrismaClient,
  input: {
    userId: string;
    runId?: string | null;
    botId?: string | null;
    startedAt: Date;
    completedAt: Date;
  },
): Promise<{
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
}> {
  const agg = await runAsSystem("aggregate usage_records for completed video", () =>
    prisma.usageRecord.aggregate({
      where: input.runId
        ? { userId: input.userId, runId: input.runId }
        : {
            userId: input.userId,
            createdAt: { gte: input.startedAt, lte: input.completedAt },
            ...(input.botId ? { botId: input.botId } : {}),
          },
      _sum: {
        inputTokens: true,
        outputTokens: true,
        totalTokens: true,
        costUsd: true,
      },
    }),
  );

  const inputTokens = agg._sum.inputTokens ?? 0;
  const outputTokens = agg._sum.outputTokens ?? 0;
  const totalTokens = Math.max(agg._sum.totalTokens ?? 0, inputTokens + outputTokens);
  const costUsd = roundUsd(agg._sum.costUsd ?? 0);

  return { inputTokens, outputTokens, totalTokens, costUsd };
}

/**
 * API `admin.telemetry.overview` — Tổng quan toàn công ty hôm nay cho Admin Dashboard.
 *
 * Dữ liệu lấy từ 5 bảng trong cùng một lượt truy vấn song song (tránh N+1):
 * - `employee_licenses`: Tổng nhân sự & đếm Online/Offline theo ngưỡng Heartbeat 60s.
 * - `departments`: Danh sách phòng ban để chia nhóm sản lượng theo phòng.
 * - `video_production_logs`: Tổng số video hôm nay (hoàn thành, đang làm, lỗi).
 * - `usage_records`: Tổng số Token và tổng chi phí AI (USD) thực tế hôm nay toàn công ty.
 * - `system_error_logs`: Số lỗi chưa xử lý phát sinh trong ngày hôm nay.
 */
export async function getAdminTelemetryOverview(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  now = new Date(),
): Promise<AdminTelemetryOverviewOutput> {
  const organizationId = await resolveAdminOrganizationId(prisma, actor);
  const { dayStart, dayEnd, dateLabel } = resolveUtcDayWindow(undefined, now);

  const [licenses, departments, videosToday, unresolvedErrorsToday] = await runAsSystem(
    "admin telemetry overview queries",
    () =>
      Promise.all([
        prisma.employeeLicense.findMany({
          where: { organizationId, user: { deactivatedAt: null } },
          select: { userId: true, lastHeartbeatAt: true },
        }),
        prisma.department.findMany({
          where: { organizationId },
          select: { id: true, name: true, kind: true },
        }),
        prisma.videoProductionLog.findMany({
          where: {
            organizationId,
            createdAt: { gte: dayStart, lt: dayEnd },
          },
          select: {
            departmentId: true,
            status: true,
            estimatedCostUsd: true,
          },
        }),
        prisma.systemErrorLog.count({
          where: {
            organizationId,
            resolvedAt: null,
            createdAt: { gte: dayStart, lt: dayEnd },
          },
        }),
      ]),
  );

  // Đếm nhân viên Online / Offline theo mốc `lastHeartbeatAt` (< 60 giây = online).
  let onlineEmployees = 0;
  for (const license of licenses) {
    if (computePresenceStatus(license.lastHeartbeatAt, now) === "online") {
      onlineEmployees += 1;
    }
  }
  const totalEmployees = licenses.length;
  const offlineEmployees = Math.max(0, totalEmployees - onlineEmployees);

  // Tổng hợp chi phí AI thực tế hôm nay của toàn bộ thành viên tổ chức từ bảng `usage_records`.
  const orgMembers = await runAsSystem("list org member ids for usage sum", () =>
    prisma.member.findMany({
      where: { organizationId },
      select: { userId: true },
    }),
  );
  const memberUserIds = [
    ...new Set([...orgMembers.map((m) => m.userId), ...licenses.map((l) => l.userId)]),
  ];

  const usageAgg = memberUserIds.length
    ? await runAsSystem("sum org daily usage_records", () =>
        prisma.usageRecord.aggregate({
          where: {
            userId: { in: memberUserIds },
            createdAt: { gte: dayStart, lt: dayEnd },
          },
          _sum: {
            inputTokens: true,
            outputTokens: true,
            totalTokens: true,
            costUsd: true,
          },
        }),
      )
    : null;

  const totalTokensToday = Math.max(
    usageAgg?._sum.totalTokens ?? 0,
    (usageAgg?._sum.inputTokens ?? 0) + (usageAgg?._sum.outputTokens ?? 0),
  );
  const totalCostUsdToday = roundUsd(usageAgg?._sum.costUsd ?? 0);

  // Gom nhóm sản lượng video hôm nay theo trạng thái và theo từng phòng ban.
  let completedVideosToday = 0;
  let inProgressVideosToday = 0;
  let failedVideosToday = 0;

  const deptStats = new Map<
    string,
    {
      departmentId: string;
      departmentName: string;
      kind: string;
      videosToday: number;
      completedVideosToday: number;
      costUsdToday: number;
    }
  >(
    departments.map((dept) => [
      dept.id,
      {
        departmentId: dept.id,
        departmentName: dept.name,
        kind: dept.kind.toLowerCase(),
        videosToday: 0,
        completedVideosToday: 0,
        costUsdToday: 0,
      },
    ]),
  );

  for (const video of videosToday) {
    if (video.status === "COMPLETED" || video.status === "PUBLISHED") completedVideosToday += 1;
    else if (video.status === "FAILED") failedVideosToday += 1;
    else inProgressVideosToday += 1;

    const bucket = video.departmentId ? deptStats.get(video.departmentId) : undefined;
    if (bucket) {
      bucket.videosToday += 1;
      if (video.status === "COMPLETED" || video.status === "PUBLISHED") {
        bucket.completedVideosToday += 1;
      }
      bucket.costUsdToday = roundUsd(bucket.costUsdToday + (video.estimatedCostUsd ?? 0));
    }
  }

  return {
    serverTime: now.toISOString(),
    dateUtc: dateLabel,
    totalEmployees,
    onlineEmployees,
    offlineEmployees,
    totalVideosToday: videosToday.length,
    completedVideosToday,
    inProgressVideosToday,
    failedVideosToday,
    totalTokensToday,
    totalCostUsdToday,
    unresolvedErrorsToday,
    byDepartment: [...deptStats.values()].sort((a, b) => b.videosToday - a.videosToday),
  };
}

/**
 * API `admin.telemetry.employeeDetail` — Chi tiết hiệu suất của 1 nhân viên (khi Sếp click vào nhân viên).
 *
 * Trả về:
 * - Hôm nay làm bao nhiêu video (tổng, hoàn thành, đang làm), thời gian hoàn thành trung bình.
 * - Phân bổ theo thể loại (`byCategory`) và theo kênh YouTube/Facebook (`byChannel`).
 * - Tổng token AI tiêu thụ, tổng chi phí USD và chỉ số chi phí/video (`costPerVideoUsd`).
 *
 * Liên kết DB: `employee_licenses`, `user`, `video_production_logs`, `content_channels`, `usage_records`.
 */
export async function getAdminEmployeeTelemetryDetail(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: AdminTelemetryEmployeeDetailInput,
  now = new Date(),
): Promise<AdminTelemetryEmployeeDetailOutput> {
  const organizationId = await resolveAdminOrganizationId(prisma, actor);
  const { dayStart, dayEnd, dateLabel } = resolveUtcDayWindow(input.dateUtc, now);

  const [license, videos, usageAgg] = await runAsSystem("admin telemetry employee detail", () =>
    Promise.all([
      prisma.employeeLicense.findFirst({
        where: { organizationId, userId: input.userId },
        select: {
          status: true,
          expiresAt: true,
          lastHeartbeatAt: true,
          user: { select: { name: true, email: true } },
        },
      }),
      prisma.videoProductionLog.findMany({
        where: {
          organizationId,
          userId: input.userId,
          createdAt: { gte: dayStart, lt: dayEnd },
        },
        orderBy: [{ createdAt: "desc" }],
        select: VIDEO_LOG_SELECT,
      }),
      prisma.usageRecord.aggregate({
        where: {
          userId: input.userId,
          createdAt: { gte: dayStart, lt: dayEnd },
        },
        _sum: {
          inputTokens: true,
          outputTokens: true,
          totalTokens: true,
          costUsd: true,
        },
      }),
    ]),
  );

  if (!license) {
    throw new ClientError("NOT_FOUND", "Không tìm thấy nhân viên trong tổ chức.");
  }

  // Query only after checking the employee's organization. Never select secrets.
  const devices = await runAsSystem("admin employee paired devices", () =>
    prisma.userDevice.findMany({
      where: { userId: input.userId, revokedAt: null },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        name: true,
        platform: true,
        lastSeenAt: true,
        connections: {
          where: { heartbeatAt: { gt: new Date(now.getTime() - DEVICE_STALE_AFTER_MS) } },
          select: { heartbeatAt: true },
        },
      },
    }),
  );

  let workerReleaseRevision: string | null = null;
  try {
    const manifest = path.join(resolveHtgBridgeRoot(), "worker-v1/release/revision.json");
    if ((await stat(manifest)).size <= 8192) {
      const revision = JSON.parse(await readFile(manifest, "utf8")).revision;
      if (typeof revision === "string" && /^[a-f0-9]{64}$/.test(revision))
        workerReleaseRevision = revision;
    }
  } catch {
    /* No published package yet. */
  }
  const workerDevices =
    typeof prisma.htgWorkerDevice?.findMany === "function"
      ? await runAsSystem("admin HTG media workers", () =>
          prisma.htgWorkerDevice.findMany({
            where: { organizationId, userId: input.userId, revokedAt: null },
            select: {
              id: true,
              name: true,
              platform: true,
              lastSeenAt: true,
              revision: true,
              ready: true,
              voiceReady: true,
            },
            orderBy: { createdAt: "desc" },
          }),
        )
      : [];
  let completedVideosToday = 0;
  let inProgressVideosToday = 0;
  let durationSum = 0;
  let durationCount = 0;

  const categoryCounts = new Map<string, number>();
  const channelCounts = new Map<
    string,
    {
      channelId: string | null;
      channelName: string;
      platform: ChannelPlatform | null;
      count: number;
    }
  >();

  const videoDtos = videos.map(mapVideoLogDto);

  for (let i = 0; i < videos.length; i += 1) {
    const video = videos[i]!;
    const dto = videoDtos[i]!;
    if (video.status === "COMPLETED" || video.status === "PUBLISHED") {
      completedVideosToday += 1;
      if (dto.workDurationSeconds !== null) {
        durationSum += dto.workDurationSeconds;
        durationCount += 1;
      }
    } else if (video.status === "IN_PROGRESS" || video.status === "WAITING_REVIEW") {
      inProgressVideosToday += 1;
    }

    // Gom nhóm theo thể loại video (`genre`).
    categoryCounts.set(video.genre, (categoryCounts.get(video.genre) ?? 0) + 1);

    // Gom nhóm theo kênh YouTube/Facebook (`channelId`).
    const channelKey = video.channelId ?? "__unassigned__";
    const existingChannel = channelCounts.get(channelKey);
    if (existingChannel) {
      existingChannel.count += 1;
    } else {
      channelCounts.set(channelKey, {
        channelId: video.channelId,
        channelName: video.channel?.name ?? "Chưa gắn kênh",
        platform: toChannelPlatform(video.channel?.platform),
        count: 1,
      });
    }
  }

  // Lấy tổng token & chi phí thực tế từ `usage_records` (nguồn đối soát chính xác nhất).
  const totalTokensToday = Math.max(
    usageAgg._sum.totalTokens ?? 0,
    (usageAgg._sum.inputTokens ?? 0) + (usageAgg._sum.outputTokens ?? 0),
  );
  const totalCostUsdToday = roundUsd(usageAgg._sum.costUsd ?? 0);

  return {
    userId: input.userId,
    name: license.user.name,
    email: license.user.email,
    presence: computePresenceStatus(license.lastHeartbeatAt, now),
    lastHeartbeatAt: license.lastHeartbeatAt ? license.lastHeartbeatAt.toISOString() : null,
    licenseStatus: toLicenseStatus(license.status),
    expiresAt: license.expiresAt ? license.expiresAt.toISOString() : null,
    dateUtc: dateLabel,
    workerReleaseRevision,
    workers: workerDevices.map((d) => ({
      deviceId: d.id,
      name: d.name,
      platform: d.platform,
      connected:
        license.status === "ACTIVE" &&
        (!license.expiresAt || license.expiresAt > now) &&
        !!d.lastSeenAt &&
        d.lastSeenAt.getTime() > now.getTime() - DEVICE_STALE_AFTER_MS,
      lastSeenAt: d.lastSeenAt?.toISOString() ?? null,
      revision: d.revision,
      ready: d.ready,
      voiceReady: d.voiceReady,
    })),
    devices: devices.map((device) => ({
      deviceId: device.id,
      name: device.name,
      platform: device.platform,
      connected: device.connections.length > 0,
      lastSeenAt: device.lastSeenAt?.toISOString() ?? null,
    })),
    summary: {
      totalVideosToday: videos.length,
      completedVideosToday,
      inProgressVideosToday,
      avgWorkDurationSeconds: durationCount > 0 ? Math.round(durationSum / durationCount) : null,
      totalTokensToday,
      totalCostUsdToday,
      costPerVideoUsd:
        completedVideosToday > 0 ? roundUsd(totalCostUsdToday / completedVideosToday) : null,
    },
    byCategory: [...categoryCounts.entries()]
      .map(([category, count]) => ({ category, count }))
      .sort((a, b) => b.count - a.count),
    byChannel: [...channelCounts.values()].sort((a, b) => b.count - a.count),
    videos: videoDtos,
  };
}

/**
 * Xác định `(organizationId, departmentId)` hợp lệ cho nhân viên khi tạo log video hoặc sync offline.
 * Liên kết DB: `employee_licenses`, `department_members`, `content_channels`, `channel_assignments`.
 */
export async function resolveEmployeeDepartmentScope(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  requested: { departmentId?: string; channelId?: string | null },
): Promise<{ organizationId: string; departmentId: string; channelId: string | null }> {
  return runAsSystem("resolve employee department and channel scope", async () => {
    const license = await prisma.employeeLicense.findFirst({
      where: { userId: actor.userId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { organizationId: true, systemRole: true },
    });
    const organizationId =
      license?.organizationId ?? (await resolveAdminOrganizationId(prisma, actor));
    const isAdmin = license?.systemRole === "SUPER_ADMIN";

    // Nếu nhân viên chỉ định kênh (`channelId`), kiểm tra kênh tồn tại trong tổ chức & nhân viên có quyền.
    let resolvedChannelId: string | null = null;
    let channelDepartmentId: string | null = null;
    if (requested.channelId) {
      const channel = await prisma.contentChannel.findFirst({
        where: { id: requested.channelId, organizationId },
        select: {
          id: true,
          departmentId: true,
          assignments: {
            where: { userId: actor.userId },
            select: { id: true },
          },
        },
      });
      if (!channel) {
        throw new ClientError("NOT_FOUND", "Không tìm thấy kênh YouTube/Facebook đã chọn.");
      }
      if (!isAdmin && channel.assignments.length === 0) {
        throw new ClientError(
          "FORBIDDEN",
          "Bạn chưa được phân công quản lý kênh này. Vui lòng liên hệ quản trị viên.",
        );
      }
      resolvedChannelId = channel.id;
      channelDepartmentId = channel.departmentId;
    }

    // Xác định phòng ban: ưu tiên `requested.departmentId` -> phòng ban của kênh -> phòng ban đầu tiên của nhân viên.
    const candidateDeptId = requested.departmentId ?? channelDepartmentId;
    if (candidateDeptId) {
      const dept = await prisma.department.findFirst({
        where: { id: candidateDeptId, organizationId },
        select: {
          id: true,
          members: { where: { userId: actor.userId }, select: { id: true } },
        },
      });
      if (!dept) {
        throw new ClientError("NOT_FOUND", "Không tìm thấy phòng ban đã chọn.");
      }
      if (!isAdmin && dept.members.length === 0 && candidateDeptId !== channelDepartmentId) {
        throw new ClientError("FORBIDDEN", "Bạn không thuộc phòng ban này.");
      }
      return { organizationId, departmentId: dept.id, channelId: resolvedChannelId };
    }

    const firstMembership = await prisma.departmentMember.findFirst({
      where: { userId: actor.userId, department: { organizationId } },
      orderBy: { createdAt: "asc" },
      select: { departmentId: true },
    });
    if (firstMembership) {
      return {
        organizationId,
        departmentId: firstMembership.departmentId,
        channelId: resolvedChannelId,
      };
    }

    const fallbackDept = await prisma.department.findFirst({
      where: { organizationId },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (!fallbackDept) {
      throw new ClientError(
        "BAD_REQUEST",
        "Chưa có phòng ban nào được tạo. Vui lòng nhờ Admin tạo phòng ban trước.",
      );
    }

    return {
      organizationId,
      departmentId: fallbackDept.id,
      channelId: resolvedChannelId,
    };
  });
}

/**
 * API `employee.videos.start` — Nhân viên báo cáo bắt đầu làm 1 video mới.
 *
 * - Ghi mốc `startedAt = now` vào `video_production_logs` để tính chính xác `workDurationSeconds`
 *   và khung thời gian cộng dồn chi phí Token khi nhân viên bấm hoàn thành.
 * - Hỗ trợ idempotency nếu Client gửi kèm `clientEventId` (tránh tạo 2 bản ghi khi mạng chập chờn).
 */
export async function startEmployeeVideo(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: EmployeeVideoStartInput,
  now = new Date(),
): Promise<VideoProductionLogDto> {
  const scope = await resolveEmployeeDepartmentScope(prisma, actor, {
    departmentId: input.departmentId,
    channelId: input.channelId,
  });

  // Nếu Client retry với cùng `clientEventId`, trả ngay bản ghi đã tạo trước đó.
  if (input.clientEventId) {
    const existing = await runAsSystem("idempotent lookup video start by clientEventId", () =>
      prisma.videoProductionLog.findUnique({
        where: {
          organizationId_userId_clientEventId: {
            organizationId: scope.organizationId,
            userId: actor.userId,
            clientEventId: input.clientEventId!,
          },
        },
        select: VIDEO_LOG_SELECT,
      }),
    );
    if (existing) return mapVideoLogDto(existing);
  }

  const created = await runAsSystem("employee start video production log", async () => {
    try {
      return await prisma.videoProductionLog.create({
        data: {
          organizationId: scope.organizationId,
          departmentId: scope.departmentId,
          userId: actor.userId,
          channelId: scope.channelId,
          botId: input.botId ?? null,
          runId: input.runId ?? null,
          clientEventId: input.clientEventId ?? null,
          title: input.title.trim(),
          genre: input.category.trim(),
          status: "IN_PROGRESS",
          startedAt: now,
          metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
        },
        select: VIDEO_LOG_SELECT,
      });
    } catch (error) {
      // Xử lý race condition nếu 2 request song song cùng gửi 1 `clientEventId`.
      if (input.clientEventId && isUniqueViolation(error)) {
        return prisma.videoProductionLog.findUniqueOrThrow({
          where: {
            organizationId_userId_clientEventId: {
              organizationId: scope.organizationId,
              userId: actor.userId,
              clientEventId: input.clientEventId,
            },
          },
          select: VIDEO_LOG_SELECT,
        });
      }
      throw error;
    }
  });

  return mapVideoLogDto(created);
}

/**
 * API `employee.videos.complete` — Nhân viên báo cáo hoàn thành video.
 *
 * Logic tự động phía Backend:
 * 1. Xác minh bản ghi `video_production_logs` thuộc về chính nhân viên đang gọi.
 * 2. Tự động tính thời gian làm việc: `workDurationSeconds = now - startedAt`.
 * 3. Tự động cộng dồn Token (`inputTokens`, `outputTokens`, `totalTokens`) và chi phí (`costUsd`)
 *    từ bảng `usage_records` theo `runId` (hoặc theo khoảng `[startedAt, now]` + `botId`).
 * 4. Cập nhật kết quả vào `video_production_logs`.
 */
export async function completeEmployeeVideo(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: EmployeeVideoCompleteInput,
  now = new Date(),
): Promise<VideoProductionLogDto> {
  const existing = await runAsSystem("load employee video log to complete", () =>
    prisma.videoProductionLog.findFirst({
      where: { id: input.videoLogId, userId: actor.userId },
      select: {
        id: true,
        organizationId: true,
        botId: true,
        runId: true,
        startedAt: true,
        createdAt: true,
        metadata: true,
      },
    }),
  );

  if (!existing) {
    throw new ClientError("NOT_FOUND", "Không tìm thấy bản ghi sản xuất video của bạn.");
  }

  // Nếu nhân viên cập nhật lại kênh lúc hoàn thành, xác minh quyền truy cập kênh đó.
  if (input.channelId) {
    await resolveEmployeeDepartmentScope(prisma, actor, { channelId: input.channelId });
  }

  const startedAt = existing.startedAt ?? existing.createdAt;
  const effectiveRunId = input.runId ?? existing.runId;
  const workDurationSeconds = Math.max(0, Math.round((now.getTime() - startedAt.getTime()) / 1000));

  // Đối soát tự động chi phí Token & USD từ `usage_records`.
  const usage = await aggregateUsageForVideoWork(prisma, {
    userId: actor.userId,
    runId: effectiveRunId,
    botId: existing.botId,
    startedAt,
    completedAt: now,
  });

  const existingMeta = readVideoMetadata(existing);
  const mergedMetadata: Record<string, unknown> = {
    ...existingMeta,
    ...(input.metadata ?? {}),
    workDurationSeconds,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(input.externalVideoUrl !== undefined ? { externalVideoUrl: input.externalVideoUrl } : {}),
  };

  const updated = await runAsSystem("complete employee video production log", () =>
    prisma.videoProductionLog.update({
      where: { id: existing.id },
      data: {
        status: toDbVideoStatus(input.status),
        completedAt: now,
        runId: effectiveRunId ?? null,
        tokensUsed: usage.totalTokens,
        estimatedCostUsd: usage.costUsd,
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        ...(input.channelId !== undefined ? { channelId: input.channelId } : {}),
        ...(input.videoDurationSeconds !== undefined
          ? { durationSeconds: input.videoDurationSeconds }
          : {}),
        metadata: mergedMetadata as Prisma.InputJsonValue,
      },
      select: VIDEO_LOG_SELECT,
    }),
  );

  return mapVideoLogDto(updated);
}
