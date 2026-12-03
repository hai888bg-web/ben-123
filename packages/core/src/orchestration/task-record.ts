/**
 * Mô hình dữ liệu thuần cho bộ điều hành trung tâm (LỆNH 07).
 *
 * Tệp này KHÔNG đọc/ghi I/O, không đọc giờ hệ thống: mọi hàm nhận `now` từ nơi gọi
 * để kết quả kiểm thử được tất định. Chỉ trạng thái "done" mới là hoàn thành sản
 * xuất, và chỉ khi có đủ bằng chứng đầu ra bắt buộc — `run.completed` không dùng.
 */

/** Vòng đời một việc của bot do bộ điều hành theo dõi. */
export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_input"
  | "blocked"
  | "recovering"
  | "done"
  | "failed";

/** Loại bằng chứng đầu ra; nơi gọi tự chọn danh sách bắt buộc cho từng loại việc. */
export type EvidenceKind = "artifact" | "log" | "screenshot" | "receipt" | "review" | "link";

/** Một mẩu bằng chứng đã có thật, trỏ tới nơi lưu (không chứa bí mật). */
export interface Evidence {
  kind: EvidenceKind;
  /** Đường dẫn hoặc khoá nơi lưu bằng chứng; tuyệt đối không chứa khoá/mật khẩu. */
  uri: string;
  /** Thời điểm bằng chứng được tạo, ISO 8601. */
  createdAt: string;
}

/** Một việc trong sổ điều hành: đủ trường LỆNH 07 bắt buộc. */
export interface TaskRecord {
  /** Mã việc, duy nhất trong sổ điều hành. */
  id: string;
  /** Bot chịu trách nhiệm (Sỹ, Trang, Huy, Duy...). */
  botId: string;
  status: TaskStatus;
  /** Bước đang thực hiện, để người vận hành biết việc dừng ở đâu. */
  currentStep: string;
  /** Điểm lưu để phục hồi; null khi chưa có. */
  checkpointId: string | null;
  /** Số lần đã thử, tính cả lần đầu. */
  attempts: number;
  /** Hạn phải xong, ISO 8601; null khi không đặt hạn. */
  deadlineAt: string | null;
  /** Nhịp tim gần nhất của worker, ISO 8601; null khi chưa từng đập. */
  lastHeartbeatAt: string | null;
  /** Nguyên nhân lỗi gần nhất, dạng người đọc được; null khi không lỗi. */
  errorCause: string | null;
  /** Hành động kế tiếp mà bộ điều hành dự kiến làm. */
  nextAction: string | null;
  /** Bằng chứng đầu ra đã sinh ra, theo thứ tự thời gian. */
  evidence: Evidence[];
  /** Dấu hiệu tiến triển, ví dụ "step:render:3" hoặc số mục đã xong. */
  progressMarker: string | null;
  /** Lần tiến triển thật gần nhất, ISO 8601; khác với nhịp tim. */
  lastProgressAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Kết luận về sức sống của worker so với tiến triển của công việc. */
export type Liveness =
  | "alive_and_progressing"
  | "alive_but_stalled"
  | "dead"
  | "blocked"
  | "finished";

/** Quyết định cho lần thử kế tiếp. */
export type AttemptDecision = "retry" | "escalate_or_replace" | "finished";

/** Mặc định coi một worker không đập nhịp quá 5 phút là đã chết. */
export const DEFAULT_STALE_MS = 5 * 60 * 1000;

/** Trạng thái đã kết thúc, không cần theo dõi sức sống nữa. */
const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ["done", "failed"];

/** Đổi `now` (Date hoặc chuỗi ISO) về chuỗi ISO để lưu trong bản ghi. */
function toIso(now: Date | string): string {
  return now instanceof Date ? now.toISOString() : new Date(now).toISOString();
}

/** Tuổi của một mốc ISO tính bằng ms; null/không đọc được coi là vô hạn. */
function ageMs(at: string | null, nowMs: number): number {
  if (at === null) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(at);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : nowMs - parsed;
}

/**
 * Ghi nhận nhịp tim. Trả bản ghi mới, không sửa bản ghi cũ.
 * Cố ý KHÔNG đụng `lastProgressAt`: worker còn sống không có nghĩa việc đang chạy.
 */
export function heartbeat(record: TaskRecord, now: Date | string): TaskRecord {
  const at = toIso(now);
  return { ...record, lastHeartbeatAt: at, updatedAt: at };
}

/** Ghi nhận tiến triển thật (dấu hiệu công việc nhích lên), trả bản ghi mới. */
export function markProgress(record: TaskRecord, marker: string, now: Date | string): TaskRecord {
  const at = toIso(now);
  return { ...record, progressMarker: marker, lastProgressAt: at, updatedAt: at };
}

/**
 * Phân biệt worker còn sống với công việc đang tiến triển.
 *
 * - "finished": đã done/failed.
 * - "blocked": đang chờ người hoặc bị chặn, không phải worker chết.
 * - "dead": không có nhịp tim, hoặc nhịp tim cũ hơn `staleMs`.
 * - "alive_but_stalled": nhịp tim còn tươi nhưng tiến triển quá cũ (hoặc chưa có).
 * - "alive_and_progressing": nhịp tim và tiến triển đều còn trong hạn.
 *
 * Khi bản ghi chưa từng có `lastProgressAt`, lấy `createdAt` làm mốc tiến triển
 * ban đầu để việc vừa tạo chưa bị coi là treo.
 */
export function liveness(
  record: TaskRecord,
  now: Date | string,
  options: { staleMs?: number; progressStaleMs?: number } = {},
): Liveness {
  if (TERMINAL_TASK_STATUSES.includes(record.status)) return "finished";
  if (record.status === "waiting_input" || record.status === "blocked") return "blocked";

  const nowMs = Date.parse(toIso(now));
  const staleMs = Math.max(0, options.staleMs ?? DEFAULT_STALE_MS);
  const progressStaleMs = Math.max(0, options.progressStaleMs ?? staleMs);

  if (ageMs(record.lastHeartbeatAt, nowMs) > staleMs) return "dead";
  const progressAt = record.lastProgressAt ?? record.createdAt;
  if (ageMs(progressAt, nowMs) > progressStaleMs) return "alive_but_stalled";
  return "alive_and_progressing";
}

/**
 * Quyết định lần thử kế tiếp. Đã dùng hết `maxAttempts` thì không thử lại nữa mà
 * chuyển sang nâng cấp/thay người, để việc hỏng không lặp vô hạn.
 */
export function nextAttempt(
  record: TaskRecord,
  now: Date | string,
  options: { maxAttempts: number },
): AttemptDecision {
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts));
  if (record.status === "done") return "finished";
  if (record.attempts >= maxAttempts) return "escalate_or_replace";
  // `now` chưa dùng ở đây nhưng giữ trong chữ ký để đồng nhất với các hàm khác
  // và để sau này thêm chính sách giãn cách thử lại mà không đổi nơi gọi.
  void now;
  return "retry";
}

