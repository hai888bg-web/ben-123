import type { JobPublisher } from "@rakazo/adapter-kit";
import { routineWakeupJob } from "@rakazo/adapter-kit";
import { isHtgDailyRoutineName, isOneShotRoutineCrons, nextCronDateAcross } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { getHtgNativeScope, htgRead, htgScopeKey } from "./htg-native-scope.js";
import { runBeforeEnd } from "./routine-end.js";

export type DailyState =
  | "UNKNOWN"
  | "READY"
  | "STARTING"
  | "RUNNING"
  | "BLOCKED"
  | "COMPLETE"
  | "RETRY";

export type DailyRun = {
  status: string;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
};

const dailyUnknown = (reason: string) => ({
  state: "UNKNOWN" as DailyState,
  reason,
  total: 0,
  completed: 0,
  active: 0,
  blocked: 0,
});

export type DailyStatus = ReturnType<typeof dailyUnknown>;

const dailyWorking = new Set([
  ..."QUEUED RESEARCHING ASSET_READY ANALYZING WAITING_EDIT_PLAN".split(" "),
  ..."RENDERING RETRY_WAIT QC READY_FOR_PUBLISH UPLOADING".split(" "),
]);
const dailyDone = new Set(["UPLOADED_UNLISTED", "PUBLISHED", "SCHEDULED_PENDING_RELEASE"]);
const dailyBlocked = (s: string) => s.startsWith("BLOCKED_") || s === "FAILED" || s === "CANCELLED";
const vietnamDay = (when: number) => new Date(when + 7 * 3600_000).toISOString().slice(0, 10);

export type DailyPlan = {
  date?: string;
  status?: string;
  total_videos_per_day?: number;
  manual_phase?: string;
  slots?: {
    job_id?: string;
    job_slot?: string;
    job_state?: string;
    internal_schedule_verified?: boolean;
    eligible?: boolean;
    upload_complete_by?: string;
  }[];
};

export type DailyBridge = {
  worker_heartbeat?: number;
  production_enabled?: boolean;
  production_plan?: DailyPlan;
  manual_plan?: DailyPlan;
  jobs?: { mode: string; slot: string; state: string; internal_schedule_verified?: boolean }[];
};

