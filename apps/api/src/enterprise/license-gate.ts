import type { EnterpriseRole, LicenseStatus } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  LicenseInvalidError as DbLicenseInvalidError,
  isOwnerRole,
  recordSecurityEvent,
  resolveAndEnforceLicense,
  runAsSystem,
} from "@rakazo/db";
import {
  DeviceLimitExceededError,
  EmployeeRestrictedRouteError,
  EnterpriseAdminRequiredError,
  LicenseExpiredError,
  LicenseInvalidError,
  LicenseRevokedError,
  LicenseSuspendedError,
} from "./enterprise-errors.js";

/**
 * Ngữ cảnh phân quyền Enterprise gắn vào mỗi request đã xác thực (oRPC, SSE, MCP).
 * Được tính từ bảng `employee_licenses`, `user` và biến môi trường `RAKAZO_ADMIN_EMAILS`.
 */
export interface EnterpriseAccessContext {
  role: EnterpriseRole;
  isAdmin: boolean;
  isEmployee: boolean;
  licenseId: string | null;
  organizationId: string | null;
  licenseStatus: LicenseStatus | null;
  expiresAt: Date | null;
  maxDevices: number | null;
}

export interface LicenseCheckInput {
  userId: string;
  organizationId?: string;
  email?: string | null;
  adminEmails?: readonly string[];
  /** Device ID do Employee Client gửi qua header `x-rakazo-device-id` (dùng để tham chiếu nếu cần). */
  deviceId?: string;
  /** Session ID hiện tại (dùng để kiểm tra số phiên đang hoạt động so với `maxDevices`). */
  sessionId?: string;
  now?: Date;
}

/**
 * Danh sách các đường dẫn oRPC bị CHẶN TUYỆT ĐỐI đối với tài khoản có vai trò `employee` / `reviewer`.
 * Hiện giữ chặn tuyệt đối khu vực quản trị hệ thống (`/admin`, `audit`, `deployment`, `updater`,
 * `accessGrants`) và quản lý thành viên tổ chức, đồng thời cho phép nhân viên mở chat, dùng Bot
 * và cắm API Key trong Space riêng của mình như bình thường để cấu hình dần từng mục.
 */
const EMPLOYEE_BLOCKED_RPC_PREFIXES = new Set<string>([
  "admin",
  "audit",
  "availability",
  "deployment",
  "updater",
  "accessGrants",
]);

/** Các thao tác quản trị tổ chức mà nhân viên không được gọi. */
const EMPLOYEE_BLOCKED_RPC_PATHS = new Set<string>([
  "organizations/create",
  "organizations/rename",
  "organizations/remove",
  "bots/restoreInstructions",
  "artifacts/listSpace",
  "artifacts/listVersions",
  "artifacts/getById",
  "artifacts/remove",
  "computerProvider/get",
  "computerProvider/update",
  "computerProvider/account/update",
  "computerProvider/account/signIn/begin",
  "computerProvider/account/signIn/complete",
]);

const EMPLOYEE_BLOCKED_PATH_PREFIXES = [
  "organizations/members/",
  "organizations/invitations/",
  "account/audit/",
  "account/deployment/",
] as const;

export function normalizeEnterpriseRole(raw: string | null | undefined): EnterpriseRole {
  const normalized = raw?.toLowerCase();
  if (
    normalized === "super_admin" ||
    normalized === "dept_manager" ||
    normalized === "employee" ||
    normalized === "reviewer"
  ) {
    return normalized;
  }
  return "employee";
}

export function normalizeLicenseStatus(raw: string | null | undefined): LicenseStatus {
  const normalized = raw?.toLowerCase();
  if (
    normalized === "active" ||
    normalized === "suspended" ||
    normalized === "expired" ||
    normalized === "revoked"
  ) {
    return normalized;
  }
  return "suspended";
}

export async function resolveSpaceOrganizationId(
  prisma: PrismaClient,
  spaceId: string,
): Promise<string | undefined> {
  if (typeof prisma?.space?.findUnique !== "function") return undefined;
  const space = await runAsSystem("resolve actor space organization", () =>
    prisma.space.findUnique({
      where: { id: spaceId },
      select: { organizationId: true },
    }),
  );
  return space?.organizationId ?? undefined;
}

