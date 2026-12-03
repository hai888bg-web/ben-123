/**
 * Vòng đời một phiên làm việc: đo ngữ cảnh, quyết định chuyển phiên, và bản ghi chuyển phiên.
 * Toàn bộ tệp là hàm thuần: không I/O, không Prisma, không mạng, không thời gian hệ thống.
 */

export type WorkSessionKind = "chat" | "task" | "recovery" | "daily";
export type WorkSessionState = "active" | "checkpointing" | "rotated" | "closed";

/** Một phiên làm việc. `taskId` là null với phiên trò chuyện, `checkpointId` là null khi chưa lưu. */
export type WorkSession = {
  sessionId: string;
  botId: string;
  taskId: string | null;
  kind: WorkSessionKind;
  createdAt: Date;
  state: WorkSessionState;
  contextUsedTokens: number;
  contextLimitTokens: number;
  checkpointId: string | null;
};

/** Vì sao phải xem lại phiên. */
export type RotationReason =
  | "task_completed"
  | "context_threshold"
  | "context_error_repeat"
  | "daily_rollover"
  | "worker_restart";

export type RotationAction = "keep" | "checkpoint_then_rotate" | "fresh_recovery";

/** Quyết định cho một phiên. `checkpointRequired` chỉ đúng khi phải ghi một bản lưu mới. */
export type RotationDecision = {
  action: RotationAction;
  reason: RotationReason;
  nextKind: WorkSessionKind;
  checkpointRequired: boolean;
  carryOverRequired: boolean;
};

/** Ngưỡng mặc định: chuyển phiên khi ngữ cảnh đã dùng tới một nửa. */
export const DEFAULT_CHECKPOINT_THRESHOLD = 0.5;

/** Số lần lỗi ngữ cảnh giống nhau trở lên thì buộc phiên phục hồi sạch. */
export const CONTEXT_ERROR_REPEAT_LIMIT = 3;

/**
 * Tỉ lệ ngữ cảnh đã dùng. Giới hạn không dương thì trả 0 để không chia cho 0; dùng quá giới hạn
 * vẫn trả tỉ lệ thật (lớn hơn 1) để nơi gọi thấy mức vượt.
 */
export function contextRatio(session: {
  contextUsedTokens: number;
  contextLimitTokens: number;
}): number {
  return session.contextLimitTokens > 0
    ? session.contextUsedTokens / session.contextLimitTokens
    : 0;
}

/** Đã tới ngưỡng chưa. Đúng bằng ngưỡng (50%) thì tính là tới. */
export function shouldCheckpoint(
  session: { contextUsedTokens: number; contextLimitTokens: number },
  options: { threshold?: number } = {},
): boolean {
  const threshold = options.threshold ?? DEFAULT_CHECKPOINT_THRESHOLD;
  return contextRatio(session) >= threshold;
}

/** Phiên đã đóng hoặc đã chuyển thì không chuyển nữa. */
function isFinished(session: WorkSession): boolean {
  return session.state === "closed" || session.state === "rotated";
}

/** Đã có bản lưu dùng được: id có sẵn hoặc đang ghi dở, nên không phải ghi thêm. */
function hasCheckpoint(session: WorkSession): boolean {
  return session.checkpointId !== null || session.state === "checkpointing";
}

/** Còn nhiệm vụ phải mang sang phiên mới. */
function hasOpenTask(session: WorkSession): boolean {
  return session.kind === "task" && session.taskId !== null;
}

function decision(
  session: WorkSession,
  reason: RotationReason,
  action: RotationAction,
): RotationDecision {
  return {
    action,
    reason,
    nextKind: action === "fresh_recovery" ? "recovery" : session.kind,
    checkpointRequired: action === "checkpoint_then_rotate" && !hasCheckpoint(session),
    carryOverRequired: action === "checkpoint_then_rotate",
  };
}

/**
 * Quyết định cho phiên. Việc đã xong thì giữ nguyên; chạm ngưỡng ngữ cảnh thì lưu rồi chuyển;
 * lỗi ngữ cảnh lặp lại thì bắt buộc phiên phục hồi sạch, không thử lại cùng cách.
 */