export function dailyWorkflowView(
  snap: DailyBridge,
  last: DailyRun | null,
  running: DailyRun | null,
  now = Date.now(),
): DailyStatus {
  const beat = Number(snap.worker_heartbeat) * 1000;
  if (
    !Number.isFinite(beat) ||
    beat > now + 5000 ||
    now - beat >= 90_000 ||
    !Array.isArray(snap.jobs)
  )
    return dailyUnknown("Không xác minh được trạng thái worker. Nút tạm khóa.");
  const plan = snap.manual_plan ?? snap.production_plan;
  const day = vietnamDay(now);
  const slots =
    (snap.manual_plan || plan?.date === day) && Array.isArray(plan?.slots) ? plan.slots : [];
  const total = slots.length;
  // Scope active work to today's production slots so unrelated preview jobs or failed slots never hold Start.
  const slotSet = new Set(slots.map((s) => s.job_slot).filter((s): s is string => Boolean(s)));
  const known = new Map<string, string>();
  let active = 0;
  for (const j of snap.jobs) {
    if (j?.mode !== "production" || typeof j.slot !== "string" || typeof j.state !== "string")
      continue;
    const state =
      j.state === "READY_FOR_PUBLISH" && j.internal_schedule_verified === true
        ? "SCHEDULED_PENDING_RELEASE"
        : j.state;
    known.set(j.slot, state);
    if (slotSet.has(j.slot) && dailyWorking.has(state)) active++;
  }
  const current = slots.map(
    (slot) =>
      known.get(slot.job_slot ?? "") ??
      (slot.job_state === "READY_FOR_PUBLISH" && slot.internal_schedule_verified === true
        ? "SCHEDULED_PENDING_RELEASE"
        : slot.job_state) ??
      "",
  );
  const completed = current.filter((s) => dailyDone.has(s)).length;
  const missed = current.filter((s) => s === "MISSED").length;
  const blocked = current.filter(dailyBlocked).length;
  const pendingEligible = slots.filter(
    (slot, i) =>
      !current[i] && slot.eligible === true && Date.parse(slot.upload_complete_by ?? "") >= now,
  );
  const pick = (): [DailyState, string] => {
    if (active || current.some((s) => dailyWorking.has(s)))
      return [
        "RUNNING",
        "Worker đang xử lý video. Lịch không tạo lượt mới khi lượt thủ công chưa đủ.",
      ];
    if (total > 0 && total === completed)
      return [
        "COMPLETE",
        "Đã chuẩn bị đủ video và lịch. Không tạo trùng slot; xuất bản chỉ khi được phép.",
      ];
    if (running)
      return [
        running.status === "waiting_input" || running.status === "waiting_takeover"
          ? "BLOCKED"
          : "STARTING",
        "Sỹ đang khởi động quy trình; chưa xác nhận có job sản xuất.",
      ];
    if (plan?.status !== "READY")
      return ["BLOCKED", "Chưa đọc được kế hoạch kênh đang chọn từ Duy."];
    if (!snap.manual_plan && plan.date !== day)
      return ["UNKNOWN", "Đang đồng bộ kế hoạch ngày mới."];
    const invalid =
      typeof plan.total_videos_per_day !== "number" ||
      plan.total_videos_per_day !== total ||
      new Set(slots.map((s) => s.job_slot)).size !== total ||
      slots.some((s) => !s.job_slot);
    if (invalid) return ["UNKNOWN", "Kế hoạch ngày chưa nhất quán. Nút tạm khóa."];
    if (!total) return ["BLOCKED", "Chưa có kênh được chọn."];
    if (snap.production_enabled !== true)
      return ["BLOCKED", "Backend chưa cho phép sản xuất. Chờ xử lý điều kiện thiết lập."];
    if (pendingEligible.length === 0) {
      if (missed > 0 && blocked === 0 && completed + missed === total)
        return ["BLOCKED", "Đã lỡ khung giờ đăng của slot còn lại. Không tự động dời lịch."];
      if (blocked > 0) return ["BLOCKED", "Có job lỗi và không còn slot đủ điều kiện để chạy."];
      if (missed > 0)
        return ["BLOCKED", "Đã lỡ khung giờ đăng và không còn slot đủ điều kiện trong ngày."];
      return ["BLOCKED", "Không còn slot chưa tạo đủ thời hạn trong ngày."];
    }
    if (last && vietnamDay(last.createdAt.getTime()) === day) {
      // The previous run may have submitted a request just before returning.
      if (last.updatedAt.getTime() > beat)
        return ["STARTING", "Chờ worker xác nhận kết quả khởi động."];
      if (plan.manual_phase !== "AVAILABLE")
        return [
          "RETRY",
          "Lượt trước chưa tạo đủ job. Có thể thử lại phần còn thiếu; không báo đã chạy.",
        ];
    }
    if (
      blocked > 0 ||
      missed > 0 ||
      pendingEligible.length < slots.filter((_, i) => !current[i]).length
    )
      return ["RETRY", `Còn ${pendingEligible.length} slot đủ điều kiện có thể chạy độc lập.`];
    return [
      "READY",
      `Bấm để làm ngay ${total} video cho ngày ${plan.date}. Chỉ hoàn thành khi có lịch nội bộ được xác minh hoặc biên nhận xuất bản thật.`,
    ];
  };
  const [state, reason] = pick();
  return { state, reason, total, completed, active, blocked };
}

/**
 * Transitions an HT-Group daily production routine to active recurring schedule ONLY after
 * Cycle 1 (initiated via `htg-daily:` manual start) reaches `COMPLETE` in `status/<scope>.json`
 * and has not been manually updated/paused by the operator after that manual start.
 */
