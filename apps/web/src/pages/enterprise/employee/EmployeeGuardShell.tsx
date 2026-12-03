import type { ReactNode } from "react";
import { useCallback, useState } from "react";
import { authClient } from "../../../lib/auth/auth";
import {
  getEffectiveServerOrigin,
  needsServerSetup,
  SERVER_URL_CHANGED_EVENT,
} from "../../../lib/enterprise/server-config";
import { useHeartbeat } from "../../../lib/enterprise/use-heartbeat";
import { useOfflineQueue } from "../../../lib/enterprise/use-offline-queue";
import { useServerHealth } from "../../../lib/enterprise/use-server-health";
import { useEventListener } from "../../../lib/use-event-listener";
import { EmployeeLockScreen } from "./EmployeeLockScreen";
import { EmployeeRuntimeProvider } from "./EmployeeRuntimeContext";
import { ServerOfflineOverlay } from "./ServerOfflineOverlay";
import { ServerSetupScreen } from "./ServerSetupScreen";

/**
 * Lớp bọc điều phối toàn bộ vòng đời của phiên bản Employee Client (`VITE_APP_EDITION=employee`):
 * 1. Nếu chưa có `SERVER_URL` -> hiển thị `ServerSetupScreen`.
 * 2. Luôn giám sát `GET /health` bằng `useServerHealth` -> khi máy Admin tắt, hiện
 *    `ServerOfflineOverlay` ("Server đang bảo trì, vui lòng chờ Sếp bật máy") & tự thăm dò 10s/lần.
 * 3. Khi đã đăng nhập & Server Healthy:
 *    - Chạy `useHeartbeat` (30s/lần) -> nếu dính `403`/`429` lập tức hiện `EmployeeLockScreen`.
 *    - Chạy `useOfflineQueue` -> tự động đồng bộ toàn bộ log lưu tạm trong LocalStorage lên Server.
 */

export interface EmployeeGuardShellProps {
  isAuthenticated: boolean;
  children: ReactNode;
}

export function EmployeeGuardShell({ isAuthenticated, children }: EmployeeGuardShellProps) {
  const [serverUrl, setServerUrl] = useState(() => getEffectiveServerOrigin());
  const [showSetup, setShowSetup] = useState(() => needsServerSetup());

  useEventListener(
    // A custom window event, so the target is typed as a plain event target.
    typeof window !== "undefined" ? (window as EventTarget) : null,
    SERVER_URL_CHANGED_EVENT,
    () => {
      setServerUrl(getEffectiveServerOrigin());
    },
  );

  const health = useServerHealth({
    enabled: !showSetup,
    serverOrigin: serverUrl,
  });

  const offlineQueue = useOfflineQueue({
    canSync: !showSetup && isAuthenticated && health.isHealthy,
  });

  const heartbeat = useHeartbeat({
    enabled: !showSetup && isAuthenticated && health.isHealthy,
    onServerUnreachable: health.markUnreachable,
  });

  const handleServerConfigured = useCallback((nextUrl: string) => {
    setServerUrl(nextUrl);
    setShowSetup(false);
    // Tải lại để Better Auth client khởi tạo lại `baseURL` theo `SERVER_URL` mới.
    window.location.reload();
  }, []);

  const handleSignOut = useCallback(async () => {
    await authClient.signOut();
    window.location.href = "/sign-in";
  }, []);

  if (showSetup) {
    return (
      <ServerSetupScreen
        onConfigured={handleServerConfigured}
        onCancel={needsServerSetup() ? undefined : () => setShowSetup(false)}
      />
    );
  }

  return (
    <EmployeeRuntimeProvider
      value={{
        serverUrl,
        serverHealthy: health.isHealthy,
        presenceStatus: heartbeat.status,
        licenseStatus: heartbeat.licenseStatus,
        expiresAt: heartbeat.expiresAt,
        quota: heartbeat.quota,
        pendingOfflineCount: offlineQueue.pendingCount,
        isSyncingOffline: offlineQueue.isSyncing,
        enqueueVideoLog: offlineQueue.enqueueVideoLog,
        enqueueErrorLog: offlineQueue.enqueueErrorLog,
        flushOfflineQueue: offlineQueue.flushQueue,
        reportLockState: heartbeat.setLockState,
        markServerUnreachable: health.markUnreachable,
        openServerSetup: () => setShowSetup(true),
      }}
    >
      {children}

      {health.isOffline ? (
        <ServerOfflineOverlay
          serverUrl={serverUrl}
          lastError={health.lastError}
          pendingOfflineCount={offlineQueue.pendingCount}
          onRetryNow={health.probe}
          onChangeServerUrl={() => setShowSetup(true)}
        />
      ) : null}

      {!health.isOffline && heartbeat.lockState ? (
        <EmployeeLockScreen
          lock={heartbeat.lockState}
          onRetry={heartbeat.retryAfterLock}
          onSignOut={() => void handleSignOut()}
        />
      ) : null}
    </EmployeeRuntimeProvider>
  );
}
