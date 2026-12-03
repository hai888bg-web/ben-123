/**
 * Chỉ tiêu sản xuất video: hàm thuần, không đọc tệp, không gọi mạng.
 *
 * Một video chỉ được tính khi có MP4 thật, qua đủ QC bắt buộc, có quyền nguồn và
 * không trùng nội dung với video đã đếm. Video kiểm thử và video đã công khai
 * không bao giờ được tính, trừ khi chính sách xuất bản cho phép rõ ràng.
 */

/** Mã lý do loại video, dùng chung cho báo cáo và nhiệm vụ thay thế. */
export type RejectionReason =
  | "no_mp4"
  | "too_small"
  | "qc_failed"
  | "rights_missing"
  | "duplicate_content"
  | "test_video"
  | "already_published";

/** Codec được coi là MP4 thật; tên lạ bị coi như không có video. */
const VALID_MP4_CODECS: ReadonlySet<string> = new Set(["h264", "h265", "hevc", "av1", "vp9"]);

/**
 * Video ứng viên do bộ dựng bàn giao. Các trường phản ánh bằng chứng đo được,
 * không phải lời khai của bộ dựng.
 */
export interface VideoCandidate {
  id: string;
  hasRealMp4: boolean;
  mp4Bytes: number;
  codec: string;
  durationSec: number;
  qcPassed: boolean;
  qcChecks: Readonly<Record<string, boolean>>;
  contentHash: string;
  sourceRightsCleared: boolean;
  publishedId: string | null;
  /** Đánh dấu video kiểm thử; mặc định coi là video thật. */
  testOnly?: boolean;
}

/** Mức hiển thị khi (nếu) một video được đăng. */
export type PublishVisibility = "private" | "unlisted" | "public";

/** Chính sách xuất bản, phải khai báo rõ chứ không suy ra từ ngữ cảnh. */
export interface PublishPolicy {
  /** Chỉ true khi người vận hành đã cho phép tự đăng. */
  autoPublish: boolean;
  visibility: PublishVisibility;
  /** Có tính video đã công khai vào chỉ tiêu hay không. */
  countPublished: boolean;
  /** Có tính video kiểm thử vào chỉ tiêu hay không. */
  countTestVideos: boolean;
}

/** Mặc định an toàn: không tự đăng, không tính video kiểm thử hay video đã đăng. */
export const DEFAULT_PUBLISH_POLICY: PublishPolicy = {
  autoPublish: false,
  visibility: "private",
  countPublished: false,
  countTestVideos: false,
};

/** Quy tắc đếm, dùng cho cả `counts` và `evaluate`. */
export interface QuotaRules {
  target: number;
  requiredQcChecks: readonly string[];
  minBytes: number;
  publishPolicy?: PublishPolicy;
  /** Hash của các video đã đếm trước đó, để chặn trùng nội dung qua nhiều lượt. */
  countedContentHashes?: ReadonlySet<string>;
}

/** Trạng thái chỉ tiêu. `missingCount` là số video còn thiếu so với `target`. */
export interface QuotaState {
  target: number;
  qualifiedCount: number;
  rejectedCount: number;
  missingCount: number;
}

/** Một video bị loại kèm toàn bộ lý do đo được. */
export interface VideoRejection {
  id: string;
  reasons: readonly RejectionReason[];
}

/** Kết quả đánh giá: trạng thái chỉ tiêu, lý do loại và chính sách xuất bản. */
export interface QuotaEvaluation extends QuotaState {
  qualifiedIds: readonly string[];
  rejections: readonly VideoRejection[];
  publishPolicy: PublishPolicy;
}

/** Hành động kế tiếp cho vòng điều phối. */
export type QuotaAction = "done" | "continue" | "escalate_to_operator";

/** Lựa chọn cho `nextAction`: giới hạn lượt thử và số lượt đã dùng theo khe. */
export interface NextActionOptions {
  maxAttemptsPerSlot: number;
  attemptsBySlot: Readonly<Record<string, number>>;
}

function normalizedCodec(codec: string): string {
  return codec.trim().toLowerCase();
}

/** Policy phải thật sự an toàn: không tự đăng công khai khi chưa được phép. */
function resolvedPolicy(rules: QuotaRules): PublishPolicy {
  const policy = rules.publishPolicy ?? DEFAULT_PUBLISH_POLICY;
  if (policy.visibility === "public" && !policy.autoPublish) {
    // Đăng công khai mà không bật tự đăng là cấu hình mâu thuẫn: hạ về riêng tư.
    return { ...policy, visibility: "private" };
  }
  return policy;
}

