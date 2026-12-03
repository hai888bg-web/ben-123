import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { DailyQuotaUsage, LicenseStatus, PresenceStatus } from "@rakazo/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { rpc } from "../query/rpc";
import { CLIENT_APP_VERSION } from "./edition";
import type { EmployeeLockState } from "./enterprise-client-errors";
import { isServerUnreachableError, parseEnterpriseLockError } from "./enterprise-client-errors";
import { getOrCreateDeviceId } from "./server-config";

/**
 * HOOK `useHeartbeat` — Gửi nhịp tim `presence.heartbeat` mỗi 30 giây bằng oRPC Client.
 *
 * Chức năng:
 * - Giữ trạng thái nhân viên là `ONLINE` trên Admin Dashboard (ngưỡng Backend là 60 giây).
 * - Cập nhật hạn mức Token còn lại trong ngày (`quota`) và ngày hết hạn License (`expiresAt`).
 * - Nếu Backend trả lỗi `403` (hết hạn License / bị khóa / vượt số thiết bị) hoặc `429`
 *   (hết hạn mức Token trong ngày) -> thiết lập `lockState` để hiển thị ngay Màn hình khóa.
 * - Nếu mất kết nối (máy Admin tắt) -> gọi callback `onServerUnreachable` để bật màn hình Bảo trì.
 */

export const HEARTBEAT_INTERVAL_MS = 30_000;

export interface UseHeartbeatOptions {
  /** Bật heartbeat khi nhân viên đã đăng nhập và Server `/health` đang hoạt động. */
  enabled: boolean;
  onServerUnreachable?: () => void;
}

export function useHeartbeat({ enabled, onServerUnreachable }: UseHeartbeatOptions) {
  const [status, setStatus] = useState<PresenceStatus>("offline");
  const [licenseStatus, setLicenseStatus] = useState<LicenseStatus | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [lastHeartbeatAt, setLastHeartbeatAt] = useState<string | null>(null);
  const [quota, setQuota] = useState<DailyQuotaUsage | null>(null);
  const [lockState, setLockState] = useState<EmployeeLockState | null>(null);
  const [tick, setTick] = useState(0);

  const inFlightRef = useRef(false);
  const onUnreachableRef = useRef(onServerUnreachable);
  onUnreachableRef.current = onServerUnreachable;

  const sendHeartbeat = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const response = await rpc.presence.heartbeat({
        deviceId: getOrCreateDeviceId(),
        appVersion: CLIENT_APP_VERSION,
      });
      setStatus(response.status);
      setLicenseStatus(response.licenseStatus);
      setExpiresAt(response.expiresAt);
      setLastHeartbeatAt(response.lastHeartbeatAt);
      setQuota(response.quota);
      setLockState(null);
    } catch (error) {
      const locked = parseEnterpriseLockError(error);
      if (locked) {
        setStatus("offline");
        setLockState(locked);
        return;
      }
      if (isServerUnreachableError(error)) {
        setStatus("offline");
        onUnreachableRef.current?.();
      }
    } finally {
      inFlightRef.current = false;
    }
  }, []);

  // Gửi nhịp tim ngay khi bắt đầu phiên làm việc.
  useEffect(() => {
    if (!enabled) {
      setStatus("offline");
      return;
    }
    void sendHeartbeat();
  }, [enabled, sendHeartbeat]);

  // Lập lịch gửi lặp lại mỗi 30 giây bằng `useTimeout` (chuẩn hook của Rakazo, không dùng raw setInterval).
  useTimeout(
    () => {
      void sendHeartbeat().finally(() => {
        setTick((count) => count + 1);
      });
    },
    enabled && !lockState ? HEARTBEAT_INTERVAL_MS : null,
    tick,
  );

  const retryAfterLock = useCallback(() => {
    setLockState(null);
    void sendHeartbeat();
  }, [sendHeartbeat]);

  return {
    status,
    licenseStatus,
    expiresAt,
    lastHeartbeatAt,
    quota,
    lockState,
    setLockState,
    sendHeartbeat,
    retryAfterLock,
  };
}
