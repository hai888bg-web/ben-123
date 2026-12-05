import type { PrismaClient } from "@rakazo/db";
import { installSecurityEventStore } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isEmployeeActor } from "../threads/thread-target.js";
import {
  DeviceLimitExceededError,
  EmployeeRestrictedRouteError,
  EnterpriseAdminRequiredError,
  LicenseExpiredError,
  LicenseInvalidError,
  LicenseRevokedError,
  LicenseSuspendedError,
} from "./enterprise-errors.js";
import {
  assertEmployeeBotSettingsAllowed,
  assertEmployeeRouteAllowed,
  isLicenseStillActive,
  requireEnterpriseAdmin,
  resolveSpaceOrganizationId,
  verifyEmployeeLicense,
} from "./license-gate.js";

const NOW = new Date("2026-11-28T12:00:00.000Z");

afterEach(() => {
  installSecurityEventStore(undefined);
});

describe("verifyEmployeeLicense", () => {
  it("grants super_admin only when configured adminEmail is verified in user table", async () => {
    const findFirst = vi.fn();
    const userFindUnique = vi.fn().mockResolvedValue({
      email: "boss@example.org",
      emailVerified: true,
    });
    const prisma = {
      user: { findUnique: userFindUnique },
      employeeLicense: { findFirst },
    } as unknown as PrismaClient;

    const access = await verifyEmployeeLicense(prisma, {
      userId: "user-admin",
      email: "  BOSS@Example.ORG ",
      adminEmails: ["boss@example.org"],
      now: NOW,
    });

    expect(access).toEqual({
      role: "super_admin",
      isAdmin: true,
      isEmployee: false,
      licenseId: null,
      organizationId: null,
      licenseStatus: "active",
      expiresAt: null,
      maxDevices: null,
    });
    expect(userFindUnique).toHaveBeenCalledWith({
      where: { id: "user-admin" },
      select: { email: true, emailVerified: true },
    });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("rejects unverified adminEmails (emailVerified: false) and enforces DB license instead", async () => {
    const suspendedLicense = {
      id: "lic-susp",
      organizationId: "org-1",
      systemRole: "EMPLOYEE",
      status: "SUSPENDED",
      startsAt: null,
      expiresAt: null,
      maxDevices: 1,
      note: null,
    };
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(suspendedLicense)
      .mockResolvedValueOnce(suspendedLicense);
    const prisma = {
      user: {
        findUnique: vi.fn().mockResolvedValue({
          email: "boss@example.org",
          emailVerified: false,
        }),
      },
      employeeLicense: { findFirst },
    } as unknown as PrismaClient;

    const noLicenseAccess = await verifyEmployeeLicense(prisma, {
      userId: "unverified-admin",
      email: "boss@example.org",
      adminEmails: ["boss@example.org"],
      now: NOW,
    });
    expect(noLicenseAccess.isAdmin).toBe(false);

    await expect(
      verifyEmployeeLicense(prisma, {
        userId: "unverified-admin",
        email: "boss@example.org",
        adminEmails: ["boss@example.org"],
        now: NOW,
      }),
    ).rejects.toThrow(LicenseSuspendedError);
  });

  it("keeps self-hosted users without an EmployeeLicense row unblocked", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const prisma = { employeeLicense: { findFirst } } as unknown as PrismaClient;

    const access = await verifyEmployeeLicense(prisma, {
      userId: "solo-user",
      organizationId: "org-1",
      now: NOW,
    });

    expect(findFirst).toHaveBeenCalledWith({
      where: { organizationId: "org-1", userId: "solo-user" },
    });
    expect(access).toEqual({
      role: "super_admin",
      isAdmin: false,
      isEmployee: false,
      licenseId: null,
      organizationId: null,
      licenseStatus: null,
      expiresAt: null,
      maxDevices: null,
    });
  });

  it("resolves enterprise license when active Space belongs to personal signup org and fails closed when unlicensed in enterprise org", async () => {
    const enterpriseLicense = {
      id: "lic-emp",
      organizationId: "org-ent",
      systemRole: "EMPLOYEE",
      status: "ACTIVE",
      startsAt: null,
      expiresAt: new Date("2026-12-31T00:00:00.000Z"),
      maxDevices: 2,
      note: null,
    };

    const prismaPersonalFallback = {
      organization: {
        findUnique: vi.fn().mockResolvedValue({ slug: "user-emp-123" }),
      },
      department: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      member: {
        findMany: vi.fn().mockResolvedValue([{ organizationId: "org-ent", role: "member" }]),
      },
      employeeLicense: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(enterpriseLicense)
          .mockResolvedValueOnce(enterpriseLicense),
      },
      session: {
        findMany: vi.fn().mockResolvedValue([{ id: "sess-1" }]),
      },
    } as unknown as PrismaClient;

    const access = await verifyEmployeeLicense(prismaPersonalFallback, {
      userId: "emp-1",
      organizationId: "org-personal",
      sessionId: "sess-1",
      now: NOW,
    });
    expect(access).toMatchObject({
      role: "employee",
      isEmployee: true,
      organizationId: "org-ent",
      licenseStatus: "active",
    });

    const prismaUnlicensedEnterprise = {
      organization: {
        findUnique: vi.fn().mockResolvedValue({ slug: "user-nolic-123" }),
      },
      department: {
        findFirst: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "dept-1" }),
      },
      departmentMember: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      member: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ organizationId: "org-ent", role: "member" }])
          .mockResolvedValueOnce([{ organizationId: "org-ent", role: "member" }]),
      },
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    } as unknown as PrismaClient;

    await expect(
      verifyEmployeeLicense(prismaUnlicensedEnterprise, {
        userId: "nolic-1",
        organizationId: "org-personal-2",
        now: NOW,
      }),
    ).rejects.toThrow(LicenseInvalidError);
  });

  it("maps DB UPPER_CASE enums and allows active employees within session maxDevices", async () => {
    const userDeviceFindMany = vi.fn();
    const activeLicense = {
      id: "lic-1",
      organizationId: "org-1",
      systemRole: "EMPLOYEE",
      status: "ACTIVE",
      startsAt: new Date("2026-11-01T00:00:00.000Z"),
      expiresAt: new Date("2026-12-31T00:00:00.000Z"),
      maxDevices: 1,
      note: null,
    };
    const prisma = {
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue(activeLicense),
      },
      session: {
        findMany: vi.fn().mockResolvedValue([{ id: "sess-1" }]),
      },
      userDevice: {
        findMany: userDeviceFindMany,
      },
    } as unknown as PrismaClient;

    const access = await verifyEmployeeLicense(prisma, {
      userId: "emp-1",
      organizationId: "org-1",
      deviceId: "client-device-not-a-cuid",
      sessionId: "sess-1",
      now: NOW,
    });

    expect(access).toEqual({
      role: "employee",
      isAdmin: false,
      isEmployee: true,
      licenseId: "lic-1",
      organizationId: "org-1",
      licenseStatus: "active",
      expiresAt: new Date("2026-12-31T00:00:00.000Z"),
      maxDevices: 1,
    });
    expect(userDeviceFindMany).not.toHaveBeenCalled();
  });

  it("blocks excess sessions with DeviceLimitExceededError while keeping earliest maxDevices sessions", async () => {
    const prisma = {
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          id: "lic-1",
          organizationId: "org-1",
          systemRole: "EMPLOYEE",
          status: "ACTIVE",
          startsAt: null,
          expiresAt: null,
          maxDevices: 1,
          note: null,
        }),
      },
      session: {
        findMany: vi.fn().mockResolvedValue([{ id: "sess-oldest" }, { id: "sess-second" }]),
      },
    } as unknown as PrismaClient;

    await expect(
      verifyEmployeeLicense(prisma, {
        userId: "emp-1",
        organizationId: "org-1",
        sessionId: "sess-oldest",
        now: NOW,
      }),
    ).resolves.toMatchObject({ licenseStatus: "active", maxDevices: 1 });

    await expect(
      verifyEmployeeLicense(prisma, {
        userId: "emp-1",
        organizationId: "org-1",
        sessionId: "sess-second",
        now: NOW,
      }),
    ).rejects.toThrow(DeviceLimitExceededError);

    await expect(
      verifyEmployeeLicense(prisma, { userId: "emp-1", organizationId: "org-1", now: NOW }),
    ).rejects.toThrow(DeviceLimitExceededError);
  });

  it("rejects SUSPENDED, REVOKED, EXPIRED, and future startsAt licenses with canonical codes", async () => {
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce({
        id: "lic-1",
        organizationId: "org-1",
        systemRole: "EMPLOYEE",
        status: "SUSPENDED",
        startsAt: null,
        expiresAt: null,
        maxDevices: 1,
        note: "Policy violation",
      })
      .mockResolvedValueOnce({
        id: "lic-2",
        organizationId: "org-1",
        systemRole: "REVIEWER",
        status: "REVOKED",
        startsAt: null,
        expiresAt: null,
        maxDevices: 1,
        note: null,
      })
      .mockResolvedValueOnce({
        id: "lic-3",
        organizationId: "org-1",
        systemRole: "EMPLOYEE",
        status: "EXPIRED",
        startsAt: null,
        expiresAt: null,
        maxDevices: 1,
        note: null,
      })
      .mockResolvedValueOnce({
        id: "lic-4",
        organizationId: "org-1",
        systemRole: "EMPLOYEE",
        status: "ACTIVE",
        startsAt: new Date("2026-12-01T00:00:00.000Z"),
        expiresAt: null,
        maxDevices: 1,
        note: null,
      });

    const prisma = { employeeLicense: { findFirst } } as unknown as PrismaClient;

    await expect(
      verifyEmployeeLicense(prisma, { userId: "u-1", organizationId: "org-1", now: NOW }),
    ).rejects.toThrow(LicenseSuspendedError);
    await expect(
      verifyEmployeeLicense(prisma, { userId: "u-1", organizationId: "org-1", now: NOW }),
    ).rejects.toThrow(LicenseRevokedError);
    await expect(
      verifyEmployeeLicense(prisma, { userId: "u-1", organizationId: "org-1", now: NOW }),
    ).rejects.toThrow(LicenseExpiredError);
    await expect(
      verifyEmployeeLicense(prisma, { userId: "u-1", organizationId: "org-1", now: NOW }),
    ).rejects.toThrow(LicenseInvalidError);
  });

  it("auto-expires ACTIVE license when expiresAt <= now via resolveAndEnforceLicense without deleting sessions", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const sessionDeleteMany = vi.fn().mockResolvedValue({ count: 0 });
    const securityCreate = vi.fn().mockResolvedValue({});
    installSecurityEventStore({ securityEvent: { create: securityCreate } } as never);

    const expiresAt = new Date("2026-11-28T12:00:00.000Z");
    const prisma = {
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          id: "lic-exp",
          organizationId: "org-1",
          systemRole: "EMPLOYEE",
          status: "ACTIVE",
          startsAt: null,
          expiresAt,
          maxDevices: 2,
          note: null,
        }),
        updateMany,
      },
      session: { deleteMany: sessionDeleteMany },
    } as unknown as PrismaClient;

    await expect(
      verifyEmployeeLicense(prisma, { userId: "emp-exp", organizationId: "org-1", now: NOW }),
    ).rejects.toThrow(LicenseExpiredError);

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "lic-exp", status: "ACTIVE", expiresAt: { lte: NOW } },
      data: { status: "EXPIRED" },
    });
    expect(sessionDeleteMany).not.toHaveBeenCalled();
    expect(securityCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "enterprise.license.auto_expired",
        userId: "emp-exp",
      }),
    });
  });
});

