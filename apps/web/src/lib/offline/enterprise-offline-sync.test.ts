// @vitest-environment jsdom
import { ENTERPRISE_ERROR_CODES } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { followStream } from "../query/follow-stream";

interface QueuedVideoPayload {
  departmentId?: string;
  channelId?: string;
  botId?: string;
  runId?: string;
  title: string;
  genre: string;
  durationSeconds: number;
  status: "in_progress" | "waiting_review" | "completed" | "published" | "failed";
  tokensUsed?: number;
  estimatedCostUsd?: number;
  metadata?: Record<string, unknown>;
}

interface QueuedErrorPayload {
  source: "employee_client" | "api_gateway" | "mcp_server" | "bot_worker" | "video_pipeline";
  severity: "warn" | "error" | "critical";
  code: string;
  message: string;
  contextJson?: Record<string, unknown>;
}

interface StoredQueueEntry {
  kind: "video" | "error";
  clientEventId: string;
  queuedAt: string;
  payload: Record<string, unknown>;
}

interface SyncBatchInput {
  videos: Array<QueuedVideoPayload & { clientEventId: string; queuedAt?: string }>;
  errors: Array<QueuedErrorPayload & { clientEventId: string; queuedAt?: string }>;
}

interface SyncBatchResult {
  acceptedIds: string[];
  duplicateIds?: string[];
  rejected?: Array<{ clientEventId: string; reason: string }>;
}

interface OfflineQueueLike {
  enqueueVideoReport(payload: QueuedVideoPayload): {
    ok: boolean;
    clientEventId?: string;
    error?: string;
  };
  enqueueError(payload: QueuedErrorPayload): {
    ok: boolean;
    clientEventId?: string;
    error?: string;
  };
  listPending(): StoredQueueEntry[];
  pendingCount(): number;
  flush(): Promise<{ syncedCount: number; suspended?: boolean; error?: unknown }>;
  startAutoSync?(): () => void;
}

interface OfflineModuleExports {
  OFFLINE_TELEMETRY_STORAGE_KEY?: string;
  OfflineTelemetryQueue?: new (options: {
    storage?: Storage;
    syncBatch: (input: SyncBatchInput) => Promise<SyncBatchResult>;
    onLicenseSuspended?: (error: unknown) => void;
    onStorageQuotaExceeded?: (error: unknown) => void;
  }) => OfflineQueueLike;
  createOfflineTelemetryQueue?: (options: {
    storage?: Storage;
    syncBatch: (input: SyncBatchInput) => Promise<SyncBatchResult>;
    onLicenseSuspended?: (error: unknown) => void;
    onStorageQuotaExceeded?: (error: unknown) => void;
  }) => OfflineQueueLike;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STORAGE_KEY_CANDIDATES = [
  "rakazo:offline-telemetry-queue",
  "rakazo:offline-telemetry",
  "rakazo.offlineTelemetryQueue",
];

async function loadOfflineQueueModule(): Promise<OfflineModuleExports> {
  const candidates = [
    "../enterprise/use-offline-queue",
    "./offline-telemetry-queue",
    "./telemetry-queue",
    "./offline-queue",
    "./index",
  ];
  for (const specifier of candidates) {
    try {
      const mod = (await import(/* @vite-ignore */ specifier)) as OfflineModuleExports;
      if (mod.OfflineTelemetryQueue || mod.createOfflineTelemetryQueue) {
        return mod;
      }
    } catch {
      // Try next expected module path until all M5 candidates are exhausted.
    }
  }
  throw new Error(
    "M5 OfflineTelemetryQueue module is not implemented yet under apps/web/src/lib/enterprise/use-offline-queue.ts or apps/web/src/lib/offline/ (expected OfflineTelemetryQueue or createOfflineTelemetryQueue).",
  );
}

async function instantiateQueue(options: {
  syncBatch: (input: SyncBatchInput) => Promise<SyncBatchResult>;
  onLicenseSuspended?: (error: unknown) => void;
  onStorageQuotaExceeded?: (error: unknown) => void;
}): Promise<{ queue: OfflineQueueLike; storageKey: string }> {
  const mod = await loadOfflineQueueModule();
  const storageKey = mod.OFFLINE_TELEMETRY_STORAGE_KEY ?? STORAGE_KEY_CANDIDATES[0]!;
  if (mod.createOfflineTelemetryQueue) {
    return {
      queue: mod.createOfflineTelemetryQueue({
        storage: window.localStorage,
        ...options,
      }),
      storageKey,
    };
  }
  if (mod.OfflineTelemetryQueue) {
    return {
      queue: new mod.OfflineTelemetryQueue({
        storage: window.localStorage,
        ...options,
      }),
      storageKey,
    };
  }
  throw new Error("OfflineTelemetryQueue constructor/factory missing.");
}

function readStoredEntries(storageKey: string): StoredQueueEntry[] {
  const raw = window.localStorage.getItem(storageKey);
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  return Array.isArray(parsed) ? (parsed as StoredQueueEntry[]) : [];
}

beforeEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  window.localStorage.clear();
});

