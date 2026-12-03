import type { Prisma, PrismaClient } from "../database/client.js";
import { JsonObject, readJsonColumn } from "../database/json-column.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import type { ErrorSeverity, ErrorSource } from "../generated/prisma/enums.js";
import { SystemErrorLogNotFoundError } from "./errors.js";

export type ErrorContext = Record<string, unknown>;

export type CreateSystemErrorLogInput = {
  organizationId?: string | null;
  userId?: string | null;
  clientEventId?: string | null;
  source: ErrorSource;
  severity?: ErrorSeverity;
  code?: string | null;
  message: string;
  contextJson?: Record<string, unknown>;
  occurredAt?: Date;
};

export type SyncOfflineErrorLogItem = Omit<
  CreateSystemErrorLogInput,
  "organizationId" | "userId"
> & {
  organizationId?: string | null;
  userId?: string | null;
};

export type ListSystemErrorLogsInput = {
  organizationId?: string;
  userId?: string;
  source?: ErrorSource;
  severity?: ErrorSeverity;
  unresolvedOnly?: boolean;
  limit?: number;
  offset?: number;
};

function toJsonInput(value: Record<string, unknown> | undefined): Prisma.InputJsonValue {
  if (!value) return {};
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function parseErrorContext(row: { id: string; contextJson: unknown }): ErrorContext {
  return readJsonColumn(
    JsonObject,
    row.contextJson,
    { table: "system_error_logs", column: "contextJson", id: row.id },
    { fallback: {} },
  );
}

function formatErrorLog<T extends { id: string; contextJson: unknown }>(row: T) {
  return {
    ...row,
    contextJson: parseErrorContext(row),
  };
}

function normalizeClientEventId(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function buildErrorCreateData(input: CreateSystemErrorLogInput) {
  return {
    organizationId: input.organizationId ?? null,
    userId: input.userId ?? null,
    clientEventId: normalizeClientEventId(input.clientEventId),
    source: input.source,
    severity: input.severity ?? "ERROR",
    code: input.code ?? null,
    message: input.message,
    contextJson: toJsonInput(input.contextJson),
    ...(input.occurredAt !== undefined ? { occurredAt: input.occurredAt } : {}),
  };
}

export async function createSystemErrorLog(db: PrismaClient, input: CreateSystemErrorLogInput) {
  const data = buildErrorCreateData(input);
  try {
    const created = await db.systemErrorLog.create({ data });
    return {
      log: formatErrorLog(created),
      deduplicated: false,
    };
  } catch (error) {
    if (data.clientEventId && isUniqueViolation(error)) {
      const existing = await db.systemErrorLog.findFirst({
        where: {
          organizationId: data.organizationId,
          userId: data.userId,
          clientEventId: data.clientEventId,
        },
      });
      if (existing) {
        return {
          log: formatErrorLog(existing),
          deduplicated: true,
        };
      }
    }
    throw error;
  }
}

export async function syncOfflineErrorLogsBatch(
  db: PrismaClient,
  input: {
    organizationId?: string | null;
    userId?: string | null;
    items: SyncOfflineErrorLogItem[];
  },
): Promise<{ submitted: number; inserted: number; deduplicated: number }> {
  if (input.items.length === 0) {
    return { submitted: 0, inserted: 0, deduplicated: 0 };
  }
  const seenKeys = new Set<string>();
  const rows: ReturnType<typeof buildErrorCreateData>[] = [];
  for (const item of input.items) {
    const organizationId =
      item.organizationId !== undefined ? item.organizationId : (input.organizationId ?? null);
    const userId = item.userId !== undefined ? item.userId : (input.userId ?? null);
    const clientEventId = normalizeClientEventId(item.clientEventId);
    if (clientEventId) {
      const dedupeKey = `${organizationId ?? ""}\u0000${userId ?? ""}\u0000${clientEventId}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
    }
    rows.push(
      buildErrorCreateData({
        ...item,
        clientEventId,
        organizationId,
        userId,
      }),
    );
  }
  const result = await db.systemErrorLog.createMany({
    data: rows,
    skipDuplicates: true,
  });
  return {
    submitted: input.items.length,
    inserted: result.count,
    deduplicated: input.items.length - result.count,
  };
}

export async function listSystemErrorLogs(db: PrismaClient, input: ListSystemErrorLogsInput) {
  const rows = await db.systemErrorLog.findMany({
    where: {
      ...(input.organizationId !== undefined ? { organizationId: input.organizationId } : {}),
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.severity !== undefined ? { severity: input.severity } : {}),
      ...(input.unresolvedOnly ? { resolvedAt: null } : {}),
    },
    orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
    ...(input.limit !== undefined ? { take: input.limit } : {}),
    ...(input.offset !== undefined ? { skip: input.offset } : {}),
    include: {
      user: { select: { id: true, name: true, email: true } },
    },
  });
  return rows.map((row) => formatErrorLog(row));
}

export async function resolveSystemErrorLog(
  db: PrismaClient,
  input: { id: string; organizationId: string; resolvedAt?: Date },
) {
  const existing = await db.systemErrorLog.findFirst({
    where: { id: input.id, organizationId: input.organizationId },
    select: { id: true },
  });
  if (!existing) {
    throw new SystemErrorLogNotFoundError();
  }
  const updated = await db.systemErrorLog.update({
    where: { id: existing.id },
    data: { resolvedAt: input.resolvedAt ?? new Date() },
  });
  return formatErrorLog(updated);
}
