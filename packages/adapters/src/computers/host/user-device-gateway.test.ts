import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { USER_DEVICE_CONNECT_PATH } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { routeSourceAddress } from "../../devices/transport/desktop-forwarding.js";
import type { HostComputerRequest } from "./host-computer-protocol.js";
import {
  createUserDevicesLocalAiTransport,
  HTG_WORKER_ROUTE_PREFIX,
  hasActiveHtgWorkerAccess,
  runLocalAiGateway,
} from "./local-ai-device-gateway.js";
import type { UserDeviceSocket } from "./user-device-gateway.js";
import {
  createUserDeviceToken,
  hashUserDeviceToken,
  USER_DEVICE_DISCONNECT_PATH,
  USER_DEVICE_FORWARD_PATH,
  USER_DEVICE_OFFLINE_MESSAGE,
  UserDeviceHub,
  UserDevices,
  userDeviceBearer,
  userDeviceDisconnectBody,
  userDeviceForwardBody,
  userDeviceForwardSecret,
  userDeviceInternalAddress,
  validUserDeviceForwardSecret,
} from "./user-device-gateway.js";
import { USER_DEVICE_SUSPENDED_HEADER } from "./user-device-protocol.js";

interface DeviceRow {
  id: string;
  userId: string;
  name: string;
  platform: string;
  tokenHash: string;
  kind?: string;
  createdAt?: Date;
  revokedAt: Date | null;
  lastSeenAt: Date | null;
}
interface ConnectionRow {
  deviceId: string;
  connectionId: string;
  address: string;
  connectedAt: Date;
  heartbeatAt: Date;
}
interface UserRow {
  id: string;
  email: string;
  deactivatedAt: Date | null;
}
interface EmployeeLicenseRow {
  id: string;
  userId: string;
  organizationId: string;
  status: string;
  systemRole: string;
  startsAt: Date | null;
  expiresAt: Date | null;
}
interface HtgWorkerRow {
  id: string;
  userId: string;
  organizationId: string;
  name: string;
  platform: string;
  tokenHash: string;
  createdAt?: Date;
  revokedAt: Date | null;
  lastSeenAt: Date | null;
}
interface HtgWorkerLeaseRow {
  taskId: string;
  workerId: string;
  leaseId: string;
  leaseUntil: Date;
  status: string;
}

