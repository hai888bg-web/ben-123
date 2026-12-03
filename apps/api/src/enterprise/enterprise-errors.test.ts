import { ENTERPRISE_ERROR_CODES } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import {
  DeviceLimitExceededError,
  EmployeeRestrictedRouteError,
  EnterpriseAdminRequiredError,
  LicenseExpiredError,
  LicenseInvalidError,
  LicenseRevokedError,
  LicenseSuspendedError,
  RoleForbiddenError,
  TokenQuotaExceededError,
} from "./enterprise-errors.js";

describe("enterprise domain errors", () => {
  it("creates ClientError subclasses with expected HTTP kinds and stable codes", () => {
    const invalid = new LicenseInvalidError();
    expect(invalid).toBeInstanceOf(ClientError);
    expect(invalid.kind).toBe("FORBIDDEN");
    expect(invalid.code).toBe(ENTERPRISE_ERROR_CODES.LICENSE_INVALID);

    const expired = new LicenseExpiredError();
    expect(expired).toBeInstanceOf(ClientError);
    expect(expired.kind).toBe("FORBIDDEN");
    expect(expired.code).toBe(ENTERPRISE_ERROR_CODES.LICENSE_EXPIRED);

    const suspended = new LicenseSuspendedError("Locked by admin");
    expect(suspended).toBeInstanceOf(ClientError);
    expect(suspended.kind).toBe("FORBIDDEN");
    expect(suspended.code).toBe(ENTERPRISE_ERROR_CODES.LICENSE_SUSPENDED);
    expect(suspended.message).toBe("Locked by admin");

    const revoked = new LicenseRevokedError();
    expect(revoked).toBeInstanceOf(ClientError);
    expect(revoked.kind).toBe("FORBIDDEN");
    expect(revoked.code).toBe(ENTERPRISE_ERROR_CODES.LICENSE_REVOKED);

    const roleForbidden = new RoleForbiddenError();
    expect(roleForbidden).toBeInstanceOf(ClientError);
    expect(roleForbidden.kind).toBe("FORBIDDEN");
    expect(roleForbidden.code).toBe(ENTERPRISE_ERROR_CODES.ROLE_FORBIDDEN);

    const deviceLimit = new DeviceLimitExceededError(2);
    expect(deviceLimit).toBeInstanceOf(ClientError);
    expect(deviceLimit.kind).toBe("FORBIDDEN");
    expect(deviceLimit.code).toBe(ENTERPRISE_ERROR_CODES.DEVICE_LIMIT_EXCEEDED);
    expect(deviceLimit.message).toContain("2");

    const quotaExceeded = new TokenQuotaExceededError("Daily limit hit");
    expect(quotaExceeded).toBeInstanceOf(ClientError);
    expect(quotaExceeded.kind).toBe("TOO_MANY_REQUESTS");
    expect(quotaExceeded.code).toBe(ENTERPRISE_ERROR_CODES.QUOTA_EXCEEDED);
    expect(quotaExceeded.message).toBe("Daily limit hit");

    const adminRequired = new EnterpriseAdminRequiredError();
    expect(adminRequired).toBeInstanceOf(ClientError);
    expect(adminRequired.kind).toBe("FORBIDDEN");
    expect(adminRequired.code).toBe(ENTERPRISE_ERROR_CODES.ADMIN_REQUIRED);

    const restricted = new EmployeeRestrictedRouteError();
    expect(restricted).toBeInstanceOf(ClientError);
    expect(restricted.kind).toBe("FORBIDDEN");
    expect(restricted.code).toBe(ENTERPRISE_ERROR_CODES.RESTRICTED_FOR_EMPLOYEE);
  });
});
