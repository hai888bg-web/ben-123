/**
 * Phiên làm việc thật trong database: chuyển trạng thái thuần và cổng lưu trữ.
 *
 * Toàn bộ tệp là hàm thuần như `work-session.ts`: không I/O, không Prisma, không đọc giờ hệ
 * thống. Nơi gọi truyền `now` và tự ghi kết quả xuống database qua cổng `WorkSessionPort`.
 *
 * Bất biến quan trọng: phiên mới KHÔNG mang lịch sử tin nhắn của phiên cũ. Bản ghi chuyển
 * phiên chỉ gồm tóm tắt cô đặc, tham chiếu bộ nhớ và id việc còn mở; checkpoint chỉ gồm các
 * khoá trong danh sách cho phép, nên log, lỗi thô và tin nhắn bị từ chối ngay tại đây.
 */

import type { WorkSessionCarryOver } from "./work-session.js";
import {
  carryOver,
  contextRatio,
  RawMessagesInCarryOverError,
  shouldCheckpoint,
} from "./work-session.js";

/** Loại phiên: thread chính của bot hay thread trợ giúp dùng chung. */
export type WorkSessionRowKind = "main" | "helper";

/** Trạng thái phiên: đang mở, đang ghi bản lưu, đã đóng. */
export type WorkSessionRowState = "open" | "checkpointing" | "closed";

/** Vì sao phiên đóng. Ghi lý do thật để người vận hành đọc lại được. */
export type WorkSessionCloseReason =
  | "rotated"
  | "task_completed"
  | "context_threshold"
  | "context_error_repeat"
  | "stopped";

/** Một dòng phiên làm việc đã lưu. Thời điểm là chuỗi ISO 8601 để truyền qua JSON được. */
export type WorkSessionRow = {
  id: string;
  spaceId: string;
  botId: string;
  threadId: string;
  taskId: string | null;
  kind: WorkSessionRowKind;
  state: WorkSessionRowState;
  contextRatio: number;
  openedAt: string;
  closedAt: string | null;
  closedReason: WorkSessionCloseReason | null;
};

/** Bản lưu cô đặc của phiên. Chỉ các khoá này được phép có mặt. */
export type WorkCheckpoint = {
  sessionId: string;
  summary: string;
  steps: string[];
  evidence: string[];
  learnings: string[];
  openTaskIds: string[];
  createdAt: string;
};

/** Các khoá hợp lệ của một bản lưu; khoá khác bị từ chối để không lọt log hay tin nhắn thô. */
export const CHECKPOINT_KEYS = [
  "sessionId",
  "summary",
  "steps",
  "evidence",
  "learnings",
  "openTaskIds",
  "createdAt",
] as const;

/** Khoá gợi ý mang dữ liệu thô, bị từ chối đích danh để thông điệp lỗi dễ hiểu. */
const RAW_DATA_KEYS = ["messages", "history", "transcript", "turns", "logs", "stack"] as const;

/** Giới hạn độ dài để bản lưu là bộ nhớ cô đặc, không phải bản sao hội thoại. */
const MAX_SUMMARY_LENGTH = 600;
const MAX_LIST_ITEMS = 20;
const MAX_LIST_ITEM_LENGTH = 300;

/** Phiên đã đóng thì không chuyển trạng thái nữa. */
export class WorkSessionClosedError extends Error {
  readonly code = "work_session_closed";
  constructor(sessionId: string) {
    super(`Phiên ${sessionId} đã đóng, không chuyển trạng thái nữa`);
    this.name = "WorkSessionClosedError";
  }
}

/** Phiên không còn mở thì không dùng làm phiên hiện tại. */
export function isOpen(row: WorkSessionRow): boolean {
  return row.state === "open" || row.state === "checkpointing";
}

function requireId(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed === "") throw new TypeError(`${field} không được rỗng`);
  return trimmed;
}

/** Một danh sách chuỗi đã cắt khoảng trắng, bỏ trùng, giới hạn số mục và độ dài mục. */
function cleanList(value: readonly string[] | undefined, field: string): string[] {
  if (value === undefined) return [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string") throw new TypeError(`${field} phải là danh sách chuỗi`);
    const item = raw.trim();
    if (item === "") throw new TypeError(`${field} không được có mục rỗng`);
    if (item.length > MAX_LIST_ITEM_LENGTH) {
      throw new TypeError(`${field} có mục dài quá ${MAX_LIST_ITEM_LENGTH} ký tự`);
    }
    seen.add(item);
  }
  const list = [...seen];
  if (list.length > MAX_LIST_ITEMS) {
    throw new TypeError(`${field} quá ${MAX_LIST_ITEMS} mục, cần cô đặc lại`);
  }
  return list;
}

