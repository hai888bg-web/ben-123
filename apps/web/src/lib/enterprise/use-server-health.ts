import { useTimeout } from "@rakazo/chat-ui/hooks";
import { useCallback, useEffect, useRef, useState } from "react";
import { useEventListener } from "../use-event-listener";
import { checkServerHealth, getEffectiveServerOrigin } from "./server-config";

/**
 * HOOK `useServerHealth` — Thăm dò `GET /health` để phát hiện máy Local Admin Bật / Tắt.
 *
 * - Khi máy chủ Admin đang tắt (Offline / Đang bảo trì): tự động thăm dò lại mỗi **10 giây**
 *   bằng `useTimeout` để tự kết nối lại mượt mà ngay khi Sếp bật Docker lên.
 * - Khi máy chủ đang hoạt động bình thường: kiểm tra ngay khi trình duyệt báo `online`/`offline`
 *   hoặc khi có request RPC gặp lỗi transport (`markUnreachable()`).
 */

export const OFFLINE_HEALTH_POLL_MS = 10_000;

export type ServerHealthState = "checking" | "healthy" | "offline";

export function useServerHealth(options: { enabled: boolean; serverOrigin?: string }) {
  const { enabled, serverOrigin = getEffectiveServerOrigin() } = options;
  const [state, setState] = useState<ServerHealthState>(enabled ? "checking" : "healthy");
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null);
  const [pollTick, setPollTick] = useState(0);
  const inFlightRef = useRef(false);

  const probe = useCallback(async () => {
    if (!enabled || inFlightRef.current) return false;
    inFlightRef.current = true;
    try {
      const result = await checkServerHealth(serverOrigin);
      setLatencyMs(result.latencyMs);
      setLastCheckedAt(new Date().toISOString());
      if (result.healthy) {
        setState("healthy");
        setLastError(null);
        return true;
      }
      setState("offline");
      setLastError(result.error ?? "Server đang bảo trì.");
      return false;
    } finally {
      inFlightRef.current = false;
    }
  }, [enabled, serverOrigin]);

  useEffect(() => {
    if (!enabled) {
      setState("healthy");
      return;
    }
    setState("checking");
    void probe();
  }, [enabled, serverOrigin, probe]);

  // Tự động thăm dò mỗi 10 giây khi Server đang ở trạng thái Offline / Bảo trì.
  useTimeout(
    () => {
      void probe().finally(() => {
        setPollTick((count) => count + 1);
      });
    },
    enabled && state === "offline" ? OFFLINE_HEALTH_POLL_MS : null,
    pollTick,
  );

  // Phát hiện tức thì khi máy nhân viên rớt mạng hoặc có mạng trở lại.
  useEventListener(typeof window !== "undefined" ? window : null, "offline", () => {
    if (enabled) {
      setState("offline");
      setLastError("Máy tính của bạn đang mất kết nối Internet.");
    }
  });

  useEventListener(typeof window !== "undefined" ? window : null, "online", () => {
    if (enabled) void probe();
  });

  const markUnreachable = useCallback(() => {
    if (!enabled) return;
    setState("offline");
    setLastError("Không thể kết nối đến Server. Máy chủ có thể đang tắt hoặc bảo trì.");
  }, [enabled]);

  return {
    state,
    isHealthy: state === "healthy",
    isOffline: state === "offline",
    latencyMs,
    lastError,
    lastCheckedAt,
    probe,
    markUnreachable,
  };
}
