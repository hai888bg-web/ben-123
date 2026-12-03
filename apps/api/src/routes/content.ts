import { planLimitsReader, readMemberPlanLimits, resolveBotWorkspacePath } from "@rakazo/adapters";
import type { Actor, ExportManifest, UsageRecord } from "@rakazo/contracts";
import { attachmentMaxBytes, resolveBotAvatarSet } from "@rakazo/contracts";
import { AttachmentValidationError, ClientError } from "@rakazo/core";
import { IsolationError, LISTED_ARTIFACT, parseComputerMode, runAsTenant } from "@rakazo/db";
import { requireIdentityConfirmation } from "../auth/identity-confirmation.js";
import { MEDIA_OPERATION_KINDS, readUsageBreakdown } from "../billing/usage-breakdown.js";
import {
  createOwnedArtifact,
  deleteArtifactFamily,
  getOwnedArtifact,
  getSpaceArtifact,
  getSpaceArtifactById,
  listArtifactVersions,
  listSpaceArtifacts,
} from "../content/artifacts.js";
import { querySpaceSearch } from "../content/search.js";
import { listSpaceRuns } from "../threads/runs.js";
import { loadAllMessages } from "../threads/thread-message-pages.js";
import {
  assertNotEmployee,
  isEmployeeRoleContext,
  listEmployeeGrantedBotIds,
  resolveEmployeeBotAccess,
} from "../threads/thread-target.js";
import type { RouterContext } from "./context.js";

const EXPORT_MESSAGE_PAGE_SIZE = 500;

