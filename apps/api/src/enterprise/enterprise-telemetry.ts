import type {
  EnterpriseListErrorsInput,
  EnterpriseListVideosInput,
  EnterpriseReportErrorInput,
  EnterpriseReportVideoInput,
  EnterpriseSyncOfflineBatchInput,
  EnterpriseSyncOfflineBatchOutput,
  EnterpriseTelemetrySummaryInput,
  EnterpriseTelemetrySummaryOutput,
  EnterpriseUpdateVideoStatusInput,
  EnterpriseVideoLogDto,
  SystemErrorLogDto,
} from "@rakazo/contracts";
import { PRESENCE_ONLINE_THRESHOLD_MS } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  ChannelNotFoundError,
  createSystemErrorLog as dbCreateSystemErrorLog,
  createVideoProductionLog as dbCreateVideoProductionLog,
  getVideoTelemetrySummary as dbGetVideoTelemetrySummary,
  listSystemErrorLogs as dbListSystemErrorLogs,
  listVideoProductionLogs as dbListVideoProductionLogs,
  syncOfflineErrorLogsBatch as dbSyncOfflineErrorLogsBatch,
  syncOfflineVideoLogsBatch as dbSyncOfflineVideoLogsBatch,
  JsonObject,
  readJsonColumn,
  runAsSystem,
} from "@rakazo/db";
import type { RouterDeps } from "../router.js";
import type { EnterpriseActorScope } from "./enterprise-context.js";
import {
  assertEnterpriseRole,
  assertManagerDepartmentScope,
  roundUsd,
  scrubErrorContext,
  toDbErrorSeverity,
  toDbErrorSource,
  toDbVideoStatus,
  toErrorSeverity,
  toErrorSource,
  toVideoStatus,
} from "./enterprise-context.js";
import { RoleForbiddenError } from "./enterprise-errors.js";
import { computePresenceStatus } from "./presence.js";

