import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import type { ChannelPlatform } from "../generated/prisma/enums.js";
import {
  ChannelExternalIdConflictError,
  ChannelNotFoundError,
  DepartmentNotFoundError,
} from "./errors.js";
import { assertActiveOrgMember } from "./ownership.js";

export type CreateContentChannelInput = {
  organizationId: string;
  departmentId?: string | null;
  platform?: ChannelPlatform;
  name: string;
  externalChannelId?: string | null;
  handle?: string | null;
  niche?: string;
  credentialSecretId?: string | null;
  isActive?: boolean;
};

export type UpdateContentChannelInput = {
  id: string;
  organizationId: string;
  departmentId?: string | null;
  platform?: ChannelPlatform;
  name?: string;
  externalChannelId?: string | null;
  handle?: string | null;
  niche?: string;
  credentialSecretId?: string | null;
  isActive?: boolean;
};

export type AssignEmployeeToChannelInput = {
  organizationId: string;
  channelId: string;
  userId: string;
  canPublish?: boolean;
  assignedByUserId?: string | null;
};

async function assertDepartmentInOrg(
  db: PrismaClient,
  organizationId: string,
  departmentId: string,
): Promise<void> {
  const department = await db.department.findFirst({
    where: { id: departmentId, organizationId },
    select: { id: true },
  });
  if (!department) {
    throw new DepartmentNotFoundError();
  }
}

async function assertSecretInOrg(
  db: PrismaClient,
  organizationId: string,
  secretId: string,
): Promise<void> {
  const secret = await db.secret.findFirst({
    where: {
      id: secretId,
      OR: [{ organizationId }, { space: { organizationId } }],
    },
    select: { id: true },
  });
  if (!secret) {
    throw new ClientError("NOT_FOUND", "Channel credential secret not found.", "SECRET_NOT_FOUND");
  }
}

export async function createContentChannel(db: PrismaClient, input: CreateContentChannelInput) {
  if (input.departmentId !== undefined && input.departmentId !== null) {
    await assertDepartmentInOrg(db, input.organizationId, input.departmentId);
  }
  if (input.credentialSecretId !== undefined && input.credentialSecretId !== null) {
    await assertSecretInOrg(db, input.organizationId, input.credentialSecretId);
  }
  try {
    return await db.contentChannel.create({
      data: {
        organizationId: input.organizationId,
        departmentId: input.departmentId ?? null,
        platform: input.platform ?? "YOUTUBE",
        name: input.name.trim(),
        externalChannelId: input.externalChannelId ?? null,
        handle: input.handle ?? null,
        niche: input.niche ?? "",
        credentialSecretId: input.credentialSecretId ?? null,
        isActive: input.isActive ?? true,
      },
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ChannelExternalIdConflictError();
    }
    throw error;
  }
}

export async function updateContentChannel(db: PrismaClient, input: UpdateContentChannelInput) {
  const existing = await db.contentChannel.findFirst({
    where: { id: input.id, organizationId: input.organizationId },
    select: { id: true },
  });
  if (!existing) {
    throw new ChannelNotFoundError();
  }
  if (input.departmentId !== undefined && input.departmentId !== null) {
    await assertDepartmentInOrg(db, input.organizationId, input.departmentId);
  }
  if (input.credentialSecretId !== undefined && input.credentialSecretId !== null) {
    await assertSecretInOrg(db, input.organizationId, input.credentialSecretId);
  }
  try {
    return await db.contentChannel.update({
      where: { id: existing.id },
      data: {
        ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
        ...(input.platform !== undefined ? { platform: input.platform } : {}),
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.externalChannelId !== undefined
          ? { externalChannelId: input.externalChannelId }
          : {}),
        ...(input.handle !== undefined ? { handle: input.handle } : {}),
        ...(input.niche !== undefined ? { niche: input.niche } : {}),
        ...(input.credentialSecretId !== undefined
          ? { credentialSecretId: input.credentialSecretId }
          : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ChannelExternalIdConflictError();
    }
    throw error;
  }
}

export async function assignEmployeeToChannel(
  db: PrismaClient,
  input: AssignEmployeeToChannelInput,
) {
  const channel = await db.contentChannel.findFirst({
    where: { id: input.channelId, organizationId: input.organizationId },
    select: { id: true },
  });
  if (!channel) {
    throw new ChannelNotFoundError();
  }
  await assertActiveOrgMember(db, input.organizationId, input.userId);
  return db.channelAssignment.upsert({
    where: {
      channelId_userId: {
        channelId: channel.id,
        userId: input.userId,
      },
    },
    create: {
      channelId: channel.id,
      userId: input.userId,
      canPublish: input.canPublish ?? false,
      assignedByUserId: input.assignedByUserId ?? null,
    },
    update: {
      ...(input.canPublish !== undefined ? { canPublish: input.canPublish } : {}),
      ...(input.assignedByUserId !== undefined ? { assignedByUserId: input.assignedByUserId } : {}),
    },
  });
}

export async function unassignEmployeeFromChannel(
  db: PrismaClient,
  input: { organizationId: string; channelId: string; userId: string },
): Promise<{ unassigned: boolean }> {
  const result = await db.channelAssignment.deleteMany({
    where: {
      channelId: input.channelId,
      userId: input.userId,
      channel: { organizationId: input.organizationId },
    },
  });
  return { unassigned: result.count > 0 };
}

export async function listOrganizationChannels(
  db: PrismaClient,
  input: {
    organizationId: string;
    departmentId?: string;
    platform?: ChannelPlatform;
    includeInactive?: boolean;
  },
) {
  return db.contentChannel.findMany({
    where: {
      organizationId: input.organizationId,
      ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
      ...(input.includeInactive ? {} : { isActive: true }),
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: {
      department: {
        select: { id: true, name: true, kind: true },
      },
      assignments: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include: {
          user: {
            select: { id: true, name: true, email: true, image: true },
          },
        },
      },
    },
  });
}

export async function listAssignedChannelsForUser(
  db: PrismaClient,
  input: { organizationId: string; userId: string; includeInactive?: boolean },
) {
  return db.contentChannel.findMany({
    where: {
      organizationId: input.organizationId,
      ...(input.includeInactive ? {} : { isActive: true }),
      assignments: { some: { userId: input.userId } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: {
      department: {
        select: { id: true, name: true, kind: true },
      },
      assignments: {
        where: { userId: input.userId },
        select: { id: true, userId: true, canPublish: true, createdAt: true },
      },
    },
  });
}
