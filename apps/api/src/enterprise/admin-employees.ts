import { randomUUID } from "node:crypto";
import type {
  Actor,
  AdminCreateEmployeeInput,
  AdminDeleteEmployeeInput,
  AdminDeleteEmployeeOutput,
  AdminEmployeeItem,
  AdminListEmployeesInput,
  AdminListEmployeesOutput,
  AdminToggleLicenseInput,
  AdminToggleLicenseOutput,
  AdminUpdateEmployeeInput,
  AdminUpdateEmployeeOutput,
  DepartmentKind,
  EmployeeLicenseMeOutput,
  EmployeeRedactedBot,
  EnterpriseRole,
  LicenseStatus,
} from "@rakazo/contracts";
import { PRESENCE_ONLINE_THRESHOLD_MS } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  createOwnSpace,
  isUniqueViolation,
  recordAuditEvent,
  recordSecurityEvent,
  runAsSystem,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";
import { redactBotForEmployee } from "./dto-redaction.js";
import { isConfiguredAdminEmail } from "./license-gate.js";
import { computePresenceStatus } from "./presence.js";
import {
  readDailyTokenUsage,
  readDailyUsageByUserIds,
  startOfUtcDay,
} from "./token-quota-guard.js";

const DAY_MS = 86_400_000;
export const HTGROUP_PROVISION_PENDING = "Chưa hoàn tất cấp quy trình HT-GROUP";

type DbSystemRole = "SUPER_ADMIN" | "DEPT_MANAGER" | "EMPLOYEE" | "REVIEWER";
type DbLicenseStatus = "ACTIVE" | "SUSPENDED" | "EXPIRED" | "REVOKED";

