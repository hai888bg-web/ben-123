import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { installAuditEventStore, installSecurityEventStore } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEnterpriseEmployee,
  deleteEnterpriseEmployee,
  listEnterpriseEmployees,
  listRedactedBotsForEmployee,
  readMyEmployeeLicense,
  toggleEmployeeLicense,
} from "./admin-employees.js";

const NOW = new Date("2026-11-28T12:00:00.000Z");

let auditRows: Array<Record<string, unknown>>;
let securityRows: Array<Record<string, unknown>>;

beforeEach(() => {
  auditRows = [];
  securityRows = [];
  installAuditEventStore({
    auditEvent: {
      createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
        auditRows.push(...data);
        return { count: data.length };
      }),
    },
    space: { findUnique: vi.fn().mockResolvedValue(null) },
    user: { findUnique: vi.fn().mockResolvedValue({ email: "admin@example.org" }) },
    member: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
  } as never);
  installSecurityEventStore({
    securityEvent: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        securityRows.push(data);
        return data;
      }),
    },
  } as never);
});

afterEach(() => {
  installAuditEventStore(undefined);
  installSecurityEventStore(undefined);
});

function createEmployeeTxMock() {
  const spaceCreate = vi.fn().mockResolvedValue({});
  const spaceMemberCreate = vi.fn().mockResolvedValue({});
  const spaceMemberDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
  const departmentMemberCreate = vi.fn().mockResolvedValue({});
  const employeeLicenseCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "lic-new",
    ...data,
  }));
  const memberCreate = vi.fn().mockResolvedValue({});
  const userCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: data.id,
    name: data.name,
    email: data.email,
    createdAt: NOW,
  }));

  const tx = {
    user: { create: userCreate },
    member: { create: memberCreate },
    space: { create: spaceCreate },
    spaceMember: { create: spaceMemberCreate, deleteMany: spaceMemberDeleteMany },
    departmentMember: { create: departmentMemberCreate },
    employeeLicense: { create: employeeLicenseCreate },
    bot: { create: vi.fn().mockResolvedValue({ id: "bot-default" }) },
    memoryDocument: { create: vi.fn().mockResolvedValue({}) },
    artifact: { create: vi.fn().mockResolvedValue({}) },
    notificationPreference: { create: vi.fn().mockResolvedValue({}) },
  };
  return {
    tx,
    spaceCreate,
    spaceMemberCreate,
    spaceMemberDeleteMany,
    departmentMemberCreate,
    employeeLicenseCreate,
    memberCreate,
  };
}

