import { readFile } from "node:fs/promises";
import path from "node:path";
import { ENTERPRISE_RESTRICTED_BUILTIN_TOOLS } from "@internal/adapters/bots/own-bot-settings.js";
import { editMemory } from "@internal/adapters/memory/memory-tools.js";
import { messageBot, returnBotMessageOutcome } from "@internal/adapters/messaging/bot-messages.js";
import { armDailyScheduleAfterCycle1 } from "@internal/adapters/routines/htg-daily-schedule.js";
import { dispatchOne } from "@internal/adapters/routines/htg-native-dispatch.js";
import { memoryTools } from "@internal/adapters/runs/tools/run-tools-memory.js";
import { createAgentSkillsService } from "@internal/api/bots/agent-skills.js";
import { redactBotForEmployee } from "@internal/api/enterprise/dto-redaction.js";
import type { EnterpriseAccessContext } from "@internal/api/enterprise/license-gate.js";
import {
  assertEmployeeBotSettingsAllowed,
  assertEmployeeRouteAllowed,
} from "@internal/api/enterprise/license-gate.js";
import { dailyWorkflowView, queueDailyManualStart } from "@internal/api/routes/routines-daily.js";
import { isEmployeeActor } from "@internal/api/threads/thread-target.js";
import { readPrivateBotSkillsForRun } from "@internal/core/node/private-skill-bundle.js";
import {
  startWorkerHealth,
  WORKER_HEALTH_FILE,
  workerHealthIsFresh,
} from "@internal/worker/health.js";
import type { Actor } from "@rakazo/contracts";
import { BOT_MEMORY_MAX_BYTES } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBridgeSandbox,
  createPrivateSkillsSandbox,
  makeBotMessageHarness,
  makeDispatchHarness,
  TEST_ACTORS,
} from "./fixtures.js";

