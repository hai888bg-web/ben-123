import { ORPCError } from "@orpc/server";
import { createAdapterContext, runJobKey } from "@rakazo/adapter-kit";
import {
  claimNativeCalendar,
  finishNativeCalendar,
  getActiveTeachingSession,
  hasProtectedRoutineStep,
  nativeCalendarDeviceDigest,
  pendingNativeCalendar,
  settleCallRequest,
  wakeRun,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import {
  CALL_CLIENT_NONCE_PREFIX,
  ClientError,
  callClientNonce,
  expandSkillReferencesInPrompt,
  QUEUE_HOLDING_RUN_STATUSES,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  AnswerTooLongError,
  answerToolQuestion,
  appendEventInTransaction,
  createExternalConversationRepos,
  createThreadMessageInTransaction,
  IsolationError,
  isUniqueViolation,
  loadMessageAuthor,
  lockSpaceGroup,
  runAsTenant,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  touchGroupUpdatedAt,
  withTransactionRetry,
} from "@rakazo/db";
import { HANG_UP_PROMPT } from "../bots/hidden-turns.prompt.js";
import { assertTeachingSendAllowed } from "../bots/taught-skills.js";
import { assertEmployeeWithinQuota } from "../enterprise/token-quota-guard.js";
import {
  createRoutineTestRun,
  routineTestRunNonce,
  routineTestTarget,
} from "../routines/routines.js";
import { purgeClearedThreadMemory } from "../threads/thread-memory.js";
import {
  createThreadRunClassifier,
  loadMessagePage,
  shouldForwardBackgroundThreadEvent,
  shouldForwardPeerThreadEvent,
} from "../threads/thread-message-pages.js";
import { reactToThreadMessage } from "../threads/thread-reactions.js";
import {
  markThreadRead,
  markThreadUnreadFrom,
  setThreadSnooze,
  setThreadUnreadState,
} from "../threads/thread-read-state.js";
import { retryThreadRun } from "../threads/thread-retry.js";
import type { UserSendInput } from "../threads/thread-send.js";
import { sendAsUser } from "../threads/thread-send.js";
import { threadSnapshot } from "../threads/thread-snapshot.js";
import { stopThreadRuns } from "../threads/thread-stop.js";
import { takeoverReleaser } from "../threads/thread-takeover.js";
import type { EmployeeEnterpriseAccess, ThreadTarget } from "../threads/thread-target.js";
import {
  assertNotEmployee,
  isEmployeeRoleContext,
  resolveEmployeeBotAccess,
  resolveThreadTarget,
  threadHead,
} from "../threads/thread-target.js";
import type { RouterContext } from "./context.js";
import {
  botsRunOwnModels,
  HEARTBEAT,
  modelSetup,
  THREAD_MESSAGE_PAGE_SIZE,
  withHeartbeats,
} from "./shared.js";

/** Deterministic nonce for a call's marker message. The unique (threadId, clientNonce)
 * index makes it the hang-up idempotency key, and the "call:" prefix lets clients derive
 * the marker's callId. User turns carry a uuid suffix, so they never collide. */
export function callMarkerClientNonce(callId: string): string {
  return `${CALL_CLIENT_NONCE_PREFIX}${callId}:marker`;
}

/** A send with routines that already has runs saved under its nonce. */
class SavedSubmission extends Error {}

function calendarDevice(
  { actor, nativeSessionId }: { actor: Actor; nativeSessionId?: string },
  key: string,
) {
  return nativeSessionId
    ? {
        spaceId: actor.spaceId,
        userId: actor.userId,
        sessionId: nativeSessionId,
        deviceDigest: nativeCalendarDeviceDigest(key),
      }
    : undefined;
}

async function* scopeGeneratorToTenant<T>(
  tenant: Actor,
  stream: AsyncGenerator<T>,
): AsyncGenerator<T> {
  try {
    while (true) {
      const next = await runAsTenant(tenant, () => stream.next());
      if (next.done) return next.value;
      yield next.value;
    }
  } finally {
    await runAsTenant(tenant, () => stream.return(undefined));
  }
}

export function threadsRoutes(ctx: RouterContext) {
  const { deps, authed, callsEnabled, codexCatalog, repos, agentSkills } = ctx;
  /** The bot a reaction can wake: the thread's bot, or in a group the bot that wrote the message. */
  const reactedBotId = async (target: ThreadTarget, messageId: string) =>
    target.kind === "bot"
      ? target.botId
      : ((
          await deps.prisma.message.findFirst({
            where: { id: messageId, threadId: target.threadId },
            select: { botId: true },
          })
        )?.botId ?? target.memberBotIds[0]!);
  const send = (
    actor: Actor,
    input: UserSendInput,
    startRoutines?: Parameters<typeof sendAsUser>[3],
    nativeSessionId?: string,
  ) => sendAsUser({ ...deps, codexCatalog }, actor, input, startRoutines, nativeSessionId);
  const withTarget = async <T>(
    context: { actor: Actor; enterprise?: EmployeeEnterpriseAccess },
    input: { botId?: string; groupId?: string },
    fn: (target: ThreadTarget, targetActor: Actor) => Promise<T>,
    options: { includeArchived?: boolean } = {},
  ): Promise<T> => {
    const target = await resolveThreadTarget(deps.prisma, context.actor, input, {
      ...options,
      enterprise: context.enterprise,
    });
    const targetActor =
      target.kind === "bot" && target.bot?.spaceId && target.bot.spaceId !== context.actor.spaceId
        ? { ...context.actor, spaceId: target.bot.spaceId }
        : context.actor;
    if (targetActor.spaceId !== context.actor.spaceId) {
      return runAsTenant(targetActor, () => fn(target, targetActor));
    }
    return fn(target, targetActor);
  };
  return {
    threads: {
      head: authed.threads.head.handler(({ context, input }) =>
        withTarget(context, input, (target) => threadHead(deps.prisma, target)),
      ),
      get: authed.threads.get.handler(({ context, input }) =>
        withTarget(
          context,
          input,
          (target, targetActor) => threadSnapshot(deps, target, targetActor.userId),
          { includeArchived: true },
        ),
      ),
      messages: authed.threads.messages.handler(({ context, input }) =>
        withTarget(
          context,
          input,
          (target) =>
            loadMessagePage(
              deps.prisma,
              target.threadId,
              input.before,
              THREAD_MESSAGE_PAGE_SIZE,
              input.around,
              input.includePeerRuns,
              input.includePeerReceipts,
            ),
          { includeArchived: true },
        ),
      ),
      subscribe: authed.threads.subscribe.handler(async function* ({ context, input }) {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input, {
          enterprise: context.enterprise,
        });
        const targetActor =
          target.kind === "bot" &&
          target.bot?.spaceId &&
          target.bot.spaceId !== context.actor.spaceId
            ? { ...context.actor, spaceId: target.bot.spaceId }
            : context.actor;
        const crossSpace = targetActor.spaceId !== context.actor.spaceId;
        const classifyRun = createThreadRunClassifier(deps.prisma);
        // Filter before the event becomes a frame. A dropped peer or background event still
        // re-checks the session, and it must not restart the silence window.
        const events = withHeartbeats(
          context,
          (signal) => {
            const stream = deps.events.follow(target.threadId, input.cursor, signal);
            return crossSpace ? scopeGeneratorToTenant(targetActor, stream) : stream;
          },
          async (event) => {
            const check = async () => {
              switch (await classifyRun(event.runId)) {
                case "peer":
                  return shouldForwardPeerThreadEvent(event);
                case "background":
                  return shouldForwardBackgroundThreadEvent(event);
                case "ordinary":
                  return true;
              }
            };
            return crossSpace ? runAsTenant(targetActor, check) : check();
          },
        );
        for await (const event of events) {
          if (event === HEARTBEAT) {
            yield {
              id: "heartbeat",
              spaceId: targetActor.spaceId,
              threadId: target.threadId,
              // A bot thread's id is not the bot. Groups have no single bot, so the thread id stands in.
              botId: target.kind === "bot" ? target.botId : target.threadId,
              seq: 0,
              type: "heartbeat",
              createdAt: new Date().toISOString(),
              payload: {},
            };
            continue;
          }
          yield event;
        }
      }),
      send: authed.threads.send.handler(async ({ context, input }) => {
        // TOKEN QUOTA GUARD (Hard Stop): Chặn gọi AI nếu nhân viên đã chạm hạn mức Token/USD trong ngày.
        await assertEmployeeWithinQuota(deps.prisma, {
          userId: context.actor.userId,
          source: "api_gateway",
          botId: "botId" in input ? input.botId : undefined,
        });
        if (isEmployeeRoleContext(context.enterprise) && "botId" in input && input.botId) {
          const { spaceId } = await resolveEmployeeBotAccess(
            deps.prisma,
            context.actor,
            context.enterprise,
            input.botId,
          );
          if (spaceId !== context.actor.spaceId) {
            const targetActor = { ...context.actor, spaceId };
            return runAsTenant(targetActor, () =>
              send(targetActor, input, undefined, context.nativeSessionId),
            );
          }
        }
        return send(context.actor, input, undefined, context.nativeSessionId);
      }),
      nativeCalendarPending: authed.threads.nativeCalendarPending.handler(({ context, input }) => {
        const device = calendarDevice(context, input.deviceKey);
        return device ? pendingNativeCalendar(deps.prisma, device, input.botId) : [];
      }),
      nativeCalendarClaim: authed.threads.nativeCalendarClaim.handler(({ context, input }) => {
        const device = calendarDevice(context, input.deviceKey);
        return device ? claimNativeCalendar(deps.prisma, device, input) : null;
      }),
      nativeCalendarResult: authed.threads.nativeCalendarResult.handler(
        async ({ context, input }) => {
          const device = calendarDevice(context, input.deviceKey);
          return {
            accepted: device
              ? await finishNativeCalendar(deps, device, input, input.response)
              : false,
          };
        },
      ),
      sendWithRoutines: authed.threads.sendWithRoutines.handler(async ({ context, input }) => {
        const employee = isEmployeeRoleContext(context.enterprise);
        let actor = context.actor;
        if (employee && "botId" in input && input.botId) {
          const { spaceId } = await resolveEmployeeBotAccess(
            deps.prisma,
            context.actor,
            context.enterprise,
            input.botId,
          );
          if (spaceId !== actor.spaceId) {
            actor = { ...actor, spaceId };
          }
        }
        const runAction = async () => {
          // TOKEN QUOTA GUARD (Hard Stop): Áp dụng cả khi chạy Automation/Routine.
          await assertEmployeeWithinQuota(deps.prisma, {
            userId: actor.userId,
            source: "api_gateway",
            botId: "botId" in input ? input.botId : undefined,
          });
          // The same checks as routines/testRun, all before anything is written.
          const targets = await Promise.all(
            [...new Set(input.routineIds)].map((routineId) =>
              routineTestTarget(deps.prisma, repos, actor, routineId),
            ),
          );
          if (employee) {
            for (const target of targets) {
              await resolveEmployeeBotAccess(
                deps.prisma,
                context.actor,
                context.enterprise,
                target.routine.botId,
              );
            }
          }
          // Employees never expand @skill bodies into persisted Task / Message rows.
          const restrictSkills = employee || context.enterprise.isEmployee;
          const skillRecords = restrictSkills ? [] : await agentSkills.listWithContent(actor);
          const routines = targets.map((target) => ({
            target,
            prompt:
              restrictSkills || hasProtectedRoutineStep(target.routine.prompt)
                ? target.routine.prompt
                : expandSkillReferencesInPrompt(target.routine.prompt, skillRecords),
            nonce: routineTestRunNonce(
              actor,
              `routine-mention:${input.clientNonce}:${target.routine.id}`,
            ),
          }));
          const nonces = routines.map((routine) => routine.nonce);
          const savedRuns = (db: Pick<Prisma.TransactionClient, "run">) =>
            db.run.findMany({
              where: { spaceId: actor.spaceId, userId: actor.userId, clientNonce: { in: nonces } },
              orderBy: [{ createdAt: "asc" }, { id: "asc" }],
              select: { id: true },
            });
          const startRoutines = async (tx: Prisma.TransactionClient) => {
            // Any saved run means this submission was accepted; it is replayed, never extended. A
            // run another request commits after this lookup fails the insert below the same way.
            if ((await savedRuns(tx)).length) throw new SavedSubmission();
            const runs = [];
            for (const routine of routines) {
              runs.push(
                await createRoutineTestRun(
                  tx,
                  actor,
                  routine.target,
                  routine.prompt,
                  routine.nonce,
                ),
              );
            }
            return runs;
          };
          let sent: Awaited<ReturnType<typeof send>> | undefined;
          try {
            if (input.text?.trim() || input.artifactIds?.length) {
              // A saved message for this nonce is replayed before any of this runs.
              sent = await send(actor, input, startRoutines, context.nativeSessionId);
            } else {
              // Only the routines: they all commit or none does.
              const started = await withTransactionRetry(() =>
                deps.prisma.$transaction(startRoutines),
              );
              for (const run of started) {
                await wakeRun(deps.jobs, run.id);
              }
            }
          } catch (error) {
            // A concurrent retry that saved the same runs first wins on the unique key.
            const replay =
              error instanceof SavedSubmission ||
              (isUniqueViolation(error) && (await savedRuns(deps.prisma)).length > 0);
            if (!replay) throw error;
          }
          return {
            routineRunIds: (await savedRuns(deps.prisma)).map((run) => run.id),
            send: sent,
          };
        };
        return actor.spaceId !== context.actor.spaceId
          ? runAsTenant(actor, runAction)
          : runAction();
      }),
      react: authed.threads.react.handler(({ context, input }) =>
        withTarget(context, input, async (target, targetActor) => {
          // Without a model or while teaching, the reaction is still saved; it just starts no turn.
          const mayStartTurn =
            (!(await modelSetup(deps, targetActor)).needsModel ||
              (await botsRunOwnModels(deps, targetActor, [
                await reactedBotId(target, input.messageId),
              ]))) &&
            (target.kind !== "bot" ||
              !(await getActiveTeachingSession(deps.prisma, targetActor.spaceId, target.botId)));
          const result = await reactToThreadMessage(
            deps,
            targetActor,
            target,
            { ...input, mayStartTurn },
            takeoverReleaser(deps, targetActor, target),
          );
          if (result.eventSeq != null) {
            await deps.events.notify(target.threadId, result.eventSeq);
          }
          return { ok: true as const, runIds: result.runIds };
        }),
      ),
      stop: authed.threads.stop.handler(({ context, input }) =>
        withTarget(context, input, async (target, targetActor) => {
          await stopThreadRuns(deps, targetActor, target);
          return { ok: true as const };
        }),
      ),
      retry: authed.threads.retry.handler(({ context, input }) =>
        withTarget(context, input, (target, targetActor) =>
          retryThreadRun(deps, targetActor, target, input.runId),
        ),
      ),
      stopHelper: authed.threads.stopHelper.handler(({ context, input }) =>
        withTarget(context, input, async (target, targetActor) => {
          await stopThreadRuns(deps, targetActor, target, input.messageId);
          return { ok: true as const };
        }),
      ),
      clear: authed.threads.clear.handler(({ context, input }) =>
        withTarget(context, input, async (target, targetActor) => {
          const contextBotId = target.kind === "bot" ? target.botId : target.memberBotIds[0];
          if (!contextBotId) throw new IsolationError();
          const { cancelledRunIds, historyCompactionGeneration, removedStorageKeys } =
            await deps.events.clearThread({
              spaceId: targetActor.spaceId,
              threadId: target.threadId,
              botId: contextBotId,
              ...(target.kind === "group" ? { groupId: target.groupId } : {}),
            });
          await Promise.all(
            cancelledRunIds.map((runId) =>
              deps.jobs.cancel(runJobKey(runId)).catch(() => undefined),
            ),
          );
          const removal = createAdapterContext(
            targetActor,
            contextBotId,
            `thread-clear:${target.threadId}`,
          );
          await Promise.all(
            removedStorageKeys.map((storageKey) =>
              deps.artifacts.remove(storageKey, removal).catch(() => undefined),
            ),
          );
          await purgeClearedThreadMemory(deps, targetActor, target, historyCompactionGeneration);
          return { ok: true as const };
        }),
      ),
      followUp: authed.threads.followUp.handler(({ context, input }) =>
        withTarget(context, input, async (target, targetActor) => {
          if (target.kind === "bot") {
            await assertTeachingSendAllowed(deps.prisma, targetActor.spaceId, target.botId);
            const sent = await deps.events.sendUserMessage({
              spaceId: targetActor.spaceId,
              threadId: target.threadId,
              botId: target.botId,
              userId: targetActor.userId,
              authorUserId: targetActor.userId,
              blocks: [{ kind: "text", text: input.text }],
              prompt: input.text,
              trigger: "follow_up",
              clientNonce: input.clientNonce,
            });
            if (sent.taskId && sent.runId) {
              await wakeRun(deps.jobs, sent.runId);
            }
            return { ok: true as const };
          }
          const committed = await deps.prisma.$transaction(async (tx) => {
            if (input.clientNonce) {
              const existing = await tx.message.findUnique({
                where: {
                  threadId_clientNonce: {
                    threadId: target.threadId,
                    clientNonce: input.clientNonce,
                  },
                },
              });
              if (existing) return null;
            }
            await lockSpaceGroup(tx, targetActor, target.groupId);
            const group = await tx.chatGroup.findFirst({
              where: {
                id: target.groupId,
                archivedAt: null,
                thread: { id: target.threadId },
              },
              include: { members: { orderBy: [{ createdAt: "asc" }, { botId: "asc" }] } },
            });
            const botId = group?.members[0]?.botId;
            if (!botId) throw new IsolationError();
            const blocks = [{ kind: "text" as const, text: input.text }];
            const message = await createThreadMessageInTransaction(tx, {
              threadId: target.threadId,
              role: "user",
              authorUserId: targetActor.userId,
              blocks,
              clientNonce: input.clientNonce,
            });
            const author = await loadMessageAuthor(tx, targetActor.userId);
            const active = await tx.run.findFirst({
              where: {
                threadId: target.threadId,
                botId,
                status: { in: [...QUEUE_HOLDING_RUN_STATUSES] },
              },
              select: { id: true, userId: true },
            });
            let run: { id: string } | null = null;
            // Another person's message waits for a run of its own, which acts with their
            // accounts, rather than joining the one under way.
            const ownRunId = active?.userId === targetActor.userId ? active.id : null;
            if (!active) {
              const task = await tx.task.create({
                data: {
                  spaceId: targetActor.spaceId,
                  botId,
                  threadId: target.threadId,
                  userId: targetActor.userId,
                  prompt: input.text,
                  status: "queued",
                },
              });
              run = await tx.run.create({
                data: {
                  spaceId: targetActor.spaceId,
                  botId,
                  threadId: target.threadId,
                  taskId: task.id,
                  userId: targetActor.userId,
                  status: "queued",
                  trigger: "follow_up",
                  sourceMessageId: message.id,
                },
                select: { id: true },
              });
              await tx.message.update({ where: { id: message.id }, data: { runId: run.id } });
            } else {
              await tx.steeringMessage.create({
                data: {
                  messageId: message.id,
                  botId,
                  userId: targetActor.userId,
                  runId: ownRunId,
                },
              });
              if (ownRunId) {
                await tx.message.update({ where: { id: message.id }, data: { runId: ownRunId } });
              }
            }
            const event = await appendEventInTransaction(tx, {
              spaceId: targetActor.spaceId,
              threadId: target.threadId,
              botId,
              type: "thread.message.created",
              runId: run?.id ?? ownRunId ?? undefined,
              payload: { messageId: message.id, role: "user", blocks, author },
            });
            await touchGroupUpdatedAt(tx, target.groupId);
            return { runId: run?.id, eventSeq: event.seq, message };
          }, THREAD_LOCK_TRANSACTION_OPTIONS);
          if (committed) {
            deps.analytics?.capture(
              targetActor.userId,
              { name: "message_sent", trigger: "follow_up" },
              { id: committed.message.id, at: committed.message.createdAt },
            );
            await deps.events.notify(target.threadId, committed.eventSeq);
            if (committed.runId) {
              await wakeRun(deps.jobs, committed.runId);
            }
          }
          return { ok: true as const };
        }),
      ),
      answerCall: callsEnabled.threads.answerCall.handler(({ context, input }) =>
        withTarget(context, input, async (target) => {
          if (target.kind !== "bot") throw new IsolationError();
          const answered = await settleCallRequest(deps, {
            threadId: target.threadId,
            callId: input.callId,
            from: ["ringing"],
            status: "answered",
          });
          if (answered?.status !== "answered")
            throw new ORPCError("CONFLICT", { message: "This call is no longer ringing." });
          return { opening: answered.opening, reason: answered.reason };
        }),
      ),
      declineCall: callsEnabled.threads.declineCall.handler(({ context, input }) =>
        withTarget(context, input, async (target) => {
          if (target.kind !== "bot") throw new IsolationError();
          const declined = await settleCallRequest(deps, {
            threadId: target.threadId,
            callId: input.callId,
            from: ["ringing"],
            status: input.outcome,
          });
          if (declined?.status !== input.outcome)
            throw new ORPCError("CONFLICT", { message: "This call is no longer ringing." });
          return { ok: true as const };
        }),
      ),
      endCall: callsEnabled.threads.endCall.handler(({ context, input }) =>
        withTarget(context, input, async (target, targetActor) => {
          if (target.kind !== "bot") throw new IsolationError();
          await assertTeachingSendAllowed(deps.prisma, targetActor.spaceId, target.botId);
          const { botId, threadId } = target;
          // The bot's own call: its card keeps how long the user stayed on.
          await settleCallRequest(deps, {
            threadId,
            callId: input.callId,
            from: ["answered"],
            ...(input.durationSeconds === undefined
              ? {}
              : { durationSeconds: input.durationSeconds }),
          });
          const blocks = [
            {
              kind: "voice_call" as const,
              callId: input.callId,
              title: "",
              farewell: "",
              ...(input.durationSeconds === undefined
                ? {}
                : { durationSeconds: input.durationSeconds }),
            },
          ];
          const committed = await deps.prisma
            .$transaction(async (tx) => {
              // A late provider hang-up is harmless when the call never produced a
              // user utterance; do not create a phantom marker or follow-up run.
              const userUtterance = await tx.message.findFirst({
                where: {
                  threadId,
                  role: "user",
                  clientNonce: { startsWith: `${CALL_CLIENT_NONCE_PREFIX}${input.callId}:` },
                },
                select: { id: true },
              });
              if (!userUtterance) return null;
              // The marker's deterministic nonce is the idempotency key: the unique
              // (threadId, clientNonce) index rejects a second hang-up, concurrent or not.
              const message = await createThreadMessageInTransaction(tx, {
                threadId,
                role: "bot",
                botId,
                blocks,
                clientNonce: callMarkerClientNonce(input.callId),
              });
              await appendEventInTransaction(tx, {
                spaceId: targetActor.spaceId,
                threadId,
                botId,
                type: "thread.message.created",
                payload: { messageId: message.id, role: "bot", blocks, callId: input.callId },
              });
              const task = await tx.task.create({
                data: {
                  spaceId: targetActor.spaceId,
                  botId,
                  threadId,
                  userId: targetActor.userId,
                  prompt: HANG_UP_PROMPT,
                  status: "queued",
                },
              });
              const run = await tx.run.create({
                data: {
                  spaceId: targetActor.spaceId,
                  botId,
                  threadId,
                  taskId: task.id,
                  userId: targetActor.userId,
                  status: "queued",
                  trigger: "call_end",
                  clientNonce: callClientNonce(input.callId),
                },
                select: { id: true },
              });
              const ended = await appendEventInTransaction(tx, {
                spaceId: targetActor.spaceId,
                threadId,
                botId,
                type: "thread.call.ended",
                runId: run.id,
                payload: {
                  botId,
                  threadId,
                  callId: input.callId,
                  title: "",
                  farewell: "",
                  messageId: message.id,
                },
              });
              return { runId: run.id, eventSeq: ended.seq };
            })
            .catch((error) => {
              if (!isUniqueViolation(error)) throw error;
              return null;
            });
          if (!committed) return { ok: true as const };
          await deps.events.notify(threadId, committed.eventSeq);
          await wakeRun(deps.jobs, committed.runId);
          return { ok: true as const };
        }),
      ),
      answer: authed.threads.answer.handler(({ context, input }) =>
        withTarget(context, input, async (target, targetActor) => {
          const answered = await deps.events
            .answerRunInput({
              spaceId: targetActor.spaceId,
              threadId: target.threadId,
              runId: input.runId,
              messageId: input.messageId,
              answeredByUserId: targetActor.userId,
              answer: input.answer,
              clientNonce: input.clientNonce,
              fields: input.fields,
              username: input.username,
              remember: input.remember,
              dismiss: input.dismiss,
            })
            .catch((error: unknown) => {
              if (error instanceof AnswerTooLongError)
                throw new ClientError("BAD_REQUEST", error.message);
              throw error;
            });
          if (!answered) {
            throw new ORPCError("CONFLICT", {
              message: "This prompt is no longer awaiting an answer",
            });
          }
          await wakeRun(deps.jobs, input.runId);
          return { ok: true as const };
        }),
      ),
      answerToolQuestion: authed.threads.answerToolQuestion.handler(({ context, input }) =>
        withTarget(context, input, async (target, targetActor) => {
          const committed = await answerToolQuestion(deps.prisma, {
            spaceId: targetActor.spaceId,
            threadId: target.threadId,
            messageId: input.messageId,
            userId: targetActor.userId,
            action: input.action,
            values: input.values,
          });
          // The call waiting on this card hears it through the thread's events, wherever it runs.
          // The answer is saved: a missed signal only delays it to the waiting call's re-read.
          if (committed) await deps.events.notify(committed.threadId, committed.seq);
          return { ok: true as const };
        }),
      ),
      markRead: authed.threads.markRead.handler(({ context, input }) =>
        withTarget(context, input, async (target, targetActor) => {
          const unreadAfterSeq = await markThreadRead(deps.prisma, targetActor, target);
          return { ok: true as const, unreadAfterSeq };
        }),
      ),
      markUnread: authed.threads.markUnread.handler(({ context, input }) =>
        withTarget(context, input, async (target, targetActor) => {
          if (input.messageId) {
            await markThreadUnreadFrom(deps.prisma, targetActor, target, input.messageId);
          } else {
            await setThreadUnreadState(deps.prisma, targetActor, target, true);
          }
          return { ok: true as const };
        }),
      ),
      snooze: authed.threads.snooze.handler(({ context, input }) =>
        withTarget(context, input, async (target, targetActor) => {
          await setThreadSnooze(deps.prisma, targetActor, target, input.until);
          return { ok: true as const };
        }),
      ),
    },
    externalConversations: {
      updatePolicy: authed.externalConversations.updatePolicy.handler(
        async ({ context, input }) => {
          assertNotEmployee(context.enterprise);
          const { externalConversationId, ...policy } = input;
          return createExternalConversationRepos(deps.prisma).updatePolicy(
            context.actor,
            externalConversationId,
            policy,
          );
        },
      ),
    },
  };
}
