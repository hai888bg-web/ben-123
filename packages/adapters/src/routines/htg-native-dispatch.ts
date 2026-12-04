/** Bridge events contain only a committed state, never a model-generated prompt. */
import { createHash, randomUUID } from "node:crypto";
import { open, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { abortableDelay } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { spaceTakesWork } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { employeeWorkflowAccountAllowed } from "./employee-workflow-gate.js";
import {
  getHtgNativeScope,
  htgBridgeRoot,
  htgRead,
  htgRemoteBridgeEnabled,
  htgRemoteList,
  htgRemoteWrite,
} from "./htg-native-scope.js";

const KEY = /^[0-9a-f]{64}$/;
const JOB = /^htg-[0-9a-f]{32}$/;
export const HTG_DISPATCH_STATES = new Set([
  "QUEUED",
  "RESEARCHING",
  "WAITING_EDIT_PLAN",
  "RETRY_WAIT",
  "QC",
  "READY_FOR_PUBLISH",
  "UPLOADING",
  "UPLOADED_UNLISTED",
  "BLOCKED_RIGHTS",
  "BLOCKED_RUNTIME",
  "BLOCKED_ASSET",
  "BLOCKED_QC",
  "BLOCKED_TIMEOUT",
  "BLOCKED_UPLOAD_UNCERTAIN",
  "FAILED",
  "PREVIEW_READY",
  "PUBLISHED",
  "MISSED",
]);

export const htgPromptFor = (job: string, state: string, mode: string): string => {
  const normal =
    "Đây là sự kiện thật do HTG worker phát, không phải yêu cầu tạo job mới. Chỉ dùng htg_job_status kiểm chứng đúng job " +
    job +
    " (" +
    mode +
    ", trạng thái " +
    state +
    "). Không tạo job, không gọi MCP, không tự upload hay tự cấp quyền/QC, và tuyệt đối không dùng MEMORY.md hay lời báo cáo AI làm trạng thái job. Không ghi job_id, trạng thái hoặc lỗi job vào remember/MEMORY.md; chỉ đọc job_history khi người dùng hỏi. ";
  if (state === "QUEUED") {
    return (
      normal +
      "Nếu còn QUEUED, dùng htg_job_status theo dõi worker nhặt sang RESEARCHING; tuyệt đối không tạo thêm job trùng."
    );
  }
  if (state === "RESEARCHING") {
    return (
      normal +
      "Nếu còn RESEARCHING, giao Trang đúng một lần qua message_bot với job_id, dùng kho nguồn được xác minh và nộp candidate package; nếu thiếu kho quyền, báo chặn, không bịa nguồn."
    );
  }
  if (state === "WAITING_EDIT_PLAN") {
    return (
      normal +
      "Nếu còn WAITING_EDIT_PLAN, giao Huy đúng một lần qua message_bot với job_id; Huy lấy biên nhận analysis thật, nộp edit plan, không giả render."
    );
  }
  if (state === "RETRY_WAIT") {
    return (
      normal +
      "Nếu còn RETRY_WAIT, kiểm tra retry_stage và wake_at trong htg_job_status; hệ thống đang tự thử lại tối đa 5 lần (mỗi 30 giây), không tạo job mới hoặc giao lại thủ công."
    );
  }
  if (state === "QC") {
    return (
      normal +
      "Nếu còn QC, kiểm tra biên nhận và thiếu gì ở cổng kiểm định độc lập; không tự ký chứng thư."
    );
  }
  if (state === "READY_FOR_PUBLISH" || state === "UPLOADING" || state === "UPLOADED_UNLISTED") {
    return (
      normal +
      "Kiểm tra duy_stage, duy_upload và release_status trong htg_job_status để theo dõi tiến độ bàn giao và tải lên của Duy; không tự upload, không tự đổi lịch đăng."
    );
  }
  if (state === "MISSED") {
    return (
      normal +
      "Slot đã lỡ giờ đăng (MISSED): đọc release_status và duy_upload.detail trong htg_job_status để lấy giờ cấu hình, giờ thực tế và nguyên nhân; báo rõ cho người dùng, tuyệt đối không tự ý dời lịch sang khung giờ khác, không ghi lỗi vào MEMORY.md; lịch sử được lưu tự động."
    );
  }
  if (state.startsWith("BLOCKED_") || state === "FAILED") {
    return (
      normal +
      "Đọc plan_rejection, qc_summary, duy_upload và release_status trong htg_job_status; báo ngắn gọn nguyên nhân thực tế, bot chịu trách nhiệm và các job còn lại không bị ảnh hưởng. Không giao việc mới bừa bãi; lỗi lưu tự động ở job_history; không dùng remember."
    );
  }
  return (
    normal +
    "Báo lại ngắn gọn trạng thái, nguyên nhân thực tế và bot chịu trách nhiệm. Không giao việc mới."
  );
};

async function receipt(key: string, data: unknown) {
  if (htgRemoteBridgeEnabled()) {
    await htgRemoteWrite("wake-receipts", key + ".json", {
      key,
      at: Date.now() / 1000,
      ...(data as object),
    });
    return;
  }
  const dir = path.join(htgBridgeRoot(), "wake-receipts");
  const tmp = path.join(dir, "." + randomUUID() + ".tmp");
  const f = await open(tmp, "wx", 0o600);
  try {
    await f.writeFile(JSON.stringify({ key, at: Date.now() / 1000, ...(data as object) }));
    await f.sync();
  } finally {
    await f.close();
  }
  try {
    await rename(tmp, path.join(dir, key + ".json"));
  } catch (e) {
    await bestEffort("remove wakeup receipt temp file", unlink(tmp));
    throw e;
  }
}

export async function dispatchOne(prisma: PrismaClient, jobs: JobPublisher, key: string) {
  let e: Awaited<ReturnType<typeof htgRead>>;
  try {
    e = await htgRead("wakeups", key + ".json", 8192);
  } catch {
    return;
  }
  if (
    e.version !== 1 ||
    e.key !== key ||
    !KEY.test(e.scope) ||
    !JOB.test(e.job_id) ||
    !HTG_DISPATCH_STATES.has(e.state) ||
    !["preview", "production"].includes(e.mode) ||
    !Number.isSafeInteger(e.seq) ||
    e.seq < 1 ||
    !Number.isFinite(e.at) ||
    !Number.isInteger(e.attempt) ||
    e.attempt < 0
  ) {
    return;
  }
  if (
    createHash("sha256")
      .update([e.scope, e.job_id, e.seq, e.state, e.mode].join("|"))
      .digest("hex") !== key
  ) {
    return;
  }
  const s = await getHtgNativeScope(e.scope);
  const cfg = s.wakeups;
  if (!cfg?.enabled || e.at < cfg.after) return;
  const snap = await htgRead("status", e.scope + ".json", 512_000);
  if (typeof snap.worker_heartbeat !== "number" || Date.now() / 1000 - snap.worker_heartbeat > 90) {
    return;
  }
  const current = snap.jobs?.find((x: { id: string }) => x.id === e.job_id);
  if (
    !current ||
    current.state !== e.state ||
    current.mode !== e.mode ||
    current.attempt !== e.attempt
  ) {
    await receipt(key, { status: "SKIPPED_STALE" });
    return;
  }
  if (e.mode === "production" && !snap.production_enabled) {
    await receipt(key, { status: "DENIED_PRODUCTION_GATE" });
    return;
  }
  const sy = Object.keys(s.bots).find((x) => s.bots[x] === "Sỹ");
  if (!sy) return;
  const routineId = e.mode === "preview" ? cfg.previewRoutineId : cfg.productionRoutineId;
  const routine = await prisma.routine.findFirst({
    where: { id: routineId, userId: s.userId, spaceId: s.spaceId, botId: sy },
    select: {
      id: true,
      active: true,
      modelProvider: true,
      modelId: true,
      thinkingLevel: true,
      bot: { select: { archivedAt: true, thread: { select: { id: true } } } },
      space: { select: { organizationId: true, deletingAt: true } },
    },
  });
  if (
    !routine ||
    routine.bot.archivedAt ||
    !routine.bot.thread ||
    routine.space.deletingAt ||
    (e.mode === "production" && !routine.active)
  ) {
    await receipt(key, { status: "DENIED_ROUTINE" });
    return;
  }
  const member = await prisma.spaceMember.findFirst({
    where: { spaceId: s.spaceId, userId: s.userId, organizationId: routine.space.organizationId },
    select: { id: true },
  });
  const now = new Date();
  const lic = await prisma.employeeLicense.findFirst({
    where: {
      userId: s.userId,
      organizationId: routine.space.organizationId,
      status: "ACTIVE",
      revokedAt: null,
      AND: [
        { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      ],
    },
    select: { id: true },
  });
  // The verified organization owner is not an employee and has no employee license.
  // Employee scopes still require an active license; never grant this exception to members.
  const owner = lic
    ? null
    : await prisma.member.findFirst({
        where: { organizationId: routine.space.organizationId, userId: s.userId, role: "owner" },
        select: { userId: true },
      });
  if (!member || (!lic && !owner) || !(await employeeWorkflowAccountAllowed(prisma, s))) {
    await receipt(key, { status: "DENIED_LICENSE" });
    return;
  }
  const nonce = "htg-state:" + key;
  const find = () =>
    prisma.run.findFirst({
      where: { spaceId: s.spaceId, clientNonce: nonce, userId: s.userId, botId: sy, routineId },
      select: { id: true, status: true },
    });
  let run = await find();
  if (!run) {
    const threadId = routine.bot.thread.id;
    try {
      run = await prisma.$transaction(async (tx) => {
        if (!(await spaceTakesWork(tx, s.spaceId))) throw Error("SPACE_DELETING");
        const again = await tx.routine.findFirst({
          where: {
            id: routineId,
            userId: s.userId,
            spaceId: s.spaceId,
            botId: sy,
            ...(e.mode === "production" ? { active: true } : {}),
          },
          select: { id: true },
        });
        if (!again) throw Error("ROUTINE_CHANGED");
        const prior = await tx.run.findFirst({
          where: { spaceId: s.spaceId, clientNonce: nonce },
          select: { id: true, status: true, userId: true, botId: true, routineId: true },
        });
        if (prior) {
          if (prior.userId !== s.userId || prior.botId !== sy || prior.routineId !== routineId) {
            throw Error("NONCE_CONFLICT");
          }
          return prior;
        }
        const task = await tx.task.create({
          data: {
            spaceId: s.spaceId,
            botId: sy,
            threadId,
            userId: s.userId,
            prompt: htgPromptFor(e.job_id, e.state, e.mode),
            status: "queued",
          },
        });
        return tx.run.create({
          data: {
            spaceId: s.spaceId,
            botId: sy,
            threadId,
            userId: s.userId,
            taskId: task.id,
            status: "queued",
            trigger: "routine",
            routineId,
            clientNonce: nonce,
            ...(routine.modelProvider && routine.modelId
              ? {
                  modelProvider: routine.modelProvider,
                  modelId: routine.modelId,
                  thinkingLevel: routine.thinkingLevel,
                  modelPinned: true,
                }
              : {}),
          },
          select: { id: true, status: true },
        });
      });
    } catch (error) {
      run = await find();
      if (!run) throw error;
    }
  }
  if (run.status === "queued") await wakeRun(jobs, run.id);
  await receipt(key, { status: "RUN_COMMITTED", run_id: run.id });
}

export function startHtgNativeDispatch(
  prisma: PrismaClient,
  jobs: JobPublisher,
  signal: AbortSignal,
) {
  const root = htgBridgeRoot();
  const task = (async () => {
    while (!signal.aborted) {
      try {
        const list = (dir: string) =>
          htgRemoteBridgeEnabled() ? htgRemoteList(dir) : readdir(path.join(root, dir));
        const [items, acks] = await Promise.all([list("wakeups"), list("wake-receipts")]);
        const seen = new Set(acks);
        for (const f of items
          .filter((x) => x.endsWith(".json") && KEY.test(x.slice(0, -5)) && !seen.has(x))
          .sort()
          .slice(0, 20)) {
          if (signal.aborted) break;
          try {
            await dispatchOne(prisma, jobs, f.slice(0, -5));
          } catch (error) {
            getLogger().error("htg native dispatch failed", error);
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          getLogger().error("htg native wakeup poll", error);
        }
      }
      await abortableDelay(5000, signal);
    }
  })();
  return () => task;
}