describe("createEnterpriseEmployee", () => {
  it("creates an isolated personal Space via createOwnSpace and strips trigger default-space-member when departmentId is omitted", async () => {
    const mocks = createEmployeeTxMock();
    const spaceFindFirst = vi.fn();
    const prisma = {
      space: {
        findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }),
        findFirst: spaceFindFirst,
      },
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(mocks.tx)),
    } as unknown as PrismaClient;

    const auth = {
      $context: Promise.resolve({
        password: { hash: vi.fn().mockResolvedValue("hashed-pw") },
      }),
    };

    const result = await createEnterpriseEmployee(
      { prisma, auth: auth as never },
      { userId: "admin-1", spaceId: "admin-personal-space" },
      {
        name: "Nguyen Van A",
        email: " Employee@Example.ORG ",
        password: "super-secure-password",
        role: "employee",
        licenseDays: 30,
        maxDevices: 1,
        dailyTokenLimit: 50_000,
      },
      NOW,
    );

    const memberId = mocks.memberCreate.mock.calls[0]![0].data.id as string;
    expect(mocks.spaceMemberDeleteMany).toHaveBeenCalledWith({
      where: {
        id: `default-space-member:${memberId}`,
        userId: result.userId,
      },
    });
    // Must NEVER query admin's default Space when creating an employee without a department.
    expect(spaceFindFirst).not.toHaveBeenCalled();
    // createOwnSpace creates a dedicated non-default "Personal" Space owned by the employee.
    expect(mocks.spaceCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: "org-1",
          name: "Personal",
          createdByUserId: result.userId,
        }),
      }),
    );
    expect(mocks.spaceMemberCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: "org-1",
          userId: result.userId,
          role: "owner",
        }),
      }),
    );
    expect(mocks.employeeLicenseCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: "org-1",
        systemRole: "EMPLOYEE",
        status: "ACTIVE",
        issuedByUserId: "admin-1",
      }),
    });
    expect(result.email).toBe("employee@example.org");
    expect(result.role).toBe("employee");
    expect(result.licenseStatus).toBe("active");
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.action).toBe("enterprise.employee.created");
  });

  it("assigns department SpaceMember and DepartmentMember with assignedByUserId when departmentId is provided", async () => {
    const mocks = createEmployeeTxMock();
    const prisma = {
      space: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      department: {
        findFirst: vi.fn().mockResolvedValue({
          id: "dept-yt",
          name: "YouTube News",
          kind: "YOUTUBE",
          spaceId: "space-dept-yt",
        }),
      },
      $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(mocks.tx)),
    } as unknown as PrismaClient;

    const auth = {
      $context: Promise.resolve({
        password: { hash: vi.fn().mockResolvedValue("hashed-pw") },
      }),
    };

    const result = await createEnterpriseEmployee(
      { prisma, auth: auth as never },
      { userId: "admin-1", spaceId: "admin-personal-space" },
      {
        name: "Editor B",
        email: "editor@example.org",
        password: "password-123",
        role: "dept_manager",
        departmentId: "dept-yt",
        licenseDays: null,
        maxDevices: 2,
      },
      NOW,
    );

    expect(mocks.spaceMemberDeleteMany).toHaveBeenCalledTimes(1);
    expect(mocks.spaceCreate).not.toHaveBeenCalled();
    expect(mocks.spaceMemberCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        spaceId: "space-dept-yt",
        organizationId: "org-1",
        userId: result.userId,
        role: "member",
      }),
    });
    expect(mocks.departmentMemberCreate).toHaveBeenCalledWith({
      data: {
        departmentId: "dept-yt",
        userId: result.userId,
        role: "DEPT_MANAGER",
        assignedByUserId: "admin-1",
      },
    });
    expect(result.departments).toEqual([
      { id: "dept-yt", name: "YouTube News", kind: "youtube", role: "dept_manager" },
    ]);
  });

  it("maps Prisma P2002 unique violation race to ClientError CONFLICT", async () => {
    const p2002 = Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
    const prisma = {
      space: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: vi.fn().mockRejectedValue(p2002),
    } as unknown as PrismaClient;

    const auth = {
      $context: Promise.resolve({
        password: { hash: vi.fn().mockResolvedValue("hashed-pw") },
      }),
    };

    await expect(
      createEnterpriseEmployee(
        { prisma, auth: auth as never },
        { userId: "admin-1", spaceId: "space-1" },
        {
          name: "Race User",
          email: "race@example.org",
          password: "password-123",
          role: "employee",
          licenseDays: 30,
          maxDevices: 1,
        },
        NOW,
      ),
    ).rejects.toMatchObject({
      kind: "CONFLICT",
    });
  });
});

