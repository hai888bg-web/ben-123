import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, runAsSystem } from "@rakazo/db";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mountHtgWorkerRoutes } from "./htg-worker.js";

const database = process.env.HTG_WORKER_TEST_DATABASE_URL;
const sha = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");

type FakeUser = { id: string; email: string; deactivatedAt: Date | null };
type FakeLicense = {
  id: string;
  userId: string;
  organizationId: string;
  status: string;
  systemRole: string;
  maxDevices: number;
  startsAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
};
type FakeWorkerDevice = {
  id: string;
  userId: string;
  organizationId: string;
  name: string;
  platform: string;
  tokenHash: string;
  revokedAt: Date | null;
  lastSeenAt: Date | null;
  revision: string;
  ready: boolean;
  voiceReady: boolean;
  createdAt: Date;
};
type FakePairing = {
  codeHash: string;
  userId: string;
  organizationId: string;
  expiresAt: Date;
  usedAt: Date | null;
};
type FakeLease = {
  taskId: string;
  workerId: string;
  leaseId: string;
  leaseUntil: Date;
  status: string;
};

function createFakeWorkerPrisma() {
  const users = new Map<string, FakeUser>();
  const licenses: FakeLicense[] = [];
  const spaces = new Map<string, { id: string; organizationId: string }>();
  const members: Array<{ userId: string; organizationId: string; createdAt: Date }> = [];
  const devices: FakeWorkerDevice[] = [];
  const pairings = new Map<string, FakePairing>();
  const leases = new Map<string, FakeLease>();

  const matchesDateLower = (val: Date | null, cond?: { lte?: Date }) =>
    cond?.lte ? val !== null && val <= cond.lte : val === null;
  const matchesDateUpper = (val: Date | null, cond?: { gt?: Date }) =>
    cond?.gt ? val !== null && val > cond.gt : val === null;

  const txModels = {
    $executeRaw: async () => 1,
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null,
    },
    space: {
      findUnique: async ({ where }: { where: { id: string } }) => spaces.get(where.id) ?? null,
    },
    member: {
      findFirst: async ({ where }: { where: { userId: string } }) =>
        members.find((m) => m.userId === where.userId) ?? null,
    },
    employeeLicense: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        const matched = licenses.filter((row) => {
          if (where.userId && row.userId !== where.userId) return false;
          if (where.organizationId && row.organizationId !== where.organizationId) return false;
          if (where.status && row.status !== where.status) return false;
          const sysRole = where.systemRole as string | { in: string[] } | undefined;
          if (typeof sysRole === "string" && row.systemRole !== sysRole) return false;
          if (sysRole && typeof sysRole === "object" && !sysRole.in.includes(row.systemRole))
            return false;
          const andClauses = where.AND as
            | Array<{ OR: Array<Record<string, { lte?: Date; gt?: Date } | null>> }>
            | undefined;
          if (andClauses) {
            const startsClause = andClauses[0]?.OR;
            if (
              startsClause &&
              !(
                row.startsAt === null ||
                matchesDateLower(row.startsAt, startsClause[1]?.startsAt ?? undefined)
              )
            ) {
              return false;
            }
            const expiresClause = andClauses[1]?.OR;
            if (
              expiresClause &&
              !(
                row.expiresAt === null ||
                matchesDateUpper(row.expiresAt, expiresClause[1]?.expiresAt ?? undefined)
              )
            ) {
              return false;
            }
          }
          return true;
        });
        return matched[0] ?? null;
      },
    },
    htgWorkerPairing: {
      create: async ({ data }: { data: Omit<FakePairing, "usedAt"> }) => {
        const entry: FakePairing = { ...data, usedAt: null };
        pairings.set(data.codeHash, entry);
        return entry;
      },
      findUnique: async ({ where }: { where: { codeHash: string } }) =>
        pairings.get(where.codeHash) ?? null,
      updateMany: async ({
        where,
        data,
      }: {
        where: { codeHash: string; usedAt: null; expiresAt: { gt: Date } };
        data: { usedAt: Date };
      }) => {
        const row = pairings.get(where.codeHash);
        if (!row || row.usedAt !== null || row.expiresAt <= where.expiresAt.gt) return { count: 0 };
        row.usedAt = data.usedAt;
        return { count: 1 };
      },
    },
    htgWorkerDevice: {
      count: async ({
        where,
      }: {
        where: { userId: string; organizationId?: string; revokedAt: null };
      }) =>
        devices.filter(
          (d) =>
            d.userId === where.userId &&
            (!where.organizationId || d.organizationId === where.organizationId) &&
            d.revokedAt === null,
        ).length,
      create: async ({
        data,
      }: {
        data: {
          userId: string;
          organizationId: string;
          name: string;
          platform: string;
          tokenHash: string;
        };
      }) => {
        const created: FakeWorkerDevice = {
          id: randomUUID(),
          userId: data.userId,
          organizationId: data.organizationId,
          name: data.name,
          platform: data.platform,
          tokenHash: data.tokenHash,
          revokedAt: null,
          lastSeenAt: null,
          revision: "",
          ready: false,
          voiceReady: false,
          createdAt: new Date(),
        };
        devices.push(created);
        return { id: created.id };
      },
      findUnique: async ({ where }: { where: { tokenHash: string } }) =>
        devices.find((d) => d.tokenHash === where.tokenHash) ?? null,
      findMany: async ({ where }: { where: { userId: string; revokedAt: null } }) =>
        devices.filter((d) => d.userId === where.userId && d.revokedAt === null),
      updateMany: async ({
        where,
        data,
      }: {
        where: {
          id?: string;
          userId?: string;
          organizationId?: string;
          revokedAt?: null;
        };
        data: Partial<FakeWorkerDevice>;
      }) => {
        let count = 0;
        for (const d of devices) {
          if (where.id && d.id !== where.id) continue;
          if (where.userId && d.userId !== where.userId) continue;
          if (where.organizationId && d.organizationId !== where.organizationId) continue;
          if ("revokedAt" in where && d.revokedAt !== null) continue;
          Object.assign(d, data);
          count += 1;
        }
        return { count };
      },
    },
    htgWorkerLease: {
      findFirst: async ({
        where,
      }: {
        where: { workerId: string; status: string; leaseUntil: { gt: Date } };
      }) => {
        for (const row of leases.values()) {
          if (
            row.workerId === where.workerId &&
            row.status === where.status &&
            row.leaseUntil > where.leaseUntil.gt
          ) {
            return row;
          }
        }
        return null;
      },
      findUnique: async ({ where }: { where: { taskId: string } }) =>
        leases.get(where.taskId) ?? null,
      createMany: async ({
        data,
        skipDuplicates,
      }: {
        data: FakeLease;
        skipDuplicates?: boolean;
      }) => {
        if (leases.has(data.taskId)) {
          if (skipDuplicates) return { count: 0 };
          throw new Error("Duplicate lease");
        }
        leases.set(data.taskId, { ...data });
        return { count: 1 };
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: {
          taskId: string;
          workerId?: string;
          leaseId?: string;
          status?: string;
          leaseUntil?: { gt?: Date; lte?: Date };
        };
        data: Partial<FakeLease>;
      }) => {
        const row = leases.get(where.taskId);
        if (!row) return { count: 0 };
        if (where.workerId && row.workerId !== where.workerId) return { count: 0 };
        if (where.leaseId && row.leaseId !== where.leaseId) return { count: 0 };
        if (where.status && row.status !== where.status) return { count: 0 };
        if (where.leaseUntil?.gt && !(row.leaseUntil > where.leaseUntil.gt)) return { count: 0 };
        if (where.leaseUntil?.lte && !(row.leaseUntil <= where.leaseUntil.lte)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
  };
  const prisma = {
    ...txModels,
    $transaction: async <T>(fn: (tx: typeof txModels) => Promise<T>) => fn(txModels),
  };

  return {
    prisma: prisma as unknown as PrismaClient,
    users,
    licenses,
    spaces,
    members,
    devices,
  };
}

