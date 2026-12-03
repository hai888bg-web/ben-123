import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import type { DepartmentKind, SystemRole } from "../generated/prisma/enums.js";
import {
  DepartmentBotLimitError,
  DepartmentNotFoundError,
  DepartmentSpaceConflictError,
} from "./errors.js";
import { assertActiveOrgMember, assertSpaceInOrg } from "./ownership.js";

export type CreateDepartmentInput = {
  organizationId: string;
  spaceId?: string | null;
  name: string;
  kind?: DepartmentKind;
  description?: string | null;
  maxBots?: number;
  monthlyBudgetMicros?: bigint | null;
  isActive?: boolean;
};

export type UpdateDepartmentInput = {
  id: string;
  organizationId: string;
  spaceId?: string | null;
  name?: string;
  kind?: DepartmentKind;
  description?: string | null;
  maxBots?: number;
  monthlyBudgetMicros?: bigint | null;
  isActive?: boolean;
};

export type SetDepartmentMemberInput = {
  organizationId: string;
  departmentId: string;
  userId: string;
  role?: SystemRole;
  assignedByUserId?: string | null;
};

export type GrantBotToDepartmentInput = {
  organizationId: string;
  departmentId: string;
  botId: string;
  topicLabel?: string | null;
  hideSystemPrompt?: boolean;
  allowAutomation?: boolean;
  enabled?: boolean;
  grantedByUserId?: string | null;
};

function assertPositiveMaxBots(maxBots: number | undefined): void {
  if (maxBots !== undefined && (!Number.isInteger(maxBots) || maxBots <= 0)) {
    throw new ClientError("BAD_REQUEST", "Department maxBots must be a positive integer.");
  }
}