function mapVideoLogDto(row: {
  id: string;
  organizationId: string;
  spaceId: string | null;
  departmentId: string | null;
  channelId: string | null;
  userId: string;
  botId: string | null;
  runId: string | null;
  usageRecordId: string | null;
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
  updatedAt: Date;
}): EnterpriseVideoLogDto {
  const metadata =
    row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
      ? readJsonColumn(
          JsonObject,
          row.metadata,
          { table: "video_production_logs", column: "metadata", id: row.id },
          { fallback: {} },
        )
      : {};
  return {
    id: row.id,
    organizationId: row.organizationId,
    spaceId: row.spaceId ?? null,
    departmentId: row.departmentId ?? null,
    channelId: row.channelId ?? null,
    userId: row.userId,
    botId: row.botId ?? null,
    runId: row.runId ?? null,
    usageRecordId: row.usageRecordId ?? null,
    clientEventId: row.clientEventId ?? null,
    title: row.title,
    genre: row.genre,
    durationSeconds: row.durationSeconds,
    status: toVideoStatus(row.status),
    tokensUsed: row.tokensUsed,
    estimatedCostUsd: roundUsd(row.estimatedCostUsd),
    metadata,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    completedAt: row.completedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapErrorLogDto(row: {
  id: string;
  organizationId: string | null;
  userId: string | null;
  clientEventId: string | null;
  source: string;
  severity: string;
  code: string | null;
  message: string;
  contextJson: unknown;
  occurredAt: Date;
  resolvedAt: Date | null;
  createdAt: Date;
}): SystemErrorLogDto {
  const contextJson =
    row.contextJson && typeof row.contextJson === "object" && !Array.isArray(row.contextJson)
      ? readJsonColumn(
          JsonObject,
          row.contextJson,
          { table: "system_error_logs", column: "contextJson", id: row.id },
          { fallback: {} },
        )
      : {};
  return {
    id: row.id,
    organizationId: row.organizationId ?? null,
    userId: row.userId ?? null,
    clientEventId: row.clientEventId ?? null,
    source: toErrorSource(row.source),
    severity: toErrorSeverity(row.severity),
    code: row.code ?? null,
    message: row.message,
    contextJson,
    occurredAt: row.occurredAt.toISOString(),
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

async function verifyChannelAccessForVideoReport(
  prisma: PrismaClient,
  scope: EnterpriseActorScope,
  channelIds: readonly string[],
): Promise<void> {
  const uniqueIds = [...new Set(channelIds)];
  if (uniqueIds.length === 0) return;

  const channels = await runAsSystem(
    "verify channel ownership and assignment for video report",
    () =>
      prisma.contentChannel.findMany({
        where: { id: { in: uniqueIds }, organizationId: scope.organizationId },
        select: {
          id: true,
          departmentId: true,
          assignments: {
            where: { userId: scope.userId },
            select: { id: true },
          },
        },
      }),
  );

  if (channels.length !== uniqueIds.length) {
    throw new ChannelNotFoundError("Content channel not found in organization.");
  }

  if (scope.role === "super_admin") return;

  for (const channel of channels) {
    if (scope.role === "dept_manager") {
      const inManagedDept = Boolean(
        channel.departmentId && scope.managerDepartmentIds.has(channel.departmentId),
      );
      if (!inManagedDept && channel.assignments.length === 0) {
        throw new RoleForbiddenError("You are not assigned to this content channel.");
      }
      continue;
    }

    if (channel.assignments.length === 0) {
      throw new RoleForbiddenError("You are not assigned to this content channel.");
    }
  }
}

async function reconcileUsageByRunIds(
  prisma: PrismaClient,
  organizationId: string,
  runIds: readonly string[],
): Promise<Map<string, { tokens: number; costUsd: number }>> {
  const uniqueRunIds = [...new Set(runIds)];
  const map = new Map<string, { tokens: number; costUsd: number }>();
  if (uniqueRunIds.length === 0) return map;

  const grouped = await runAsSystem("reconcile usage_records for reported video runs", () =>
    prisma.usageRecord.groupBy({
      by: ["runId"],
      where: {
        runId: { in: uniqueRunIds },
        space: { organizationId },
      },
      _sum: {
        totalTokens: true,
        inputTokens: true,
        outputTokens: true,
        costUsd: true,
      },
    }),
  );

  for (const row of grouped) {
    if (!row.runId) continue;
    const tokens = Math.max(
      row._sum.totalTokens ?? 0,
      (row._sum.inputTokens ?? 0) + (row._sum.outputTokens ?? 0),
    );
    map.set(row.runId, {
      tokens,
      costUsd: roundUsd(row._sum.costUsd ?? 0),
    });
  }
  return map;
}

export async function reportEnterpriseVideo(
  deps: Pick<RouterDeps, "prisma" | "events">,
  scope: EnterpriseActorScope,
  input: EnterpriseReportVideoInput,
): Promise<EnterpriseVideoLogDto> {
  if (input.channelId) {
    await verifyChannelAccessForVideoReport(deps.prisma, scope, [input.channelId]);
  }
  if (scope.role === "dept_manager" && input.departmentId) {
    assertManagerDepartmentScope(scope, input.departmentId);
  }

  const runUsageMap = input.runId
    ? await reconcileUsageByRunIds(deps.prisma, scope.organizationId, [input.runId])
    : new Map<string, { tokens: number; costUsd: number }>();
  const runUsage = input.runId ? runUsageMap.get(input.runId) : undefined;

  const tokensUsed = Math.max(input.tokensUsed ?? 0, runUsage?.tokens ?? 0);
  const estimatedCostUsd = roundUsd(Math.max(input.estimatedCostUsd ?? 0, runUsage?.costUsd ?? 0));

  const created = await runAsSystem("create enterprise video production log", () =>
    dbCreateVideoProductionLog(deps.prisma, {
      organizationId: scope.organizationId,
      spaceId: input.spaceId,
      departmentId: input.departmentId,
      channelId: input.channelId,
      userId: scope.userId,
      botId: input.botId,
      runId: input.runId,
      usageRecordId: input.usageRecordId,
      clientEventId: input.clientEventId,
      title: input.title,
      genre: input.genre,
      durationSeconds: input.durationSeconds,
      status: toDbVideoStatus(input.status),
      tokensUsed,
      estimatedCostUsd,
      metadata: input.metadata,
      startedAt:
        input.startedAt !== undefined
          ? input.startedAt
            ? new Date(input.startedAt)
            : null
          : undefined,
      completedAt: input.completedAt !== undefined ? new Date(input.completedAt) : undefined,
    }),
  );

  void deps.events?.publishOrganizationChange?.(scope.organizationId);

  return mapVideoLogDto(created.log);
}

export async function updateEnterpriseVideoStatus(
  deps: Pick<RouterDeps, "prisma" | "events">,
  scope: EnterpriseActorScope,
  input: EnterpriseUpdateVideoStatusInput,
): Promise<EnterpriseVideoLogDto> {
  assertEnterpriseRole(scope, ["super_admin", "dept_manager", "reviewer"]);

  const existing = await runAsSystem("load video log for status update", () =>
    deps.prisma.videoProductionLog.findFirst({
      where: { id: input.videoLogId, organizationId: scope.organizationId },
      select: { id: true, departmentId: true },
    }),
  );
  if (!existing) {
    throw new ClientError("NOT_FOUND", "Video production log not found.", "VIDEO_LOG_NOT_FOUND");
  }

  if (scope.role === "dept_manager") {
    assertManagerDepartmentScope(scope, existing.departmentId);
  }

  const updated = await runAsSystem("update video production log status", () =>
    deps.prisma.videoProductionLog.update({
      where: { id: existing.id },
      data: { status: toDbVideoStatus(input.status) },
    }),
  );

  void deps.events?.publishOrganizationChange?.(scope.organizationId);

  return mapVideoLogDto(updated);
}

export async function syncEnterpriseOfflineBatch(
  deps: Pick<RouterDeps, "prisma" | "events">,
  scope: EnterpriseActorScope,
  input: EnterpriseSyncOfflineBatchInput,
  now = new Date(),
): Promise<EnterpriseSyncOfflineBatchOutput> {
  const channelIdsToCheck: string[] = [];
  if (input.channelId) channelIdsToCheck.push(input.channelId);
  for (const video of input.videos) {
    if (video.channelId) channelIdsToCheck.push(video.channelId);
  }
  await verifyChannelAccessForVideoReport(deps.prisma, scope, channelIdsToCheck);

  if (scope.role === "dept_manager") {
    if (input.departmentId) assertManagerDepartmentScope(scope, input.departmentId);
    for (const video of input.videos) {
      if (video.departmentId) assertManagerDepartmentScope(scope, video.departmentId);
    }
  }

  const runIds = input.videos
    .map((v) => v.runId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  const runUsageMap = await reconcileUsageByRunIds(deps.prisma, scope.organizationId, runIds);

  const videoEventIds = input.videos.map((v) => v.clientEventId.trim()).filter(Boolean);
  const errorEventIds = input.errors.map((e) => e.clientEventId.trim()).filter(Boolean);

  const [existingVideos, existingErrors] = await runAsSystem(
    "lookup existing offline batch clientEventIds",
    () =>
      Promise.all([
        videoEventIds.length > 0
          ? deps.prisma.videoProductionLog.findMany({
              where: {
                organizationId: scope.organizationId,
                userId: scope.userId,
                clientEventId: { in: videoEventIds },
              },
              select: { clientEventId: true },
            })
          : Promise.resolve([]),
        errorEventIds.length > 0
          ? deps.prisma.systemErrorLog.findMany({
              where: {
                organizationId: scope.organizationId,
                userId: scope.userId,
                clientEventId: { in: errorEventIds },
              },
              select: { clientEventId: true },
            })
          : Promise.resolve([]),
      ]),
  );

  const existingVideoSet = new Set(
    existingVideos.map((r) => r.clientEventId).filter((id): id is string => id !== null),
  );
  const existingErrorSet = new Set(
    existingErrors.map((r) => r.clientEventId).filter((id): id is string => id !== null),
  );

  const acceptedIds: string[] = [];
  const duplicateIds: string[] = [];
  const seenVideo = new Set<string>();
  for (const v of input.videos) {
    const id = v.clientEventId.trim();
    if (existingVideoSet.has(id) || seenVideo.has(id)) {
      duplicateIds.push(id);
    } else {
      seenVideo.add(id);
      acceptedIds.push(id);
    }
  }
  const seenError = new Set<string>();
  for (const e of input.errors) {
    const id = e.clientEventId.trim();
    if (existingErrorSet.has(id) || seenError.has(id)) {
      duplicateIds.push(id);
    } else {
      seenError.add(id);
      acceptedIds.push(id);
    }
  }

  const videoItems = input.videos.map((v) => {
    const runUsage = v.runId ? runUsageMap.get(v.runId) : undefined;
    return {
      spaceId: v.spaceId,
      departmentId: v.departmentId !== undefined ? v.departmentId : input.departmentId,
      channelId: v.channelId !== undefined ? v.channelId : input.channelId,
      botId: v.botId,
      runId: v.runId,
      usageRecordId: v.usageRecordId,
      clientEventId: v.clientEventId,
      title: v.title,
      genre: v.genre,
      durationSeconds: v.durationSeconds,
      status: toDbVideoStatus(v.status),
      tokensUsed: Math.max(v.tokensUsed ?? 0, runUsage?.tokens ?? 0),
      estimatedCostUsd: roundUsd(Math.max(v.estimatedCostUsd ?? 0, runUsage?.costUsd ?? 0)),
      metadata: {
        ...(v.metadata ?? {}),
        syncedFromOffline: true,
      },
      startedAt:
        v.startedAt !== undefined ? (v.startedAt ? new Date(v.startedAt) : null) : undefined,
      completedAt: v.completedAt !== undefined ? new Date(v.completedAt) : undefined,
    };
  });

  const errorItems = input.errors.map((e) => ({
    clientEventId: e.clientEventId,
    source: toDbErrorSource(e.source),
    severity: toDbErrorSeverity(e.severity),
    code: e.code ?? null,
    message: e.message,
    contextJson: {
      ...scrubErrorContext(e.contextJson),
      syncedFromOffline: true,
    },
    occurredAt: e.occurredAt ? new Date(e.occurredAt) : undefined,
  }));

  const [videoSync, errorSync] = await runAsSystem("sync enterprise offline telemetry batch", () =>
    Promise.all([
      dbSyncOfflineVideoLogsBatch(deps.prisma, {
        organizationId: scope.organizationId,
        userId: scope.userId,
        items: videoItems,
      }),
      dbSyncOfflineErrorLogsBatch(deps.prisma, {
        organizationId: scope.organizationId,
        userId: scope.userId,
        items: errorItems,
      }),
    ]),
  );

  void deps.events?.publishOrganizationChange?.(scope.organizationId);

  return {
    ok: true,
    acceptedIds,
    duplicateIds,
    insertedVideoLogs: videoSync.inserted,
    skippedDuplicateVideoLogs: videoSync.deduplicated,
    insertedErrorLogs: errorSync.inserted,
    skippedDuplicateErrorLogs: errorSync.deduplicated,
    serverTime: now.toISOString(),
  };
}

export async function getEnterpriseTelemetrySummary(
  deps: Pick<RouterDeps, "prisma">,
  scope: EnterpriseActorScope,
  input?: EnterpriseTelemetrySummaryInput,
  now = new Date(),
): Promise<EnterpriseTelemetrySummaryOutput> {
  assertEnterpriseRole(scope, ["super_admin", "dept_manager"]);

  const targetDate = input?.dateUtc ? new Date(`${input.dateUtc}T12:00:00.000Z`) : now;
  const dayStart = new Date(
    Date.UTC(
      targetDate.getUTCFullYear(),
      targetDate.getUTCMonth(),
      targetDate.getUTCDate(),
      0,
      0,
      0,
      0,
    ),
  );
  const dayEnd = new Date(dayStart.getTime() + 86_400_000);
  const dateUtc = dayStart.toISOString().slice(0, 10);

  const onlineWindowMinutes = Math.max(1, Math.ceil(PRESENCE_ONLINE_THRESHOLD_MS / 60_000));
  const managedDeptIds =
    scope.role === "dept_manager" ? [...scope.managerDepartmentIds] : undefined;
  const videoScopeWhere = managedDeptIds
    ? { organizationId: scope.organizationId, departmentId: { in: managedDeptIds } }
    : { organizationId: scope.organizationId };

  const [videoSummary, todayVideoAgg, licenses, unresolvedErrorsToday, usageTodayAgg, usageAllAgg] =
    await runAsSystem("compute enterprise telemetry summary", async () => {
      const members = await deps.prisma.member.findMany({
        where: { organizationId: scope.organizationId, role: { not: "guest" } },
        select: { userId: true },
      });
      const memberUserIds = members.map((m) => m.userId);

      return Promise.all([
        dbGetVideoTelemetrySummary(deps.prisma, {
          organizationId: scope.organizationId,
          now: targetDate,
          onlineWindowMinutes,
        }),
        deps.prisma.videoProductionLog.aggregate({
          where: {
            ...videoScopeWhere,
            completedAt: { gte: dayStart, lt: dayEnd },
          },
          _sum: { tokensUsed: true, estimatedCostUsd: true },
        }),
        deps.prisma.employeeLicense.findMany({
          where: { organizationId: scope.organizationId },
          select: { lastHeartbeatAt: true },
        }),
        deps.prisma.systemErrorLog.count({
          where: {
            organizationId: scope.organizationId,
            resolvedAt: null,
            createdAt: { gte: dayStart, lt: dayEnd },
          },
        }),
        memberUserIds.length > 0
          ? deps.prisma.usageRecord.aggregate({
              where: {
                userId: { in: memberUserIds },
                space: { organizationId: scope.organizationId },
                createdAt: { gte: dayStart, lt: dayEnd },
              },
              _sum: { totalTokens: true, inputTokens: true, outputTokens: true, costUsd: true },
            })
          : Promise.resolve(null),
        memberUserIds.length > 0
          ? deps.prisma.usageRecord.aggregate({
              where: {
                userId: { in: memberUserIds },
                space: { organizationId: scope.organizationId },
              },
              _sum: { totalTokens: true, inputTokens: true, outputTokens: true, costUsd: true },
            })
          : Promise.resolve(null),
      ]);
    });

  let onlineEmployees = 0;
  for (const lic of licenses) {
    if (computePresenceStatus(lic.lastHeartbeatAt, now) === "online") {
      onlineEmployees += 1;
    }
  }
  const offlineEmployees = Math.max(0, licenses.length - onlineEmployees);

  const usageTokensToday = Math.max(
    usageTodayAgg?._sum.totalTokens ?? 0,
    (usageTodayAgg?._sum.inputTokens ?? 0) + (usageTodayAgg?._sum.outputTokens ?? 0),
  );
  const usageTokensAll = Math.max(
    usageAllAgg?._sum.totalTokens ?? 0,
    (usageAllAgg?._sum.inputTokens ?? 0) + (usageAllAgg?._sum.outputTokens ?? 0),
  );

  const totalTokens = Math.max(videoSummary.totalTokensUsed, usageTokensAll);
  const totalTokensToday = Math.max(todayVideoAgg._sum.tokensUsed ?? 0, usageTokensToday);
  const totalCostUsd = roundUsd(
    Math.max(videoSummary.totalEstimatedCostUsd, usageAllAgg?._sum.costUsd ?? 0),
  );
  const totalCostUsdToday = roundUsd(
    Math.max(todayVideoAgg._sum.estimatedCostUsd ?? 0, usageTodayAgg?._sum.costUsd ?? 0),
  );

  return {
    serverTime: now.toISOString(),
    dateUtc,
    totalVideos: videoSummary.totalVideos,
    videosToday: videoSummary.totalVideosToday,
    totalVideosToday: videoSummary.totalVideosToday,
    completedVideosToday: videoSummary.completedVideosToday,
    avgDurationSeconds: videoSummary.avgDurationSeconds,
    totalTokens,
    totalTokensToday,
    totalCostUsd,
    totalCostUsdToday,
    onlineEmployees,
    offlineEmployees,
    unresolvedErrorsToday,
    byGenre: videoSummary.byGenre,
    byChannel: videoSummary.byChannel,
    byStatus: videoSummary.byStatus.map((entry) => ({
      status: toVideoStatus(entry.status),
      count: entry.count,
    })),
  };
}

export async function listEnterpriseVideos(
  deps: Pick<RouterDeps, "prisma">,
  scope: EnterpriseActorScope,
  input?: EnterpriseListVideosInput,
): Promise<EnterpriseVideoLogDto[]> {
  let effectiveUserId = input?.userId;
  let effectiveDepartmentIds: string[] | undefined;

  if (scope.role === "employee") {
    if (input?.userId && input.userId !== scope.userId) {
      throw new RoleForbiddenError("Employees can only view their own video production logs.");
    }
    effectiveUserId = scope.userId;
  } else if (scope.role === "dept_manager") {
    if (input?.departmentId) {
      assertManagerDepartmentScope(scope, input.departmentId);
    } else {
      effectiveDepartmentIds = [...scope.managerDepartmentIds];
      if (effectiveDepartmentIds.length === 0) return [];
    }
  }

  if (effectiveDepartmentIds) {
    const completedAtFilter =
      input?.from || input?.to
        ? {
            ...(input.from ? { gte: new Date(input.from) } : {}),
            ...(input.to ? { lte: new Date(input.to) } : {}),
          }
        : undefined;
    const rows = await runAsSystem("list dept_manager scoped video production logs", () =>
      deps.prisma.videoProductionLog.findMany({
        where: {
          organizationId: scope.organizationId,
          departmentId: { in: effectiveDepartmentIds },
          ...(effectiveUserId !== undefined ? { userId: effectiveUserId } : {}),
          ...(input?.channelId !== undefined ? { channelId: input.channelId } : {}),
          ...(input?.status !== undefined ? { status: toDbVideoStatus(input.status) } : {}),
          ...(completedAtFilter ? { completedAt: completedAtFilter } : {}),
        },
        orderBy: [{ completedAt: "desc" }, { createdAt: "desc" }],
        ...(input?.limit !== undefined ? { take: input.limit } : {}),
        ...(input?.offset !== undefined ? { skip: input.offset } : {}),
      }),
    );
    return rows.map(mapVideoLogDto);
  }

  const rows = await runAsSystem("list enterprise video production logs", () =>
    dbListVideoProductionLogs(deps.prisma, {
      organizationId: scope.organizationId,
      userId: effectiveUserId,
      departmentId: input?.departmentId,
      channelId: input?.channelId,
      status: input?.status !== undefined ? toDbVideoStatus(input.status) : undefined,
      from: input?.from ? new Date(input.from) : undefined,
      to: input?.to ? new Date(input.to) : undefined,
      limit: input?.limit,
      offset: input?.offset,
    }),
  );

  return rows.map(mapVideoLogDto);
}

export async function listEnterpriseErrors(
  deps: Pick<RouterDeps, "prisma">,
  scope: EnterpriseActorScope,
  input?: EnterpriseListErrorsInput,
): Promise<SystemErrorLogDto[]> {
  assertEnterpriseRole(scope, ["super_admin"]);

  const rows = await runAsSystem("list enterprise system error logs", () =>
    dbListSystemErrorLogs(deps.prisma, {
      organizationId: scope.organizationId,
      userId: input?.userId,
      source: input?.source !== undefined ? toDbErrorSource(input.source) : undefined,
      severity: input?.severity !== undefined ? toDbErrorSeverity(input.severity) : undefined,
      unresolvedOnly: input?.unresolvedOnly,
      limit: input?.limit,
      offset: input?.offset,
    }),
  );

  return rows.map(mapErrorLogDto);
}

export async function reportEnterpriseError(
  deps: Pick<RouterDeps, "prisma" | "events">,
  scope: EnterpriseActorScope,
  input: EnterpriseReportErrorInput,
): Promise<SystemErrorLogDto> {
  const scrubbedContext = scrubErrorContext(input.contextJson);

  const created = await runAsSystem("create enterprise system error log", () =>
    dbCreateSystemErrorLog(deps.prisma, {
      organizationId: scope.organizationId,
      userId: scope.userId,
      clientEventId: input.clientEventId,
      source: toDbErrorSource(input.source),
      severity: toDbErrorSeverity(input.severity),
      code: input.code,
      message: input.message,
      contextJson: scrubbedContext,
      occurredAt: input.occurredAt ? new Date(input.occurredAt) : undefined,
    }),
  );

  void deps.events?.publishOrganizationChange?.(scope.organizationId);

  return mapErrorLogDto(created.log);
}
