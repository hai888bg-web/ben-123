/** Đồng hồ giám sát: thuần tính toán, không I/O, không setTimeout/setInterval.
 *  Người gọi truyền `now` và dữ liệu quan sát vào, nhận về báo cáo kèm hành động cụ thể.
 *  Mục đích: LỆNH 07 — watchdog phải HÀNH ĐỘNG chứ không chỉ ghi log mỗi phút. */

/** Mốc thời gian quan sát được: epoch ms, chuỗi ISO hoặc Date. */
export type WatchdogTimestamp = number | string | Date;

/** Tập hành động tối thiểu mà watchdog được phép đề xuất. */
export type WatchdogAction =
  | "none"
  | "requeue"
  | "restart_worker"
  | "recover_from_checkpoint"
  | "create_replacement_task"
  | "escalate_to_operator";

/** Vì sao một mục bị đánh dấu; dùng mã ổn định, không phải câu chữ cho người dùng. */
export type WatchdogReason =
  | "idle"
  | "working"
  | "heartbeat_unknown"
  | "heartbeat_stale"
  | "progressing"
  | "no_progress"
  | "process_missing"
  | "blocked"
  | "attempts_exceeded"
  | "output_gap";

/** Job đã kết thúc, không cần watchdog can thiệp nữa. */
export const TERMINAL_JOB_STATUSES = [
  "PUBLISHED",
  "PREVIEW_READY",
  "UPLOADED_UNLISTED",
  "CANCELLED",
  "SUPERSEDED",
] as const;

const STALLED_AFTER_MS = 10 * 60 * 1000;
const BOT_HEARTBEAT_STALE_AFTER_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 3;

/** Nhịp kiểm tra cố định của LỆNH 07: đúng 60 giây. */
export const WATCHDOG_CHECK_INTERVAL_MS = 60 * 1000;

export interface WatchdogOptions {
  /** Job còn tiến trình nhưng không tiến triển quá mốc này thì coi là treo. Mặc định 10 phút. */
  readonly stalledAfterMs?: number;
  /** Bot không có heartbeat trong mốc này thì coi như worker chết. Mặc định 5 phút. */
  readonly botHeartbeatStaleAfterMs?: number;
  /** Số lần thử tối đa trước khi tạo nhiệm vụ thay thế. Mặc định 3. */
  readonly maxAttempts?: number;
}

/** Một bot đang làm việc, theo dữ liệu người gọi quan sát được. */
export interface BotObservation {
  readonly botId: string;
  /** Nhiệm vụ bot đang giữ; null nghĩa là bot đang rảnh. */
  readonly taskId: string | null;
  readonly lastHeartbeatAt: WatchdogTimestamp;
  readonly lastProgressAt: WatchdogTimestamp;
}

/** Một job trong hàng đợi, theo dữ liệu người gọi quan sát được. */
export interface JobObservation {
  readonly jobId: string;
  readonly status: string;
  /** Có tiến trình thật đang chạy trên máy hay không. */
  readonly hasLiveProcess: boolean;
  readonly lastProgressAt: WatchdogTimestamp;
  /** Số lần đã thử; thiếu thì coi như 0. */
  readonly attempts?: number;
}

export interface Observation {
  readonly bots: readonly BotObservation[];
  readonly jobs: readonly JobObservation[];
  readonly completedVideos: number;
  readonly targetVideos: number;
}

/** Kết luận cho một bot, luôn kèm hành động. */
export interface BotReport {
  readonly kind: "bot";
  readonly botId: string;
  readonly taskId: string | null;
  readonly reason: WatchdogReason;
  readonly action: WatchdogAction;
  readonly stalledForMs: number | null;
}

/** Kết luận cho một job, luôn kèm hành động. */
export interface JobReport {
  readonly kind: "job";
  readonly jobId: string;
  readonly status: string;
  readonly reason: WatchdogReason;
  readonly action: WatchdogAction;
  readonly stalledForMs: number | null;
  readonly attempts: number;
}

/** Kết luận cho chỉ tiêu ngày: còn thiếu video mà không còn việc nào đang chạy. */
export interface GoalReport {
  readonly kind: "goal";
  readonly completedVideos: number;
  readonly targetVideos: number;
  readonly missingVideos: number;
  readonly reason: WatchdogReason;
  readonly action: WatchdogAction;
}

