import { deferred, flush } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { TokenQuotaExceededError } from "./enterprise-errors.js";
import {
  assertEmployeeWithinQuota,
  readDailyTokenUsage,
  readDailyUsageByUserIds,
  startOfUtcDay,
  usdToMicros,
} from "./token-quota-guard.js";

const NOW = new Date("2026-11-28T15:45:10.000Z");

describe("token-quota-guard helpers", () => {
  it("computes UTC day start and converts USD to micro-USD accurately", () => {
    expect(startOfUtcDay(NOW).toISOString()).toBe("2026-11-28T00:00:00.000Z");
    expect(usdToMicros(0)).toBe(0);
    expect(usdToMicros(-1.5)).toBe(0);
    expect(usdToMicros(Number.NaN)).toBe(0);
    expect(usdToMicros(1.234567)).toBe(1_234_567);
  });

  it("readDailyTokenUsage uses findFirst and aggregates daily tokens and cost micros", async () => {
    const findFirst = vi.fn().mockResolvedValue({
      dailyTokenLimit: 100_000,
      dailyBudgetMicros: BigInt(500_000),
    });
    const aggregate = vi.fn().mockResolvedValue({
      _sum: {
        totalTokens: 12_000,
        inputTokens: 10_000,
        outputTokens: 3_500,
        costUsd: 0.25,
      },
    });
    const prisma = {
      employeeLicense: { findFirst },
      usageRecord: { aggregate },
    } as unknown as PrismaClient;

    const usage = await readDailyTokenUsage(prisma, "emp-1", NOW, "org-1");

    expect(findFirst).toHaveBeenCalledWith({
      where: { userId: "emp-1", organizationId: "org-1" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { dailyTokenLimit: true, dailyBudgetMicros: true },
    });
    expect(usage).toEqual({
      tokensUsedToday: 13_500,
      costMicrosToday: 250_000,
      dailyTokenLimit: 100_000,
      dailyBudgetMicros: 500_000,
    });
  });

  it("readDailyUsageByUserIds skips query when empty and maps groupBy rows", async () => {
    const groupBy = vi.fn().mockResolvedValue([
      {
        userId: "emp-1",
        _sum: { totalTokens: 5_000, inputTokens: 2_000, outputTokens: 1_000, costUsd: 0.05 },
      },
    ]);
    const prisma = { usageRecord: { groupBy } } as unknown as PrismaClient;

    const empty = await readDailyUsageByUserIds(prisma, [], NOW);
    expect(empty.size).toBe(0);
    expect(groupBy).not.toHaveBeenCalled();

    const mapped = await readDailyUsageByUserIds(prisma, ["emp-1"], NOW);
    expect(mapped.get("emp-1")).toEqual({ tokensUsedToday: 5_000, costMicrosToday: 50_000 });
  });
});

describe("assertEmployeeWithinQuota", () => {
  it("skips quota check for SUPER_ADMIN or licenses without limits", async () => {
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce({
        organizationId: "org-1",
        systemRole: "SUPER_ADMIN",
        dailyTokenLimit: 1_000,
        dailyBudgetMicros: BigInt(1_000),
      })
      .mockResolvedValueOnce({
        organizationId: "org-1",
        systemRole: "EMPLOYEE",
        dailyTokenLimit: null,
        dailyBudgetMicros: null,
      });
    const aggregate = vi.fn();
    const prisma = {
      employeeLicense: { findFirst },
      usageRecord: { aggregate },
    } as unknown as PrismaClient;

    await expect(
      assertEmployeeWithinQuota(prisma, { userId: "admin-1", source: "api_gateway", now: NOW }),
    ).resolves.toBeNull();
    await expect(
      assertEmployeeWithinQuota(prisma, {
        userId: "emp-unlimited",
        source: "mcp_server",
        now: NOW,
      }),
    ).resolves.toBeNull();
    expect(aggregate).not.toHaveBeenCalled();
  });

  it("allows requests strictly below token and budget limits", async () => {
    const prisma = {
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          organizationId: "org-1",
          systemRole: "EMPLOYEE",
          dailyTokenLimit: 10_000,
          dailyBudgetMicros: BigInt(500_000),
        }),
      },
      usageRecord: {
        aggregate: vi.fn().mockResolvedValue({
          _sum: { totalTokens: 9_999, inputTokens: 5_000, outputTokens: 4_999, costUsd: 0.49 },
        }),
      },
    } as unknown as PrismaClient;

    await expect(
      assertEmployeeWithinQuota(prisma, {
        userId: "emp-1",
        organizationId: "org-1",
        source: "api_gateway",
        now: NOW,
      }),
    ).resolves.toEqual({
      tokensUsedToday: 9_999,
      costMicrosToday: 490_000,
      dailyTokenLimit: 10_000,
      dailyBudgetMicros: 500_000,
    });
  });

  it("throws TokenQuotaExceededError and records SystemErrorLog via bestEffort when token or budget limit is reached", async () => {
    const errorLogGate = deferred<unknown>();
    const errorCreate = vi.fn(() => errorLogGate.promise);
    const prisma = {
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          organizationId: "org-1",
          systemRole: "EMPLOYEE",
          dailyTokenLimit: 10_000,
          dailyBudgetMicros: BigInt(1_000_000),
        }),
      },
      usageRecord: {
        aggregate: vi.fn().mockResolvedValue({
          _sum: { totalTokens: 10_000, inputTokens: 6_000, outputTokens: 4_000, costUsd: 0.1 },
        }),
      },
      systemErrorLog: { create: errorCreate },
    } as unknown as PrismaClient;

    await expect(
      assertEmployeeWithinQuota(prisma, {
        userId: "emp-1",
        source: "mcp_server",
        botId: "bot-7",
        now: NOW,
      }),
    ).rejects.toThrow(TokenQuotaExceededError);

    expect(errorCreate).toHaveBeenCalledWith({
      data: {
        organizationId: "org-1",
        userId: "emp-1",
        source: "MCP_SERVER",
        severity: "WARN",
        code: "429_QUOTA_EXCEEDED",
        message: expect.stringContaining("10,000"),
        contextJson: {
          botId: "bot-7",
          tokensUsedToday: 10_000,
          dailyTokenLimit: 10_000,
          costMicrosToday: 100_000,
          dailyBudgetMicros: 1_000_000,
        },
      },
    });

    // Rejecting best-effort error log write later must not surface an unhandled rejection.
    errorLogGate.reject(new Error("log write unavailable"));
    await flush();
  });

  it("throws TokenQuotaExceededError when dailyBudgetMicros is exceeded", async () => {
    const errorCreate = vi.fn().mockResolvedValue({});
    const prisma = {
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          organizationId: "org-1",
          systemRole: "DEPT_MANAGER",
          dailyTokenLimit: null,
          dailyBudgetMicros: BigInt(250_000),
        }),
      },
      usageRecord: {
        aggregate: vi.fn().mockResolvedValue({
          _sum: { totalTokens: 500, inputTokens: 300, outputTokens: 200, costUsd: 0.25 },
        }),
      },
      systemErrorLog: { create: errorCreate },
    } as unknown as PrismaClient;

    await expect(
      assertEmployeeWithinQuota(prisma, {
        userId: "mgr-1",
        source: "api_gateway",
        now: NOW,
      }),
    ).rejects.toThrow(TokenQuotaExceededError);

    expect(errorCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        source: "API_GATEWAY",
        severity: "WARN",
        code: "429_QUOTA_EXCEEDED",
      }),
    });
  });

  it("returns null when partial Prisma mocks omit employeeLicense or usageRecord", async () => {
    await expect(
      assertEmployeeWithinQuota({} as unknown as PrismaClient, {
        userId: "u-1",
        source: "api_gateway",
        now: NOW,
      }),
    ).resolves.toBeNull();
  });
});
