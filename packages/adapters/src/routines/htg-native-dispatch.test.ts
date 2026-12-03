import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchOne, HTG_DISPATCH_STATES, htgPromptFor } from "./htg-native-dispatch.js";

const ALL_18_STATES = [
  "QUEUED",
  "RESEARCHING",
  "WAITING_EDIT_PLAN",
  "RETRY_WAIT",
  "QC",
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
  it("supports all 18 canonical states and distinct prompts for new states", () => {
    expect([...HTG_DISPATCH_STATES].sort()).toEqual([...ALL_18_STATES].sort());
    const job = "htg-" + "a".repeat(32);

    expect(htgPromptFor(job, "QUEUED", "production")).toContain("QUEUED");
    expect(htgPromptFor(job, "QUEUED", "production")).toContain("không tạo thêm job trùng");
    expect(htgPromptFor(job, "RETRY_WAIT", "production")).toContain("retry_stage");
    expect(htgPromptFor(job, "RETRY_WAIT", "production")).toContain("5 lần");
    expect(htgPromptFor(job, "READY_FOR_PUBLISH", "production")).toContain("duy_stage");
    expect(htgPromptFor(job, "UPLOADING", "production")).toContain("duy_upload");
    expect(htgPromptFor(job, "UPLOADED_UNLISTED", "production")).toContain("release_status");
    expect(htgPromptFor(job, "MISSED", "production")).toContain("không tự ý dời lịch");
    expect(htgPromptFor(job, "BLOCKED_QC", "production")).toContain("qc_summary");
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
});
