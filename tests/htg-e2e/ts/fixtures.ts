import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import type { ExecutorDeps } from "@internal/adapters/runs/executor/executor-deps.js";
import type { JobPublisher } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { vi } from "vitest";

export const TEST_ACTORS = {
  admin: {
    userId: "user-admin-1",
    spaceId: "space-htg-1",
    email: "admin@htgroup.test",
    isDeploymentOwner: true,
  } satisfies Actor,
  employee: {
    userId: "user-emp-1",
    spaceId: "space-htg-1",
    email: "employee@htgroup.test",
    isDeploymentOwner: false,
  } satisfies Actor,
};

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Pure Node.js Store-method ZIP builder compatible with fflate.unzipSync
 * (avoids importing fflate directly from outside workspace packages).
 */
export function buildZipBuffer(files: Record<string, string>): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.from(content, "utf8");
    const crc = crc32(dataBuf) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralSize = centralParts.reduce((sum, buf) => sum + buf.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...localParts, ...centralParts, eocd]));
}

export interface ManualPlanSlotInput {
  job_id?: string;
  job_slot: string;
  job_state?: string;
  eligible?: boolean;
  upload_complete_by?: string;
}

export async function createBridgeSandbox(
  options: {
    userId?: string;
    spaceId?: string;
    previewRoutineId?: string;
    productionRoutineId?: string;
    singleRoutineOnly?: boolean;
    productionEnabled?: boolean;
    jobs?: Array<{ id: string; mode: string; state: string; attempt: number; slot?: string }>;
    manualPlanSlots?: ManualPlanSlotInput[];
  } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "htg-e2e-ts-bridge-"));
  for (const dir of ["scopes", "status", "requests", "receipts", "wakeups", "wake-receipts"]) {
    await mkdir(path.join(root, dir), { recursive: true, mode: 0o700 });
  }
  const userId = options.userId ?? TEST_ACTORS.admin.userId;
  const spaceId = options.spaceId ?? TEST_ACTORS.admin.spaceId;
  const scope = sha256Hex(`${userId}|${spaceId}`);
  const nowSec = Date.now() / 1000;
  const vietnamDay = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);

  const wakeupsCfg = options.singleRoutineOnly
    ? {
        enabled: true,
        after: nowSec - 60,
        productionRoutineId: options.productionRoutineId ?? "routine-daily-1",
      }
    : {
        enabled: true,
        after: nowSec - 60,
        previewRoutineId: options.previewRoutineId ?? "routine-preview-1",
        productionRoutineId: options.productionRoutineId ?? "routine-daily-1",
      };

  await writeFile(
    path.join(root, "scopes", `${scope}.json`),
    JSON.stringify({
      version: 1,
      userId,
      spaceId,
      bots: {
        "bot-sy-1": "Sỹ",
        "bot-trang-1": "Trang",
        "bot-huy-1": "Huy",
        "bot-duy-1": "Duy",
      },
      wakeups: wakeupsCfg,
    }),
    { mode: 0o600 },
  );

  const buildStatusPayload = (
    jobs: Array<{
      id: string;
      mode: string;
      state: string;
      attempt: number;
      slot?: string;
      internal_schedule_verified?: boolean;
    }>,
    extra: {
      worker_heartbeat?: number;
      production_enabled?: boolean;
      youtube_publish_enabled?: boolean;
      manualPlanSlots?: ManualPlanSlotInput[];
    } = {},
  ) => {
    const manualSlots = extra.manualPlanSlots ?? options.manualPlanSlots;
    return {
      worker_heartbeat: extra.worker_heartbeat ?? Date.now() / 1000,
      production_enabled: extra.production_enabled ?? options.productionEnabled ?? true,
      youtube_publish_enabled: extra.youtube_publish_enabled ?? false,
      ...(manualSlots
        ? {
            manual_plan: {
              date: vietnamDay,
              status: "READY",
              total_videos_per_day: manualSlots.length,
              slots: manualSlots,
            },
          }
        : {}),
      jobs,
    };
  };

  await writeFile(
    path.join(root, "status", `${scope}.json`),
    JSON.stringify(buildStatusPayload(options.jobs ?? [], { worker_heartbeat: nowSec })),
    { mode: 0o600 },
  );

  return {
    root,
    userId,
    spaceId,
    scope,
    nowSec,
    async writeStatus(
      jobs: Array<{
        id: string;
        mode: string;
        state: string;
        attempt: number;
        slot?: string;
        internal_schedule_verified?: boolean;
      }>,
      extra: {
        worker_heartbeat?: number;
        production_enabled?: boolean;
        youtube_publish_enabled?: boolean;
        manualPlanSlots?: ManualPlanSlotInput[];
      } = {},
    ) {
      await writeFile(
        path.join(root, "status", `${scope}.json`),
        JSON.stringify(buildStatusPayload(jobs, extra)),
        { mode: 0o600 },
      );
    },
    async writeWakeup(jobId: string, state: string, mode = "production", seq = 1, attempt = 0) {
      const key = sha256Hex(`${scope}|${jobId}|${seq}|${state}|${mode}`);
      await writeFile(
        path.join(root, "wakeups", `${key}.json`),
        JSON.stringify({
          version: 1,
          key,
          scope,
          job_id: jobId,
          mode,
          state,
          seq,
          at: Date.now() / 1000,
          attempt,
        }),
        { mode: 0o600 },
      );
      return key;
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

export async function createPrivateSkillsSandbox(
  options: {
    userId?: string;
    spaceId?: string;
    assignments?: Array<{ botId: string; skillId: string; files: Record<string, string> }>;
    coordinatorBotId?: string;
    routineIds?: string[];
  } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "htg-e2e-ts-skills-"));
  const userId = options.userId ?? TEST_ACTORS.employee.userId;
  const spaceId = options.spaceId ?? TEST_ACTORS.employee.spaceId;

  const manifestEntries: Array<{
    userId: string;
    spaceId: string;
    botId: string;
    skillId: string;
    sha256: string;
  }> = [];

  for (const item of options.assignments ?? []) {
    const zipBytes = buildZipBuffer(item.files);
    const digest = sha256Hex(zipBytes);
    await writeFile(path.join(root, item.skillId), zipBytes, { mode: 0o600 });
    manifestEntries.push({
      userId,
      spaceId,
      botId: item.botId,
      skillId: item.skillId,
      sha256: digest,
    });
  }

  if (manifestEntries.length > 0) {
    await writeFile(
      path.join(root, ".direct-bot-skills.json"),
      JSON.stringify({ version: 1, assignments: manifestEntries }),
      { mode: 0o600 },
    );
  }

  if (options.coordinatorBotId) {
    await writeFile(
      path.join(root, ".direct-workflows.json"),
      JSON.stringify({
        version: 1,
        userId,
        spaceId,
        botId: options.coordinatorBotId,
        routineIds: options.routineIds ?? ["routine-daily-1"],
      }),
      { mode: 0o600 },
    );
  }

  return {
    root,
    manifestEntries,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

export function makeDispatchHarness(
  options: {
    routineActive?: boolean;
    ownerRole?: boolean;
    activeLicense?: boolean;
    existingRun?: { id: string; status: string; clientNonce?: string } | null;
    existingAuthorizedRun?: { id: string; status?: string } | null;
  } = {},
) {
  const createdTasks: Array<{ prompt: string }> = [];
  const createdRuns: Array<{ id: string; clientNonce: string | null }> = [];
  const enqueued: unknown[] = [];
  let runSeq = 0;

  const runsById = new Map<string, { id: string; status: string; clientNonce?: string | null }>();
  const runsByNonce = new Map<
    string,
    { id: string; status: string; clientNonce?: string | null }
  >();
  if (options.existingRun) {
    runsById.set(options.existingRun.id, options.existingRun);
    if (options.existingRun.clientNonce) {
      runsByNonce.set(options.existingRun.clientNonce, options.existingRun);
    }
  }

  const prisma = {
    routine: {
      findFirst: vi.fn(async () => ({
        id: "routine-daily-1",
        active: options.routineActive ?? true,
        modelProvider: null,
        modelId: null,
        thinkingLevel: null,
        bot: { archivedAt: null, thread: { id: "thread-sy-1" } },
        space: { organizationId: "org-1", deletingAt: null },
      })),
    },
    spaceMember: { findFirst: vi.fn(async () => ({ id: "sm-1" })) },
    employeeLicense: {
      findFirst: vi.fn(async () =>
        options.activeLicense === false
          ? null
          : { id: "lic-1", systemRole: "EMPLOYEE", status: "ACTIVE" },
      ),
    },
    member: {
      findFirst: vi.fn(async () =>
        options.ownerRole ? { userId: TEST_ACTORS.admin.userId } : null,
      ),
    },
    space: { findUnique: vi.fn(async () => ({ deletingAt: null })) },
    $queryRaw: vi.fn(async () => []),
    run: {
      findUnique: vi.fn(async (args?: { where?: { id?: string } }) => {
        const id = args?.where?.id;
        return id ? (runsById.get(id) ?? null) : null;
      }),
      findFirst: vi.fn(
        async (args?: { where?: { id?: string; clientNonce?: string; routineId?: string } }) => {
          const where = args?.where;
          if (where?.id) {
            return runsById.get(where.id) ?? null;
          }
          if (where?.clientNonce) {
            const hit = runsByNonce.get(where.clientNonce);
            if (hit) return hit;
            if (
              options.existingRun &&
              options.existingRun.clientNonce === undefined &&
              !/^htg-state:[^:]+:r\d+$/.test(where.clientNonce)
            ) {
              return options.existingRun;
            }
            return null;
          }
          if (where?.routineId) {
            if (options.existingAuthorizedRun !== undefined) {
              return options.existingAuthorizedRun;
            }
            return createdRuns[0] ?? null;
          }
          return null;
        },
      ),
      create: vi.fn(async (args: { data: { clientNonce?: string | null } }) => {
        runSeq += 1;
        const row = {
          id: `run-dispatch-${runSeq}`,
          status: "queued",
          clientNonce: args.data.clientNonce ?? null,
        };
        createdRuns.push({ id: row.id, clientNonce: row.clientNonce });
        runsById.set(row.id, row);
        if (row.clientNonce) runsByNonce.set(row.clientNonce, row);
        return { id: row.id, status: row.status };
      }),
    },
    task: {
      create: vi.fn(async (args: { data: { prompt: string } }) => {
        createdTasks.push({ prompt: args.data.prompt });
        return { id: `task-dispatch-${createdTasks.length}` };
      }),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
  } as unknown as PrismaClient;

  const jobs = {
    enqueue: vi.fn(async (job: unknown) => {
      enqueued.push(job);
    }),
    enqueueIn: vi.fn(async (job: unknown) => {
      enqueued.push(job);
    }),
    enqueueManyIn: vi.fn(async () => undefined),
    cancelIn: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  } as unknown as JobPublisher;

  return { prisma, jobs, createdTasks, createdRuns, enqueued };
}

export function makeBotMessageHarness(
  options: {
    bots?: Array<{ id: string; name: string; title: string; thread: { id: string } | null }>;
    sourceMessageBlocks?: unknown[];
    sentMessages?: Array<{ id: string; blocks: unknown[] }>;
  } = {},
) {
  const committedNonces = new Set<string>();
  const createdRuns: Array<{ id: string; prompt: string }> = [];
  const createdMessages: Array<{
    threadId: string;
    clientNonce?: string | null;
    blocks: unknown[];
  }> = [];
  const enqueued: unknown[] = [];
  const notified: unknown[] = [];
  let runSeq = 10;

  const bots = options.bots ?? [
    { id: "bot-sy-1", name: "Sỹ", title: "Điều phối", thread: { id: "thread-sy" } },
    { id: "bot-trang-1", name: "Trang", title: "Tìm nguồn", thread: { id: "thread-trang" } },
    { id: "bot-huy-1", name: "Huy", title: "Dựng phim", thread: { id: "thread-huy" } },
    { id: "bot-duy-1", name: "Duy", title: "Lịch đăng", thread: { id: "thread-duy" } },
  ];

  const tx = {
    $queryRaw: vi.fn(async () => [{ id: "thread" }]),
    $executeRaw: vi.fn(async () => 0),
    space: { findUnique: vi.fn(async () => ({ deletingAt: null })) },
    run: {
      findFirst: vi.fn(async () => ({ id: "run-active" })),
      findUnique: vi.fn(async () => ({ status: "running" })),
      create: vi.fn(async () => {
        runSeq += 1;
        const row = { id: `run-msg-${runSeq}` };
        return row;
      }),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    bot: { findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id })) },
    task: {
      create: vi.fn(async (args: { data: { prompt: string } }) => {
        createdRuns.push({ id: `task-${runSeq + 1}`, prompt: args.data.prompt });
        return { id: `task-${runSeq + 1}` };
      }),
    },
    message: {
      findUnique: vi.fn(
        async (args: {
          where?: { threadId_clientNonce?: { threadId: string; clientNonce: string } };
        }) => {
          const key = args?.where?.threadId_clientNonce;
          if (key) {
            const id = `${key.threadId}:${key.clientNonce}`;
            return committedNonces.has(id) ? { id: "existing-msg", blocks: [] } : null;
          }
          return { blocks: options.sourceMessageBlocks ?? [] };
        },
      ),
      create: vi.fn(
        async (args: {
          data: { threadId: string; clientNonce?: string | null; blocks: unknown[] };
        }) => {
          if (args.data.clientNonce) {
            const key = `${args.data.threadId}:${args.data.clientNonce}`;
            if (committedNonces.has(key)) {
              throw Object.assign(new Error("Unique constraint"), { code: "P2002" });
            }
            committedNonces.add(key);
          }
          createdMessages.push(args.data);
          return { id: `msg-${createdMessages.length}`, seq: createdMessages.length };
        },
      ),
      update: vi.fn(async () => ({})),
    },
    event: { create: vi.fn(async () => ({ seq: createdMessages.length })) },
    thread: { update: vi.fn(async () => ({})) },
  };

  const prisma = {
    bot: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = bots.find((b) => b.id === where.id);
        return found ? { id: found.id } : null;
      }),
      findMany: vi.fn(async () => bots),
    },
    message: {
      findUnique: tx.message.findUnique,
      findMany: vi.fn(async () => options.sentMessages ?? []),
    },
    run: { updateMany: vi.fn(async () => ({ count: 1 })) },
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  } as unknown as PrismaClient;

  const deps = {
    prisma,
    events: { notify: vi.fn(async (e: unknown) => notified.push(e)) },
    jobs: { enqueue: vi.fn(async (j: unknown) => enqueued.push(j)) },
  } as unknown as Pick<ExecutorDeps, "prisma" | "events" | "jobs" | "runLease">;

  return { deps, prisma, tx, createdRuns, createdMessages, enqueued, notified };
}