export async function armDailyScheduleAfterCycle1(
  deps: {
    prisma: PrismaClient;
    jobs: Pick<JobPublisher, "enqueue">;
    events?: Pick<ThreadEvents, "append">;
  },
  filter?: { spaceId?: string; userId?: string; botId?: string; routineId?: string },
): Promise<number> {
  if (
    typeof deps.prisma?.routine?.findMany !== "function" ||
    typeof deps.prisma?.routine?.updateMany !== "function" ||
    typeof deps.prisma?.run?.findFirst !== "function" ||
    typeof deps.prisma?.event?.findFirst !== "function"
  ) {
    return 0;
  }

  const candidates = await deps.prisma.routine.findMany({
    where: {
      ...(filter?.spaceId ? { spaceId: filter.spaceId } : {}),
      ...(filter?.userId ? { userId: filter.userId } : {}),
      ...(filter?.botId ? { botId: filter.botId } : {}),
      ...(filter?.routineId ? { id: filter.routineId } : {}),
      active: false,
      bot: { archivedAt: null },
      space: { deletingAt: null, pausedAt: null },
    },
    select: {
      id: true,
      userId: true,
      spaceId: true,
      botId: true,
      threadId: true,
      name: true,
      crons: true,
      timezone: true,
      endsAt: true,
      updatedAt: true,
      bot: { select: { archivedAt: true, thread: { select: { id: true } } } },
      space: { select: { deletingAt: true, pausedAt: true } },
    },
    take: 25,
  });

  let armedCount = 0;
  for (const routine of candidates) {
    if (
      !isHtgDailyRoutineName(routine.name) ||
      !Array.isArray(routine.crons) ||
      routine.crons.length === 0 ||
      isOneShotRoutineCrons(routine.crons) ||
      routine.bot?.archivedAt ||
      routine.space?.deletingAt ||
      routine.space?.pausedAt
    ) {
      continue;
    }

    const nextAt = runBeforeEnd(
      nextCronDateAcross(routine.crons, new Date(), routine.timezone),
      routine.endsAt,
    );
    if (!nextAt) continue;

    const manualRun = await deps.prisma.run.findFirst({
      where: {
        routineId: routine.id,
        userId: routine.userId,
        spaceId: routine.spaceId,
        clientNonce: { startsWith: `routine-run:${routine.userId}:htg-daily:` },
      },
      orderBy: [{ createdAt: "desc" }],
      select: { id: true, createdAt: true },
    });
    if (!manualRun) continue;

    // Respect manual pause/edits performed after the Cycle 1 start was requested.
    const manualUpdated = await deps.prisma.event.findFirst({
      where: {
        spaceId: routine.spaceId,
        botId: routine.botId,
        type: "routine.updated",
        createdAt: { gt: manualRun.createdAt },
        payload: { path: ["routineId"], equals: routine.id },
      },
      select: { id: true },
    });
    if (manualUpdated) continue;

    let snap: DailyBridge;
    try {
      const scopeKey = htgScopeKey(routine.userId, routine.spaceId);
      const grant = await getHtgNativeScope(scopeKey);
      if (grant.bots?.[routine.botId] !== "Sỹ") continue;
      snap = (await htgRead("status", `${scopeKey}.json`, 512_000)) as DailyBridge;
    } catch {
      continue;
    }

    const view = dailyWorkflowView(snap, null, null);
    if (
      view.state !== "COMPLETE" ||
      view.total <= 0 ||
      view.completed !== view.total ||
      view.active !== 0
    ) {
      continue;
    }

    const armed = await deps.prisma.routine.updateMany({
      where: { id: routine.id, active: false, updatedAt: routine.updatedAt },
      data: { active: true, nextRunAt: nextAt, resumeOnRestore: false },
    });
    if (armed.count !== 1) continue;

    await deps.jobs.enqueue(routineWakeupJob(routine.id, nextAt));
    const threadId = routine.threadId ?? routine.bot?.thread?.id ?? null;
    if (threadId && deps.events) {
      await deps.events.append({
        spaceId: routine.spaceId,
        threadId,
        botId: routine.botId,
        type: "routine.updated",
        payload: { routineId: routine.id, active: true, source: "cycle1_complete" },
      });
    }
    armedCount += 1;
  }

  return armedCount;
}
