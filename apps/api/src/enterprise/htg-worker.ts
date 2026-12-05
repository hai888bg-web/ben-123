import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  statfs,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { AdapterContext, SecretStore } from "@rakazo/adapter-kit";
import {
  BOT_NARRATION_VOICE_SECRET_NAME,
  createVoiceProvider,
  isVoiceProviderId,
  MAX_SPEAK_CHARS,
  normalizeNarrationSpeed,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { ClientError, deadlineSignal } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import { readBoundedBody } from "../http/http-body.js";
import { resolveAdminOrganizationId } from "./admin-employees.js";
import { resolveHtgBridgeRoot } from "./htg-paths.js";
import { requireEnterpriseAdmin } from "./license-gate.js";

const BASE = "/api/v1/htg-worker";
const CHUNK = 4 * 1024 * 1024;
const MAX_ARCHIVE = 8 * 1024 * 1024 * 1024;
const LEASE_MS = 120_000;
const HEX = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f-]{36}$/;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const secret = () => randomBytes(32).toString("hex");
const now = () => new Date();
const future = (ms: number) => new Date(Date.now() + ms);

type Task = {
  taskId: string;
  userId: string;
  scope: string;
  stage: "ANALYZING" | "RENDERING";
  revision: string;
  bytes: number;
  sha256: string;
  deadline: number;
};

type Device = {
  id: string;
  userId: string;
  organizationId: string;
  revision: string;
  ready: boolean;
  voiceReady: boolean;
};

type WorkerAuthResult =
  | { kind: "ok"; device: Device }
  | { kind: "license_inactive" }
  | { kind: "revoked" };

type Deps = {
  prisma: PrismaClient;
  secrets?: Pick<SecretStore, "load">;
  sessionActor: (request: Request) => Promise<Actor | null>;
  adminEmails: readonly string[];
  trustedOrigin: (origin: string) => boolean;
  devices?: {
    disconnectHtgWorker(workerId: string, mode?: "revoked" | "suspended"): Promise<void>;
  };
  root?: string;
};

function boundedInt(value: unknown, max: number) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

export function parseTask(value: unknown, id: string): Task | null {
  if (!value || typeof value !== "object") return null;
  const t = value as Task;
  return HEX.test(id) &&
    t.taskId === id &&
    typeof t.userId === "string" &&
    t.userId.length <= 200 &&
    HEX.test(t.scope) &&
    ["ANALYZING", "RENDERING"].includes(t.stage) &&
    HEX.test(t.revision) &&
    boundedInt(t.bytes, MAX_ARCHIVE) &&
    t.bytes > 0 &&
    HEX.test(t.sha256) &&
    Number.isFinite(t.deadline) &&
    t.deadline * 1000 > Date.now()
    ? t
    : null;
}

export function leaseUsable(
  lease: { workerId: string; leaseId: string; status: string; leaseUntil: Date },
  deviceId: string,
  leaseId: string,
  time = now(),
) {
  return (
    lease.workerId === deviceId &&
    lease.leaseId === leaseId &&
    lease.status === "ACTIVE" &&
    lease.leaseUntil > time
  );
}

async function json(c: Context): Promise<Record<string, unknown> | null> {
  if (!c.req.header("content-type")?.startsWith("application/json")) return null;
  try {
    const body = await readBoundedBody(c.req.raw, 8192);
    const v = body && JSON.parse(body);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

async function binary(c: Context, max: number) {
  const reader = c.req.raw.body?.getReader();
  if (!reader) return null;
  const buffers: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel();
        return null;
      }
      buffers.push(value);
    }
    return Buffer.concat(buffers, total);
  } finally {
    reader.releaseLock();
  }
}

async function fileHash(file: string) {
  const hash = createHash("sha256");
  for await (const b of createReadStream(file)) hash.update(b);
  return hash.digest("hex");
}

async function regular(file: string) {
  const st = await lstat(file);
  if (!st.isFile() || st.isSymbolicLink()) throw Error("Invalid file");
  return st;
}

async function safeJson(file: string, max = 8192) {
  if ((await regular(file)).size > max) throw Error("Invalid manifest");
  return JSON.parse(await readFile(file, "utf8"));
}

async function atomicJson(file: string, value: unknown) {
  const temp = `${file}.${randomUUID()}`;
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  } finally {
    await bestEffort("remove temporary HTG worker json file", unlink(temp));
  }
}

async function readLeaseClaimedAt(file: string, fallback: string) {
  try {
    const existing = (await safeJson(file)) as { claimedAt?: unknown };
    return typeof existing.claimedAt === "string" ? existing.claimedAt : fallback;
  } catch {
    return fallback;
  }
}

