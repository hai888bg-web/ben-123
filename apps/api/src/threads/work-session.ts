/**
 * Nối phiên làm việc thật vào đường gửi tin của API.
 *
 * Mỗi việc mới của bot bắt đầu bằng một phiên trong database: phiên đang mở được đo ngữ cảnh
 * bằng token thật đã dùng, lưu bản lưu khi chạm ngưỡng, rồi đóng lại để mở phiên mới. Phiên
 * mới chỉ mang bản ghi chuyển phiên đã cô đặc, không mang tin nhắn hay log của việc cũ.
 */

import type { Actor } from "@rakazo/contracts";
import { DEFAULT_MODEL_CONTEXT_WINDOW } from "@rakazo/contracts";
import type { WorkSessionCloseReason, WorkSessionRow } from "@rakazo/core";
import { DEFAULT_CHECKPOINT_THRESHOLD } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  openWorkSession,
  recordWorkSessionRatio,
  runAsTenant,
  saveWorkSessionCheckpoint,
  workSessionPort,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";

/** Loại phiên: thread chính của bot hay thread dùng chung của nhóm. */
export type SessionKind = "main" | "helper";

/** Một lượt chạy vừa được ghi nhận trong lần gửi này. */
export type SentRun = { id: string; taskId: string | null; botId?: string };

/**
 * Đọc các lượt chạy từ kết quả gửi. Kết quả là hình dạng chưa kiểu ở nơi gọi, nên chỉ nhận
 * mục có `id` và `taskId` đúng kiểu; mục lạ bị bỏ qua thay vì đoán.
 */
export function sentRunsOf(value: unknown): SentRun[] {
  if (!Array.isArray(value)) return [];
  const runs: SentRun[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const id = record.id;
    const taskId = record.taskId;
    if (typeof id !== "string" || id === "") continue;
    if (typeof taskId !== "string" || taskId === "") continue;
    const botId = typeof record.botId === "string" ? record.botId : undefined;
    runs.push(botId === undefined ? { id, taskId } : { id, taskId, botId });
  }
  return runs;
}

export type TrackWorkSessionsInput = {
  threadId: string;
  kind: SessionKind;
  runs: readonly SentRun[];
  /** Bot của thread khi kết quả trả về không kèm `botId` (thread riêng của bot). */
  defaultBotId?: string;
  now?: Date;
};

/** Token thật bot đã dùng trong phiên, cộng từ các bản ghi dùng thật (không phải ước lượng). */
async function usedTokensSince(
  prisma: PrismaClient,
  botId: string,
  openedAt: string,
): Promise<number> {
  const usage = await prisma.usageRecord.aggregate({
    where: { botId, runId: { not: null }, createdAt: { gte: new Date(openedAt) } },
    _sum: { totalTokens: true },
  });
  return usage._sum.totalTokens ?? 0;
}

/** Vì sao phiên cũ đóng: việc đã xong, chạm ngưỡng ngữ cảnh, hay chỉ là chuyển sang việc mới. */
async function closeReasonFor(
  prisma: PrismaClient,
  open: WorkSessionRow,
  measuredRatio: number,
): Promise<WorkSessionCloseReason> {
  if (open.taskId !== null) {
    const task = await prisma.task.findUnique({
      where: { id: open.taskId },
      select: { status: true },
    });
    if (task?.status === "completed") return "task_completed";
  }
  if (measuredRatio >= DEFAULT_CHECKPOINT_THRESHOLD) return "context_threshold";
  return "rotated";
}

/** Bot nhận phiên cho mỗi lượt chạy; một bot chỉ xét một lần dù có nhiều lượt chạy. */
function botOf(run: SentRun, defaultBotId: string | undefined): string | undefined {
  return run.botId ?? defaultBotId;
}

/** Mở (hoặc chuyển) phiên cho một bot khi việc mới bắt đầu. */
async function openForBot(
  prisma: PrismaClient,
  actor: Actor,
  input: TrackWorkSessionsInput,
  botId: string,
  taskId: string,
): Promise<void> {
  const port = workSessionPort(prisma);
  const open = await port.findOpen(botId);
  let reason: WorkSessionCloseReason = "rotated";
  if (open !== null) {
    const usedTokens = await usedTokensSince(prisma, botId, open.openedAt);
    const measured = await recordWorkSessionRatio(prisma, {
      sessionId: open.id,
      usedTokens,
      limitTokens: DEFAULT_MODEL_CONTEXT_WINDOW,
    });
    if (measured.checkpointDue) {
      await saveWorkSessionCheckpoint(prisma, { sessionId: open.id, now: input.now });
    }
    // Cùng một việc thì chỉ ghi nhận ngữ cảnh: phiên đang mở tiếp tục phục vụ việc đó.
    if (open.taskId === taskId) return;
    reason = await closeReasonFor(prisma, open, measured.contextRatio);
  }
  await openWorkSession(prisma, {
    spaceId: actor.spaceId,
    botId,
    threadId: input.threadId,
    taskId,
    kind: input.kind,
    reason,
    now: input.now,
  });
}

/**
 * Ghi nhận phiên cho mọi bot vừa có việc mới trong lần gửi. Lỗi ghi phiên không được làm mất
 * tin nhắn người dùng đã gửi, nên chạy ở chế độ nỗ lực tối đa có ghi log.
 */
export async function trackWorkSessionsForSend(
  prisma: PrismaClient,
  actor: Actor,
  input: TrackWorkSessionsInput,
): Promise<void> {
  const seen = new Set<string>();
  for (const run of input.runs) {
    if (run.taskId === null) continue;
    const botId = botOf(run, input.defaultBotId);
    if (botId === undefined || seen.has(botId)) continue;
    seen.add(botId);
    const taskId = run.taskId;
    await bestEffort(
      `open the work session of bot ${botId}`,
      runAsTenant({ spaceId: actor.spaceId, userId: actor.userId }, () =>
        openForBot(prisma, actor, input, botId, taskId),
      ),
    );
  }
}