function toEnterpriseRole(raw: string): EnterpriseRole {
  const normalized = raw.toLowerCase();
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

function toDbSystemRole(role: EnterpriseRole): DbSystemRole {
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

function toLicenseStatus(raw: string): LicenseStatus {
  const normalized = raw.toLowerCase();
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

function toDbLicenseStatus(status: LicenseStatus): DbLicenseStatus {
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

function toDepartmentKind(raw: string): DepartmentKind {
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

/**
 * Tìm `organizationId` hiện hành của Admin từ Space đang mở (`spaces`) hoặc bảng `member`.
 */
export async function resolveAdminOrganizationId(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
): Promise<string> {
  return runAsSystem("resolve admin organization id", async () => {
    const space = await prisma.space.findUnique({
      where: { id: actor.spaceId },
      select: { organizationId: true },
    });
    if (space?.organizationId) return space.organizationId;

    const membership = await prisma.member.findFirst({
      where: { userId: actor.userId },
      orderBy: { createdAt: "asc" },
      select: { organizationId: true },
    });
    if (!membership) {
      throw new ClientError(
        "NOT_FOUND",
        "Không tìm thấy tổ chức (Organization) của quản trị viên.",
      );
    }
    return membership.organizationId;
  });
}

/**
 * API `admin.employees.create` — Tạo tài khoản nhân viên và cấp License sử dụng.
 *
 * Liên kết Database:
 * - `user` & `account`: Tạo tài khoản đăng nhập email/password tương thích Better Auth.
 * - `member` & `space_members`: Gán nhân viên vào Tổ chức và Space của phòng ban.
 * - `department_members`: Gán vào phòng ban (VD: Phòng YouTube) nếu `departmentId` được chỉ định.
 * - `employee_licenses`: Tạo bản ghi License với thời hạn `now + licenseDays` (mặc định +30 ngày).
 * - `audit_events`: Ghi nhật ký thao tác tạo nhân viên của Admin.
 */
export async function createEnterpriseEmployee(
  deps: Pick<RouterDeps, "prisma" | "auth">,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: AdminCreateEmployeeInput,
  now = new Date(),
  provision?: (target: { userId: string; spaceId: string }) => Promise<void>,
): Promise<AdminEmployeeItem> {
  const organizationId = await resolveAdminOrganizationId(deps.prisma, actor);
  const email = input.email.trim().toLowerCase();

  // Hash mật khẩu bằng chính Better Auth context để nhân viên đăng nhập chuẩn qua /api/auth/sign-in/email.
  const authContext = await deps.auth.$context;
  const passwordHash = await authContext.password.hash(input.password);

  const expiresAt =
    input.licenseDays !== null && input.licenseDays !== undefined
      ? new Date(now.getTime() + input.licenseDays * DAY_MS)
      : null;

  const created = await runAsSystem("admin create enterprise employee", async () => {
    const existingUser = await deps.prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });
    if (existingUser) {
      throw new ClientError("CONFLICT", `Email "${email}" đã tồn tại trong hệ thống.`);
    }

    // Kiểm tra phòng ban (nếu Admin chọn sẵn) phải thuộc cùng tổ chức.
    const targetDepartment = input.departmentId
      ? await deps.prisma.department.findFirst({
          where: { id: input.departmentId, organizationId },
          select: { id: true, name: true, kind: true, spaceId: true },
        })
      : null;
    if (input.departmentId && !targetDepartment) {
      throw new ClientError("NOT_FOUND", "Không tìm thấy phòng ban đã chọn trong tổ chức.");
    }

    const userId = randomUUID();
    const memberId = randomUUID();
    const dbRole = toDbSystemRole(input.role);

    try {
      return await deps.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            id: userId,
            name: input.name.trim(),
            email,
            emailVerified: true,
            accounts: {
              create: {
                id: randomUUID(),
                accountId: userId,
                providerId: "credential",
                password: passwordHash,
              },
            },
          },
          select: { id: true, name: true, email: true, createdAt: true },
        });

        await tx.member.create({
          data: {
            id: memberId,
            organizationId,
            userId: user.id,
            role: input.role === "super_admin" ? "admin" : "member",
            createdAt: now,
          },
        });

        // Trigger Postgres `member_default_space_membership` tự thêm nhân viên vào Space mặc định của Admin.
        // Xóa ngay bản ghi đó để nhân viên không bị lộ dữ liệu Space cá nhân của Admin.
        await tx.spaceMember.deleteMany({
          where: { id: `default-space-member:${memberId}`, userId: user.id },
        });

        // Cấp Space cách ly cho nhân viên: dùng Space của phòng ban nếu có, ngược lại tạo Space riêng "Personal".
        let spaceId: string;
        if (targetDepartment?.spaceId && !provision) {
          spaceId = targetDepartment.spaceId;
          await tx.spaceMember.create({
            data: {
              id: randomUUID(),
              spaceId: targetDepartment.spaceId,
              organizationId,
              userId: user.id,
              role: input.role === "super_admin" ? "owner" : "member",
              createdAt: now,
            },
          });
        } else {
          spaceId = await createOwnSpace(tx, {
            organizationId,
            userId: user.id,
            name: "Personal",
          });
        }

        if (targetDepartment) {
          await tx.departmentMember.create({
            data: {
              departmentId: targetDepartment.id,
              userId: user.id,
              role: dbRole,
              assignedByUserId: actor.userId,
            },
          });
        }

        const license = await tx.employeeLicense.create({
          data: {
            organizationId,
            userId: user.id,
            systemRole: dbRole,
            status: provision ? "SUSPENDED" : "ACTIVE",
            note: provision ? HTGROUP_PROVISION_PENDING : null,
            startsAt: now,
            expiresAt,
            maxDevices: input.maxDevices,
            dailyTokenLimit: input.dailyTokenLimit ?? null,
            monthlyTokenLimit: input.monthlyTokenLimit ?? null,
            dailyBudgetMicros:
              input.dailyBudgetMicros !== null && input.dailyBudgetMicros !== undefined
                ? BigInt(input.dailyBudgetMicros)
                : null,
            issuedByUserId: actor.userId,
          },
        });

        return { user, license, targetDepartment, spaceId };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ClientError("CONFLICT", `Email "${email}" đã tồn tại trong hệ thống.`);
      }
      throw error;
    }
  });

  await recordAuditEvent({
    action: "enterprise.employee.created",
    actor: { type: "user", id: actor.userId },
    organizationId,
    target: { type: "user", id: created.user.id, label: created.user.email },
    metadata: {
      role: input.role,
      licenseDays: input.licenseDays,
      expiresAt: expiresAt?.toISOString() ?? null,
      departmentId: input.departmentId ?? null,
    },
  });

  if (provision) {
    // A license becomes usable only after the complete, private workflow is ready.
    // On failure the existing Admin provision action can resume the suspended account.
    await provision({ userId: created.user.id, spaceId: created.spaceId });
    created.license = await runAsSystem("verify provisioned employee license", () =>
      deps.prisma.employeeLicense.findUniqueOrThrow({ where: { id: created.license.id } }),
    );
    if (created.license.status !== "ACTIVE") {
      throw new ClientError("CONFLICT", HTGROUP_PROVISION_PENDING);
    }
  }

  return {
    userId: created.user.id,
    licenseId: created.license.id,
    name: created.user.name,
    email: created.user.email,
    role: toEnterpriseRole(created.license.systemRole),
    licenseStatus: toLicenseStatus(created.license.status),
    expiresAt: created.license.expiresAt ? created.license.expiresAt.toISOString() : null,
    maxDevices: created.license.maxDevices,
    presence: "offline",
    lastHeartbeatAt: null,
    lastActiveIp: null,
    lastClientVersion: null,
    suspendedReason: null,
    departments: created.targetDepartment
      ? [
          {
            id: created.targetDepartment.id,
            name: created.targetDepartment.name,
            kind: toDepartmentKind(created.targetDepartment.kind),
            role: toEnterpriseRole(input.role),
          },
        ]
      : [],
    quota: {
      tokensUsedToday: 0,
      costMicrosToday: 0,
      dailyTokenLimit: created.license.dailyTokenLimit,
      dailyBudgetMicros:
        created.license.dailyBudgetMicros !== null
          ? Number(created.license.dailyBudgetMicros)
          : null,
    },
    videosCompletedToday: 0,
    createdAt: created.user.createdAt.toISOString(),
  };
}

