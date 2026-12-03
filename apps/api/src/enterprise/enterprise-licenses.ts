import type {
  EnterpriseLicenseDto,
  EnterpriseLicenseHeartbeatInput,
  EnterpriseLicenseHeartbeatOutput,
  EnterpriseListLicensesInput,
  EnterpriseSetLicenseStatusInput,
  EnterpriseUpsertLicenseInput,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  listOrganizationLicenses as dbListOrganizationLicenses,
  recordLicenseHeartbeat as dbRecordLicenseHeartbeat,
  setEmployeeLicenseStatus as dbSetEmployeeLicenseStatus,
  upsertEmployeeLicense as dbUpsertEmployeeLicense,
  recordAuditEvent,
  recordSecurityEvent,
  runAsSystem,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";
import type { EnterpriseActorScope } from "./enterprise-context.js";
import { assertEnterpriseRole, toDbLicenseStatus, toDbSystemRole } from "./enterprise-context.js";
import { normalizeEnterpriseRole, normalizeLicenseStatus } from "./license-gate.js";

const DAY_MS = 86_400_000;

function mapLicenseDto(row: {
  id: string;
  organizationId: string;
  userId: string;
  systemRole: string;
  status: string;
  startsAt: Date | null;
  expiresAt: Date | null;
  maxDevices: number;
  dailyTokenLimit: number | null;
  monthlyTokenLimit: number | null;
  dailyBudgetMicros: bigint | null;
  lastHeartbeatAt: Date | null;
  clientVersion: string | null;
  note: string | null;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  user?: { name: string; email: string };
}): EnterpriseLicenseDto {
  return {
    id: row.id,
    organizationId: row.organizationId,
    userId: row.userId,
    ...(row.user ? { userName: row.user.name, userEmail: row.user.email } : {}),
    systemRole: normalizeEnterpriseRole(row.systemRole),
    status: normalizeLicenseStatus(row.status),
    startsAt: row.startsAt ? row.startsAt.toISOString() : null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    maxDevices: row.maxDevices,
    dailyTokenLimit: row.dailyTokenLimit,
    monthlyTokenLimit: row.monthlyTokenLimit,
    dailyBudgetMicros: row.dailyBudgetMicros !== null ? Number(row.dailyBudgetMicros) : null,
    lastHeartbeatAt: row.lastHeartbeatAt ? row.lastHeartbeatAt.toISOString() : null,
    clientVersion: row.clientVersion ?? null,
    note: row.note ?? null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listEnterpriseLicenses(
  deps: Pick<RouterDeps, "prisma">,
  scope: EnterpriseActorScope,
  input?: EnterpriseListLicensesInput,
): Promise<EnterpriseLicenseDto[]> {
  assertEnterpriseRole(scope, ["super_admin"]);

  const rows = await runAsSystem("list organization employee licenses", () =>
    dbListOrganizationLicenses(deps.prisma, {
      organizationId: scope.organizationId,
      status: input?.status !== undefined ? toDbLicenseStatus(input.status) : undefined,
      systemRole: input?.systemRole !== undefined ? toDbSystemRole(input.systemRole) : undefined,
    }),
  );

  return rows.map(mapLicenseDto);
}

export async function upsertEnterpriseLicense(
  deps: Pick<RouterDeps, "prisma" | "events" | "htgWorkerDisconnect">,
  scope: EnterpriseActorScope,
  input: EnterpriseUpsertLicenseInput,
): Promise<EnterpriseLicenseDto> {
  assertEnterpriseRole(scope, ["super_admin"]);

  const upserted = await runAsSystem("upsert enterprise employee license", () =>
    dbUpsertEmployeeLicense(deps.prisma, {
      organizationId: scope.organizationId,
      userId: input.userId,
      systemRole: toDbSystemRole(input.systemRole),
      status: toDbLicenseStatus(input.status),
      startsAt:
        input.startsAt !== undefined
          ? input.startsAt
            ? new Date(input.startsAt)
            : null
          : undefined,
      expiresAt:
        input.expiresAt !== undefined
          ? input.expiresAt
            ? new Date(input.expiresAt)
            : null
          : undefined,
      maxDevices: input.maxDevices,
      dailyTokenLimit: input.dailyTokenLimit,
      monthlyTokenLimit: input.monthlyTokenLimit,
      dailyBudgetMicros:
        input.dailyBudgetMicros !== undefined && input.dailyBudgetMicros !== null
          ? BigInt(input.dailyBudgetMicros)
          : input.dailyBudgetMicros,
      note: input.note,
      issuedByUserId: scope.userId,
    }),
  );

  if (input.status === "suspended" || input.status === "revoked" || input.status === "expired") {
    await bestEffort(
      "disconnect employee HTG workers on license lock",
      deps.htgWorkerDisconnect?.(input.userId, "suspended") ?? Promise.resolve(),
    );
  }

  void deps.events?.publishOrganizationChange?.(scope.organizationId);

  return mapLicenseDto(upserted);
}

export async function setEnterpriseLicenseStatus(
  deps: Pick<RouterDeps, "prisma" | "events" | "htgWorkerDisconnect">,
  scope: EnterpriseActorScope,
  input: EnterpriseSetLicenseStatusInput,
  now = new Date(),
): Promise<EnterpriseLicenseDto> {
  assertEnterpriseRole(scope, ["super_admin"]);

  if (input.userId === scope.userId && input.status !== "active") {
    throw new ClientError(
      "BAD_REQUEST",
      "Administrators cannot suspend or revoke their own license.",
    );
  }

  const note = input.reason !== undefined ? input.reason : input.note;
  const dbStatus = toDbLicenseStatus(input.status);

  // Preserve active sessions and API keys on suspend/revoke so existing callers receive
  // HTTP 403 with LICENSE_SUSPENDED / LICENSE_REVOKED (and SSE streams disconnect via stillAuthorized).
  let updated = await runAsSystem("set enterprise license status", () =>
    dbSetEmployeeLicenseStatus(deps.prisma, {
      organizationId: scope.organizationId,
      userId: input.userId,
      status: dbStatus,
      note,
    }),
  );

  if (input.status === "active" && input.extendDays) {
    const baseMs = Math.max(now.getTime(), updated.expiresAt?.getTime() ?? 0);
    const nextExpiresAt = new Date(baseMs + input.extendDays * DAY_MS);
    updated = await runAsSystem("extend reactivated enterprise license expiry", () =>
      deps.prisma.employeeLicense.update({
        where: { id: updated.id },
        data: { expiresAt: nextExpiresAt },
      }),
    );
  }

  if (input.status === "suspended" || input.status === "revoked" || input.status === "expired") {
    await bestEffort(
      "disconnect employee HTG workers on license lock",
      deps.htgWorkerDisconnect?.(input.userId, "suspended") ?? Promise.resolve(),
    );
  }

  const eventType =
    input.status === "active"
      ? ("enterprise.license.activated" as const)
      : input.status === "suspended"
        ? ("enterprise.license.suspended" as const)
        : ("enterprise.license.revoked" as const);

  await Promise.all([
    recordAuditEvent({
      action: eventType,
      actor: { type: "user", id: scope.userId },
      organizationId: scope.organizationId,
      target: { type: "user", id: input.userId, label: updated.status },
      metadata: {
        licenseId: updated.id,
        reason: note ?? null,
        expiresAt: updated.expiresAt?.toISOString() ?? null,
      },
    }),
    recordSecurityEvent({
      type: eventType,
      userId: input.userId,
      metadata: {
        byAdminId: scope.userId,
        status: updated.status,
      },
    }),
  ]);

  void deps.events?.publishOrganizationChange?.(scope.organizationId);

  return mapLicenseDto(updated);
}

export async function recordEnterpriseHeartbeat(
  deps: Pick<RouterDeps, "prisma" | "events">,
  scope: EnterpriseActorScope,
  input: EnterpriseLicenseHeartbeatInput | undefined,
  clientIp?: string,
  now = new Date(),
): Promise<EnterpriseLicenseHeartbeatOutput> {
  const clientVersion = input?.clientVersion ?? input?.appVersion ?? undefined;

  if (scope.isDeploymentAdmin) {
    const existing = await runAsSystem("check admin license row for heartbeat", () =>
      deps.prisma.employeeLicense.findFirst({
        where: { organizationId: scope.organizationId, userId: scope.userId },
        select: { id: true },
      }),
    );
    if (!existing) {
      void deps.events?.publishOrganizationChange?.(scope.organizationId);
      return {
        valid: true,
        status: "active",
        lastHeartbeatAt: now.toISOString(),
        expiresAt: null,
      };
    }
  }

  const updated = await runAsSystem("record enterprise license heartbeat", () =>
    dbRecordLicenseHeartbeat(deps.prisma, {
      organizationId: scope.organizationId,
      userId: scope.userId,
      clientVersion,
      lastActiveIp: clientIp ?? null,
      now,
    }),
  );

  void deps.events?.publishOrganizationChange?.(scope.organizationId);

  return {
    valid: true,
    status: normalizeLicenseStatus(updated.status),
    lastHeartbeatAt: (updated.lastHeartbeatAt ?? now).toISOString(),
    expiresAt: updated.expiresAt ? updated.expiresAt.toISOString() : null,
  };
}
