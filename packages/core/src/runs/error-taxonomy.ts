/**
 * Phân loại lỗi ba nhóm và bộ nhớ kinh nghiệm sau nhiệm vụ.
 *
 * Nguyên tắc: phân loại chỉ dựa trên mã lỗi có kiểu, không dò chuỗi thông báo.
 * Một mã lạ không bao giờ bị đoán là nhẹ; nó thành lỗi nhóm C để người vận
 * hành xem, vì bỏ qua nhầm còn tệ hơn dừng lại.
 */

/** Nhóm A: chạy lại được; nhóm B: lệch nhỏ, chỉ cảnh báo; nhóm C: hỏng cả nhiệm vụ. */
export type FailureClass = "A_recoverable" | "B_minor" | "C_fatal_for_task";

/** Toàn bộ mã lỗi đã biết. Mọi nơi khác dùng đúng các mã này, không dùng câu chữ. */
export const FAILURE_CODES = [
  // Nhóm A — lỗi tạm thời, chạy lại được.
  "timeout",
  "network_flaky",
  "worker_restarted",
  "temp_file_corrupt",
  "retention_ratio_deviation",
  // Nhóm B — lệch nhỏ, cảnh báo không chặn sản xuất.
  "audio_volume_deviation",
  "font_size_deviation",
  "non_blocking_warning",
  // Nhóm C — phải dừng, không được bỏ qua.
  "source_rights_missing",
  "data_integrity_failed",
  "security_violation",
  "duplicate_publish_risk",
  "source_unrecoverable",
] as const;

export type FailureCode = (typeof FAILURE_CODES)[number];

const FAILURE_CODE_SET: ReadonlySet<string> = new Set(FAILURE_CODES);

/** Nhóm A: lỗi tạm thời của hạ tầng hoặc tệp tạm; nguồn vẫn còn tốt. */
const RECOVERABLE_CODES: ReadonlySet<string> = new Set<FailureCode>([
  "timeout",
  "network_flaky",
  "worker_restarted",
  "temp_file_corrupt",
  "retention_ratio_deviation",
]);

/** Nhóm B: lệch nhỏ trong dung sai, chỉ ghi cảnh báo. */
const MINOR_CODES: ReadonlySet<string> = new Set<FailureCode>([
  "audio_volume_deviation",
  "font_size_deviation",
  "non_blocking_warning",
]);

/**
 * Nhóm C: quyền nguồn, toàn vẹn dữ liệu, bảo mật, nguy cơ đăng trùng và nguồn
 * hỏng không thể phục hồi. Không điều kiện nào trong đây được phép bỏ qua.
 */
export const NEVER_SKIPPABLE_CODES: ReadonlySet<string> = new Set<FailureCode>([
  "source_rights_missing",
  "data_integrity_failed",
  "security_violation",
  "duplicate_publish_risk",
  "source_unrecoverable",
]);

/** Kiểm riêng: mã này có thuộc nhóm tuyệt đối không được bỏ qua hay không. */
export function isNeverSkippable(code: FailureCode | string): boolean {
  return NEVER_SKIPPABLE_CODES.has(code);
}

/** Cấu hình dùng chung; mọi ngưỡng đọc từ đây, không rải số trong hàm. */
export interface TaxonomyConfig {
  /** Dung sai tỷ lệ giữ nguồn, tính bằng điểm phần trăm. Mặc định 5. */
  readonly retentionTolerancePercent?: number;
  /** Mục tiêu giữ nguồn, cận dưới. Mặc định 10%. */
  readonly retentionTargetMinPercent?: number;
  /** Mục tiêu giữ nguồn, cận trên. Mặc định 35%. */
  readonly retentionTargetMaxPercent?: number;
  /** Từ chừng này lần lặp cùng mã thì không được trả "retry". Mặc định 3. */
  readonly retryBlockAfterRepeats?: number;
  /** Từ chừng này lần lặp cùng mã thì chuyển người vận hành. Mặc định 5. */
  readonly escalateAfterRepeats?: number;
}

export const DEFAULT_TAXONOMY_CONFIG = {
  retentionTolerancePercent: 5,
  retentionTargetMinPercent: 10,
  retentionTargetMaxPercent: 35,
  retryBlockAfterRepeats: 3,
  escalateAfterRepeats: 5,
} as const;

type ResolvedConfig = {
  retentionTolerancePercent: number;
  retentionTargetMinPercent: number;
  retentionTargetMaxPercent: number;
  retryBlockAfterRepeats: number;
  escalateAfterRepeats: number;
};

