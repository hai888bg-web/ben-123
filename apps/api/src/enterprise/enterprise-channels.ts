import type {
  EnterpriseAssignChannelEmployeeInput,
  EnterpriseAssignChannelEmployeeOutput,
  EnterpriseChannelDto,
  EnterpriseCreateChannelInput,
  EnterpriseListChannelsInput,
  EnterpriseUnassignChannelEmployeeInput,
  EnterpriseUnassignChannelEmployeeOutput,
  EnterpriseUpdateChannelInput,
} from "@rakazo/contracts";
import {
  ChannelNotFoundError,
  assignEmployeeToChannel as dbAssignEmployeeToChannel,
  createContentChannel as dbCreateContentChannel,
  listAssignedChannelsForUser as dbListAssignedChannelsForUser,
  listOrganizationChannels as dbListOrganizationChannels,
  unassignEmployeeFromChannel as dbUnassignEmployeeFromChannel,
  updateContentChannel as dbUpdateContentChannel,
  runAsSystem,
} from "@rakazo/db";
import type { RouterDeps } from "../router.js";
import type { EnterpriseActorScope } from "./enterprise-context.js";
import {
  assertEnterpriseRole,
  assertManagerDepartmentScope,
  toChannelPlatform,
  toDbChannelPlatform,
} from "./enterprise-context.js";