/** Việc đã quá hạn chưa; không đặt hạn thì không bao giờ quá hạn. */
export function pastDeadline(record: TaskRecord, now: Date | string): boolean {
  if (record.deadlineAt === null) return false;
  const deadlineMs = Date.parse(record.deadlineAt);
  if (Number.isNaN(deadlineMs)) return false;
  return Date.parse(toIso(now)) > deadlineMs;
}

/**
 * Hoàn thành sản xuất thật: status phải là "done" VÀ có đủ mọi loại bằng chứng
 * bắt buộc. Chỉ "done" là chưa đủ, và `run.completed` không được dùng ở đây.
 */
export function isProductionDone(
  record: TaskRecord,
  requiredEvidence: readonly EvidenceKind[],
): boolean {
  if (record.status !== "done") return false;
  return requiredEvidence.every((kind) => record.evidence.some((item) => item.kind === kind));
}

/** Số liệu tổng hợp cho bảng điều hành. */
export interface TaskSummary {
  total: number;
  /** Worker còn sống và công việc đang nhích lên. */
  running: number;
  /** Worker còn sống nhưng việc không tiến triển. */
  stalled: number;
  /** Worker đã chết (mất nhịp tim quá hạn). */
  dead: number;
  /** Đang chờ người hoặc bị chặn, gồm cả "waiting_input". */
  blocked: number;
  /** Hoàn thành theo trạng thái "done". */
  done: number;
  failed: number;
  queued: number;
  /** Còn thiếu so với chỉ tiêu: max(0, targetCount - done). */
  missing: number;
}

/**
 * Tổng hợp sổ điều hành theo sức sống thật, không chỉ theo trạng thái khai báo.
 * `missing` dùng trạng thái "done" vì nơi gọi ở đây không truyền danh sách bằng
 * chứng bắt buộc; muốn đếm chặt hơn thì lọc trước bằng `isProductionDone`.
 */
export function summarize(
  tasks: readonly TaskRecord[],
  options: { targetCount: number; now?: Date | string; staleMs?: number },
): TaskSummary {
  const now = options.now ?? new Date();
  const summary: TaskSummary = {
    total: tasks.length,
    running: 0,
    stalled: 0,
    dead: 0,
    blocked: 0,
    done: 0,
    failed: 0,
    queued: 0,
    missing: 0,
  };

  for (const task of tasks) {
    if (task.status === "queued") summary.queued += 1;
    if (task.status === "done") summary.done += 1;
    if (task.status === "failed") summary.failed += 1;
    const state = liveness(task, now, { staleMs: options.staleMs });
    if (state === "alive_and_progressing") summary.running += 1;
    else if (state === "alive_but_stalled") summary.stalled += 1;
    else if (state === "dead") summary.dead += 1;
    else if (state === "blocked") summary.blocked += 1;
  }

  const targetCount = Math.max(0, Math.floor(options.targetCount));
  summary.missing = Math.max(0, targetCount - summary.done);
  return summary;
}
