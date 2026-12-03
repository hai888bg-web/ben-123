import type { Actor, Bot, ListedBot } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { runAsTenant } from "@rakazo/db";
import type { RouterDeps } from "../router.js";
import type { EmployeeEnterpriseAccess } from "../threads/thread-target.js";
import {
  assertNotEmployee,
  EMPLOYEE_OPEN_WORKSPACE,
  listEmployeeGrantedBotIds,
  listEmployeeGrantedBotsMeta,
  resolveEmployeeBotAccess,
} from "../threads/thread-target.js";

export interface BotRosterRepos {
  listBots(actor: Actor, options?: { archived?: boolean }): Promise<ListedBot[]>;
  getBotView(actor: Actor, botId: string): Promise<Bot>;
}

export function redactListedBotForEmployee(bot: ListedBot): ListedBot {
  return {
    ...bot,
    instructions: "",
    teamChatRules: "",
    webhookConfigured: false,
    spawnKey: null,
  };
}

export function redactBotViewForEmployee(bot: Bot): Bot {
  return {
    ...bot,
    instructions: "",
    instructionHistory: [],
    teamChatRules: "",
    webhookConfigured: false,
    spawnKey: null,
  };
}

export async function listEmployeeGrantedBotsView(
  deps: Pick<RouterDeps, "prisma">,
  repos: Pick<BotRosterRepos, "listBots">,
  actor: Actor,
  enterprise: EmployeeEnterpriseAccess | null | undefined,
): Promise<ListedBot[]> {
  const ownBots = EMPLOYEE_OPEN_WORKSPACE ? await repos.listBots(actor) : [];
  const grantedMeta = await listEmployeeGrantedBotsMeta(deps.prisma, actor, enterprise);
  if (grantedMeta.length === 0) return ownBots;
  const grantedSet = new Set(grantedMeta.map((bot) => bot.id));
  const spaceIds = [...new Set(grantedMeta.map((bot) => bot.spaceId))];
  const perSpace = await Promise.all(
    spaceIds.map((spaceId) => {
      const targetActor = spaceId !== actor.spaceId ? { ...actor, spaceId } : actor;
      return runAsTenant(targetActor, () => repos.listBots(targetActor));
    }),
  );
  const byId = new Map<string, ListedBot>();
  for (const list of perSpace) {
    for (const bot of list) {
      if (grantedSet.has(bot.id)) {
        byId.set(bot.id, redactListedBotForEmployee(bot));
      }
    }
  }
  const merged = new Map<string, ListedBot>();
  for (const bot of ownBots) merged.set(bot.id, bot);
  for (const meta of grantedMeta) {
    const found = byId.get(meta.id);
    if (found && !merged.has(found.id)) merged.set(found.id, found);
  }
  return [...merged.values()];
}

export async function getEmployeeGrantedBotView(
  deps: Pick<RouterDeps, "prisma" | "meetings">,
  repos: Pick<BotRosterRepos, "getBotView">,
  actor: Actor,
  enterprise: EmployeeEnterpriseAccess | null | undefined,
  botId: string,
): Promise<Bot & { meetingsEnabled: boolean | undefined }> {
  const { spaceId } = await resolveEmployeeBotAccess(deps.prisma, actor, enterprise, botId);
  const targetActor = spaceId !== actor.spaceId ? { ...actor, spaceId } : actor;
  const found = await runAsTenant(targetActor, () => repos.getBotView(targetActor, botId));
  const isOwnSpaceBot = EMPLOYEE_OPEN_WORKSPACE && spaceId === actor.spaceId;
  return {
    ...(isOwnSpaceBot ? found : redactBotViewForEmployee(found)),
    meetingsEnabled: await deps.meetings?.visible(targetActor, found.id),
  };
}

export async function filterEmployeeGroups<T extends { members: ReadonlyArray<{ botId: string }> }>(
  prisma: PrismaClient,
  actor: Actor,
  enterprise: EmployeeEnterpriseAccess | null | undefined,
  groups: ReadonlyArray<T>,
): Promise<T[]> {
  const granted = new Set(await listEmployeeGrantedBotIds(prisma, actor, enterprise));
  return groups.filter((group) => group.members.every((member) => granted.has(member.botId)));
}

export async function assertEmployeeGroupAccess(
  prisma: PrismaClient,
  actor: Actor,
  enterprise: EmployeeEnterpriseAccess | null | undefined,
  members: ReadonlyArray<{ bot: { id: string } | null }>,
): Promise<void> {
  const granted = new Set(await listEmployeeGrantedBotIds(prisma, actor, enterprise));
  if (members.some((member) => !member.bot || !granted.has(member.bot.id))) {
    assertNotEmployee(enterprise, "You do not have access to this group.");
  }
}
