import type {
  Actor,
  ChannelPlatform,
  DepartmentKind,
  EnterpriseRole,
  ErrorSeverity,
  ErrorSource,
  LicenseStatus,
  VideoStatus,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { RoleForbiddenError } from "./enterprise-errors.js";
import type { EnterpriseAccessContext } from "./license-gate.js";
import { normalizeEnterpriseRole, normalizeLicenseStatus } from "./license-gate.js";

export type DbSystemRole = "SUPER_ADMIN" | "DEPT_MANAGER" | "EMPLOYEE" | "REVIEWER";
export type DbDepartmentKind = "YOUTUBE" | "FACEBOOK" | "TIKTOK" | "GENERAL";
export type DbLicenseStatus = "ACTIVE" | "SUSPENDED" | "EXPIRED" | "REVOKED";
export type DbChannelPlatform = "YOUTUBE" | "FACEBOOK" | "TIKTOK";
export type DbVideoStatus = "IN_PROGRESS" | "WAITING_REVIEW" | "COMPLETED" | "PUBLISHED" | "FAILED";
export type DbErrorSource =
  | "EMPLOYEE_CLIENT"
  | "API_GATEWAY"
  | "MCP_SERVER"
  | "BOT_WORKER"
  | "VIDEO_PIPELINE";
export type DbErrorSeverity = "WARN" | "ERROR" | "CRITICAL";

export function toDbSystemRole(role: EnterpriseRole): DbSystemRole {
  switch (role) {
    case "super_admin":
      return "SUPER_ADMIN";
    case "dept_manager":
      return "DEPT_MANAGER";
    case "reviewer":
      return "REVIEWER";
    default:
      return "EMPLOYEE";
  }
}

export function toDepartmentKind(raw: string): DepartmentKind {
  const normalized = raw.toLowerCase();
  if (
    normalized === "youtube" ||
    normalized === "facebook" ||
    normalized === "tiktok" ||
    normalized === "general"
  ) {
    return normalized;
  }
  return "general";
}

export function toDbDepartmentKind(kind: DepartmentKind): DbDepartmentKind {
  switch (kind) {
    case "facebook":
      return "FACEBOOK";
    case "tiktok":
      return "TIKTOK";
    case "general":
      return "GENERAL";
    default:
      return "YOUTUBE";
  }
}

export function toDbLicenseStatus(status: LicenseStatus): DbLicenseStatus {
  switch (status) {
    case "active":
      return "ACTIVE";
    case "expired":
      return "EXPIRED";
    case "revoked":
      return "REVOKED";
    default:
      return "SUSPENDED";
  }
}

export function toChannelPlatform(raw: string): ChannelPlatform {
  const normalized = raw.toLowerCase();
  if (normalized === "youtube" || normalized === "facebook" || normalized === "tiktok") {
    return normalized;
  }
  return "youtube";
}

export function toDbChannelPlatform(platform: ChannelPlatform): DbChannelPlatform {
  switch (platform) {
    case "facebook":
      return "FACEBOOK";
    case "tiktok":
      return "TIKTOK";
    default:
      return "YOUTUBE";
  }
}

export function toVideoStatus(raw: string): VideoStatus {
  const normalized = raw.toLowerCase();
  if (
    normalized === "in_progress" ||
    normalized === "waiting_review" ||
    normalized === "completed" ||
    normalized === "published" ||
    normalized === "failed"
  ) {
    return normalized;
  }
  return "in_progress";
}

export function toDbVideoStatus(status: VideoStatus): DbVideoStatus {
  switch (status) {
    case "waiting_review":
      return "WAITING_REVIEW";
    case "completed":
      return "COMPLETED";
    case "published":
      return "PUBLISHED";
    case "failed":
      return "FAILED";
    default:
      return "IN_PROGRESS";
  }
}

export function toErrorSource(raw: string): ErrorSource {
  const normalized = raw.toLowerCase();
  if (
    normalized === "employee_client" ||
    normalized === "api_gateway" ||
    normalized === "mcp_server" ||
    normalized === "bot_worker" ||
    normalized === "video_pipeline"
  ) {
    return normalized;
  }
  return "employee_client";
}

export function toDbErrorSource(source: ErrorSource): DbErrorSource {
  switch (source) {
    case "api_gateway":
      return "API_GATEWAY";
    case "mcp_server":
      return "MCP_SERVER";
    case "bot_worker":
      return "BOT_WORKER";
    case "video_pipeline":
      return "VIDEO_PIPELINE";
    default:
      return "EMPLOYEE_CLIENT";
  }
}

export function toErrorSeverity(raw: string): ErrorSeverity {
  const normalized = raw.toLowerCase();
  if (normalized === "warn" || normalized === "error" || normalized === "critical") {
    return normalized;
  }
  return "error";
}

export function toDbErrorSeverity(severity: ErrorSeverity): DbErrorSeverity {
  switch (severity) {
    case "warn":
      return "WARN";
    case "critical":
      return "CRITICAL";
    default:
      return "ERROR";
  }
}

export function roundUsd(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return Math.round(amount * 1_000_000) / 1_000_000;
}

export interface EnterpriseActorScope {
  organizationId: string;
  userId: string;
  role: EnterpriseRole;
  isDeploymentAdmin: boolean;
  managerDepartmentIds: Set<string>;
}

/**
 * Resolves the target organization for an enterprise RPC call.
 * If `enterprise.organizationId` is already bound by `verifyEmployeeLicense`, uses it directly.
 * Otherwise (e.g. deployment admin email), resolves from the active Space, falling back from a
 * personal signup org (`slug: user-...`) with zero enterprise rows to the user's enterprise org.
 */
export async function resolveEnterpriseOrganizationId(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  enterprise?: Pick<EnterpriseAccessContext, "organizationId">,
): Promise<string> {
  if (enterprise?.organizationId) {
    return enterprise.organizationId;
  }

  return runAsSystem("resolve enterprise organization id", async () => {
    const space =
      typeof prisma?.space?.findUnique === "function"
        ? await prisma.space.findUnique({
            where: { id: actor.spaceId },
            select: { organizationId: true },
          })
        : null;

    if (space?.organizationId) {
      const org =
        typeof prisma?.organization?.findUnique === "function"
          ? await prisma.organization.findUnique({
              where: { id: space.organizationId },
              select: { slug: true },
            })
          : null;
      if (org?.slug?.startsWith("user-")) {
        const [anyLic, anyDept] = await Promise.all([
          typeof prisma?.employeeLicense?.findFirst === "function"
            ? prisma.employeeLicense.findFirst({
                where: { organizationId: space.organizationId },
                select: { id: true },
              })
            : Promise.resolve(null),
          typeof prisma?.department?.findFirst === "function"
            ? prisma.department.findFirst({
                where: { organizationId: space.organizationId },
                select: { id: true },
              })
            : Promise.resolve(null),
        ]);
        if (!anyLic && !anyDept) {
          const enterpriseLic =
            typeof prisma?.employeeLicense?.findFirst === "function"
              ? await prisma.employeeLicense.findFirst({
                  where: { userId: actor.userId },
                  orderBy: [{ createdAt: "desc" }, { id: "desc" }],
                  select: { organizationId: true },
                })
              : null;
          if (enterpriseLic?.organizationId) {
            return enterpriseLic.organizationId;
          }
          const nonPersonalMember =
            typeof prisma?.member?.findFirst === "function"
              ? await prisma.member.findFirst({
                  where: {
                    userId: actor.userId,
                    role: { not: "guest" },
                    organization: { NOT: { slug: { startsWith: "user-" } } },
                  },
                  orderBy: [{ createdAt: "desc" }],
                  select: { organizationId: true },
                })
              : null;
          if (nonPersonalMember?.organizationId) {
            return nonPersonalMember.organizationId;
          }
        }
      }
      return space.organizationId;
    }

    const license =
      typeof prisma?.employeeLicense?.findFirst === "function"
        ? await prisma.employeeLicense.findFirst({
            where: { userId: actor.userId },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            select: { organizationId: true },
          })
        : null;
    if (license?.organizationId) return license.organizationId;

    const membership =
      typeof prisma?.member?.findFirst === "function"
        ? await prisma.member.findFirst({
            where: { userId: actor.userId, role: { not: "guest" } },
            orderBy: [{ createdAt: "asc" }],
            select: { organizationId: true },
          })
        : null;
    if (membership?.organizationId) return membership.organizationId;

    throw new ClientError(
      "NOT_FOUND",
      "No organization found for this enterprise request.",
      "ORGANIZATION_NOT_FOUND",
    );
  });
}

/**
 * Resolves the caller's effective Enterprise role and managed department IDs inside `organizationId`.
 */
export async function resolveEnterpriseActorScope(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  enterprise: EnterpriseAccessContext,
): Promise<EnterpriseActorScope> {
  const organizationId = await resolveEnterpriseOrganizationId(prisma, actor, enterprise);

  let role: EnterpriseRole = enterprise.role;
  const isDeploymentAdmin = enterprise.isAdmin && enterprise.licenseId === null;

  if (!isDeploymentAdmin && enterprise.organizationId !== organizationId) {
    const license = await runAsSystem("resolve org-specific enterprise role", () =>
      prisma.employeeLicense.findFirst({
        where: { organizationId, userId: actor.userId },
        select: { systemRole: true, status: true },
      }),
    );
    if (!license) {
      throw new RoleForbiddenError("You do not hold an enterprise role in this organization.");
    }
    role = normalizeEnterpriseRole(license.systemRole);
    if (normalizeLicenseStatus(license.status) !== "active" && role !== "super_admin") {
      throw new RoleForbiddenError("Your license in this organization is not active.");
    }
  }

  const managerDepartmentIds = new Set<string>();
  if (role === "dept_manager") {
    const deptMembers = await runAsSystem("load dept_manager department scopes", () =>
      prisma.departmentMember.findMany({
        where: {
          userId: actor.userId,
          role: "DEPT_MANAGER",
          department: { organizationId },
        },
        select: { departmentId: true },
      }),
    );
    for (const row of deptMembers) {
      managerDepartmentIds.add(row.departmentId);
    }
  }

  return {
    organizationId,
    userId: actor.userId,
    role,
    isDeploymentAdmin,
    managerDepartmentIds,
  };
}

export function assertEnterpriseRole(
  scope: EnterpriseActorScope,
  allowedRoles: readonly EnterpriseRole[],
  message?: string,
): void {
  if (!allowedRoles.includes(scope.role)) {
    throw new RoleForbiddenError(message);
  }
}

export function assertManagerDepartmentScope(
  scope: EnterpriseActorScope,
  departmentId: string | null | undefined,
): void {
  if (scope.role === "super_admin") return;
  if (
    scope.role === "dept_manager" &&
    departmentId &&
    scope.managerDepartmentIds.has(departmentId)
  ) {
    return;
  }
  throw new RoleForbiddenError("You can only manage resources inside your assigned departments.");
}

const SENSITIVE_KEY_PATTERN =
  /^(?:authorization|auth|secret|password|passwd|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|cookie|set-cookie|credential|private[-_]?key|session[-_]?id)$/i;

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function scrubSensitiveString(value: string): string {
  return value
    .replace(/bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(
      /\b(authorization|api[-_]?key|secret|password|token|cookie)\s*[:=]\s*(?!Bearer\b)([^\s,;]+)/gi,
      "$1=[REDACTED]",
    );
}

/**
 * Recursively scrubs credentials, Bearer tokens, cookies, and API keys from error `contextJson`
 * before persisting to `system_error_logs`.
 */
export function scrubErrorContext(
  value: unknown,
  seen = new WeakSet<object>(),
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      return scrubSensitiveString(node);
    }
    if (node === null || node === undefined || typeof node !== "object") {
      return node;
    }
    if (node instanceof Date) {
      return node.toISOString();
    }
    if (seen.has(node)) {
      return "[CIRCULAR]";
    }
    seen.add(node);
    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(node as Record<string, unknown>)) {
      if (DANGEROUS_KEYS.has(key) || typeof entry === "function") continue;
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = walk(entry);
      }
    }
    return out;
  };
  return walk(value) as Record<string, unknown>;
}