/** The handful of Prisma calls the hub and gateway make, over in-memory tables. */
function fakePrisma() {
  const devices = new Map<string, DeviceRow>();
  const connections = new Map<string, ConnectionRow>();
  const users = new Map<string, UserRow>();
  const employeeLicenses = new Map<string, EmployeeLicenseRow>();
  const htgWorkers = new Map<string, HtgWorkerRow>();
  const htgLeases = new Map<string, HtgWorkerLeaseRow>();
  let signedInUsers: Set<string> | null = null;
  const ids = (where: { id?: { in: string[] } | string }) =>
    typeof where.id === "string" ? [where.id] : (where.id?.in ?? [...devices.keys()]);
  const prisma = {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null,
    },
    employeeLicense: {
      findMany: async ({
        where,
      }: {
        where: {
          userId: string;
          organizationId: string;
          status: string;
          systemRole: { in: string[] };
        };
      }) =>
        [...employeeLicenses.values()].filter(
          (row) =>
            row.userId === where.userId &&
            row.organizationId === where.organizationId &&
            row.status === where.status &&
            where.systemRole.in.includes(row.systemRole),
        ),
    },
    htgWorkerDevice: {
      findUnique: async ({ where }: { where: { tokenHash?: string; id?: string } }) => {
        if (where.id !== undefined) return htgWorkers.get(where.id) ?? null;
        return [...htgWorkers.values()].find((row) => row.tokenHash === where.tokenHash) ?? null;
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<HtgWorkerRow> }) =>
        Object.assign(htgWorkers.get(where.id)!, data),
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: { in: string[] } };
        data: Partial<HtgWorkerRow>;
      }) => {
        for (const id of where.id.in) {
          if (htgWorkers.has(id)) Object.assign(htgWorkers.get(id)!, data);
        }
        return { count: where.id.in.length };
      },
      findMany: async ({
        where,
      }: {
        where: { userId?: string; revokedAt?: null; id?: { in: string[] } };
      }) => {
        if (where.id?.in) {
          return where.id.in.map((id) => htgWorkers.get(id)).filter((r): r is HtgWorkerRow => !!r);
        }
        return [...htgWorkers.values()]
          .filter(
            (row) =>
              (where.userId === undefined || row.userId === where.userId) &&
              (where.revokedAt !== null || row.revokedAt === null),
          )
          .sort((a, b) => {
            const byTime = (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0);
            return byTime || a.id.localeCompare(b.id);
          });
      },
    },
    htgWorkerLease: {
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { taskId: string };
        create: HtgWorkerLeaseRow;
        update: Partial<HtgWorkerLeaseRow>;
      }) => {
        const existing = htgLeases.get(where.taskId);
        if (existing) Object.assign(existing, update);
        else htgLeases.set(where.taskId, { ...create });
      },
      findUnique: async ({ where }: { where: { taskId: string } }) =>
        htgLeases.get(where.taskId) ?? null,
      findMany: async ({
        where,
      }: {
        where: {
          taskId: { in: string[] };
          leaseUntil: { gt: Date };
          status: { startsWith: string };
        };
      }) =>
        [...htgLeases.values()].filter(
          (row) =>
            where.taskId.in.includes(row.taskId) &&
            row.leaseUntil > where.leaseUntil.gt &&
            row.status.startsWith(where.status.startsWith),
        ),
      updateMany: async ({
        where,
        data,
      }: {
        where: { leaseId: { in: string[] } };
        data: Partial<HtgWorkerLeaseRow>;
      }) => {
        for (const row of htgLeases.values()) {
          if (where.leaseId.in.includes(row.leaseId)) Object.assign(row, data);
        }
        return { count: 0 };
      },
      deleteMany: async ({
        where,
      }: {
        where: { taskId?: string; leaseId: string | { in: string[] } };
      }) => {
        const idsToDelete = typeof where.leaseId === "string" ? [where.leaseId] : where.leaseId.in;
        for (const [key, row] of htgLeases) {
          if (
            (where.taskId === undefined || row.taskId === where.taskId) &&
            idsToDelete.includes(row.leaseId)
          ) {
            htgLeases.delete(key);
          }
        }
        return { count: 0 };
      },
    },
    userDevice: {
      findUnique: async ({
        where,
      }: {
        where: { tokenHash?: string; id?: string; kind?: string };
      }) =>
        [...devices.values()].find(
          (row) =>
            (where.id === undefined || row.id === where.id) &&
            (where.tokenHash === undefined || row.tokenHash === where.tokenHash) &&
            (where.kind === undefined || (row.kind ?? "computer") === where.kind),
        ) ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Partial<DeviceRow> }) =>
        Object.assign(devices.get(where.id)!, data),
      updateMany: async ({ where, data }: { where: { id: { in: string[] } }; data: object }) => {
        for (const id of ids(where)) if (devices.has(id)) Object.assign(devices.get(id)!, data);
        return { count: 0 };
      },
      findMany: async ({
        where,
        select,
      }: {
        where: { id?: { in: string[] }; userId?: string; kind?: string };
        select?: { connections?: { where: { heartbeatAt: { gt: Date } } } };
      }) =>
        where.userId !== undefined
          ? [...devices.values()]
              .filter(
                (row) =>
                  row.userId === where.userId &&
                  !row.revokedAt &&
                  (row.kind ?? "computer") === where.kind,
              )
              .map((row) => ({
                ...row,
                connections: [...connections.values()].filter(
                  (connection) =>
                    connection.deviceId === row.id &&
                    connection.heartbeatAt > select!.connections!.where.heartbeatAt.gt,
                ),
              }))
          : ids(where)
              .map((id) => devices.get(id))
              .filter((row) => row?.revokedAt),
      findFirst: async ({
        where,
        orderBy,
      }: {
        where: { userId: string; revokedAt: null; kind: string };
        orderBy?: { createdAt: "asc" | "desc" };
      }) => {
        const matches = [...devices.values()].filter(
          (row) =>
            row.userId === where.userId &&
            !row.revokedAt &&
            (row.kind ?? "computer") === where.kind,
        );
        if (orderBy) {
          const direction = orderBy.createdAt === "asc" ? 1 : -1;
          matches.sort(
            (a, b) => direction * ((a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0)),
          );
        }
        return matches[0] ?? null;
      },
    },
    userDeviceConnection: {
      upsert: async ({ where, create }: { where: { deviceId: string }; create: ConnectionRow }) =>
        connections.set(where.deviceId, { ...create }),
      updateMany: async ({ data }: { data: Partial<ConnectionRow> }) => {
        for (const row of connections.values()) Object.assign(row, data);
        return { count: connections.size };
      },
      deleteMany: async ({ where }: { where: { connectionId: string | { in: string[] } } }) => {
        const gone =
          typeof where.connectionId === "string" ? [where.connectionId] : where.connectionId.in;
        for (const [key, row] of connections)
          if (gone.includes(row.connectionId)) connections.delete(key);
        return { count: 0 };
      },
      findUnique: async ({ where }: { where: { deviceId: string } }) =>
        connections.get(where.deviceId) ?? null,
      findFirst: async ({
        where,
      }: {
        where: {
          deviceId?: string;
          heartbeatAt: { gt: Date };
          device: { userId: string; kind: string };
        };
      }) => {
        const row = [...connections.values()]
          .filter((connection) => {
            const device = devices.get(connection.deviceId);
            return (
              device &&
              (where.deviceId === undefined || connection.deviceId === where.deviceId) &&
              device.userId === where.device.userId &&
              (device.kind ?? "computer") === where.device.kind &&
              !device.revokedAt &&
              connection.heartbeatAt > where.heartbeatAt.gt
            );
          })
          .sort((a, b) => {
            const left = devices.get(a.deviceId)!;
            const right = devices.get(b.deviceId)!;
            const byPairing = (left.createdAt?.getTime() ?? 0) - (right.createdAt?.getTime() ?? 0);
            return byPairing || a.deviceId.localeCompare(b.deviceId);
          })[0];
        if (!row) return null;
        const device = devices.get(row.deviceId)!;
        return { ...row, device: { name: device.name, platform: device.platform } };
      },
    },
    session: {
      findMany: async ({
        where,
      }: {
        where: { userId?: { in: string[] }; id?: { in: string[] } };
      }) => {
        if (where.userId?.in) {
          return where.userId.in
            .filter((userId) => (signedInUsers ? signedInUsers.has(userId) : true))
            .map((userId) => ({ userId }));
        }
        return (where.id?.in ?? []).map((id) => ({ id }));
      },
    },
    $transaction: (run: (tx: unknown) => Promise<unknown>) => run(prisma),
  };
  return {
    prisma: prisma as unknown as PrismaClient,
    deviceRows: devices,
    connections,
    users,
    employeeLicenses,
    htgWorkers,
    htgLeases,
    setSignedInUsers: (next: Set<string> | null) => {
      signedInUsers = next;
    },
  };
}

class FakeSocket extends EventEmitter implements UserDeviceSocket {
  sent: Array<Record<string, unknown>> = [];
  closed?: { code?: number; reason?: string };
  pings = 0;
  send(data: string) {
    this.sent.push(JSON.parse(data));
    this.emit("sent");
  }
  close(code?: number, reason?: string) {
    if (this.closed) return;
    this.closed = { code, reason };
    this.emit("close");
  }
  ping() {
    this.pings += 1;
  }
  terminate() {
    this.close();
  }
  /** Device side: the next request the server sent. */
  async nextRequest() {
    while (true) {
      const request = this.sent.find((message) => message.type === "request" && !message.seen);
      if (request) {
        request.seen = true;
        return request as { id: string; request: HostComputerRequest };
      }
      await once(this, "sent");
    }
  }
  reply(id: string, frame: unknown) {
    this.emit("message", Buffer.from(JSON.stringify({ type: "frame", id, frame })));
  }
}

const device = { id: "device-1", userId: "user-1", name: "Laptop", platform: "darwin" };
const environment: HostComputerRequest = { method: "environment", botId: "bot-1" };
const secret = userDeviceForwardSecret("test-encryption-key");
const hubs: UserDeviceHub[] = [];

