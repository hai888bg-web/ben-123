import { timingSafeEqual } from "node:crypto";
import { deadlineSignal } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type {
  LocalAiGatewayRequest,
  LocalAiGatewayStreamResponse,
  LocalAiGatewayTransport,
} from "../../network/local-ai-gateway-fetch.js";
import { validateLocalAiGatewayUrl } from "../../network/local-ai-gateway-fetch.js";
import type { LocalAiGatewayPayload, LocalAiGatewayStreamEvent } from "./host-computer-protocol.js";
import {
  FORBIDDEN_LOCAL_AI_PORTS,
  HOST_COMPUTER_MAX_FILE_BYTES,
} from "./host-computer-protocol.js";
import type { UserDevices } from "./user-device-gateway.js";
import type { UserDeviceDisconnectMode } from "./user-device-protocol.js";

export const HTG_WORKER_ROUTE_PREFIX = "htgw:";
const HTG_WS_LEASE_PREFIX = "ws:";
const HTG_WS_STATUS_PREFIX = "WS|";

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const BLOCKED_GATEWAY_URL_MESSAGE = "Blocked disallowed local AI gateway port or path.";

const ALLOWED_REQUEST_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "accept",
  "content-type",
  "anthropic-version",
  "anthropic-beta",
  "openai-beta",
]);

const ALLOWED_RESPONSE_HEADERS = new Set([
  "content-type",
  "retry-after",
  "retry-after-ms",
  "x-request-id",
  "request-id",
]);

export interface AuthenticatedHtgWorker {
  kind: "htg-worker";
  /** Route id prefixed with `htgw:` so it never collides with `user_devices.id`. */
  id: string;
  /** Raw `htg_worker_devices.id`. */
  workerId: string;
  userId: string;
  organizationId: string;
  name: string;
  platform: string;
}

export type LocalAiDeviceRequester = Pick<UserDevices, "requestLocalAi">;

/** Verifies whether `userId` currently holds active worker access via admin email or active license. */
export async function hasActiveHtgWorkerAccess(
  prisma: PrismaClient,
  userId: string,
  organizationId: string,
  adminEmails?: readonly string[],
  at = new Date(),
): Promise<boolean> {
  if (!prisma.user) return false;
  return runAsSystem("verify HTG worker access", async () => {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, deactivatedAt: true },
    });
    if (!user || user.deactivatedAt !== null) return false;
    const lowerEmail = user.email.trim().toLowerCase();
    if (adminEmails?.some((entry) => entry.trim().toLowerCase() === lowerEmail)) {
      return true;
    }
    if (!prisma.employeeLicense) return false;
    const licenses = await prisma.employeeLicense.findMany({
      where: {
        userId,
        organizationId,
        status: "ACTIVE",
        systemRole: { in: ["EMPLOYEE", "SUPER_ADMIN"] },
      },
      select: { startsAt: true, expiresAt: true },
    });
    if (
      licenses.some(
        (lic) => (!lic.startsAt || lic.startsAt <= at) && (!lic.expiresAt || lic.expiresAt > at),
      )
    ) {
      return true;
    }
    if (typeof prisma.member?.findFirst === "function") {
      const anyUserLicense = await prisma.employeeLicense.findFirst({
        where: { userId, organizationId },
        select: { id: true },
      });
      if (!anyUserLicense) {
        const ownerMember = await prisma.member.findFirst({
          where: { userId, organizationId },
          select: { role: true },
        });
        if (ownerMember?.role === "owner") {
          const orgHasLicenses = await prisma.employeeLicense.findFirst({
            where: { organizationId },
            select: { id: true },
          });
          if (!orgHasLicenses) return true;
        }
      }
    }
    return false;
  });
}

