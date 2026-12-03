import { createHmac } from "node:crypto";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { UserDeviceHub, UserDevices } from "@rakazo/adapters";
import { closeServerFoundation } from "@rakazo/adapters";
import type { Pool, PrismaClient } from "@rakazo/db";
import type { Logger } from "@rakazo/logging";
import { bestEffort } from "@rakazo/logging";
import type { Hono } from "hono";
import { mountUserDeviceRoutes } from "../auth/user-devices.js";
import { mountHtgWorkerRoutes } from "../enterprise/htg-worker.js";
import { settleWithTimeout } from "../messaging/team-chat-startup.js";

const REQUEST_DRAIN_MS = 20_000;

export function mountDeviceAndHtgRoutes(
  app: Hono,
  deps: {
    prisma: PrismaClient;
    secrets?: Pick<SecretStore, "load">;
    encryptionKey: string;
    adminEmails: readonly string[];
    sessionActor: Parameters<typeof mountHtgWorkerRoutes>[1]["sessionActor"];
    readSession: (
      request: Request,
    ) => Promise<{ user: { id: string }; session: { id: string } } | null>;
    trustedOrigin: (origin: string) => boolean;
    userDeviceHub?: UserDeviceHub;
    userDevices?: UserDevices;
    userDeviceSecret: string;
  },
): void {
  if (deps.userDeviceHub && deps.userDevices) {
    mountUserDeviceRoutes(app, {
      prisma: deps.prisma,
      hub: deps.userDeviceHub,
      devices: deps.userDevices,
      forwardSecret: deps.userDeviceSecret,
      pairingSecret: createHmac("sha256", deps.encryptionKey)
        .update("rakazo:user-device-pair:v1")
        .digest("hex"),
      session: async (request) => {
        const found = await deps.readSession(request);
        return found ? { userId: found.user.id, sessionId: found.session.id } : null;
      },
      trustedOrigin: deps.trustedOrigin,
    });
  }
  mountHtgWorkerRoutes(app, {
    prisma: deps.prisma,
    secrets: deps.secrets,
    sessionActor: deps.sessionActor,
    adminEmails: deps.adminEmails,
    trustedOrigin: deps.trustedOrigin,
    devices: deps.userDevices,
  });
}

export interface AppStopDeps {
  runDrain: { end: () => void };
  shutdown: AbortController;
  runs?: { stop: () => Promise<unknown> };
  messagingRuntime?: {
    stopReceiving: () => Promise<unknown>;
    stop: () => Promise<unknown>;
  };
  inFlight: { settled: () => Promise<unknown> };
  auth: { disposeOidcDiscovery: () => void };
  userDeviceHub?: UserDeviceHub;
  oauthLogins: { abortAll: () => Promise<unknown> };
  stopReferralEmails?: () => Promise<unknown>;
  stopHomeRetention?: () => Promise<unknown>;
  stopOrganizationDeletions: () => Promise<unknown>;
  reconciler?: { stop: () => Promise<unknown> };
  oauthTokenUpgrade: Promise<unknown>;
  mcpArgsMove: Promise<unknown>;
  botEmail?: { drain?: () => Promise<unknown> };
  email?: { drain?: () => Promise<unknown> };
  foundation: Parameters<typeof closeServerFoundation>[0];
  jobs: Parameters<typeof closeServerFoundation>[1]["jobs"];
  connectors: Parameters<typeof closeServerFoundation>[1]["connectors"];
  pool?: Pool;
  ownedJobPool?: Pool;
  analytics?: { flush: () => Promise<unknown> };
  logger: Logger;
}

export function createAppStop(deps: AppStopDeps) {
  let stopped: Promise<void> | undefined;
  return (options: { letRunsFinish?: boolean; connectionsClosed?: Promise<void> } = {}) => {
    if (!options.letRunsFinish) deps.runDrain.end();
    stopped ??= (async () => {
      // Abort in-flight continueRun boot waits before draining jobs so stop() cannot sit
      // on waitForComputerReady for the full boot-wait window during shared Postgres journeys.
      // It also ends run claims at once, while ordinary requests still finish.
      deps.shutdown.abort();
      // Aborted runs hand themselves back while realtime is still open to announce them.
      const runsStopped = deps.runs?.stop();
      // The next release polls for chat messages now; replies from turns still running send.
      await deps.messagingRuntime?.stopReceiving();
      await options.connectionsClosed;
      // Handlers still running would otherwise query the pool after it ends.
      const requestsSettled = settleWithTimeout(deps.inFlight.settled(), REQUEST_DRAIN_MS);
      deps.auth.disposeOidcDiscovery();
      await deps.userDeviceHub?.close();
      await deps.oauthLogins.abortAll();
      await deps.stopReferralEmails?.();
      await deps.stopHomeRetention?.();
      await deps.stopOrganizationDeletions();
      await deps.reconciler?.stop();
      await deps.oauthTokenUpgrade;
      await deps.mcpArgsMove;
      await runsStopped;
      await deps.messagingRuntime?.stop();
      await requestsSettled;
      await deps.botEmail?.drain?.();
      await deps.email?.drain?.();
      await closeServerFoundation(deps.foundation, {
        jobs: deps.jobs,
        connectors: deps.connectors,
      });
      await bestEffort("close database pool", deps.pool?.end());
      await bestEffort("close job database pool", deps.ownedJobPool?.end());
      await deps.analytics?.flush();
      await deps.logger.flush({ timeoutMs: 2_000 });
    })();
    return stopped;
  };
}
