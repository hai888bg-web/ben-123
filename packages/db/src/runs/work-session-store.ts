/**
 * Cài đặt Prisma cho phiên làm việc thật (LỆNH 07.1 mục 2).
 *
 * `core` khai báo cổng `WorkSessionPort` và toàn bộ chuyển trạng thái thuần; tệp này chỉ đọc
 * và ghi bảng `work_sessions`. Khi chuyển phiên, bản lưu được cô đặc từ dữ liệu THẬT của
 * phiên (việc đang làm, các lượt chạy và trạng thái của chúng), không mang tin nhắn hay log.
 */

import { DEFAULT_MODEL_CONTEXT_WINDOW } from "@rakazo/contracts";
import type {
  WorkCheckpoint,
  WorkSessionCarryOver,
  WorkSessionCloseReason,
  WorkSessionPort,
  WorkSessionRow,
  WorkSessionRowKind,
  WorkSessionRowState,
} from "@rakazo/core";
import {
  checkpoint as buildCheckpoint,
  closeSession,
  DEFAULT_CHECKPOINT_THRESHOLD,
  openSession,
  recordRatio,
} from "@rakazo/core";
import { z } from "zod";
import type { PrismaClient } from "../database/client.js";
import { readJsonColumn } from "../database/json-column.js";
import { createRowId } from "../database/row-id.js";
import type { Prisma } from "../generated/prisma/client.js";

/** Client tối thiểu dùng được: client thường hoặc client trong transaction. */
type Client = PrismaClient | Prisma.TransactionClient;

const workCheckpointSchema = z.object({
  sessionId: z.string(),
  summary: z.string(),
  steps: z.array(z.string()),
  evidence: z.array(z.string()),
  learnings: z.array(z.string()),
  openTaskIds: z.array(z.string()),
  createdAt: z.string(),
});

const carryOverSchema = z.object({
  fromSessionId: z.string(),
  summary: z.string(),
  memoryRefs: z.array(z.string()),
  openTaskIds: z.array(z.string()),
});

type WorkSessionDbRow = {
  id: string;
  spaceId: string;
  botId: string;
  threadId: string;
  taskId: string | null;
  kind: string;
  state: string;
  contextRatio: number;
  checkpoint: unknown;
  carryOver: unknown;
  openedAt: Date;
  closedAt: Date | null;
  closedReason: string | null;
};

const OPEN_STATES: WorkSessionRowState[] = ["open", "checkpointing"];

function rowOf(record: WorkSessionDbRow): WorkSessionRow {
  return {
    id: record.id,
    spaceId: record.spaceId,
    botId: record.botId,
    threadId: record.threadId,
    taskId: record.taskId,
    kind: record.kind === "helper" ? "helper" : "main",
    state: record.state as WorkSessionRowState,
    contextRatio: record.contextRatio,
    openedAt: record.openedAt.toISOString(),
    closedAt: record.closedAt === null ? null : record.closedAt.toISOString(),
    closedReason: record.closedReason as WorkSessionCloseReason | null,
  };
}

/** Bản lưu đã có trong phiên, đọc qua schema; phiên chưa có bản lưu thì null. */
function storedCheckpointOf(record: WorkSessionDbRow): WorkCheckpoint | null {
  if (record.checkpoint === null || record.checkpoint === undefined) return null;
  return readJsonColumn(
    workCheckpointSchema,
    record.checkpoint,
    { table: "work_sessions", column: "checkpoint", id: record.id },
    "reject",
  );
}

/** Bản ghi chuyển phiên đã lưu, nếu có. */
export function carryOverOf(record: {
  id: string;
  carryOver: unknown;
}): WorkSessionCarryOver | null {
  if (record.carryOver === null || record.carryOver === undefined) return null;
  return readJsonColumn(
    carryOverSchema,
    record.carryOver,
    { table: "work_sessions", column: "carryOver", id: record.id },
    "reject",
  );
}