export async function lookupHtgWorkerByTokenHash(
  prisma: PrismaClient,
  hash: string,
  adminEmails?: readonly string[],
): Promise<{ device?: AuthenticatedHtgWorker; status?: 401 | 403; suspended?: boolean }> {
  if (!prisma.htgWorkerDevice) return {};
  const worker = await runAsSystem("authenticate an HTG worker device", () =>
    prisma.htgWorkerDevice.findUnique({
      where: { tokenHash: hash },
      select: {
        id: true,
        userId: true,
        organizationId: true,
        name: true,
        platform: true,
        tokenHash: true,
        revokedAt: true,
      },
    }),
  );
  if (!worker || !timingSafeEqual(Buffer.from(worker.tokenHash), Buffer.from(hash))) return {};
  if (worker.revokedAt) return { status: 401 };
  if (
    !(await hasActiveHtgWorkerAccess(prisma, worker.userId, worker.organizationId, adminEmails))
  ) {
    return { status: 403, suspended: true };
  }
  return {
    device: {
      kind: "htg-worker",
      id: `${HTG_WORKER_ROUTE_PREFIX}${worker.id}`,
      workerId: worker.id,
      userId: worker.userId,
      organizationId: worker.organizationId,
      name: worker.name,
      platform: worker.platform,
    },
  };
}

export async function attachHtgWorkerSocket(
  prisma: PrismaClient,
  device: AuthenticatedHtgWorker,
  connectionId: string,
  address: string,
  staleAfterMs: number,
  adminEmails?: readonly string[],
): Promise<"ok" | "revoked" | "suspended"> {
  const now = new Date();
  const taskId = `${HTG_WS_LEASE_PREFIX}${device.workerId}`;
  const leaseUntil = new Date(now.getTime() + staleAfterMs);
  const status = `${HTG_WS_STATUS_PREFIX}${address}`;
  await runAsSystem("record an HTG worker socket connection", () =>
    prisma.$transaction(async (tx) => {
      await tx.htgWorkerLease.upsert({
        where: { taskId },
        create: { taskId, workerId: device.workerId, leaseId: connectionId, leaseUntil, status },
        update: { workerId: device.workerId, leaseId: connectionId, leaseUntil, status },
      });
      await tx.htgWorkerDevice.update({
        where: { id: device.workerId },
        data: { lastSeenAt: now },
      });
    }),
  );
  const current = await runAsSystem("recheck a connected HTG worker", () =>
    prisma.htgWorkerDevice.findUnique({
      where: { id: device.workerId },
      select: { revokedAt: true, userId: true, organizationId: true },
    }),
  );
  if (!current || current.revokedAt) return "revoked";
  if (
    !(await hasActiveHtgWorkerAccess(prisma, current.userId, current.organizationId, adminEmails))
  ) {
    return "suspended";
  }
  return "ok";
}

export function forgetHtgWorkerSocket(
  prisma: PrismaClient,
  workerId: string,
  connectionId: string,
): void {
  if (!prisma.htgWorkerLease) return;
  void bestEffort(
    "forget HTG worker socket connection",
    runAsSystem("forget HTG worker socket connection", () =>
      prisma.htgWorkerLease.deleteMany({
        where: { taskId: `${HTG_WS_LEASE_PREFIX}${workerId}`, leaseId: connectionId },
      }),
    ),
  );
}

export async function forgetHtgWorkerSockets(
  prisma: PrismaClient,
  connectionIds: string[],
): Promise<void> {
  if (!connectionIds.length || !prisma.htgWorkerLease) return;
  await bestEffort(
    "forget HTG worker socket connections",
    runAsSystem("forget HTG worker socket connections", () =>
      prisma.htgWorkerLease.deleteMany({
        where: { leaseId: { in: connectionIds } },
      }),
    ),
  );
}