describe("HTG Worker self-pair, 403 LICENSE_INACTIVE vs 401 DEVICE_REVOKED, recovery, and Admin pairing", () => {
  it("supports employee & admin self-pair, distinguishes 403 vs 401, recovers on license reactivation, and disconnects on revoke", async () => {
    const store = createFakeWorkerPrisma();
    const orgId = "org-1";
    const spaceId = "space-1";
    const superAdminId = "super-admin-1";
    const envAdminId = "env-admin-1";
    const employeeId = "employee-1";
    const revision = sha("worker-rev-1");

    store.spaces.set(spaceId, { id: spaceId, organizationId: orgId });
    store.users.set(superAdminId, {
      id: superAdminId,
      email: "boss@example.invalid",
      deactivatedAt: null,
    });
    store.users.set(envAdminId, {
      id: envAdminId,
      email: "ops-admin@example.invalid",
      deactivatedAt: null,
    });
    store.users.set(employeeId, {
      id: employeeId,
      email: "emp@example.invalid",
      deactivatedAt: null,
    });
    store.members.push({ userId: envAdminId, organizationId: orgId, createdAt: new Date() });

    const empLicense: FakeLicense = {
      id: "lic-emp",
      userId: employeeId,
      organizationId: orgId,
      status: "ACTIVE",
      systemRole: "EMPLOYEE",
      maxDevices: 1,
      startsAt: null,
      expiresAt: null,
      createdAt: new Date(),
    };
    const superAdminLicense: FakeLicense = {
      id: "lic-admin",
      userId: superAdminId,
      organizationId: orgId,
      status: "ACTIVE",
      systemRole: "SUPER_ADMIN",
      maxDevices: 2,
      startsAt: null,
      expiresAt: null,
      createdAt: new Date(),
    };
    store.licenses.push(empLicense, superAdminLicense);

    const scratch = await mkdtemp(path.join(tmpdir(), "htg-worker-unit-"));
    const root = path.join(scratch, "worker-v1");
    await mkdir(path.join(root, "release"), { recursive: true });
    await writeFile(path.join(root, "release", "HT-GROUP-Worker.zip"), "zip-bytes");

    const disconnected: Array<{ workerId: string; mode?: "revoked" | "suspended" }> = [];
    const app = new Hono();
    mountHtgWorkerRoutes(app, {
      prisma: store.prisma,
      root,
      adminEmails: ["ops-admin@example.invalid"],
      trustedOrigin: (origin) => origin === "https://nv.vuatudong.com",
      devices: {
        disconnectHtgWorker: async (workerId, mode) => {
          disconnected.push({ workerId, mode });
        },
      },
      sessionActor: async (r) => {
        const id = r.headers.get("x-test-actor");
        if (!id) return null;
        const user = store.users.get(id);
        return user ? ({ userId: id, spaceId, email: user.email } as Actor) : null;
      },
    });

    try {
      const req = (
        method: string,
        route: string,
        body?: unknown,
        headers: Record<string, string> = {},
      ) =>
        app.request(`http://localhost/api/v1/htg-worker${route}`, {
          method,
          headers: {
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
            ...headers,
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });

      // 1. Origin & auth guards on /self/pair
      expect((await req("POST", "/self/pair", { name: "PC", platform: "win32" })).status).toBe(401);
      expect(
        (
          await req(
            "POST",
            "/self/pair",
            { name: "PC", platform: "win32" },
            { "x-test-actor": employeeId, origin: "https://evil.example" },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await req(
            "POST",
            "/self/pair",
            { name: "", platform: "freebsd" },
            { "x-test-actor": employeeId },
          )
        ).status,
      ).toBe(400);

      // 2. Employee self-pair + device limit (maxDevices = 1) + /self/status
      const empPairRes = await req(
        "POST",
        "/self/pair",
        { name: "Employee Mac", platform: "darwin" },
        { "x-test-actor": employeeId, origin: "https://nv.vuatudong.com" },
      );
      expect(empPairRes.status).toBe(201);
      const empDevice = (await empPairRes.json()) as {
        deviceId: string;
        token: string;
        userId: string;
      };
      expect(empDevice.userId).toBe(employeeId);

      const overLimitRes = await req(
        "POST",
        "/self/pair",
        { name: "Second Mac", platform: "darwin" },
        { "x-test-actor": employeeId },
      );
      expect(overLimitRes.status).toBe(409);

      // 3. Heartbeat & claim succeed when license is ACTIVE
      const empAuth = { authorization: `Bearer ${empDevice.token}` };
      expect(
        (await req("POST", "/heartbeat", { revision, ready: true, voiceReady: false }, empAuth))
          .status,
      ).toBe(200);
      expect((await req("POST", "/claim", {}, empAuth)).status).toBe(200);

      const statusRes = await req("GET", "/self/status", undefined, {
        "x-test-actor": employeeId,
      });
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as {
        devices: Array<{ id: string; name: string; ready: boolean; lastSeenAt: string | null }>;
      };
      expect(statusBody.devices).toHaveLength(1);
      expect(statusBody.devices[0]?.id).toBe(empDevice.deviceId);
      expect(statusBody.devices[0]?.ready).toBe(true);
      expect(statusBody.devices[0]?.lastSeenAt).not.toBeNull();

      // 4. Suspending license returns 403 LICENSE_INACTIVE (NOT 401), and reactivating recovers automatically
      empLicense.status = "SUSPENDED";
      const suspendedHb = await req(
        "POST",
        "/heartbeat",
        { revision, ready: true, voiceReady: false },
        empAuth,
      );
      expect(suspendedHb.status).toBe(403);
      expect(await suspendedHb.json()).toEqual({
        error: "Employee license inactive",
        code: "LICENSE_INACTIVE",
      });

      const suspendedClaim = await req("POST", "/claim", {}, empAuth);
      expect(suspendedClaim.status).toBe(403);
      expect(await suspendedClaim.json()).toEqual({
        error: "Employee license inactive",
        code: "LICENSE_INACTIVE",
      });

      // Self-pair is also refused with 403 while license is suspended
      expect(
        (
          await req(
            "POST",
            "/self/pair",
            { name: "While Suspended", platform: "linux" },
            { "x-test-actor": employeeId },
          )
        ).status,
      ).toBe(403);

      // Restore license -> worker immediately resumes without re-pairing
      empLicense.status = "ACTIVE";
      expect(
        (await req("POST", "/heartbeat", { revision, ready: true, voiceReady: true }, empAuth))
          .status,
      ).toBe(200);
      expect((await req("POST", "/claim", {}, empAuth)).status).toBe(200);

      // 5. Admin pairing for SUPER_ADMIN (via /admin/:userId/pair -> /pair) AND env-configured Admin (via /self/pair & /release)
      const adminCodeRes = await req(
        "POST",
        `/admin/${superAdminId}/pair`,
        {},
        { "x-test-actor": superAdminId },
      );
      expect(adminCodeRes.status).toBe(200);
      const { code: adminCode } = (await adminCodeRes.json()) as { code: string };
      const adminPairRes = await req("POST", "/pair", {
        code: adminCode,
        name: "Boss Rig",
        platform: "win32",
      });
      expect(adminPairRes.status).toBe(201);

      const envAdminSelfPair = await req(
        "POST",
        "/self/pair",
        { name: "Ops Linux", platform: "linux" },
        { "x-test-actor": envAdminId },
      );
      expect(envAdminSelfPair.status).toBe(201);
      const envAdminWorker = (await envAdminSelfPair.json()) as { token: string };
      expect(
        (
          await req(
            "POST",
            "/heartbeat",
            { revision, ready: true, voiceReady: false },
            { authorization: `Bearer ${envAdminWorker.token}` },
          )
        ).status,
      ).toBe(200);
      expect((await req("GET", "/release", undefined, { "x-test-actor": envAdminId })).status).toBe(
        200,
      );
      expect(
        (await req("GET", "/release", undefined, { "x-test-actor": superAdminId })).status,
      ).toBe(200);

      // 6. Permanent device revocation returns 401 DEVICE_REVOKED and triggers instant disconnectHtgWorker
      const revokeRes = await req(
        "POST",
        `/admin/${employeeId}/revoke/${empDevice.deviceId}`,
        {},
        { "x-test-actor": superAdminId },
      );
      expect(revokeRes.status).toBe(200);
      expect(disconnected).toEqual([{ workerId: empDevice.deviceId, mode: "revoked" }]);

      const revokedHb = await req(
        "POST",
        "/heartbeat",
        { revision, ready: true, voiceReady: false },
        empAuth,
      );
      expect(revokedHb.status).toBe(401);
      expect(await revokedHb.json()).toEqual({
        error: "Device unauthorized or revoked",
        code: "DEVICE_REVOKED",
      });

      const revokedClaim = await req("POST", "/claim", {}, empAuth);
      expect(revokedClaim.status).toBe(401);
      expect(await revokedClaim.json()).toEqual({
        error: "Device unauthorized or revoked",
        code: "DEVICE_REVOKED",
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("writes and updates tasks/<taskId>/lease.json atomically on /claim, /renew, and /finish", async () => {
    const store = createFakeWorkerPrisma();
    const orgId = "org-lease";
    const spaceId = "space-lease";
    const employeeId = "employee-lease";
    const revision = sha("worker-rev-lease");
    const taskId = sha("lease-task-1");
    const scope = sha(`${employeeId}|${spaceId}`);
    const input = Buffer.from("input archive bytes");
    const output = Buffer.from("output archive bytes");

    store.spaces.set(spaceId, { id: spaceId, organizationId: orgId });
    store.users.set(employeeId, {
      id: employeeId,
      email: "lease-emp@example.invalid",
      deactivatedAt: null,
    });
    store.licenses.push({
      id: "lic-lease",
      userId: employeeId,
      organizationId: orgId,
      status: "ACTIVE",
      systemRole: "EMPLOYEE",
      maxDevices: 1,
      startsAt: null,
      expiresAt: null,
      createdAt: new Date(),
    });

    const scratch = await mkdtemp(path.join(tmpdir(), "htg-worker-lease-"));
    const root = path.join(scratch, "worker-v1");
    await mkdir(path.join(scratch, "scopes"), { recursive: true });
    await writeFile(
      path.join(scratch, "scopes", `${scope}.json`),
      JSON.stringify({ userId: employeeId, spaceId }),
    );
    await mkdir(path.join(root, "tasks", taskId), { recursive: true });
    await writeFile(path.join(root, "tasks", taskId, "input.zip"), input);
    await writeFile(
      path.join(root, "tasks", taskId, "request.json"),
      JSON.stringify({
        taskId,
        userId: employeeId,
        scope,
        stage: "RENDERING",
        revision,
        bytes: input.length,
        sha256: sha(input),
        deadline: Date.now() / 1000 + 300,
      }),
    );

    const app = new Hono();
    mountHtgWorkerRoutes(app, {
      prisma: store.prisma,
      root,
      adminEmails: [],
      trustedOrigin: () => false,
      sessionActor: async (r) =>
        r.headers.get("x-test-actor") === employeeId
          ? ({ userId: employeeId, spaceId, email: "lease-emp@example.invalid" } as Actor)
          : null,
    });

    try {
      const pairRes = await app.request("http://localhost/api/v1/htg-worker/self/pair", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": employeeId },
        body: JSON.stringify({ name: "Worker Mac", platform: "darwin" }),
      });
      expect(pairRes.status).toBe(201);
      const { deviceId, token } = (await pairRes.json()) as { deviceId: string; token: string };
      const auth = { authorization: `Bearer ${token}` };

      const hbRes = await app.request("http://localhost/api/v1/htg-worker/heartbeat", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({ revision, ready: true }),
      });
      expect(hbRes.status).toBe(200);

      const claimRes = await app.request("http://localhost/api/v1/htg-worker/claim", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({}),
      });
      expect(claimRes.status).toBe(200);
      const { task } = (await claimRes.json()) as { task: { taskId: string; leaseId: string } };
      expect(task.taskId).toBe(taskId);

      const leasePath = path.join(root, "tasks", taskId, "lease.json");
      type LeaseFile = {
        taskId: string;
        userId: string;
        deviceId: string;
        workerId: string;
        leaseId: string;
        status: string;
        claimedAt: string;
        renewedAt: string;
        leaseUntil: string;
      };
      const claimedLease = JSON.parse(await readFile(leasePath, "utf8")) as LeaseFile;
      expect(claimedLease).toMatchObject({
        taskId,
        userId: employeeId,
        deviceId,
        workerId: deviceId,
        leaseId: task.leaseId,
        status: "ACTIVE",
      });
      expect(claimedLease.claimedAt).toBe(claimedLease.renewedAt);
      expect(Date.parse(claimedLease.leaseUntil)).toBeGreaterThan(Date.now());

      const leaseHeaders = { ...auth, "x-htg-lease": task.leaseId };
      const renewRes = await app.request(
        `http://localhost/api/v1/htg-worker/tasks/${taskId}/renew`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...leaseHeaders },
          body: JSON.stringify({}),
        },
      );
      expect(renewRes.status).toBe(200);
      const renewedLease = JSON.parse(await readFile(leasePath, "utf8")) as LeaseFile;
      expect(renewedLease.status).toBe("ACTIVE");
      expect(renewedLease.claimedAt).toBe(claimedLease.claimedAt);
      expect(Date.parse(renewedLease.renewedAt)).toBeGreaterThanOrEqual(
        Date.parse(claimedLease.renewedAt),
      );

      const uploadRes = await app.request(
        `http://localhost/api/v1/htg-worker/tasks/${taskId}/output?offset=0`,
        {
          method: "POST",
          headers: { "content-type": "application/octet-stream", ...leaseHeaders },
          body: Uint8Array.from(output),
        },
      );
      expect(uploadRes.status).toBe(200);

      const finishRes = await app.request(
        `http://localhost/api/v1/htg-worker/tasks/${taskId}/finish`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...leaseHeaders },
          body: JSON.stringify({ bytes: output.length, sha256: sha(output) }),
        },
      );
      expect(finishRes.status).toBe(200);

      const finishedLease = JSON.parse(await readFile(leasePath, "utf8")) as LeaseFile;
      expect(finishedLease).toMatchObject({
        taskId,
        userId: employeeId,
        deviceId,
        workerId: deviceId,
        leaseId: task.leaseId,
        status: "COMPLETE",
        claimedAt: claimedLease.claimedAt,
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!database)(
  "HTG Worker live HTTP and PostgreSQL (transport only, no video rendering)",
  () => {
    let db: ReturnType<typeof createDb>;
    let scratch: string;
    let server: ReturnType<typeof serve>;
    let base: string;
    const stamp = Date.now().toString();
    const org = `worker-test-org-${stamp}`;
    const space = `worker-test-space-${stamp}`;
    const owner = `worker-admin-${stamp}`;
    const employee = `worker-employee-${stamp}`;
    const other = `worker-other-${stamp}`;
    const revision = sha("release");
    const input = Buffer.from("actual binary transfer-check fixture; not a video");
    const output = Buffer.from("actual returned transfer-check fixture; not a video");
    const task = sha(`one-job-${stamp}`);
    const scope = sha(`${employee}|${space}`);
    const disconnected: Array<{ workerId: string; mode?: "revoked" | "suspended" }> = [];

    beforeAll(async () => {
      db = createDb(database!, { encryptContent: false });
      await runAsSystem("create isolated worker test fixtures", async () => {
        await db.prisma.organization.create({
          data: { id: org, name: "Worker QA", slug: org, createdAt: new Date() },
        });
        for (const id of [owner, employee, other]) {
          await db.prisma.user.create({
            data: { id, name: id, email: `${id}@example.invalid`, emailVerified: true },
          });
          await db.prisma.employeeLicense.create({
            data: {
              organizationId: org,
              userId: id,
              systemRole: id === owner ? "SUPER_ADMIN" : "EMPLOYEE",
              status: "ACTIVE",
              maxDevices: 1,
            },
          });
        }
        await db.prisma.space.create({ data: { id: space, organizationId: org, name: "QA" } });
      });
      scratch = await mkdtemp(path.join(tmpdir(), "htg-worker-http-"));
      const root = path.join(scratch, "worker-v1");
      await mkdir(path.join(scratch, "scopes"), { recursive: true });
      await writeFile(
        path.join(scratch, "scopes", `${scope}.json`),
        JSON.stringify({ userId: employee, spaceId: space }),
      );
      await mkdir(path.join(root, "tasks", task), { recursive: true });
      await writeFile(path.join(root, "tasks", task, "input.zip"), input);
      await writeFile(
        path.join(root, "tasks", task, "request.json"),
        JSON.stringify({
          taskId: task,
          userId: employee,
          scope,
          stage: "ANALYZING",
          revision,
          bytes: input.length,
          sha256: sha(input),
          deadline: Date.now() / 1000 + 300,
        }),
      );
      const app = new Hono();
      mountHtgWorkerRoutes(app, {
        prisma: db.prisma,
        root,
        adminEmails: [],
        trustedOrigin: () => false,
        devices: {
          disconnectHtgWorker: async (workerId, mode) => {
            disconnected.push({ workerId, mode });
          },
        },
        // Inject identity only in this isolated HTTP test; role and all worker authorization use PostgreSQL.
        sessionActor: async (r) => {
          const id = r.headers.get("x-test-actor");
          return id === owner || id === employee || id === other
            ? ({ userId: id, spaceId: space } as Actor)
            : null;
        },
      });
      const port = await new Promise<number>((resolve) => {
        server = serve(
          { fetch: app.fetch, hostname: "127.0.0.1", port: 0, overrideGlobalObjects: false },
          (x) => resolve(x.port),
        );
      });
      base = `http://127.0.0.1:${port}/api/v1/htg-worker`;
    }, 30000);

    afterAll(async () => {
      if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
      await db?.pool.end();
      if (scratch) await rm(scratch, { recursive: true, force: true });
    });

    async function post(route: string, body: unknown = {}, headers: Record<string, string> = {}) {
      return fetch(base + route, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    }

    async function pair(userId: string) {
      let r = await post(`/admin/${userId}/pair`, {}, { "x-test-actor": owner });
      expect(r.status, await r.clone().text()).toBe(200);
      const { code } = (await r.json()) as { code: string };
      r = await post("/pair", { code, name: "QA-loopback-not-employee-PC", platform: "linux" });
      expect(r.status, await r.clone().text()).toBe(201);
      const d = (await r.json()) as { deviceId: string; token: string };
      expect((await post("/pair", { code, name: "duplicate", platform: "linux" })).status).toBe(
        403,
      );
      return { ...d, headers: { authorization: `Bearer ${d.token}` } };
    }

    it("checks admin role, self-pair, one-use enrollment, isolation, real transfer, revocation (401) and license suspension/recovery (403 -> 200)", async () => {
      expect((await post(`/admin/${employee}/pair`)).status).toBe(403);
      expect((await post(`/admin/${employee}/pair`, {}, { "x-test-actor": employee })).status).toBe(
        403,
      );

      // Admin can pair a worker for themselves, and employee can self-pair directly
      const adminWorker = await pair(owner);
      expect(
        (
          await post(
            "/heartbeat",
            { revision, ready: true, voiceReady: false },
            adminWorker.headers,
          )
        ).status,
      ).toBe(200);

      const selfPairRes = await post(
        "/self/pair",
        { name: "QA-self-paired", platform: "darwin" },
        { "x-test-actor": other },
      );
      expect(selfPairRes.status, await selfPairRes.clone().text()).toBe(201);
      const b = (await selfPairRes.json()) as { deviceId: string; token: string; userId: string };
      expect(b.userId).toBe(other);
      const bHeaders = { authorization: `Bearer ${b.token}` };
      expect(
        (
          await post(
            "/self/pair",
            { name: "over-limit", platform: "darwin" },
            { "x-test-actor": other },
          )
        ).status,
      ).toBe(409);

      const a = await pair(employee);
      const python = await promisify(execFile)(
        "python3",
        [
          "-c",
          "import sys,os;sys.path.insert(0,'tools/htg-worker');import worker; print(worker.request('/heartbeat', {'revision':os.environ['HTG_TEST_REV'],'ready':True,'voiceReady':False},os.environ['HTG_TEST_TOKEN']))",
        ],
        {
          env: {
            ...process.env,
            HTG_WORKER_TEST: "1",
            HTG_WORKER_SERVER: base.replace("/api/v1/htg-worker", ""),
            HTG_TEST_REV: revision,
            HTG_TEST_TOKEN: a.token,
            PYTHONDONTWRITEBYTECODE: "1",
          },
        },
      );
      expect(python.stdout).toContain("'ok': True");
      expect(
        (await post("/heartbeat", { revision, ready: true, voiceReady: false }, bHeaders)).status,
      ).toBe(200);
      expect((await (await post("/claim", {}, bHeaders)).json()).task).toBeNull();
      const r = await post("/claim", {}, a.headers);
      expect(r.status, await r.clone().text()).toBe(200);
      const { task: claim } = (await r.json()) as {
        task: { taskId: string; leaseId: string; sha256: string };
      };
      expect(claim.taskId).toBe(task);
      expect(claim.sha256).toBe(sha(input));
      const headers = { ...a.headers, "x-htg-lease": claim.leaseId };
      const route = `/tasks/${task}`;
      expect(
        (
          await fetch(`${base}${route}/input?offset=0`, {
            headers: { ...bHeaders, "x-htg-lease": claim.leaseId },
          })
        ).status,
      ).toBe(403);
      const bytes = await fetch(`${base}${route}/input?offset=0`, { headers });
      expect(bytes.status).toBe(200);
      expect(Buffer.from(await bytes.arrayBuffer())).toEqual(input);
      expect((await post(`${route}/renew`, {}, headers)).status).toBe(200);
      const sent = await fetch(`${base}${route}/output?offset=0`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/octet-stream" },
        body: Uint8Array.from(output),
      });
      expect(sent.status, await sent.clone().text()).toBe(200);
      expect(
        (await post(`${route}/finish`, { bytes: output.length, sha256: sha("wrong") }, headers))
          .status,
      ).toBe(409);
      expect(
        (await post(`${route}/finish`, { bytes: output.length, sha256: sha(output) }, headers))
          .status,
      ).toBe(200);
      const result = JSON.parse(
        await readFile(path.join(scratch, "worker-v1", "tasks", task, "result.json"), "utf8"),
      );
      expect(result.sha256).toBe(sha(output));
      expect(
        await readFile(path.join(scratch, "worker-v1", "tasks", task, claim.leaseId, "output.zip")),
      ).toEqual(output);
      expect((await (await post("/claim", {}, a.headers)).json()).task).toBeNull();
      const activeTask = sha(`active-task-${stamp}`);
      await mkdir(path.join(scratch, "worker-v1", "tasks", activeTask), { recursive: true });
      await writeFile(path.join(scratch, "worker-v1", "tasks", activeTask, "input.zip"), input);
      await writeFile(
        path.join(scratch, "worker-v1", "tasks", activeTask, "request.json"),
        JSON.stringify({
          taskId: activeTask,
          userId: employee,
          scope,
          stage: "ANALYZING",
          revision,
          bytes: input.length,
          sha256: sha(input),
          deadline: Date.now() / 1000 + 300,
        }),
      );
      const active = (await (await post("/claim", {}, a.headers)).json()) as {
        task: { taskId: string; leaseId: string };
      };
      expect(active.task.taskId).toBe(activeTask);
      expect(
        (await post(`/admin/${employee}/revoke/${a.deviceId}`, {}, { "x-test-actor": owner }))
          .status,
      ).toBe(200);
      expect(disconnected).toContainEqual({ workerId: a.deviceId, mode: "revoked" });
      expect(
        (
          await post(
            `/tasks/${activeTask}/renew`,
            {},
            { ...a.headers, "x-htg-lease": active.task.leaseId },
          )
        ).status,
      ).toBe(403);

      const revokedHb = await post(
        "/heartbeat",
        { revision, ready: true, voiceReady: true },
        a.headers,
      );
      expect(revokedHb.status).toBe(401);
      expect((await revokedHb.json()) as { code: string }).toMatchObject({
        code: "DEVICE_REVOKED",
      });

      await runAsSystem("suspend QA license", () =>
        db.prisma.employeeLicense.updateMany({
          where: { userId: other, organizationId: org },
          data: { status: "SUSPENDED" },
        }),
      );
      const suspendedClaim = await post("/claim", {}, bHeaders);
      expect(suspendedClaim.status).toBe(403);
      expect((await suspendedClaim.json()) as { code: string }).toMatchObject({
        code: "LICENSE_INACTIVE",
      });

      await runAsSystem("restore QA license", () =>
        db.prisma.employeeLicense.updateMany({
          where: { userId: other, organizationId: org },
          data: { status: "ACTIVE" },
        }),
      );
      expect(
        (await post("/heartbeat", { revision, ready: true, voiceReady: false }, bHeaders)).status,
      ).toBe(200);
      expect((await post("/claim", {}, bHeaders)).status).toBe(200);
    }, 30000);
  },
);