export function isConfiguredAdminEmail(
  email: string | null | undefined,
  adminEmails?: readonly string[],
): boolean {
  if (!email || !adminEmails?.length) return false;
  const normalized = email.trim().toLowerCase();
  return adminEmails.some((entry) => entry.trim().toLowerCase() === normalized);
}

async function isOrganizationOwner(
  prisma: PrismaClient,
  userId: string,
  organizationId: string | undefined,
): Promise<boolean> {
  if (!organizationId || typeof prisma?.member?.findFirst !== "function") return false;
  const member = await runAsSystem("verify organization owner role", () =>
    prisma.member.findFirst({
      where: { userId, organizationId },
      select: { role: true },
    }),
  );
  return Boolean(member && isOwnerRole(member.role));
}

async function isVerifiedAdminEmailUser(
  prisma: PrismaClient,
  userId: string,
  adminEmails?: readonly string[],
): Promise<boolean> {
  if (!adminEmails?.length || typeof prisma?.user?.findUnique !== "function") return false;
  const user = await runAsSystem("verify configured enterprise admin email", () =>
    prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, emailVerified: true },
    }),
  );
  return Boolean(user?.emailVerified && isConfiguredAdminEmail(user.email, adminEmails));
}

async function isPersonalSignupOrgWithoutEnterprise(
  prisma: PrismaClient,
  organizationId: string,
): Promise<{ isPersonal: boolean; hasEnterpriseState: boolean }> {
  const org =
    typeof prisma?.organization?.findUnique === "function"
      ? await prisma.organization.findUnique({
          where: { id: organizationId },
          select: { slug: true },
        })
      : null;
  const isPersonal = Boolean(org?.slug?.startsWith("user-"));
  const [anyLicense, anyDepartment] = await Promise.all([
    typeof prisma?.employeeLicense?.findFirst === "function"
      ? prisma.employeeLicense.findFirst({
          where: { organizationId },
          select: { id: true },
        })
      : Promise.resolve(null),
    typeof prisma?.department?.findFirst === "function"
      ? prisma.department.findFirst({
          where: { organizationId },
          select: { id: true },
        })
      : Promise.resolve(null),
  ]);
  return {
    isPersonal,
    hasEnterpriseState: Boolean(anyLicense || anyDepartment),
  };
}