function setup() {
  const db = fakePrisma();
  db.deviceRows.set(device.id, {
    ...device,
    tokenHash: hashUserDeviceToken("a".repeat(64)),
    createdAt: new Date(0),
    revokedAt: null,
    lastSeenAt: null,
  });
  const hub = new UserDeviceHub({ prisma: db.prisma, address: "http://10.0.0.5:3100" });
  hubs.push(hub);
  const devices = new UserDevices({ prisma: db.prisma, forwardSecret: secret, hub });
  return { ...db, hub, devices };
}

async function collect<T>(iterable: AsyncIterable<T>) {
  const values: T[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

afterEach(async () => {
  await Promise.all(hubs.splice(0).map((hub) => hub.close()));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("device tokens", () => {
  it("are 32 random bytes, stored only as their sha256", () => {
    const token = createUserDeviceToken();
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(createUserDeviceToken()).not.toBe(token);
    expect(hashUserDeviceToken(token)).toMatch(/^[a-f0-9]{64}$/);
    expect(hashUserDeviceToken(token)).not.toBe(token);
  });

  it("accepts only a well-formed bearer", () => {
    const token = "b".repeat(64);
    expect(userDeviceBearer(`Bearer ${token}`)).toBe(token);
    expect(userDeviceBearer(token)).toBeNull();
    expect(userDeviceBearer(`Bearer ${token}x`)).toBeNull();
    expect(userDeviceBearer(undefined)).toBeNull();
  });

  it("authenticates a known token and refuses a revoked or unknown one", async () => {
    const { hub, deviceRows } = setup();
    await expect(hub.authenticate(`Bearer ${"a".repeat(64)}`)).resolves.toEqual(device);
    await expect(hub.authenticate(`Bearer ${"c".repeat(64)}`)).resolves.toBeNull();
    await expect(hub.authenticate("Bearer short")).resolves.toBeNull();
    deviceRows.get(device.id)!.revokedAt = new Date();
    await expect(hub.authenticate(`Bearer ${"a".repeat(64)}`)).resolves.toBeNull();
  });

  it("derives a forward secret from the shared key without exposing it", () => {
    expect(secret).toBe(userDeviceForwardSecret("test-encryption-key"));
    expect(secret).not.toContain("test-encryption-key");
    expect(userDeviceForwardSecret("other")).not.toBe(secret);
    expect(validUserDeviceForwardSecret(secret, `Bearer ${secret}`)).toBe(true);
    expect(validUserDeviceForwardSecret(secret, `Bearer ${secret.slice(1)}`)).toBe(false);
    expect(validUserDeviceForwardSecret(secret, secret)).toBe(false);
  });

  it("advertises a bound host as is and a wildcard host by its network address", async () => {
    const databaseUrl = "postgres://rakazo@127.0.0.1:5432/rakazo";
    await expect(
      userDeviceInternalAddress({ apiHost: "127.0.0.1", port: 3100, databaseUrl }),
    ).resolves.toBe("http://127.0.0.1:3100");
    await expect(
      userDeviceInternalAddress({ apiHost: "::1", port: 3100, databaseUrl }),
    ).resolves.toBe("http://[::1]:3100");
    await expect(
      userDeviceInternalAddress({ apiHost: "0.0.0.0", port: 3100, databaseUrl }),
    ).resolves.toMatch(/^http:\/\/.+:3100$/);
  });

  it("advertises a wildcard host on the network it reaches the database through", async () => {
    const nic = (address: string) => ({
      address,
      netmask: "255.255.0.0",
      family: "IPv4" as const,
      mac: "02:42:ac:00:00:01",
      internal: false,
      cidr: `${address}/16`,
    });
    const address = await userDeviceInternalAddress(
      { apiHost: "0.0.0.0", port: 3100, databaseUrl: "postgres://rakazo@postgres:5432/rakazo" },
      {
        interfaces: () => ({ eth0: [nic("172.20.0.2")], eth1: [nic("172.18.0.3")] }),
        sourceAddress: async (host) => (host === "postgres" ? "172.18.0.3" : undefined),
      },
    );
    expect(address).toBe("http://172.18.0.3:3100");
  });

  it("finds the local address routed to a host", async () => {
    await expect(routeSourceAddress("127.0.0.1")).resolves.toBe("127.0.0.1");
  });
});

describe("user device gateway in the holding process", () => {
  it("returns the earliest pairedSince date when the newer computer was inserted first", async () => {
    const { devices, deviceRows } = setup();
    const userId = "pair-order-user";
    const earlier = new Date("2026-01-01T00:00:00.000Z");
    const later = new Date("2026-01-02T00:00:00.000Z");
    for (const [name, createdAt] of [
      ["Later", later],
      ["Earlier", earlier],
    ] as const) {
      deviceRows.set(name, {
        id: name,
        userId,
        name,
        platform: "linux",
        kind: "computer",
        tokenHash: hashUserDeviceToken(createUserDeviceToken()),
        revokedAt: null,
        lastSeenAt: null,
        createdAt,
      });
    }
    await expect(devices.pairedSince(userId)).resolves.toEqual(earlier);
  });

  it("streams values, skipping heartbeats, until done", async () => {
    const { hub, devices, connections } = setup();
    const socket = new FakeSocket();
    await hub.attach(device, socket);
    expect(connections.get(device.id)).toMatchObject({ address: hub.address });
    await expect(devices.connected("user-1")).resolves.toEqual({
      deviceId: device.id,
      name: "Laptop",
      platform: "darwin",
    });
    await expect(devices.connected("user-2")).resolves.toBeNull();

    const result = collect(devices.request("user-1", environment, new AbortController().signal));
    const { id, request } = await socket.nextRequest();
    expect(request).toEqual(environment);
    socket.reply(id, { heartbeat: true });
    socket.reply(id, { value: { platform: "darwin" } });
    socket.reply(id, { done: true });
    await expect(result).resolves.toEqual([{ platform: "darwin" }]);
    expect(socket.sent.some((message) => message.type === "cancel")).toBe(false);
  });

  it("routes explicit ids without changing the default computer", async () => {
    const { hub, devices, deviceRows } = setup();
    const first = new FakeSocket();
    const second = new FakeSocket();
    const next = { ...device, id: "device-2", name: "Desk PC" };
    deviceRows.set(next.id, { ...deviceRows.get(device.id)!, ...next, createdAt: new Date(1) });
    await hub.attach(device, first);
    await hub.attach(next, second);
    expect((await devices.connected("user-1"))?.deviceId).toBe(device.id);
    expect(await devices.list("user-1")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ deviceId: device.id, connected: true, bound: true }),
        expect.objectContaining({ deviceId: next.id, connected: true, bound: false }),
      ]),
    );
    for (const [computerId, socket] of [
      [next.id, second],
      [undefined, first],
    ] as const) {
      const result = collect(
        devices.request("user-1", environment, AbortSignal.timeout(5000), computerId),
      );
      const { id } = await socket.nextRequest();
      socket.reply(id, { value: "ok" });
      socket.reply(id, { done: true });
      expect(await result).toEqual(["ok"]);
    }
  });

  it("keeps the default computer when either computer reconnects", async () => {
    const { hub, devices, deviceRows, connections } = setup();
    const next = { ...device, id: "device-2", name: "Desk PC" };
    deviceRows.set(next.id, { ...deviceRows.get(device.id)!, ...next, createdAt: new Date(1) });
    await hub.attach(device, new FakeSocket());
    await hub.attach(next, new FakeSocket());
    const bound = async () => (await devices.list("user-1")).find((row) => row.bound)?.deviceId;

    for (const [step, reconnecting] of [next, device, next].entries()) {
      await hub.attach(reconnecting, new FakeSocket());
      connections.get(reconnecting.id)!.connectedAt = new Date(Date.now() + (step + 1) * 1000);
      expect((await devices.connected("user-1"))?.deviceId).toBe(device.id);
      expect(await bound()).toBe(device.id);
    }
  });

  it("falls back to the next computer while the default is offline and returns to it", async () => {
    const { hub, devices, deviceRows, connections } = setup();
    const next = { ...device, id: "device-2", name: "Desk PC" };
    deviceRows.set(next.id, { ...deviceRows.get(device.id)!, ...next, createdAt: new Date(1) });
    await hub.attach(device, new FakeSocket());
    await hub.attach(next, new FakeSocket());

    connections.get(device.id)!.heartbeatAt = new Date(Date.now() - 10 * 60_000);
    expect((await devices.connected("user-1"))?.deviceId).toBe(next.id);
    expect((await devices.list("user-1")).find((row) => row.bound)?.deviceId).toBe(next.id);

    await hub.attach(device, new FakeSocket());
    expect((await devices.connected("user-1"))?.deviceId).toBe(device.id);
    expect((await devices.list("user-1")).find((row) => row.bound)?.deviceId).toBe(device.id);
  });

  it.each(["unknown", "foreign", "disabled", "disconnected"])(
    "refuses a %s id with another computer connected",
    async (kind) => {
      const { hub, devices, deviceRows, connections } = setup();
      const socket = new FakeSocket();
      await hub.attach(device, socket);
      const target = "device-2";
      if (kind !== "unknown") {
        deviceRows.set(target, {
          ...deviceRows.get(device.id)!,
          id: target,
          userId: kind === "foreign" ? "user-2" : "user-1",
          revokedAt: kind === "disabled" ? new Date() : null,
        });
        if (kind !== "disconnected")
          connections.set(target, { ...connections.get(device.id)!, deviceId: target });
      }
      expect(await devices.connected("user-1", target)).toBeNull();
      await expect(
        collect(devices.request("user-1", environment, AbortSignal.timeout(5000), target)),
      ).rejects.toThrow(USER_DEVICE_OFFLINE_MESSAGE);
      expect(socket.sent).toHaveLength(0);
    },
  );

  it("raises the device's error", async () => {
    const { hub, devices } = setup();
    const socket = new FakeSocket();
    await hub.attach(device, socket);
    const result = collect(devices.request("user-1", environment, new AbortController().signal));
    const { id } = await socket.nextRequest();
    socket.reply(id, { error: "Local computer is busy. Try again shortly." });
    await expect(result).rejects.toThrow("Local computer is busy");
  });

  it("is offline when no device is connected or the connection went stale", async () => {
    const { hub, devices, connections } = setup();
    const signal = new AbortController().signal;
    await expect(collect(devices.request("user-1", environment, signal))).rejects.toThrow(
      USER_DEVICE_OFFLINE_MESSAGE,
    );
    await hub.attach(device, new FakeSocket());
    connections.get(device.id)!.heartbeatAt = new Date(Date.now() - 10 * 60_000);
    await expect(devices.connected("user-1")).resolves.toBeNull();
    await expect(devices.pairedSince("user-1")).resolves.toEqual(new Date(0));
    await expect(devices.pairedSince("user-2")).resolves.toBeNull();
  });

  it("fails an in-flight request when the device disconnects and never resends it", async () => {
    const { hub, devices, connections } = setup();
    const socket = new FakeSocket();
    await hub.attach(device, socket);
    const result = collect(devices.request("user-1", environment, new AbortController().signal));
    await socket.nextRequest();
    socket.close();
    await expect(result).rejects.toThrow("Your computer disconnected");
    expect(socket.sent.filter((message) => message.type === "request")).toHaveLength(1);
    await vi.waitFor(() => expect(connections.size).toBe(0));
  });

  it("sends cancel to the device when the run aborts", async () => {
    const { hub, devices } = setup();
    const socket = new FakeSocket();
    await hub.attach(device, socket);
    const controller = new AbortController();
    const result = collect(devices.request("user-1", environment, controller.signal));
    const { id } = await socket.nextRequest();
    controller.abort(new Error("stopped"));
    await expect(result).rejects.toThrow("stopped");
    expect(socket.sent).toContainEqual({ type: "cancel", id });
  });

  it("replaces an older socket for the same device", async () => {
    const { hub, devices } = setup();
    const first = new FakeSocket();
    await hub.attach(device, first);
    const pending = collect(devices.request("user-1", environment, new AbortController().signal));
    await first.nextRequest();
    const second = new FakeSocket();
    await hub.attach(device, second);
    expect(first.closed?.code).toBe(4000);
    await expect(pending).rejects.toThrow("Your computer disconnected");

    const result = collect(devices.request("user-1", environment, new AbortController().signal));
    const { id } = await second.nextRequest();
    second.reply(id, { value: 1 });
    second.reply(id, { done: true });
    await expect(result).resolves.toEqual([1]);
  });

  it("closes the socket and fails requests on revoke", async () => {
    const { hub, devices } = setup();
    const socket = new FakeSocket();
    await hub.attach(device, socket);
    const result = collect(devices.request("user-1", environment, new AbortController().signal));
    await socket.nextRequest();
    await devices.disconnect(device.id);
    await expect(result).rejects.toThrow("disconnected from HT-Group");
    expect(socket.sent).toContainEqual({ type: "revoked" });
    expect(socket.closed?.code).toBe(4001);
  });

  it("closes a socket whose device was revoked elsewhere on the next heartbeat", async () => {
    vi.useFakeTimers();
    const db = fakePrisma();
    db.deviceRows.set(device.id, { ...device, tokenHash: "x", revokedAt: null, lastSeenAt: null });
    const hub = new UserDeviceHub({ prisma: db.prisma, address: "http://a", pingIntervalMs: 50 });
    hubs.push(hub);
    const socket = new FakeSocket();
    await hub.attach(device, socket);
    await vi.advanceTimersByTimeAsync(60);
    expect(socket.pings).toBe(1);
    db.deviceRows.get(device.id)!.revokedAt = new Date();
    socket.emit("pong");
    await vi.advanceTimersByTimeAsync(50);
    expect(socket.sent).toContainEqual({ type: "revoked" });
    expect(socket.closed?.code).toBe(4001);
  });

  it("terminates a socket that stopped answering pings", async () => {
    vi.useFakeTimers();
    const db = fakePrisma();
    db.deviceRows.set(device.id, { ...device, tokenHash: "x", revokedAt: null, lastSeenAt: null });
    const hub = new UserDeviceHub({ prisma: db.prisma, address: "http://a", pingIntervalMs: 50 });
    hubs.push(hub);
    const socket = new FakeSocket();
    await hub.attach(device, socket);
    await vi.advanceTimersByTimeAsync(110);
    expect(socket.closed).toEqual({ code: undefined, reason: undefined });
  });

  it("closes a socket that errors instead of crashing the process", async () => {
    const db = fakePrisma();
    db.deviceRows.set(device.id, { ...device, tokenHash: "x", revokedAt: null, lastSeenAt: null });
    const hub = new UserDeviceHub({ prisma: db.prisma, address: "http://a" });
    hubs.push(hub);
    const socket = new FakeSocket();
    await hub.attach(device, socket);
    socket.emit("error", new RangeError("Max payload size exceeded"));
    expect(socket.closed).toBeDefined();
  });
});