describe("deleteEnterpriseEmployee", () => {
  const actor = { userId: "admin-1" };
  const input = { userId: "emp-1" };

  function setup() {
    const license = {
      id: "lic-1",
      systemRole: "EMPLOYEE",
      user: {
        email: "employee@example.org",
        deactivatedAt: null,
        members: [{ organizationId: "org-1", role: "member" }],
        employeeLicenses: [{ organizationId: "org-1", systemRole: "EMPLOYEE" }],
      },
    };
    const tx = {
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue(license),
        update: vi.fn().mockResolvedValue({}),
      },
      user: { update: vi.fn().mockResolvedValue({}) },
      session: { deleteMany: vi.fn().mockResolvedValue({ count: 2 }) },
      userDevice: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      apiKey: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      pageApp: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      departmentMember: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      channelAssignment: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma = { $transaction: vi.fn(async (run) => run(tx)) } as unknown as PrismaClient;
    const events = { publishOrganizationChange: vi.fn().mockResolvedValue(undefined) };
    const deps = {
      prisma,
      events: events as never,
      env: { adminEmails: ["owner@example.org"] } as never,
    };
    return { license, tx, deps, events };
  }

  it("deactivates only the selected employee, revokes access and preserves work records", async () => {
    const { tx, deps, events } = setup();
    await expect(deleteEnterpriseEmployee(deps, actor, "org-1", input, NOW)).resolves.toEqual({
      ok: true,
      userId: "emp-1",
    });
    expect(tx.employeeLicense.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: "org-1", userId: "emp-1" },
      }),
    );
    expect(tx.user.update).toHaveBeenCalledWith({
      where: { id: "emp-1" },
      data: { deactivatedAt: NOW },
    });
    expect(tx.employeeLicense.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "lic-1" },
        data: expect.objectContaining({ status: "REVOKED", revokedAt: NOW }),
      }),
    );
    expect(tx.session.deleteMany).toHaveBeenCalledWith({ where: { userId: "emp-1" } });
    expect(tx.apiKey.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { referenceId: "emp-1" },
        data: expect.objectContaining({ enabled: false }),
      }),
    );
    expect(tx.departmentMember.deleteMany).toHaveBeenCalledWith({
      where: { userId: "emp-1", department: { organizationId: "org-1" } },
    });
    expect(tx.channelAssignment.deleteMany).toHaveBeenCalledWith({
      where: { userId: "emp-1", channel: { organizationId: "org-1" } },
    });
    expect(auditRows[0]?.action).toBe("enterprise.employee.deleted");
    expect(events.publishOrganizationChange).toHaveBeenCalledWith("org-1");
  });

  it("refuses self-deletion, missing employees, admins and users belonging to another organization", async () => {
    const { tx, deps, license } = setup();
    await expect(
      deleteEnterpriseEmployee(deps, actor, "org-1", { userId: actor.userId }, NOW),
    ).rejects.toThrow(ClientError);
    tx.employeeLicense.findFirst.mockResolvedValueOnce(null);
    await expect(deleteEnterpriseEmployee(deps, actor, "org-1", input, NOW)).rejects.toThrow(
      ClientError,
    );
    license.systemRole = "SUPER_ADMIN";
    await expect(deleteEnterpriseEmployee(deps, actor, "org-1", input, NOW)).rejects.toThrow(
      ClientError,
    );
    license.systemRole = "EMPLOYEE";
    license.user.email = "owner@example.org";
    await expect(deleteEnterpriseEmployee(deps, actor, "org-1", input, NOW)).rejects.toThrow(
      ClientError,
    );
    license.user.email = "employee@example.org";
    license.user.members.push({ organizationId: "org-other", role: "member" });
    await expect(deleteEnterpriseEmployee(deps, actor, "org-1", input, NOW)).rejects.toThrow(
      ClientError,
    );
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.session.deleteMany).not.toHaveBeenCalled();
  });
});