/**
 * Xóa an toàn: vô hiệu tài khoản và thu hồi mọi quyền truy cập, giữ nguyên dữ liệu công việc.
 * Chỉ nhận organizationId đã được kiểm tra quyền SUPER_ADMIN tại route.
 */
export async function deleteEnterpriseEmployee(
  deps: Pick<RouterDeps, "prisma" | "events" | "env" | "htgWorkerDisconnect">,
  actor: Pick<Actor, "userId">,
  organizationId: string,
  input: AdminDeleteEmployeeInput,
  now = new Date(),
): Promise<AdminDeleteEmployeeOutput> {
  if (input.userId === actor.userId) {
    throw new ClientError("BAD_REQUEST", "Không thể xóa chính tài khoản quản trị của bạn.");
  }

  const revokedSessionCount = await runAsSystem("admin delete enterprise employee", () =>
    deps.prisma.$transaction(
      async (tx) => {
        const license = await tx.employeeLicense.findFirst({
          where: { organizationId, userId: input.userId },
          select: {
            id: true,
            systemRole: true,
            user: {
              select: {
                email: true,
                deactivatedAt: true,
                members: { select: { organizationId: true, role: true } },
                employeeLicenses: { select: { organizationId: true, systemRole: true } },
              },
            },
          },
        });
        if (!license) {
          throw new ClientError("NOT_FOUND", "Không tìm thấy nhân viên trong tổ chức.");
        }
        const { user } = license;
        if (
          license.systemRole === "SUPER_ADMIN" ||
          isConfiguredAdminEmail(user.email, deps.env.adminEmails) ||
          user.members.some((m) => m.organizationId !== organizationId || m.role !== "member") ||
          !user.members.some((m) => m.organizationId === organizationId) ||
          user.employeeLicenses.some(
            (l) => l.organizationId !== organizationId || l.systemRole === "SUPER_ADMIN",
          )
        ) {
          throw new ClientError(
            "FORBIDDEN",
            "Không thể xóa quản trị viên hoặc tài khoản thuộc tổ chức khác.",
          );
        }
        if (user.deactivatedAt) {
          throw new ClientError("NOT_FOUND", "Nhân viên đã được xóa hoặc vô hiệu hóa.");
        }

        await tx.user.update({ where: { id: input.userId }, data: { deactivatedAt: now } });
        await tx.employeeLicense.update({
          where: { id: license.id },
          data: {
            status: "REVOKED",
            revokedAt: now,
            lastHeartbeatAt: null,
            note: "Đã xóa bởi Quản trị viên",
            issuedByUserId: actor.userId,
          },
        });
        const [sessions] = await Promise.all([
          tx.session.deleteMany({ where: { userId: input.userId } }),
          tx.userDevice.updateMany({
            where: { userId: input.userId, revokedAt: null },
            data: { revokedAt: now, revokedBy: actor.userId },
          }),
          tx.htgWorkerDevice?.updateMany({
            where: { userId: input.userId, revokedAt: null },
            data: { revokedAt: now, ready: false, voiceReady: false },
          }) ?? Promise.resolve({ count: 0 }),
          tx.apiKey.updateMany({
            where: { referenceId: input.userId },
            data: { enabled: false, updatedAt: now },
          }),
          tx.pageApp.deleteMany({ where: { userId: input.userId } }),
          tx.departmentMember.deleteMany({
            where: { userId: input.userId, department: { organizationId } },
          }),
          tx.channelAssignment.deleteMany({
            where: { userId: input.userId, channel: { organizationId } },
          }),
        ]);
        return sessions.count;
      },
      { isolationLevel: "Serializable" },
    ),
  );

  await Promise.all([
    bestEffort(
      "disconnect deleted employee HTG workers",
      deps.htgWorkerDisconnect?.(input.userId, "revoked") ?? Promise.resolve(),
    ),
    recordAuditEvent({
      action: "enterprise.employee.deleted",
      actor: { type: "user", id: actor.userId },
      organizationId,
      target: { type: "user", id: input.userId },
      metadata: { revokedSessionCount, dataPreserved: true },
    }),
    recordSecurityEvent({
      type: "enterprise.license.revoked",
      userId: input.userId,
      metadata: { byAdminId: actor.userId, revokedSessionCount, reason: "employee_deleted" },
    }),
  ]);
  void deps.events?.publishOrganizationChange?.(organizationId);
  return { ok: true, userId: input.userId };
}

