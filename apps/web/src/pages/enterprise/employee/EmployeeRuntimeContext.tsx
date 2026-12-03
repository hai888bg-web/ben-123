import type { DailyQuotaUsage, LicenseStatus, PresenceStatus } from "@rakazo/contracts";
import { createContext, useContext } from "react";
import type { EmployeeLockState } from "../../../lib/enterprise/enterprise-client-errors";
import type {
  EnqueueErrorLogInput,
  EnqueueVideoLogInput,
} from "../../../lib/enterprise/use-offline-queue";

/**
 * Context chia sẻ trạng thái vận hành của Employee Client:
 * - Trạng thái Heartbeat Online/Offline & hạn mức Token trong ngày.
 * - Hàng đợi LocalStorage Offline Telemetry Sync (`enqueueVideoLog`, `enqueueErrorLog`, `flushQueue`).
 * - Hàm kích hoạt màn hình khóa (`reportLockState`) hoặc màn hình Offline (`markServerUnreachable`).
 */
export interface EmployeeRuntimeContextValue {
  serverUrl: string;
  serverHealthy: boolean;
  presenceStatus: PresenceStatus;
  licenseStatus: LicenseStatus | null;
  expiresAt: string | null;
  quota: DailyQuotaUsage | null;
  pendingOfflineCount: number;
  isSyncingOffline: boolean;
  enqueueVideoLog: (input: EnqueueVideoLogInput) => string;
  enqueueErrorLog: (input: EnqueueErrorLogInput) => string;
  flushOfflineQueue: () => Promise<unknown>;
  reportLockState: (lock: EmployeeLockState) => void;
  markServerUnreachable: () => void;
  openServerSetup: () => void;
}

const EmployeeRuntimeContext = createContext<EmployeeRuntimeContextValue | null>(null);

export const EmployeeRuntimeProvider = EmployeeRuntimeContext.Provider;

export function useEmployeeRuntime(): EmployeeRuntimeContextValue {
  const value = useContext(EmployeeRuntimeContext);
  if (!value) {
    throw new Error("useEmployeeRuntime phải được sử dụng bên trong EmployeeGuardShell.");
  }
  return value;
}

export function useOptionalEmployeeRuntime(): EmployeeRuntimeContextValue | null {
  return useContext(EmployeeRuntimeContext);
}
