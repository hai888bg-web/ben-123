import type {
  EnterpriseCreateDepartmentInput,
  EnterpriseDepartmentBotGrantDto,
  EnterpriseDepartmentDto,
  EnterpriseGrantDepartmentBotInput,
  EnterpriseListDepartmentsInput,
  EnterpriseRemoveDepartmentInput,
  EnterpriseRemoveDepartmentMemberInput,
  EnterpriseRemoveDepartmentMemberOutput,
  EnterpriseRemoveDepartmentOutput,
  EnterpriseRevokeDepartmentBotInput,
  EnterpriseRevokeDepartmentBotOutput,
  EnterpriseSetDepartmentMemberInput,
  EnterpriseSetDepartmentMemberOutput,
  EnterpriseUpdateDepartmentInput,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  createDepartment as dbCreateDepartment,
  deleteDepartment as dbDeleteDepartment,
  grantBotToDepartment as dbGrantBotToDepartment,
  listOrganizationDepartments as dbListOrganizationDepartments,
  removeDepartmentMember as dbRemoveDepartmentMember,
  revokeBotFromDepartment as dbRevokeBotFromDepartment,
  setDepartmentMember as dbSetDepartmentMember,
  updateDepartment as dbUpdateDepartment,
  runAsSystem,
} from "@rakazo/db";
import type { RouterDeps } from "../router.js";
import type { EnterpriseActorScope } from "./enterprise-context.js";
import {
  assertEnterpriseRole,
  assertManagerDepartmentScope,
  toDbDepartmentKind,
  toDbSystemRole,
  toDepartmentKind,
} from "./enterprise-context.js";
import { RoleForbiddenError } from "./enterprise-errors.js";

type EventsDep = Pick<RouterDeps, "events">;

async function departmentMemberUserIds(
  prisma: PrismaClient,
  departmentId: string,
): Promise<string[]> {
  const members = await runAsSystem("load department member userIds for roster fanout", () =>
    prisma.departmentMember.findMany({
      where: { departmentId },
      select: { userId: true },
    }),
  );
  return members.map((m) => m.userId);
}

export async function listEnterpriseDepartments(
  prisma: PrismaClient,
  scope: EnterpriseActorScope,
  input?: EnterpriseListDepartmentsInput,
): Promise<EnterpriseDepartmentDto[]> {
  assertEnterpriseRole(scope, ["super_admin", "dept_manager"]);

  const [departments, channelCounts] = await runAsSystem("list enterprise departments", () =>
    Promise.all([
      dbListOrganizationDepartments(prisma, {
        organizationId: scope.organizationId,
        includeInactive: input?.includeInactive,
      }),
      prisma.contentChannel.groupBy({
        by: ["departmentId"],
        where: { organizationId: scope.organizationId, departmentId: { not: null } },
        _count: { _all: true },
      }),
    ]),
  );

  const channelCountMap = new Map<string, number>();
  for (const row of channelCounts) {
    if (row.departmentId) {
      channelCountMap.set(row.departmentId, row._count._all);
    }
  }

  const visible =
    scope.role === "dept_manager"
      ? departments.filter((dept) => scope.managerDepartmentIds.has(dept.id))
      : departments;

  return visible.map((dept) => ({
    id: dept.id,
    organizationId: dept.organizationId,
    spaceId: dept.spaceId ?? null,
    name: dept.name,
    kind: toDepartmentKind(dept.kind),
    description: dept.description ?? null,
    maxBots: dept.maxBots,
    monthlyBudgetMicros:
      dept.monthlyBudgetMicros !== null ? Number(dept.monthlyBudgetMicros) : null,
    isActive: dept.isActive,
    memberCount: dept.members.length,
    channelCount: channelCountMap.get(dept.id) ?? 0,
    botGrants: dept.botGrants.map((grant) => ({
      id: grant.id,
      departmentId: grant.departmentId,
      botId: grant.botId,
      botName: grant.bot.name,
      topicLabel: grant.topicLabel ?? null,
      hideSystemPrompt: grant.hideSystemPrompt,
      allowAutomation: grant.allowAutomation,
      enabled: grant.enabled,
    })),
    createdAt: dept.createdAt.toISOString(),
  }));
}