export async function refreshHtgWorkerSockets(
  prisma: PrismaClient,
  entries: ReadonlyArray<{ connectionId: string; workerId: string; routeId: string }>,
  staleAfterMs: number,
  adminEmails?: readonly string[],
): Promise<{ revoked: string[]; suspended: string[] }> {
  if (!entries.length || !prisma.htgWorkerDevice) return { revoked: [], suspended: [] };
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + staleAfterMs);
  const workerIds = entries.map((entry) => entry.workerId);
  const workers = await runAsSystem("refresh HTG worker socket connections", () =>
    prisma.$transaction(async (tx) => {
      await tx.htgWorkerLease.updateMany({
        where: { leaseId: { in: entries.map((entry) => entry.connectionId) } },
        data: { leaseUntil },
      });
      await tx.htgWorkerDevice.updateMany({
        where: { id: { in: workerIds } },
        data: { lastSeenAt: now },
      });
      return tx.htgWorkerDevice.findMany({
        where: { id: { in: workerIds } },
        select: { id: true, userId: true, organizationId: true, revokedAt: true },
      });
    }),
  );
  const byId = new Map(workers.map((worker) => [worker.id, worker]));
  const revoked: string[] = [];
  const suspended: string[] = [];
  for (const entry of entries) {
    const row = byId.get(entry.workerId);
    if (!row || row.revokedAt) {
      revoked.push(entry.routeId);
    } else if (
      !(await hasActiveHtgWorkerAccess(prisma, row.userId, row.organizationId, adminEmails, now))
    ) {
      suspended.push(entry.routeId);
    }
  }
  return { revoked, suspended };
}

export async function findActiveHtgWorkerRoute(
  prisma: PrismaClient,
  userId: string,
  adminEmails?: readonly string[],
) {
  if (!prisma.htgWorkerDevice || !prisma.htgWorkerLease) return null;
  const now = new Date();
  const workers = await runAsSystem("find user's active HTG workers", () =>
    prisma.htgWorkerDevice.findMany({
      where: { userId, revokedAt: null },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, organizationId: true, name: true, platform: true },
    }),
  );
  if (!workers.length) return null;
  const leases = await runAsSystem("find live HTG worker sockets", () =>
    prisma.htgWorkerLease.findMany({
      where: {
        taskId: { in: workers.map((worker) => `${HTG_WS_LEASE_PREFIX}${worker.id}`) },
        leaseUntil: { gt: now },
        status: { startsWith: HTG_WS_STATUS_PREFIX },
      },
    }),
  );
  const leaseByWorker = new Map(leases.map((lease) => [lease.workerId, lease]));
  for (const worker of workers) {
    const lease = leaseByWorker.get(worker.id);
    if (!lease) continue;
    if (
      !(await hasActiveHtgWorkerAccess(prisma, userId, worker.organizationId, adminEmails, now))
    ) {
      continue;
    }
    return {
      deviceId: `${HTG_WORKER_ROUTE_PREFIX}${worker.id}`,
      connectionId: lease.leaseId,
      address: lease.status.slice(HTG_WS_STATUS_PREFIX.length),
      name: worker.name,
      platform: worker.platform,
    };
  }
  return null;
}