describe("user device gateway from another process", () => {
  function forwarding(hub: UserDeviceHub) {
    const calls: Array<{ url: string; authorization: string | null }> = [];
    const fetcher = (async (input: URL | string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), authorization: headers.get("authorization") });
      const body = userDeviceForwardBody.parse(JSON.parse(String(init?.body)));
      const { request, ...route } = body;
      return hub.stream(route, request, init?.signal ?? new AbortController().signal);
    }) as typeof fetch;
    return { calls, fetcher };
  }

  it("forwards to the holding process and streams NDJSON frames back", async () => {
    const { hub, prisma } = setup();
    const socket = new FakeSocket();
    await hub.attach(device, socket);
    const { calls, fetcher } = forwarding(hub);
    const worker = new UserDevices({ prisma, forwardSecret: secret, fetch: fetcher });
    const result = collect(worker.request("user-1", environment, new AbortController().signal));
    const { id } = await socket.nextRequest();
    socket.reply(id, { heartbeat: true });
    socket.reply(id, { value: "a" });
    socket.reply(id, { value: "b" });
    socket.reply(id, { done: true });
    await expect(result).resolves.toEqual(["a", "b"]);
    expect(calls).toEqual([
      { url: `http://10.0.0.5:3100${USER_DEVICE_FORWARD_PATH}`, authorization: `Bearer ${secret}` },
    ]);
  });

  it("carries a device disconnect back as an error", async () => {
    const { hub, prisma } = setup();
    const socket = new FakeSocket();
    await hub.attach(device, socket);
    const worker = new UserDevices({
      prisma,
      forwardSecret: secret,
      fetch: forwarding(hub).fetcher,
    });
    const result = collect(worker.request("user-1", environment, new AbortController().signal));
    await socket.nextRequest();
    socket.close();
    await expect(result).rejects.toThrow("Your computer disconnected");
  });

  it("cancels on the device when the forwarding run aborts", async () => {
    const { hub, prisma } = setup();
    const socket = new FakeSocket();
    await hub.attach(device, socket);
    const worker = new UserDevices({
      prisma,
      forwardSecret: secret,
      fetch: forwarding(hub).fetcher,
    });
    const controller = new AbortController();
    const result = collect(worker.request("user-1", environment, controller.signal));
    const { id } = await socket.nextRequest();
    socket.reply(id, { value: "partial" });
    controller.abort(new Error("stopped"));
    await expect(result).rejects.toThrow("stopped");
    await vi.waitFor(() => expect(socket.sent).toContainEqual({ type: "cancel", id }));
  });

  it("reports a forwarding failure when the holding process is unreachable", async () => {
    const { hub, prisma } = setup();
    await hub.attach(device, new FakeSocket());
    const unreachable = new UserDevices({
      prisma,
      forwardSecret: secret,
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });
    const signal = new AbortController().signal;
    await expect(collect(unreachable.request("user-1", environment, signal))).rejects.toThrow(
      "HT-Group could not reach your computer. Check the result before retrying.",
    );
  });

  it("is offline when the holding process no longer holds the socket", async () => {
    const { hub, prisma } = setup();
    await hub.attach(device, new FakeSocket());
    const moved = new UserDevices({
      prisma,
      forwardSecret: secret,
      fetch: (async () => new Response(null, { status: 409 })) as typeof fetch,
    });
    await expect(
      collect(moved.request("user-1", environment, new AbortController().signal)),
    ).rejects.toThrow(USER_DEVICE_OFFLINE_MESSAGE);
  });

  it("refuses a forwarded request for a connection this process does not hold", async () => {
    const { hub } = setup();
    await hub.attach(device, new FakeSocket());
    const response = hub.stream(
      { deviceId: device.id, userId: "user-2", connectionId: "x" },
      environment,
      new AbortController().signal,
    );
    expect(response.status).toBe(409);
  });
});