export async function createEnterpriseDepartment(
  deps: Pick<RouterDeps, "prisma"> & EventsDep,
  scope: EnterpriseActorScope,
  input: EnterpriseCreateDepartmentInput,
): Promise<EnterpriseDepartmentDto> {
  assertEnterpriseRole(scope, ["super_admin"]);

  const created = await runAsSystem("create enterprise department", () =>
    dbCreateDepartment(deps.prisma, {
      organizationId: scope.organizationId,
      spaceId: input.spaceId,
      name: input.name,
      kind: toDbDepartmentKind(input.kind),
      description: input.description,
      maxBots: input.maxBots,
      monthlyBudgetMicros:
        input.monthlyBudgetMicros !== undefined && input.monthlyBudgetMicros !== null
          ? BigInt(input.monthlyBudgetMicros)
          : input.monthlyBudgetMicros,
      isActive: input.isActive,
    }),
  );

  void deps.events?.publishOrganizationChange?.(scope.organizationId);

  return {
    id: created.id,
    organizationId: created.organizationId,
    spaceId: created.spaceId ?? null,
    name: created.name,
    kind: toDepartmentKind(created.kind),
    description: created.description ?? null,
    maxBots: created.maxBots,
    monthlyBudgetMicros:
      created.monthlyBudgetMicros !== null ? Number(created.monthlyBudgetMicros) : null,
    isActive: created.isActive,
    memberCount: 0,
    channelCount: 0,
    botGrants: [],
    createdAt: created.createdAt.toISOString(),
  };
}

export async function updateEnterpriseDepartment(
  deps: Pick<RouterDeps, "prisma"> & EventsDep,
  scope: EnterpriseActorScope,
  input: EnterpriseUpdateDepartmentInput,
): Promise<EnterpriseDepartmentDto> {
  assertEnterpriseRole(scope, ["super_admin"]);

  await runAsSystem("update enterprise department", () =>
    dbUpdateDepartment(deps.prisma, {
      id: input.departmentId,
      organizationId: scope.organizationId,
      spaceId: input.spaceId,
      name: input.name,
      kind: input.kind !== undefined ? toDbDepartmentKind(input.kind) : undefined,
      description: input.description,
      maxBots: input.maxBots,
      monthlyBudgetMicros:
        input.monthlyBudgetMicros !== undefined && input.monthlyBudgetMicros !== null
          ? BigInt(input.monthlyBudgetMicros)
          : input.monthlyBudgetMicros,
      isActive: input.isActive,
    }),
  );

  void deps.events?.publishOrganizationChange?.(scope.organizationId);

  const all = await listEnterpriseDepartments(deps.prisma, scope, { includeInactive: true });
  const matched = all.find((d) => d.id === input.departmentId);
  if (matched) return matched;
  throw new Error("Updated department missing from list");
}

export async function removeEnterpriseDepartment(
  deps: Pick<RouterDeps, "prisma"> & EventsDep,
  scope: EnterpriseActorScope,
  input: EnterpriseRemoveDepartmentInput,
): Promise<EnterpriseRemoveDepartmentOutput> {
  assertEnterpriseRole(scope, ["super_admin"]);

  const memberIds = await departmentMemberUserIds(deps.prisma, input.departmentId);
  await runAsSystem("delete enterprise department", () =>
    dbDeleteDepartment(deps.prisma, {
      id: input.departmentId,
      organizationId: scope.organizationId,
    }),
  );

  void deps.events?.publishOrganizationChange?.(scope.organizationId);
  if (memberIds.length > 0) {
    void deps.events?.publishRosterChange?.({ userIds: memberIds });
  }

  return { ok: true, departmentId: input.departmentId };
}