async function findFallbackEnterpriseLicense(
  prisma: PrismaClient,
  userId: string,
  excludedOrganizationId?: string,
) {
  if (
    typeof prisma?.member?.findMany !== "function" ||
    typeof prisma?.employeeLicense?.findFirst !== "function"
  ) {
    return null;
  }
  const memberships = await prisma.member.findMany({
    where: {
      userId,
      role: { not: "guest" },
      ...(excludedOrganizationId ? { organizationId: { not: excludedOrganizationId } } : {}),
    },
    orderBy: [{ createdAt: "desc" }],
    select: { organizationId: true },
  });
  const orgIds = memberships?.map((m) => m.organizationId) ?? [];
  if (orgIds.length === 0) return null;
  return prisma.employeeLicense.findFirst({
    where: { userId, organizationId: { in: orgIds } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: {
      id: true,
      organizationId: true,
      systemRole: true,
      status: true,
      startsAt: true,
      expiresAt: true,
      maxDevices: true,
      note: true,
    },
  });
}

async function userRequiresMissingLicenseError(
  prisma: PrismaClient,
  userId: string,
  organizationId: string | undefined,
  personalOrgCheck: { isPersonal: boolean; hasEnterpriseState: boolean } | null,
): Promise<boolean> {
  const hasMemberFindMany = typeof prisma?.member?.findMany === "function";
  const hasDeptMemberFindFirst = typeof prisma?.departmentMember?.findFirst === "function";
  if (!hasMemberFindMany && !hasDeptMemberFindFirst) {
    return false;
  }

  // If user is a DepartmentMember anywhere (or in this org), they are enterprise-managed.
  const deptMember = hasDeptMemberFindFirst
    ? await prisma.departmentMember.findFirst({
        where: {
          userId,
          ...(organizationId && personalOrgCheck && !personalOrgCheck.isPersonal
            ? { department: { organizationId } }
            : {}),
        },
        select: { id: true },
      })
    : null;
  if (deptMember) return true;

  const memberships = hasMemberFindMany
    ? ((await prisma.member.findMany({
        where: {
          userId,
          role: { not: "guest" },
          ...(organizationId && personalOrgCheck && !personalOrgCheck.isPersonal
            ? { organizationId }
            : {}),
        },
        select: { organizationId: true, role: true },
      })) ?? [])
    : [];

  const nonOwnerOrgIds = memberships
    .filter((m) => !m.role.includes("owner"))
    .map((m) => m.organizationId);
  if (nonOwnerOrgIds.length === 0) return false;

  const [enterpriseLicense, enterpriseDept] = await Promise.all([
    typeof prisma?.employeeLicense?.findFirst === "function"
      ? prisma.employeeLicense.findFirst({
          where: { organizationId: { in: nonOwnerOrgIds } },
          select: { id: true },
        })
      : Promise.resolve(null),
    typeof prisma?.department?.findFirst === "function"
      ? prisma.department.findFirst({
          where: { organizationId: { in: nonOwnerOrgIds } },
          select: { id: true },
        })
      : Promise.resolve(null),
  ]);
  return Boolean(enterpriseLicense || enterpriseDept);
}

/**
 * LICENSE GATE CORE — Kiểm tra toàn diện giấy phép sử dụng của người dùng.
 *
 * Liên kết Database:
 * - Ủy quyền kiểm tra & tự động khóa quá hạn (`ACTIVE -> EXPIRED`) cho M1 `resolveAndEnforceLicense`.
 * - Bảo toàn session hiện có khi hết hạn/tạm khóa/thu hồi để request nhận HTTP `403` với
 *   đúng mã lỗi (`LICENSE_EXPIRED` / `LICENSE_SUSPENDED` / `LICENSE_REVOKED` / `LICENSE_INVALID`).
 * - Kiểm tra giới hạn thiết bị/phiên đăng nhập đồng thời (`maxDevices`).
 */
export async function verifyEmployeeLicense(
  prisma: PrismaClient,
  input: LicenseCheckInput,
): Promise<EnterpriseAccessContext> {
  const now = input.now ?? new Date();

  // 1. Tài khoản trong RAKAZO_ADMIN_EMAILS (đã xác thực email) luôn có quyền super_admin.
  const shouldCheckAdminEmail =
    Boolean(input.adminEmails?.length) &&
    (input.email == null || isConfiguredAdminEmail(input.email, input.adminEmails));
  if (
    shouldCheckAdminEmail &&
    (await isVerifiedAdminEmailUser(prisma, input.userId, input.adminEmails))
  ) {
    return {
      role: "super_admin",
      isAdmin: true,
      isEmployee: false,
      licenseId: null,
      organizationId: null,
      licenseStatus: "active",
      expiresAt: null,
      maxDevices: null,
    };
  }

  // 2. Tra cứu & xác thực EmployeeLicense qua M1 `resolveAndEnforceLicense`.
  // Khi đã có `organizationId`, gọi trực tiếp `resolveAndEnforceLicense` để tránh truy vấn trùng lặp;
  // nếu chưa có bản ghi ở Space cá nhân lúc signup (`slug: user-...`), kiểm tra sang org doanh nghiệp của user.
  let personalOrgCheck: { isPersonal: boolean; hasEnterpriseState: boolean } | null = null;
  let license: {
    id: string;
    organizationId: string;
    systemRole: string;
    status: string;
    startsAt: Date | null;
    expiresAt: Date | null;
    maxDevices: number;
    note: string | null;
  } | null = null;

  const mapDbLicenseError = async (
    error: DbLicenseInvalidError,
    orgId?: string,
  ): Promise<never> => {
    if (error.code === "LICENSE_EXPIRED") {
      await runAsSystem("record auto-expired license security event", () =>
        recordSecurityEvent({
          type: "enterprise.license.auto_expired",
          userId: input.userId,
          metadata: {
            by: "system",
            organizationId: orgId ?? null,
          },
        }),
      );
      throw new LicenseExpiredError(error.message);
    }
    if (error.code === "LICENSE_REVOKED") {
      throw new LicenseRevokedError(error.message);
    }
    if (error.code === "LICENSE_SUSPENDED") {
      throw new LicenseSuspendedError(error.message);
    }
    throw new LicenseInvalidError(error.message);
  };

  if (typeof prisma?.employeeLicense?.findFirst === "function") {
    if (input.organizationId) {
      if (await isOrganizationOwner(prisma, input.userId, input.organizationId)) {
        personalOrgCheck = await runAsSystem("check personal signup space org", () =>
          isPersonalSignupOrgWithoutEnterprise(prisma, input.organizationId!),
        );
        if (!personalOrgCheck.isPersonal || personalOrgCheck.hasEnterpriseState) {
          return {
            role: "super_admin",
            isAdmin: true,
            isEmployee: false,
            licenseId: null,
            organizationId: input.organizationId,
            licenseStatus: "active",
            expiresAt: null,
            maxDevices: null,
          };
        }
      }
      try {
        license = await runAsSystem("resolve and enforce employee license", () =>
          resolveAndEnforceLicense(prisma, {
            organizationId: input.organizationId!,
            userId: input.userId,
            now,
          }),
        );
      } catch (error) {
        if (error instanceof DbLicenseInvalidError) {
          if (error.code !== "LICENSE_INVALID") {
            await mapDbLicenseError(error, input.organizationId);
          }
          // Distinguish `startsAt > now` (not active yet) from missing license row.
          if (error.message.includes("not active yet")) {
            throw new LicenseInvalidError(error.message);
          }
          // No license in `input.organizationId`; fall back if it is a personal signup Space.
          personalOrgCheck ??= await runAsSystem("check personal signup space org", () =>
            isPersonalSignupOrgWithoutEnterprise(prisma, input.organizationId!),
          );
          if (personalOrgCheck.isPersonal && !personalOrgCheck.hasEnterpriseState) {
            const fallback = await runAsSystem(
              "resolve enterprise license across member orgs",
              () => findFallbackEnterpriseLicense(prisma, input.userId, input.organizationId),
            );
            if (fallback) {
              if (await isOrganizationOwner(prisma, input.userId, fallback.organizationId)) {
                return {
                  role: "super_admin",
                  isAdmin: true,
                  isEmployee: false,
                  licenseId: null,
                  organizationId: fallback.organizationId,
                  licenseStatus: "active",
                  expiresAt: null,
                  maxDevices: null,
                };
              }
              try {
                license = await runAsSystem("enforce fallback enterprise license", () =>
                  resolveAndEnforceLicense(prisma, {
                    organizationId: fallback.organizationId,
                    userId: input.userId,
                    now,
                  }),
                );
              } catch (fallbackError) {
                if (fallbackError instanceof DbLicenseInvalidError) {
                  await mapDbLicenseError(fallbackError, fallback.organizationId);
                }
                throw fallbackError;
              }
            }
          }
        } else {
          throw error;
        }
      }
    } else {
      const candidate = await runAsSystem("verify employee license gate", () =>
        prisma.employeeLicense.findFirst({
          where: { userId: input.userId },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: {
            id: true,
            organizationId: true,
            systemRole: true,
            status: true,
            startsAt: true,
            expiresAt: true,
            maxDevices: true,
            note: true,
          },
        }),
      );
      if (candidate) {
        if (await isOrganizationOwner(prisma, input.userId, candidate.organizationId)) {
          return {
            role: "super_admin",
            isAdmin: true,
            isEmployee: false,
            licenseId: null,
            organizationId: candidate.organizationId,
            licenseStatus: "active",
            expiresAt: null,
            maxDevices: null,
          };
        }
        if (normalizeEnterpriseRole(candidate.systemRole) === "super_admin") {
          license = candidate;
        } else {
          try {
            license = await runAsSystem("enforce resolved employee license", () =>
              resolveAndEnforceLicense(prisma, {
                organizationId: candidate.organizationId,
                userId: input.userId,
                now,
              }),
            );
          } catch (error) {
            if (error instanceof DbLicenseInvalidError) {
              await mapDbLicenseError(error, candidate.organizationId);
            }
            throw error;
          }
        }
      }
    }
  }

  // 3. Nếu chưa có EmployeeLicense: chặn fail-closed với LICENSE_INVALID nếu thuộc tổ chức doanh nghiệp;
  // chỉ cho phép tài khoản cá nhân / tổ chức không bật enterprise tiếp tục như owner độc lập.
  if (!license) {
    const mustBlock = await runAsSystem("check enterprise membership without license", () =>
      userRequiresMissingLicenseError(prisma, input.userId, input.organizationId, personalOrgCheck),
    );
    if (mustBlock) {
      throw new LicenseInvalidError("No active enterprise license found for your account.");
    }
    return {
      role: "super_admin",
      isAdmin: false,
      isEmployee: false,
      licenseId: null,
      organizationId: null,
      licenseStatus: null,
      expiresAt: null,
      maxDevices: null,
    };
  }

  const role = normalizeEnterpriseRole(license.systemRole);
  const status = normalizeLicenseStatus(license.status);

  // Quản trị viên cấp cao trong bảng license không bị khóa bởi giới hạn nhân viên.
  if (role === "super_admin") {
    return {
      role,
      isAdmin: true,
      isEmployee: false,
      licenseId: license.id,
      organizationId: license.organizationId,
      licenseStatus: status,
      expiresAt: license.expiresAt,
      maxDevices: license.maxDevices,
    };
  }

  // 5. Kiểm tra giới hạn thiết bị/phiên đăng nhập đồng thời dựa trên bảng `session`.
  const maxDevices = Math.max(1, license.maxDevices);
  const activeSessions =
    typeof prisma?.session?.findMany === "function"
      ? await runAsSystem("check employee active sessions for device limit", () =>
          prisma.session.findMany({
            where: { userId: input.userId, expiresAt: { gt: now } },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            select: { id: true },
          }),
        )
      : [];

  const allowedSessionIds = new Set(activeSessions.slice(0, maxDevices).map((s) => s.id));
  const deviceOverflow = input.sessionId
    ? activeSessions.length > maxDevices && !allowedSessionIds.has(input.sessionId)
    : activeSessions.length > maxDevices;

  if (deviceOverflow) {
    throw new DeviceLimitExceededError(maxDevices);
  }

  return {
    role,
    isAdmin: false,
    isEmployee: role === "employee" || role === "reviewer",
    licenseId: license.id,
    organizationId: license.organizationId,
    licenseStatus: status,
    expiresAt: license.expiresAt,
    maxDevices,
  };
}

/**
 * Kiểm tra nhanh cho các luồng kết nối dài hạn (SSE `notifications.subscribe`, `threads.stream`,
 * MCP stream) để ngắt kết nối ngay lập tức khi Admin bấm khóa License hoặc License vừa hết hạn.
 */
export async function isLicenseStillActive(
  prisma: PrismaClient,
  userId: string,
  options?: {
    email?: string | null;
    adminEmails?: readonly string[];
    organizationId?: string;
    now?: Date;
  },
): Promise<boolean> {
  const shouldCheckAdminEmail =
    Boolean(options?.adminEmails?.length) &&
    (options?.email == null || isConfiguredAdminEmail(options?.email, options?.adminEmails));
  if (
    shouldCheckAdminEmail &&
    (await isVerifiedAdminEmailUser(prisma, userId, options?.adminEmails))
  ) {
    return true;
  }

  if (typeof prisma?.employeeLicense?.findFirst !== "function") {
    return true;
  }

  const now = options?.now ?? new Date();
  let license = await runAsSystem("recheck active employee license for stream", () =>
    prisma.employeeLicense.findFirst({
      where: {
        userId,
        ...(options?.organizationId ? { organizationId: options.organizationId } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        organizationId: true,
        systemRole: true,
        status: true,
        startsAt: true,
        expiresAt: true,
      },
    }),
  );

  if (!license && options?.organizationId) {
    const check = await runAsSystem("recheck personal org fallback for stream", () =>
      isPersonalSignupOrgWithoutEnterprise(prisma, options.organizationId!),
    );
    if (check.isPersonal && !check.hasEnterpriseState) {
      license = await runAsSystem("recheck fallback enterprise license for stream", () =>
        findFallbackEnterpriseLicense(prisma, userId, options.organizationId),
      );
    }
  }

  if (
    license?.organizationId &&
    (await isOrganizationOwner(prisma, userId, license.organizationId))
  ) {
    return true;
  }
  if (!license || normalizeEnterpriseRole(license.systemRole) === "super_admin") return true;
  if (normalizeLicenseStatus(license.status) !== "active") return false;
  if (license.startsAt && license.startsAt.getTime() > now.getTime()) return false;
  if (license.expiresAt && license.expiresAt.getTime() <= now.getTime()) return false;
  return true;
}

/**
 * Chặn Employee / Reviewer gọi trực tiếp các thủ tục oRPC nhạy cảm (Skills, MCP config, Vault,
 * API Keys, Connections, Export, sửa Bot/Routine/Space/Organization, hay các API dành cho Admin).
 */
export function assertEmployeeRouteAllowed(
  access: EnterpriseAccessContext,
  path: readonly string[],
): void {
  if (!access.isEmployee) return;
  const fullPath = path.join("/");
  const rootSegment = path[0] ?? "";
  if (
    EMPLOYEE_BLOCKED_RPC_PREFIXES.has(rootSegment) ||
    ((rootSegment === "skills" || rootSegment === "agentSkills") &&
      fullPath !== `${rootSegment}/list`) ||
    EMPLOYEE_BLOCKED_RPC_PATHS.has(fullPath) ||
    EMPLOYEE_BLOCKED_PATH_PREFIXES.some((prefix) => fullPath.startsWith(prefix))
  ) {
    throw new EmployeeRestrictedRouteError();
  }
}

/** Employee/reviewer may use bots, but cannot change admin-managed prompt, profile or tools. */
export function assertEmployeeBotSettingsAllowed(
  access: EnterpriseAccessContext,
  input: { instructions?: unknown; description?: unknown; disabledBuiltinTools?: unknown },
): void {
  if (
    access.isEmployee &&
    (input.instructions !== undefined ||
      input.description !== undefined ||
      input.disabledBuiltinTools !== undefined)
  ) {
    throw new EmployeeRestrictedRouteError();
  }
}

/**
 * Guard kiểm tra quyền Quản trị viên (Admin Dashboard API).
 * Cho phép tài khoản có email trong `RAKAZO_ADMIN_EMAILS` (đã xác thực) HOẶC có
 * `employee_licenses.systemRole === 'SUPER_ADMIN'` và `status === 'ACTIVE'`.
 */
export async function requireEnterpriseAdmin(
  prisma: PrismaClient,
  input: {
    userId: string;
    email?: string | null;
    adminEmails?: readonly string[];
    organizationId?: string;
  },
): Promise<void> {
  const [user, license, membership] = await runAsSystem("verify enterprise admin role", () =>
    Promise.all([
      input.adminEmails?.length && typeof prisma?.user?.findUnique === "function"
        ? prisma.user.findUnique({
            where: { id: input.userId },
            select: { email: true, emailVerified: true },
          })
        : Promise.resolve(null),
      typeof prisma?.employeeLicense?.findFirst === "function"
        ? prisma.employeeLicense.findFirst({
            where: {
              userId: input.userId,
              ...(input.organizationId ? { organizationId: input.organizationId } : {}),
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            select: { systemRole: true, status: true },
          })
        : Promise.resolve(null),
      input.organizationId && typeof prisma?.member?.findFirst === "function"
        ? prisma.member.findFirst({
            where: { userId: input.userId, organizationId: input.organizationId },
            select: { role: true },
          })
        : Promise.resolve(null),
    ]),
  );

  if (user?.emailVerified && isConfiguredAdminEmail(user.email, input.adminEmails)) return;
  if (
    normalizeEnterpriseRole(license?.systemRole) === "super_admin" &&
    normalizeLicenseStatus(license?.status) === "active"
  ) {
    return;
  }
  if (membership && isOwnerRole(membership.role)) {
    return;
  }

  throw new EnterpriseAdminRequiredError();
}
