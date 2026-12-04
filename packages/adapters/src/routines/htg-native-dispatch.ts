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
  "ASSET_READY",
  "WAITING_EDIT_PLAN",
  "RETRY_WAIT",
  "QC",
  "WAITING_THUMBNAIL",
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

const ACTIVE_OR_WAITING_RUN_STATUSES = new Set([
  "queued",
  "leased",
  "running",
  "waiting_input",
  "waiting_takeover",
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
      "Nếu còn QUEUED, dùng htg_job_status xác nhận worker nhặt sang RESEARCHING rồi kết thúc lượt ngay; tuyệt đối không tạo thêm job trùng."
    );
  }
  if (state === "RESEARCHING") {
    return (
      normal +
      "Nếu còn RESEARCHING, giao Trang hỏi Duy tổng quota ngày, đọc parallel_stock, tải các nguồn đủ quyền 15–30 phút song song theo download_missing. Revision 3 tự cấp nguyên liệu FIFO ngay khi đủ; không đợi cả lô và không nộp lại package đã được cấp; nếu thiếu kho quyền, báo chặn, không bịa nguồn. Sau khi gọi message_bot, báo ngắn trạng thái và kết thúc lượt ngay (không giữ phiên chờ)."
    );
  }
  if (state === "ASSET_READY") {
    return (
      normal +
      "Nguyên liệu đã sẵn sàng (ASSET_READY): kiểm tra admission và tiến độ worker nhặt sang ANALYZING qua htg_job_status; không tạo job trùng và kết thúc lượt ngay sau khi báo ngắn trạng thái."
    );
  }
  if (state === "WAITING_EDIT_PLAN") {
    return (
      normal +
      "Nếu còn WAITING_EDIT_PLAN, giao Huy đúng một lần qua message_bot với job_id; Huy dùng skill bodycam-htgroup trực tiếp, lấy biên nhận analysis thật, nộp edit plan, không giả render. Sau khi gọi message_bot, báo ngắn trạng thái và kết thúc lượt ngay (không giữ phiên chờ)."
    );
  }
  if (state === "RETRY_WAIT") {
    return (
      normal +
      "Nếu còn RETRY_WAIT, kiểm tra retry_stage và wake_at trong htg_job_status; hệ thống đang tự thử lại tối đa 5 lần (mỗi 30 giây), không tạo job mới hoặc giao lại thủ công, kết thúc lượt ngay."
    );
  }
  if (state === "WAITING_THUMBNAIL") {
    return (
      normal +
      "Nếu còn WAITING_THUMBNAIL, giao Trang đúng một lần qua message_bot với job_id để Trang gọi htg_job_submit action thumbnail bằng kết nối API ảnh đã cấu hình. Sỹ chỉ điều phối và kiểm chứng biên nhận; không tự gọi API ảnh. Kết thúc lượt sau khi giao việc, không giao Duy trước READY_FOR_PUBLISH."
    );
  }
  if (state === "QC") {
    return (
      normal +
      "Nếu còn QC, kiểm tra biên nhận và thiếu gì ở cổng kiểm định độc lập trong htg_job_status; không tự ký chứng thư và kết thúc lượt ngay."
    );
  }
  if (state === "READY_FOR_PUBLISH") {
    return (
      normal +
      "Kiểm tra production_evidence (duration_seconds, production_target_met, missing_seconds) tách khỏi QC kỹ thuật, cùng duy_stage, duy_upload, release_status và internal_schedule_verified trong htg_job_status. Nếu thiếu thời lượng, báo số giây thiếu cho Sỹ quyết định bổ sung; không coi QC PASS là nghiệm thu mục tiêu và không tự hủy lịch. Nếu đã đạt mục tiêu và chưa hoàn tất bàn giao/xác minh lịch cho job này, giao Duy đúng một lần qua message_bot kèm job_id để Duy xử lý lịch nội bộ (SCHEDULED_PENDING_RELEASE hoặc xuất bản chỉ khi được phép; không tự đổi lịch hay vượt khóa xuất bản). Sau khi gọi message_bot, báo ngắn trạng thái và kết thúc lượt ngay để hệ thống tự đánh thức khi Duy xong."
    );
  }
  if (state === "UPLOADING" || state === "UPLOADED_UNLISTED") {
    return (
      normal +
      "Kiểm tra duy_stage, duy_upload, release_status và internal_schedule_verified trong htg_job_status để theo dõi tiến độ của Duy; không gửi trùng message_bot cho Duy, không tự upload hay tự đổi lịch. Nếu job đã hoàn tất bàn giao/lịch, báo kết quả từ biên nhận và kết thúc; không ghi vào MEMORY.md."
    );
  }
  if (state === "PUBLISHED" || state === "PREVIEW_READY") {
    return (
      normal +
      "Kiểm tra htg_job_status và biên nhận thật để tổng kết ngắn gọn kết quả, video và trạng thái lịch đăng; không ghi trạng thái hay lỗi job vào MEMORY.md."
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

type WakeReceipt = {
  key?: string;
  at?: number;
  status?: string;
  run_id?: string;
  recovery_attempt?: number;
};

async function readWakeReceipt(key: string): Promise<WakeReceipt | null> {
  try {
    const raw = (await htgRead("wake-receipts", key + ".json", 8192)) as WakeReceipt;
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

export type DispatchOutcome = "settled" | "pending";

const toEpochSeconds = (ts: number): number => (ts > 1e11 ? ts / 1000 : ts);

export async function dispatchOne(
  prisma: PrismaClient,
  jobs: JobPublisher,
  key: string,
): Promise<DispatchOutcome> {
  const existingReceipt = await readWakeReceipt(key);
  if (
    existingReceipt?.status === "SKIPPED_STALE" ||
    existingReceipt?.status === "SKIPPED_UNKNOWN_SCOPE" ||
    existingReceipt?.status === "RUN_COMPLETED" ||
    existingReceipt?.status === "RECOVERY_EXHAUSTED"
  ) {
    return "settled";
  }

  let e: Awaited<ReturnType<typeof htgRead>>;
  try {
    e = await htgRead("wakeups", key + ".json", 8192);
  } catch {
    return "pending";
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
    return "settled";
  }
  if (
    createHash("sha256")
      .update([e.scope, e.job_id, e.seq, e.state, e.mode].join("|"))
      .digest("hex") !== key
  ) {
    return "settled";
  }
  let s: Awaited<ReturnType<typeof getHtgNativeScope>>;
  try {
    s = await getHtgNativeScope(e.scope);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      await receipt(key, { status: "SKIPPED_UNKNOWN_SCOPE" });
      return "settled";
    }
    throw err;
  }
  const cfg = s.wakeups;
  if (
    !cfg?.enabled ||
    !Number.isFinite(cfg.after) ||
    toEpochSeconds(e.at) < toEpochSeconds(cfg.after)
  ) {
    return "settled";
  }
  const snap = await htgRead("status", e.scope + ".json", 512_000);
  if (typeof snap.worker_heartbeat !== "number" || Date.now() / 1000 - snap.worker_heartbeat > 90) {
    return "pending";
  }
  const current = snap.jobs?.find((x: { id: string }) => x.id === e.job_id);
  if (
    !current ||
    current.state !== e.state ||
    current.mode !== e.mode ||
    current.attempt !== e.attempt
  ) {
    await receipt(key, { status: "SKIPPED_STALE" });
    return "settled";
  }

  if (existingReceipt?.status?.startsWith("DENIED_")) {
    if (typeof existingReceipt.at === "number" && Date.now() / 1000 - existingReceipt.at < 30) {
      return "pending";
    }
  }

  let recoveryAttempt = 0;
  if (existingReceipt?.status === "RUN_COMMITTED" && typeof existingReceipt.run_id === "string") {
    const existingRun =
      typeof prisma.run?.findUnique === "function"
        ? await prisma.run.findUnique({
            where: { id: existingReceipt.run_id },
            select: { id: true, status: true },
          })
        : await prisma.run.findFirst({
            where: { id: existingReceipt.run_id },
            select: { id: true, status: true },
          });
    if (existingRun && ACTIVE_OR_WAITING_RUN_STATUSES.has(existingRun.status)) {
      if (existingRun.status === "queued") await wakeRun(jobs, existingRun.id);
      return "pending";
    }
    if (existingRun?.status === "completed") {
      await receipt(key, { status: "RUN_COMPLETED", run_id: existingRun.id });
      return "settled";
    }
    const prevRecovery =
      typeof existingReceipt.recovery_attempt === "number" &&
      Number.isInteger(existingReceipt.recovery_attempt) &&
      existingReceipt.recovery_attempt >= 0
        ? existingReceipt.recovery_attempt
        : 0;
    if (prevRecovery >= 3) {
      await receipt(key, {
        status: "RECOVERY_EXHAUSTED",
        run_id: existingReceipt.run_id,
        recovery_attempt: prevRecovery,
      });
      return "settled";
    }
    recoveryAttempt = prevRecovery + 1;
  }

  if (e.mode === "production" && !snap.production_enabled) {
    await receipt(key, { status: "DENIED_PRODUCTION_GATE" });
    return "pending";
  }
  const sy = Object.keys(s.bots).find((x) => s.bots[x] === "Sỹ");
  if (!sy) return "pending";
  const routineId =
    e.mode === "preview"
      ? cfg.previewRoutineId || cfg.productionRoutineId
      : cfg.productionRoutineId;
  if (!routineId) {
    await receipt(key, { status: "DENIED_ROUTINE" });
    return "pending";
  }
  const routine = await prisma.routine.findFirst({
    where: { id: routineId, userId: s.userId, spaceId: s.spaceId, botId: sy },
    select: {
      id: true,
      active: true,
      updatedAt: true,
      modelProvider: true,
      modelId: true,
      thinkingLevel: true,
      bot: { select: { archivedAt: true, thread: { select: { id: true } } } },
      space: { select: { organizationId: true, deletingAt: true, pausedAt: true } },
    },
  });
  if (
    !routine ||
    routine.bot.archivedAt ||
    !routine.bot.thread ||
    routine.space.deletingAt ||
    routine.space.pausedAt
  ) {
    await receipt(key, { status: "DENIED_ROUTINE" });
    return "pending";
  }
  if (e.mode === "production" && !routine.active) {
    const inManualBatch =
      Array.isArray(snap.manual_plan?.slots) &&
      snap.manual_plan.slots.some(
        (sl: { job_id?: unknown; job_slot?: unknown }) =>
          (typeof sl.job_id === "string" && sl.job_id === e.job_id) ||
          (typeof current.slot === "string" && sl.job_slot === current.slot),
      );
    if (!inManualBatch) {
      const hasRoutineUpdateAfter = async (since: Date | null | undefined): Promise<boolean> => {
        if (!(since instanceof Date)) return false;
        if (routine.updatedAt instanceof Date && routine.updatedAt.getTime() > since.getTime()) {
          return true;
        }
        if (typeof prisma.event?.findFirst !== "function") return false;
        const updated = await prisma.event.findFirst({
          where: {
            spaceId: s.spaceId,
            botId: sy,
            type: "routine.updated",
            createdAt: { gt: since },
            payload: { path: ["routineId"], equals: routine.id },
          },
          select: { id: true },
        });
        return Boolean(updated);
      };

      const activeRun = await prisma.run.findFirst({
        where: {
          routineId,
          userId: s.userId,
          spaceId: s.spaceId,
          status: { in: [...ACTIVE_OR_WAITING_RUN_STATUSES] },
        },
        orderBy: [{ createdAt: "desc" }],
        select: { id: true, createdAt: true },
      });
      const activeAuthorized = activeRun
        ? !(await hasRoutineUpdateAfter(activeRun.createdAt))
        : false;

      let manualAuthorized = false;
      if (!activeAuthorized) {
        const manualRun = await prisma.run.findFirst({
          where: {
            routineId,
            userId: s.userId,
            spaceId: s.spaceId,
            clientNonce: { startsWith: `routine-run:${s.userId}:htg-daily:` },
          },
          orderBy: [{ createdAt: "desc" }],
          select: { id: true, status: true, createdAt: true },
        });
        const manualValid =
          Boolean(manualRun) && manualRun?.status !== "failed" && manualRun?.status !== "cancelled";
        manualAuthorized = manualValid
          ? !(await hasRoutineUpdateAfter(manualRun?.createdAt))
          : false;
      }

      if (!activeAuthorized && !manualAuthorized) {
        await receipt(key, { status: "DENIED_ROUTINE" });
        return "pending";
      }
    }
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
    return "pending";
  }
  const nonce = recoveryAttempt > 0 ? `htg-state:${key}:r${recoveryAttempt}` : `htg-state:${key}`;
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
            bot: { archivedAt: null },
            space: { deletingAt: null, pausedAt: null },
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
  if (run.status === "completed") {
    await receipt(key, {
      status: "RUN_COMPLETED",
      run_id: run.id,
      ...(recoveryAttempt > 0 ? { recovery_attempt: recoveryAttempt } : {}),
    });
    return "settled";
  }
  if (run.status === "queued") await wakeRun(jobs, run.id);
  await receipt(key, {
    status: "RUN_COMMITTED",
    run_id: run.id,
    ...(recoveryAttempt > 0 ? { recovery_attempt: recoveryAttempt } : {}),
  });
  return "pending";
}

export function startHtgNativeDispatch(
  prisma: PrismaClient,
  jobs: JobPublisher,
  signal: AbortSignal,
) {
  const root = htgBridgeRoot();
  const settledKeys = new Set<string>();
  let cursor = 0;
  const batchSize = 50;
  const task = (async () => {
    while (!signal.aborted) {
      try {
        const list = (dir: string) =>
          htgRemoteBridgeEnabled() ? htgRemoteList(dir) : readdir(path.join(root, dir));
        const items = await list("wakeups");
        const unsettled = items
          .filter(
            (x) =>
              x.endsWith(".json") && KEY.test(x.slice(0, -5)) && !settledKeys.has(x.slice(0, -5)),
          )
          .sort();
        const count = Math.min(batchSize, unsettled.length);
        const start = unsettled.length > 0 ? cursor % unsettled.length : 0;
        const batch: string[] = [];
        for (let i = 0; i < count; i++) {
          const item = unsettled[(start + i) % unsettled.length];
          if (item) batch.push(item);
        }
        cursor = unsettled.length > 0 ? (start + count) % unsettled.length : 0;
        for (const f of batch) {
          if (signal.aborted) break;
          const key = f.slice(0, -5);
          try {
            const outcome = await dispatchOne(prisma, jobs, key);
            if (outcome === "settled") settledKeys.add(key);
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