/** Prisma không nhận thẳng kiểu của mình cho cột Json, nên chuyển qua kiểu đầu vào của nó. */
function jsonValue(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

/**
 * Cổng lưu trữ cho `core`: chỉ đọc và ghi bảng, không quyết định gì.
 * `id` của phiên do nơi gọi chọn (cuid từ Prisma) để phần thuần kiểm thử được.
 */
export function workSessionPort(prisma: Client): WorkSessionPort {
  return {
    async findOpen(botId) {
      const record = await prisma.workSession.findFirst({
        where: { botId, state: { in: OPEN_STATES } },
        orderBy: { openedAt: "desc" },
      });
      return record === null ? null : rowOf(record as WorkSessionDbRow);
    },
    async insert(row) {
      await prisma.workSession.create({
        data: {
          id: row.id,
          spaceId: row.spaceId,
          botId: row.botId,
          threadId: row.threadId,
          taskId: row.taskId,
          kind: row.kind,
          state: row.state,
          contextRatio: row.contextRatio,
          openedAt: new Date(row.openedAt),
        },
      });
    },
    async saveCheckpoint(row, stored, state) {
      await prisma.workSession.update({
        where: { id: row.id },
        data: { checkpoint: jsonValue(stored), state },
      });
    },
    async recordRatio(row, ratio) {
      await prisma.workSession.update({
        where: { id: row.id },
        data: { contextRatio: ratio.contextRatio, state: ratio.state },
      });
    },
    async close({ session, checkpoint: stored, carryOver: moved, reason }) {
      await prisma.workSession.update({
        where: { id: session.id },
        data: {
          state: session.state,
          closedAt: session.closedAt === null ? null : new Date(session.closedAt),
          closedReason: reason,
          checkpoint: jsonValue(stored),
          carryOver: jsonValue(moved),
        },
      });
    },
  };
}

/** Nội dung cô đặc của một phiên. `summary` bắt buộc, các danh sách thì không. */
export type CheckpointFacts = {
  summary: string;
  steps?: readonly string[];
  evidence?: readonly string[];
  learnings?: readonly string[];
  openTaskIds?: readonly string[];
};

/** Nội dung cô đặc dựng từ dữ liệu thật đang có trong database. */
export type SessionFacts = {
  summary: string;
  steps: string[];
  evidence: string[];
  learnings: string[];
  openTaskIds: string[];
};

const MAX_STEPS = 10;
const MAX_PROMPT_CHARS = 160;

function shorten(text: string, max = MAX_PROMPT_CHARS): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

/**
 * Dựng bộ nhớ cô đặc của phiên từ các lượt chạy thật và việc đang làm. Không lấy nội dung tin
 * nhắn, không lấy văn bản lỗi: chỉ trạng thái lượt chạy, id để tra cứu, và bài học dạng đếm.
 */
export async function condenseSession(
  client: Client,
  session: WorkSessionRow,
): Promise<SessionFacts> {
  const task =
    session.taskId === null
      ? null
      : await client.task.findUnique({
          where: { id: session.taskId },
          select: { prompt: true, status: true },
        });
  const runs = await client.run.findMany({
    where: {
      botId: session.botId,
      threadId: session.threadId,
      ...(session.taskId === null ? {} : { taskId: session.taskId }),
      createdAt: { gte: new Date(session.openedAt) },
    },
    select: { id: true, status: true, createdAt: true },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  const current = await client.workSession.findUnique({
    where: { id: session.id },
    select: { id: true, carryOver: true },
  });
  const priorIds = current ? (carryOverOf(current)?.openTaskIds ?? []) : [];
  const candidateIds = [...new Set([...priorIds, ...(session.taskId ? [session.taskId] : [])])];
  const pending =
    candidateIds.length === 0
      ? []
      : await client.task.findMany({
          where: {
            id: { in: candidateIds },
            spaceId: session.spaceId,
            threadId: session.threadId,
            botId: session.botId,
            status: { notIn: ["completed", "failed", "cancelled"] },
          },
          select: { id: true },
          take: 20,
        });
  const done = runs.filter((run) => run.status === "completed").length;
  const failed = runs.filter((run) => run.status === "failed").length;
  const head = `Phiên làm việc có ${runs.length} lượt chạy, ${done} xong, ${failed} lỗi.`;
  const taskPart = task === null ? "" : ` Việc đang làm: ${shorten(task.prompt)}.`;
  return {
    summary: `${head}${taskPart}`.trim(),
    steps: runs
      .slice(-MAX_STEPS)
      .map(
        (run, index) =>
          `lượt ${runs.length - Math.min(MAX_STEPS, runs.length) + index + 1}: ${run.status}`,
      ),
    evidence: runs.slice(-MAX_STEPS).map((run) => `run:${run.id}`),
    learnings:
      failed === 0
        ? ["phiên chạy không lỗi"]
        : [`${failed} lượt chạy lỗi, phiên mới không thử lại y nguyên`],
    openTaskIds: pending.map((item) => item.id),
  };
}

/** Kết quả mở phiên: phiên mới, và phiên cũ đã đóng kèm bản lưu nếu có. */
export type OpenedWorkSession = {
  session: WorkSessionRow;
  closed: { session: WorkSessionRow; carryOver: WorkSessionCarryOver } | null;
};

/**
 * Mở phiên mới cho một bot. Phiên cũ còn mở thì lưu bản lưu (dùng bản lưu đã có nếu có) và
 * đóng nó với lý do "rotated" trong cùng transaction, rồi mới mở phiên mới. Nhờ vậy mỗi bot
 * luôn chỉ có một phiên mở và nhiệm vụ mới không mang lịch sử cũ.
 */
export async function openWorkSession(
  prisma: PrismaClient,
  input: {
    spaceId: string;
    botId: string;
    threadId: string;
    taskId: string | null;
    kind: WorkSessionRowKind;
    reason?: WorkSessionCloseReason;
    now?: Date;
  },
): Promise<OpenedWorkSession> {
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  return prisma.$transaction(async (tx) => {
    const port = workSessionPort(tx);
    const previous = await port.findOpen(input.botId);
    // A retried run of the same task must not rotate its own session.
    if (
      previous !== null &&
      input.taskId !== null &&
      previous.taskId === input.taskId &&
      input.reason !== "context_threshold"
    ) {
      return { session: previous, closed: null };
    }
    const plan = openSession(previous, {
      id: createRowId(),
      spaceId: input.spaceId,
      botId: input.botId,
      threadId: input.threadId,
      taskId: input.taskId,
      kind: input.kind,
      now: nowIso,
    });
    let closed: OpenedWorkSession["closed"] = null;
    if (previous !== null && plan.rotatedFromSessionId !== null) {
      const record = (await tx.workSession.findUniqueOrThrow({
        where: { id: previous.id },
      })) as WorkSessionDbRow;
      const facts = await condenseSession(tx, previous);
      const existing = storedCheckpointOf(record);
      const stored = existing
        ? { ...existing, openTaskIds: facts.openTaskIds }
        : buildCheckpoint(previous, { ...facts, now: nowIso });
      const reason = input.reason ?? "rotated";
      const closing = closeSession(previous, { reason, checkpoint: stored, now: nowIso });
      const result = {
        ...closing,
        carryOver: { ...closing.carryOver, openTaskIds: facts.openTaskIds },
      };
      await port.close({ ...result, reason });
      closed = result;
    }
    await port.insert(plan.next);
    // A handoff belongs to the same authorized conversation only.
    if (closed !== null && previous?.threadId === input.threadId) {
      await tx.workSession.update({
        where: { id: plan.next.id },
        data: { carryOver: jsonValue(closed.carryOver) },
      });
    }
    return { session: plan.next, closed };
  });
}

/** Record a session when an admitted run actually begins, regardless of its trigger. */
export async function trackWorkSessionForRun(
  prisma: PrismaClient,
  input: {
    spaceId: string;
    botId: string;
    threadId: string;
    taskId: string;
    kind: WorkSessionRowKind;
  },
): Promise<void> {
  const open = await workSessionPort(prisma).findOpen(input.botId);
  let reason: WorkSessionCloseReason = "rotated";
  if (open !== null) {
    // Token records must belong to this session's task and a valid time window,
    // not a concurrent job or a future-dated usage receipt.
    const sessionRuns = await prisma.run.findMany({
      where: {
        botId: input.botId,
        spaceId: open.spaceId,
        threadId: open.threadId,
        ...(open.taskId
          ? { taskId: open.taskId }
          : { createdAt: { gte: new Date(open.openedAt) } }),
      },
      select: { id: true },
    });
    const usage = await prisma.usageRecord.aggregate({
      where: {
        botId: input.botId,
        spaceId: open.spaceId,
        runId: { in: sessionRuns.map((item) => item.id) },
        createdAt: { gte: new Date(open.openedAt), lte: new Date() },
      },
      _sum: { totalTokens: true },
    });
    const measured = await recordWorkSessionRatio(prisma, {
      sessionId: open.id,
      usedTokens: usage._sum.totalTokens ?? 0,
      limitTokens: DEFAULT_MODEL_CONTEXT_WINDOW,
    });
    if (measured.checkpointDue) await saveWorkSessionCheckpoint(prisma, { sessionId: open.id });
    if (open.taskId === input.taskId && !measured.checkpointDue) return;
    const previousTask = open.taskId
      ? await prisma.task.findUnique({ where: { id: open.taskId }, select: { status: true } })
      : null;
    if (previousTask?.status === "completed") reason = "task_completed";
    else if (measured.contextRatio >= DEFAULT_CHECKPOINT_THRESHOLD) reason = "context_threshold";
  }
  await openWorkSession(prisma, { ...input, reason });
}

/**
 * Ghi tỉ lệ ngữ cảnh của phiên đang mở. Chạm ngưỡng thì phiên chuyển sang "checkpointing" và
 * nơi gọi phải lưu bản lưu trước khi chuyển phiên.
 */
export async function recordWorkSessionRatio(
  prisma: PrismaClient,
  input: { sessionId: string; usedTokens: number; limitTokens: number; threshold?: number },
) {
  const record = (await prisma.workSession.findUniqueOrThrow({
    where: { id: input.sessionId },
  })) as WorkSessionDbRow;
  const row = rowOf(record);
  const ratio = recordRatio(row, {
    usedTokens: input.usedTokens,
    limitTokens: input.limitTokens,
    threshold: input.threshold,
  });
  await workSessionPort(prisma).recordRatio(row, ratio);
  return { sessionId: row.id, ...ratio };
}

/**
 * Lưu bản lưu cô đặc cho phiên. Nội dung do nơi gọi truyền (đã cô đặc), hoặc dựng từ dữ liệu
 * thật của phiên. Không lưu lịch sử tin nhắn: phần thuần từ chối ngay từ khoá thô.
 */
export async function saveWorkSessionCheckpoint(
  prisma: PrismaClient,
  input: {
    sessionId: string;
    facts?: CheckpointFacts;
    now?: Date;
  },
): Promise<WorkCheckpoint> {
  const now = input.now ?? new Date();
  const record = (await prisma.workSession.findUniqueOrThrow({
    where: { id: input.sessionId },
  })) as WorkSessionDbRow;
  const row = rowOf(record);
  const facts = input.facts ?? (await condenseSession(prisma, row));
  const stored = buildCheckpoint(row, { ...facts, now: now.toISOString() });
  await workSessionPort(prisma).saveCheckpoint(row, stored, "open");
  return stored;
}

/** Đóng phiên và lưu bản ghi chuyển phiên đã cô đặc. */
export async function closeWorkSession(
  prisma: PrismaClient,
  input: { sessionId: string; reason: WorkSessionCloseReason; now?: Date },
) {
  const now = input.now ?? new Date();
  const record = (await prisma.workSession.findUniqueOrThrow({
    where: { id: input.sessionId },
  })) as WorkSessionDbRow;
  const row = rowOf(record);
  const stored =
    storedCheckpointOf(record) ??
    buildCheckpoint(row, { ...(await condenseSession(prisma, row)), now: now.toISOString() });
  const result = closeSession(row, {
    reason: input.reason,
    checkpoint: stored,
    now: now.toISOString(),
  });
  await workSessionPort(prisma).close({ ...result, reason: input.reason });
  return result;
}

/** Đóng mọi phiên đang mở của một task khi lượt chạy kết thúc vĩnh viễn. */
export async function closeOpenWorkSessionForTask(
  prisma: PrismaClient,
  input: {
    botId: string;
    taskId: string | null | undefined;
    reason: WorkSessionCloseReason;
    now?: Date;
  },
): Promise<void> {
  if (!input.taskId || typeof prisma?.workSession?.findMany !== "function") return;
  const openSessions = await prisma.workSession.findMany({
    where: {
      botId: input.botId,
      taskId: input.taskId,
      state: { in: OPEN_STATES },
    },
    select: { id: true },
  });
  for (const session of openSessions) {
    await closeWorkSession(prisma, {
      sessionId: session.id,
      reason: input.reason,
      now: input.now,
    });
  }
}

/** Các phiên gần nhất của bot, mới nhất trước. */
export async function listWorkSessions(
  prisma: PrismaClient,
  input: { botId: string; limit?: number },
): Promise<WorkSessionRow[]> {
  const records = await prisma.workSession.findMany({
    where: { botId: input.botId },
    orderBy: { openedAt: "desc" },
    take: input.limit ?? 20,
  });
  return records.map((record) => rowOf(record as WorkSessionDbRow));
}

/** Bản lưu và bản ghi chuyển phiên đã lưu của một phiên, để kiểm chứng và hiển thị. */
export async function loadWorkSessionDetails(
  prisma: PrismaClient,
  sessionId: string,
): Promise<{
  session: WorkSessionRow;
  checkpoint: WorkCheckpoint | null;
  carryOver: WorkSessionCarryOver | null;
}> {
  const record = (await prisma.workSession.findUniqueOrThrow({
    where: { id: sessionId },
  })) as WorkSessionDbRow;
  return {
    session: rowOf(record),
    checkpoint: storedCheckpointOf(record),
    carryOver: carryOverOf(record),
  };
}
