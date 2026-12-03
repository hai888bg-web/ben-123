import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "../database/client.js";
import { JsonObject, readJsonColumn } from "../database/json-column.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import type { VideoStatus } from "../generated/prisma/enums.js";
import { ChannelNotFoundError, DepartmentNotFoundError } from "./errors.js";

export type VideoMetadata = Record<string, unknown>;

export type CreateVideoProductionLogInput = {
  organizationId: string;
  spaceId?: string | null;
  departmentId?: string | null;
  channelId?: string | null;
  userId: string;
  botId?: string | null;
  runId?: string | null;
  usageRecordId?: string | null;
  clientEventId?: string | null;
  title: string;
  genre: string;
  durationSeconds?: number;
  status?: VideoStatus;
  tokensUsed?: number;
  estimatedCostUsd?: number;
  metadata?: Record<string, unknown>;
  startedAt?: Date | null;
  completedAt?: Date;
};

export type SyncOfflineVideoLogItem = Omit<
  CreateVideoProductionLogInput,
  "organizationId" | "userId"
>;

export type ListVideoProductionLogsInput = {
  organizationId: string;
  userId?: string;
  departmentId?: string;
  channelId?: string;
  status?: VideoStatus;
  from?: Date;
  to?: Date;
  limit?: number;
  offset?: number;
};

export type VideoTelemetrySummary = {
  totalVideos: number;
  totalVideosToday: number;
  completedVideosToday: number;
  avgDurationSeconds: number;
  totalTokensUsed: number;
  totalEstimatedCostUsd: number;
  onlineEmployeesCount: number;
  byGenre: Array<{
    genre: string;
    count: number;
    tokensUsed: number;
    estimatedCostUsd: number;
  }>;
  byChannel: Array<{
    channelId: string | null;
    channelName: string | null;
    count: number;
    tokensUsed: number;
    estimatedCostUsd: number;
  }>;
  byStatus: Array<{
    status: VideoStatus;
    count: number;
  }>;
};

