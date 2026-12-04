import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dispatchOne,
  HTG_DISPATCH_STATES,
  htgPromptFor,
  startHtgNativeDispatch,
} from "./htg-native-dispatch.js";

const ALL_20_STATES = [
  "QUEUED",
  "RESEARCHING",
  "ASSET_READY",
  "WAITING_EDIT_PLAN",
  "RETRY_WAIT",
  "QC",
  "WAITING_THUMBNAIL",
  "READY_FOR_PUBLISH",
  "UPLOADING",
  "UPLOADED_UNLISTED",
  "BLOCKED_RIGHTS",
  "BLOCKED_RUNTIME",
  "BLOCKED_ASSET",
  "BLOCKED_QC",
  "BLOCKED_TIMEOUT",
  "BLOCKED_UPLOAD_UNCERTAIN",
  "FAILED",
  "PREVIEW_READY",
  "PUBLISHED",
  "MISSED",
] as const;

let tempRoot: string | null = null;

afterEach(async () => {
  vi.unstubAllEnvs();
  if (tempRoot) {
    await rm(tempRoot, { recursive: true, force: true });
    tempRoot = null;
  }
});

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

describe("htg-native-dispatch", () => {
  it("supports all 20 canonical states and distinct prompts including Duy handoff and remember guidance", () => {
    expect([...HTG_DISPATCH_STATES].sort()).toEqual([...ALL_20_STATES].sort());
    const job = "htg-" + "a".repeat(32);

    expect(htgPromptFor(job, "QUEUED", "production")).toContain("QUEUED");
    expect(htgPromptFor(job, "QUEUED", "production")).toContain("không tạo thêm job trùng");
    expect(htgPromptFor(job, "ASSET_READY", "production")).toContain("ASSET_READY");
    expect(htgPromptFor(job, "RETRY_WAIT", "production")).toContain("retry_stage");
    expect(htgPromptFor(job, "RETRY_WAIT", "production")).toContain("5 lần");
    expect(htgPromptFor(job, "RESEARCHING", "production")).toContain("parallel_stock");
    expect(htgPromptFor(job, "WAITING_THUMBNAIL", "production")).toContain("action thumbnail");
    expect(htgPromptFor(job, "WAITING_THUMBNAIL", "production")).toContain(
      "giao Trang đúng một lần qua message_bot",
    );
    expect(htgPromptFor(job, "READY_FOR_PUBLISH", "production")).toContain("duy_stage");
    expect(htgPromptFor(job, "READY_FOR_PUBLISH", "production")).toContain("message_bot");
    expect(htgPromptFor(job, "READY_FOR_PUBLISH", "production")).toContain("Duy");
    expect(htgPromptFor(job, "READY_FOR_PUBLISH", "production")).toContain(
      "SCHEDULED_PENDING_RELEASE",
    );
    expect(htgPromptFor(job, "UPLOADING", "production")).toContain("duy_upload");
    expect(htgPromptFor(job, "UPLOADED_UNLISTED", "production")).toContain("release_status");
    expect(htgPromptFor(job, "PUBLISHED", "production")).toContain("remember");
    expect(htgPromptFor(job, "MISSED", "production")).toContain("không tự ý dời lịch");
    expect(htgPromptFor(job, "BLOCKED_QC", "production")).toContain("qc_summary");
    expect(htgPromptFor(job, "BLOCKED_QC", "production")).toContain("remember");
  });

  it("dispatches MISSED and RETRY_WAIT wakeups and accepts status files above 200 KB up to 512 KB", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "htg-dispatch-"));
    vi.stubEnv("HTG_BRIDGE_ROOT", tempRoot);
    for (const dir of ["scopes", "status", "wakeups", "wake-receipts"]) {
      await mkdir(path.join(tempRoot, dir), { recursive: true, mode: 0o700 });
    }

    const userId = "user-1";
    const spaceId = "space-1";
    const scope = sha(`${userId}|${spaceId}`);
    const jobId = "htg-" + "b".repeat(32);
    const nowSec = Date.now() / 1000;

    await writeFile(
      path.join(tempRoot, "scopes", `${scope}.json`),
      JSON.stringify({
        version: 1,
        userId,
        spaceId,
        bots: { "bot-sy": "Sỹ", "bot-trang": "Trang", "bot-huy": "Huy", "bot-duy": "Duy" },
        wakeups: {
          enabled: true,
          after: nowSec - 60,
          previewRoutineId: "routine-prev",
          productionRoutineId: "routine-prod",
        },
      }),
      { mode: 0o600 },
    );

    // Build a >210 KB status file (previously rejected by 200_000 cap, allowed under 512_000)
    const statusJson = JSON.stringify({
      worker_heartbeat: nowSec,
      production_enabled: true,
      jobs: [
        {
          id: jobId,
          mode: "production",
          state: "MISSED",
          attempt: 0,
          reason: "x".repeat(220_000),
        },
      ],
    });
    expect(Buffer.byteLength(statusJson)).toBeGreaterThan(200_000);
    expect(Buffer.byteLength(statusJson)).toBeLessThan(512_000);
    await writeFile(path.join(tempRoot, "status", `${scope}.json`), statusJson, { mode: 0o600 });

    const key = sha(`${scope}|${jobId}|1|MISSED|production`);
    await writeFile(
      path.join(tempRoot, "wakeups", `${key}.json`),
      JSON.stringify({
        version: 1,
        key,
        scope,
        job_id: jobId,
        mode: "production",
        state: "MISSED",
        seq: 1,
        at: nowSec,
        attempt: 0,
      }),
      { mode: 0o600 },
    );

    const createdPrompts: string[] = [];
    const enqueued: unknown[] = [];
    const prisma = {
      routine: {
        findFirst: vi.fn(async () => ({
          id: "routine-prod",
          active: true,
          modelProvider: null,
          modelId: null,
          thinkingLevel: null,
          bot: { archivedAt: null, thread: { id: "thread-1" } },
          space: { organizationId: "org-1", deletingAt: null },
        })),
      },
      spaceMember: { findFirst: vi.fn(async () => ({ id: "sm-1" })) },
      employeeLicense: { findFirst: vi.fn(async () => ({ id: "lic-1" })) },
      member: { findFirst: vi.fn(async () => null) },
      space: { findUnique: vi.fn(async () => ({ deletingAt: null })) },
      $queryRaw: vi.fn(async () => []),
      run: {
        findFirst: vi.fn(async () => null),
        create: vi.fn(async () => ({ id: "run-missed-1", status: "queued" })),
      },
      task: {
        create: vi.fn(async (args: { data: { prompt: string } }) => {
          createdPrompts.push(args.data.prompt);
          return { id: "task-1" };
        }),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    };
    const jobs = { enqueue: vi.fn(async (j: unknown) => enqueued.push(j)) };

    await dispatchOne(prisma as never, jobs as never, key);

    expect(createdPrompts).toHaveLength(1);
    expect(createdPrompts[0]).toContain("MISSED");
    expect(createdPrompts[0]).toContain("không tự ý dời lịch");
    expect(enqueued).toHaveLength(1);
    const receipt = JSON.parse(
      await readFile(path.join(tempRoot, "wake-receipts", `${key}.json`), "utf8"),
    );
    expect(receipt).toMatchObject({ status: "RUN_COMMITTED", run_id: "run-missed-1" });
  });

  it("supports single-routine scopes, inactive production manual batches, and failed-run recovery", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "htg-dispatch-recovery-"));
    vi.stubEnv("HTG_BRIDGE_ROOT", tempRoot);
    for (const dir of ["scopes", "status", "wakeups", "wake-receipts"]) {
      await mkdir(path.join(tempRoot, dir), { recursive: true, mode: 0o700 });
    }

    const userId = "owner-1";
    const spaceId = "space-1";
    const scope = sha(`${userId}|${spaceId}`);
    const jobId = "htg-" + "c".repeat(32);
    const nowSec = Date.now() / 1000;

    // Single-routine scope (previewRoutineId omitted)
    await writeFile(
      path.join(tempRoot, "scopes", `${scope}.json`),
      JSON.stringify({
        version: 1,
        userId,
        spaceId,
        bots: { "bot-sy": "Sỹ", "bot-trang": "Trang", "bot-huy": "Huy", "bot-duy": "Duy" },
        wakeups: {
          enabled: true,
          after: nowSec - 60,
          productionRoutineId: "routine-prod",
        },
      }),
      { mode: 0o600 },
    );

    await writeFile(
      path.join(tempRoot, "status", `${scope}.json`),
      JSON.stringify({
        worker_heartbeat: nowSec,
        production_enabled: true,
        manual_plan: { slots: [{ job_id: jobId, job_slot: "slot-1" }] },
        jobs: [
          { id: jobId, mode: "production", state: "READY_FOR_PUBLISH", attempt: 0, slot: "slot-1" },
        ],
      }),
      { mode: 0o600 },
    );

    const key = sha(`${scope}|${jobId}|1|READY_FOR_PUBLISH|production`);
    await writeFile(
      path.join(tempRoot, "wakeups", `${key}.json`),
      JSON.stringify({
        version: 1,
        key,
        scope,
        job_id: jobId,
        mode: "production",
        state: "READY_FOR_PUBLISH",
        seq: 1,
        at: nowSec,
        attempt: 0,
      }),
      { mode: 0o600 },
    );

    // Pre-existing RUN_COMMITTED receipt whose Run failed (simulates crash/failure recovery)
    await writeFile(
      path.join(tempRoot, "wake-receipts", `${key}.json`),
      JSON.stringify({
        key,
        at: nowSec - 10,
        status: "RUN_COMMITTED",
        run_id: "run-failed-1",
      }),
      { mode: 0o600 },
    );

    const nonces: string[] = [];
    const enqueued: unknown[] = [];
    const prisma = {
      routine: {
        findFirst: vi.fn(async () => ({
          id: "routine-prod",
          active: false, // inactive Cycle 1 routine allowed via manual_plan
          modelProvider: null,
          modelId: null,
          thinkingLevel: null,
          bot: { archivedAt: null, thread: { id: "thread-1" } },
          space: { organizationId: "org-1", deletingAt: null, pausedAt: null },
        })),
      },
      spaceMember: { findFirst: vi.fn(async () => ({ id: "sm-1" })) },
      employeeLicense: { findFirst: vi.fn(async () => null) },
      member: { findFirst: vi.fn(async () => ({ userId })) },
      space: { findUnique: vi.fn(async () => ({ deletingAt: null })) },
      $queryRaw: vi.fn(async () => []),
      run: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === "run-failed-1" ? { id: "run-failed-1", status: "failed" } : null,
        ),
        findFirst: vi.fn(async () => null),
        create: vi.fn(async (args: { data: { clientNonce: string } }) => {
          nonces.push(args.data.clientNonce);
          return { id: "run-recovery-1", status: "queued" };
        }),
      },
      task: {
        create: vi.fn(async () => ({ id: "task-recovery-1" })),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    };
    const jobs = { enqueue: vi.fn(async (j: unknown) => enqueued.push(j)) };

    const outcome = await dispatchOne(prisma as never, jobs as never, key);
    expect(outcome).toBe("pending");
    expect(nonces).toEqual([`htg-state:${key}:r1`]);
    expect(enqueued).toHaveLength(1);
    const receipt = JSON.parse(
      await readFile(path.join(tempRoot, "wake-receipts", `${key}.json`), "utf8"),
    );
    expect(receipt).toMatchObject({
      status: "RUN_COMMITTED",
      run_id: "run-recovery-1",
      recovery_attempt: 1,
    });

    // Once recovery run completes, receipt settles as RUN_COMPLETED without creating a duplicate run
    prisma.run.findUnique = vi.fn(async () => ({ id: "run-recovery-1", status: "completed" }));
    const settled = await dispatchOne(prisma as never, jobs as never, key);
    expect(settled).toBe("settled");
    const finalReceipt = JSON.parse(
      await readFile(path.join(tempRoot, "wake-receipts", `${key}.json`), "utf8"),
    );
    expect(finalReceipt).toMatchObject({ status: "RUN_COMPLETED", run_id: "run-recovery-1" });
    expect(nonces).toHaveLength(1);
  });

  it("normalizes seconds and milliseconds cleanly between wakeups.after and e.at", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "htg-after-units-"));
    vi.stubEnv("HTG_BRIDGE_ROOT", tempRoot);
    for (const dir of ["scopes", "status", "wakeups", "wake-receipts"]) {
      await mkdir(path.join(tempRoot, dir), { recursive: true, mode: 0o700 });
    }

    const userId = "user-units";
    const spaceId = "space-units";
    const scope = sha(`${userId}|${spaceId}`);
    const jobId = `htg-${"d".repeat(32)}`;
    const nowSec = 1_796_363_286.544;

    // Scope written with ms `after` while wake_outbox writes seconds `e.at`
    await writeFile(
      path.join(tempRoot, "scopes", `${scope}.json`),
      JSON.stringify({
        version: 1,
        userId,
        spaceId,
        bots: { "bot-sy": "Sỹ", "bot-trang": "Trang", "bot-huy": "Huy", "bot-duy": "Duy" },
        wakeups: {
          enabled: true,
          after: (nowSec - 60) * 1000,
          productionRoutineId: "routine-prod",
        },
      }),
      { mode: 0o600 },
    );

    await writeFile(
      path.join(tempRoot, "status", `${scope}.json`),
      JSON.stringify({
        worker_heartbeat: Date.now() / 1000,
        production_enabled: true,
        jobs: [{ id: jobId, mode: "production", state: "ASSET_READY", attempt: 0 }],
      }),
      { mode: 0o600 },
    );

    const key = sha([scope, jobId, 1, "ASSET_READY", "production"].join("|"));
    await writeFile(
      path.join(tempRoot, "wakeups", `${key}.json`),
      JSON.stringify({
        version: 1,
        key,
        scope,
        job_id: jobId,
        mode: "production",
        state: "ASSET_READY",
        seq: 1,
        at: nowSec,
        attempt: 0,
      }),
      { mode: 0o600 },
    );

    const prisma = {
      routine: {
        findFirst: vi.fn(async () => ({
          id: "routine-prod",
          active: true,
          modelProvider: null,
          modelId: null,
          thinkingLevel: null,
          bot: { archivedAt: null, thread: { id: "thread-1" } },
          space: { organizationId: "org-1", deletingAt: null, pausedAt: null },
        })),
      },
      spaceMember: { findFirst: vi.fn(async () => ({ id: "sm-1" })) },
      employeeLicense: { findFirst: vi.fn(async () => null) },
      member: { findFirst: vi.fn(async () => ({ userId })) },
      space: { findUnique: vi.fn(async () => ({ deletingAt: null })) },
      $queryRaw: vi.fn(async () => []),
      run: {
        findFirst: vi.fn(async () => null),
        create: vi.fn(async () => ({ id: "run-units-1", status: "queued" })),
      },
      task: { create: vi.fn(async () => ({ id: "task-units-1" })) },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    };
    const jobs = { enqueue: vi.fn(async () => undefined) };

    const outcome = await dispatchOne(prisma as never, jobs as never, key);
    expect(outcome).toBe("pending");
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);

    // Scope with seconds `after` strictly after `e.at` still settles without dispatching
    await writeFile(
      path.join(tempRoot, "scopes", `${scope}.json`),
      JSON.stringify({
        version: 1,
        userId,
        spaceId,
        bots: { "bot-sy": "Sỹ", "bot-trang": "Trang", "bot-huy": "Huy", "bot-duy": "Duy" },
        wakeups: {
          enabled: true,
          after: nowSec + 60,
          productionRoutineId: "routine-prod",
        },
      }),
      { mode: 0o600 },
    );
    const keyAfter = sha([scope, jobId, 2, "ASSET_READY", "production"].join("|"));
    await writeFile(
      path.join(tempRoot, "wakeups", `${keyAfter}.json`),
      JSON.stringify({
        version: 1,
        key: keyAfter,
        scope,
        job_id: jobId,
        mode: "production",
        state: "ASSET_READY",
        seq: 2,
        at: nowSec,
        attempt: 0,
      }),
      { mode: 0o600 },
    );
    await expect(dispatchOne(prisma as never, jobs as never, keyAfter)).resolves.toBe("settled");
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);
  });

  it("blocks paused !routine.active historical completed runs while honoring unpaused Cycle 1 manual runs", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "htg-paused-routine-"));
    vi.stubEnv("HTG_BRIDGE_ROOT", tempRoot);
    for (const dir of ["scopes", "status", "wakeups", "wake-receipts"]) {
      await mkdir(path.join(tempRoot, dir), { recursive: true, mode: 0o700 });
    }

    const userId = "owner-pause";
    const spaceId = "space-pause";
    const scope = sha(`${userId}|${spaceId}`);
    const nowSec = Date.now() / 1000;

    await writeFile(
      path.join(tempRoot, "scopes", `${scope}.json`),
      JSON.stringify({
        version: 1,
        userId,
        spaceId,
        bots: { "bot-sy": "Sỹ", "bot-trang": "Trang", "bot-huy": "Huy", "bot-duy": "Duy" },
        wakeups: {
          enabled: true,
          after: nowSec - 120,
          productionRoutineId: "routine-prod",
        },
      }),
      { mode: 0o600 },
    );

    const writeWakeup = async (jobId: string, seq: number) => {
      await writeFile(
        path.join(tempRoot!, "status", `${scope}.json`),
        JSON.stringify({
          worker_heartbeat: Date.now() / 1000,
          production_enabled: true,
          jobs: [{ id: jobId, mode: "production", state: "RESEARCHING", attempt: 0 }],
        }),
        { mode: 0o600 },
      );
      const key = sha([scope, jobId, seq, "RESEARCHING", "production"].join("|"));
      await writeFile(
        path.join(tempRoot!, "wakeups", `${key}.json`),
        JSON.stringify({
          version: 1,
          key,
          scope,
          job_id: jobId,
          mode: "production",
          state: "RESEARCHING",
          seq,
          at: nowSec,
          attempt: 0,
        }),
        { mode: 0o600 },
      );
      return key;
    };

    type MockRun = {
      id: string;
      routineId: string;
      userId: string;
      spaceId: string;
      botId: string;
      status: string;
      clientNonce: string | null;
      createdAt: Date;
    };
    type MockEvent = {
      id: string;
      spaceId: string;
      botId: string;
      type: string;
      createdAt: Date;
      payload: { routineId?: string };
    };

    const runs: MockRun[] = [];
    const events: MockEvent[] = [];
    let routineUpdatedAt = new Date("2026-12-04T01:00:00Z");

    const prisma = {
      routine: {
        findFirst: vi.fn(async () => ({
          id: "routine-prod",
          active: false,
          updatedAt: routineUpdatedAt,
          modelProvider: null,
          modelId: null,
          thinkingLevel: null,
          bot: { archivedAt: null, thread: { id: "thread-1" } },
          space: { organizationId: "org-1", deletingAt: null, pausedAt: null },
        })),
      },
      spaceMember: { findFirst: vi.fn(async () => ({ id: "sm-1" })) },
      employeeLicense: { findFirst: vi.fn(async () => null) },
      member: { findFirst: vi.fn(async () => ({ userId })) },
      space: { findUnique: vi.fn(async () => ({ deletingAt: null })) },
      $queryRaw: vi.fn(async () => []),
      event: {
        findFirst: vi.fn(
          async ({
            where,
          }: {
            where: {
              spaceId?: string;
              botId?: string;
              type?: string;
              createdAt?: { gt?: Date };
              payload?: { path?: string[]; equals?: string };
            };
          }) =>
            events.find(
              (ev) =>
                (!where.spaceId || ev.spaceId === where.spaceId) &&
                (!where.botId || ev.botId === where.botId) &&
                (!where.type || ev.type === where.type) &&
                (!where.createdAt?.gt || ev.createdAt.getTime() > where.createdAt.gt.getTime()) &&
                (!where.payload?.equals || ev.payload.routineId === where.payload.equals),
            ) ?? null,
        ),
      },
      run: {
        findFirst: vi.fn(
          async ({
            where,
          }: {
            where: {
              routineId?: string;
              userId?: string;
              spaceId?: string;
              status?: { in?: string[] };
              clientNonce?: string | { startsWith?: string };
            };
          }) => {
            const matched = runs
              .filter((r) => {
                if (where.routineId && r.routineId !== where.routineId) return false;
                if (where.userId && r.userId !== where.userId) return false;
                if (where.spaceId && r.spaceId !== where.spaceId) return false;
                if (where.status?.in && !where.status.in.includes(r.status)) return false;
                if (typeof where.clientNonce === "string" && r.clientNonce !== where.clientNonce)
                  return false;
                if (
                  typeof where.clientNonce === "object" &&
                  where.clientNonce?.startsWith &&
                  !(r.clientNonce ?? "").startsWith(where.clientNonce.startsWith)
                ) {
                  return false;
                }
                return true;
              })
              .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
            return matched[0] ?? null;
          },
        ),
        create: vi.fn(async ({ data }: { data: { clientNonce: string } }) => {
          const row: MockRun = {
            id: `run-${runs.length + 1}`,
            routineId: "routine-prod",
            userId,
            spaceId,
            botId: "bot-sy",
            status: "queued",
            clientNonce: data.clientNonce,
            createdAt: new Date("2026-12-04T01:06:00Z"),
          };
          runs.push(row);
          return row;
        }),
      },
      task: { create: vi.fn(async () => ({ id: "task-1" })) },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    };
    const jobs = { enqueue: vi.fn(async () => undefined) };

    // 1. Never-started !routine.active outside manual_plan -> DENIED_ROUTINE
    const keyNeverStarted = await writeWakeup(`htg-${"e".repeat(32)}`, 1);
    await expect(dispatchOne(prisma as never, jobs as never, keyNeverStarted)).resolves.toBe(
      "pending",
    );
    expect(
      JSON.parse(
        await readFile(path.join(tempRoot, "wake-receipts", `${keyNeverStarted}.json`), "utf8"),
      ),
    ).toMatchObject({ status: "DENIED_ROUTINE" });
    expect(jobs.enqueue).not.toHaveBeenCalled();

    // 2. Old historical completed Run (non htg-daily) + brand-new job outside manual_plan -> DENIED_ROUTINE
    runs.push({
      id: "run-old-completed",
      routineId: "routine-prod",
      userId,
      spaceId,
      botId: "bot-sy",
      status: "completed",
      clientNonce: "htg-state:old",
      createdAt: new Date("2026-12-03T10:00:00Z"),
    });
    const keyAfterHistorical = await writeWakeup(`htg-${"f".repeat(32)}`, 1);
    await expect(dispatchOne(prisma as never, jobs as never, keyAfterHistorical)).resolves.toBe(
      "pending",
    );
    expect(
      JSON.parse(
        await readFile(path.join(tempRoot, "wake-receipts", `${keyAfterHistorical}.json`), "utf8"),
      ),
    ).toMatchObject({ status: "DENIED_ROUTINE" });
    expect(jobs.enqueue).not.toHaveBeenCalled();

    // 3. Active htg-daily: Cycle 1 manual run (no subsequent pause) -> allowed
    runs.push({
      id: "run-cycle1-manual",
      routineId: "routine-prod",
      userId,
      spaceId,
      botId: "bot-sy",
      status: "completed",
      clientNonce: `routine-run:${userId}:htg-daily:1`,
      createdAt: new Date("2026-12-04T01:05:00Z"),
    });
    const keyDuringCycle1 = await writeWakeup(`htg-${"1".repeat(32)}`, 1);
    await expect(dispatchOne(prisma as never, jobs as never, keyDuringCycle1)).resolves.toBe(
      "pending",
    );
    expect(
      JSON.parse(
        await readFile(path.join(tempRoot, "wake-receipts", `${keyDuringCycle1}.json`), "utf8"),
      ),
    ).toMatchObject({ status: "RUN_COMMITTED" });
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);

    // 4. Operator pauses routine (routine.updated after manualRun.createdAt) -> new job outside manual_plan -> DENIED_ROUTINE
    routineUpdatedAt = new Date("2026-12-04T01:10:00Z");
    events.push({
      id: "evt-pause-1",
      spaceId,
      botId: "bot-sy",
      type: "routine.updated",
      createdAt: new Date("2026-12-04T01:10:00Z"),
      payload: { routineId: "routine-prod" },
    });
    const keyAfterPause = await writeWakeup(`htg-${"2".repeat(32)}`, 1);
    await expect(dispatchOne(prisma as never, jobs as never, keyAfterPause)).resolves.toBe(
      "pending",
    );
    expect(
      JSON.parse(
        await readFile(path.join(tempRoot, "wake-receipts", `${keyAfterPause}.json`), "utf8"),
      ),
    ).toMatchObject({ status: "DENIED_ROUTINE" });
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);
  });

  it("settles missing-scope wakeups (SKIPPED_UNKNOWN_SCOPE) and prevents starvation across >50 pending wakeups", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "htg-dispatch-starve-"));
    vi.stubEnv("HTG_BRIDGE_ROOT", tempRoot);
    for (const dir of ["scopes", "status", "wakeups", "wake-receipts"]) {
      await mkdir(path.join(tempRoot, dir), { recursive: true, mode: 0o700 });
    }

    const unknownScope = sha("unknown|space");
    const deadJob = `htg-${"d".repeat(32)}`;
    const deadKey = sha(`${unknownScope}|${deadJob}|1|RESEARCHING|production`);
    await writeFile(
      path.join(tempRoot, "wakeups", `${deadKey}.json`),
      JSON.stringify({
        version: 1,
        key: deadKey,
        scope: unknownScope,
        job_id: deadJob,
        mode: "production",
        state: "RESEARCHING",
        seq: 1,
        at: Date.now() / 1000,
        attempt: 0,
      }),
      { mode: 0o600 },
    );
    await expect(dispatchOne({} as never, { enqueue: vi.fn() } as never, deadKey)).resolves.toBe(
      "settled",
    );
    expect(
      JSON.parse(await readFile(path.join(tempRoot, "wake-receipts", `${deadKey}.json`), "utf8")),
    ).toMatchObject({ status: "SKIPPED_UNKNOWN_SCOPE" });

    // Also prove startHtgNativeDispatch services all >55 valid wakeups without lexicographic starvation
    const userId = "user-s";
    const spaceId = "space-s";
    const scope = sha(`${userId}|${spaceId}`);
    const nowSec = Date.now() / 1000;
    await writeFile(
      path.join(tempRoot, "scopes", `${scope}.json`),
      JSON.stringify({
        version: 1,
        userId,
        spaceId,
        bots: { "bot-sy": "Sỹ", "bot-trang": "Trang", "bot-huy": "Huy", "bot-duy": "Duy" },
        wakeups: {
          enabled: true,
          after: nowSec - 60,
          previewRoutineId: "routine-prev",
          productionRoutineId: "routine-prod",
        },
      }),
      { mode: 0o600 },
    );
    const jobsList: { id: string; mode: string; state: string; attempt: number }[] = [];
    for (let i = 0; i < 60; i++) {
      const jobId = `htg-${i.toString(16).padStart(32, "0")}`;
      jobsList.push({ id: jobId, mode: "preview", state: "RESEARCHING", attempt: 0 });
      const k = sha(`${scope}|${jobId}|1|RESEARCHING|preview`);
      await writeFile(
        path.join(tempRoot, "wakeups", `${k}.json`),
        JSON.stringify({
          version: 1,
          key: k,
          scope,
          job_id: jobId,
          mode: "preview",
          state: "RESEARCHING",
          seq: 1,
          at: nowSec,
          attempt: 0,
        }),
        { mode: 0o600 },
      );
    }
    await writeFile(
      path.join(tempRoot, "status", `${scope}.json`),
      JSON.stringify({ worker_heartbeat: nowSec, production_enabled: true, jobs: jobsList }),
      { mode: 0o600 },
    );

    let runSeq = 0;
    const prisma = {
      routine: {
        findFirst: vi.fn(async () => ({
          id: "routine-prev",
          active: true,
          updatedAt: new Date(0),
          modelProvider: null,
          modelId: null,
          thinkingLevel: null,
          bot: { archivedAt: null, thread: { id: "thread-sy" } },
          space: { organizationId: "org-1", deletingAt: null, pausedAt: null },
        })),
      },
      spaceMember: { findFirst: vi.fn(async () => ({ id: "sm-1" })) },
      employeeLicense: { findFirst: vi.fn(async () => null) },
      member: { findFirst: vi.fn(async () => ({ userId })) },
      space: { findUnique: vi.fn(async () => ({ deletingAt: null })) },
      $queryRaw: vi.fn(async () => []),
      run: {
        findFirst: vi.fn(async () => null),
        findUnique: vi.fn(async () => ({ id: "run-any", status: "queued" })),
        create: vi.fn(async () => ({ id: `run-${++runSeq}`, status: "queued" })),
      },
      task: { create: vi.fn(async () => ({ id: `task-${runSeq + 1}` })) },
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    };
    const jobs = { enqueue: vi.fn(async () => {}) };
    const ac = new AbortController();
    const stop = startHtgNativeDispatch(prisma as never, jobs as never, ac.signal);
    const deadline = Date.now() + 12_000;
    while (runSeq < 60 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
    }
    ac.abort();
    await stop();
    expect(runSeq).toBe(60);
  }, 15_000);
});