export async function createDepartment(db: PrismaClient, input: CreateDepartmentInput) {
  assertPositiveMaxBots(input.maxBots);
  if (input.spaceId !== undefined && input.spaceId !== null) {
    await assertSpaceInOrg(db, input.organizationId, input.spaceId);
  }
  try {
    return await db.department.create({
      data: {
        organizationId: input.organizationId,
        spaceId: input.spaceId ?? null,
        name: input.name.trim(),
        kind: input.kind ?? "YOUTUBE",
        description: input.description ?? null,
        maxBots: input.maxBots ?? 4,
        monthlyBudgetMicros: input.monthlyBudgetMicros ?? null,
        isActive: input.isActive ?? true,
      },
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new DepartmentSpaceConflictError();
    }
    throw error;
  }
}

export async function updateDepartment(db: PrismaClient, input: UpdateDepartmentInput) {
  assertPositiveMaxBots(input.maxBots);
  const existing = await db.department.findFirst({
    where: { id: input.id, organizationId: input.organizationId },
    select: { id: true },
  });
  if (!existing) {
    throw new DepartmentNotFoundError();
  }
  if (input.spaceId !== undefined && input.spaceId !== null) {
    await assertSpaceInOrg(db, input.organizationId, input.spaceId);
  }
  try {
    return await db.department.update({
      where: { id: existing.id },
      data: {
        ...(input.spaceId !== undefined ? { spaceId: input.spaceId } : {}),
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.maxBots !== undefined ? { maxBots: input.maxBots } : {}),
        ...(input.monthlyBudgetMicros !== undefined
          ? { monthlyBudgetMicros: input.monthlyBudgetMicros }
          : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new DepartmentSpaceConflictError();
    }
    throw error;
  }
}

export async function deleteDepartment(
  db: PrismaClient,
  input: { id: string; organizationId: string },
): Promise<void> {
  const result = await db.department.deleteMany({
    where: { id: input.id, organizationId: input.organizationId },
  });
  if (result.count === 0) {
    throw new DepartmentNotFoundError();
  }
}

export async function listOrganizationDepartments(
  db: PrismaClient,
  input: { organizationId: string; includeInactive?: boolean },
) {
  return db.department.findMany({
    where: {
      organizationId: input.organizationId,
      ...(input.includeInactive ? {} : { isActive: true }),
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: {
      members: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include: {
          user: {
            select: { id: true, name: true, email: true, image: true },
          },
        },
      },
      botGrants: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include: {
          bot: {
            // Never select instructions or instructionHistory here; prompts stay on the Admin host.
            select: {
              id: true,
              spaceId: true,
              name: true,
              description: true,
              color: true,
              avatarSet: true,
              archivedAt: true,
            },
          },
        },
      },
    },
  });
}

export async function setDepartmentMember(db: PrismaClient, input: SetDepartmentMemberInput) {
  const department = await db.department.findFirst({
    where: { id: input.departmentId, organizationId: input.organizationId },
    select: { id: true },
  });
  if (!department) {
    throw new DepartmentNotFoundError();
  }
  await assertActiveOrgMember(db, input.organizationId, input.userId);
  return db.departmentMember.upsert({
    where: {
      departmentId_userId: {
        departmentId: department.id,
        userId: input.userId,
      },
    },
    create: {
      departmentId: department.id,
      userId: input.userId,
      role: input.role ?? "EMPLOYEE",
      assignedByUserId: input.assignedByUserId ?? null,
    },
    update: {
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.assignedByUserId !== undefined ? { assignedByUserId: input.assignedByUserId } : {}),
    },
  });
}

export async function removeDepartmentMember(
  db: PrismaClient,
  input: { organizationId: string; departmentId: string; userId: string },
): Promise<{ removed: boolean }> {
  const result = await db.departmentMember.deleteMany({
    where: {
      departmentId: input.departmentId,
      userId: input.userId,
      department: { organizationId: input.organizationId },
    },
  });
  return { removed: result.count > 0 };
}

export async function grantBotToDepartment(db: PrismaClient, input: GrantBotToDepartmentInput) {
  return withTransactionRetry(() =>
    db.$transaction(async (tx) => {
      // Serialize concurrent bot grants per department so maxBots cannot be exceeded.
      await tx.$queryRaw(Prisma.sql`
        SELECT pg_advisory_xact_lock(hashtextextended(${`department-bots:${input.departmentId}`}, 0))::text AS "lock"
      `);
      const department = await tx.department.findFirst({
        where: { id: input.departmentId, organizationId: input.organizationId },
        select: { id: true, maxBots: true },
      });
      if (!department) {
        throw new DepartmentNotFoundError();
      }
      const bot = await tx.bot.findFirst({
        where: { id: input.botId, space: { organizationId: input.organizationId } },
        select: { id: true },
      });
      if (!bot) {
        throw new ClientError("NOT_FOUND", "Bot not found in organization.", "BOT_NOT_FOUND");
      }
      const existing = await tx.departmentBotGrant.findUnique({
        where: {
          departmentId_botId: {
            departmentId: department.id,
            botId: bot.id,
          },
        },
      });
      if (!existing) {
        const currentCount = await tx.departmentBotGrant.count({
          where: { departmentId: department.id },
        });
        if (currentCount >= department.maxBots) {
          throw new DepartmentBotLimitError(department.maxBots);
        }
        return tx.departmentBotGrant.create({
          data: {
            departmentId: department.id,
            botId: bot.id,
            topicLabel: input.topicLabel ?? null,
            hideSystemPrompt: input.hideSystemPrompt ?? true,
            allowAutomation: input.allowAutomation ?? true,
            enabled: input.enabled ?? true,
            grantedByUserId: input.grantedByUserId ?? null,
          },
        });
      }
      return tx.departmentBotGrant.update({
        where: { id: existing.id },
        data: {
          ...(input.topicLabel !== undefined ? { topicLabel: input.topicLabel } : {}),
          ...(input.hideSystemPrompt !== undefined
            ? { hideSystemPrompt: input.hideSystemPrompt }
            : {}),
          ...(input.allowAutomation !== undefined
            ? { allowAutomation: input.allowAutomation }
            : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.grantedByUserId !== undefined
            ? { grantedByUserId: input.grantedByUserId }
            : {}),
        },
      });
    }),
  );
}

export async function revokeBotFromDepartment(
  db: PrismaClient,
  input: { organizationId: string; departmentId: string; botId: string },
): Promise<{ revoked: boolean }> {
  const result = await db.departmentBotGrant.deleteMany({
    where: {
      departmentId: input.departmentId,
      botId: input.botId,
      department: { organizationId: input.organizationId },
    },
  });
  return { revoked: result.count > 0 };
}

export async function listGrantedBotsForUser(
  db: PrismaClient,
  input: { organizationId: string; userId: string },
) {
  return db.departmentBotGrant.findMany({
    where: {
      enabled: true,
      department: {
        organizationId: input.organizationId,
        isActive: true,
        members: { some: { userId: input.userId } },
      },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      departmentId: true,
      botId: true,
      topicLabel: true,
      hideSystemPrompt: true,
      allowAutomation: true,
      enabled: true,
    },
  });
}

export async function listGrantedBotIdsForUser(
  db: PrismaClient,
  input: { organizationId: string; userId: string },
): Promise<string[]> {
  const grants = await listGrantedBotsForUser(db, input);
  return [...new Set(grants.map((grant) => grant.botId))];
}