export type WatchdogFinding = BotReport | JobReport | GoalReport;

export interface WatchdogReport {
  readonly checkedAt: number;
  readonly nextCheckAt: number;
  /** Bot đang làm việc (kể cả bot khoẻ mạnh). */
  readonly workingBots: readonly BotReport[];
  /** Job có tiến triển thật trong mốc cho phép. */
  readonly progressingJobs: readonly JobReport[];
  /** Job còn tiến trình nhưng không tiến triển quá mốc. */
  readonly stalledJobs: readonly JobReport[];
  /** Job không còn tiến trình xử lý. */
  readonly deadJobs: readonly JobReport[];
  /** Job ở trạng thái BLOCKED. */
  readonly blockedJobs: readonly JobReport[];
  /** Số video đã hoàn thành. */
  readonly completedVideos: number;
  /** Số video còn thiếu so với chỉ tiêu (không âm). */
  readonly missingVideos: number;
  /** Mọi phát hiện cần hành động, tức action khác "none". */
  readonly findings: readonly WatchdogFinding[];
}

/** Một mốc thời gian về epoch ms; không đọc được thì trả null thay vì đoán. */
export function toEpochMs(value: WatchdogTimestamp): number | null {
  const ms =
    value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Trạng thái kết thúc thì watchdog không can thiệp. */
export function isTerminalJobStatus(status: string): boolean {
  const upper = status.trim().toUpperCase();
  return (TERMINAL_JOB_STATUSES as readonly string[]).includes(upper);
}

/** Trạng thái bị chặn: tiền tố BLOCKED, ví dụ BLOCKED_TIMEOUT, BLOCKED_ASSET. */
export function isBlockedJobStatus(status: string): boolean {
  return status.trim().toUpperCase().startsWith("BLOCKED");
}

/** Lần kiểm tra kế tiếp: luôn đúng 60 giây sau `now`. */
export function nextCheckAt(now: WatchdogTimestamp): number {
  const ms = toEpochMs(now);
  return (ms ?? 0) + WATCHDOG_CHECK_INTERVAL_MS;
}

function ageOf(value: WatchdogTimestamp, nowMs: number): number | null {
  const at = toEpochMs(value);
  // Mốc ở tương lai coi như vừa mới cập nhật, không phải treo.
  if (at === null) return null;
  return Math.max(0, nowMs - at);
}

function botReport(bot: BotObservation, nowMs: number, heartbeatStaleAfterMs: number): BotReport {
  // Bot rảnh thì không có gì để khởi động lại.
  if (bot.taskId === null) {
    return {
      kind: "bot",
      botId: bot.botId,
      taskId: null,
      reason: "idle",
      action: "none",
      stalledForMs: null,
    };
  }
  const heartbeatAge = ageOf(bot.lastHeartbeatAt, nowMs);
  // Không có bằng chứng còn sống thì phải coi là chết, không chờ thêm.
  if (heartbeatAge === null) {
    return {
      kind: "bot",
      botId: bot.botId,
      taskId: bot.taskId,
      reason: "heartbeat_unknown",
      action: "restart_worker",
      stalledForMs: null,
    };
  }
  if (heartbeatAge >= heartbeatStaleAfterMs) {
    return {
      kind: "bot",
      botId: bot.botId,
      taskId: bot.taskId,
      reason: "heartbeat_stale",
      action: "restart_worker",
      stalledForMs: heartbeatAge,
    };
  }
  return {
    kind: "bot",
    botId: bot.botId,
    taskId: bot.taskId,
    reason: "working",
    action: "none",
    stalledForMs: heartbeatAge,
  };
}

/** Chọn hành động cho một job theo thứ tự: quá số lần thử, bị chặn, mất tiến trình, treo. */
function jobReport(
  job: JobObservation,
  nowMs: number,
  options: Required<WatchdogOptions>,
): JobReport {
  const attempts =
    Number.isFinite(job.attempts) && (job.attempts ?? 0) > 0 ? (job.attempts as number) : 0;
  const stalledForMs = ageOf(job.lastProgressAt, nowMs);
  const base = {
    kind: "job" as const,
    jobId: job.jobId,
    status: job.status,
    attempts,
    stalledForMs,
  };
  // Quá số lần thử: thử lại chỉ lặp lại lỗi cũ, phải thay nhiệm vụ.
  if (attempts > options.maxAttempts) {
    return { ...base, reason: "attempts_exceeded", action: "create_replacement_task" };
  }
  if (isBlockedJobStatus(job.status)) {
    // BLOCKED là thiếu dữ liệu, quyền hoặc điều kiện: chỉ người vận hành gỡ được.
    return { ...base, reason: "blocked", action: "escalate_to_operator" };
  }
  if (!job.hasLiveProcess) {
    // Không còn tiến trình: đưa lại vào hàng đợi để worker khác nhận.
    return { ...base, reason: "process_missing", action: "requeue" };
  }
  if (stalledForMs !== null && stalledForMs >= options.stalledAfterMs) {
    // Còn tiến trình nhưng không tiến triển: phục hồi từ checkpoint thay vì chạy lại từ đầu.
    return { ...base, reason: "no_progress", action: "recover_from_checkpoint" };
  }
  return { ...base, reason: "progressing", action: "none" };
}

function goalReport(
  observation: Observation,
  missingVideos: number,
  hasInFlightWork: boolean,
): GoalReport {
  const base = {
    kind: "goal" as const,
    completedVideos: observation.completedVideos,
    targetVideos: observation.targetVideos,
    missingVideos,
    reason: "output_gap" as const,
  };
  // Còn thiếu nhưng không còn việc nào chạy: phải tạo nhiệm vụ mới, không chờ thêm.
  if (missingVideos > 0 && !hasInFlightWork) {
    return { ...base, action: "create_replacement_task" };
  }
  return { ...base, action: "none" };
}

/** Kiểm tra một lượt quan sát và trả báo cáo kèm hành động cho từng mục. */
export function audit(
  observation: Observation,
  now: WatchdogTimestamp,
  options: WatchdogOptions = {},
): WatchdogReport {
  const nowMs = toEpochMs(now);
  if (nowMs === null) throw new RangeError("watchdog: now không đọc được");
  const resolved: Required<WatchdogOptions> = {
    stalledAfterMs: options.stalledAfterMs ?? STALLED_AFTER_MS,
    botHeartbeatStaleAfterMs: options.botHeartbeatStaleAfterMs ?? BOT_HEARTBEAT_STALE_AFTER_MS,
    maxAttempts: options.maxAttempts ?? MAX_ATTEMPTS,
  };

  const workingBots = observation.bots.map((bot) =>
    botReport(bot, nowMs, resolved.botHeartbeatStaleAfterMs),
  );
  const progressingJobs: JobReport[] = [];
  const stalledJobs: JobReport[] = [];
  const deadJobs: JobReport[] = [];
  const blockedJobs: JobReport[] = [];
  let inFlightJobs = 0;

  for (const job of observation.jobs) {
    if (isTerminalJobStatus(job.status)) continue;
    inFlightJobs += 1;
    const report = jobReport(job, nowMs, resolved);
    if (report.reason === "blocked" || report.reason === "attempts_exceeded") {
      blockedJobs.push(report);
    } else if (report.reason === "process_missing") {
      deadJobs.push(report);
    } else if (report.reason === "no_progress") {
      stalledJobs.push(report);
    } else {
      progressingJobs.push(report);
    }
  }

  const missingVideos = Math.max(0, observation.targetVideos - observation.completedVideos);
  const goal = goalReport(observation, missingVideos, inFlightJobs > 0);

  // Chỉ những mục có hành động thật mới đánh thức model; mục "none" chỉ để xem.
  const findings: WatchdogFinding[] = [
    ...workingBots,
    ...progressingJobs,
    ...stalledJobs,
    ...deadJobs,
    ...blockedJobs,
  ].filter((finding) => finding.action !== "none");
  if (goal.action !== "none") findings.push(goal);

  return {
    checkedAt: nowMs,
    nextCheckAt: nowMs + WATCHDOG_CHECK_INTERVAL_MS,
    workingBots,
    progressingJobs,
    stalledJobs,
    deadJobs,
    blockedJobs,
    completedVideos: observation.completedVideos,
    missingVideos,
    findings,
  };
}

/** True khi có ít nhất một việc cần hành động; false khi rảnh để khỏi đánh thức model mỗi phút. */
export function shouldWakeModel(report: WatchdogReport): boolean {
  return report.findings.length > 0;
}