/**
 * Trả về danh sách lý do loại video. Rỗng nghĩa là video được tính.
 * `countedHashes` là các hash đã được đếm trước video này.
 */
function rejectionReasons(
  candidate: VideoCandidate,
  rules: QuotaRules,
  countedHashes: ReadonlySet<string>,
  policy: PublishPolicy,
): RejectionReason[] {
  const reasons: RejectionReason[] = [];
  if (!policy.countTestVideos && candidate.testOnly === true) {
    reasons.push("test_video");
  }
  if (!policy.countPublished && candidate.publishedId !== null) {
    reasons.push("already_published");
  }
  const hasMp4 =
    candidate.hasRealMp4 &&
    candidate.mp4Bytes > 0 &&
    VALID_MP4_CODECS.has(normalizedCodec(candidate.codec));
  if (!hasMp4) {
    reasons.push("no_mp4");
  } else if (candidate.mp4Bytes < rules.minBytes) {
    reasons.push("too_small");
  }
  const required = rules.requiredQcChecks;
  const qcOk = candidate.qcPassed && required.every((name) => candidate.qcChecks[name] === true);
  if (!qcOk) {
    reasons.push("qc_failed");
  }
  if (!candidate.sourceRightsCleared) {
    reasons.push("rights_missing");
  }
  if (candidate.contentHash.length === 0) {
    // Hash rỗng thì không thể chứng minh không trùng, nên coi là trùng.
    reasons.push("duplicate_content");
  } else if (countedHashes.has(candidate.contentHash)) {
    reasons.push("duplicate_content");
  }
  return reasons;
}

/**
 * Một video có được tính vào chỉ tiêu hay không.
 * `rules.countedContentHashes` chứa hash của các video đã đếm trước đó.
 */
export function counts(candidate: VideoCandidate, rules: QuotaRules): boolean {
  const policy = resolvedPolicy(rules);
  const seen = rules.countedContentHashes ?? new Set<string>();
  return rejectionReasons(candidate, rules, seen, policy).length === 0;
}

/**
 * Đếm số video đạt chỉ tiêu và ghi lý do loại từng video.
 * Video bị loại vẫn phải có nhiệm vụ thay thế, nên `missingCount` tính theo
 * `target` chứ không theo số video đã nộp.
 */
export function evaluate(
  candidates: readonly VideoCandidate[],
  rules: QuotaRules,
): QuotaEvaluation {
  const policy = resolvedPolicy(rules);
  const seen = new Set<string>(rules.countedContentHashes ?? []);
  const qualifiedIds: string[] = [];
  const rejections: VideoRejection[] = [];
  for (const candidate of candidates) {
    const reasons = rejectionReasons(candidate, rules, seen, policy);
    if (reasons.length === 0) {
      qualifiedIds.push(candidate.id);
      seen.add(candidate.contentHash);
    } else {
      rejections.push({ id: candidate.id, reasons });
    }
  }
  const qualifiedCount = qualifiedIds.length;
  const missingCount = Math.max(0, rules.target - qualifiedCount);
  return {
    target: rules.target,
    qualifiedCount,
    rejectedCount: rejections.length,
    missingCount,
    qualifiedIds,
    rejections,
    publishPolicy: policy,
  };
}

/** Số nhiệm vụ thay thế cần tạo: mỗi video còn thiếu một nhiệm vụ. */
export function replacementNeeds(evaluation: QuotaEvaluation): number {
  return evaluation.missingCount;
}

/** Chỉ tiêu đã đạt khi không còn video nào thiếu. */
export function isQuotaMet(evaluation: QuotaEvaluation): boolean {
  return evaluation.missingCount === 0;
}

/**
 * Quyết định bước kế tiếp. Khe chưa xong là khe quyết định, nên lấy số lượt
 * cao nhất đã dùng; chạm trần thì chuyển cho người vận hành thay vì thử mãi.
 */
export function nextAction(evaluation: QuotaEvaluation, options: NextActionOptions): QuotaAction {
  if (isQuotaMet(evaluation)) {
    return "done";
  }
  const maxAttempts = options.maxAttemptsPerSlot;
  if (!Number.isFinite(maxAttempts) || maxAttempts <= 0) {
    return "escalate_to_operator";
  }
  const usedAttempts = Object.values(options.attemptsBySlot);
  const highestAttempt = usedAttempts.length === 0 ? 0 : Math.max(...usedAttempts);
  return highestAttempt < maxAttempts ? "continue" : "escalate_to_operator";
}
