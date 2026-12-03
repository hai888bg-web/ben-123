import { ENTERPRISE_ERROR_CODES } from "@rakazo/contracts";

/**
 * Phân loại lỗi trả về từ oRPC Client cho Employee Client:
 * - Nhận diện lỗi khóa License (`403_LICENSE_EXPIRED`, `403_LICENSE_SUSPENDED`, `403_DEVICE_LIMIT_EXCEEDED`)
 * - Nhận diện lỗi hết hạn mức Token/Ngân sách (`429_QUOTA_EXCEEDED`)
 * - Nhận diện lỗi mạng / Server Local tắt máy (TypeError: Failed to fetch, HTTP 502/503/504)
 */

export type EmployeeLockReason =
  | "license_expired"
  | "license_suspended"
  | "device_limit"
  | "quota_exceeded";

export interface EmployeeLockState {
  reason: EmployeeLockReason;
  code: string;
  message: string;
}

interface ErrorLike {
  code?: unknown;
  status?: unknown;
  message?: unknown;
  name?: unknown;
}

function asErrorLike(error: unknown): ErrorLike {
  if (error && typeof error === "object") return error as ErrorLike;
  return {};
}

/** Trích xuất trạng thái khóa màn hình nếu lỗi thuộc nhóm 403 License hoặc 429 Quota. */
export function parseEnterpriseLockError(error: unknown): EmployeeLockState | null {
  const err = asErrorLike(error);
  const code = typeof err.code === "string" ? err.code : "";
  const status = typeof err.status === "number" ? err.status : undefined;
  const message =
    typeof err.message === "string" && err.message.trim()
      ? err.message
      : "Quyền truy cập của bạn đang bị giới hạn.";

  if (code === ENTERPRISE_ERROR_CODES.LICENSE_EXPIRED) {
    return { reason: "license_expired", code, message };
  }
  if (code === ENTERPRISE_ERROR_CODES.LICENSE_SUSPENDED) {
    return { reason: "license_suspended", code, message };
  }
  if (code === ENTERPRISE_ERROR_CODES.DEVICE_LIMIT_EXCEEDED) {
    return { reason: "device_limit", code, message };
  }
  if (code === ENTERPRISE_ERROR_CODES.QUOTA_EXCEEDED || status === 429) {
    return {
      reason: "quota_exceeded",
      code: code || ENTERPRISE_ERROR_CODES.QUOTA_EXCEEDED,
      message,
    };
  }
  if (status === 403 && code.startsWith("403_")) {
    return { reason: "license_suspended", code, message };
  }
  return null;
}

/** Trả về `true` nếu lỗi do mất mạng hoặc máy chủ Local của Admin đã tắt (Cloudflare 502/503/504/530). */
export function isServerUnreachableError(error: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  const err = asErrorLike(error);
  const status = typeof err.status === "number" ? err.status : undefined;
  if (status === 502 || status === 503 || status === 504 || status === 530) return true;
  if (error instanceof TypeError) return true;
  const message = typeof err.message === "string" ? err.message.toLowerCase() : "";
  return (
    message.includes("failed to fetch") ||
    message.includes("networkerror") ||
    message.includes("load failed") ||
    message.includes("network request failed")
  );
}
