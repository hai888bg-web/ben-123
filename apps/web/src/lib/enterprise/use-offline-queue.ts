import type {
  EmployeeSyncOfflineOutput,
  OfflineErrorLogEvent,
  OfflineVideoLogEvent,
} from "@rakazo/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "../query/rpc";
import { useEventListener } from "../use-event-listener";

/**
 * HOOK `useOfflineQueue` — Hàng đợi Telemetry lưu tạm trong `localStorage` khi Server Local Offline.
 *
 * Luồng hoạt động:
 * 1. Khi mất mạng hoặc máy Admin tắt, Employee Client gọi `enqueueVideoLog(...)` hoặc
 *    `enqueueErrorLog(...)`. Mỗi sự kiện tự động sinh 1 `clientEventId` (UUID) duy nhất
 *    và lưu bền vững vào `localStorage`.
 * 2. Khi trình duyệt có mạng trở lại (`online`) hoặc `serverHealthy` chuyển sang `true`,
 *    hook tự động gửi từng lô tối đa 200 sự kiện lên API `rpc.employee.telemetry.syncOffline`.
 * 3. Backend xử lý bằng `INSERT ... ON CONFLICT DO NOTHING` trên `UNIQUE(userId, clientEventId)`.
 *    Chỉ khi Server trả `ok: true`, hook mới xóa đúng các `clientEventId` đã đồng bộ khỏi `localStorage`.
 */

const OFFLINE_QUEUE_STORAGE_KEY = "rakazo:enterprise:offline-telemetry-queue";
const MAX_BATCH_SIZE = 200;

export type OfflineTelemetryEvent = OfflineVideoLogEvent | OfflineErrorLogEvent;

function createClientEventId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `evt-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

function readQueueFromStorage(): OfflineTelemetryEvent[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(OFFLINE_QUEUE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as OfflineTelemetryEvent[]) : [];
  } catch {
    return [];
  }
}

function writeQueueToStorage(events: readonly OfflineTelemetryEvent[]): void {
  if (typeof window === "undefined") return;
  try {
    if (events.length === 0) {
      window.localStorage.removeItem(OFFLINE_QUEUE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(OFFLINE_QUEUE_STORAGE_KEY, JSON.stringify(events));
    }
  } catch {
    // Bỏ qua lỗi đầy bộ nhớ storage để không làm sập ứng dụng.
  }
}

export type EnqueueVideoLogInput = Omit<OfflineVideoLogEvent, "kind" | "clientEventId"> & {
  clientEventId?: string;
};

export type EnqueueErrorLogInput = Omit<OfflineErrorLogEvent, "kind" | "clientEventId"> & {
  clientEventId?: string;
};

export function useOfflineQueue(options: {
  /** Chỉ tự động đồng bộ khi người dùng đã đăng nhập và Server `/health` đang hoạt động. */
  canSync: boolean;
}) {
  const { canSync } = options;
  const [queue, setQueue] = useState<OfflineTelemetryEvent[]>(() => readQueueFromStorage());
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastSyncResult, setLastSyncResult] = useState<EmployeeSyncOfflineOutput | null>(null);
  const [lastSyncError, setLastSyncError] = useState<string | null>(null);
  const syncingRef = useRef(false);

  const enqueueEvent = useCallback((event: OfflineTelemetryEvent) => {
    setQueue((current) => {
      if (current.some((item) => item.clientEventId === event.clientEventId)) {
        return current;
      }
      const next = [...current, event];
      writeQueueToStorage(next);
      return next;
    });
    return event.clientEventId;
  }, []);

  /** Lưu tạm sự kiện bắt đầu/hoàn thành video vào LocalStorage khi Server Offline. */
  const enqueueVideoLog = useCallback(
    (input: EnqueueVideoLogInput): string =>
      enqueueEvent({
        ...input,
        kind: "video_log",
        clientEventId: input.clientEventId ?? createClientEventId(),
      }),
    [enqueueEvent],
  );

  /** Lưu tạm log lỗi mạng / lỗi thao tác vào LocalStorage để đồng bộ lại sau. */
  const enqueueErrorLog = useCallback(
    (input: EnqueueErrorLogInput): string =>
      enqueueEvent({
        ...input,
        kind: "error_log",
        clientEventId: input.clientEventId ?? createClientEventId(),
        occurredAt: input.occurredAt ?? new Date().toISOString(),
      }),
    [enqueueEvent],
  );

  /** Đẩy toàn bộ hàng đợi lên `employee.telemetry.syncOffline` (tối đa 200 sự kiện / lượt). */
  const flushQueue = useCallback(async () => {
    if (syncingRef.current) return null;
    const snapshot = readQueueFromStorage();
    if (snapshot.length === 0) return null;

    syncingRef.current = true;
    setIsSyncing(true);
    setLastSyncError(null);

    try {
      let latestOutput: EmployeeSyncOfflineOutput | null = null;
      let remaining = [...snapshot];

      while (remaining.length > 0) {
        const batch = remaining.slice(0, MAX_BATCH_SIZE);
        const syncedIds = new Set(batch.map((item) => item.clientEventId));
        latestOutput = await rpc.employee.telemetry.syncOffline({ events: batch });
        // Chỉ xóa các sự kiện đã được Server xác nhận nhận thành công; giữ lại sự kiện mới sinh trong lúc đang gửi.
        const fresh = readQueueFromStorage().filter((item) => !syncedIds.has(item.clientEventId));
        writeQueueToStorage(fresh);
        setQueue(fresh);
        remaining = fresh;
      }

      if (latestOutput) setLastSyncResult(latestOutput);
      return latestOutput;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Chưa thể đồng bộ dữ liệu offline lên Server.";
      setLastSyncError(message);
      return null;
    } finally {
      syncingRef.current = false;
      setIsSyncing(false);
    }
  }, []);

  // Tự động đồng bộ ngay khi Server chuyển sang trạng thái Healthy và đang có bản ghi chờ.
  useEffect(() => {
    if (!canSync || queue.length === 0) return;
    void flushQueue();
  }, [canSync, queue.length, flushQueue]);

  // Lắng nghe sự kiện có mạng trở lại (`online`) của trình duyệt bằng `useEventListener`.
  useEventListener(typeof window !== "undefined" ? window : null, "online", () => {
    if (canSync) void flushQueue();
  });

  // Đồng bộ state nếu có tab khác cùng cập nhật hàng đợi trong localStorage.
  useEventListener(typeof window !== "undefined" ? window : null, "storage", (event) => {
    if (event.key === OFFLINE_QUEUE_STORAGE_KEY) {
      setQueue(readQueueFromStorage());
    }
  });

  return {
    pendingEvents: queue,
    pendingCount: queue.length,
    isSyncing,
    lastSyncResult,
    lastSyncError,
    enqueueVideoLog,
    enqueueErrorLog,
    flushQueue,
  };
}
