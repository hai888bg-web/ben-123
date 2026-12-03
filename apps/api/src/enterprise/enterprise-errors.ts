import { ENTERPRISE_ERROR_CODES } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";

/**
 * Enterprise Multi-tenant domain errors extending `ClientError` from `@rakazo/core`.
 * `handleRpcError` (apps/api/src/rpc-errors.ts) translates these into HTTP responses
 * preserving `error.code` (`LICENSE_INVALID`, `LICENSE_EXPIRED`, `LICENSE_SUSPENDED`,
 * `LICENSE_REVOKED`, `ROLE_FORBIDDEN`, `DEVICE_LIMIT_EXCEEDED`, `429_QUOTA_EXCEEDED`).
 */

export class LicenseInvalidError extends ClientError {
  constructor(message = "Your enterprise license is missing or invalid.") {
    super("FORBIDDEN", message, ENTERPRISE_ERROR_CODES.LICENSE_INVALID);
  }
}

export class LicenseExpiredError extends ClientError {
  constructor(message = "Giấy phép sử dụng của bạn đã hết hạn. Vui lòng liên hệ quản trị viên.") {
    super("FORBIDDEN", message, ENTERPRISE_ERROR_CODES.LICENSE_EXPIRED);
  }
}

export class LicenseSuspendedError extends ClientError {
  constructor(message = "Tài khoản của bạn hiện đang bị tạm khóa hoặc thu hồi quyền truy cập.") {
    super("FORBIDDEN", message, ENTERPRISE_ERROR_CODES.LICENSE_SUSPENDED);
  }
}

export class LicenseRevokedError extends ClientError {
  constructor(message = "Your enterprise license has been revoked.") {
    super("FORBIDDEN", message, ENTERPRISE_ERROR_CODES.LICENSE_REVOKED);
  }
}

export class RoleForbiddenError extends ClientError {
  constructor(message = "You do not have permission to perform this action.") {
    super("FORBIDDEN", message, ENTERPRISE_ERROR_CODES.ROLE_FORBIDDEN);
  }
}

export class DeviceLimitExceededError extends ClientError {
  constructor(maxDevices: number) {
    super(
      "FORBIDDEN",
      `Vượt quá giới hạn thiết bị cho phép (tối đa ${maxDevices} thiết bị). Vui lòng đăng xuất bớt thiết bị khác hoặc liên hệ quản trị viên.`,
      ENTERPRISE_ERROR_CODES.DEVICE_LIMIT_EXCEEDED,
    );
  }
}

export class TokenQuotaExceededError extends ClientError {
  constructor(
    message = "Bạn đã sử dụng hết hạn mức Token/Ngân sách AI trong ngày hôm nay. Vui lòng liên hệ quản trị viên.",
  ) {
    super("TOO_MANY_REQUESTS", message, ENTERPRISE_ERROR_CODES.QUOTA_EXCEEDED);
  }
}

export class EnterpriseAdminRequiredError extends ClientError {
  constructor(message = "Chỉ quản trị viên (Admin) mới có quyền thực hiện thao tác này.") {
    super("FORBIDDEN", message, ENTERPRISE_ERROR_CODES.ADMIN_REQUIRED);
  }
}

export class EmployeeRestrictedRouteError extends ClientError {
  constructor(
    message = "Tài khoản nhân viên không được phép truy cập cấu hình hệ thống, Prompt hoặc Skills.",
  ) {
    super("FORBIDDEN", message, ENTERPRISE_ERROR_CODES.RESTRICTED_FOR_EMPLOYEE);
  }
}