describe("device socket upgrade", () => {
  it("accepts a valid token on the connect path and rejects everything else", async () => {
    const { hub, devices } = setup();
    const server = createServer();
    server.on("upgrade", hub.handleUpgrade);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const status = (path: string, token: string) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(`${base}${path}`, {
          headers: { authorization: `Bearer ${token}` },
        });
        ws.on("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
        ws.on("open", () => {
          ws.close();
          resolve(101);
        });
        ws.on("error", () => undefined);
      });
    try {
      expect(await status(USER_DEVICE_CONNECT_PATH, "c".repeat(64))).toBe(401);
      expect(await status("/other", "a".repeat(64))).toBe(404);

      const ws = new WebSocket(`${base}${USER_DEVICE_CONNECT_PATH}`, {
        headers: { authorization: `Bearer ${"a".repeat(64)}` },
      });
      ws.on("message", (data) => {
        const message = JSON.parse(String(data));
        if (message.type !== "request") return;
        ws.send(JSON.stringify({ type: "frame", id: message.id, frame: { value: "hi" } }));
        ws.send(JSON.stringify({ type: "frame", id: message.id, frame: { done: true } }));
      });
      await once(ws, "open");
      await vi.waitFor(async () => expect(await devices.connected("user-1")).not.toBeNull());
      await expect(
        collect(devices.request("user-1", environment, new AbortController().signal)),
      ).resolves.toEqual(["hi"]);
      ws.close();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  /** Serves the hub and sends a raw upgrade, keeping the server's end of the socket. */
  it("says when a refused device's sign-in ended, and only then", async () => {
    const { hub, deviceRows } = setup();
    const server = createServer();
    server.on("upgrade", hub.handleUpgrade);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const refusal = () =>
      new Promise<string | undefined>((resolve) => {
        const ws = new WebSocket(`${base}${USER_DEVICE_CONNECT_PATH}`, {
          headers: { authorization: `Bearer ${"a".repeat(64)}` },
        });
        ws.on("unexpected-response", (_request, response) =>
          resolve(String(response.headers["x-rakazo-device-revoked"] ?? "none")),
        );
        ws.on("open", () => {
          ws.close();
          resolve(undefined);
        });
        ws.on("error", () => undefined);
      });
    try {
      const row = deviceRows.get(device.id)! as { revokedAt?: Date | null; revokedBy?: string };
      row.revokedAt = new Date();
      row.revokedBy = "session";
      expect(await refusal()).toBe("session-ended");
      row.revokedBy = "owner";
      expect(await refusal()).toBe("none");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function rawUpgrade(hub: UserDeviceHub, path: string, token: string) {
    const server = createServer((_request, response) => response.end("ok"));
    let serverSide!: { socket: Duplex; closed: Promise<void> };
    const accepted = new Promise<typeof serverSide>((resolve) => {
      server.on("upgrade", (_request, socket: Duplex) => {
        // A close listener, not events.once, which would add an error listener and hide a crash.
        const closed = new Promise<void>((done) => socket.on("close", () => done()));
        serverSide = { socket, closed };
        resolve(serverSide);
      });
    });
    server.on("upgrade", hub.handleUpgrade);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const client = connect(port, "127.0.0.1");
    client.on("error", () => undefined);
    client.write(
      `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Bearer ${token}\r\n\r\n`,
    );
    const stop = async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    };
    return { port, client, accepted, stop };
  }

  const upgradeSocketError = ["user device upgrade socket error", expect.anything()] as const;

  it.each([
    ["404", "/other", "a".repeat(64)],
    ["401", USER_DEVICE_CONNECT_PATH, "c".repeat(64)],
  ])("survives a client that resets after its %s", async (status, path, token) => {
    const { hub } = setup();
    const warn = vi.spyOn(getLogger(), "warn");
    const { port, client, accepted, stop } = await rawUpgrade(hub, path, token);
    try {
      const [response] = (await once(client, "data")) as [Buffer];
      expect(String(response)).toMatch(new RegExp(`^HTTP/1.1 ${status} `));
      const { closed } = await accepted;
      client.resetAndDestroy();
      await closed;
      expect(warn).toHaveBeenCalledWith(...upgradeSocketError);
      expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
    } finally {
      await stop();
    }
  });

  it("abandons the upgrade when the client resets while its token is checked", async () => {
    const { hub, prisma, deviceRows, devices } = setup();
    const warn = vi.spyOn(getLogger(), "warn");
    // The upgrade authenticates through the lookup that also says why a token was refused.
    const authenticate = vi.spyOn(hub as unknown as { lookup: () => Promise<unknown> }, "lookup");
    const release = deferred<unknown>();
    const lookup = vi
      .spyOn(prisma.userDevice, "findUnique")
      .mockImplementationOnce((() => release.promise) as never);
    const { port, client, accepted, stop } = await rawUpgrade(
      hub,
      USER_DEVICE_CONNECT_PATH,
      "a".repeat(64),
    );
    try {
      const { closed } = await accepted;
      await vi.waitFor(() => expect(lookup).toHaveBeenCalled());
      client.resetAndDestroy();
      await closed;
      expect(warn).toHaveBeenCalledWith(...upgradeSocketError);
      release.resolve(deviceRows.get(device.id));
      await expect(authenticate.mock.results[0]!.value).resolves.toMatchObject({
        device: { id: device.id },
      });
      expect(await devices.connected("user-1")).toBeNull();
      expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
    } finally {
      await stop();
    }
  });

  it("leaves socket errors to ws once it holds the socket", async () => {
    const { hub, devices } = setup();
    const warn = vi.spyOn(getLogger(), "warn");
    const server = createServer();
    const sockets: Duplex[] = [];
    server.on("upgrade", (_request, socket: Duplex) => sockets.push(socket));
    server.on("upgrade", hub.handleUpgrade);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${USER_DEVICE_CONNECT_PATH}`, {
        headers: { authorization: `Bearer ${"a".repeat(64)}` },
      });
      ws.on("error", () => undefined);
      await once(ws, "open");
      await vi.waitFor(async () => expect(await devices.connected("user-1")).not.toBeNull());
      const socket = sockets[0]!;
      const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
      socket.destroy(new Error("socket failed"));
      await closed;
      expect(warn).not.toHaveBeenCalledWith(...upgradeSocketError);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("HTG worker local AI gateway & isolation", () => {
  const workerToken = "d".repeat(64);
  const workerRow = {
    id: "worker-1",
    userId: "user-1",
    organizationId: "org-1",
    name: "Office GPU",
    platform: "linux",
  };
  const authenticatedWorker = {
    kind: "htg-worker" as const,
    id: `${HTG_WORKER_ROUTE_PREFIX}${workerRow.id}`,
    workerId: workerRow.id,
    userId: workerRow.userId,
    organizationId: workerRow.organizationId,
    name: workerRow.name,
    platform: workerRow.platform,
  };

  function setupHtg(adminEmails?: readonly string[]) {
    const db = fakePrisma();
    db.users.set("user-1", {
      id: "user-1",
      email: "employee@company.test",
      deactivatedAt: null,
    });
    db.employeeLicenses.set("lic-1", {
      id: "lic-1",
      userId: "user-1",
      organizationId: "org-1",
      status: "ACTIVE",
      systemRole: "EMPLOYEE",
      startsAt: new Date(Date.now() - 60_000),
      expiresAt: new Date(Date.now() + 3600_000),
    });
    db.htgWorkers.set(workerRow.id, {
      ...workerRow,
      tokenHash: hashUserDeviceToken(workerToken),
      createdAt: new Date(0),
      revokedAt: null,
      lastSeenAt: null,
    });
    const hub = new UserDeviceHub({
      prisma: db.prisma,
      address: "http://10.0.0.8:3100",
      adminEmails,
    });
    hubs.push(hub);
    const devices = new UserDevices({
      prisma: db.prisma,
      forwardSecret: secret,
      hub,
      adminEmails,
    });
    return { ...db, hub, devices };
  }

  it("checks active employee/super-admin licenses and adminEmails in hasActiveHtgWorkerAccess", async () => {
    const { prisma, users, employeeLicenses } = setupHtg(["boss@company.test"]);
    await expect(hasActiveHtgWorkerAccess(prisma, "user-1", "org-1")).resolves.toBe(true);

    employeeLicenses.get("lic-1")!.status = "SUSPENDED";
    await expect(hasActiveHtgWorkerAccess(prisma, "user-1", "org-1")).resolves.toBe(false);
    await expect(
      hasActiveHtgWorkerAccess(prisma, "user-1", "org-1", ["EMPLOYEE@COMPANY.TEST"]),
    ).resolves.toBe(true);

    users.get("user-1")!.deactivatedAt = new Date();
    await expect(
      hasActiveHtgWorkerAccess(prisma, "user-1", "org-1", ["employee@company.test"]),
    ).resolves.toBe(false);
  });

  it("isolates HTG workers from UserDeviceGateway and blocks non-localAiGateway methods in hub.frames", async () => {
    const { hub, devices, htgLeases } = setupHtg();
    const socket = new FakeSocket();
    const connectionId = await hub.attach(authenticatedWorker, socket);

    expect(htgLeases.get(`ws:${workerRow.id}`)).toMatchObject({
      workerId: workerRow.id,
      leaseId: connectionId,
      status: `WS|${hub.address}`,
    });
    await expect(hub.authenticate(`Bearer ${workerToken}`)).resolves.toBeNull();
    await expect(devices.connected("user-1")).resolves.toBeNull();
    await expect(devices.connected("user-1", authenticatedWorker.id)).resolves.toBeNull();
    await expect(devices.list("user-1")).resolves.toEqual([]);
    await expect(devices.pairedSince("user-1")).resolves.toBeNull();
    await expect(
      collect(
        devices.request(
          "user-1",
          environment,
          new AbortController().signal,
          authenticatedWorker.id,
        ),
      ),
    ).rejects.toThrow(USER_DEVICE_OFFLINE_MESSAGE);

    await expect(
      collect(
        hub.frames(
          { deviceId: authenticatedWorker.id, userId: "user-1", connectionId },
          { method: "execute", botId: "bot-1", command: { argv: ["id"] } },
          new AbortController().signal,
        ),
      ),
    ).rejects.toThrow("Worker device only accepts localAiGateway requests.");
    expect(socket.sent).toHaveLength(0);
  });

  it("upgrades HTG workers on active license and returns 403 with x-rakazo-device-suspended when suspended", async () => {
    const { hub, employeeLicenses, htgWorkers } = setupHtg();
    const server = createServer();
    server.on("upgrade", hub.handleUpgrade);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${USER_DEVICE_CONNECT_PATH}`;

    const attempt = () =>
      new Promise<{ status: number; suspended?: string }>((resolve) => {
        const ws = new WebSocket(base, {
          headers: { authorization: `Bearer ${workerToken}` },
        });
        ws.on("unexpected-response", (_req, res) =>
          resolve({
            status: res.statusCode ?? 0,
            suspended: res.headers[USER_DEVICE_SUSPENDED_HEADER] as string | undefined,
          }),
        );
        ws.on("open", () => {
          ws.close();
          resolve({ status: 101 });
        });
        ws.on("error", () => undefined);
      });

    try {
      await expect(attempt()).resolves.toEqual({ status: 101 });

      employeeLicenses.get("lic-1")!.status = "SUSPENDED";
      await expect(attempt()).resolves.toEqual({ status: 403, suspended: "license-inactive" });

      htgWorkers.get(workerRow.id)!.revokedAt = new Date();
      await expect(attempt()).resolves.toEqual({ status: 401, suspended: undefined });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps HTG worker alive when web sessions end, suspends with 4003 without revoked frame, and forwards cross-process", async () => {
    vi.useFakeTimers();
    const db = fakePrisma();
    db.users.set("user-1", { id: "user-1", email: "nv@company.test", deactivatedAt: null });
    db.employeeLicenses.set("lic-1", {
      id: "lic-1",
      userId: "user-1",
      organizationId: "org-1",
      status: "ACTIVE",
      systemRole: "SUPER_ADMIN",
      startsAt: null,
      expiresAt: null,
    });
    db.htgWorkers.set(workerRow.id, {
      ...workerRow,
      tokenHash: hashUserDeviceToken(workerToken),
      createdAt: new Date(0),
      revokedAt: null,
      lastSeenAt: null,
    });
    db.setSignedInUsers(new Set());

    const hub = new UserDeviceHub({
      prisma: db.prisma,
      address: "http://10.0.0.9:3100",
      pingIntervalMs: 50,
    });
    hubs.push(hub);
    const workerSocket = new FakeSocket();
    await hub.attach(authenticatedWorker, workerSocket);

    await vi.advanceTimersByTimeAsync(60);
    expect(workerSocket.pings).toBe(1);
    expect(workerSocket.closed).toBeUndefined();
    workerSocket.emit("pong");

    const disconnectCalls: Array<{ url: string; body: unknown }> = [];
    const remoteProcessDevices = new UserDevices({
      prisma: db.prisma,
      forwardSecret: secret,
      fetch: (async (input: URL | string, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(USER_DEVICE_FORWARD_PATH)) {
          const parsed = userDeviceForwardBody.parse(JSON.parse(String(init?.body)));
          const { request, ...route } = parsed;
          return hub.stream(route, request, init?.signal ?? new AbortController().signal);
        }
        if (url.endsWith(USER_DEVICE_DISCONNECT_PATH)) {
          const parsed = userDeviceDisconnectBody.parse(JSON.parse(String(init?.body)));
          disconnectCalls.push({ url, body: parsed });
          if (parsed.mode === "suspended") hub.suspend(parsed.deviceId);
          else hub.disconnect(parsed.deviceId, parsed.reason);
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch,
    });

    const infoSpy = vi.spyOn(getLogger(), "info");
    const transport = createUserDevicesLocalAiTransport(remoteProcessDevices)!;
    const responsePromise = transport({
      userId: "user-1",
      url: "http://127.0.0.1:8317/v1/chat/completions",
      method: "POST",
      headers: {
        authorization: "Bearer sk-secret-user-token",
        "x-api-key": "secret-x-key",
        "content-type": "application/json",
        cookie: "session=drop-me",
      },
      body: new TextEncoder().encode('{"model":"m"}'),
      signal: new AbortController().signal,
    });

    const { id, request } = await workerSocket.nextRequest();
    expect(request).toEqual({
      method: "localAiGateway",
      botId: "local-ai-gateway",
      gateway: {
        httpMethod: "POST",
        port: 8317,
        path: "/v1/chat/completions",
        headers: {
          authorization: "Bearer sk-secret-user-token",
          "x-api-key": "secret-x-key",
          "content-type": "application/json",
        },
        bodyBase64: Buffer.from('{"model":"m"}').toString("base64"),
      },
    });

    workerSocket.reply(id, {
      value: { kind: "head", status: 200, headers: { "content-type": "text/event-stream" } },
    });
    const streamRes = await responsePromise;
    if (!streamRes || streamRes instanceof Response) {
      throw new Error("Expected LocalAiGatewayStreamResponse");
    }
    expect(streamRes.status).toBe(200);
    expect(infoSpy).toHaveBeenCalledWith(
      "htg_worker.ai_gateway_request",
      expect.objectContaining({
        userId: "user-1",
        method: "POST",
        port: 8317,
        path: "/v1/chat/completions",
        status: 200,
      }),
    );
    const loggedJson = JSON.stringify(infoSpy.mock.calls);
    expect(loggedJson).not.toContain("sk-secret-user-token");
    expect(loggedJson).not.toContain("secret-x-key");

    workerSocket.reply(id, {
      value: { kind: "chunk", data: Buffer.from("data: ok\n\n").toString("base64") },
    });
    workerSocket.reply(id, { done: true });

    const text = await new Response(streamRes.body as ReadableStream<Uint8Array>).text();
    expect(text).toBe("data: ok\n\n");

    await remoteProcessDevices.disconnectUserHtgWorkers("user-1", "suspended");
    expect(disconnectCalls).toEqual([
      {
        url: `http://10.0.0.9:3100${USER_DEVICE_DISCONNECT_PATH}`,
        body: { deviceId: authenticatedWorker.id, mode: "suspended" },
      },
    ]);
    expect(workerSocket.sent.some((msg) => msg.type === "revoked")).toBe(false);
    expect(workerSocket.closed).toEqual({ code: 4003, reason: "License inactive" });
  });

  it("falls back to Rakazo Desktop UserDevice for requestLocalAi and runs runLocalAiGateway safely", async () => {
    const { hub, devices } = setup();
    const desktopSocket = new FakeSocket();
    await hub.attach(device, desktopSocket);

    const stream = collect(
      devices.requestLocalAi(
        "user-1",
        { httpMethod: "GET", port: 8317, path: "/v1/models" },
        new AbortController().signal,
      ),
    );
    const { id } = await desktopSocket.nextRequest();
    desktopSocket.reply(id, {
      value: { kind: "head", status: 200, headers: { "content-type": "application/json" } },
    });
    desktopSocket.reply(id, {
      value: { kind: "chunk", data: Buffer.from('{"data":[]}').toString("base64") },
    });
    desktopSocket.reply(id, { done: true });
    const events = await stream;
    expect(events).toHaveLength(2);

    const localFrames = await collect(
      runLocalAiGateway(
        {
          httpMethod: "POST",
          port: 8317,
          path: "/v1/messages?beta=true",
          headers: { "x-api-key": "k", "anthropic-version": "2023-06-01", host: "evil" },
          bodyBase64: Buffer.from('{"max_tokens":1}').toString("base64"),
        },
        new AbortController().signal,
        {
          fetchLocal: (async (url: URL | RequestInfo, init?: RequestInit) => {
            expect(String(url)).toBe("http://127.0.0.1:8317/v1/messages?beta=true");
            expect(init?.redirect).toBe("error");
            expect(init?.headers).toEqual({
              "x-api-key": "k",
              "anthropic-version": "2023-06-01",
            });
            return new Response('{"id":"msg_1"}', {
              status: 200,
              headers: { "content-type": "application/json", "set-cookie": "secret=1" },
            });
          }) as typeof fetch,
        },
      ),
    );
    expect(localFrames).toEqual([
      { kind: "head", status: 200, headers: { "content-type": "application/json" } },
      { kind: "chunk", data: Buffer.from('{"id":"msg_1"}').toString("base64") },
    ]);

    await expect(
      collect(
        runLocalAiGateway(
          { httpMethod: "GET", port: 5432, path: "/v1/models" },
          new AbortController().signal,
        ),
      ),
    ).rejects.toThrow("Blocked disallowed local AI gateway port or path.");
  });
});