export function planRotation(session: WorkSession, reason: RotationReason): RotationDecision {
  if (isFinished(session)) return decision(session, reason, "keep");
  switch (reason) {
    case "task_completed":
      return decision(session, reason, "keep");
    case "context_threshold":
      return decision(session, reason, "checkpoint_then_rotate");
    case "context_error_repeat":
      return decision(session, reason, "fresh_recovery");
    case "daily_rollover":
      return decision(
        session,
        reason,
        hasOpenTask(session) ? "checkpoint_then_rotate" : "fresh_recovery",
      );
    case "worker_restart":
      return decision(
        session,
        reason,
        hasOpenTask(session) || session.contextUsedTokens > 0
          ? "checkpoint_then_rotate"
          : "fresh_recovery",
      );
  }
}

/** Các khoá mang hội thoại thô: bản ghi chuyển phiên không bao giờ được có chúng. */
export const RAW_MESSAGE_KEYS = ["messages", "history", "transcript", "turns"] as const;

export type CarryOverInput = {
  readonly summary: string;
  readonly memoryRefs: readonly string[];
  readonly openTaskIds: readonly string[];
};

/** Đầu vào hợp lệ. Thêm khoá tin nhắn là lỗi kiểu; dữ liệu chưa kiểu vẫn bị chặn lúc chạy. */
export type CarryOver = CarryOverInput & Partial<Record<(typeof RAW_MESSAGE_KEYS)[number], never>>;

/** Bản ghi chuyển phiên: chỉ tóm tắt, tham chiếu bộ nhớ và id nhiệm vụ đang mở. */
export type WorkSessionCarryOver = {
  fromSessionId: string;
  summary: string;
  memoryRefs: string[];
  openTaskIds: string[];
};

/** Đầu vào cố mang mảng tin nhắn thô. */
export class RawMessagesInCarryOverError extends Error {
  readonly code = "raw_messages_not_allowed";
  constructor(key: string) {
    super(`Bản ghi chuyển phiên không mang lịch sử tin nhắn: ${key}`);
    this.name = "RawMessagesInCarryOverError";
  }
}

function assertTextList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item === "")) {
    throw new TypeError(`${field} phải là danh sách chuỗi không rỗng`);
  }
  return [...new Set(value as string[])];
}

/**
 * Tạo bản ghi chuyển phiên. Không mang lịch sử tin nhắn: khoá tin nhắn, tóm tắt rỗng hoặc danh
 * sách sai kiểu đều bị từ chối.
 */
export function carryOver(session: WorkSession, input: CarryOver): WorkSessionCarryOver {
  const raw = input as unknown as Record<string, unknown>;
  for (const key of RAW_MESSAGE_KEYS) {
    if (raw[key] !== undefined) throw new RawMessagesInCarryOverError(key);
  }
  const summary = typeof input.summary === "string" ? input.summary.trim() : "";
  if (summary === "") throw new TypeError("Tóm tắt chuyển phiên không được rỗng");
  return {
    fromSessionId: session.sessionId,
    summary,
    memoryRefs: assertTextList(input.memoryRefs, "memoryRefs"),
    openTaskIds: assertTextList(input.openTaskIds, "openTaskIds"),
  };
}

export type ActiveWork = {
  ffmpegRunning: boolean;
  downloadRunning: boolean;
  uploadRunning: boolean;
};

/** Chỉ chuyển phiên khi không còn tiến trình nào đang chạy; còn chạy thì phải hoãn. */
export function isSafeToRotate(activeWork: ActiveWork): boolean {
  return !activeWork.ffmpegRunning && !activeWork.downloadRunning && !activeWork.uploadRunning;
}

/** Đủ lần lỗi ngữ cảnh giống nhau chưa: từ 3 lần trở lên thì buộc phiên phục hồi sạch. */
export function repeatContextError(count: number): boolean {
  return Number.isFinite(count) && count >= CONTEXT_ERROR_REPEAT_LIMIT;
}