export async function setEnterpriseDepartmentMember(
  deps: Pick<RouterDeps, "prisma"> & EventsDep,
  scope: EnterpriseActorScope,
  input: EnterpriseSetDepartmentMemberInput,
): Promise<EnterpriseSetDepartmentMemberOutput> {
  assertEnterpriseRole(scope, ["super_admin", "dept_manager"]);
  assertManagerDepartmentScope(scope, input.departmentId);

  if (scope.role === "dept_manager" && input.role === "super_admin") {
    throw new RoleForbiddenError("Department managers cannot assign super_admin role.");
  }

  await runAsSystem("set enterprise department member", () =>
    dbSetDepartmentMember(deps.prisma, {
      organizationId: scope.organizationId,
      departmentId: input.departmentId,
      userId: input.userId,
      role: toDbSystemRole(input.role),
      assignedByUserId: scope.userId,
    }),
  );

  void deps.events?.publishOrganizationChange?.(scope.organizationId);
  void deps.events?.publishRosterChange?.({ userIds: [input.userId] });

  return {
    ok: true,
    departmentId: input.departmentId,
    userId: input.userId,
    role: input.role,
  };
}

export async function removeEnterpriseDepartmentMember(
  deps: Pick<RouterDeps, "prisma"> & EventsDep,
  scope: EnterpriseActorScope,
  input: EnterpriseRemoveDepartmentMemberInput,
): Promise<EnterpriseRemoveDepartmentMemberOutput> {
  assertEnterpriseRole(scope, ["super_admin", "dept_manager"]);
  assertManagerDepartmentScope(scope, input.departmentId);

  const result = await runAsSystem("remove enterprise department member", () =>
    dbRemoveDepartmentMember(deps.prisma, {
      organizationId: scope.organizationId,
      departmentId: input.departmentId,
      userId: input.userId,
    }),
  );

  void deps.events?.publishOrganizationChange?.(scope.organizationId);
  void deps.events?.publishRosterChange?.({ userIds: [input.userId] });

  return { ok: true, removed: result.removed };
}

export async function grantEnterpriseDepartmentBot(
  deps: Pick<RouterDeps, "prisma"> & EventsDep,
  scope: EnterpriseActorScope,
  input: EnterpriseGrantDepartmentBotInput,
): Promise<EnterpriseDepartmentBotGrantDto> {
  assertEnterpriseRole(scope, ["super_admin", "dept_manager"]);
  assertManagerDepartmentScope(scope, input.departmentId);

  const grant = await runAsSystem("grant bot to enterprise department", () =>
    dbGrantBotToDepartment(deps.prisma, {
      organizationId: scope.organizationId,
      departmentId: input.departmentId,
      botId: input.botId,
      topicLabel: input.topicLabel,
      hideSystemPrompt: input.hideSystemPrompt,
      allowAutomation: input.allowAutomation,
      enabled: input.enabled,
      grantedByUserId: scope.userId,
    }),
  );

  const [bot, memberIds] = await Promise.all([
    runAsSystem("load granted bot display name", () =>
      deps.prisma.bot.findUnique({
        where: { id: grant.botId },
        select: { name: true },
      }),
    ),
    departmentMemberUserIds(deps.prisma, grant.departmentId),
  ]);

  void deps.events?.publishOrganizationChange?.(scope.organizationId);
  if (memberIds.length > 0) {
    void deps.events?.publishRosterChange?.({ userIds: memberIds });
  }

  return {
    id: grant.id,
    departmentId: grant.departmentId,
    botId: grant.botId,
    botName: bot?.name,
    topicLabel: grant.topicLabel ?? null,
    hideSystemPrompt: grant.hideSystemPrompt,
    allowAutomation: grant.allowAutomation,
    enabled: grant.enabled,
  };
}

export async function revokeEnterpriseDepartmentBot(
  deps: Pick<RouterDeps, "prisma"> & EventsDep,
  scope: EnterpriseActorScope,
  input: EnterpriseRevokeDepartmentBotInput,
): Promise<EnterpriseRevokeDepartmentBotOutput> {
  assertEnterpriseRole(scope, ["super_admin", "dept_manager"]);
  assertManagerDepartmentScope(scope, input.departmentId);

  const result = await runAsSystem("revoke bot from enterprise department", () =>
    dbRevokeBotFromDepartment(deps.prisma, {
      organizationId: scope.organizationId,
      departmentId: input.departmentId,
      botId: input.botId,
    }),
  );

  const memberIds = await departmentMemberUserIds(deps.prisma, input.departmentId);
  void deps.events?.publishOrganizationChange?.(scope.organizationId);
  if (memberIds.length > 0) {
    void deps.events?.publishRosterChange?.({ userIds: memberIds });
  }

  return { ok: true, revoked: result.revoked };
}