export function contentRoutes(ctx: RouterContext) {
  const { deps, repos, favicons, groupRepos, authed, refreshExpiredCredential } = ctx;
  const resolveBotActor = async (
    actor: Actor,
    enterprise: Parameters<typeof assertNotEmployee>[0],
    botId: string,
  ) => {
    if (!isEmployeeRoleContext(enterprise)) return actor;
    const { spaceId } = await resolveEmployeeBotAccess(deps.prisma, actor, enterprise, botId);
    return spaceId !== actor.spaceId ? { ...actor, spaceId } : actor;
  };
  return {
    artifacts: {
      list: authed.artifacts.list.handler(async ({ context, input }) => {
        const targetActor = await resolveBotActor(context.actor, context.enterprise, input.botId);
        const runAction = async () => {
          await repos.getBot(targetActor, input.botId);
          const rows = await deps.prisma.artifact.findMany({
            where: {
              botId: input.botId,
              groupId: null,
              spaceId: targetActor.spaceId,
              ...LISTED_ARTIFACT,
            },
          });
          return rows.map((row) => ({
            id: row.id,
            botId: row.botId,
            groupId: row.groupId,
            runId: row.runId,
            name: row.name,
            description: row.description,
            mimeType: row.mimeType,
            size: row.size,
            version: row.version,
            createdAt: row.createdAt.toISOString(),
          }));
        };
        return targetActor.spaceId !== context.actor.spaceId
          ? runAsTenant(targetActor, runAction)
          : runAction();
      }),
      listSpace: authed.artifacts.listSpace.handler(async ({ context, input }) => {
        if (input.botId) {
          const targetActor = await resolveBotActor(context.actor, context.enterprise, input.botId);
          const runAction = async () => {
            await repos.getBot(targetActor, input.botId!);
            return listSpaceArtifacts(deps, targetActor, input);
          };
          return targetActor.spaceId !== context.actor.spaceId
            ? runAsTenant(targetActor, runAction)
            : runAction();
        }
        const result = await listSpaceArtifacts(deps, context.actor, input);
        if (!isEmployeeRoleContext(context.enterprise)) return result;
        const granted = new Set(
          await listEmployeeGrantedBotIds(deps.prisma, context.actor, context.enterprise),
        );
        return {
          ...result,
          items: result.items.filter((item) => item.botId !== null && granted.has(item.botId)),
        };
      }),
      listVersions: authed.artifacts.listVersions.handler(async ({ context, input }) => {
        return listArtifactVersions(deps, context.actor, input);
      }),
      create: authed.artifacts.create.handler(async ({ context, input }) => {
        const targetActor = input.botId
          ? await resolveBotActor(context.actor, context.enterprise, input.botId)
          : context.actor;
        const runAction = async () => {
          const botId = input.botId
            ? (await repos.getBot(targetActor, input.botId)).id
            : (await groupRepos.getGroupTarget(targetActor, input.groupId!)).members[0]?.bot.id;
          if (!botId) throw new IsolationError();
          try {
            return await createOwnedArtifact(
              { ...deps, maxUploadSizeBytes: attachmentMaxBytes(deps.env) },
              targetActor,
              { ...input, botId },
            );
          } catch (error) {
            if (error instanceof AttachmentValidationError) {
              throw new ClientError("BAD_REQUEST", error.message);
            }
            throw error;
          }
        };
        return targetActor.spaceId !== context.actor.spaceId
          ? runAsTenant(targetActor, runAction)
          : runAction();
      }),
      get: authed.artifacts.get.handler(async ({ context, input }) => {
        if (input.groupId) {
          const group = await groupRepos.getGroupTarget(context.actor, input.groupId);
          const contextBotId = group.members[0]?.bot.id;
          if (!contextBotId) throw new IsolationError();
          return getSpaceArtifact(deps, context.actor, {
            artifactId: input.artifactId,
            groupId: input.groupId,
            contextBotId,
          });
        }
        const targetActor = await resolveBotActor(context.actor, context.enterprise, input.botId!);
        const runAction = async () => {
          await repos.getBot(targetActor, input.botId!);
          try {
            return await getOwnedArtifact(deps, targetActor, {
              botId: input.botId!,
              artifactId: input.artifactId,
            });
          } catch (error) {
            if (error instanceof IsolationError) throw error;
            throw error;
          }
        };
        return targetActor.spaceId !== context.actor.spaceId
          ? runAsTenant(targetActor, runAction)
          : runAction();
      }),
      getById: authed.artifacts.getById.handler(async ({ context, input }) => {
        return getSpaceArtifactById(deps, context.actor, input);
      }),
      remove: authed.artifacts.remove.handler(async ({ context, input }) => {
        return deleteArtifactFamily(deps, context.actor, { familyId: input.artifactId });
      }),
    },
    usage: {
      list: authed.usage.list.handler(async ({ context }) => {
        const rows = await deps.prisma.usageRecord.findMany({
          where: {
            spaceId: context.actor.spaceId,
            userId: context.actor.userId,
            fundingSource: "customer",
          },
          orderBy: { createdAt: "desc" },
          take: 100,
        });
        return rows.map((row) => ({
          id: row.id,
          botId: row.botId,
          runId: row.runId,
          provider: row.provider,
          model: row.model,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          cacheReadTokens: row.cacheReadTokens,
          cacheWriteTokens: row.cacheWriteTokens,
          cacheWrite1hTokens: row.cacheWrite1hTokens,
          reasoningTokens: row.reasoningTokens,
          totalTokens: row.totalTokens,
          costUsd: row.costUsd,
          costSource: row.costSource,
          pricingVersion: row.pricingVersion,
          usageSource: row.usageSource,
          callId: row.callId,
          operationId: row.operationId,
          operationKind: row.operationKind as UsageRecord["operationKind"],
          parentRunId: row.parentRunId,
          agentId: row.agentId,
          createdAt: row.createdAt.toISOString(),
        }));
      }),
      limits: authed.usage.limits.handler(({ context }) =>
        readMemberPlanLimits(
          deps.prisma,
          deps.secrets,
          context.actor.userId,
          deps.planLimits ?? planLimitsReader,
          (secretId, provider) => refreshExpiredCredential(context.actor, secretId, provider),
        ),
      ),
      summary: authed.usage.summary.handler(async ({ context }) => {
        const where = {
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          fundingSource: "customer",
        };
        const sums = {
          inputTokens: true,
          outputTokens: true,
          totalTokens: true,
          costUsd: true,
        } as const;
        const counts = { _all: true, ...sums } as const;
        const [result, modelGroups, runGroups, mediaGroups] = await Promise.all([
          deps.prisma.usageRecord.aggregate({ where, _sum: sums, _count: counts }),
          deps.prisma.usageRecord.groupBy({
            by: ["provider", "model"],
            where,
            _sum: sums,
            _count: counts,
          }),
          deps.prisma.usageRecord.groupBy({ by: ["runId", "parentRunId"], where }),
          deps.prisma.usageRecord.groupBy({
            by: ["provider", "model"],
            where: { ...where, operationKind: { in: MEDIA_OPERATION_KINDS } },
            _count: { _all: true, costUsd: true },
          }),
        ]);
        // Media counts no tokens, and one without a known cost leaves the cost total to the others.
        const mediaCalls = (group?: { provider: string; model: string }) =>
          mediaGroups
            .filter(
              (row) => !group || (row.provider === group.provider && row.model === group.model),
            )
            .reduce(
              (total, row) => ({
                all: total.all + row._count._all,
                unpriced: total.unpriced + row._count._all - row._count.costUsd,
              }),
              { all: 0, unpriced: 0 },
            );
        const runs = new Set(runGroups.map((row) => row.parentRunId ?? row.runId).filter(Boolean))
          .size;
        // A total that skips rows without a count would understate spend, so it reads as unknown.
        const completeSums = (
          group: {
            _sum: Record<keyof typeof sums, number | null>;
            _count: Record<keyof typeof counts, number>;
          },
          media: { all: number; unpriced: number },
        ) => {
          // A measured field with nothing in it is a group of media only, which has no such figure.
          const complete = (field: keyof typeof sums) =>
            group._count[field] + (field === "costUsd" ? media.unpriced : media.all) ===
            group._count._all
              ? (group._sum[field] ?? (group._count._all ? null : 0))
              : null;
          return {
            inputTokens: complete("inputTokens"),
            outputTokens: complete("outputTokens"),
            totalTokens: complete("totalTokens"),
            costUsd: complete("costUsd"),
            modelCalls: group._count._all,
          };
        };
        return {
          ...completeSums(result, mediaCalls()),
          runs,
          models: modelGroups
            .map((group) => ({
              provider: group.provider,
              model: group.model,
              ...completeSums(group, mediaCalls(group)),
            }))
            .sort(
              (a, b) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0) || b.modelCalls - a.modelCalls,
            ),
        };
      }),
      breakdown: authed.usage.breakdown.handler(({ context, input }) =>
        readUsageBreakdown(deps.prisma, context.actor, input),
      ),
    },
    export: {
      bot: authed.export.bot.handler(async ({ context, input }) => {
        assertNotEmployee(context.enterprise);
        const bot = await repos.getBot(context.actor, input.botId);
        if (!bot.thread || !bot.computer) throw new IsolationError();
        const homeKey = bot.computer.homeKey;
        const computerMode = parseComputerMode(bot.computer.scope);
        const exportContext = {
          operationId: "export",
          traceId: "export",
          spaceId: context.actor.spaceId,
          userId: context.actor.userId,
          signal: new AbortController().signal,
        };
        const [memory, routines, files, history] = await Promise.all([
          deps.prisma.memoryDocument.findMany({
            where: { botId: input.botId, spaceId: context.actor.spaceId },
          }),
          deps.prisma.routine.findMany({
            where: { botId: input.botId, spaceId: context.actor.spaceId },
          }),
          (async () => {
            const exported: ExportManifest["files"] = [];
            const directory = resolveBotWorkspacePath(computerMode, bot.id, "");
            // Root dotfiles contain computer state rather than portable bot files.
            for await (const file of deps.home.exportHome(homeKey, exportContext, {
              directory,
              skipHidden: true,
            })) {
              exported.push(exportFile(file.path, file.content));
            }
            return exported;
          })(),
          loadAllMessages(deps.prisma, bot.thread.id, EXPORT_MESSAGE_PAGE_SIZE),
        ]);
        return {
          version: 1 as const,
          exportedAt: new Date().toISOString(),
          bot: {
            name: bot.name,
            description: bot.description,
            instructions: bot.instructions,
            color: bot.color,
            avatarSet: resolveBotAvatarSet(bot.avatarSet),
          },
          memory: memory.map((m) => ({ path: m.path, content: m.content })),
          routines: routines.map((r) => ({
            name: r.name,
            prompt: r.prompt,
            crons: r.crons,
            timezone: r.timezone,
          })),
          files,
          history,
        };
      }),
      accountToken: authed.export.accountToken.handler(async ({ context }) => {
        assertNotEmployee(context.enterprise);
        await requireIdentityConfirmation(deps.auth, context);
        return { token: await deps.auth.issueAccountExportToken(context.actor.userId) };
      }),
    },
    search: {
      query: authed.search.query.handler(async ({ context, input }) => {
        const hits = await querySpaceSearch(deps.prisma, context.actor, input.q, context.signal);
        if (!isEmployeeRoleContext(context.enterprise)) return { hits };
        const granted = new Set(
          await listEmployeeGrantedBotIds(deps.prisma, context.actor, context.enterprise),
        );
        return {
          hits: hits.filter(
            (hit) =>
              hit.kind !== "routine" &&
              hit.botId !== undefined &&
              hit.botId !== null &&
              granted.has(hit.botId),
          ),
        };
      }),
    },
    links: {
      favicon: authed.links.favicon.handler(async ({ input }) => favicons.favicon(input.origin)),
    },
    runs: {
      list: authed.runs.list.handler(async ({ context, input }) => {
        const runs = await listSpaceRuns(deps.prisma, context.actor, input.filter, input.status);
        if (!isEmployeeRoleContext(context.enterprise)) return { runs };
        const granted = new Set(
          await listEmployeeGrantedBotIds(deps.prisma, context.actor, context.enterprise),
        );
        return { runs: runs.filter((run) => granted.has(run.botId)) };
      }),
    },
  };
}

/** Valid UTF-8 stays readable text; anything else is base64 so the bytes survive the JSON. */
function exportFile(path: string, content: Uint8Array): ExportManifest["files"][number] {
  try {
    return {
      path,
      content: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content),
    };
  } catch {
    return { path, content: Buffer.from(content).toString("base64"), encoding: "base64" };
  }
}
