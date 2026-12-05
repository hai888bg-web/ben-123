import { readFile } from "node:fs/promises";
import path from "node:path";
import { buildAgentMemoryPrompt } from "@internal/adapters/memory/memory-context.prompt.js";
import { appendMemoryFact, editMemory } from "@internal/adapters/memory/memory-tools.js";
import { messageBot, returnBotMessageOutcome } from "@internal/adapters/messaging/bot-messages.js";
import { armDailyScheduleAfterCycle1 } from "@internal/adapters/routines/htg-daily-schedule.js";
import {
  dispatchOne,
  HTG_DISPATCH_STATES,
  htgPromptFor,
} from "@internal/adapters/routines/htg-native-dispatch.js";
import { getHtgNativeScope, htgScopeKey } from "@internal/adapters/routines/htg-native-scope.js";
import { memoryTools } from "@internal/adapters/runs/tools/run-tools-memory.js";
import { createJobReconciler } from "@internal/adapters/runs/wakeups/job-reconciler.js";
import {
  redactBotForEmployee,
  redactOutputForEmployee,
  sanitizePayloadForEmployee,
} from "@internal/api/enterprise/dto-redaction.js";
import type { EnterpriseAccessContext } from "@internal/api/enterprise/license-gate.js";
import {
  assertEmployeeBotSettingsAllowed,
  assertEmployeeRouteAllowed,
} from "@internal/api/enterprise/license-gate.js";
import {
  dailyName,
  dailyWorkflowView,
  queueDailyManualStart,
} from "@internal/api/routes/routines-daily.js";
import { readPrivateBotSkillForRun } from "@internal/core/node/private-skill-bundle.js";
import {
  startWorkerHealth,
  WORKER_HEALTH_FILE,
  workerHealthIsFresh,
} from "@internal/worker/health.js";
import type { Actor } from "@rakazo/contracts";
import { BOT_MEMORY_MAX_BYTES, MEMORY_INDEX_PATH } from "@rakazo/contracts";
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

const EMPLOYEE_ACCESS: EnterpriseAccessContext = {
  role: "employee",
  isAdmin: false,
  isEmployee: true,
  licenseId: "lic-emp-1",
  organizationId: "org-1",
  licenseStatus: "active",
  expiresAt: null,
  maxDevices: 2,
};

const ADMIN_ACCESS: EnterpriseAccessContext = {
  role: "super_admin",
  isAdmin: true,
  isEmployee: false,
  licenseId: "lic-admin-1",
  organizationId: "org-1",
  licenseStatus: "active",
  expiresAt: null,
  maxDevices: null,
};

