import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";
import type { LicenseStatus, SystemRole } from "../generated/prisma/enums.js";
import { LicenseInvalidError, LicenseNotFoundError } from "./errors.js";
import { assertActiveOrgMember } from "./ownership.js";

export type UpsertEmployeeLicenseInput = {
  organizationId: string;
  userId: string;
  systemRole?: SystemRole;
  status?: LicenseStatus;
  startsAt?: Date | null;
  expiresAt?: Date | null;
  maxDevices?: number;
  dailyTokenLimit?: number | null;
  monthlyTokenLimit?: number | null;
  dailyBudgetMicros?: bigint | null;
  note?: string | null;
  issuedByUserId?: string | null;
  revokedAt?: Date | null;
};

export type SetEmployeeLicenseStatusInput = {
  organizationId: string;
  userId: string;
  status: LicenseStatus;
  note?: string | null;
  revokedAt?: Date | null;
};

export type RecordLicenseHeartbeatInput = {
  organizationId: string;
  userId: string;
  clientVersion?: string | null;
  lastActiveIp?: string | null;
  now?: Date;
};

function assertPositiveMaxDevices(maxDevices: number | undefined): void {
  if (maxDevices !== undefined && (!Number.isInteger(maxDevices) || maxDevices <= 0)) {
    throw new ClientError("BAD_REQUEST", "License maxDevices must be a positive integer.");
  }
}