describe("toggleEmployeeLicense", () => {
  it("prevents self-lock and immediately deletes sessions, devices, pageApps, and disables apiKeys on suspension", async () => {
    const publishOrganizationChange = vi.fn().mockResolvedValue(undefined);
    const sessionDeleteMany = vi.fn().mockResolvedValue({ count: 3 });
    const userDeviceUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const pageAppDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const apiKeyUpdateMany = vi.fn().mockResolvedValue({ count: 2 });
    const licenseUpdate = vi.fn().mockResolvedValue({
      id: "lic-1",
      status: "SUSPENDED",
      expiresAt: new Date("2026-12-10T00:00:00.000Z"),
    });

    const prisma = {
      space: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          id: "lic-1",
          status: "ACTIVE",
          expiresAt: new Date("2026-12-10T00:00:00.000Z"),
        }),
        update: licenseUpdate,
      },
      session: { deleteMany: sessionDeleteMany },
      userDevice: { updateMany: userDeviceUpdateMany },
      pageApp: { deleteMany: pageAppDeleteMany },
      apiKey: { updateMany: apiKeyUpdateMany },
    } as unknown as PrismaClient;

    await expect(
      toggleEmployeeLicense(
        { prisma, events: { publishOrganizationChange } as never },
        { userId: "admin-1", spaceId: "space-1" },
        { userId: "admin-1", status: "suspended" },
        NOW,
      ),
    ).rejects.toThrow(ClientError);

    const toggled = await toggleEmployeeLicense(
      { prisma, events: { publishOrganizationChange } as never },
      { userId: "admin-1", spaceId: "space-1" },
      { userId: "emp-1", status: "suspended", reason: "Leave of absence" },
      NOW,
    );

    expect(licenseUpdate).toHaveBeenCalledWith({
      where: { id: "lic-1" },
      data: {
        status: "SUSPENDED",
        expiresAt: new Date("2026-12-10T00:00:00.000Z"),
        note: "Leave of absence",
        issuedByUserId: "admin-1",
        revokedAt: undefined,
      },
      select: { id: true, status: true, expiresAt: true },
    });
    expect(sessionDeleteMany).toHaveBeenCalledWith({ where: { userId: "emp-1" } });
    expect(userDeviceUpdateMany).toHaveBeenCalledWith({
      where: { userId: "emp-1", revokedAt: null },
      data: { revokedAt: NOW, revokedBy: "admin-1" },
    });
    expect(pageAppDeleteMany).toHaveBeenCalledWith({ where: { userId: "emp-1" } });
    expect(apiKeyUpdateMany).toHaveBeenCalledWith({
      where: { referenceId: "emp-1", NOT: { enabled: false } },
      data: { enabled: false, updatedAt: NOW },
    });
    expect(publishOrganizationChange).toHaveBeenCalledWith("org-1");
    expect(securityRows[0]?.type).toBe("enterprise.license.suspended");
    // NOT_AUDITED suppresses duplicate security->audit mirroring; only explicit Admin AuditEvent is written.
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.action).toBe("enterprise.license.suspended");
    expect(toggled).toEqual({
      userId: "emp-1",
      licenseId: "lic-1",
      status: "suspended",
      expiresAt: "2026-12-10T00:00:00.000Z",
      revokedSessionCount: 3,
    });
  });

  it("sets revokedAt on revocation and clears it while extending expiry on reactivation", async () => {
    const licenseUpdate = vi
      .fn()
      .mockResolvedValueOnce({
        id: "lic-1",
        status: "REVOKED",
        expiresAt: null,
      })
      .mockResolvedValueOnce({
        id: "lic-1",
        status: "ACTIVE",
        expiresAt: new Date("2026-12-05T12:00:00.000Z"),
      });

    const prisma = {
      space: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          id: "lic-1",
          status: "ACTIVE",
          expiresAt: new Date("2026-11-20T00:00:00.000Z"),
        }),
        update: licenseUpdate,
      },
      session: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      userDevice: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
      pageApp: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      apiKey: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    } as unknown as PrismaClient;

    await toggleEmployeeLicense(
      { prisma, events: {} as never },
      { userId: "admin-1", spaceId: "space-1" },
      { userId: "emp-1", status: "revoked" },
      NOW,
    );
    expect(licenseUpdate.mock.calls[0]![0].data.revokedAt).toEqual(NOW);
    expect(securityRows[0]?.type).toBe("enterprise.license.revoked");

    await toggleEmployeeLicense(
      { prisma, events: {} as never },
      { userId: "admin-1", spaceId: "space-1" },
      { userId: "emp-1", status: "active", extendDays: 7 },
      NOW,
    );
    expect(licenseUpdate.mock.calls[1]![0].data).toMatchObject({
      status: "ACTIVE",
      note: null,
      revokedAt: null,
      expiresAt: new Date(NOW.getTime() + 7 * 86_400_000),
    });
    expect(securityRows[1]?.type).toBe("enterprise.license.activated");
  });
});