describe("Enterprise OfflineTelemetryQueue & reconnect sync", () => {
  it("[E2E-T1-F11-02] queues VideoProductionLog and SystemErrorLog in localStorage while offline with UUID clientEventIds", async () => {
    const syncBatch = vi.fn<(_input: SyncBatchInput) => Promise<SyncBatchResult>>();
    const { queue, storageKey } = await instantiateQueue({ syncBatch });

    const videoRes = queue.enqueueVideoReport({
      departmentId: "dept-yt-1",
      channelId: "ch-yt-1",
      botId: "bot-script-1",
      title: "Offline Video 1",
      genre: "Tech Review",
      durationSeconds: 480,
      status: "completed",
      tokensUsed: 4200,
      estimatedCostUsd: 0.02,
      metadata: { workDurationSeconds: 1500 },
    });
    const errorRes = queue.enqueueError({
      source: "employee_client",
      severity: "error",
      code: "NET_TIMEOUT",
      message: "API gateway unreachable during report submission",
      contextJson: { route: "/rpc/enterprise/telemetry/reportVideo" },
    });

    expect(videoRes.ok).toBe(true);
    expect(errorRes.ok).toBe(true);
    expect(videoRes.clientEventId).toMatch(UUID_PATTERN);
    expect(errorRes.clientEventId).toMatch(UUID_PATTERN);
    expect(videoRes.clientEventId).not.toBe(errorRes.clientEventId);

    expect(queue.pendingCount()).toBe(2);
    const stored = readStoredEntries(storageKey);
    expect(stored).toHaveLength(2);
    expect(
      stored.every((item) => UUID_PATTERN.test(item.clientEventId) && Boolean(item.queuedAt)),
    ).toBe(true);
    expect(syncBatch).not.toHaveBeenCalled();
  });

  it("[E2E-T1-F11-03] flushes queued items idempotently via syncOfflineBatch on reconnect and clears localStorage", async () => {
    const firstSync = deferred<SyncBatchResult>();
    const syncBatch = vi.fn<(_input: SyncBatchInput) => Promise<SyncBatchResult>>(
      () => firstSync.promise,
    );
    const { queue, storageKey } = await instantiateQueue({ syncBatch });
    const stopAutoSync = queue.startAutoSync?.();

    try {
      const videoRes = queue.enqueueVideoReport({
        channelId: "ch-yt-1",
        title: "Reconnect Sync Video",
        genre: "News",
        durationSeconds: 300,
        status: "waiting_review",
        metadata: { workDurationSeconds: 900 },
      });
      const errorRes = queue.enqueueError({
        source: "employee_client",
        severity: "warn",
        code: "SERVER_OFFLINE",
        message: "Queued while Admin host stopped",
      });

      window.dispatchEvent(new Event("online"));
      await vi.waitFor(() => {
        expect(syncBatch).toHaveBeenCalledTimes(1);
      });

      const batchArg = syncBatch.mock.calls[0]?.[0];
      expect(batchArg?.videos).toHaveLength(1);
      expect(batchArg?.errors).toHaveLength(1);
      expect(batchArg?.videos[0]?.clientEventId).toBe(videoRes.clientEventId);
      expect(batchArg?.errors[0]?.clientEventId).toBe(errorRes.clientEventId);

      firstSync.resolve({
        acceptedIds: [videoRes.clientEventId!, errorRes.clientEventId!],
        duplicateIds: [],
        rejected: [],
      });

      await vi.waitFor(() => {
        expect(queue.pendingCount()).toBe(0);
      });
      expect(readStoredEntries(storageKey)).toHaveLength(0);
    } finally {
      stopAutoSync?.();
    }
  });

  it("[E2E-T2-F11-02] preserves queued telemetry items across a simulated browser reload", async () => {
    const syncBatch = vi.fn<(_input: SyncBatchInput) => Promise<SyncBatchResult>>(
      async (input) => ({
        acceptedIds: [
          ...input.videos.map((v) => v.clientEventId),
          ...input.errors.map((e) => e.clientEventId),
        ],
      }),
    );

    const firstSession = await instantiateQueue({ syncBatch });
    const v1 = firstSession.queue.enqueueVideoReport({
      channelId: "ch-yt-1",
      title: "Reload Survivor 1",
      genre: "Tutorial",
      durationSeconds: 600,
      status: "completed",
      metadata: { workDurationSeconds: 1800 },
    });
    const v2 = firstSession.queue.enqueueVideoReport({
      channelId: "ch-yt-1",
      title: "Reload Survivor 2",
      genre: "Tutorial",
      durationSeconds: 420,
      status: "completed",
      metadata: { workDurationSeconds: 1200 },
    });

    // Simulate a full page reload by creating a fresh queue instance against the same localStorage.
    const reloadedSession = await instantiateQueue({ syncBatch });
    expect(reloadedSession.queue.pendingCount()).toBe(2);
    const pendingIds = reloadedSession.queue.listPending().map((item) => item.clientEventId);
    expect(pendingIds).toEqual([v1.clientEventId, v2.clientEventId]);

    await reloadedSession.queue.flush();
    expect(syncBatch).toHaveBeenCalledOnce();
    expect(reloadedSession.queue.pendingCount()).toBe(0);
  });

  it("[E2E-T2-F11-03] recovers safely from corrupt localStorage JSON and mixed corrupt/valid entries", async () => {
    const syncBatch = vi.fn<(_input: SyncBatchInput) => Promise<SyncBatchResult>>(
      async (input) => ({
        acceptedIds: [
          ...input.videos.map((v) => v.clientEventId),
          ...input.errors.map((e) => e.clientEventId),
        ],
      }),
    );

    const { storageKey } = await instantiateQueue({ syncBatch });
    window.localStorage.setItem(storageKey, "{bad-json");

    const afterCorrupt = await instantiateQueue({ syncBatch });
    expect(afterCorrupt.queue.pendingCount()).toBe(0);
    expect(afterCorrupt.queue.listPending()).toEqual([]);

    const validId = "11111111-1111-4111-8111-111111111111";
    window.localStorage.setItem(
      storageKey,
      JSON.stringify([
        { kind: "video", clientEventId: "", payload: null },
        {
          kind: "video",
          clientEventId: validId,
          queuedAt: "2026-11-28T16:00:00.000Z",
          payload: {
            channelId: "ch-yt-1",
            title: "Valid After Corrupt Item",
            genre: "Tech",
            durationSeconds: 180,
            status: "completed",
            metadata: { workDurationSeconds: 600 },
          },
        },
      ]),
    );

    const mixedQueue = await instantiateQueue({ syncBatch });
    expect(mixedQueue.queue.pendingCount()).toBe(1);
    await mixedQueue.queue.flush();
    expect(syncBatch).toHaveBeenCalledOnce();
    expect(syncBatch.mock.calls[0]?.[0].videos.map((item) => item.clientEventId)).toEqual([
      validId,
    ]);
    expect(mixedQueue.queue.pendingCount()).toBe(0);
  });

  it("[E2E-T2-F11-04] handles localStorage QuotaExceededError cleanly without crashing", async () => {
    const onStorageQuotaExceeded = vi.fn();
    const syncBatch = vi.fn<(_input: SyncBatchInput) => Promise<SyncBatchResult>>();
    const { queue } = await instantiateQueue({ syncBatch, onStorageQuotaExceeded });

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage quota exceeded", "QuotaExceededError");
    });

    const result = queue.enqueueVideoReport({
      channelId: "ch-yt-1",
      title: "Quota Test Video",
      genre: "Tech",
      durationSeconds: 300,
      status: "completed",
      metadata: { workDurationSeconds: 900 },
    });

    expect(setItemSpy).toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
    expect(onStorageQuotaExceeded).toHaveBeenCalledOnce();
  });

  it("[E2E-T2-F11-05] keeps unacknowledged items after partial/503 flush failure and retries idempotently", async () => {
    const attempt = vi.fn<(_input: SyncBatchInput) => Promise<SyncBatchResult>>();
    const { queue } = await instantiateQueue({ syncBatch: attempt });

    const v1 = queue.enqueueVideoReport({
      channelId: "ch-yt-1",
      title: "Batch Item 1",
      genre: "Tech",
      durationSeconds: 120,
      status: "completed",
      metadata: { workDurationSeconds: 300 },
    });
    const v2 = queue.enqueueVideoReport({
      channelId: "ch-yt-1",
      title: "Batch Item 2",
      genre: "Tech",
      durationSeconds: 240,
      status: "completed",
      metadata: { workDurationSeconds: 600 },
    });
    const e1 = queue.enqueueError({
      source: "employee_client",
      severity: "error",
      code: "UPLOAD_DROP",
      message: "Partial outage",
    });

    // First attempt acknowledges only v1, then server drops with 503 on next attempt.
    attempt.mockResolvedValueOnce({
      acceptedIds: [v1.clientEventId!],
      duplicateIds: [],
      rejected: [],
    });
    await queue.flush();
    expect(queue.listPending().map((item) => item.clientEventId)).toEqual([
      v2.clientEventId,
      e1.clientEventId,
    ]);

    attempt.mockRejectedValueOnce(new ClientError("SERVICE_UNAVAILABLE", "503 Unavailable"));
    await queue.flush();
    expect(queue.listPending().map((item) => item.clientEventId)).toEqual([
      v2.clientEventId,
      e1.clientEventId,
    ]);

    // Recovery attempt acknowledges v2 (and dedups e1 if server already recorded it).
    attempt.mockResolvedValueOnce({
      acceptedIds: [v2.clientEventId!],
      duplicateIds: [e1.clientEventId!],
      rejected: [],
    });
    await queue.flush();
    expect(queue.pendingCount()).toBe(0);
  });

  it("[E2E-T2-F11-06] registers zero periodic data-polling timers while idle or offline", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const syncBatch = vi.fn<(_input: SyncBatchInput) => Promise<SyncBatchResult>>(async () => ({
      acceptedIds: [],
    }));
    const { queue } = await instantiateQueue({ syncBatch });
    queue.enqueueVideoReport({
      channelId: "ch-yt-1",
      title: "No Polling Video",
      genre: "Tech",
      durationSeconds: 100,
      status: "completed",
      metadata: { workDurationSeconds: 200 },
    });
    const stopAutoSync = queue.startAutoSync?.();

    const opened = deferred<AsyncIterable<unknown>>();
    const open = vi.fn(() => opened.promise);
    const stopStream = followStream(open, vi.fn(), vi.fn());

    try {
      await vi.advanceTimersByTimeAsync(65_000);
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(syncBatch).not.toHaveBeenCalled();
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      stopAutoSync?.();
      stopStream();
      opened.reject(new Error("aborted"));
      await flush();
    }
  });

  it("[E2E-T3-10] stops retrying without infinite loop on 403 LICENSE_SUSPENDED and preserves localStorage queue", async () => {
    vi.useFakeTimers();
    const onLicenseSuspended = vi.fn();
    const codes = ENTERPRISE_ERROR_CODES as Record<string, string>;
    expect(codes.LICENSE_SUSPENDED).toBe("LICENSE_SUSPENDED");
    const suspendedError = new ClientError(
      "FORBIDDEN",
      "Employee license is suspended",
      codes.LICENSE_SUSPENDED,
    );
    const syncBatch = vi
      .fn<(_input: SyncBatchInput) => Promise<SyncBatchResult>>()
      .mockRejectedValue(suspendedError);

    const { queue, storageKey } = await instantiateQueue({
      syncBatch,
      onLicenseSuspended,
    });
    const stopAutoSync = queue.startAutoSync?.();

    try {
      const videoRes = queue.enqueueVideoReport({
        channelId: "ch-yt-1",
        title: "Suspended Mid-Offline Video",
        genre: "Tech",
        durationSeconds: 500,
        status: "completed",
        metadata: { workDurationSeconds: 1100 },
      });

      const flushResult = await queue.flush();
      expect(syncBatch).toHaveBeenCalledTimes(1);
      expect(onLicenseSuspended).toHaveBeenCalledOnce();
      expect(flushResult.suspended ?? true).toBe(true);

      // Advancing timers and firing extra online events must not spin an infinite retry loop.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(syncBatch).toHaveBeenCalledTimes(1);

      // Queue remains intact so data is not lost while Employee sees License Lock screen.
      expect(queue.pendingCount()).toBe(1);
      expect(readStoredEntries(storageKey).map((entry) => entry.clientEventId)).toEqual([
        videoRes.clientEventId,
      ]);

      // Verify followStream also stops immediately on non-retryable LICENSE_SUSPENDED refusal.
      const onRefused = vi.fn();
      const openStream = vi.fn(async () => {
        throw suspendedError;
      });
      const stopStream = followStream(openStream, vi.fn(), onRefused);
      await vi.waitFor(() => {
        expect(onRefused).toHaveBeenCalledOnce();
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(openStream).toHaveBeenCalledTimes(1);
      stopStream();
    } finally {
      stopAutoSync?.();
    }
  });
});