/** Khoá lạ hoặc khoá dữ liệu thô bị từ chối ngay, không im lặng bỏ qua. */
function assertCheckpointKeys(raw: Record<string, unknown>): void {
  for (const key of RAW_DATA_KEYS) {
    if (raw[key] !== undefined) throw new RawMessagesInCarryOverError(key);
  }
  // "now" là tham số thời điểm của lời gọi, không được lưu vào bản lưu.
  const allowed = new Set<string>([...CHECKPOINT_KEYS, "now"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new TypeError(`Bản lưu không nhận khoá lạ: ${key}`);
  }
}

/** Kết quả mở phiên: phiên trước phải đóng (nếu còn mở) rồi mới tới phiên mới. */
export type OpenSessionPlan = {
  rotatedFromSessionId: string | null;
  rotatedAt: string | null;
  next: WorkSessionRow;
};

/**
 * Mở phiên mới cho một bot. Phiên trước còn mở thì kế hoạch trả về yêu cầu đóng nó trước
 * (lý do "rotated") để nơi gọi ghi bản lưu rồi đóng trong cùng transaction. Phiên của bot
 * khác bị từ chối: một phiên chỉ thuộc một bot.
 */
export function openSession(
  previous: WorkSessionRow | null,
  input: {
    id: string;
    spaceId: string;
    botId: string;
    threadId: string;
    taskId: string | null;
    kind: WorkSessionRowKind;
    now: string;
  },
): OpenSessionPlan {
  if (previous !== null && previous.botId !== input.botId) {
    throw new TypeError("Phiên trước thuộc bot khác, không mở tiếp cho bot này");
  }
  const rotated = previous !== null && isOpen(previous) ? previous : null;
  return {
    rotatedFromSessionId: rotated?.id ?? null,
    rotatedAt: rotated === null ? null : input.now,
    next: {
      id: requireId(input.id, "id"),
      spaceId: requireId(input.spaceId, "spaceId"),
      botId: requireId(input.botId, "botId"),
      threadId: requireId(input.threadId, "threadId"),
      taskId: input.taskId === null ? null : requireId(input.taskId, "taskId"),
      kind: input.kind,
      state: "open",
      contextRatio: 0,
      openedAt: input.now,
      closedAt: null,
      closedReason: null,
    },
  };
}

/** Kết quả một lần đo ngữ cảnh: tỉ lệ thật và có phải ghi bản lưu không. */
export type RatioRecord = {
  contextRatio: number;
  checkpointDue: boolean;
  state: WorkSessionRowState;
};

/**
 * Ghi tỉ lệ ngữ cảnh đã dùng. Chạm ngưỡng (mặc định 50%) thì phiên chuyển sang
 * "checkpointing" và nơi gọi phải lưu bản lưu trước khi chuyển phiên.
 */
export function recordRatio(
  row: WorkSessionRow,
  input: { usedTokens: number; limitTokens: number; threshold?: number },
): RatioRecord {
  if (!isOpen(row)) throw new WorkSessionClosedError(row.id);
  const { usedTokens, limitTokens } = input;
  if (!Number.isFinite(usedTokens) || usedTokens < 0) {
    throw new TypeError("usedTokens phải là số hữu hạn không âm");
  }
  if (!Number.isFinite(limitTokens) || limitTokens < 0) {
    throw new TypeError("limitTokens phải là số hữu hạn không âm");
  }
  const measured = { contextUsedTokens: usedTokens, contextLimitTokens: limitTokens };
  const ratio = contextRatio(measured);
  const due = shouldCheckpoint(measured, { threshold: input.threshold });
  return {
    contextRatio: ratio,
    checkpointDue: due,
    state: due ? "checkpointing" : "open",
  };
}

/**
 * Tạo bản lưu cô đặc từ dữ liệu thật của phiên. Tóm tắt rỗng, danh sách sai kiểu và mọi khoá
 * ngoài danh sách cho phép (log, lỗi thô, tin nhắn) đều bị từ chối.
 */
export function checkpoint(
  row: WorkSessionRow,
  input: {
    summary: string;
    steps?: readonly string[];
    evidence?: readonly string[];
    learnings?: readonly string[];
    openTaskIds?: readonly string[];
    now: string;
  },
): WorkCheckpoint {
  if (row.state === "closed") throw new WorkSessionClosedError(row.id);
  assertCheckpointKeys(input as unknown as Record<string, unknown>);
  const summary = typeof input.summary === "string" ? input.summary.trim() : "";
  if (summary === "") throw new TypeError("Tóm tắt bản lưu không được rỗng");
  if (summary.length > MAX_SUMMARY_LENGTH) {
    throw new TypeError(`Tóm tắt bản lưu dài quá ${MAX_SUMMARY_LENGTH} ký tự`);
  }
  return {
    sessionId: row.id,
    summary,
    steps: cleanList(input.steps, "steps"),
    evidence: cleanList(input.evidence, "evidence"),
    learnings: cleanList(input.learnings, "learnings"),
    openTaskIds: cleanList(input.openTaskIds, "openTaskIds"),
    createdAt: input.now,
  };
}

/**
 * Bản ghi chuyển phiên từ bản lưu: tóm tắt, tham chiếu bộ nhớ, id việc còn mở. Không có
 * tin nhắn. Việc đang mở của phiên được mang sang trừ khi phiên đóng vì đã xong việc.
 */
export function buildCarryOver(
  row: WorkSessionRow,
  stored: WorkCheckpoint,
  options: { reason?: WorkSessionCloseReason } = {},
): WorkSessionCarryOver {
  if (stored.sessionId !== row.id) {
    throw new TypeError("Bản lưu thuộc phiên khác, không dùng để chuyển phiên");
  }
  const openTaskIds =
    row.taskId !== null && options.reason !== "task_completed"
      ? [...stored.openTaskIds, row.taskId]
      : stored.openTaskIds;
  return carryOver(
    {
      sessionId: row.id,
      botId: row.botId,
      taskId: row.taskId,
      kind: "task",
      createdAt: new Date(row.openedAt),
      state: "active",
      contextUsedTokens: 0,
      contextLimitTokens: 0,
      checkpointId: stored.sessionId,
    },
    {
      summary: stored.summary,
      memoryRefs: stored.evidence,
      openTaskIds,
    },
  );
}

/** Kết quả đóng phiên: dòng đã đóng, bản lưu và bản ghi chuyển phiên đi kèm. */
export type CloseSessionResult = {
  session: WorkSessionRow;
  checkpoint: WorkCheckpoint;
  carryOver: WorkSessionCarryOver;
};

/**
 * Đóng phiên. Bắt buộc có bản lưu để không mất việc đang dở, và trả kèm bản ghi chuyển phiên
 * đã cô đặc. Phiên đã đóng thì báo lỗi thay vì đóng lần hai.
 */
export function closeSession(
  row: WorkSessionRow,
  input: {
    reason: WorkSessionCloseReason;
    checkpoint: WorkCheckpoint;
    now: string;
  },
): CloseSessionResult {
  if (!isOpen(row)) throw new WorkSessionClosedError(row.id);
  if (input.checkpoint.sessionId !== row.id) {
    throw new TypeError("Bản lưu thuộc phiên khác, không đóng phiên này bằng nó");
  }
  return {
    session: {
      ...row,
      state: "closed",
      closedAt: input.now,
      closedReason: input.reason,
    },
    checkpoint: input.checkpoint,
    carryOver: buildCarryOver(row, input.checkpoint, { reason: input.reason }),
  };
}

/**
 * Cổng lưu trữ: `packages/db` cài đặt bằng Prisma, `core` chỉ khai báo. Nhờ vậy các chuyển
 * trạng thái trên kiểm thử được mà không cần database.
 */
export interface WorkSessionPort {
  /** Phiên đang mở của bot, nếu có. Chỉ một phiên mở cho mỗi bot. */
  findOpen(botId: string): Promise<WorkSessionRow | null>;
  insert(row: WorkSessionRow): Promise<void>;
  /** Ghi bản lưu và tỉ lệ ngữ cảnh rồi đặt trạng thái phiên trong cùng một lần ghi. */
  saveCheckpoint(
    row: WorkSessionRow,
    stored: WorkCheckpoint,
    state: WorkSessionRowState,
  ): Promise<void>;
  recordRatio(row: WorkSessionRow, ratio: RatioRecord): Promise<void>;
  close(result: CloseSessionResult & { reason: WorkSessionCloseReason }): Promise<void>;
}
