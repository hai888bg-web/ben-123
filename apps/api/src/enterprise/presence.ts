import type { LicenseStatus, PresenceHeartbeatOutput, PresenceStatus } from "@rakazo/contracts";
import { PRESENCE_ONLINE_THRESHOLD_MS } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import {
  LicenseExpiredError,
  LicenseRevokedError,
  LicenseSuspendedError,
} from "./enterprise-errors.js";
import { readDailyTokenUsage } from "./token-quota-guard.js";

/**
 * HEARTBEAT & PRESENCE SERVICE — Theo dõi trạng thái Online/Offline của nhân viên.
 *
 * Kiến trúc Local-first (không cần cài Redis):
 * - Employee Client gọi mutation `presence.heartbeat` mỗi 30 giây kèm `deviceId` và `appVersion`.
 * - Backend cập nhật cột `employee_licenses.lastHeartbeatAt` (đã đánh index) trong PostgreSQL.
 * - Khi Admin mở Dashboard (`admin.employees.list`), trạng thái được tính trực tiếp từ DB:
 *   - `now - lastHeartbeatAt <= 60_000ms` (60 giây) -> `"online"`
 *   - `lastHeartbeatAt === null` hoặc cũ hơn 60 giây -> `"offline"`
 */

function toLicenseStatus(raw: string): LicenseStatus {
  const normalized = raw.toLowerCase();
  if (
    normalized === "active" ||
    normalized === "suspended" ||
    normalized === "expired" ||
    normalized === "revoked"
  ) {
    return normalized;
  }
  return "suspended";
}

/** Tính trạng thái Online/Offline thuần túy dựa trên mốc `lastHeartbeatAt` (ngưỡng 60 giây). */
export function computePresenceStatus(
  lastHeartbeatAt: Date | null | undefined,
  now = new Date(),
): PresenceStatus {
  if (!lastHeartbeatAt) return "offline";
  const elapsedMs = now.getTime() - lastHeartbeatAt.getTime();
  return elapsedMs >= 0 && elapsedMs <= PRESENCE_ONLINE_THRESHOLD_MS ? "online" : "offline";
}

export interface RecordHeartbeatInput {
  userId: string;
  organizationId?: string;
  deviceId: string;
  appVersion: string;
  ipAddress?: string;
  now?: Date;
}

/**
 * Cập nhật nhịp tim (Heartbeat) mới nhất của nhân viên vào Database.
 *
 * Liên kết Database:
 * - Cập nhật `employee_licenses` (`lastHeartbeatAt`, `clientVersion`, `lastActiveIp`).
 * - Đọc `usage_records` qua `readDailyTokenUsage` để trả kèm số Token còn lại trong ngày.
 */
export async function recordEmployeeHeartbeat(
  prisma: PrismaClient,
  input: RecordHeartbeatInput,
): Promise<PresenceHeartbeatOutput> {
  const now = input.now ?? new Date();

  const updated = await runAsSystem("record employee presence heartbeat", async () => {
    const license = await prisma.employeeLicense.findFirst({
      where: {
        userId: input.userId,
        ...(input.organizationId ? { organizationId: input.organizationId } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, organizationId: true, status: true, expiresAt: true },
    });
    if (!license) {
      throw new LicenseSuspendedError("Tài khoản chưa được cấp giấy phép nhân viên (License).");
    }
    if (license.status === "REVOKED") {
      throw new LicenseRevokedError();
    }
    if (license.status === "SUSPENDED") {
      throw new LicenseSuspendedError();
    }
    if (
      license.status === "EXPIRED" ||
      (license.expiresAt && license.expiresAt.getTime() <= now.getTime())
    ) {
      throw new LicenseExpiredError();
    }

    return prisma.employeeLicense.update({
      where: { id: license.id },
      data: {
        lastHeartbeatAt: now,
        clientVersion: input.appVersion,
        ...(input.ipAddress ? { lastActiveIp: input.ipAddress } : {}),
      },
      select: {
        organizationId: true,
        status: true,
        expiresAt: true,
        lastHeartbeatAt: true,
      },
    });
  });

  const quota = await readDailyTokenUsage(prisma, input.userId, now, updated.organizationId);
  const licenseStatus = toLicenseStatus(updated.status);

  return {
    ok: true,
    status: computePresenceStatus(updated.lastHeartbeatAt, now),
    serverTime: now.toISOString(),
    lastHeartbeatAt: (updated.lastHeartbeatAt ?? now).toISOString(),
    licenseStatus,
    expiresAt: updated.expiresAt ? updated.expiresAt.toISOString() : null,
    quota,
  };
}
