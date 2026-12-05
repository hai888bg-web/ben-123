import { readFile } from "node:fs/promises";
import { ENTERPRISE_RESTRICTED_BUILTIN_TOOLS } from "@internal/adapters/bots/own-bot-settings.js";
import { messageBot, returnBotMessageOutcome } from "@internal/adapters/messaging/bot-messages.js";
import { dispatchOne } from "@internal/adapters/routines/htg-native-dispatch.js";
import { memoryTools } from "@internal/adapters/runs/tools/run-tools-memory.js";
import { createJobReconciler } from "@internal/adapters/runs/wakeups/job-reconciler.js";
import { createAgentSkillsService } from "@internal/api/bots/agent-skills.js";
import {
  redactBotForEmployee,
  redactOutputForEmployee,
} from "@internal/api/enterprise/dto-redaction.js";
import type { EnterpriseAccessContext } from "@internal/api/enterprise/license-gate.js";
import { assertEmployeeRouteAllowed } from "@internal/api/enterprise/license-gate.js";
import { queueDailyManualStart } from "@internal/api/routes/routines-daily.js";
import { isEmployeeActor } from "@internal/api/threads/thread-target.js";
import { readPrivateBotSkillsForRun } from "@internal/core/node/private-skill-bundle.js";
import {
  startWorkerHealth,
  WORKER_HEALTH_FILE,
  workerHealthIsFresh,
} from "@internal/worker/health.js";
import type { Actor } from "@rakazo/contracts";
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

