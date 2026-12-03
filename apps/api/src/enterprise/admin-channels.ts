import type {
  Actor,
  AdminAssignChannelEmployeesInput,
  AdminCreateChannelInput,
  AdminListChannelsInput,
  AdminUpdateChannelInput,
  ChannelPlatform,
  ContentChannelDto,
  EmployeeAssignedChannel,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { isUniqueViolation, recordAuditEvent, runAsSystem } from "@rakazo/db";
import { resolveAdminOrganizationId } from "./admin-employees.js";

/**
 * ADMIN CHANNELS & EMPLOYEE ASSIGNMENT SERVICE (CHỈ DÀNH CHO SUPER_ADMIN).
 *
 * Liên kết Database:
 * - `content_channels`: Danh sách kênh YouTube / Facebook / TikTok thuộc phòng ban.
 * - `secrets`: Lưu trữ mã hóa OAuth/API credentials của kênh (chỉ lưu `credentialSecretId`,
 *   tuyệt đối không trả plaintext secret ra bất kỳ DTO nào).
 * - `channel_assignments`: Gán kênh nào cho nhân viên nào phụ trách (`canPublish`).
 * - `audit_events`: Nhật ký quản trị kênh của Admin.
 */

type DbChannelPlatform = "YOUTUBE" | "FACEBOOK" | "TIKTOK";

function toChannelPlatform(raw: string): ChannelPlatform {
  const normalized = raw.toLowerCase();
  if (normalized === "youtube" || normalized === "facebook" || normalized === "tiktok") {
    return normalized;
  }
  return "youtube";
}

function toDbChannelPlatform(platform: ChannelPlatform): DbChannelPlatform {
  switch (platform) {
    case "facebook":
      return "FACEBOOK";
    case "tiktok":
      return "TIKTOK";
    default:
      return "YOUTUBE";
  }
}

const CHANNEL_SELECT = {
  id: true,
  departmentId: true,
  platform: true,
  externalChannelId: true,
  name: true,
  handle: true,
  niche: true,
  isActive: true,
  credentialSecretId: true,
  createdAt: true,
  department: {
    select: { name: true },
  },
  assignments: {
    orderBy: [{ createdAt: "asc" }],
    select: {
      userId: true,
      canPublish: true,
      createdAt: true,
      user: {
        select: { name: true, email: true },
      },
    },
  },
} satisfies Prisma.ContentChannelSelect;

type ChannelRow = {
  id: string;
  departmentId: string | null;
  platform: string;
  externalChannelId: string | null;
  name: string;
  handle: string | null;
  niche: string;
  isActive: boolean;
  credentialSecretId: string | null;
  createdAt: Date;
  department: { name: string } | null;
  assignments: Array<{
    userId: string;
    canPublish: boolean;
    createdAt: Date;
    user: { name: string; email: string };
  }>;
};

function mapChannelDto(row: ChannelRow): ContentChannelDto {
  return {
    id: row.id,
    departmentId: row.departmentId ?? "",
    departmentName: row.department?.name ?? "",
    platform: toChannelPlatform(row.platform),
    externalChannelId: row.externalChannelId ?? "",
    name: row.name,
    handle: row.handle,
    niche: row.niche,
    isActive: row.isActive,
    // Chỉ trả cờ boolean báo kênh đã gắn Secret hay chưa — không trả `credentialSecretId` ra ngoài.
    hasCredentials: Boolean(row.credentialSecretId),
    assignedEmployees: row.assignments.map((assignment) => ({
      userId: assignment.userId,
      name: assignment.user.name,
      email: assignment.user.email,
      canPublish: assignment.canPublish,
      assignedAt: assignment.createdAt.toISOString(),
    })),
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Lấy danh sách kênh YouTube/Facebook của tổ chức kèm nhân viên đang phụ trách.
 * Liên kết DB: `content_channels`, `departments`, `channel_assignments`, `user`.
 */
export async function listChannels(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  filter?: AdminListChannelsInput,
): Promise<ContentChannelDto[]> {
  const organizationId = await resolveAdminOrganizationId(prisma, actor);

  const rows = await runAsSystem("admin list content channels", () =>
    prisma.contentChannel.findMany({
      where: {
        organizationId,
        ...(filter?.departmentId ? { departmentId: filter.departmentId } : {}),
        ...(filter?.platform ? { platform: toDbChannelPlatform(filter.platform) } : {}),
        ...(filter?.isActive !== undefined ? { isActive: filter.isActive } : {}),
      },
      orderBy: [{ createdAt: "desc" }],
      select: CHANNEL_SELECT,
    }),
  );

  return rows.map(mapChannelDto);
}

/**
 * Thêm kênh YouTube/Facebook mới vào một phòng ban.
 * Liên kết DB: `departments`, `secrets` (tùy chọn), `content_channels`, `audit_events`.
 */
export async function createChannel(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: AdminCreateChannelInput,
): Promise<ContentChannelDto> {
  const organizationId = await resolveAdminOrganizationId(prisma, actor);

  const created = await runAsSystem("admin create content channel", async () => {
    const department = await prisma.department.findFirst({
      where: { id: input.departmentId, organizationId },
      select: { id: true },
    });
    if (!department) {
      throw new ClientError("NOT_FOUND", "Không tìm thấy phòng ban đã chọn trong tổ chức.");
    }

    if (input.credentialSecretId) {
      const secret = await prisma.secret.findFirst({
        where: { id: input.credentialSecretId, organizationId },
        select: { id: true },
      });
      if (!secret) {
        throw new ClientError(
          "NOT_FOUND",
          "Secret chứa thông tin xác thực kênh không tồn tại trong tổ chức.",
        );
      }
    }

    try {
      return await prisma.contentChannel.create({
        data: {
          organizationId,
          departmentId: input.departmentId,
          platform: toDbChannelPlatform(input.platform),
          externalChannelId: input.externalChannelId.trim(),
          name: input.name.trim(),
          handle: input.handle?.trim() || null,
          niche: input.niche.trim(),
          credentialSecretId: input.credentialSecretId ?? null,
          isActive: true,
        },
        select: CHANNEL_SELECT,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ClientError(
          "CONFLICT",
          `Kênh ${input.platform} với mã "${input.externalChannelId}" đã tồn tại trong tổ chức.`,
        );
      }
      throw error;
    }
  });

  await recordAuditEvent({
    action: "enterprise.channel.created",
    actor: { type: "user", id: actor.userId },
    organizationId,
    target: { type: "channel", id: created.id, label: created.name },
    metadata: {
      platform: created.platform,
      externalChannelId: created.externalChannelId,
      departmentId: created.departmentId,
    },
  });

  return mapChannelDto(created);
}

/**
 * Cập nhật thông tin kênh (tên, handle, niche, chuyển phòng ban, bật/tắt hoạt động).
 * Liên kết DB: `content_channels`, `departments`, `secrets`, `audit_events`.
 */
export async function updateChannel(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: AdminUpdateChannelInput,
): Promise<ContentChannelDto> {
  const organizationId = await resolveAdminOrganizationId(prisma, actor);

  const updated = await runAsSystem("admin update content channel", async () => {
    const existing = await prisma.contentChannel.findFirst({
      where: { id: input.channelId, organizationId },
      select: { id: true },
    });
    if (!existing) {
      throw new ClientError("NOT_FOUND", "Không tìm thấy kênh trong tổ chức.");
    }

    if (input.departmentId) {
      const dept = await prisma.department.findFirst({
        where: { id: input.departmentId, organizationId },
        select: { id: true },
      });
      if (!dept) {
        throw new ClientError("NOT_FOUND", "Phòng ban đích không tồn tại trong tổ chức.");
      }
    }

    if (input.credentialSecretId) {
      const secret = await prisma.secret.findFirst({
        where: { id: input.credentialSecretId, organizationId },
        select: { id: true },
      });
      if (!secret) {
        throw new ClientError("NOT_FOUND", "Secret không tồn tại trong tổ chức.");
      }
    }

    return prisma.contentChannel.update({
      where: { id: existing.id },
      data: {
        ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.handle !== undefined ? { handle: input.handle?.trim() || null } : {}),
        ...(input.niche !== undefined ? { niche: input.niche.trim() } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        ...(input.credentialSecretId !== undefined
          ? { credentialSecretId: input.credentialSecretId }
          : {}),
      },
      select: CHANNEL_SELECT,
    });
  });

  await recordAuditEvent({
    action: "enterprise.channel.updated",
    actor: { type: "user", id: actor.userId },
    organizationId,
    target: { type: "channel", id: updated.id, label: updated.name },
    metadata: { departmentId: updated.departmentId, isActive: updated.isActive },
  });

  return mapChannelDto(updated);
}

/**
 * Xóa kênh. Lịch sử `video_production_logs` trước đó vẫn được giữ nguyên (`channelId -> null`).
 * Liên kết DB: `content_channels`, `channel_assignments` (cascade), `audit_events`.
 */
export async function deleteChannel(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  channelId: string,
): Promise<{ ok: true; channelId: string }> {
  const organizationId = await resolveAdminOrganizationId(prisma, actor);

  const deletedName = await runAsSystem("admin delete content channel", async () => {
    const existing = await prisma.contentChannel.findFirst({
      where: { id: channelId, organizationId },
      select: { id: true, name: true },
    });
    if (!existing) {
      throw new ClientError("NOT_FOUND", "Không tìm thấy kênh trong tổ chức.");
    }
    await prisma.contentChannel.delete({ where: { id: existing.id } });
    return existing.name;
  });

  await recordAuditEvent({
    action: "enterprise.channel.deleted",
    actor: { type: "user", id: actor.userId },
    organizationId,
    target: { type: "channel", id: channelId, label: deletedName },
  });

  return { ok: true, channelId };
}

/**
 * Phân công danh sách nhân viên phụ trách kênh YouTube/Facebook (`channel_assignments`).
 *
 * Cơ chế đồng bộ nguyên tử:
 * - Xác minh toàn bộ `userId` thuộc cùng tổ chức (`member`).
 * - Xóa các phân công cũ không còn trong danh sách & upsert danh sách nhân viên mới kèm quyền `canPublish`.
 *
 * Liên kết DB: `content_channels`, `member`, `channel_assignments`, `audit_events`.
 */
export async function assignChannelEmployees(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: AdminAssignChannelEmployeesInput,
): Promise<ContentChannelDto> {
  const organizationId = await resolveAdminOrganizationId(prisma, actor);

  const deduped = [...new Map(input.assignments.map((item) => [item.userId, item])).values()];

  const updated = await runAsSystem("admin assign employees to content channel", async () => {
    const channel = await prisma.contentChannel.findFirst({
      where: { id: input.channelId, organizationId },
      select: { id: true, name: true },
    });
    if (!channel) {
      throw new ClientError("NOT_FOUND", "Không tìm thấy kênh trong tổ chức.");
    }

    const userIds = deduped.map((item) => item.userId);
    if (userIds.length > 0) {
      const members = await prisma.member.findMany({
        where: { organizationId, userId: { in: userIds } },
        select: { userId: true },
      });
      const validSet = new Set(members.map((m) => m.userId));
      const invalid = userIds.filter((id) => !validSet.has(id));
      if (invalid.length > 0) {
        throw new ClientError("NOT_FOUND", `Nhân viên không thuộc tổ chức: ${invalid.join(", ")}`);
      }
    }

    return prisma.$transaction(async (tx) => {
      await tx.channelAssignment.deleteMany({
        where: {
          channelId: channel.id,
          ...(userIds.length > 0 ? { userId: { notIn: userIds } } : {}),
        },
      });

      for (const item of deduped) {
        await tx.channelAssignment.upsert({
          where: {
            channelId_userId: {
              channelId: channel.id,
              userId: item.userId,
            },
          },
          create: {
            channelId: channel.id,
            userId: item.userId,
            canPublish: item.canPublish,
            assignedByUserId: actor.userId,
          },
          update: {
            canPublish: item.canPublish,
            assignedByUserId: actor.userId,
          },
        });
      }

      return tx.contentChannel.findUniqueOrThrow({
        where: { id: channel.id },
        select: CHANNEL_SELECT,
      });
    });
  });

  await recordAuditEvent({
    action: "enterprise.channel.assignments_updated",
    actor: { type: "user", id: actor.userId },
    organizationId,
    target: { type: "channel", id: updated.id, label: updated.name },
    metadata: {
      assignedCount: deduped.length,
      userIds: deduped.map((item) => item.userId).join(","),
    },
  });

  return mapChannelDto(updated);
}

/**
 * API `employee.channels.list` — Trả danh sách kênh được Admin giao cho nhân viên hiện tại.
 * Bảo mật: Tuyệt đối không select hay trả `credentialSecretId`.
 * Liên kết DB: `channel_assignments` -> `content_channels`.
 */
export async function listAssignedChannelsForEmployee(
  prisma: PrismaClient,
  userId: string,
): Promise<EmployeeAssignedChannel[]> {
  const rows = await runAsSystem("list assigned content channels for employee", () =>
    prisma.channelAssignment.findMany({
      where: {
        userId,
        channel: { isActive: true },
      },
      orderBy: [{ createdAt: "asc" }],
      select: {
        canPublish: true,
        channel: {
          select: {
            id: true,
            departmentId: true,
            platform: true,
            externalChannelId: true,
            name: true,
            handle: true,
            niche: true,
          },
        },
      },
    }),
  );

  return rows.map((row) => ({
    id: row.channel.id,
    departmentId: row.channel.departmentId ?? "",
    platform: toChannelPlatform(row.channel.platform),
    externalChannelId: row.channel.externalChannelId ?? "",
    name: row.channel.name,
    handle: row.channel.handle,
    niche: row.channel.niche,
    canPublish: row.canPublish,
  }));
}