/**
 * API `admin.licenses.toggle` — Bật/Tắt License của nhân viên (Instant Kill Switch).
 *
 * Liên kết Database:
 * - Cập nhật `employee_licenses` (`status`, `note`, `expiresAt`, `issuedByUserId`, `revokedAt`).
 * - NẾU chuyển sang `SUSPENDED` hoặc `REVOKED`:
 *   1. XÓA NGAY LẬP TỨC toàn bộ phiên đăng nhập của nhân viên trong bảng `session`.
 *   2. Đánh dấu thu hồi thiết bị đang ghép nối trong `user_devices` (`revokedAt = now`).
 *   3. Thu hồi `page_apps` của nhân viên.
 *   4. Vô hiệu hóa toàn bộ API key của nhân viên trong bảng `api_keys` (`enabled = false`).
 *   5. Phát tín hiệu realtime qua `publishOrganizationChange` để ngắt SSE stream đang mở.
 * - Ghi nhật ký bảo mật vào `audit_events` và `security_events`.
 */
export async function toggleEmployeeLicense(
  deps: Pick<RouterDeps, "prisma" | "events" | "htgWorkerDisconnect">,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: AdminToggleLicenseInput,
  now = new Date(),
): Promise<AdminToggleLicenseOutput> {
  const organizationId = await resolveAdminOrganizationId(deps.prisma, actor);

  if (input.userId === actor.userId && input.status !== "active") {
    throw new ClientError(
      "BAD_REQUEST",
      "Quản trị viên không thể tự khóa tài khoản của chính mình.",
    );
  }

  const dbStatus = toDbLicenseStatus(input.status);

  const result = await runAsSystem("admin toggle employee license", async () => {
    const existing = await deps.prisma.employeeLicense.findFirst({
      where: { userId: input.userId, organizationId, user: { deactivatedAt: null } },
      select: { id: true, status: true, expiresAt: true },
    });
    if (!existing) {
      throw new ClientError("NOT_FOUND", "Không tìm thấy License của nhân viên này trong tổ chức.");
    }

    // Nếu Admin kích hoạt lại kèm số ngày gia hạn (`extendDays`), tính mốc hết hạn mới từ max(now, expiresAt cũ).
    let nextExpiresAt = existing.expiresAt;
    if (input.status === "active" && input.extendDays) {
      const baseMs = Math.max(now.getTime(), existing.expiresAt?.getTime() ?? 0);
      nextExpiresAt = new Date(baseMs + input.extendDays * DAY_MS);
    }

    const updated = await deps.prisma.employeeLicense.update({
      where: { id: existing.id },
      data: {
        status: dbStatus,
        expiresAt: nextExpiresAt,
        note: input.status === "active" ? null : (input.reason ?? null),
        issuedByUserId: actor.userId,
        revokedAt: input.status === "revoked" ? now : input.status === "active" ? null : undefined,
      },
      select: { id: true, status: true, expiresAt: true },
    });

    let revokedSessionCount = 0;
    if (input.status === "suspended" || input.status === "revoked") {
      // KILL SWITCH: Xóa toàn bộ phiên đăng nhập, vô hiệu hóa API keys và thu hồi thiết bị ngay lập tức.
      const [deletedSessions] = await Promise.all([
        deps.prisma.session.deleteMany({ where: { userId: input.userId } }),
        deps.prisma.userDevice.updateMany({
          where: { userId: input.userId, revokedAt: null },
          data: { revokedAt: now, revokedBy: actor.userId },
        }),
        deps.prisma.pageApp.deleteMany({ where: { userId: input.userId } }),
        deps.prisma.apiKey.updateMany({
          where: { referenceId: input.userId, NOT: { enabled: false } },
          data: { enabled: false, updatedAt: now },
        }),
      ]);
      revokedSessionCount = deletedSessions.count;
    }

    return { updated, revokedSessionCount };
  });

  if (input.status === "suspended" || input.status === "revoked") {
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
      actor: { type: "user", id: actor.userId },
      organizationId,
      target: { type: "user", id: input.userId, label: result.updated.status },
      metadata: {
        licenseId: result.updated.id,
        reason: input.reason ?? null,
        revokedSessionCount: result.revokedSessionCount,
        expiresAt: result.updated.expiresAt?.toISOString() ?? null,
      },
    }),
    recordSecurityEvent({
      type: eventType,
      userId: input.userId,
      metadata: {
        byAdminId: actor.userId,
        revokedSessionCount: result.revokedSessionCount,
      },
    }),
  ]);

  void deps.events?.publishOrganizationChange?.(organizationId);

  return {
    userId: input.userId,
    licenseId: result.updated.id,
    status: toLicenseStatus(result.updated.status),
    expiresAt: result.updated.expiresAt ? result.updated.expiresAt.toISOString() : null,
    revokedSessionCount: result.revokedSessionCount,
  };
}