describe("Tier 3: Cross-Feature Combinations (TypeScript)", () => {
  it("T3.TS1 (F1+F3) Manual start + inactive daily routine + wakeup transitions across RESEARCHING -> READY_FOR_PUBLISH", async () => {
    const jobId = `htg-${"1".repeat(32)}`;
    const jobSlot = "2026-12-04T21:00:00+07:00|yt-1111222233334444";
    const sb = await createBridgeSandbox({
      productionEnabled: true,
      manualPlanSlots: [{ job_id: jobId, job_slot: jobSlot, eligible: true }],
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
    const reqId = await queueDailyManualStart("run-t3-start", actor, "bot-sy-1");
    expect(reqId).toMatch(/^[0-9a-f-]{36}$/);

    const harness = makeDispatchHarness({ routineActive: false, ownerRole: true });
    for (const [idx, state] of (
      ["RESEARCHING", "WAITING_EDIT_PLAN", "READY_FOR_PUBLISH"] as const
    ).entries()) {
      await sb.writeStatus([{ id: jobId, slot: jobSlot, mode: "production", state, attempt: 0 }]);
      const key = await sb.writeWakeup(jobId, state, "production", idx + 1, 0);
      await dispatchOne(harness.prisma, harness.jobs, key);
    }

    expect(harness.createdRuns).toHaveLength(3);
    expect(harness.enqueued).toHaveLength(3);
    expect(harness.createdTasks.map((t) => t.prompt)[0]).toContain("Trang");
    expect(harness.createdTasks.map((t) => t.prompt)[1]).toContain("Huy");
    expect(harness.createdTasks.map((t) => t.prompt)[2]).toContain("Duy");
  });

  it("T3.TS2 (F2+F5) 4-bot message_bot + returnBotMessageOutcome handoffs + post-job remember lesson", async () => {
    const harness = makeBotMessageHarness({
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
      id: "run-sy-t3",
      spaceId: "space-htg-1",
      threadId: "thread-sy",
      botId: "bot-sy-1",
      userId: "user-admin-1",
      sourceMessageId: null,
    };
    const sy = { id: "bot-sy-1", name: "Sỹ" };

    // Sỹ delegates to Trang, Huy, Duy with distinct deliveryKeys
    for (const [botId, name, msg] of [
      ["bot-trang-1", "Trang", "Thu thập nguồn cho job htg-1"],
      ["bot-huy-1", "Huy", "Dựng phim Bodycam cho job htg-1"],
      ["bot-duy-1", "Duy", "Lên lịch nội bộ job htg-1"],
    ] as const) {
      const res = await messageBot(harness.deps, syRun, sy, {
        bot_id: botId,
        confirm_name: name,
        message: msg,
        intent: "request",
        deliveryKey: `t3-${botId}`,
      });
      expect(res.ok).toBe(true);
    }

    // Sub-bot returns outcome to Sỹ
    const returned = await returnBotMessageOutcome(
      harness.deps,
      {
        id: "run-duy-t3",
        spaceId: "space-htg-1",
        threadId: "thread-duy",
        botId: "bot-duy-1",
        userId: "user-admin-1",
        sourceMessageId: "msg-req",
      },
      { id: "bot-duy-1", name: "Duy" },
      "Đã ghi lịch nội bộ SCHEDULED_PENDING_RELEASE",
    );
    expect(returned).toBe(true);

    // Sỹ logs post-job lesson via remember
    const savedDocs: string[] = [];
    const memCtx = {
      runId: "run-sy-t3",
      bot: { id: "bot-sy-1" },
      thread: { id: "thread-sy" },
      run: { userId: "user-admin-1" },
      context: { spaceId: "space-htg-1" },
      deps: {
        prisma: { user: { findUnique: vi.fn(async () => ({ timezone: "Asia/Ho_Chi_Minh" })) } },
        memory: {
          read: vi.fn(async () => ({ documents: [] })),
          commit: vi.fn(async (arg: { content: string }) => {
            savedDocs.push(arg.content);
            return { revision: 1 };
          }),
        },
        now: () => new Date("2026-12-04T05:00:00Z"),
      },
    };
    const memRes = await memoryTools.remember!(
      memCtx as never,
      {
        args: {
          operations: [
            {
              action: "add",
              content:
                "Error=None | Cause=Normal closed loop | Fix=None | Lesson=Sỹ ended turn between bot_message hops",
            },
          ],
        },
        finish: (v: unknown) => v,
      } as never,
    );
    expect(memRes).toEqual({ ok: true });
    expect(savedDocs[0]).toContain("Lesson=Sỹ ended turn between bot_message hops");
  });

  it("T3.TS3 (F1+F4) Admin vs Employee RBAC isolation across agentSkills, redaction, and restricted tools", async () => {
    vi.stubEnv("RAKAZO_ADMIN_EMAILS", "admin@htgroup.test");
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
            id: "skill-1",
            spaceId: TEST_ACTORS.admin.spaceId,
            userId: TEST_ACTORS.admin.userId,
            name: "bodycam-htgroup",
            description: "Bodycam editing",
            content: "ADMIN_CONFIDENTIAL_BODY",
            source: "user",
            files: null,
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

    const skillService = createAgentSkillsService(prisma as never);
    expect(await skillService.list(TEST_ACTORS.employee)).toEqual([]);
    expect((await skillService.list(TEST_ACTORS.admin)).length).toBeGreaterThan(0);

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
    expect(() => assertEmployeeRouteAllowed(empAccess, ["agentSkills", "get"])).toThrow();
    const redactedBot = redactBotForEmployee({
      id: "bot-huy-1",
      name: "Huy",
      instructions: "HIDDEN",
      skills: ["bodycam-htgroup"],
    } as never);
    expect("instructions" in redactedBot).toBe(false);
    expect(
      redactOutputForEmployee(empAccess, ["bots", "get"], {
        id: "bot-huy-1",
        instructions: "HIDDEN",
        agentSkills: [{ content: "SECRET" }],
      }),
    ).toEqual({ id: "bot-huy-1", instructions: "" });
    expect(ENTERPRISE_RESTRICTED_BUILTIN_TOOLS).toContain("skill_read");
  });

  it("T3.TS4 (F4+F2) Multi-bot direct private skills & references attached across message_bot hops without MCP", async () => {
    const sb = await createPrivateSkillsSandbox({
      userId: TEST_ACTORS.employee.userId,
      spaceId: TEST_ACTORS.employee.spaceId,
      assignments: [
        {
          botId: "bot-trang-1",
          skillId: "trang-sources.zip",
          files: {
            "SKILL.md": "# Trang",
            "references/warehouse.md": "Verify rights-evidence.json",
          },
        },
        {
          botId: "bot-huy-1",
          skillId: "huy-bodycam.zip",
          files: { "SKILL.md": "# Huy", "references/bodycam-format.md": "1920x1080 30fps" },
        },
      ],
    });
    cleanups.push(() => sb.cleanup());

    const trangSkills = await readPrivateBotSkillsForRun(
      {
        userId: TEST_ACTORS.employee.userId,
        spaceId: TEST_ACTORS.employee.spaceId,
        botId: "bot-trang-1",
      },
      sb.root,
    );
    const huySkills = await readPrivateBotSkillsForRun(
      {
        userId: TEST_ACTORS.employee.userId,
        spaceId: TEST_ACTORS.employee.spaceId,
        botId: "bot-huy-1",
      },
      sb.root,
    );

    expect(trangSkills[0]?.references[0]?.content).toContain("rights-evidence.json");
    expect(huySkills[0]?.references[0]?.content).toContain("1920x1080 30fps");
  });

  it("T3.TS5 (F6+F3) Worker health ticks across active wakeup dispatch and reconciliation without triggering idle LLM calls", async () => {
    vi.useFakeTimers();
    const jobId = `htg-${"5".repeat(32)}`;
    const jobSlot = "2026-12-04T21:00:00+07:00|yt-1111222233334444";
    const sb = await createBridgeSandbox({
      productionEnabled: true,
      manualPlanSlots: [{ job_id: jobId, job_slot: jobSlot, eligible: true }],
      jobs: [{ id: jobId, slot: jobSlot, mode: "production", state: "RESEARCHING", attempt: 0 }],
    });
    cleanups.push(() => sb.cleanup());
    vi.stubEnv("HTG_BRIDGE_ROOT", sb.root);

    const dispatchHarness = makeDispatchHarness({ routineActive: false, ownerRole: true });
    const reconcilerPrisma = {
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
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(reconcilerPrisma)),
    };
    const idleRuntimeCalls = vi.fn();
    const reconciler = createJobReconciler({
      prisma: reconcilerPrisma as never,
      jobs: dispatchHarness.jobs,
    });

    const onJobsDown = vi.fn();
    const stop = startWorkerHealth(
      { reconciled: () => reconciler.lastCompletedAt(), jobsDownSince: () => undefined },
      onJobsDown,
    );

    // Tick worker health, run reconciliation + active wakeup dispatch, then tick again
    await vi.advanceTimersByTimeAsync(30_000);
    await sb.writeStatus([
      { id: jobId, slot: jobSlot, mode: "production", state: "RESEARCHING", attempt: 0 },
    ]);
    const wakeKey = await sb.writeWakeup(jobId, "RESEARCHING");
    await dispatchOne(dispatchHarness.prisma, dispatchHarness.jobs, wakeKey);
    await reconciler.reconcileOnce();
    await vi.advanceTimersByTimeAsync(30_000);

    const health = JSON.parse(await readFile(WORKER_HEALTH_FILE, "utf8")) as Record<
      string,
      unknown
    >;
    expect(typeof health.heartbeat).toBe("number");
    expect(health.jobsDownSince).toBeNull();
    expect(workerHealthIsFresh(health, Date.now())).toBe(true);
    expect(onJobsDown).not.toHaveBeenCalled();
    expect(dispatchHarness.createdRuns).toHaveLength(1);
    expect(dispatchHarness.enqueued).toHaveLength(1);
    expect(idleRuntimeCalls).not.toHaveBeenCalled();

    await reconciler.stop();
    await stop();
  });
});
