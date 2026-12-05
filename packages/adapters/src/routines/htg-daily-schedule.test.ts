import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { armDailyScheduleAfterCycle1 } from "./htg-daily-schedule.js";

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

describe("armDailyScheduleAfterCycle1", () => {
  it("arms recurring schedule only when Cycle 1 is COMPLETE and not manually paused", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "htg-daily-schedule-"));
    vi.stubEnv("HTG_BRIDGE_ROOT", tempRoot);
    await mkdir(path.join(tempRoot, "scopes"), { recursive: true, mode: 0o700 });
    await mkdir(path.join(tempRoot, "status"), { recursive: true, mode: 0o700 });

    const userId = "owner-1";
    const spaceId = "space-1";
    const botId = "bot-sy";
    const scope = sha(`${userId}|${spaceId}`);
    const nowSec = Date.now() / 1000;

    await writeFile(
      path.join(tempRoot, "scopes", `${scope}.json`),
      JSON.stringify({
        version: 1,
        userId,
        spaceId,
        bots: { [botId]: "Sỹ", "b-2": "Trang", "b-3": "Huy", "b-4": "Duy" },
      }),
      { mode: 0o600 },
    );

    const routineRow = {
      id: "routine-daily-1",
      userId,
      spaceId,
      botId,
      threadId: "thread-sy",
      name: "HT-GROUP — Điều phối sản xuất hằng ngày 06:00",
      crons: ["0 6 * * *"],
      timezone: "Asia/Ho_Chi_Minh",
      endsAt: null,
      updatedAt: new Date("2026-12-04T01:00:00Z"),
      bot: { archivedAt: null, thread: { id: "thread-sy" } },
      space: { deletingAt: null, pausedAt: null },
    };

    const enqueued: unknown[] = [];
    const appended: unknown[] = [];
    let manualUpdatedEvent: { id: string } | null = null;
    const prisma = {
      routine: {
        findMany: vi.fn(async () => [routineRow]),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      run: {
        findFirst: vi.fn(async () => ({
          id: "run-cycle1",
          createdAt: new Date("2026-12-04T01:05:00Z"),
        })),
      },
      event: {
        findFirst: vi.fn(async () => manualUpdatedEvent),
      },
    };
    const jobs = { enqueue: vi.fn(async (job: unknown) => enqueued.push(job)) };
    const events = { append: vi.fn(async (ev: unknown) => appended.push(ev)) };

    // 1. While job is still RUNNING -> does NOT arm
    await writeFile(
      path.join(tempRoot, "status", `${scope}.json`),
      JSON.stringify({
        worker_heartbeat: nowSec,
        production_enabled: true,
        manual_plan: { status: "READY", slots: [{ job_slot: "slot-1" }] },
        jobs: [{ mode: "production", slot: "slot-1", state: "QC" }],
      }),
      { mode: 0o600 },
    );
    expect(
      await armDailyScheduleAfterCycle1({
        prisma: prisma as never,
        jobs: jobs as never,
        events: events as never,
      }),
    ).toBe(0);
    expect(prisma.routine.updateMany).not.toHaveBeenCalled();

    // 2. When COMPLETE and operator manually paused after Cycle 1 start -> does NOT arm
    await writeFile(
      path.join(tempRoot, "status", `${scope}.json`),
      JSON.stringify({
        worker_heartbeat: nowSec,
        production_enabled: true,
        manual_plan: { status: "READY", slots: [{ job_slot: "slot-1" }] },
        jobs: [
          {
            mode: "production",
            slot: "slot-1",
            state: "READY_FOR_PUBLISH",
            internal_schedule_verified: true,
          },
        ],
      }),
      { mode: 0o600 },
    );
    manualUpdatedEvent = { id: "evt-manual-pause" };
    expect(
      await armDailyScheduleAfterCycle1({
        prisma: prisma as never,
        jobs: jobs as never,
        events: events as never,
      }),
    ).toBe(0);
    expect(prisma.routine.updateMany).not.toHaveBeenCalled();

    // 3. When COMPLETE and no post-start routine.updated -> arms routine, enqueues wakeup, appends event
    manualUpdatedEvent = null;
    expect(
      await armDailyScheduleAfterCycle1({
        prisma: prisma as never,
        jobs: jobs as never,
        events: events as never,
      }),
    ).toBe(1);
    expect(prisma.routine.updateMany).toHaveBeenCalledWith({
      where: { id: "routine-daily-1", active: false, updatedAt: routineRow.updatedAt },
      data: { active: true, nextRunAt: expect.any(Date), resumeOnRestore: false },
    });
    expect(enqueued).toHaveLength(1);
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      type: "routine.updated",
      payload: { routineId: "routine-daily-1", active: true, source: "cycle1_complete" },
    });
  });
});