export async function upsertEmployeeLicense(db: PrismaClient, input: UpsertEmployeeLicenseInput) {
  assertPositiveMaxDevices(input.maxDevices);
  await assertActiveOrgMember(db, input.organizationId, input.userId);
  const createStatus = input.status ?? "ACTIVE";
  const createRevokedAt =
    input.revokedAt !== undefined
      ? input.revokedAt
      : createStatus === "REVOKED"
        ? new Date()
        : null;
  const updateRevokedAt =
    input.revokedAt !== undefined
      ? input.revokedAt
      : input.status === "REVOKED"
        ? new Date()
        : input.status === "ACTIVE"
          ? null
          : undefined;
  return db.employeeLicense.upsert({
    where: {
      organizationId_userId: {
        organizationId: input.organizationId,
        userId: input.userId,
      },
    },
    create: {
      organizationId: input.organizationId,
      userId: input.userId,
      systemRole: input.systemRole ?? "EMPLOYEE",
      status: createStatus,
      startsAt: input.startsAt ?? null,
      expiresAt: input.expiresAt ?? null,
      maxDevices: input.maxDevices ?? 2,
      dailyTokenLimit: input.dailyTokenLimit ?? null,
      monthlyTokenLimit: input.monthlyTokenLimit ?? null,
      dailyBudgetMicros: input.dailyBudgetMicros ?? null,
      note: input.note ?? null,
      issuedByUserId: input.issuedByUserId ?? null,
      revokedAt: createRevokedAt,
    },
    update: {
      ...(input.systemRole !== undefined ? { systemRole: input.systemRole } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.startsAt !== undefined ? { startsAt: input.startsAt } : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      ...(input.maxDevices !== undefined ? { maxDevices: input.maxDevices } : {}),
      ...(input.dailyTokenLimit !== undefined ? { dailyTokenLimit: input.dailyTokenLimit } : {}),
      ...(input.monthlyTokenLimit !== undefined
        ? { monthlyTokenLimit: input.monthlyTokenLimit }
        : {}),
      ...(input.dailyBudgetMicros !== undefined
        ? { dailyBudgetMicros: input.dailyBudgetMicros }
        : {}),
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(input.issuedByUserId !== undefined ? { issuedByUserId: input.issuedByUserId } : {}),
      ...(updateRevokedAt !== undefined ? { revokedAt: updateRevokedAt } : {}),
    },
  });
}

export async function setEmployeeLicenseStatus(
  db: PrismaClient,
  input: SetEmployeeLicenseStatusInput,
) {
  const existing = await db.employeeLicense.findFirst({
    where: { organizationId: input.organizationId, userId: input.userId },
    select: { id: true },
  });
  if (!existing) {
    throw new LicenseNotFoundError();
  }
  const revokedAt =
    input.revokedAt !== undefined
      ? input.revokedAt
      : input.status === "REVOKED"
        ? new Date()
        : input.status === "ACTIVE"
          ? null
          : undefined;
  return db.employeeLicense.update({
    where: { id: existing.id },
    data: {
      status: input.status,
      ...(input.note !== undefined ? { note: input.note } : {}),
      ...(revokedAt !== undefined ? { revokedAt } : {}),
    },
  });
}

/**
 * Resolves the employee's license for an organization and enforces status/date bounds.
 * Automatically transitions ACTIVE -> EXPIRED when `expiresAt <= now`.
 */
export async function resolveAndEnforceLicense(
  db: PrismaClient,
  input: { organizationId: string; userId: string; now?: Date },
) {
  const now = input.now ?? new Date();
  const license = await db.employeeLicense.findFirst({
    where: { organizationId: input.organizationId, userId: input.userId },
  });
  if (!license) {
    throw new LicenseInvalidError(
      "LICENSE_INVALID",
      "No active license found for this organization.",
    );
  }
  if (license.status === "REVOKED") {
    throw new LicenseInvalidError("LICENSE_REVOKED", "Your license has been revoked.");
  }
  if (license.status === "SUSPENDED") {
    throw new LicenseInvalidError("LICENSE_SUSPENDED", "Your license is suspended.");
  }
  if (license.status === "EXPIRED") {
    throw new LicenseInvalidError("LICENSE_EXPIRED", "Your license has expired.");
  }
  if (license.startsAt && license.startsAt.getTime() > now.getTime()) {
    throw new LicenseInvalidError("LICENSE_INVALID", "Your license is not active yet.");
  }
  if (license.expiresAt && license.expiresAt.getTime() <= now.getTime()) {
    // Persist expiry via runAsSystem because RLS restricts direct employee writes on employee_licenses.
    await runAsSystem("auto-expire employee license", () =>
      db.employeeLicense.updateMany({
        where: {
          id: license.id,
          status: "ACTIVE",
          expiresAt: { lte: now },
        },
        data: { status: "EXPIRED" },
      }),
    );
    throw new LicenseInvalidError("LICENSE_EXPIRED", "Your license has expired.");
  }
  return license;
}

/**
 * Updates heartbeat metadata for an employee after verifying active org membership and license.
 * Runs the narrow field update under `runAsSystem` so employees cannot mutate role/status via SQL.
 */
export async function recordLicenseHeartbeat(db: PrismaClient, input: RecordLicenseHeartbeatInput) {
  const now = input.now ?? new Date();
  const membership = await db.member.findFirst({
    where: {
      organizationId: input.organizationId,
      userId: input.userId,
      role: { not: "guest" },
    },
    select: { id: true },
  });
  if (!membership) {
    throw new LicenseInvalidError(
      "LICENSE_INVALID",
      "Active organization membership is required for heartbeat.",
    );
  }
  const license = await resolveAndEnforceLicense(db, {
    organizationId: input.organizationId,
    userId: input.userId,
    now,
  });
  return runAsSystem("update employee license heartbeat", () =>
    db.employeeLicense.update({
      where: { id: license.id },
      data: {
        lastHeartbeatAt: now,
        ...(input.clientVersion !== undefined ? { clientVersion: input.clientVersion } : {}),
        ...(input.lastActiveIp !== undefined ? { lastActiveIp: input.lastActiveIp } : {}),
      },
    }),
  );
}

export async function listOrganizationLicenses(
  db: PrismaClient,
  input: { organizationId: string; status?: LicenseStatus; systemRole?: SystemRole },
) {
  return db.employeeLicense.findMany({
    where: {
      organizationId: input.organizationId,
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.systemRole !== undefined ? { systemRole: input.systemRole } : {}),
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: {
      user: {
        select: { id: true, name: true, email: true, image: true },
      },
    },
  });
}