describe("isLicenseStillActive", () => {
  it("keeps verified configured adminEmails active, rejects unverified adminEmails, and enforces DB license status/dates", async () => {
    const userFindUnique = vi
      .fn()
      .mockResolvedValueOnce({ email: "boss@example.org", emailVerified: true })
      .mockResolvedValueOnce({ email: "boss@example.org", emailVerified: false });

    const findFirst = vi
      .fn()
      .mockResolvedValueOnce({
        systemRole: "EMPLOYEE",
        status: "SUSPENDED",
        startsAt: null,
        expiresAt: null,
      })
      .mockResolvedValueOnce({
        systemRole: "EMPLOYEE",
        status: "ACTIVE",
        startsAt: null,
        expiresAt: new Date("2026-12-01T00:00:00.000Z"),
      })
      .mockResolvedValueOnce({
        systemRole: "EMPLOYEE",
        status: "SUSPENDED",
        startsAt: null,
        expiresAt: null,
      })
      .mockResolvedValueOnce({
        systemRole: "EMPLOYEE",
        status: "ACTIVE",
        startsAt: null,
        expiresAt: new Date("2026-11-28T12:00:00.000Z"),
      })
      .mockResolvedValueOnce({
        systemRole: "SUPER_ADMIN",
        status: "SUSPENDED",
        startsAt: null,
        expiresAt: null,
      });

    const prisma = {
      user: { findUnique: userFindUnique },
      employeeLicense: { findFirst },
    } as unknown as PrismaClient;

    await expect(
      isLicenseStillActive(prisma, "admin-1", {
        email: "boss@example.org",
        adminEmails: ["boss@example.org"],
        now: NOW,
      }),
    ).resolves.toBe(true);
    expect(findFirst).not.toHaveBeenCalled();

    await expect(
      isLicenseStillActive(prisma, "unverified-admin", {
        email: "boss@example.org",
        adminEmails: ["boss@example.org"],
        now: NOW,
      }),
    ).resolves.toBe(false);

    await expect(
      isLicenseStillActive(prisma, "emp-1", { organizationId: "org-1", now: NOW }),
    ).resolves.toBe(true);
    await expect(isLicenseStillActive(prisma, "emp-1", { now: NOW })).resolves.toBe(false);
    await expect(isLicenseStillActive(prisma, "emp-1", { now: NOW })).resolves.toBe(false);
    await expect(isLicenseStillActive(prisma, "super-1", { now: NOW })).resolves.toBe(true);
  });
});