const virtualHealthFiles = vi.hoisted(() => new Map<string, string>());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (String(args[0]) === "/tmp/rakazo-worker-health.json") {
        virtualHealthFiles.set(String(args[0]), String(args[1]));
        return;
      }
      return actual.writeFile(...args);
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (String(args[0]) === "/tmp/rakazo-worker-health.json") {
        const val = virtualHealthFiles.get(String(args[0]));
        if (val === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return val as never;
      }
      return actual.readFile(...args);
    },
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      if (String(args[0]) === "/tmp/rakazo-worker-health.json") {
        virtualHealthFiles.delete(String(args[0]));
        return;
      }
      return actual.unlink(...args);
    },
  };
});

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("Tier 4: Real-World Application Scenarios (TypeScript)", () => {
  it("S1 (TS): Full 4-bot closed loop (Sỹ -> Trang -> Huy -> Duy -> Sỹ) with non-idle-session wakeups, Cycle 1 cron arming & remember lesson", async () => {
    const jobId = `htg-${"a".repeat(32)}`;
    const jobSlot = "2026-12-04T21:00:00+07:00|yt-1111222233334444";
    const sb = await createBridgeSandbox({
      productionEnabled: true,
      manualPlanSlots: [
        {
          job_id: jobId,
          job_slot: jobSlot,
          eligible: true,
          upload_complete_by: new Date(Date.now() + 3600_000).toISOString(),
        },
      ],
      jobs: [{ id: jobId, slot: jobSlot, mode: "production", state: "RESEARCHING", attempt: 0 }],
    });
    cleanups.push(() => sb.cleanup());
    vi.stubEnv("HTG_BRIDGE_ROOT", sb.root);

    const actor: Actor = {
      userId: sb.userId,
      spaceId: sb.spaceId,
      email: "admin@htgroup.test",
      isDeploymentOwner: true,
    };
    const manualReqId = await queueDailyManualStart("run-s1-manual", actor, "bot-sy-1");
    expect(
      JSON.parse(await readFile(path.join(sb.root, "requests", `${manualReqId}.json`), "utf8")),
    ).toMatchObject({
      action: "start",
      payload: { mode: "production", daily: true, manual: true },
    });

    const dispatch = makeDispatchHarness({ routineActive: false, ownerRole: true });
    const msgHarness = makeBotMessageHarness({
      sourceMessageBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-sy-1",
          fromBotName: "Sỹ",
          intent: "request",
          hop: 1,
        },
      ],
    });
    const syRun = {
      id: "run-s1-sy",
      spaceId: sb.spaceId,
      threadId: "thread-sy",
      botId: "bot-sy-1",
      userId: sb.userId,
      sourceMessageId: null,
    };

    // Walk full state loop: RESEARCHING (Trang) -> WAITING_EDIT_PLAN (Huy) -> READY_FOR_PUBLISH (Duy)
    for (const [idx, [state, targetBot, targetName]] of (
      [
        ["RESEARCHING", "bot-trang-1", "Trang"],
        ["WAITING_EDIT_PLAN", "bot-huy-1", "Huy"],
        ["READY_FOR_PUBLISH", "bot-duy-1", "Duy"],
      ] as const
    ).entries()) {
      await sb.writeStatus([{ id: jobId, slot: jobSlot, mode: "production", state, attempt: 0 }]);
      const wakeKey = await sb.writeWakeup(jobId, state, "production", idx + 1, 0);
      await dispatchOne(dispatch.prisma, dispatch.jobs, wakeKey);

      const wakeReceipt = JSON.parse(
        await readFile(path.join(sb.root, "wake-receipts", `${wakeKey}.json`), "utf8"),
      ) as Record<string, unknown>;
      expect(wakeReceipt.status).toBe("RUN_COMMITTED");

      const delegated = await messageBot(
        msgHarness.deps,
        syRun,
        { id: "bot-sy-1", name: "Sỹ" },
        {
          bot_id: targetBot,
          confirm_name: targetName,
          message: `Execute ${state} for ${jobId}`,
          intent: "request",
        },
      );
      expect(delegated.ok).toBe(true);

      const returned = await returnBotMessageOutcome(
        msgHarness.deps,
        {
          id: `run-s1-${targetName.toLowerCase()}`,
          spaceId: sb.spaceId,
          threadId: `thread-${targetName.toLowerCase()}`,
          botId: targetBot,
          userId: sb.userId,
          sourceMessageId: "msg-s1-req",
        },
        { id: targetBot, name: targetName },
        `${targetName} completed ${state} for ${jobId}`,
      );
      expect(returned).toBe(true);
    }

    expect(dispatch.createdRuns).toHaveLength(3);
    expect(dispatch.enqueued).toHaveLength(3);

    // Update sandbox status to COMPLETE (SCHEDULED_PENDING_RELEASE) & verify armDailyScheduleAfterCycle1
    await sb.writeStatus([
      {
        id: jobId,
        slot: jobSlot,
        mode: "production",
        state: "READY_FOR_PUBLISH",
        attempt: 0,
        internal_schedule_verified: true,
      },
    ]);
    const now = Date.UTC(2026, 11, 4, 2, 0, 0);
    const view = dailyWorkflowView(
      {
        worker_heartbeat: now / 1000,
        production_enabled: true,
        production_plan: {
          date: "2026-12-04",
          status: "READY",
          total_videos_per_day: 1,
          slots: [
            {
              job_slot: jobSlot,
              eligible: true,
              upload_complete_by: "2026-12-04T16:00:00+07:00",
            },
          ],
        },
        jobs: [
          {
            mode: "production",
            slot: jobSlot,
            state: "READY_FOR_PUBLISH",
            internal_schedule_verified: true,
          },
        ],
      },
      null,
      null,
      now,
    );
    expect(view.state).toBe("COMPLETE");

    const armedUpdates: unknown[] = [];
    const armedEnqueued: unknown[] = [];
    const armedCount = await armDailyScheduleAfterCycle1({
      prisma: {
        routine: {
          findMany: vi.fn(async () => [
            {
              id: "routine-daily-1",
              userId: sb.userId,
              spaceId: sb.spaceId,
              botId: "bot-sy-1",
              threadId: "thread-sy",
              name: "HT-GROUP — QUY TRÌNH HẰNG NGÀY",
              crons: ["0 6 * * *"],
              timezone: "Asia/Ho_Chi_Minh",
              endsAt: null,
              updatedAt: new Date("2026-12-04T00:00:00Z"),
              bot: { archivedAt: null, thread: { id: "thread-sy" } },
              space: { deletingAt: null, pausedAt: null },
            },
          ]),
          updateMany: vi.fn(async (args: unknown) => {
            armedUpdates.push(args);
            return { count: 1 };
          }),
        },
        run: {
          findFirst: vi.fn(async () => ({
            id: "run-s1-manual",
            createdAt: new Date("2026-12-04T00:01:00Z"),
          })),
        },
        event: { findFirst: vi.fn(async () => null) },
      } as never,
      jobs: { enqueue: vi.fn(async (j: unknown) => armedEnqueued.push(j)) } as never,
      events: { append: vi.fn(async () => ({ seq: 1 })) } as never,
    });
    expect(armedCount).toBe(1);
    expect(armedUpdates).toHaveLength(1);
    expect(armedEnqueued[0]).toMatchObject({
      name: "routine.wakeup",
      payload: { routineId: "routine-daily-1" },
    });

    // Verify post-job remember lesson
    let committedLesson = "";
    await memoryTools.remember!(
      {
        runId: "run-s1-close",
        bot: { id: "bot-sy-1" },
        thread: { id: "thread-sy" },
        run: { userId: sb.userId },
        context: { spaceId: sb.spaceId },
        deps: {
          prisma: { user: { findUnique: vi.fn(async () => ({ timezone: "Asia/Ho_Chi_Minh" })) } },
          memory: {
            read: vi.fn(async () => ({ documents: [] })),
            commit: vi.fn(async (arg: { content: string }) => {
              committedLesson = arg.content;
              return { revision: 1 };
            }),
          },
          now: () => new Date("2026-12-04T05:00:00Z"),
        },
      } as never,
      {
        args: {
          operations: [
            {
              action: "add",
              content:
                "Error=None | Cause=S1 closed loop | Fix=Verified | Lesson=All 4 bots completed async closed loop",
            },
          ],
        },
        finish: (v: unknown) => v,
      } as never,
    );
    expect(committedLesson).toContain("All 4 bots completed async closed loop");
  });

  it("S3 (TS): API restart wakeup reconciliation handles queued, running, and failed (:r1) recovery without duplicate runs", async () => {
    const jobId = `htg-${"b".repeat(32)}`;
    const sb = await createBridgeSandbox({
      productionEnabled: true,
      jobs: [{ id: jobId, mode: "production", state: "RETRY_WAIT", attempt: 1 }],
    });
    cleanups.push(() => sb.cleanup());
    vi.stubEnv("HTG_BRIDGE_ROOT", sb.root);
    const key = await sb.writeWakeup(jobId, "RETRY_WAIT", "production", 2, 1);

    // 1. First dispatch creates exactly 1 run with clientNonce="htg-state:<key>"
    const harness = makeDispatchHarness({ routineActive: true, ownerRole: true });
    await dispatchOne(harness.prisma, harness.jobs, key);
    expect(harness.createdRuns).toHaveLength(1);
    const firstNonce = `htg-state:${key}`;
    expect(harness.createdRuns[0]!.clientNonce).toBe(firstNonce);
    const firstRunId = harness.createdRuns[0]!.id;

    // 2. Simulated API restart while run is still "queued" -> re-enqueues wakeRun without creating duplicate Run
    const queuedHarness = makeDispatchHarness({
      routineActive: true,
      ownerRole: true,
      existingRun: { id: firstRunId, status: "queued", clientNonce: firstNonce },
    });
    await dispatchOne(queuedHarness.prisma, queuedHarness.jobs, key);
    expect(queuedHarness.createdRuns).toHaveLength(0);
    expect(queuedHarness.enqueued).toHaveLength(1);
    expect(queuedHarness.enqueued[0]).toMatchObject({
      name: "run.continue",
      payload: { runId: firstRunId },
    });

    // 3. Simulated API restart while run is "running" -> zero duplicate runs and zero duplicate wakeups
    const runningHarness = makeDispatchHarness({
      routineActive: true,
      ownerRole: true,
      existingRun: { id: firstRunId, status: "running", clientNonce: firstNonce },
    });
    await dispatchOne(runningHarness.prisma, runningHarness.jobs, key);
    expect(runningHarness.createdRuns).toHaveLength(0);
    expect(runningHarness.enqueued).toHaveLength(0);

    // 4. Simulated API restart after prior run "failed" -> re-dispatches :r1 recovery run
    const failedHarness = makeDispatchHarness({
      routineActive: true,
      ownerRole: true,
      existingRun: { id: firstRunId, status: "failed", clientNonce: firstNonce },
    });
    await dispatchOne(failedHarness.prisma, failedHarness.jobs, key);
    expect(failedHarness.createdRuns).toHaveLength(1);
    expect(failedHarness.createdRuns[0]!.clientNonce).toBe(`${firstNonce}:r1`);
    expect(failedHarness.enqueued).toHaveLength(1);
    const recoveryReceipt = JSON.parse(
      await readFile(path.join(sb.root, "wake-receipts", `${key}.json`), "utf8"),
    ) as Record<string, unknown>;
    expect(recoveryReceipt).toMatchObject({
      status: "RUN_COMMITTED",
      run_id: failedHarness.createdRuns[0]!.id,
      recovery_attempt: 1,
    });
  });

  it("S4 (TS): Dual-edition Admin vs Employee RBAC & direct non-MCP skill isolation across all 4 bots", async () => {
    vi.stubEnv("RAKAZO_ADMIN_EMAILS", "admin@htgroup.test");
    const skillsSb = await createPrivateSkillsSandbox({
      userId: TEST_ACTORS.employee.userId,
      spaceId: TEST_ACTORS.employee.spaceId,
      assignments: [
        {
          botId: "bot-sy-1",
          skillId: "sy-direct.zip",
          files: { "SKILL.md": "# Sỹ", "references/dispatch.md": "Async wakeup" },
        },
        {
          botId: "bot-trang-1",
          skillId: "trang-direct.zip",
          files: { "SKILL.md": "# Trang", "references/rights.md": "Rights check" },
        },
        {
          botId: "bot-huy-1",
          skillId: "huy-direct.zip",
          files: { "SKILL.md": "# Huy", "references/bodycam-format.md": "1920x1080" },
        },
        {
          botId: "bot-duy-1",
          skillId: "duy-direct.zip",
          files: { "SKILL.md": "# Duy", "references/schedule.md": "Internal queue" },
        },
      ],
    });
    cleanups.push(() => skillsSb.cleanup());

    const prisma = {
      user: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === TEST_ACTORS.admin.userId
            ? { email: "admin@htgroup.test", emailVerified: true }
            : { email: "emp@htgroup.test", emailVerified: true },
        ),
      },
      space: {
        findUnique: vi.fn(async () => ({ organizationId: "org-1" })),
        findFirst: vi.fn(async () => null),
      },
      employeeLicense: {
        findFirst: vi.fn(async ({ where }: { where: { userId: string } }) =>
          where.userId === TEST_ACTORS.employee.userId ? { systemRole: "EMPLOYEE" } : null,
        ),
      },
      agentSkill: {
        findMany: vi.fn(async () => [
          {
            id: "skill-bodycam",
            spaceId: TEST_ACTORS.admin.spaceId,
            userId: TEST_ACTORS.admin.userId,
            name: "bodycam-htgroup",
            description: "Admin-protected skill",
            content: "PROTECTED_BODYCAM_CONTENT",
            source: "user",
            files: { "references/plan-v3-spec.md": "Spec content" },
            allSpaces: false,
            availableIn: [],
            createdAt: new Date(0),
            updatedAt: new Date(0),
          },
        ]),
      },
    };

    expect(await isEmployeeActor(prisma as never, TEST_ACTORS.admin)).toBe(false);
    expect(await isEmployeeActor(prisma as never, TEST_ACTORS.employee)).toBe(true);

    const svc = createAgentSkillsService(prisma as never);
    expect((await svc.list(TEST_ACTORS.admin)).length).toBeGreaterThan(0);
    expect(await svc.list(TEST_ACTORS.employee)).toEqual([]);
    await expect(svc.get(TEST_ACTORS.employee, { skillId: "skill-bodycam" })).rejects.toThrow();

    const empAccess: EnterpriseAccessContext = {
      role: "employee",
      isAdmin: false,
      isEmployee: true,
      licenseId: "lic-1",
      organizationId: "org-1",
      licenseStatus: "active",
      expiresAt: null,
      maxDevices: 1,
    };
    expect(() => assertEmployeeRouteAllowed(empAccess, ["bots", "restoreInstructions"])).toThrow();
    expect(() => assertEmployeeBotSettingsAllowed(empAccess, { instructions: "hack" })).toThrow();
    expect(ENTERPRISE_RESTRICTED_BUILTIN_TOOLS).toEqual(
      expect.arrayContaining(["skill_read", "skill_create", "skill_update", "skill_delete"]),
    );

    for (const botId of ["bot-sy-1", "bot-trang-1", "bot-huy-1", "bot-duy-1"]) {
      const loaded = await readPrivateBotSkillsForRun(
        { userId: TEST_ACTORS.employee.userId, spaceId: TEST_ACTORS.employee.spaceId, botId },
        skillsSb.root,
      );
      expect(loaded).toHaveLength(1);
      expect(loaded[0]!.references.length).toBe(1);
      const botDto = redactBotForEmployee({
        id: botId,
        name: botId,
        instructions: "SECRET",
      } as never);
      expect("instructions" in botDto).toBe(false);
    }
  });

  it("S6 (TS): startWorkerHealth 30s/60s observability + 4 KB memory-budget rollover across degraded states", async () => {
    vi.useFakeTimers();
    const onJobsDown = vi.fn();
    let downSince: number | undefined;
    const stop = startWorkerHealth(
      { reconciled: () => Date.now(), jobsDownSince: () => downSince },
      onJobsDown,
    );

    await vi.advanceTimersByTimeAsync(100);
    const healthy = JSON.parse(await readFile(WORKER_HEALTH_FILE, "utf8")) as Record<
      string,
      unknown
    >;
    expect(workerHealthIsFresh(healthy, Date.now())).toBe(true);

    // Simulate >5 min DB/jobs outage
    downSince = Date.now() - 310_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onJobsDown).toHaveBeenCalledTimes(1);

    // Verify 4 KB memory rollover when full
    const oldFact = `2026-11-20: Legacy outage note ${"x".repeat(3900)}`;
    const newFact =
      "2026-12-04: Error=JOBS_DOWN | Cause=DB blip | Fix=Worker recovered | Lesson=Health OK";
    const rollover = editMemory(`${oldFact}\n`, [
      { action: "remove", old_text: oldFact },
      { action: "add", content: newFact },
    ]);
    expect("content" in rollover).toBe(true);
    if ("content" in rollover) {
      expect(Buffer.byteLength(rollover.content)).toBeLessThanOrEqual(BOT_MEMORY_MAX_BYTES);
      expect(rollover.content).toContain("Error=JOBS_DOWN");
    }

    await stop();
  });
});