export function mountHtgWorkerRoutes(app: Hono, deps: Deps) {
  const { prisma } = deps;
  const root = deps.root ?? path.join(resolveHtgBridgeRoot(), "worker-v1");
  const tasks = path.join(root, "tasks");
  const work = (id: string) => path.join(tasks, id);

  const isAdminEmail = (email: string) => {
    const normalized = email.trim().toLowerCase();
    return Boolean(
      normalized && deps.adminEmails.some((entry) => entry.trim().toLowerCase() === normalized),
    );
  };

  const getTask = async (id: string) => {
    if (!HEX.test(id)) return null;
    try {
      if (
        await lstat(path.join(work(id), "consumed")).then(
          () => true,
          () => false,
        )
      )
        return null;
      const t = parseTask(await safeJson(path.join(work(id), "request.json")), id);
      if (!t) return null;
      const scope = await safeJson(path.join(root, "..", "scopes", `${t.scope}.json`));
      if (scope.userId !== t.userId || sha(`${scope.userId}|${scope.spaceId}`) !== t.scope)
        return null;
      if ((await regular(path.join(work(id), "input.zip"))).size !== t.bytes) return null;
      return t;
    } catch {
      return null;
    }
  };

  type AccountDb = Pick<PrismaClient, "user" | "employeeLicense">;

  const eligibleAccount = async (
    userId: string,
    organizationId?: string,
    spaceId?: string,
    db: AccountDb = prisma,
  ): Promise<{ organizationId: string; maxDevices: number } | null> => {
    const check = async () => {
      const currentTime = now();
      const user = await db.user.findUnique({
        where: { id: userId },
        select: { email: true, deactivatedAt: true },
      });
      if (!user || user.deactivatedAt !== null) return null;

      const license = await db.employeeLicense.findFirst({
        where: {
          userId,
          ...(organizationId ? { organizationId } : {}),
          status: "ACTIVE",
          systemRole: { in: ["EMPLOYEE", "SUPER_ADMIN"] },
          AND: [
            { OR: [{ startsAt: null }, { startsAt: { lte: currentTime } }] },
            { OR: [{ expiresAt: null }, { expiresAt: { gt: currentTime } }] },
          ],
        },
        orderBy: { createdAt: "asc" },
        select: { organizationId: true, maxDevices: true },
      });
      if (license) {
        return { organizationId: license.organizationId, maxDevices: license.maxDevices };
      }

      const anyLicense = await db.employeeLicense.findFirst({
        where: { userId, ...(organizationId ? { organizationId } : {}) },
        select: { id: true },
      });
      if (anyLicense) return null;

      let resolvedOrgId = organizationId;
      if (!resolvedOrgId) {
        try {
          resolvedOrgId = await resolveAdminOrganizationId(prisma, {
            userId,
            spaceId: spaceId ?? "",
          });
        } catch (error) {
          if (error instanceof ClientError && error.kind === "NOT_FOUND") return null;
          throw error;
        }
      }
      if (!resolvedOrgId) return null;

      if (isAdminEmail(user.email)) {
        return { organizationId: resolvedOrgId, maxDevices: 10 };
      }

      // Standalone desktop / non-enterprise owner: allow the organization owner when
      // the organization has no enterprise employee licenses configured.
      if (typeof prisma?.member?.findFirst === "function") {
        const ownerMember = await prisma.member.findFirst({
          where: { userId, organizationId: resolvedOrgId },
          select: { organizationId: true, role: true },
        });
        if (ownerMember?.role === "owner") {
          const orgHasLicenses = await db.employeeLicense.findFirst({
            where: { organizationId: resolvedOrgId },
            select: { id: true },
          });
          if (!orgHasLicenses) {
            return { organizationId: resolvedOrgId, maxDevices: 10 };
          }
        }
      }
      return null;
    };
    return db === prisma ? runAsSystem("HTG worker eligible account", check) : check();
  };

  const admin = async (c: Context) => {
    if (c.req.header("origin") && !deps.trustedOrigin(c.req.header("origin")!)) return null;
    const actor = await deps.sessionActor(c.req.raw);
    if (!actor) return null;
    try {
      const organizationId = await resolveAdminOrganizationId(prisma, actor);
      await requireEnterpriseAdmin(prisma, {
        userId: actor.userId,
        email: actor.email,
        organizationId,
        adminEmails: deps.adminEmails,
      });
      return { actor, organizationId };
    } catch {
      return null;
    }
  };

  const authenticateWorker = async (c: Context): Promise<WorkerAuthResult> => {
    const token = c.req.header("authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
    if (!token) return { kind: "revoked" };
    const d = await runAsSystem("authenticate HTG worker", () =>
      prisma.htgWorkerDevice.findUnique({
        where: { tokenHash: sha(token) },
        select: {
          id: true,
          userId: true,
          organizationId: true,
          revokedAt: true,
          revision: true,
          ready: true,
          voiceReady: true,
        },
      }),
    );
    if (!d || d.revokedAt !== null) return { kind: "revoked" };
    if (!(await eligibleAccount(d.userId, d.organizationId))) {
      return { kind: "license_inactive" };
    }
    return { kind: "ok", device: d };
  };

  const device = async (c: Context): Promise<Device | null> => {
    const auth = await authenticateWorker(c);
    return auth.kind === "ok" ? auth.device : null;
  };

  const authorized = async (c: Context, allowComplete = false) => {
    const d = await device(c);
    if (!d) return null;
    const id = c.req.param("taskId") ?? "";
    const key = c.req.header("x-htg-lease") ?? "";
    if (!HEX.test(id) || !UUID.test(key)) return null;
    const lease = await runAsSystem("verify HTG lease", () =>
      prisma.htgWorkerLease.findUnique({ where: { taskId: id } }),
    );
    if (
      !lease ||
      (!leaseUsable(lease, d.id, key) &&
        !(
          allowComplete &&
          lease.workerId === d.id &&
          lease.leaseId === key &&
          lease.status === "COMPLETE"
        ))
    )
      return null;
    const t = await getTask(id);
    if (!t || t.userId !== d.userId || t.revision !== d.revision) return null;
    return { d, t, lease };
  };

  app.use(`${BASE}/*`, async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
  });

  app.post(`${BASE}/self/pair`, async (c) => {
    const origin = c.req.header("origin");
    if (origin && !deps.trustedOrigin(origin)) return c.json({ error: "Forbidden" }, 403);
    const actor = await deps.sessionActor(c.req.raw);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    const b = await json(c);
    const name = typeof b?.name === "string" ? b.name.trim() : "";
    const platform = typeof b?.platform === "string" ? b.platform : "";
    if (!name || name.length > 100 || !["win32", "darwin", "linux"].includes(platform)) {
      return c.json({ error: "Invalid device" }, 400);
    }
    const token = secret();
    const outcome = await runAsSystem("self-pair HTG worker", () =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${actor.userId}:htg-worker`}))`;
        const account = await eligibleAccount(actor.userId, undefined, actor.spaceId, tx);
        if (!account) return { kind: "inactive" as const };
        const count = await tx.htgWorkerDevice.count({
          where: { userId: actor.userId, revokedAt: null },
        });
        if (count >= account.maxDevices) return { kind: "limit" as const };
        const created = await tx.htgWorkerDevice.create({
          data: {
            userId: actor.userId,
            organizationId: account.organizationId,
            name,
            platform,
            tokenHash: sha(token),
          },
          select: { id: true },
        });
        return { kind: "ok" as const, deviceId: created.id };
      }),
    );
    if (outcome.kind === "inactive") return c.json({ error: "Employee license inactive" }, 403);
    if (outcome.kind === "limit") return c.json({ error: "Device limit reached" }, 409);
    return c.json({ deviceId: outcome.deviceId, token, userId: actor.userId }, 201);
  });

  app.get(`${BASE}/self/status`, async (c) => {
    const actor = await deps.sessionActor(c.req.raw);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    const devices = await runAsSystem("list own HTG worker devices", () =>
      prisma.htgWorkerDevice.findMany({
        where: { userId: actor.userId, revokedAt: null },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          name: true,
          platform: true,
          lastSeenAt: true,
          ready: true,
          voiceReady: true,
        },
      }),
    );
    return c.json({
      devices: devices.map((d) => ({
        id: d.id,
        name: d.name,
        platform: d.platform,
        lastSeenAt: d.lastSeenAt ? d.lastSeenAt.toISOString() : null,
        ready: d.ready,
        voiceReady: d.voiceReady,
      })),
    });
  });

  app.post(`${BASE}/admin/:userId/pair`, async (c) => {
    const a = await admin(c);
    if (!a || !(await json(c))) return c.json({ error: "Forbidden" }, 403);
    const userId = c.req.param("userId") ?? "";
    if (!(await eligibleAccount(userId, a.organizationId)))
      return c.json({ error: "Employee license inactive" }, 403);
    const code = secret();
    await runAsSystem("issue HTG pairing", () =>
      prisma.htgWorkerPairing.create({
        data: {
          codeHash: sha(code),
          userId,
          organizationId: a.organizationId,
          expiresAt: future(15 * 60_000),
        },
      }),
    );
    return c.json({ code, expiresInSeconds: 900 });
  });

  app.post(`${BASE}/admin/:userId/revoke/:deviceId`, async (c) => {
    const a = await admin(c);
    if (!a || !(await json(c))) return c.json({ error: "Forbidden" }, 403);
    const deviceId = c.req.param("deviceId");
    const result = await runAsSystem("revoke HTG worker", () =>
      prisma.htgWorkerDevice.updateMany({
        where: {
          id: deviceId,
          userId: c.req.param("userId"),
          organizationId: a.organizationId,
          revokedAt: null,
        },
        data: { revokedAt: now(), ready: false, voiceReady: false },
      }),
    );
    if (!result.count) return c.json({ error: "Not found" }, 404);
    await bestEffort(
      "disconnect revoked HTG worker",
      deps.devices?.disconnectHtgWorker(deviceId, "revoked") ?? Promise.resolve(),
    );
    return c.json({ revoked: true });
  });

  app.post(`${BASE}/pair`, async (c) => {
    const b = await json(c);
    if (
      !b ||
      typeof b.code !== "string" ||
      !HEX.test(b.code) ||
      typeof b.name !== "string" ||
      b.name.length < 1 ||
      b.name.length > 100 ||
      typeof b.platform !== "string" ||
      !["win32", "darwin", "linux"].includes(b.platform)
    )
      return c.json({ error: "Invalid pairing" }, 400);
    const codeHash = sha(b.code);
    const token = secret();
    const name = b.name;
    const platform = b.platform;
    const result = await runAsSystem("pair HTG worker", () =>
      prisma.$transaction(async (tx) => {
        const p = await tx.htgWorkerPairing.findUnique({ where: { codeHash } });
        if (!p || p.usedAt || p.expiresAt <= now()) return null;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${p.userId}:htg-worker`}))`;
        const account = await eligibleAccount(p.userId, p.organizationId, undefined, tx);
        if (!account) return null;
        const count = await tx.htgWorkerDevice.count({
          where: { userId: p.userId, organizationId: p.organizationId, revokedAt: null },
        });
        if (count >= account.maxDevices) return null;
        const used = await tx.htgWorkerPairing.updateMany({
          where: { codeHash, usedAt: null, expiresAt: { gt: now() } },
          data: { usedAt: now() },
        });
        if (!used.count) return null;
        return tx.htgWorkerDevice.create({
          data: {
            userId: p.userId,
            organizationId: p.organizationId,
            name,
            platform,
            tokenHash: sha(token),
          },
          select: { id: true },
        });
      }),
    );
    return result
      ? c.json({ deviceId: result.id, token }, 201)
      : c.json({ error: "Code expired, used, or license/device limit" }, 403);
  });

  app.post(`${BASE}/heartbeat`, async (c) => {
    const [auth, b] = await Promise.all([authenticateWorker(c), json(c)]);
    if (auth.kind === "revoked") {
      return c.json({ error: "Device unauthorized or revoked", code: "DEVICE_REVOKED" }, 401);
    }
    if (auth.kind === "license_inactive") {
      return c.json({ error: "Employee license inactive", code: "LICENSE_INACTIVE" }, 403);
    }
    const d = auth.device;
    if (
      !b ||
      typeof b.revision !== "string" ||
      !HEX.test(b.revision) ||
      typeof b.ready !== "boolean" ||
      (b.voiceReady !== undefined && typeof b.voiceReady !== "boolean")
    )
      return c.json({ error: "Invalid heartbeat" }, 400);
    const { revision, ready } = b;
    const voiceReady = typeof b.voiceReady === "boolean" ? b.voiceReady : false;
    const updated = await runAsSystem("HTG worker heartbeat", () =>
      prisma.htgWorkerDevice.updateMany({
        where: { id: d.id, revokedAt: null },
        data: { lastSeenAt: now(), revision, ready, voiceReady },
      }),
    );
    return updated.count
      ? c.json({ ok: true })
      : c.json({ error: "Device unauthorized or revoked", code: "DEVICE_REVOKED" }, 401);
  });

  app.post(`${BASE}/claim`, async (c) => {
    const auth = await authenticateWorker(c);
    if (auth.kind === "revoked") {
      return c.json({ error: "Device unauthorized or revoked", code: "DEVICE_REVOKED" }, 401);
    }
    if (auth.kind === "license_inactive") {
      return c.json({ error: "Employee license inactive", code: "LICENSE_INACTIVE" }, 403);
    }
    const d = auth.device;
    if (!d.ready) return c.json({ task: null });
    const entries = (await bestEffort("list HTG worker tasks", readdir(tasks))) ?? [];
    for (const id of entries.sort().filter((x) => HEX.test(x))) {
      const t = await getTask(id);
      if (!t || t.userId !== d.userId || t.revision !== d.revision) continue;
      const leaseId = randomUUID();
      const leaseUntil = future(LEASE_MS);
      const claimed = await runAsSystem("claim HTG worker task", () =>
        prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${d.id}:htg-worker-claim`}))`;
          if (
            await tx.htgWorkerLease.findFirst({
              where: { workerId: d.id, status: "ACTIVE", leaseUntil: { gt: now() } },
            })
          )
            return false;
          const existing = await tx.htgWorkerLease.findUnique({ where: { taskId: id } });
          if (existing) {
            const changed = await tx.htgWorkerLease.updateMany({
              where: { taskId: id, status: "ACTIVE", leaseUntil: { lte: now() } },
              data: { workerId: d.id, leaseId, leaseUntil },
            });
            return !!changed.count;
          }
          return !!(
            await tx.htgWorkerLease.createMany({
              data: {
                taskId: id,
                workerId: d.id,
                leaseId,
                leaseUntil,
                status: "ACTIVE",
              },
              skipDuplicates: true,
            })
          ).count;
        }),
      );
      if (claimed) {
        const claimedAt = now().toISOString();
        await atomicJson(path.join(work(t.taskId), "lease.json"), {
          taskId: t.taskId,
          userId: t.userId,
          deviceId: d.id,
          workerId: d.id,
          leaseId,
          status: "ACTIVE",
          claimedAt,
          renewedAt: claimedAt,
          leaseUntil: leaseUntil.toISOString(),
        });
        return c.json({
          task: {
            taskId: t.taskId,
            stage: t.stage,
            revision: t.revision,
            bytes: t.bytes,
            sha256: t.sha256,
            deadline: t.deadline,
            leaseId,
          },
        });
      }
    }
    return c.json({ task: null });
  });

  app.post(`${BASE}/tasks/:taskId/renew`, async (c) => {
    const a = await authorized(c);
    if (!a) return c.json({ error: "Lease lost" }, 403);
    const leaseUntil = future(LEASE_MS);
    const count = await runAsSystem("renew HTG lease", () =>
      prisma.htgWorkerLease.updateMany({
        where: {
          taskId: a.t.taskId,
          workerId: a.d.id,
          leaseId: a.lease.leaseId,
          status: "ACTIVE",
          leaseUntil: { gt: now() },
        },
        data: { leaseUntil },
      }),
    );
    if (!count.count) return c.json({ error: "Lease lost" }, 403);
    const renewedAt = now().toISOString();
    const leaseFile = path.join(work(a.t.taskId), "lease.json");
    const claimedAt = await readLeaseClaimedAt(leaseFile, renewedAt);
    await atomicJson(leaseFile, {
      taskId: a.t.taskId,
      userId: a.t.userId,
      deviceId: a.d.id,
      workerId: a.d.id,
      leaseId: a.lease.leaseId,
      status: "ACTIVE",
      claimedAt,
      renewedAt,
      leaseUntil: leaseUntil.toISOString(),
    });
    return c.json({ ok: true });
  });

  app.get(`${BASE}/tasks/:taskId/input`, async (c) => {
    const a = await authorized(c);
    if (!a) return c.json({ error: "Lease lost" }, 403);
    const offset = Number(c.req.query("offset"));
    if (!boundedInt(offset, a.t.bytes) || offset >= a.t.bytes)
      return c.json({ error: "Invalid offset" }, 400);
    const bytes = Math.min(CHUNK, a.t.bytes - offset);
    const f = await open(path.join(work(a.t.taskId), "input.zip"), "r");
    try {
      const data = Buffer.alloc(bytes);
      const got = await f.read(data, 0, bytes, offset);
      return new Response(Uint8Array.from(data.subarray(0, got.bytesRead)), {
        headers: { "content-type": "application/octet-stream" },
      });
    } finally {
      await f.close();
    }
  });

  app.post(`${BASE}/tasks/:taskId/output`, async (c) => {
    const a = await authorized(c);
    if (!a) return c.json({ error: "Lease lost" }, 403);
    const offset = Number(c.req.query("offset"));
    if (!boundedInt(offset, MAX_ARCHIVE - 1)) return c.json({ error: "Invalid offset" }, 400);
    const data = await binary(c, Math.min(CHUNK, MAX_ARCHIVE - offset));
    if (!data?.length) return c.json({ error: "Invalid chunk" }, 400);
    const dir = path.join(work(a.t.taskId), a.lease.leaseId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const free = await statfs(dir);
    if (free.bavail * free.bsize < 2 * 1024 * 1024 * 1024 + data.length)
      return c.json({ error: "Server storage low" }, 507);
    const out = path.join(dir, "output.zip");
    const lock = path.join(dir, "write.lock");
    try {
      await writeFile(lock, "", { flag: "wx", mode: 0o600 });
    } catch {
      return c.json({ error: "Busy" }, 409);
    }
    try {
      const size = await regular(out).then(
        (s) => s.size,
        () => 0,
      );
      if (size !== offset) return c.json({ offset: size }, 409);
      const f = await open(out, "a", 0o600);
      try {
        await f.writeFile(data);
        await f.sync();
      } finally {
        await f.close();
      }
      return c.json({ offset: offset + data.length });
    } finally {
      await bestEffort("remove HTG worker upload lock", unlink(lock));
    }
  });

  app.post(`${BASE}/tasks/:taskId/finish`, async (c) => {
    const [a, b] = await Promise.all([authorized(c, true), json(c)]);
    if (!a) return c.json({ error: "Lease lost" }, 403);
    if (
      !b ||
      typeof b.sha256 !== "string" ||
      !HEX.test(b.sha256) ||
      !boundedInt(b.bytes, MAX_ARCHIVE) ||
      !b.bytes
    )
      return c.json({ error: "Invalid result" }, 400);
    const dir = path.join(work(a.t.taskId), a.lease.leaseId);
    const output = path.join(dir, "output.zip");
    if (
      (await regular(output).then(
        (s) => s.size,
        () => -1,
      )) !== b.bytes ||
      (await fileHash(output)) !== b.sha256
    )
      return c.json({ error: "Hash mismatch" }, 409);
    const recheck = await authenticateWorker(c);
    if (recheck.kind === "revoked") {
      return c.json({ error: "Device unauthorized or revoked", code: "DEVICE_REVOKED" }, 401);
    }
    if (recheck.kind === "license_inactive") {
      return c.json({ error: "Employee license inactive", code: "LICENSE_INACTIVE" }, 403);
    }
    if (a.lease.status !== "COMPLETE") {
      const result = await runAsSystem("commit HTG result", () =>
        prisma.htgWorkerLease.updateMany({
          where: {
            taskId: a.t.taskId,
            workerId: a.d.id,
            leaseId: a.lease.leaseId,
            status: "ACTIVE",
            leaseUntil: { gt: now() },
          },
          data: { status: "COMPLETE" },
        }),
      );
      if (!result.count) return c.json({ error: "Lease lost" }, 403);
    }
    const finishedAt = now().toISOString();
    const leaseFile = path.join(work(a.t.taskId), "lease.json");
    const claimedAt = await readLeaseClaimedAt(leaseFile, finishedAt);
    await atomicJson(leaseFile, {
      taskId: a.t.taskId,
      userId: a.t.userId,
      deviceId: a.d.id,
      workerId: a.d.id,
      leaseId: a.lease.leaseId,
      status: "COMPLETE",
      claimedAt,
      renewedAt: finishedAt,
      leaseUntil: a.lease.leaseUntil.toISOString(),
    });
    await atomicJson(path.join(work(a.t.taskId), "result.json"), {
      taskId: a.t.taskId,
      leaseId: a.lease.leaseId,
      bytes: b.bytes,
      sha256: b.sha256,
      workerId: a.d.id,
    });
    return c.json({ ok: true });
  });

  const VOICE_STATUS_CACHE_TTL_MS = 30_000;
  const voiceStatusCache = new Map<
    string,
    {
      expiresAt: number;
      payload: {
        ready: boolean;
        configured: boolean;
        provider?: string;
        voiceId?: string;
        speed?: number;
        reason?: string;
      };
    }
  >();

  type ResolvedWorkerVoice = {
    provider: string;
    apiKey: string;
    voiceId: string;
    speed: number;
  };

  const resolveWorkerVoiceConfig = async (
    userId: string,
    signal?: AbortSignal,
  ): Promise<ResolvedWorkerVoice | null> => {
    if (!deps.secrets) return null;
    return runAsSystem("resolve HTG worker narration voice config", async () => {
      if (typeof prisma?.botSecret?.findFirst === "function") {
        const botRow = await prisma.botSecret.findFirst({
          where: { userId, name: BOT_NARRATION_VOICE_SECRET_NAME },
          orderBy: { updatedAt: "desc" },
          select: { id: true, auth: true, ciphertext: true },
        });
        if (botRow?.ciphertext && botRow.auth && typeof botRow.auth === "object") {
          const auth = botRow.auth as Record<string, unknown>;
          const provider = typeof auth.provider === "string" ? auth.provider.trim() : "";
          const voiceId = typeof auth.voiceId === "string" ? auth.voiceId.trim() : "";
          const speed = normalizeNarrationSpeed(
            typeof auth.speed === "number" ? auth.speed : undefined,
          );
          if (provider && isVoiceProviderId(provider) && voiceId) {
            const apiKey = (
              await deps.secrets!.load(botRow.ciphertext, { recordId: botRow.id, signal })
            ).trim();
            if (apiKey) {
              return { provider, apiKey, voiceId, speed };
            }
          }
        }
      }

      if (
        typeof prisma?.userVoiceCredential?.findMany === "function" &&
        typeof prisma?.secret?.findFirst === "function"
      ) {
        const creds = await prisma.userVoiceCredential.findMany({
          where: { userId },
          orderBy: { updatedAt: "desc" },
          select: { id: true, provider: true, secretId: true },
        });
        const prefs =
          typeof prisma?.userVoicePreference?.findMany === "function"
            ? await prisma.userVoicePreference.findMany({
                where: { userId },
                orderBy: [{ isDefault: "desc" }, { updatedAt: "desc" }],
                select: { credentialId: true, voiceId: true },
              })
            : [];
        for (const cred of creds) {
          if (!isVoiceProviderId(cred.provider)) continue;
          const pref = prefs.find((p) => p.credentialId === cred.id);
          const voiceId = pref?.voiceId?.trim() ?? "";
          if (!voiceId) continue;
          const sec = await prisma.secret.findFirst({
            where: { id: cred.secretId, userId, spaceId: null },
            select: { id: true, ciphertext: true },
          });
          if (!sec?.ciphertext) continue;
          const apiKey = (
            await deps.secrets!.load(sec.ciphertext, { recordId: sec.id, signal })
          ).trim();
          if (apiKey) {
            return { provider: cred.provider, apiKey, voiceId, speed: 1 };
          }
        }
      }
      return null;
    });
  };

  app.get(`${BASE}/voice/status`, async (c) => {
    const auth = await authenticateWorker(c);
    if (auth.kind === "revoked") {
      return c.json({ error: "Device unauthorized or revoked", code: "DEVICE_REVOKED" }, 401);
    }
    if (auth.kind === "license_inactive") {
      return c.json({ error: "Employee license inactive", code: "LICENSE_INACTIVE" }, 403);
    }
    const d = auth.device;
    const refresh = c.req.query("refresh") === "1";
    const cached = voiceStatusCache.get(d.userId);
    if (!refresh && cached && cached.expiresAt > Date.now()) {
      return c.json(cached.payload);
    }
    if (!deps.secrets) {
      return c.json({
        ready: false,
        configured: false,
        reason: "SECRET_STORE_UNAVAILABLE",
      });
    }
    let cfg: ResolvedWorkerVoice | null = null;
    try {
      cfg = await resolveWorkerVoiceConfig(d.userId, c.req.raw.signal);
    } catch {
      return c.json({
        ready: false,
        configured: false,
        reason: "VOICE_SECRET_READ_FAILED",
      });
    }
    if (!cfg) {
      const payload = {
        ready: false,
        configured: false,
        reason: "VOICE_NOT_CONFIGURED",
      };
      voiceStatusCache.set(d.userId, { expiresAt: Date.now() + 10_000, payload });
      return c.json(payload);
    }
    try {
      const provider = createVoiceProvider(cfg.provider);
      const context: AdapterContext = {
        operationId: "htg-worker.voice.status",
        traceId: randomUUID(),
        userId: d.userId,
        spaceId: d.organizationId,
        signal: deadlineSignal(15_000, c.req.raw.signal),
      };
      const verified = await provider.verify(cfg.apiKey, context);
      const payload = verified.ok
        ? {
            ready: true,
            configured: true,
            provider: cfg.provider,
            voiceId: cfg.voiceId,
            speed: cfg.speed,
          }
        : {
            ready: false,
            configured: true,
            provider: cfg.provider,
            voiceId: cfg.voiceId,
            speed: cfg.speed,
            reason: verified.message || verified.code || "VOICE_VERIFY_FAILED",
          };
      voiceStatusCache.set(d.userId, {
        expiresAt: Date.now() + VOICE_STATUS_CACHE_TTL_MS,
        payload,
      });
      return c.json(payload);
    } catch (error) {
      const payload = {
        ready: false,
        configured: true,
        provider: cfg.provider,
        voiceId: cfg.voiceId,
        speed: cfg.speed,
        reason: error instanceof Error && error.message ? error.message.slice(0, 160) : "VOICE_VERIFY_ERROR",
      };
      voiceStatusCache.set(d.userId, { expiresAt: Date.now() + 10_000, payload });
      return c.json(payload);
    }
  });

  app.post(`${BASE}/voice/synthesize`, async (c) => {
    const auth = await authenticateWorker(c);
    if (auth.kind === "revoked") {
      return c.json({ error: "Device unauthorized or revoked", code: "DEVICE_REVOKED" }, 401);
    }
    if (auth.kind === "license_inactive") {
      return c.json({ error: "Employee license inactive", code: "LICENSE_INACTIVE" }, 403);
    }
    const d = auth.device;
    if (!deps.secrets) {
      return c.json({ error: "Voice secret store unavailable", code: "SECRET_STORE_UNAVAILABLE" }, 503);
    }
    const rawBody = await readBoundedBody(c.req.raw, 32 * 1024);
    if (rawBody === null) return c.json({ error: "Request body too large" }, 413);
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return c.json({ error: "Narration text is required" }, 400);
    if (text.length > MAX_SPEAK_CHARS) {
      return c.json({ error: `Narration text exceeds ${MAX_SPEAK_CHARS} chars` }, 400);
    }
    const cfg = await resolveWorkerVoiceConfig(d.userId, c.req.raw.signal);
    if (!cfg) {
      return c.json({ error: "Voice not configured", code: "VOICE_NOT_CONFIGURED" }, 422);
    }
    const voiceId =
      typeof body.voiceId === "string" && body.voiceId.trim() ? body.voiceId.trim() : cfg.voiceId;
    const speed =
      typeof body.speed === "number" && Number.isFinite(body.speed)
        ? normalizeNarrationSpeed(body.speed)
        : cfg.speed;
    try {
      const provider = createVoiceProvider(cfg.provider);
      const signal = deadlineSignal(75_000, c.req.raw.signal);
      const context: AdapterContext = {
        operationId: "htg-worker.voice.synthesize",
        traceId: randomUUID(),
        userId: d.userId,
        spaceId: d.organizationId,
        signal,
      };
      const clip = await provider.synthesize(
        { text, voiceId, apiKey: cfg.apiKey, speed, signal },
        context,
      );
      return new Response(new Uint8Array(clip.bytes), {
        headers: {
          "content-type": clip.mimeType,
          "cache-control": "no-store",
          "x-voice-provider": cfg.provider,
          "x-voice-id": voiceId,
          "x-voice-speed": String(speed),
          ...(clip.providerRequestId ? { "x-voice-request-id": clip.providerRequestId } : {}),
        },
      });
    } catch (error) {
      return c.json(
        {
          error:
            error instanceof Error && error.message
              ? error.message.slice(0, 200)
              : "Voice synthesis failed",
          code: "VOICE_SYNTHESIS_FAILED",
        },
        502,
      );
    }
  });

  const sendRelease = async (c: Context) => {
    try {
      const file = path.join(root, "release", "HT-GROUP-Worker.zip");
      const stat = await regular(file);
      const stream = createReadStream(file);
      const { Readable } = await import("node:stream");
      return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
        headers: {
          "content-type": "application/zip",
          "content-length": String(stat.size),
          "content-disposition": 'attachment; filename="HT-GROUP-Worker.zip"',
        },
      });
    } catch {
      return c.json({ error: "Release not built" }, 404);
    }
  };

  app.get(`${BASE}/admin/release`, async (c) => {
    if (!(await admin(c))) return c.json({ error: "Forbidden" }, 403);
    return sendRelease(c);
  });

  app.get(`${BASE}/release`, async (c) => {
    const actor = await deps.sessionActor(c.req.raw);
    if (!actor) return c.json({ error: "Sign in first" }, 401);
    const eligible = await eligibleAccount(actor.userId, undefined, actor.spaceId);
    if (!eligible) return c.json({ error: "Employee license inactive" }, 403);
    return sendRelease(c);
  });
}