function mapChannelDto(
  row: {
    id: string;
    organizationId: string;
    departmentId: string | null;
    platform: string;
    externalChannelId: string | null;
    name: string;
    handle: string | null;
    niche: string;
    isActive: boolean;
    credentialSecretId: string | null;
    createdAt: Date;
    department?: { name: string } | null;
    assignments?: Array<{
      id?: string;
      userId: string;
      canPublish: boolean;
      createdAt: Date;
      user?: { name: string; email: string };
    }>;
  },
  viewerUserId: string,
  exposeCredentialMeta: boolean,
): EnterpriseChannelDto {
  const assignments = (row.assignments ?? []).map((a) => ({
    ...(a.id ? { id: a.id } : {}),
    userId: a.userId,
    ...(a.user ? { name: a.user.name, email: a.user.email } : {}),
    canPublish: a.canPublish,
    assignedAt: a.createdAt.toISOString(),
  }));
  const viewerAssignment = (row.assignments ?? []).find((a) => a.userId === viewerUserId);

  return {
    id: row.id,
    organizationId: row.organizationId,
    departmentId: row.departmentId ?? null,
    ...(row.department ? { departmentName: row.department.name } : {}),
    platform: toChannelPlatform(row.platform),
    externalChannelId: row.externalChannelId ?? null,
    name: row.name,
    handle: row.handle ?? null,
    niche: row.niche,
    isActive: row.isActive,
    ...(exposeCredentialMeta ? { hasCredentials: Boolean(row.credentialSecretId) } : {}),
    ...(viewerAssignment ? { canPublish: viewerAssignment.canPublish } : {}),
    assignments,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listEnterpriseChannels(
  deps: Pick<RouterDeps, "prisma">,
  scope: EnterpriseActorScope,
  input?: EnterpriseListChannelsInput,
): Promise<EnterpriseChannelDto[]> {
  if (scope.role === "super_admin" || scope.role === "dept_manager") {
    if (scope.role === "dept_manager" && input?.departmentId) {
      assertManagerDepartmentScope(scope, input.departmentId);
    }

    const includeInactive = input?.includeInactive ?? input?.isActive === false;
    const rows = await runAsSystem("list enterprise organization channels", () =>
      dbListOrganizationChannels(deps.prisma, {
        organizationId: scope.organizationId,
        departmentId: input?.departmentId,
        platform: input?.platform ? toDbChannelPlatform(input.platform) : undefined,
        includeInactive,
      }),
    );

    const filtered = rows
      .filter((row) =>
        scope.role === "dept_manager"
          ? Boolean(row.departmentId && scope.managerDepartmentIds.has(row.departmentId))
          : true,
      )
      .filter((row) => (input?.isActive !== undefined ? row.isActive === input.isActive : true));

    return filtered.map((row) => mapChannelDto(row, scope.userId, true));
  }

  // EMPLOYEE and REVIEWER see only channels explicitly assigned to them.
  const rows = await runAsSystem("list assigned channels for enterprise user", () =>
    dbListAssignedChannelsForUser(deps.prisma, {
      organizationId: scope.organizationId,
      userId: scope.userId,
      includeInactive: input?.includeInactive ?? input?.isActive === false,
    }),
  );

  return rows
    .filter((row) => (input?.departmentId ? row.departmentId === input.departmentId : true))
    .filter((row) => (input?.platform ? toChannelPlatform(row.platform) === input.platform : true))
    .filter((row) => (input?.isActive !== undefined ? row.isActive === input.isActive : true))
    .map((row) => mapChannelDto(row, scope.userId, false));
}

export async function createEnterpriseChannel(
  deps: Pick<RouterDeps, "prisma" | "events">,
  scope: EnterpriseActorScope,
  input: EnterpriseCreateChannelInput,
): Promise<EnterpriseChannelDto> {
  assertEnterpriseRole(scope, ["super_admin"]);

  const created = await runAsSystem("create enterprise content channel", () =>
    dbCreateContentChannel(deps.prisma, {
      organizationId: scope.organizationId,
      departmentId: input.departmentId,
      platform: toDbChannelPlatform(input.platform),
      name: input.name,
      externalChannelId: input.externalChannelId,
      handle: input.handle,
      niche: input.niche,
      credentialSecretId: input.credentialSecretId,
      isActive: input.isActive,
    }),
  );

  void deps.events?.publishOrganizationChange?.(scope.organizationId);

  return mapChannelDto(created, scope.userId, true);
}

export async function updateEnterpriseChannel(
  deps: Pick<RouterDeps, "prisma" | "events">,
  scope: EnterpriseActorScope,
  input: EnterpriseUpdateChannelInput,
): Promise<EnterpriseChannelDto> {
  assertEnterpriseRole(scope, ["super_admin"]);

  const updated = await runAsSystem("update enterprise content channel", () =>
    dbUpdateContentChannel(deps.prisma, {
      id: input.channelId,
      organizationId: scope.organizationId,
      departmentId: input.departmentId,
      platform: input.platform !== undefined ? toDbChannelPlatform(input.platform) : undefined,
      name: input.name,
      externalChannelId: input.externalChannelId,
      handle: input.handle,
      niche: input.niche,
      credentialSecretId: input.credentialSecretId,
      isActive: input.isActive,
    }),
  );

  void deps.events?.publishOrganizationChange?.(scope.organizationId);

  return mapChannelDto(updated, scope.userId, true);
}

export async function assignEnterpriseChannelEmployee(
  deps: Pick<RouterDeps, "prisma" | "events">,
  scope: EnterpriseActorScope,
  input: EnterpriseAssignChannelEmployeeInput,
): Promise<EnterpriseAssignChannelEmployeeOutput> {
  assertEnterpriseRole(scope, ["super_admin", "dept_manager"]);

  if (scope.role === "dept_manager") {
    const channel = await runAsSystem("verify manager channel department scope", () =>
      deps.prisma.contentChannel.findFirst({
        where: { id: input.channelId, organizationId: scope.organizationId },
        select: { departmentId: true },
      }),
    );
    if (!channel) {
      throw new ChannelNotFoundError();
    }
    assertManagerDepartmentScope(scope, channel.departmentId);
  }

  await runAsSystem("assign employee to enterprise channel", () =>
    dbAssignEmployeeToChannel(deps.prisma, {
      organizationId: scope.organizationId,
      channelId: input.channelId,
      userId: input.userId,
      canPublish: input.canPublish,
      assignedByUserId: scope.userId,
    }),
  );

  void deps.events?.publishOrganizationChange?.(scope.organizationId);

  return {
    ok: true,
    channelId: input.channelId,
    userId: input.userId,
    canPublish: input.canPublish,
  };
}

export async function unassignEnterpriseChannelEmployee(
  deps: Pick<RouterDeps, "prisma" | "events">,
  scope: EnterpriseActorScope,
  input: EnterpriseUnassignChannelEmployeeInput,
): Promise<EnterpriseUnassignChannelEmployeeOutput> {
  assertEnterpriseRole(scope, ["super_admin", "dept_manager"]);

  if (scope.role === "dept_manager") {
    const channel = await runAsSystem("verify manager channel department scope", () =>
      deps.prisma.contentChannel.findFirst({
        where: { id: input.channelId, organizationId: scope.organizationId },
        select: { departmentId: true },
      }),
    );
    if (!channel) {
      throw new ChannelNotFoundError();
    }
    assertManagerDepartmentScope(scope, channel.departmentId);
  }

  const result = await runAsSystem("unassign employee from enterprise channel", () =>
    dbUnassignEmployeeFromChannel(deps.prisma, {
      organizationId: scope.organizationId,
      channelId: input.channelId,
      userId: input.userId,
    }),
  );

  void deps.events?.publishOrganizationChange?.(scope.organizationId);

  return { ok: true, unassigned: result.unassigned };
}