export async function disconnectHtgWorkerAcrossProcesses(
  deps: {
    prisma: PrismaClient;
    forwardSecret: string;
    hubAddress?: string;
    fetchImpl: typeof fetch;
    disconnectPath: string;
  },
  workerId: string,
  mode: UserDeviceDisconnectMode,
  disconnectLocal: (routeId: string) => void,
): Promise<void> {
  const rawWorkerId = workerId.startsWith(HTG_WORKER_ROUTE_PREFIX)
    ? workerId.slice(HTG_WORKER_ROUTE_PREFIX.length)
    : workerId;
  const routeId = `${HTG_WORKER_ROUTE_PREFIX}${rawWorkerId}`;
  const lease = deps.prisma.htgWorkerLease
    ? await runAsSystem("find HTG worker socket lease", () =>
        deps.prisma.htgWorkerLease.findUnique({
          where: { taskId: `${HTG_WS_LEASE_PREFIX}${rawWorkerId}` },
        }),
      )
    : null;
  disconnectLocal(routeId);

  if (!lease?.status.startsWith(HTG_WS_STATUS_PREFIX)) return;
  const address = lease.status.slice(HTG_WS_STATUS_PREFIX.length);
  if (address === deps.hubAddress) return;
  await bestEffort(
    "forward HTG worker disconnect",
    deps
      .fetchImpl(new URL(deps.disconnectPath, address), {
        method: "POST",
        headers: {
          authorization: `Bearer ${deps.forwardSecret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ deviceId: routeId, mode }),
        redirect: "error",
        signal: deadlineSignal(5_000),
      })
      .then((response) => response.body?.cancel()),
  );
}

export async function listUserHtgWorkerIds(
  prisma: PrismaClient,
  userId: string,
): Promise<string[]> {
  if (!prisma.htgWorkerDevice) return [];
  const workers = await runAsSystem("list user's HTG workers for disconnect", () =>
    prisma.htgWorkerDevice.findMany({
      where: { userId },
      select: { id: true },
    }),
  );
  return workers.map((worker) => worker.id);
}

function sanitizeRequestHeaders(headers?: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  if (!headers) return clean;
  for (const [rawKey, value] of Object.entries(headers)) {
    const key = rawKey.toLowerCase();
    if (ALLOWED_REQUEST_HEADERS.has(key) && typeof value === "string" && value.length <= 8192) {
      clean[key] = value;
    }
  }
  return clean;
}

function sanitizeResponseHeaders(headers: Headers): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const key of ALLOWED_RESPONSE_HEADERS) {
    const value = headers.get(key);
    if (value) clean[key] = value.slice(0, 512);
  }
  return clean;
}

function assertSafeRelativeGatewayPath(path: string): void {
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.length > 256 ||
    path.includes("..") ||
    path.includes("%") ||
    path.includes("\\") ||
    path.includes("@")
  ) {
    throw new TypeError(BLOCKED_GATEWAY_URL_MESSAGE);
  }
}

/**
 * Runs on Rakazo Desktop (`host-computer-runner.ts`): streams strictly allowlisted AI paths
 * against loopback `http://127.0.0.1:<port><path>` without redirects, cookies, or host access.
 */
export async function* runLocalAiGateway(
  gateway: LocalAiGatewayPayload,
  signal: AbortSignal,
  options?: { fetchLocal?: typeof fetch },
): AsyncIterable<LocalAiGatewayStreamEvent> {
  if (
    !Number.isInteger(gateway.port) ||
    gateway.port < 1024 ||
    gateway.port > 65535 ||
    FORBIDDEN_LOCAL_AI_PORTS.has(gateway.port)
  ) {
    throw new TypeError(BLOCKED_GATEWAY_URL_MESSAGE);
  }
  assertSafeRelativeGatewayPath(gateway.path);

  const expectedOrigin = `http://127.0.0.1:${gateway.port}`;
  const targetUrl = new URL(gateway.path, expectedOrigin);
  if (targetUrl.origin !== expectedOrigin) {
    throw new TypeError(BLOCKED_GATEWAY_URL_MESSAGE);
  }
  validateLocalAiGatewayUrl(targetUrl, gateway.httpMethod);

  const headers = sanitizeRequestHeaders(gateway.headers);
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (gateway.httpMethod === "POST" && gateway.bodyBase64 !== undefined) {
    const decoded = Buffer.from(gateway.bodyBase64, "base64");
    if (decoded.byteLength > HOST_COMPUTER_MAX_FILE_BYTES) {
      throw new Error("Local AI request body exceeded transfer limit.");
    }
    body = new Uint8Array(decoded.byteLength);
    body.set(decoded);
  }

  const fetchImpl = options?.fetchLocal ?? fetch;
  const response = await fetchImpl(targetUrl, {
    method: gateway.httpMethod,
    headers,
    body,
    redirect: "error",
    signal,
  });

  yield {
    kind: "head",
    status: response.status,
    headers: sanitizeResponseHeaders(response.headers),
  };

  if (!response.body) return;
  const reader = response.body.getReader();
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        throw new Error("Local AI response exceeded transfer limit.");
      }
      for (let offset = 0; offset < value.byteLength; offset += STREAM_CHUNK_BYTES) {
        const slice = value.subarray(offset, offset + STREAM_CHUNK_BYTES);
        if (slice.byteLength > 0) {
          yield { kind: "chunk", data: Buffer.from(slice).toString("base64") };
        }
      }
    }
  } finally {
    await bestEffort("cancel local AI response stream", reader.cancel());
    reader.releaseLock();
  }
}

/**
 * Adapts `UserDevices.requestLocalAi` into a `LocalAiGatewayTransport` for the API and worker
 * runtimes, validating target ports/paths and logging request metadata without any header secrets.
 */
export function createUserDevicesLocalAiTransport(
  devices: LocalAiDeviceRequester | undefined,
): LocalAiGatewayTransport | undefined {
  if (!devices) return undefined;

  return async (request: LocalAiGatewayRequest): Promise<LocalAiGatewayStreamResponse> => {
    const startedAt = Date.now();
    let targetUrl: URL;
    try {
      targetUrl = new URL(request.url);
    } catch {
      throw new TypeError(BLOCKED_GATEWAY_URL_MESSAGE);
    }

    const httpMethod = request.method.toUpperCase();
    validateLocalAiGatewayUrl(targetUrl, httpMethod);
    if (httpMethod !== "GET" && httpMethod !== "POST") {
      throw new TypeError(BLOCKED_GATEWAY_URL_MESSAGE);
    }

    const port = Number(targetUrl.port);
    const path = `${targetUrl.pathname}${targetUrl.search}`;
    assertSafeRelativeGatewayPath(path);

    const headers = sanitizeRequestHeaders(request.headers);
    let bodyBase64: string | undefined;
    if (httpMethod === "POST" && request.body && request.body.byteLength > 0) {
      if (request.body.byteLength > HOST_COMPUTER_MAX_FILE_BYTES) {
        throw new TypeError(
          `Local AI Gateway request body exceeds ${HOST_COMPUTER_MAX_FILE_BYTES} bytes.`,
        );
      }
      bodyBase64 = Buffer.from(
        request.body.buffer,
        request.body.byteOffset,
        request.body.byteLength,
      ).toString("base64");
    }

    const payload: LocalAiGatewayPayload = {
      httpMethod,
      port,
      path,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
    };

    const streamController = new AbortController();
    const linkedSignal = AbortSignal.any([request.signal, streamController.signal]);
    const iterator = devices
      .requestLocalAi(request.userId, payload, linkedSignal)
      [Symbol.asyncIterator]();

    let first: IteratorResult<LocalAiGatewayStreamEvent>;
    try {
      first = await iterator.next();
    } catch (error) {
      if (iterator.return) {
        await bestEffort("close failed local AI iterator", iterator.return());
      }
      if (request.signal.aborted) {
        throw request.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
      }
      const message =
        error instanceof Error && error.message ? error.message : "Local AI worker is offline.";
      throw new TypeError(message, error instanceof Error ? { cause: error } : undefined);
    }

    if (first.done || first.value.kind !== "head") {
      if (iterator.return) {
        await bestEffort("close malformed local AI iterator", iterator.return());
      }
      throw new TypeError("Invalid response header from local AI gateway.");
    }

    const head = first.value;
    getLogger().info("htg_worker.ai_gateway_request", {
      userId: request.userId,
      method: httpMethod,
      port,
      path,
      status: head.status,
      durationMs: Date.now() - startedAt,
    });

    let responseBytes = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          for (;;) {
            const next = await iterator.next();
            if (next.done) {
              controller.close();
              return;
            }
            if (next.value.kind !== "chunk") {
              throw new TypeError("Unexpected frame in local AI gateway stream.");
            }
            const bytes = new Uint8Array(Buffer.from(next.value.data, "base64"));
            responseBytes += bytes.byteLength;
            if (responseBytes > MAX_RESPONSE_BYTES) {
              throw new TypeError("Local AI response exceeded transfer limit.");
            }
            if (bytes.byteLength > 0) {
              controller.enqueue(bytes);
              return;
            }
          }
        } catch (error) {
          streamController.abort(error);
          if (iterator.return) {
            await bestEffort("close errored local AI iterator", iterator.return());
          }
          controller.error(
            error instanceof TypeError || (error instanceof Error && error.name === "AbortError")
              ? error
              : new TypeError(
                  error instanceof Error ? error.message : "Local AI gateway stream failed.",
                  error instanceof Error ? { cause: error } : undefined,
                ),
          );
        }
      },
      async cancel(reason) {
        streamController.abort(reason);
        if (iterator.return) {
          await bestEffort("cancel local AI iterator", iterator.return());
        }
      },
    });

    return {
      status: head.status,
      headers: head.headers,
      body,
    };
  };
}