/** Đọc cấu hình truyền vào, thiếu hoặc sai kiểu thì lấy mặc định. */
function resolveConfig(config: TaxonomyConfig): ResolvedConfig {
  const tolerance = finiteOr(
    config.retentionTolerancePercent,
    DEFAULT_TAXONOMY_CONFIG.retentionTolerancePercent,
  );
  const targetMin = finiteOr(
    config.retentionTargetMinPercent,
    DEFAULT_TAXONOMY_CONFIG.retentionTargetMinPercent,
  );
  const targetMax = finiteOr(
    config.retentionTargetMaxPercent,
    DEFAULT_TAXONOMY_CONFIG.retentionTargetMaxPercent,
  );
  const retryBlock = Math.max(
    2,
    Math.trunc(
      finiteOr(config.retryBlockAfterRepeats, DEFAULT_TAXONOMY_CONFIG.retryBlockAfterRepeats),
    ),
  );
  const escalate = Math.max(
    retryBlock,
    Math.trunc(finiteOr(config.escalateAfterRepeats, DEFAULT_TAXONOMY_CONFIG.escalateAfterRepeats)),
  );
  return {
    retentionTolerancePercent: Math.max(0, tolerance),
    retentionTargetMinPercent: Math.min(targetMin, targetMax),
    retentionTargetMaxPercent: Math.max(targetMin, targetMax),
    retryBlockAfterRepeats: retryBlock,
    escalateAfterRepeats: escalate,
  };
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Lỗi đưa vào phân loại: chỉ một mã có kiểu, không phải chuỗi thông báo. */
export interface ClassifiableFailure {
  readonly code: FailureCode;
  /** Chỉ dùng cho mã "retention_ratio_deviation": tỷ lệ giữ nguồn đo được, %. */
  readonly retentionPercent?: number;
}

/** Kết quả đo tỷ lệ giữ nguồn so với mục tiêu và dung sai. */
export interface RetentionVerdict {
  readonly measuredPercent: number;
  readonly targetMinPercent: number;
  readonly targetMaxPercent: number;
  readonly toleratedMinPercent: number;
  readonly toleratedMaxPercent: number;
  /** Nằm trong 10–35%. */
  readonly withinTarget: boolean;
  /** Nằm trong biên mục tiêu ± dung sai (5–40% khi dung sai là 5). */
  readonly withinTolerance: boolean;
}

export interface FailureClassification {
  readonly class: FailureClass;
  readonly code: FailureCode;
  readonly neverSkippable: boolean;
  readonly reason: string;
  /** Chỉ có khi mã là "retention_ratio_deviation". */
  readonly retention?: RetentionVerdict;
}

/**
 * Phân loại một lỗi. Chỉ tra theo mã lỗi; riêng mã lệch tỷ lệ giữ nguồn thì so
 * số đo với mục tiêu ± dung sai trong cấu hình.
 */
export function classify(
  error: ClassifiableFailure,
  context: TaxonomyConfig = {},
): FailureClassification {
  const resolved = resolveConfig(context);
  const code = error.code;

  // Mã lạ (dữ liệu cũ, mã gõ sai): không đoán, đưa vào nhóm C để người xem.
  if (!FAILURE_CODE_SET.has(code)) {
    return {
      class: "C_fatal_for_task",
      code: "data_integrity_failed",
      neverSkippable: true,
      reason: "unknown failure code",
    };
  }

  if (code === "retention_ratio_deviation") {
    const measured = error.retentionPercent;
    // Thiếu số đo thì chưa kết luận được; coi là dữ liệu thiếu, phải xem lại.
    if (typeof measured !== "number" || !Number.isFinite(measured)) {
      return {
        class: "C_fatal_for_task",
        code,
        neverSkippable: true,
        reason: "retention measurement missing",
      };
    }
    return classifyRetention(code, measured, resolved);
  }

  if (NEVER_SKIPPABLE_CODES.has(code)) {
    return {
      class: "C_fatal_for_task",
      code,
      neverSkippable: true,
      reason: "never skippable",
    };
  }

  if (MINOR_CODES.has(code)) {
    return { class: "B_minor", code, neverSkippable: false, reason: "minor deviation" };
  }

  if (RECOVERABLE_CODES.has(code)) {
    return { class: "A_recoverable", code, neverSkippable: false, reason: "transient failure" };
  }

  // Mã đã biết nhưng chưa gán nhóm: cũng phải dừng, không được đoán là nhẹ.
  return {
    class: "C_fatal_for_task",
    code,
    neverSkippable: true,
    reason: "code has no assigned class",
  };
}

/** So tỷ lệ giữ nguồn với mục tiêu 10–35% và biên 5–40% (dung sai 5). */
function classifyRetention(
  code: FailureCode,
  measuredPercent: number,
  config: ResolvedConfig,
): FailureClassification {
  const toleratedMinPercent = config.retentionTargetMinPercent - config.retentionTolerancePercent;
  const toleratedMaxPercent = config.retentionTargetMaxPercent + config.retentionTolerancePercent;
  const withinTarget =
    measuredPercent >= config.retentionTargetMinPercent &&
    measuredPercent <= config.retentionTargetMaxPercent;
  const withinTolerance =
    measuredPercent >= toleratedMinPercent && measuredPercent <= toleratedMaxPercent;
  const retention: RetentionVerdict = {
    measuredPercent,
    targetMinPercent: config.retentionTargetMinPercent,
    targetMaxPercent: config.retentionTargetMaxPercent,
    toleratedMinPercent,
    toleratedMaxPercent,
    withinTarget,
    withinTolerance,
  };
  if (withinTolerance) {
    // Trong biên nhưng ngoài mục tiêu: chỉ cảnh báo, không chặn job.
    return {
      class: "B_minor",
      code,
      neverSkippable: false,
      reason: withinTarget
        ? "retention within target"
        : "retention outside target but within tolerance",
      retention,
    };
  }
  // Vượt biên: bản dựng bị trả lại để cắt lại, chưa hỏng cả nhiệm vụ.
  return {
    class: "A_recoverable",
    code,
    neverSkippable: false,
    reason: "retention outside tolerance",
    retention,
  };
}

/** Hành động được phép sau khi phân loại. */
export type FailureAction =
  | "retry"
  | "retry_with_change"
  | "skip_with_warning"
  | "drop_source_and_replace"
  | "escalate_to_operator";

/** Một lần đã gặp lỗi, dùng để đếm số lần lặp cùng mã. */
export interface FailureAttempt {
  readonly code: FailureCode;
  readonly at?: string | number;
}

export interface FailureHistory {
  readonly attempts?: readonly FailureAttempt[];
}

/**
 * Chọn hành động từ phân loại và lịch sử.
 *
 * Bất biến: nhóm C (và mọi mã không được bỏ qua) luôn chuyển người vận hành,
 * không bao giờ "skip_with_warning". Cùng một mã lặp tới ngưỡng thì không còn
 * "retry" nữa: đổi cách làm, thay nguồn, hoặc chuyển người.
 */
export function decide(
  classification: FailureClassification,
  history: FailureHistory = {},
  context: TaxonomyConfig = {},
): FailureAction {
  const resolved = resolveConfig(context);
  const occurrences = countOccurrences(classification.code, history);

  // Nhóm C không bao giờ được bỏ qua, kể cả khi lịch sử trông vô hại.
  if (
    classification.class === "C_fatal_for_task" ||
    classification.neverSkippable ||
    isNeverSkippable(classification.code)
  ) {
    return "escalate_to_operator";
  }

  if (classification.class === "B_minor") {
    return "skip_with_warning";
  }

  if (occurrences >= resolved.escalateAfterRepeats) {
    return "escalate_to_operator";
  }

  if (occurrences >= resolved.retryBlockAfterRepeats) {
    // Tệp tạm hỏng mãi thì lấy bản khác từ nguồn còn tốt; lỗi khác thì đổi cách.
    return classification.code === "temp_file_corrupt"
      ? "drop_source_and_replace"
      : "retry_with_change";
  }

  // Lệch tỷ lệ ngoài biên: chạy lại y nguyên không sửa được, phải cắt lại.
  if (classification.code === "retention_ratio_deviation") {
    return "retry_with_change";
  }

  return "retry";
}

/** Đếm số lần cùng mã, tính cả lần hiện tại. */
function countOccurrences(code: FailureCode, history: FailureHistory): number {
  const attempts = history.attempts ?? [];
  let total = 1;
  for (const attempt of attempts) {
    if (attempt.code === code) total += 1;
  }
  return total;
}

export type TaskOutcome = "success" | "partial" | "failed";

/**
 * Bộ nhớ sau nhiệm vụ. Chỉ chứa kết luận đã kiểm chứng, không chứa log thô
 * hay nội dung tệp.
 */
export interface TaskExperience {
  readonly taskId: string;
  readonly botId: string;
  readonly accountScopeId: string;
  readonly outcome: TaskOutcome;
  readonly errorsMet: readonly FailureCode[];
  readonly verifiedCauses: readonly string[];
  readonly failedApproaches: readonly string[];
  readonly successfulApproach?: string;
  readonly lessons: readonly string[];
  readonly createdAt: string;
}

export const DEFAULT_MAX_EXPERIENCES = 50;
const MAX_ENTRIES_LIMIT = 500;

export interface AppendExperienceOptions {
  /** Số bản ghi tối đa giữ lại, cắt bản cũ trước. Mặc định 50. */
  readonly maxEntries?: number;
}

/**
 * Thêm một kinh nghiệm vào danh sách, cắt bớt bản cũ, và từ chối bản ghi có
 * trường `rawLog`: bộ nhớ chỉ giữ kết luận, không giữ log thô.
 */
export function appendExperience(
  list: readonly TaskExperience[],
  entry: TaskExperience,
  options: AppendExperienceOptions = {},
): TaskExperience[] {
  if (hasRawLog(entry)) {
    throw new Error("Task experience must not store a raw log; keep only verified conclusions.");
  }
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_EXPERIENCES;
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_ENTRIES_LIMIT) {
    throw new RangeError(`maxEntries must be an integer from 1 to ${MAX_ENTRIES_LIMIT}.`);
  }
  // Sao chép để hàm thuần: sửa mảng gốc sau đó không làm đổi bộ nhớ đã lưu.
  const stored: TaskExperience = {
    taskId: entry.taskId,
    botId: entry.botId,
    accountScopeId: entry.accountScopeId,
    outcome: entry.outcome,
    errorsMet: [...entry.errorsMet],
    verifiedCauses: [...entry.verifiedCauses],
    failedApproaches: [...entry.failedApproaches],
    ...(entry.successfulApproach !== undefined
      ? { successfulApproach: entry.successfulApproach }
      : {}),
    lessons: [...entry.lessons],
    createdAt: entry.createdAt,
  };
  const next = [...list, stored];
  return next.length > maxEntries ? next.slice(next.length - maxEntries) : next;
}