/**
 * API `admin.employees.update` — Sửa thông tin nhân viên và License mà không cần xóa/tạo lại.
 *
 * Cập nhật được: tên hiển thị, giới hạn thiết bị, hạn mức Token ngày/tháng, ngân sách ngày,
 * và thời hạn sử dụng (đặt mốc tuyệt đối qua `expiresAt`, hoặc gia hạn tương đối qua `extendDays`).
 * Không đụng tới bộ nhớ, bot, skill hay cấu hình đã có của nhân viên.
 */
export async function updateEnterpriseEmployee(
  deps: Pick<RouterDeps, "prisma" | "events">,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: AdminUpdateEmployeeInput,
  now = new Date(),
): Promise<AdminUpdateEmployeeOutput> {
  const organizationId = await resolveAdminOrganizationId(deps.prisma, actor);

  await runAsSystem("admin update enterprise employee", async () => {
    const existing = await deps.prisma.employeeLicense.findFirst({
      where: { organizationId, userId: input.userId, user: { deactivatedAt: null } },
      select: { id: true, expiresAt: true },
    });
    if (!existing) {
      throw new ClientError("NOT_FOUND", "Không tìm thấy nhân viên trong tổ chức.");
    }

    // Tính mốc hết hạn mới: gia hạn tương đối luôn tính từ max(now, hạn cũ) để không làm mất thời gian đã cấp.
    let nextExpiresAt: Date | null = existing.expiresAt;
    if (input.expiresAt !== undefined) {
      nextExpiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
    }
    if (input.extendDays) {
      const baseMs = Math.max(now.getTime(), nextExpiresAt?.getTime() ?? 0);
      nextExpiresAt = new Date(baseMs + input.extendDays * DAY_MS);
    }

    const licenseData: Prisma.EmployeeLicenseUpdateInput = {};
    if (input.maxDevices !== undefined) licenseData.maxDevices = input.maxDevices;
    if (input.dailyTokenLimit !== undefined) licenseData.dailyTokenLimit = input.dailyTokenLimit;
    if (input.monthlyTokenLimit !== undefined)
      licenseData.monthlyTokenLimit = input.monthlyTokenLimit;
    if (input.dailyBudgetMicros !== undefined) {
      licenseData.dailyBudgetMicros =
        input.dailyBudgetMicros !== null ? BigInt(input.dailyBudgetMicros) : null;
    }
    if (input.expiresAt !== undefined || input.extendDays !== undefined) {
      licenseData.expiresAt = nextExpiresAt;
      licenseData.issuedByUserId = actor.userId;
    }

    await deps.prisma.$transaction(async (tx) => {
      if (input.name !== undefined) {
        await tx.user.update({ where: { id: input.userId }, data: { name: input.name.trim() } });
      }
      if (Object.keys(licenseData).length > 0) {
        await tx.employeeLicense.update({ where: { id: existing.id }, data: licenseData });
      }
    });
  });

  await recordAuditEvent({
    action: "enterprise.employee.updated",
    actor: { type: "user", id: actor.userId },
    organizationId,
    target: { type: "user", id: input.userId },
    metadata: {
      name: input.name ?? null,
      maxDevices: input.maxDevices ?? null,
      dailyTokenLimit: input.dailyTokenLimit ?? null,
      monthlyTokenLimit: input.monthlyTokenLimit ?? null,
      dailyBudgetMicros: input.dailyBudgetMicros ?? null,
      expiresAt: input.expiresAt ?? null,
      extendDays: input.extendDays ?? null,
    },
  });

  void deps.events?.publishOrganizationChange?.(organizationId);
  return { ok: true, userId: input.userId };
}