describe("assertEmployeeRouteAllowed & requireEnterpriseAdmin", () => {
  it("blocks sensitive prefixes and paths for employee/reviewer roles only", () => {
    const employeeAccess = {
      role: "employee" as const,
      isAdmin: false,
      isEmployee: true,
      licenseId: "lic-1",
      organizationId: "org-1",
      licenseStatus: "active" as const,
      expiresAt: null,
      maxDevices: 1,
    };

    for (const blockedPath of [
      ["skills", "get"],
      ["skills", "save"],
      ["agentSkills", "get"],
      ["admin", "employees", "list"],
      ["audit", "events"],
      ["deployment", "get"],
      ["updater", "status"],
      ["accessGrants", "list"],
      ["bots", "restoreInstructions"],
      ["artifacts", "listSpace"],
      ["artifacts", "listVersions"],
      ["artifacts", "getById"],
      ["artifacts", "remove"],
      ["organizations", "create"],
      ["organizations", "rename"],
      ["organizations", "remove"],
      ["organizations", "members", "list"],
      ["organizations", "invitations", "create"],
      ["account", "audit", "events"],
      ["account", "deployment", "get"],
    ]) {
      expect(
        () => assertEmployeeRouteAllowed(employeeAccess, blockedPath),
        blockedPath.join("/"),
      ).toThrow(EmployeeRestrictedRouteError);
    }

    expect(() => assertEmployeeRouteAllowed(employeeAccess, ["threads", "send"])).not.toThrow();
    expect(() => assertEmployeeRouteAllowed(employeeAccess, ["bots", "list"])).not.toThrow();
    expect(() => assertEmployeeRouteAllowed(employeeAccess, ["bots", "get"])).not.toThrow();
    expect(() => assertEmployeeRouteAllowed(employeeAccess, ["skills", "list"])).not.toThrow();
    expect(() => assertEmployeeRouteAllowed(employeeAccess, ["agentSkills", "list"])).not.toThrow();

    const adminAccess = {
      ...employeeAccess,
      role: "super_admin" as const,
      isAdmin: true,
      isEmployee: false,
    };
    expect(() => assertEmployeeRouteAllowed(adminAccess, ["skills", "list"])).not.toThrow();
  });

  it("requires verified adminEmail or org-scoped ACTIVE SUPER_ADMIN license for requireEnterpriseAdmin", async () => {
    const licenseFindFirst = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ systemRole: "SUPER_ADMIN", status: "ACTIVE" })
      .mockResolvedValueOnce({ systemRole: "EMPLOYEE", status: "ACTIVE" })
      .mockResolvedValueOnce(null);

    const prisma = {
      user: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce({ email: "boss@example.org", emailVerified: true })
          .mockResolvedValueOnce({ email: "boss@example.org", emailVerified: false }),
      },
      employeeLicense: {
        findFirst: licenseFindFirst,
      },
    } as unknown as PrismaClient;

    await expect(
      requireEnterpriseAdmin(prisma, {
        userId: "u-1",
        email: "boss@example.org",
        adminEmails: ["boss@example.org"],
        organizationId: "org-1",
      }),
    ).resolves.toBeUndefined();

    await expect(
      requireEnterpriseAdmin(prisma, {
        userId: "u-unverified",
        email: "boss@example.org",
        adminEmails: ["boss@example.org"],
        organizationId: "org-1",
      }),
    ).rejects.toThrow(EnterpriseAdminRequiredError);

    await expect(
      requireEnterpriseAdmin(prisma, { userId: "u-2", organizationId: "org-1" }),
    ).resolves.toBeUndefined();

    await expect(
      requireEnterpriseAdmin(prisma, { userId: "u-3", organizationId: "org-1" }),
    ).rejects.toThrow(EnterpriseAdminRequiredError);

    await expect(
      requireEnterpriseAdmin(prisma, { userId: "u-cross-tenant", organizationId: "org-B" }),
    ).rejects.toThrow(EnterpriseAdminRequiredError);
    expect(licenseFindFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { userId: "u-cross-tenant", organizationId: "org-B" },
      }),
    );
  });

  it("allows an organization owner even with a stale employeeLicense while keeping non-owners blocked", async () => {
    const prisma = {
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      employeeLicense: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ systemRole: "EMPLOYEE", status: "ACTIVE" })
          .mockResolvedValueOnce(null),
      },
      member: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({ role: "owner" })
          .mockResolvedValueOnce({ role: "owner" })
          .mockResolvedValueOnce({ role: "member" }),
      },
    } as unknown as PrismaClient;

    await expect(
      requireEnterpriseAdmin(prisma, { userId: "owner-1", organizationId: "org-1" }),
    ).resolves.toBeUndefined();
    await expect(
      requireEnterpriseAdmin(prisma, { userId: "owner-with-stale-row", organizationId: "org-1" }),
    ).resolves.toBeUndefined();
    await expect(
      requireEnterpriseAdmin(prisma, { userId: "member-1", organizationId: "org-1" }),
    ).rejects.toThrow(EnterpriseAdminRequiredError);
  });

  it("never classifies an organization owner as an employee even when a stale EMPLOYEE license exists", async () => {
    const prisma = {
      space: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
      organization: { findUnique: vi.fn().mockResolvedValue({ slug: "ht-group" }) },
      member: { findFirst: vi.fn().mockResolvedValue({ role: "owner" }) },
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          id: "lic-stale",
          organizationId: "org-1",
          systemRole: "EMPLOYEE",
          status: "ACTIVE",
          startsAt: null,
          expiresAt: null,
          maxDevices: 1,
          note: null,
        }),
      },
    } as unknown as PrismaClient;

    await expect(
      verifyEmployeeLicense(prisma, { userId: "owner-1", organizationId: "org-1", now: NOW }),
    ).resolves.toMatchObject({ role: "super_admin", isAdmin: true, isEmployee: false });
    await expect(isEmployeeActor(prisma, { userId: "owner-1", spaceId: "space-1" })).resolves.toBe(
      false,
    );
    await expect(
      isLicenseStillActive(prisma, "owner-1", { organizationId: "org-1", now: NOW }),
    ).resolves.toBe(true);
  });

  it("handles partial Prisma mocks gracefully while keeping requireEnterpriseAdmin fail-closed", async () => {
    const partialPrisma = {} as unknown as PrismaClient;

    await expect(resolveSpaceOrganizationId(partialPrisma, "space-1")).resolves.toBeUndefined();
    await expect(
      verifyEmployeeLicense(partialPrisma, {
        userId: "u-1",
        organizationId: "org-1",
        email: "boss@example.org",
        adminEmails: ["boss@example.org"],
        now: NOW,
      }),
    ).resolves.toMatchObject({ isAdmin: false, isEmployee: false, licenseId: null });
    await expect(isLicenseStillActive(partialPrisma, "u-1", { now: NOW })).resolves.toBe(true);
    await expect(
      requireEnterpriseAdmin(partialPrisma, {
        userId: "u-1",
        email: "boss@example.org",
        adminEmails: ["boss@example.org"],
        organizationId: "org-1",
      }),
    ).rejects.toThrow(EnterpriseAdminRequiredError);
  });
});