function toJsonInput(value: Record<string, unknown> | undefined): Prisma.InputJsonValue {
  if (!value) return {};
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function parseVideoMetadata(row: { id: string; metadata: unknown }): VideoMetadata {
  return readJsonColumn(
    JsonObject,
    row.metadata,
    { table: "video_production_logs", column: "metadata", id: row.id },
    { fallback: {} },
  );
}

function formatVideoLog<T extends { id: string; metadata: unknown }>(row: T) {
  return {
    ...row,
    metadata: parseVideoMetadata(row),
  };
}

function normalizeClientEventId(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

type VideoLogRefCheck = {
  spaceId?: string | null;
  departmentId?: string | null;
  channelId?: string | null;
  botId?: string | null;
  runId?: string | null;
  usageRecordId?: string | null;
};

async function assertVideoLogReferencesInOrg(
  db: PrismaClient,
  organizationId: string,
  items: VideoLogRefCheck[],
): Promise<void> {
  const spaceIds = new Set<string>();
  const departmentIds = new Set<string>();
  const channelIds = new Set<string>();
  const botIds = new Set<string>();
  const runIds = new Set<string>();
  const usageRecordIds = new Set<string>();

  for (const item of items) {
    if (item.spaceId !== undefined && item.spaceId !== null) spaceIds.add(item.spaceId);
    if (item.departmentId !== undefined && item.departmentId !== null) {
      departmentIds.add(item.departmentId);
    }
    if (item.channelId !== undefined && item.channelId !== null) channelIds.add(item.channelId);
    if (item.botId !== undefined && item.botId !== null) botIds.add(item.botId);
    if (item.runId !== undefined && item.runId !== null) runIds.add(item.runId);
    if (item.usageRecordId !== undefined && item.usageRecordId !== null) {
      usageRecordIds.add(item.usageRecordId);
    }
  }

  const [departments, channels, bots, runs, usageRecords] = await Promise.all([
    departmentIds.size > 0
      ? db.department.findMany({
          where: { id: { in: [...departmentIds] }, organizationId },
          select: { id: true },
        })
      : Promise.resolve([]),
    channelIds.size > 0
      ? db.contentChannel.findMany({
          where: { id: { in: [...channelIds] }, organizationId },
          select: { id: true },
        })
      : Promise.resolve([]),
    botIds.size > 0
      ? db.bot.findMany({
          where: { id: { in: [...botIds] }, space: { organizationId } },
          select: { id: true },
        })
      : Promise.resolve([]),
    runIds.size > 0
      ? db.run.findMany({
          where: { id: { in: [...runIds] }, space: { organizationId } },
          select: { id: true },
        })
      : Promise.resolve([]),
    usageRecordIds.size > 0
      ? db.usageRecord.findMany({
          where: { id: { in: [...usageRecordIds] } },
          select: { id: true, spaceId: true },
        })
      : Promise.resolve([]),
  ]);

  if (departments.length !== departmentIds.size) {
    throw new DepartmentNotFoundError("Department not found in organization.");
  }
  if (channels.length !== channelIds.size) {
    throw new ChannelNotFoundError("Content channel not found in organization.");
  }
  if (bots.length !== botIds.size) {
    throw new ClientError("NOT_FOUND", "Bot not found in organization.", "BOT_NOT_FOUND");
  }
  if (runs.length !== runIds.size) {
    throw new ClientError("NOT_FOUND", "Run not found in organization.", "RUN_NOT_FOUND");
  }
  if (usageRecords.length !== usageRecordIds.size) {
    throw new ClientError(
      "NOT_FOUND",
      "Usage record not found in organization.",
      "USAGE_RECORD_NOT_FOUND",
    );
  }

  const usageSpaceIds = new Set(usageRecords.map((record) => record.spaceId));
  const allSpaceIds = new Set([...spaceIds, ...usageSpaceIds]);
  if (allSpaceIds.size > 0) {
    const spaces = await db.space.findMany({
      where: { id: { in: [...allSpaceIds] }, organizationId },
      select: { id: true },
    });
    const validSpaceIds = new Set(spaces.map((space) => space.id));
    for (const spaceId of spaceIds) {
      if (!validSpaceIds.has(spaceId)) {
        throw new ClientError("NOT_FOUND", "Space not found in organization.", "SPACE_NOT_FOUND");
      }
    }
    for (const usageSpaceId of usageSpaceIds) {
      if (!validSpaceIds.has(usageSpaceId)) {
        throw new ClientError(
          "NOT_FOUND",
          "Usage record not found in organization.",
          "USAGE_RECORD_NOT_FOUND",
        );
      }
    }
  }
}

function buildCreateData(input: CreateVideoProductionLogInput) {
  return {
    organizationId: input.organizationId,
    spaceId: input.spaceId ?? null,
    departmentId: input.departmentId ?? null,
    channelId: input.channelId ?? null,
    userId: input.userId,
    botId: input.botId ?? null,
    runId: input.runId ?? null,
    usageRecordId: input.usageRecordId ?? null,
    clientEventId: normalizeClientEventId(input.clientEventId),
    title: input.title.trim(),
    genre: input.genre.trim(),
    durationSeconds: input.durationSeconds ?? 0,
    status: input.status ?? "IN_PROGRESS",
    tokensUsed: input.tokensUsed ?? 0,
    estimatedCostUsd: input.estimatedCostUsd ?? 0,
    metadata: toJsonInput(input.metadata),
    startedAt: input.startedAt ?? null,
    ...(input.completedAt !== undefined ? { completedAt: input.completedAt } : {}),
  };
}

export async function createVideoProductionLog(
  db: PrismaClient,
  input: CreateVideoProductionLogInput,
) {
  await assertVideoLogReferencesInOrg(db, input.organizationId, [input]);
  const data = buildCreateData(input);
  try {
    const created = await db.videoProductionLog.create({ data });
    return {
      log: formatVideoLog(created),
      deduplicated: false,
    };
  } catch (error) {
    if (data.clientEventId && isUniqueViolation(error)) {
      const existing = await db.videoProductionLog.findFirst({
        where: {
          organizationId: input.organizationId,
          userId: input.userId,
          clientEventId: data.clientEventId,
        },
      });
      if (existing) {
        return {
          log: formatVideoLog(existing),
          deduplicated: true,
        };
      }
    }
    throw error;
  }
}

export async function syncOfflineVideoLogsBatch(
  db: PrismaClient,
  input: {
    organizationId: string;
    userId: string;
    items: SyncOfflineVideoLogItem[];
  },
): Promise<{ submitted: number; inserted: number; deduplicated: number }> {
  if (input.items.length === 0) {
    return { submitted: 0, inserted: 0, deduplicated: 0 };
  }
  await assertVideoLogReferencesInOrg(db, input.organizationId, input.items);
  const seenEventIds = new Set<string>();
  const rows: ReturnType<typeof buildCreateData>[] = [];
  for (const item of input.items) {
    const clientEventId = normalizeClientEventId(item.clientEventId);
    if (clientEventId) {
      if (seenEventIds.has(clientEventId)) continue;
      seenEventIds.add(clientEventId);
    }
    rows.push(
      buildCreateData({
        ...item,
        clientEventId,
        organizationId: input.organizationId,
        userId: input.userId,
      }),
    );
  }
  const result = await db.videoProductionLog.createMany({
    data: rows,
    skipDuplicates: true,
  });
  return {
    submitted: input.items.length,
    inserted: result.count,
    deduplicated: input.items.length - result.count,
  };
}

export async function listVideoProductionLogs(
  db: PrismaClient,
  input: ListVideoProductionLogsInput,
) {
  const completedAtFilter =
    input.from || input.to
      ? {
          ...(input.from ? { gte: input.from } : {}),
          ...(input.to ? { lte: input.to } : {}),
        }
      : undefined;
  const rows = await db.videoProductionLog.findMany({
    where: {
      organizationId: input.organizationId,
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
      ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
      ...(input.channelId !== undefined ? { channelId: input.channelId } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(completedAtFilter ? { completedAt: completedAtFilter } : {}),
    },
    orderBy: [{ completedAt: "desc" }, { createdAt: "desc" }],
    ...(input.limit !== undefined ? { take: input.limit } : {}),
    ...(input.offset !== undefined ? { skip: input.offset } : {}),
    include: {
      user: { select: { id: true, name: true, email: true } },
      channel: { select: { id: true, name: true, platform: true } },
      department: { select: { id: true, name: true, kind: true } },
    },
  });
  return rows.map((row) => formatVideoLog(row));
}

export async function getVideoTelemetrySummary(
  db: PrismaClient,
  input: {
    organizationId: string;
    now?: Date;
    onlineWindowMinutes?: number;
  },
): Promise<VideoTelemetrySummary> {
  const now = input.now ?? new Date();
  const utcDayStart = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0),
  );
  const utcDayEnd = new Date(utcDayStart.getTime() + 86_400_000);
  const heartbeatCutoff = new Date(now.getTime() - (input.onlineWindowMinutes ?? 5) * 60_000);

  const [
    totals,
    totalVideosToday,
    completedVideosToday,
    genreGroups,
    channelGroups,
    statusGroups,
    onlineEmployeesCount,
  ] = await Promise.all([
    db.videoProductionLog.aggregate({
      where: { organizationId: input.organizationId },
      _count: { _all: true },
      _avg: { durationSeconds: true },
      _sum: { tokensUsed: true, estimatedCostUsd: true },
    }),
    db.videoProductionLog.count({
      where: {
        organizationId: input.organizationId,
        completedAt: { gte: utcDayStart, lt: utcDayEnd },
      },
    }),
    db.videoProductionLog.count({
      where: {
        organizationId: input.organizationId,
        status: { in: ["COMPLETED", "PUBLISHED"] },
        completedAt: { gte: utcDayStart, lt: utcDayEnd },
      },
    }),
    db.videoProductionLog.groupBy({
      by: ["genre"],
      where: { organizationId: input.organizationId },
      _count: { _all: true },
      _sum: { tokensUsed: true, estimatedCostUsd: true },
      orderBy: { genre: "asc" },
    }),
    db.videoProductionLog.groupBy({
      by: ["channelId"],
      where: { organizationId: input.organizationId },
      _count: { _all: true },
      _sum: { tokensUsed: true, estimatedCostUsd: true },
      orderBy: { channelId: "asc" },
    }),
    db.videoProductionLog.groupBy({
      by: ["status"],
      where: { organizationId: input.organizationId },
      _count: { _all: true },
      orderBy: { status: "asc" },
    }),
    db.employeeLicense.count({
      where: {
        organizationId: input.organizationId,
        status: "ACTIVE",
        lastHeartbeatAt: { gte: heartbeatCutoff },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
    }),
  ]);

  const channelIds = channelGroups
    .map((group) => group.channelId)
    .filter((id): id is string => id !== null);
  const channels =
    channelIds.length > 0
      ? await db.contentChannel.findMany({
          where: { id: { in: channelIds }, organizationId: input.organizationId },
          select: { id: true, name: true },
        })
      : [];
  const channelNames = new Map(channels.map((channel) => [channel.id, channel.name]));

  return {
    totalVideos: totals._count._all,
    totalVideosToday,
    completedVideosToday,
    avgDurationSeconds: totals._avg.durationSeconds ?? 0,
    totalTokensUsed: totals._sum.tokensUsed ?? 0,
    totalEstimatedCostUsd: totals._sum.estimatedCostUsd ?? 0,
    onlineEmployeesCount,
    byGenre: genreGroups.map((group) => ({
      genre: group.genre,
      count: group._count._all,
      tokensUsed: group._sum.tokensUsed ?? 0,
      estimatedCostUsd: group._sum.estimatedCostUsd ?? 0,
    })),
    byChannel: channelGroups.map((group) => ({
      channelId: group.channelId,
      channelName: group.channelId ? (channelNames.get(group.channelId) ?? null) : null,
      count: group._count._all,
      tokensUsed: group._sum.tokensUsed ?? 0,
      estimatedCostUsd: group._sum.estimatedCostUsd ?? 0,
    })),
    byStatus: statusGroups.map((group) => ({
      status: group.status,
      count: group._count._all,
    })),
  };
}