/**
 * API `admin.employees.list` — Lấy danh sách nhân viên kèm trạng thái Online/Offline (60s),
 * phòng ban, tổng token đã dùng hôm nay và số video hoàn thành hôm nay.
 *
 * Liên kết Database:
 * - `employee_licenses` + `user` + `department_members` + `departments`.
 * - `usage_records` (gom nhóm theo `userId` trong ngày UTC hiện tại).
 * - `video_production_logs` (đếm video `COMPLETED`/`PUBLISHED` hôm nay theo `userId`).
 */
export async function listEnterpriseEmployees(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  filter: AdminListEmployeesInput,
  now = new Date(),
): Promise<AdminListEmployeesOutput> {
  const organizationId = await resolveAdminOrganizationId(prisma, actor);
  const dayStart = startOfUtcDay(now);
  const statusWhere: Prisma.EmployeeLicenseWhereInput =
    filter?.status === "active"
      ? { status: "ACTIVE", OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }
      : filter?.status === "expired"
        ? { OR: [{ status: "EXPIRED" }, { status: "ACTIVE", expiresAt: { lte: now } }] }
        : filter?.status
          ? { status: toDbLicenseStatus(filter.status) }
          : {};

  const licenses = await runAsSystem("admin list enterprise employees", () =>
    prisma.employeeLicense.findMany({
      where: {
        organizationId,
        ...statusWhere,
        user: {
          deactivatedAt: null,
          ...(filter?.departmentId
            ? {
                departmentMemberships: {
                  some: {
                    departmentId: filter.departmentId,
                    department: { organizationId },
                  },
                },
              }
            : {}),
        },
      },
      orderBy: [{ createdAt: "desc" }],
      select: {
        id: true,
        userId: true,
        systemRole: true,
        status: true,
        expiresAt: true,
        maxDevices: true,
        dailyTokenLimit: true,
        dailyBudgetMicros: true,
        lastHeartbeatAt: true,
        lastActiveIp: true,
        clientVersion: true,
        note: true,
        user: {
          select: {
            name: true,
            email: true,
            createdAt: true,
            departmentMemberships: {
              where: { department: { organizationId } },
              select: {
                role: true,
                department: {
                  select: { id: true, name: true, kind: true },
                },
              },
            },
          },
        },
      },
    }),
  );

  const userIds = licenses.map((row) => row.userId);
  const [dailyUsageMap, videoCountRows] = await Promise.all([
    readDailyUsageByUserIds(prisma, userIds, now),
    userIds.length
      ? runAsSystem("count completed videos today per employee", () =>
          prisma.videoProductionLog.groupBy({
            by: ["userId"],
            where: {
              organizationId,
              userId: { in: userIds },
              status: { in: ["COMPLETED", "PUBLISHED"] },
              createdAt: { gte: dayStart },
            },
            _count: { _all: true },
          }),
        )
      : Promise.resolve([]),
  ]);

  const videosTodayMap = new Map<string, number>(
    videoCountRows.map((row) => [row.userId, row._count._all]),
  );

  const employees: AdminEmployeeItem[] = licenses
    .map((row) => {
      const presence = computePresenceStatus(row.lastHeartbeatAt, now);
      const usage = dailyUsageMap.get(row.userId) ?? { tokensUsedToday: 0, costMicrosToday: 0 };
      // Nếu license đã qua mốc `expiresAt` nhưng chưa có request kích hoạt tự khóa, hiển thị đúng là `expired`.
      const effectiveStatus: LicenseStatus =
        row.status === "ACTIVE" && row.expiresAt && row.expiresAt.getTime() <= now.getTime()
          ? "expired"
          : toLicenseStatus(row.status);

      return {
        userId: row.userId,
        licenseId: row.id,
        name: row.user.name,
        email: row.user.email,
        role: toEnterpriseRole(row.systemRole),
        licenseStatus: effectiveStatus,
        expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
        maxDevices: row.maxDevices,
        presence,
        lastHeartbeatAt: row.lastHeartbeatAt ? row.lastHeartbeatAt.toISOString() : null,
        lastActiveIp: row.lastActiveIp ?? null,
        lastClientVersion: row.clientVersion ?? null,
        suspendedReason: row.note ?? null,
        departments: row.user.departmentMemberships.map((membership) => ({
          id: membership.department.id,
          name: membership.department.name,
          kind: toDepartmentKind(membership.department.kind),
          role: toEnterpriseRole(membership.role),
        })),
        quota: {
          tokensUsedToday: usage.tokensUsedToday,
          costMicrosToday: usage.costMicrosToday,
          dailyTokenLimit: row.dailyTokenLimit,
          dailyBudgetMicros: row.dailyBudgetMicros !== null ? Number(row.dailyBudgetMicros) : null,
        },
        videosCompletedToday: videosTodayMap.get(row.userId) ?? 0,
        createdAt: row.user.createdAt.toISOString(),
      };
    })
    .filter((item) => (!filter?.presence ? true : item.presence === filter.presence))
    .filter((item) => (!filter?.status ? true : item.licenseStatus === filter.status))
    .sort((a, b) => {
      // Ưu tiên hiển thị nhân viên đang Online lên đầu danh sách Admin Dashboard.
      if (a.presence !== b.presence) return a.presence === "online" ? -1 : 1;
      return b.createdAt.localeCompare(a.createdAt);
    });

  return {
    serverTime: now.toISOString(),
    onlineThresholdSeconds: Math.round(PRESENCE_ONLINE_THRESHOLD_MS / 1000),
    employees,
  };
}

