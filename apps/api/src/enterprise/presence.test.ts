import { PRESENCE_ONLINE_THRESHOLD_MS } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { LicenseSuspendedError } from "./enterprise-errors.js";
import { computePresenceStatus, recordEmployeeHeartbeat } from "./presence.js";

const NOW = new Date("2026-11-28T12:01:00.000Z");

describe("computePresenceStatus", () => {
  it("treats null, future, or >60s stale heartbeats as offline and <=60s as online", () => {
    expect(computePresenceStatus(null, NOW)).toBe("offline");
    expect(computePresenceStatus(undefined, NOW)).toBe("offline");
    expect(computePresenceStatus(NOW, NOW)).toBe("online");
    expect(computePresenceStatus(new Date(NOW.getTime() - PRESENCE_ONLINE_THRESHOLD_MS), NOW)).toBe(
      "online",
    );
    expect(
      computePresenceStatus(new Date(NOW.getTime() - PRESENCE_ONLINE_THRESHOLD_MS - 1), NOW),
    ).toBe("offline");
    expect(computePresenceStatus(new Date(NOW.getTime() + 5_000), NOW)).toBe("offline");
  });
});

describe("recordEmployeeHeartbeat", () => {
  it("throws LicenseSuspendedError when employee has no license", async () => {
    const prisma = {
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    } as unknown as PrismaClient;

    await expect(
      recordEmployeeHeartbeat(prisma, {
        userId: "emp-missing",
        deviceId: "dev-1",
        appVersion: "1.2.3",
        now: NOW,
      }),
    ).rejects.toThrow(LicenseSuspendedError);
  });

  it("updates clientVersion, lastHeartbeatAt, and lastActiveIp without touching userDevice", async () => {
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce({
        id: "lic-1",
        organizationId: "org-1",
        status: "ACTIVE",
        expiresAt: new Date("2026-12-31T00:00:00.000Z"),
      })
      .mockResolvedValueOnce({
        dailyTokenLimit: 50_000,
        dailyBudgetMicros: BigInt(1_000_000),
      });
    const update = vi.fn().mockResolvedValue({
      organizationId: "org-1",
      status: "ACTIVE",
      expiresAt: new Date("2026-12-31T00:00:00.000Z"),
      lastHeartbeatAt: NOW,
    });
    const userDeviceUpdateMany = vi.fn();

    const prisma = {
      employeeLicense: { findFirst, update },
      userDevice: { updateMany: userDeviceUpdateMany },
      usageRecord: {
        aggregate: vi.fn().mockResolvedValue({
          _sum: { totalTokens: 1_200, inputTokens: 800, outputTokens: 400, costUsd: 0.02 },
        }),
      },
    } as unknown as PrismaClient;

    const output = await recordEmployeeHeartbeat(prisma, {
      userId: "emp-1",
      organizationId: "org-1",
      deviceId: "electron-win-1",
      appVersion: "2.4.0",
      ipAddress: "203.0.113.42",
      now: NOW,
    });

    expect(update).toHaveBeenCalledWith({
      where: { id: "lic-1" },
      data: {
        lastHeartbeatAt: NOW,
        clientVersion: "2.4.0",
        lastActiveIp: "203.0.113.42",
      },
      select: {
        organizationId: true,
        status: true,
        expiresAt: true,
        lastHeartbeatAt: true,
      },
    });
    expect(userDeviceUpdateMany).not.toHaveBeenCalled();
    expect(output).toEqual({
      ok: true,
      status: "online",
      serverTime: NOW.toISOString(),
      lastHeartbeatAt: NOW.toISOString(),
      licenseStatus: "active",
      expiresAt: "2026-12-31T00:00:00.000Z",
      quota: {
        tokensUsedToday: 1_200,
        costMicrosToday: 20_000,
        dailyTokenLimit: 50_000,
        dailyBudgetMicros: 1_000_000,
      },
    });
  });
});