/** Bản ghi có trường `rawLog` hay không, kể cả khi giá trị là undefined. */
function hasRawLog(entry: TaskExperience): boolean {
  return "rawLog" in (entry as unknown as Record<string, unknown>);
}

export interface PromptMemoryOptions {
  /** Số ký tự tối đa được trả về. */
  readonly maxChars: number;
}

const OUTCOME_LABEL: Record<TaskOutcome, string> = {
  success: "completed",
  partial: "partially completed",
  failed: "failed",
};

/**
 * Rút kinh nghiệm thành đoạn ngắn cho lời nhắc. Chỉ dựng từ các trường đã biết
 * nên không bao giờ trả log thô, và cắt đúng `maxChars`.
 */
export function toPromptMemory(experience: TaskExperience, options: PromptMemoryOptions): string {
  const maxChars = options?.maxChars;
  if (!Number.isInteger(maxChars) || maxChars < 0) {
    throw new RangeError("maxChars must be a non-negative integer.");
  }
  if (maxChars === 0) return "";
  return cutTo(promptMemoryText(experience), maxChars);
}

/** Các dòng cô đọng, mỗi dòng một ý, không có nội dung thô. */
function promptMemoryText(experience: TaskExperience): string {
  const lines: string[] = [`Outcome: ${OUTCOME_LABEL[experience.outcome]}`];
  appendList(lines, "Errors met", experience.errorsMet);
  appendList(lines, "Verified causes", experience.verifiedCauses);
  appendList(lines, "Failed approaches", experience.failedApproaches);
  if (experience.successfulApproach !== undefined) {
    const worked = experience.successfulApproach.trim();
    if (worked !== "") lines.push(`What worked: ${worked}`);
  }
  appendList(lines, "Lessons", experience.lessons);
  return lines.join("\n");
}

function appendList(lines: string[], label: string, values: readonly string[]): void {
  const cleaned = values.map((value) => value.trim()).filter((value) => value !== "");
  if (cleaned.length > 0) lines.push(`${label}: ${cleaned.join("; ")}`);
}

/** Cắt đúng `maxChars`, không chẻ đôi một cặp surrogate. */
function cutTo(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  // Ký tự cuối là nửa đầu của cặp surrogate: lùi một để không cắt đôi chữ.
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}
