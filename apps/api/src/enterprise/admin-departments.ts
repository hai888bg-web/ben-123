import { randomUUID } from "node:crypto";
import type {
  Actor,
  AdminAssignDepartmentBotsInput,
  AdminAssignDepartmentMemberInput,
  AdminCreateDepartmentInput,
  AdminUpdateDepartmentInput,
  DepartmentDto,
  DepartmentKind,
  EnterpriseRole,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { recordAuditEvent, runAsSystem } from "@rakazo/db";
import { resolveAdminOrganizationId } from "./admin-employees.js";

/**
 * ADMIN DEPARTMENTS & BOT POOL SERVICE (CHỈ DÀNH CHO SUPER_ADMIN).
 *
 * Liên kết Database:
 * - `departments`: Thông tin phòng ban (Phòng YouTube, Phòng Facebook...), giới hạn `maxBots` (3-4 bots).
 * - `spaces` & `space_members`: Mỗi phòng ban gắn 1-1 với 1 Space của Rakazo để cách ly dữ liệu theo RLS.
 * - `department_bot_grants`: Bảng cấp phát bot chuyên đề vào phòng ban kèm cờ ẩn prompt (`hideSystemPrompt`).
 * - `department_members`: Gán nhân viên vào phòng ban kèm vai trò RBAC.
 * - `audit_events`: Ghi lại mọi thay đổi tổ chức do Admin thực hiện.
 */

type DbDepartmentKind = "YOUTUBE" | "FACEBOOK" | "TIKTOK" | "GENERAL";
type DbSystemRole = "SUPER_ADMIN" | "DEPT_MANAGER" | "EMPLOYEE" | "REVIEWER";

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

function toDbDepartmentKind(kind: DepartmentKind): DbDepartmentKind {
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

const DEPARTMENT_SELECT = {
  id: true,
  spaceId: true,
  name: true,
  kind: true,
  maxBots: true,
  monthlyBudgetMicros: true,
  isActive: true,
  createdAt: true,
  _count: {
    select: {
      members: true,
      channels: true,
    },
  },
  botGrants: {
    orderBy: [{ createdAt: "asc" }],
    select: {
      id: true,
      botId: true,
      topicLabel: true,
      hideSystemPrompt: true,
      allowAutomation: true,
      enabled: true,
      bot: {
        select: { name: true },
      },
    },
  },
} satisfies Prisma.DepartmentSelect;

type DepartmentRow = {
  id: string;
  spaceId: string | null;
  name: string;
  kind: string;
  maxBots: number;
  monthlyBudgetMicros: bigint | null;
  isActive: boolean;
  createdAt: Date;
  _count: { members: number; channels: number };
  botGrants: Array<{
    id: string;
    botId: string;
    topicLabel: string | null;
    hideSystemPrompt: boolean;
    allowAutomation: boolean;
    enabled: boolean;
    bot: { name: string };
  }>;
};

function mapDepartmentDto(row: DepartmentRow): DepartmentDto {
  return {
    id: row.id,
    spaceId: row.spaceId ?? "",
    name: row.name,
    kind: toDepartmentKind(row.kind),
    maxBots: row.maxBots,
    monthlyBudgetMicros: row.monthlyBudgetMicros !== null ? Number(row.monthlyBudgetMicros) : null,
    isActive: row.isActive,
    memberCount: row._count.members,
    channelCount: row._count.channels,
    botGrants: row.botGrants.map((grant) => ({
      id: grant.id,
      botId: grant.botId,
      botName: grant.bot.name,
      topicLabel: grant.topicLabel ?? grant.bot.name,
      hideSystemPrompt: grant.hideSystemPrompt,
      allowAutomation: grant.allowAutomation,
      enabled: grant.enabled,
    })),
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Lấy danh sách tất cả phòng ban trong tổ chức kèm số nhân viên, số kênh và danh sách bot được cấp.
 * Liên kết DB: `departments`, `department_bot_grants`, `bots`, `department_members`, `content_channels`.
 */
export async function listDepartments(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
): Promise<DepartmentDto[]> {
  const organizationId = await resolveAdminOrganizationId(prisma, actor);
  const rows = await runAsSystem("admin list departments", () =>
    prisma.department.findMany({
      where: { organizationId },
      orderBy: [{ createdAt: "asc" }],
      select: DEPARTMENT_SELECT,
    }),
  );
  return rows.map(mapDepartmentDto);
}

/**
 * Tạo phòng ban mới (VD: "Phòng YouTube Tin Tức") kèm 1 Space riêng để cách ly dữ liệu theo RLS.
 * Liên kết DB: `spaces`, `space_members`, `departments`, `audit_events`.
 */
export async function createDepartment(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: AdminCreateDepartmentInput,
  now = new Date(),
): Promise<DepartmentDto> {
  const organizationId = await resolveAdminOrganizationId(prisma, actor);

  const created = await runAsSystem("admin create department with backing space", () =>
    prisma.$transaction(async (tx) => {
      // Mỗi phòng ban sở hữu một Space độc lập để hưởng mã hóa SpaceKey và Row-Level Security của Rakazo.
      const spaceId = randomUUID();
      await tx.space.create({
        data: {
          id: spaceId,
          organizationId,
          name: input.name.trim(),
          isDefault: false,
          createdByUserId: actor.userId,
        },
      });

      // Thêm Admin làm owner của Space phòng ban mới để quản trị bot & tài nguyên bên trong.
      await tx.spaceMember.create({
        data: {
          id: randomUUID(),
          spaceId,
          organizationId,
          userId: actor.userId,
          role: "owner",
          createdAt: now,
        },
      });

      return tx.department.create({
        data: {
          organizationId,
          spaceId,
          name: input.name.trim(),
          kind: toDbDepartmentKind(input.kind),
          maxBots: input.maxBots,
          monthlyBudgetMicros:
            input.monthlyBudgetMicros !== null && input.monthlyBudgetMicros !== undefined
              ? BigInt(input.monthlyBudgetMicros)
              : null,
          isActive: true,
        },
        select: DEPARTMENT_SELECT,
      });
    }),
  );

  await recordAuditEvent({
    action: "enterprise.department.created",
    actor: { type: "user", id: actor.userId },
    organizationId,
    spaceId: created.spaceId,
    target: { type: "department", id: created.id, label: created.name },
    metadata: { kind: created.kind, maxBots: created.maxBots },
  });

  return mapDepartmentDto(created);
}

/**
 * Cập nhật thông tin phòng ban (tên, loại nền tảng, hạn mức số bot, ngân sách tháng, trạng thái).
 * Liên kết DB: `departments`, `spaces` (đồng bộ tên), `department_bot_grants`, `audit_events`.
 */
export async function updateDepartment(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: AdminUpdateDepartmentInput,
): Promise<DepartmentDto> {
  const organizationId = await resolveAdminOrganizationId(prisma, actor);

  const updated = await runAsSystem("admin update department", async () => {
    const existing = await prisma.department.findFirst({
      where: { id: input.departmentId, organizationId },
      select: {
        id: true,
        spaceId: true,
        _count: { select: { botGrants: true } },
      },
    });
    if (!existing) {
      throw new ClientError("NOT_FOUND", "Không tìm thấy phòng ban trong tổ chức.");
    }
    if (input.maxBots !== undefined && input.maxBots < existing._count.botGrants) {
      throw new ClientError(
        "BAD_REQUEST",
        `Phòng ban đang có ${existing._count.botGrants} bot được cấp. Hãy gỡ bớt bot trước khi giảm maxBots xuống ${input.maxBots}.`,
      );
    }

    return prisma.$transaction(async (tx) => {
      if (input.name !== undefined && existing.spaceId) {
        await tx.space.update({
          where: { id: existing.spaceId },
          data: { name: input.name.trim() },
        });
      }
      return tx.department.update({
        where: { id: existing.id },
        data: {
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(input.kind !== undefined ? { kind: toDbDepartmentKind(input.kind) } : {}),
          ...(input.maxBots !== undefined ? { maxBots: input.maxBots } : {}),
          ...(input.monthlyBudgetMicros !== undefined
            ? {
                monthlyBudgetMicros:
                  input.monthlyBudgetMicros !== null ? BigInt(input.monthlyBudgetMicros) : null,
              }
            : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        },
        select: DEPARTMENT_SELECT,
      });
    });
  });

  await recordAuditEvent({
    action: "enterprise.department.updated",
    actor: { type: "user", id: actor.userId },
    organizationId,
    target: { type: "department", id: updated.id, label: updated.name },
    metadata: {
      kind: updated.kind,
      maxBots: updated.maxBots,
      isActive: updated.isActive,
    },
  });

  return mapDepartmentDto(updated);
}

/**
 * Xóa phòng ban.
 * Bảo vệ Telemetry: Nếu phòng ban đã phát sinh `video_production_logs`, từ chối xóa cứng
 * (đồng bộ ràng buộc FK `ON DELETE RESTRICT`) và hướng dẫn Admin chuyển sang `isActive = false`.
 */
export async function deleteDepartment(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  departmentId: string,
): Promise<{ ok: true; departmentId: string }> {
  const organizationId = await resolveAdminOrganizationId(prisma, actor);

  const deletedName = await runAsSystem("admin delete department", async () => {
    const existing = await prisma.department.findFirst({
      where: { id: departmentId, organizationId },
      select: {
        id: true,
        name: true,
        _count: { select: { videoLogs: true } },
      },
    });
    if (!existing) {
      throw new ClientError("NOT_FOUND", "Không tìm thấy phòng ban trong tổ chức.");
    }
    if (existing._count.videoLogs > 0) {
      throw new ClientError(
        "CONFLICT",
        `Phòng ban đang có ${existing._count.videoLogs} bản ghi sản xuất video. Hãy tạm ngưng (isActive = false) thay vì xóa để bảo toàn lịch sử thống kê.`,
      );
    }
    await prisma.department.delete({ where: { id: existing.id } });
    return existing.name;
  });

  await recordAuditEvent({
    action: "enterprise.department.deleted",
    actor: { type: "user", id: actor.userId },
    organizationId,
    target: { type: "department", id: departmentId, label: deletedName },
  });

  return { ok: true, departmentId };
}

/**
 * Cấp phát danh sách 3-4 bots chuyên đề vào phòng ban (`department_bot_grants`).
 *
 * Logic kiểm soát bảo mật & giới hạn:
 * 1. Loại trùng `botId` trong input và kiểm tra số lượng không vượt `department.maxBots`.
 * 2. Xác minh 100% các `botId` thuộc cùng `organizationId` (chống gắn chéo bot từ tổ chức khác).
 * 3. Đồng bộ nguyên tử trong transaction: xóa các grant không còn trong danh sách & upsert các grant mới.
 *
 * Liên kết DB: `departments`, `bots`, `department_bot_grants`, `audit_events`.
 */
export async function assignDepartmentBots(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: AdminAssignDepartmentBotsInput,
): Promise<DepartmentDto> {
  const organizationId = await resolveAdminOrganizationId(prisma, actor);

  // Loại trùng theo botId để đảm bảo mỗi bot chỉ xuất hiện 1 lần trong 1 phòng ban.
  const dedupedBots = [...new Map(input.bots.map((item) => [item.botId, item])).values()];

  const updated = await runAsSystem("admin assign bots to department", async () => {
    const department = await prisma.department.findFirst({
      where: { id: input.departmentId, organizationId },
      select: { id: true, name: true, maxBots: true },
    });
    if (!department) {
      throw new ClientError("NOT_FOUND", "Không tìm thấy phòng ban trong tổ chức.");
    }

    if (dedupedBots.length > department.maxBots) {
      throw new ClientError(
        "BAD_REQUEST",
        `Phòng ban "${department.name}" chỉ được cấp tối đa ${department.maxBots} bots (bạn đang gửi ${dedupedBots.length} bots).`,
      );
    }

    const botIds = dedupedBots.map((item) => item.botId);
    if (botIds.length > 0) {
      const validBots = await prisma.bot.findMany({
        where: {
          id: { in: botIds },
          archivedAt: null,
          space: { organizationId },
        },
        select: { id: true },
      });
      const validSet = new Set(validBots.map((bot) => bot.id));
      const missing = botIds.filter((id) => !validSet.has(id));
      if (missing.length > 0) {
        throw new ClientError(
          "NOT_FOUND",
          `Không tìm thấy hoặc bot không thuộc tổ chức: ${missing.join(", ")}`,
        );
      }
    }

    return prisma.$transaction(async (tx) => {
      // Xóa những bot đã bị gỡ khỏi phòng ban.
      await tx.departmentBotGrant.deleteMany({
        where: {
          departmentId: department.id,
          ...(botIds.length > 0 ? { botId: { notIn: botIds } } : {}),
        },
      });

      // Upsert từng bot được cấp vào `department_bot_grants`.
      for (const item of dedupedBots) {
        await tx.departmentBotGrant.upsert({
          where: {
            departmentId_botId: {
              departmentId: department.id,
              botId: item.botId,
            },
          },
          create: {
            departmentId: department.id,
            botId: item.botId,
            topicLabel: item.topicLabel.trim(),
            hideSystemPrompt: item.hideSystemPrompt,
            allowAutomation: item.allowAutomation,
            enabled: item.enabled,
          },
          update: {
            topicLabel: item.topicLabel.trim(),
            hideSystemPrompt: item.hideSystemPrompt,
            allowAutomation: item.allowAutomation,
            enabled: item.enabled,
          },
        });
      }

      return tx.department.findUniqueOrThrow({
        where: { id: department.id },
        select: DEPARTMENT_SELECT,
      });
    });
  });

  await recordAuditEvent({
    action: "enterprise.department.bots_assigned",
    actor: { type: "user", id: actor.userId },
    organizationId,
    target: { type: "department", id: updated.id, label: updated.name },
    metadata: {
      botCount: dedupedBots.length,
      botIds: dedupedBots.map((item) => item.botId).join(","),
    },
  });

  return mapDepartmentDto(updated);
}

/**
 * Gán nhân viên vào phòng ban (đồng bộ cả `department_members` và `space_members` của phòng ban).
 * Liên kết DB: `departments`, `employee_licenses`, `department_members`, `space_members`.
 */
export async function assignDepartmentMember(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: AdminAssignDepartmentMemberInput,
  now = new Date(),
): Promise<{ ok: true; departmentId: string; userId: string }> {
  const organizationId = await resolveAdminOrganizationId(prisma, actor);

  await runAsSystem("admin assign member to department", async () => {
    const [department, member] = await Promise.all([
      prisma.department.findFirst({
        where: { id: input.departmentId, organizationId },
        select: { id: true, spaceId: true, name: true },
      }),
      prisma.member.findUnique({
        where: { organizationId_userId: { organizationId, userId: input.userId } },
        select: { id: true },
      }),
    ]);

    if (!department) {
      throw new ClientError("NOT_FOUND", "Không tìm thấy phòng ban trong tổ chức.");
    }
    if (!member) {
      throw new ClientError("NOT_FOUND", "Nhân viên không thuộc tổ chức này.");
    }

    const dbRole = toDbSystemRole(input.role);

    await prisma.$transaction(async (tx) => {
      await tx.departmentMember.upsert({
        where: {
          departmentId_userId: {
            departmentId: department.id,
            userId: input.userId,
          },
        },
        create: {
          departmentId: department.id,
          userId: input.userId,
          role: dbRole,
          assignedByUserId: actor.userId,
        },
        update: {
          role: dbRole,
          assignedByUserId: actor.userId,
        },
      });

      // Đồng bộ thành viên vào Space của phòng ban để Employee Client truy cập được chat/bot của phòng ban.
      if (department.spaceId) {
        await tx.spaceMember.upsert({
          where: {
            spaceId_userId: {
              spaceId: department.spaceId,
              userId: input.userId,
            },
          },
          create: {
            id: randomUUID(),
            spaceId: department.spaceId,
            organizationId,
            userId: input.userId,
            role: input.role === "super_admin" ? "owner" : "member",
            createdAt: now,
          },
          update: {},
        });
      }
    });
  });

  await recordAuditEvent({
    action: "enterprise.department.member_assigned",
    actor: { type: "user", id: actor.userId },
    organizationId,
    target: { type: "user", id: input.userId, label: input.role },
    metadata: { departmentId: input.departmentId },
  });

  return { ok: true, departmentId: input.departmentId, userId: input.userId };
}