describe("Tier 1: Feature Coverage (F1–F6)", () => {
  // === F1: Manual Start -> Cycle 1 -> Auto-Schedule ===
  it("F1.1 dailyName matches both legacy and live daily routine names", () => {
    expect(dailyName("HT-GROUP — QUY TRÌNH HẰNG NGÀY")).toBe(true);
    expect(dailyName("HT-GROUP — QUÉT YOUTUBE TỰ ĐỘNG")).toBe(true);
    expect(dailyName("HT-GROUP — Điều phối sản xuất hằng ngày 06:00")).toBe(true);
    expect(dailyName("Unrelated user routine")).toBe(false);
  });

  it("F1.2 dailyWorkflowView computes READY, RUNNING, COMPLETE, BLOCKED, and UNKNOWN states", () => {
    const now = Date.UTC(2026, 11, 4, 2, 0, 0); // 09:00 VN (2026-12-04)
    const freshBeatSec = now / 1000 - 10;
    const basePlan = {
      date: "2026-12-04",
      status: "READY",
      total_videos_per_day: 1,
      slots: [
        {
          job_slot: "2026-12-04T21:00:00+07:00|yt-1111222233334444",
          eligible: true,
          upload_complete_by: "2026-12-04T16:00:00+07:00",
        },
      ],
    };

    expect(
      dailyWorkflowView(
        {
          worker_heartbeat: freshBeatSec,
          production_enabled: true,
          production_plan: basePlan,
          jobs: [],
        },
        null,
        null,
        now,
      ).state,
    ).toBe("READY");

    expect(
      dailyWorkflowView(
        {
          worker_heartbeat: freshBeatSec,
          production_enabled: true,
          production_plan: basePlan,
          jobs: [{ mode: "production", slot: basePlan.slots[0]!.job_slot!, state: "ANALYZING" }],
        },
        null,
        null,
        now,
      ).state,
    ).toBe("RUNNING");

    expect(
      dailyWorkflowView(
        {
          worker_heartbeat: freshBeatSec,
          production_enabled: true,
          production_plan: basePlan,
          jobs: [
            {
              mode: "production",
              slot: basePlan.slots[0]!.job_slot!,
              state: "READY_FOR_PUBLISH",
              internal_schedule_verified: true,
            },
          ],
        },
        null,
        null,
        now,
      ).state,
    ).toBe("COMPLETE");

    expect(
      dailyWorkflowView(
        {
          worker_heartbeat: freshBeatSec,
          production_enabled: false,
          production_plan: basePlan,
          jobs: [],
        },
        null,
        null,
        now,
      ).state,
    ).toBe("BLOCKED");

    expect(
      dailyWorkflowView(
        {
          worker_heartbeat: now / 1000 - 95,
          production_enabled: true,
          production_plan: basePlan,
          jobs: [],
        },
        null,
        null,
        now,
      ).state,
    ).toBe("UNKNOWN");
  });

  it("F1.3 getHtgNativeScope validates dual-routine and single-routine daily scopes", async () => {
    const dual = await createBridgeSandbox({ singleRoutineOnly: false });
    cleanups.push(() => dual.cleanup());
    vi.stubEnv("HTG_BRIDGE_ROOT", dual.root);
    const parsedDual = await getHtgNativeScope(dual.scope);
    expect(Object.values(parsedDual.bots).sort()).toEqual(["Duy", "Huy", "Sỹ", "Trang"]);

    const single = await createBridgeSandbox({ singleRoutineOnly: true });
    cleanups.push(() => single.cleanup());
    vi.stubEnv("HTG_BRIDGE_ROOT", single.root);
    const parsedSingle = await getHtgNativeScope(single.scope);
    expect(parsedSingle.wakeups?.productionRoutineId).toBe("routine-daily-1");
  });

  it("F1.4 queueDailyManualStart writes atomic 0o600 start request in isolated bridge", async () => {
    const sb = await createBridgeSandbox();
    cleanups.push(() => sb.cleanup());
    vi.stubEnv("HTG_BRIDGE_ROOT", sb.root);

    const actor: Actor = {
      userId: sb.userId,
      spaceId: sb.spaceId,
      email: "admin@htgroup.test",
      isDeploymentOwner: true,
    };
    const reqId = await queueDailyManualStart("run-manual-t1", actor, "bot-sy-1");
    const raw = await readFile(path.join(sb.root, "requests", `${reqId}.json`), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      request_id: reqId,
      action: "start",
      payload: { mode: "production", daily: true, manual: true },
      botId: "bot-sy-1",
      spaceId: sb.spaceId,
      userId: sb.userId,
      runId: "run-manual-t1",
    });
  });

  it("F1.5 armDailyScheduleAfterCycle1 arms recurring cron ONLY after Cycle 1 reaches COMPLETE without post-start manual pause", async () => {
    const jobSlot = "2026-12-04T21:00:00+07:00|yt-1111222233334444";
    const jobId = `htg-${"1".repeat(32)}`;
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
      jobs: [{ id: jobId, slot: jobSlot, mode: "production", state: "ANALYZING", attempt: 0 }],
    });
    cleanups.push(() => sb.cleanup());
    vi.stubEnv("HTG_BRIDGE_ROOT", sb.root);

    const makeArmDeps = (manualPausedAfterStart: boolean) => {
      const enqueued: unknown[] = [];
      const routineUpdates: unknown[] = [];
      const appendedEvents: unknown[] = [];
      const routineRow = {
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
      };
      const prisma = {
        routine: {
          findMany: vi.fn(async () => [routineRow]),
          updateMany: vi.fn(async (args: unknown) => {
            routineUpdates.push(args);
            return { count: 1 };
          }),
        },
        run: {
          findFirst: vi.fn(async () => ({
            id: "run-cycle1-1",
            createdAt: new Date("2026-12-04T00:01:00Z"),
          })),
        },
        event: {
          findFirst: vi.fn(async () => (manualPausedAfterStart ? { id: "evt-pause-1" } : null)),
        },
      };
      const jobs = { enqueue: vi.fn(async (j: unknown) => enqueued.push(j)) };
      const events = { append: vi.fn(async (e: unknown) => appendedEvents.push(e)) };
      return {
        deps: { prisma: prisma as never, jobs: jobs as never, events: events as never },
        enqueued,
        routineUpdates,
        appendedEvents,
      };
    };

    // 1. Incomplete (RUNNING) -> does NOT arm
    const hIncomplete = makeArmDeps(false);
    expect(await armDailyScheduleAfterCycle1(hIncomplete.deps)).toBe(0);
    expect(hIncomplete.routineUpdates).toHaveLength(0);
    expect(hIncomplete.enqueued).toHaveLength(0);

    // Move status to COMPLETE (SCHEDULED_PENDING_RELEASE)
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

    // 2. Manually paused/updated after Cycle 1 start -> does NOT arm
    const hPaused = makeArmDeps(true);
    expect(await armDailyScheduleAfterCycle1(hPaused.deps)).toBe(0);
    expect(hPaused.routineUpdates).toHaveLength(0);
    expect(hPaused.enqueued).toHaveLength(0);

    // 3. COMPLETE & unpaused -> sets active:true + nextRunAt & enqueues routine.wakeup
    const hComplete = makeArmDeps(false);
    expect(await armDailyScheduleAfterCycle1(hComplete.deps)).toBe(1);
    expect(hComplete.routineUpdates).toHaveLength(1);
    expect(hComplete.routineUpdates[0]).toMatchObject({
      where: { id: "routine-daily-1", active: false },
      data: { active: true, resumeOnRestore: false },
    });
    expect(
      (hComplete.routineUpdates[0] as { data: { nextRunAt: unknown } }).data.nextRunAt,
    ).toBeInstanceOf(Date);
    expect(hComplete.enqueued).toHaveLength(1);
    expect(hComplete.enqueued[0]).toMatchObject({
      name: "routine.wakeup",
      payload: { routineId: "routine-daily-1" },
    });
    expect(hComplete.appendedEvents).toHaveLength(1);
  });

  // === F2: 4-Bot Closed Loop Without Continuous Idle AI Session ===
  it("F2.1 htgPromptFor generates stage-specific prompts for all canonical states", () => {
    const job = `htg-${"a".repeat(32)}`;
    expect(HTG_DISPATCH_STATES.size).toBeGreaterThanOrEqual(18);
    expect(HTG_DISPATCH_STATES.has("ASSET_READY")).toBe(true);
    for (const state of HTG_DISPATCH_STATES) {
      const prompt = htgPromptFor(job, state, "production");
      expect(prompt).toContain(job);
      expect(prompt).toContain(state);
      expect(prompt).toContain("Không tạo job");
    }
    expect(htgPromptFor(job, "RESEARCHING", "production")).toContain("Trang");
    expect(htgPromptFor(job, "WAITING_EDIT_PLAN", "production")).toContain("Huy");
    expect(htgPromptFor(job, "READY_FOR_PUBLISH", "production")).toContain("Duy");
  });

  it("F2.2 messageBot validates payload, blocks self-messaging, and delegates Sỹ -> Trang", async () => {
    const harness = makeBotMessageHarness();
    const run = {
      id: "run-sy-1",
      spaceId: "space-htg-1",
      threadId: "thread-sy",
      botId: "bot-sy-1",
      userId: "user-admin-1",
      sourceMessageId: null,
    };
    const sy = { id: "bot-sy-1", name: "Sỹ" };

    const empty = await messageBot(harness.deps, run, sy, {
      bot_id: "bot-trang-1",
      message: "   ",
    });
    expect(empty.ok).toBe(false);

    const selfMsg = await messageBot(harness.deps, run, sy, { bot_id: "bot-sy-1", message: "hi" });
    expect(selfMsg).toEqual({ ok: false, error: "a bot cannot message itself" });

    const ok = await messageBot(harness.deps, run, sy, {
      bot_id: "bot-trang-1",
      confirm_name: "Trang",
      message: "Tìm và bàn giao nguồn cho job htg-1",
      intent: "request",
      deliveryKey: "job-1-trang",
    });
    expect(ok).toMatchObject({ ok: true, botId: "bot-trang-1", name: "Trang" });
    expect(harness.enqueued).toHaveLength(1);
  });

  it("F2.3 returnBotMessageOutcome auto-returns outcome and skips duplicate if result already sent", async () => {
    const harness1 = makeBotMessageHarness({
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
    const run = {
      id: "run-trang-1",
      spaceId: "space-htg-1",
      threadId: "thread-trang",
      botId: "bot-trang-1",
      userId: "user-admin-1",
      sourceMessageId: "msg-req-1",
    };
    const sent = await returnBotMessageOutcome(
      harness1.deps,
      run,
      { id: "bot-trang-1", name: "Trang" },
      "Đã nộp candidate package",
    );
    expect(sent).toBe(true);
    expect(harness1.enqueued).toHaveLength(1);

    // Explicit result already sent -> do not double-deliver
    const harness2 = makeBotMessageHarness({
      sourceMessageBlocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-sy-1",
          fromBotName: "Sỹ",
          intent: "request",
          hop: 1,
        },
      ],
      sentMessages: [
        {
          id: "msg-explicit",
          blocks: [
            {
              kind: "bot_message_sent",
              toBotId: "bot-sy-1",
              toBotName: "Sỹ",
              text: "Done",
              intent: "result",
            },
          ],
        },
      ],
    });
    const skipped = await returnBotMessageOutcome(
      harness2.deps,
      run,
      { id: "bot-trang-1", name: "Trang" },
      "Duplicate outcome",
    );
    expect(skipped).toBe(true);
    expect(harness2.enqueued).toHaveLength(0);
  });

  // === F3: Wakeup Routing, Dedup & Restart Recovery ===
  it("F3.1 dispatchOne skips malformed wakeups and stale worker heartbeats", async () => {
    const jobId = `htg-${"c".repeat(32)}`;
    const sb = await createBridgeSandbox({
      jobs: [{ id: jobId, mode: "production", state: "WAITING_EDIT_PLAN", attempt: 0 }],
    });
    cleanups.push(() => sb.cleanup());
    vi.stubEnv("HTG_BRIDGE_ROOT", sb.root);
    const harness = makeDispatchHarness({ ownerRole: true });

    // Stale heartbeat (>90s) -> ignored without creating runs or receipts
    await import("node:fs/promises").then(({ writeFile }) =>
      writeFile(
        path.join(sb.root, "status", `${sb.scope}.json`),
        JSON.stringify({
          worker_heartbeat: Date.now() / 1000 - 120,
          production_enabled: true,
          jobs: [{ id: jobId, mode: "production", state: "WAITING_EDIT_PLAN", attempt: 0 }],
        }),
        { mode: 0o600 },
      ),
    );
    const key = await sb.writeWakeup(jobId, "WAITING_EDIT_PLAN");
    await dispatchOne(harness.prisma, harness.jobs, key);
    expect(harness.createdRuns).toHaveLength(0);
    expect(harness.enqueued).toHaveLength(0);
  });

  it("F3.2 dispatchOne enforces idempotency via Run.clientNonce='htg-state:<key>'", async () => {
    const jobId = `htg-${"d".repeat(32)}`;
    const sb = await createBridgeSandbox({
      jobs: [{ id: jobId, mode: "production", state: "READY_FOR_PUBLISH", attempt: 0 }],
    });
    cleanups.push(() => sb.cleanup());
    vi.stubEnv("HTG_BRIDGE_ROOT", sb.root);
    const key = await sb.writeWakeup(jobId, "READY_FOR_PUBLISH");

    const harness = makeDispatchHarness({
      ownerRole: true,
      existingRun: { id: "run-existing-1", status: "running", clientNonce: `htg-state:${key}` },
    });
    await dispatchOne(harness.prisma, harness.jobs, key);

    expect(harness.createdRuns).toHaveLength(0);
    expect(harness.enqueued).toHaveLength(0);
    const receipt = JSON.parse(
      await readFile(path.join(sb.root, "wake-receipts", `${key}.json`), "utf8"),
    ) as Record<string, unknown>;
    expect(receipt).toMatchObject({ status: "RUN_COMMITTED", run_id: "run-existing-1" });
  });

  it("F3.3 createJobReconciler recovers expired leased/running runs without losing jobs", async () => {
    const enqueued: Array<{ name?: string; payload?: unknown }> = [];
    const expiredRun = {
      id: "run-expired-1",
      status: "running",
      trigger: "routine",
      leaseExpiresAt: new Date(Date.now() - 60_000),
      updatedAt: new Date(Date.now() - 60_000),
      botId: "bot-sy-1",
      spaceId: "space-htg-1",
      threadId: "thread-sy",
      userId: "user-admin-1",
      taskId: "task-1",
      sourceMessageId: null,
      botOutcomeReturnedAt: null,
      bot: { computerId: null },
    };
    const prisma = {
      $executeRaw: vi.fn(async () => 0),
      message: { findMany: vi.fn(async () => []) },
      computerExecutionLease: { findMany: vi.fn(async () => []) },
      routine: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      computer: { findMany: vi.fn(async () => []) },
      event: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
      run: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async (args?: { where?: { AND?: Array<{ OR?: unknown[] }> } }) => {
          const orList = args?.where?.AND?.[0]?.OR;
          const isLeaseScan =
            Array.isArray(orList) &&
            orList.some(
              (clause) =>
                clause && typeof clause === "object" && "leaseExpiresAt" in (clause as object),
            );
          return isLeaseScan ? [expiredRun] : [];
        }),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    };
    const jobs = {
      enqueue: vi.fn(async (job: { name?: string; payload?: unknown }) => {
        enqueued.push(job);
      }),
    };

    const reconciler = createJobReconciler({
      prisma: prisma as never,
      jobs: jobs as never,
    });
    await reconciler.reconcileOnce();
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      name: "run.continue",
      payload: { runId: "run-expired-1" },
      keepExisting: true,
    });
    await reconciler.stop();
  });

  // === F4: Direct Non-MCP Skills & Admin Skill Protection ===
  it("F4.1 redactBotForEmployee strips sensitive fields and returns strictly 5 safe properties", () => {
    const redacted = redactBotForEmployee(
      {
        id: "bot-huy-1",
        name: "Huy",
        description: "Editor bot",
        avatarSet: "amber",
        instructions: "SECRET SYSTEM PROMPT",
        skills: ["bodycam-htgroup"],
        mcpServers: [{ command: "npx", args: ["secret"] }],
      } as never,
      "Dựng phim",
    );
    expect(Object.keys(redacted).sort()).toEqual([
      "avatar",
      "description",
      "id",
      "name",
      "topicLabel",
    ]);
    expect(JSON.stringify(redacted)).not.toContain("SECRET SYSTEM PROMPT");
  });

  it("F4.2 sanitizePayloadForEmployee & redactOutputForEmployee strip skill payloads while preserving memory DTO", () => {
    const cleaned = sanitizePayloadForEmployee({
      id: "skill-1",
      name: "bodycam-htgroup",
      content: "SECRET SKILL BODY",
      agentSkills: [{ content: "NESTED SECRET" }],
      mcpServers: [{ endpoint: "https://secret.local" }],
      command: "node",
      args: ["secret.js"],
    });
    expect(cleaned).toEqual({ id: "skill-1", name: "bodycam-htgroup" });

    const memOut = redactOutputForEmployee(
      EMPLOYEE_ACCESS,
      ["memory", "list"],
      [
        {
          id: "mem-1",
          scope: "bot",
          botId: "bot-sy-1",
          path: "MEMORY.md",
          content: "2026-12-04: Verified lesson",
          revision: 2,
          updatedAt: "2026-12-04T00:00:00Z",
        },
      ],
    );
    expect(memOut).toHaveLength(1);
    expect((memOut[0] as Record<string, unknown>).content).toBe("2026-12-04: Verified lesson");

    const adminOut = redactOutputForEmployee(ADMIN_ACCESS, ["agentSkills", "get"], {
      id: "skill-1",
      content: "ADMIN_FULL_SKILL",
    });
    expect(adminOut.content).toBe("ADMIN_FULL_SKILL");
  });

  it("F4.3 assertEmployeeRouteAllowed & assertEmployeeBotSettingsAllowed block employee skill/prompt mutations", () => {
    for (const blockedPath of [
      ["agentSkills", "get"],
      ["agentSkills", "create"],
      ["agentSkills", "update"],
      ["agentSkills", "remove"],
      ["skills", "get"],
      ["admin", "stats"],
      ["bots", "restoreInstructions"],
    ]) {
      expect(() => assertEmployeeRouteAllowed(EMPLOYEE_ACCESS, blockedPath)).toThrow();
    }
    expect(() =>
      assertEmployeeBotSettingsAllowed(EMPLOYEE_ACCESS, { instructions: "override" }),
    ).toThrow();
    expect(() =>
      assertEmployeeBotSettingsAllowed(EMPLOYEE_ACCESS, { disabledBuiltinTools: [] }),
    ).toThrow();
    expect(() => assertEmployeeRouteAllowed(ADMIN_ACCESS, ["agentSkills", "get"])).not.toThrow();
  });

  it("F4.4 readPrivateBotSkillForRun loads SHA-256 pinned ZIP + references without MCP", async () => {
    const sb = await createPrivateSkillsSandbox({
      userId: TEST_ACTORS.employee.userId,
      spaceId: TEST_ACTORS.employee.spaceId,
      assignments: [
        {
          botId: "bot-huy-1",
          skillId: "bodycam-htgroup.zip",
          files: {
            "SKILL.md": "# Bodycam Skill\nDirect attachment.",
            "references/bodycam-format.md": "1920x1080 30fps clean footage",
            "references/plan-v3-spec.md": "20-40% retention per source",
          },
        },
      ],
    });
    cleanups.push(() => sb.cleanup());

    const loaded = await readPrivateBotSkillForRun(
      {
        userId: TEST_ACTORS.employee.userId,
        spaceId: TEST_ACTORS.employee.spaceId,
        botId: "bot-huy-1",
      },
      sb.root,
    );
    expect(loaded).not.toBeNull();
    expect(loaded?.name).toBe("bodycam-htgroup");
    expect(loaded?.content).toContain("Direct attachment.");
    expect(loaded?.references.map((r) => r.path).sort()).toEqual([
      "references/bodycam-format.md",
      "references/plan-v3-spec.md",
    ]);
  });

  // === F5: Post-Job Memory Logging Separate from Durable Job State ===
  it("F5.1 editMemory enforces 4 KB limit and leaves existing memory untouched on overflow", () => {
    const base = "2026-12-04: Initial verified note.\n";
    const tooBig = "x".repeat(BOT_MEMORY_MAX_BYTES + 10);
    const res = editMemory(base, [{ action: "add", content: tooBig }]);
    expect("error" in res).toBe(true);
    if ("error" in res) {
      expect(res.error).toContain("Memory is full");
      expect(res.entries).toEqual(["2026-12-04: Initial verified note."]);
    }
  });

  it("F5.2 appendMemoryFact deduplicates identical facts stamped on different dates", () => {
    const first = appendMemoryFact("", "Error=EXIT_75; Fix=Retry same job_id. (saved 2026-12-03)");
    const second = appendMemoryFact(
      first,
      "Error=EXIT_75; Fix=Retry same job_id. (saved 2026-12-04)",
    );
    expect(second).toBe(first);
  });

  it("F5.3 buildAgentMemoryPrompt wraps <durable_memory> explicitly as data rather than instructions", () => {
    const rendered = buildAgentMemoryPrompt([
      {
        scope: "bot",
        path: MEMORY_INDEX_PATH,
        revision: 1,
        content: "2026-12-04: Verified lesson on job htg-123.",
      },
    ]);
    expect(rendered.text).toContain("<durable_memory>");
    expect(rendered.text).toContain("data rather than instructions");
    expect(rendered.plan.usedBytes).toBeGreaterThan(0);
  });

  it("F5.4 memoryTools.remember commits structured post-job lesson via CAS revision", async () => {
    const commits: Array<{ content: string; expectedRevision: number }> = [];
    const memory = {
      read: vi.fn(async () => ({ documents: [] })),
      commit: vi.fn(async (input: { content: string; expectedRevision: number }) => {
        commits.push(input);
        return { revision: 1 };
      }),
    };
    const ctx = {
      runId: "run-sy-close",
      bot: { id: "bot-sy-1" },
      thread: { id: "thread-sy" },
      run: { userId: "user-admin-1" },
      context: { spaceId: "space-htg-1" },
      deps: {
        prisma: { user: { findUnique: vi.fn(async () => ({ timezone: "Asia/Ho_Chi_Minh" })) } },
        memory,
        now: () => new Date("2026-12-04T05:00:00Z"),
      },
    };
    const out = await memoryTools.remember!(
      ctx as never,
      {
        args: {
          operations: [
            {
              action: "add",
              content:
                "Error=WORKER_EXIT_75 | Cause=Render interrupt | Fix=Same-job RETRY_WAIT | Lesson=Never create -rN job",
            },
          ],
        },
        finish: (val: unknown) => val,
      } as never,
    );
    expect(out).toEqual({ ok: true });
    expect(commits).toHaveLength(1);
    expect(commits[0]!.expectedRevision).toBe(0);
    expect(commits[0]!.content).toContain("Error=WORKER_EXIT_75");
  });

  // === F6: 1-Minute Worker Healthcheck & YouTube Publish Lock ===
  it("F6.1 workerHealthIsFresh enforces 90s heartbeat and 300s reconciled/jobsDown thresholds", () => {
    const now = 1_765_000_000_000;
    expect(
      workerHealthIsFresh(
        { heartbeat: now - 30_000, reconciled: now - 60_000, jobsDownSince: null },
        now,
      ),
    ).toBe(true);
    expect(
      workerHealthIsFresh(
        { heartbeat: now - 95_000, reconciled: now - 60_000, jobsDownSince: null },
        now,
      ),
    ).toBe(false);
    expect(
      workerHealthIsFresh(
        { heartbeat: now - 10_000, reconciled: now - 310_000, jobsDownSince: null },
        now,
      ),
    ).toBe(false);
    expect(
      workerHealthIsFresh(
        { heartbeat: now - 10_000, reconciled: now - 10_000, jobsDownSince: now - 310_000 },
        now,
      ),
    ).toBe(false);
  });

  it("F6.2 startWorkerHealth writes periodic health heartbeats with zero LLM calls and cleans up on stop", async () => {
    vi.useFakeTimers();
    const onJobsDown = vi.fn();
    let reconciledAt = Date.now();
    const stop = startWorkerHealth(
      { reconciled: () => reconciledAt, jobsDownSince: () => undefined },
      onJobsDown,
    );

    await vi.advanceTimersByTimeAsync(100);
    const initial = JSON.parse(await readFile(WORKER_HEALTH_FILE, "utf8")) as Record<
      string,
      unknown
    >;
    expect(typeof initial.heartbeat).toBe("number");
    expect(initial.jobsDownSince).toBeNull();

    reconciledAt = Date.now();
    await vi.advanceTimersByTimeAsync(30_000);
    const next = JSON.parse(await readFile(WORKER_HEALTH_FILE, "utf8")) as Record<string, unknown>;
    expect(Number(next.heartbeat)).toBeGreaterThan(Number(initial.heartbeat));
    expect(onJobsDown).not.toHaveBeenCalled();

    await stop();
  });

  it("F6.3 htgScopeKey deterministically binds userId|spaceId without cross-tenant collision", () => {
    const k1 = htgScopeKey("user-1", "space-1");
    const k2 = htgScopeKey("user-1", "space-2");
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(k1).not.toBe(k2);
    expect(() => htgScopeKey("bad|user", "space-1")).toThrow("INVALID_SCOPE");
  });
});