describe("listEnterpriseEmployees, listRedactedBotsForEmployee & readMyEmployeeLicense", () => {
  it("lists employees with org-scoped departments, online/offline sorting, and video counts", async () => {
    const licenseFindMany = vi.fn().mockResolvedValue([
      {
        id: "lic-1",
        userId: "emp-offline",
        systemRole: "EMPLOYEE",
        status: "ACTIVE",
        expiresAt: new Date("2026-11-28T11:00:00.000Z"),
        maxDevices: 1,
        dailyTokenLimit: 10_000,
        dailyBudgetMicros: null,
        lastHeartbeatAt: new Date("2026-11-28T11:58:00.000Z"),
        lastActiveIp: "198.51.100.1",
        clientVersion: "1.0.0",
        note: null,
        user: {
          name: "Offline User",
          email: "off@example.org",
          createdAt: new Date("2026-11-01T00:00:00.000Z"),
          departmentMemberships: [],
        },
      },
      {
        id: "lic-2",
        userId: "emp-online",
        systemRole: "DEPT_MANAGER",
        status: "ACTIVE",
        expiresAt: new Date("2026-12-30T00:00:00.000Z"),
        maxDevices: 2,
        dailyTokenLimit: 50_000,
        dailyBudgetMicros: BigInt(500_000),
        lastHeartbeatAt: new Date("2026-11-28T11:59:45.000Z"),
        lastActiveIp: "203.0.113.9",
        clientVersion: "2.1.0",
        note: "Note text",
        user: {
          name: "Online Manager",
          email: "on@example.org",
          createdAt: new Date("2026-11-02T00:00:00.000Z"),
          departmentMemberships: [
            {
              role: "DEPT_MANAGER",
              department: { id: "dept-1", name: "YouTube", kind: "YOUTUBE" },
            },
          ],
        },
      },
    ]);
    const videoGroupBy = vi.fn().mockResolvedValue([{ userId: "emp-online", _count: { _all: 4 } }]);

    const prisma = {
      space: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
      employeeLicense: { findMany: licenseFindMany },
      usageRecord: {
        groupBy: vi.fn().mockResolvedValue([
          {
            userId: "emp-online",
            _sum: { totalTokens: 3_000, inputTokens: 2_000, outputTokens: 1_000, costUsd: 0.03 },
          },
        ]),
      },
      videoProductionLog: { groupBy: videoGroupBy },
    } as unknown as PrismaClient;

    const output = await listEnterpriseEmployees(
      prisma,
      { userId: "admin-1", spaceId: "space-1" },
      { departmentId: "dept-1" },
      NOW,
    );

    expect(licenseFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: "org-1",
          user: {
            deactivatedAt: null,
            departmentMemberships: {
              some: { departmentId: "dept-1", department: { organizationId: "org-1" } },
            },
          },
        },
      }),
    );
    expect(videoGroupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ["COMPLETED", "PUBLISHED"] },
        }),
        _count: { _all: true },
      }),
    );
    expect(output.onlineThresholdSeconds).toBe(60);
    expect(output.employees.map((e) => e.userId)).toEqual(["emp-online", "emp-offline"]);
    expect(output.employees[0]).toMatchObject({
      presence: "online",
      licenseStatus: "active",
      lastClientVersion: "2.1.0",
      suspendedReason: "Note text",
      videosCompletedToday: 4,
      departments: [{ id: "dept-1", name: "YouTube", kind: "youtube", role: "dept_manager" }],
    });
    expect(output.employees[1]).toMatchObject({
      presence: "offline",
      licenseStatus: "expired",
      videosCompletedToday: 0,
    });
  });

  it("filters active and expired licenses accurately when ACTIVE rows have expiresAt <= now", async () => {
    const rows = [
      {
        id: "lic-active-null",
        userId: "u-active-null",
        systemRole: "EMPLOYEE",
        status: "ACTIVE",
        expiresAt: null,
        maxDevices: 1,
        dailyTokenLimit: null,
        dailyBudgetMicros: null,
        lastHeartbeatAt: null,
        lastActiveIp: null,
        clientVersion: null,
        note: null,
        user: {
          name: "Active Null",
          email: "an@example.org",
          createdAt: new Date("2026-11-01T00:00:00.000Z"),
          departmentMemberships: [],
        },
      },
      {
        id: "lic-active-future",
        userId: "u-active-future",
        systemRole: "EMPLOYEE",
        status: "ACTIVE",
        expiresAt: new Date("2026-12-01T00:00:00.000Z"),
        maxDevices: 1,
        dailyTokenLimit: null,
        dailyBudgetMicros: null,
        lastHeartbeatAt: null,
        lastActiveIp: null,
        clientVersion: null,
        note: null,
        user: {
          name: "Active Future",
          email: "af@example.org",
          createdAt: new Date("2026-11-02T00:00:00.000Z"),
          departmentMemberships: [],
        },
      },
      {
        id: "lic-active-expired-date",
        userId: "u-active-expired",
        systemRole: "EMPLOYEE",
        status: "ACTIVE",
        expiresAt: new Date("2026-11-28T11:59:59.000Z"),
        maxDevices: 1,
        dailyTokenLimit: null,
        dailyBudgetMicros: null,
        lastHeartbeatAt: null,
        lastActiveIp: null,
        clientVersion: null,
        note: null,
        user: {
          name: "Date Expired",
          email: "de@example.org",
          createdAt: new Date("2026-11-03T00:00:00.000Z"),
          departmentMemberships: [],
        },
      },
      {
        id: "lic-db-expired",
        userId: "u-db-expired",
        systemRole: "EMPLOYEE",
        status: "EXPIRED",
        expiresAt: new Date("2026-11-20T00:00:00.000Z"),
        maxDevices: 1,
        dailyTokenLimit: null,
        dailyBudgetMicros: null,
        lastHeartbeatAt: null,
        lastActiveIp: null,
        clientVersion: null,
        note: null,
        user: {
          name: "DB Expired",
          email: "dbe@example.org",
          createdAt: new Date("2026-11-04T00:00:00.000Z"),
          departmentMemberships: [],
        },
      },
    ];

    const matchesClause = (
      row: (typeof rows)[number],
      clause: Record<string, unknown>,
    ): boolean => {
      if ("status" in clause && row.status !== clause.status) return false;
      if ("expiresAt" in clause) {
        const exp = clause.expiresAt as null | { gt?: Date; lte?: Date };
        if (exp === null) return row.expiresAt === null;
        if (!row.expiresAt) return false;
        if (exp.gt && !(row.expiresAt.getTime() > exp.gt.getTime())) return false;
        if (exp.lte && !(row.expiresAt.getTime() <= exp.lte.getTime())) return false;
      }
      if ("OR" in clause && Array.isArray(clause.OR)) {
        return clause.OR.some((sub) => matchesClause(row, sub as Record<string, unknown>));
      }
      return true;
    };

    const licenseFindMany = vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
      rows.filter((row) => matchesClause(row, where)),
    );

    const prisma = {
      space: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
      employeeLicense: { findMany: licenseFindMany },
      usageRecord: { groupBy: vi.fn().mockResolvedValue([]) },
      videoProductionLog: { groupBy: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;

    const activeOutput = await listEnterpriseEmployees(
      prisma,
      { userId: "admin-1", spaceId: "space-1" },
      { status: "active" },
      NOW,
    );
    expect(licenseFindMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: {
          organizationId: "org-1",
          user: { deactivatedAt: null },
          status: "ACTIVE",
          OR: [{ expiresAt: null }, { expiresAt: { gt: NOW } }],
        },
      }),
    );
    expect(activeOutput.employees.map((e) => e.userId).sort()).toEqual([
      "u-active-future",
      "u-active-null",
    ]);

    const expiredOutput = await listEnterpriseEmployees(
      prisma,
      { userId: "admin-1", spaceId: "space-1" },
      { status: "expired" },
      NOW,
    );
    expect(licenseFindMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: {
          organizationId: "org-1",
          user: { deactivatedAt: null },
          OR: [{ status: "EXPIRED" }, { status: "ACTIVE", expiresAt: { lte: NOW } }],
        },
      }),
    );
    expect(expiredOutput.employees.map((e) => e.userId).sort()).toEqual([
      "u-active-expired",
      "u-db-expired",
    ]);
    expect(expiredOutput.employees.every((e) => e.licenseStatus === "expired")).toBe(true);

    await listEnterpriseEmployees(
      prisma,
      { userId: "admin-1", spaceId: "space-1" },
      { status: "suspended" },
      NOW,
    );
    expect(licenseFindMany).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        where: { organizationId: "org-1", status: "SUSPENDED", user: { deactivatedAt: null } },
      }),
    );

    await listEnterpriseEmployees(
      prisma,
      { userId: "admin-1", spaceId: "space-1" },
      { status: "revoked" },
      NOW,
    );
    expect(licenseFindMany).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        where: { organizationId: "org-1", status: "REVOKED", user: { deactivatedAt: null } },
      }),
    );
  });

  it("listRedactedBotsForEmployee deduplicates shared bots across departments", async () => {
    const prisma = {
      departmentBotGrant: {
        findMany: vi.fn().mockResolvedValue([
          {
            topicLabel: "Finance",
            bot: {
              id: "bot-1",
              name: "Script Bot",
              description: "Helps draft",
              avatarSet: "amber",
              color: null,
            },
          },
          {
            topicLabel: "News",
            bot: {
              id: "bot-1",
              name: "Script Bot",
              description: "Helps draft",
              avatarSet: "amber",
              color: null,
            },
          },
        ]),
      },
    } as unknown as PrismaClient;

    const bots = await listRedactedBotsForEmployee(prisma, "emp-1");
    expect(bots).toEqual([
      {
        id: "bot-1",
        name: "Script Bot",
        avatar: "amber",
        topicLabel: "Finance",
        description: "Helps draft",
      },
    ]);
  });

  it("readMyEmployeeLicense uses findFirst and marks expired ACTIVE license as expired", async () => {
    const prisma = {
      employeeLicense: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({
            organizationId: "org-1",
            systemRole: "EMPLOYEE",
            status: "ACTIVE",
            expiresAt: new Date("2026-11-28T11:00:00.000Z"),
            maxDevices: 1,
            lastHeartbeatAt: new Date("2026-11-28T11:59:30.000Z"),
          })
          .mockResolvedValueOnce({
            dailyTokenLimit: 10_000,
            dailyBudgetMicros: null,
          }),
      },
      usageRecord: {
        aggregate: vi.fn().mockResolvedValue({
          _sum: { totalTokens: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
        }),
      },
    } as unknown as PrismaClient;

    const output = await readMyEmployeeLicense(prisma, "emp-1", NOW, "org-1");
    expect(output).toMatchObject({
      userId: "emp-1",
      role: "employee",
      licenseStatus: "expired",
      presence: "online",
      maxDevices: 1,
    });
  });
});