/**
 * API `employee.bots.list` — Trả danh sách Bot được cấp cho các phòng ban của nhân viên.
 *
 * Liên kết Database: `department_members` -> `department_bot_grants` -> `bots`.
 * Bảo mật: Truy vấn SQL CHỈ select đúng các cột không nhạy cảm (`id`, `name`, `description`,
 * `avatarSet`, `color`) và đi qua `redactBotForEmployee` để đảm bảo 0% rò rỉ Prompt/Skills.
 */
export async function listRedactedBotsForEmployee(
  prisma: PrismaClient,
  userId: string,
  organizationId?: string,
): Promise<EmployeeRedactedBot[]> {
  const grants = await runAsSystem("list redacted department bots for employee", () =>
    prisma.departmentBotGrant.findMany({
      where: {
        enabled: true,
        department: {
          ...(organizationId ? { organizationId } : {}),
          isActive: true,
          members: {
            some: { userId },
          },
        },
        bot: {
          archivedAt: null,
        },
      },
      orderBy: [{ createdAt: "asc" }],
      select: {
        topicLabel: true,
        bot: {
          // TUYỆT ĐỐI không select `instructions`, `instructionHistory`, `taughtSkills`, `mcpServers`.
          select: {
            id: true,
            name: true,
            description: true,
            avatarSet: true,
            color: true,
          },
        },
      },
    }),
  );

  // Loại trùng theo botId phòng trường hợp nhân viên thuộc 2 phòng ban dùng chung 1 bot.
  const unique = new Map<string, EmployeeRedactedBot>();
  for (const grant of grants) {
    if (!unique.has(grant.bot.id)) {
      unique.set(grant.bot.id, redactBotForEmployee(grant.bot, grant.topicLabel));
    }
  }
  return [...unique.values()];
}