describe("employee edition protected settings", () => {
  const employee = {
    role: "employee" as const,
    isAdmin: false,
    isEmployee: true,
    licenseId: "lic",
    organizationId: "org",
    licenseStatus: "active" as const,
    expiresAt: null,
    maxDevices: 2,
  };
  const admin = { ...employee, role: "super_admin" as const, isAdmin: true, isEmployee: false };
  for (const access of [employee, { ...employee, role: "reviewer" as const }]) {
    it(`blocks management but allows normal work for ${access.role}`, () => {
      for (const path of [
        ["skills", "get"],
        ["skills", "start"],
        ["skills", "save"],
        ["skills", "remove"],
        ["agentSkills", "get"],
        ["agentSkills", "create"],
        ["agentSkills", "update"],
        ["agentSkills", "remove"],
        ["artifacts", "listSpace"],
        ["artifacts", "listVersions"],
        ["artifacts", "getById"],
        ["artifacts", "remove"],
        ["bots", "restoreInstructions"],
        ["computerProvider", "get"],
        ["computerProvider", "update"],
        ["computerProvider", "account", "update"],
        ["computerProvider", "account", "signIn", "begin"],
        ["computerProvider", "account", "signIn", "complete"],
      ]) {
        expect(() => assertEmployeeRouteAllowed(access, path)).toThrow(
          EmployeeRestrictedRouteError,
        );
        expect(() => assertEmployeeRouteAllowed(admin, path)).not.toThrow();
      }
      for (const path of [
        ["threads", "send"],
        ["bots", "get"],
        ["bots", "list"],
        ["bots", "update"],
        ["computer", "status"],
        ["computer", "boot"],
        ["computer", "screenUrl"],
        ["computer", "commands"],
        ["computer", "readFile"],
        ["skills", "list"],
        ["agentSkills", "list"],
        ["artifacts", "create"],
        ["artifacts", "get"],
        ["artifacts", "list"],
        ["routines", "list"],
      ]) {
        expect(() => assertEmployeeRouteAllowed(access, path)).not.toThrow();
      }
      for (const patch of [
        { instructions: "" },
        { description: "" },
        { disabledBuiltinTools: [] },
      ]) {
        expect(() => assertEmployeeBotSettingsAllowed(access, patch)).toThrow(
          EmployeeRestrictedRouteError,
        );
        expect(() => assertEmployeeBotSettingsAllowed(admin, patch)).not.toThrow();
      }
      expect(() => assertEmployeeBotSettingsAllowed(access, {})).not.toThrow();
    });
  }
});