/**
 * API `employee.license.me` — Trả trạng thái License và hạn mức Token còn lại của chính nhân viên.
 * Liên kết Database: `employee_licenses` + `usage_records`.
 */
export async function readMyEmployeeLicense(
  prisma: PrismaClient,
  userId: string,
  now = new Date(),
  organizationId?: string,
): Promise<EmployeeLicenseMeOutput> {
  const license = await runAsSystem("read current employee license", () =>
    prisma.employeeLicense.findFirst({
      where: {
        userId,
        ...(organizationId ? { organizationId } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        organizationId: true,
        systemRole: true,
        status: true,
        expiresAt: true,
        maxDevices: true,
        lastHeartbeatAt: true,
      },
    }),
  );

  const quota = await readDailyTokenUsage(
    prisma,
    userId,
    now,
    license?.organizationId ?? organizationId,
  );

  if (!license) {
    return {
      userId,
      role: "super_admin",
      licenseStatus: "active",
      expiresAt: null,
      maxDevices: 99,
      presence: "online",
      lastHeartbeatAt: now.toISOString(),
      quota,
    };
  }

  const effectiveStatus: LicenseStatus =
    license.status === "ACTIVE" && license.expiresAt && license.expiresAt.getTime() <= now.getTime()
      ? "expired"
      : toLicenseStatus(license.status);

  return {
    userId,
    role: toEnterpriseRole(license.systemRole),
    licenseStatus: effectiveStatus,
    expiresAt: license.expiresAt ? license.expiresAt.toISOString() : null,
    maxDevices: license.maxDevices,
    presence: computePresenceStatus(license.lastHeartbeatAt, now),
    lastHeartbeatAt: license.lastHeartbeatAt ? license.lastHeartbeatAt.toISOString() : null,
    quota,
  };
}
