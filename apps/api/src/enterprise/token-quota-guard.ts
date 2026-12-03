import type { DailyQuotaUsage } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { TokenQuotaExceededError } from "./enterprise-errors.js";
import type { EnterpriseAccessContext } from "./license-gate.js";

/**
 * TOKEN QUOTA & BUDGET GUARD — Chặn cháy ví API (Hard Stop).
 *
 * Liên kết Database:
 * - Đọc bảng `employee_licenses` để lấy hạn mức `dailyTokenLimit` và `dailyBudgetMicros`.
 * - Tổng hợp tiêu thụ thực tế trong ngày (tính từ 00:00:00 UTC) từ bảng `usage_records`
 *   có sẵn của Rakazo (`totalTokens`, `inputTokens`, `outputTokens`, `costUsd`).
 * - Khi vượt ngưỡng -> ghi cảnh báo vào bảng `system_error_logs` (best-effort) và
 *   ném `TokenQuotaExceededError` (`429_QUOTA_EXCEEDED`) trước khi kích hoạt AI Run / MCP Tool.
 */

export function startOfUtcDay(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
}

/** Chuyển số USD (float từ `usage_records.costUsd`) sang micro-USD (1 USD = 1_000_000 micros). */
export function usdToMicros(costUsd: number): number {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return 0;
  return Math.round(costUsd * 1_000_000);
}

/**
 * Đọc tổng lượng Token và chi phí AI đã tiêu thụ hôm nay của 1 nhân viên.
 * Liên kết Database: `usage_records` + `employee_licenses`.
 */
export async function readDailyTokenUsage(
  prisma: PrismaClient,
  userId: string,
  now = new Date(),
  organizationId?: string,
): Promise<DailyQuotaUsage> {
  const dayStart = startOfUtcDay(now);

  const [license, usageAgg] = await runAsSystem("read daily employee token quota usage", () =>
    Promise.all([
      prisma.employeeLicense.findFirst({
        where: {
          userId,
          ...(organizationId ? { organizationId } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: {
          dailyTokenLimit: true,
          dailyBudgetMicros: true,
        },
      }),
      prisma.usageRecord.aggregate({
        where: {
          userId,
          createdAt: { gte: dayStart },
        },
        _sum: {
          totalTokens: true,
          inputTokens: true,
          outputTokens: true,
          costUsd: true,
        },
      }),
    ]),
  );

  const summedTotal = usageAgg._sum.totalTokens ?? 0;
  const fallbackTotal = (usageAgg._sum.inputTokens ?? 0) + (usageAgg._sum.outputTokens ?? 0);
  const tokensUsedToday = Math.max(summedTotal, fallbackTotal);
  const costMicrosToday = usdToMicros(usageAgg._sum.costUsd ?? 0);

  return {
    tokensUsedToday,
    costMicrosToday,
    dailyTokenLimit: license?.dailyTokenLimit ?? null,
    dailyBudgetMicros:
      license?.dailyBudgetMicros !== null && license?.dailyBudgetMicros !== undefined
        ? Number(license.dailyBudgetMicros)
        : null,
  };
}

/**
 * Đọc nhanh tiêu thụ hôm nay cho danh sách nhiều nhân viên trong 1 truy vấn GROUP BY
 * (dùng cho Admin Dashboard `admin.employees.list` để tránh lỗi N+1 query).
 *
 * Liên kết Database: `usage_records`.
 */
export async function readDailyUsageByUserIds(
  prisma: PrismaClient,
  userIds: readonly string[],
  now = new Date(),
): Promise<Map<string, { tokensUsedToday: number; costMicrosToday: number }>> {
  const map = new Map<string, { tokensUsedToday: number; costMicrosToday: number }>();
  if (userIds.length === 0) return map;

  const dayStart = startOfUtcDay(now);
  const rows = await runAsSystem("aggregate daily token usage for admin dashboard", () =>
    prisma.usageRecord.groupBy({
      by: ["userId"],
      where: {
        userId: { in: [...userIds] },
        createdAt: { gte: dayStart },
      },
      _sum: {
        totalTokens: true,
        inputTokens: true,
        outputTokens: true,
        costUsd: true,
      },
    }),
  );

  for (const row of rows) {
    const summedTotal = row._sum.totalTokens ?? 0;
    const fallbackTotal = (row._sum.inputTokens ?? 0) + (row._sum.outputTokens ?? 0);
    map.set(row.userId, {
      tokensUsedToday: Math.max(summedTotal, fallbackTotal),
      costMicrosToday: usdToMicros(row._sum.costUsd ?? 0),
    });
  }
  return map;
}

/**
 * HARD STOP GUARD — Gọi trước mọi thao tác tiêu tốn AI (`threads.send`, `threads.sendWithRoutines`,
 * MCP `create_task`, `send_task_message`).
 *
 * - Tài khoản Admin (`SUPER_ADMIN`) hoặc chưa đặt limit -> cho qua.
 * - Nếu `tokensUsedToday >= dailyTokenLimit` HOẶC `costMicrosToday >= dailyBudgetMicros`:
 *   1. Ghi nhận sự kiện vào bảng `system_error_logs` (`code: "429_QUOTA_EXCEEDED"`).
 *   2. Ném `TokenQuotaExceededError` (HTTP 429, code `429_QUOTA_EXCEEDED`).
 */
export async function assertEmployeeWithinQuota(
  prisma: PrismaClient,
  input: {
    userId: string;
    organizationId?: string;
    source: "api_gateway" | "mcp_server" | "API_GATEWAY" | "MCP_SERVER";
    botId?: string;
    now?: Date;
  },
): Promise<DailyQuotaUsage | null> {
  if (typeof prisma?.employeeLicense?.findFirst !== "function") {
    return null;
  }
  const now = input.now ?? new Date();
  const license = await runAsSystem("load employee quota policy", () =>
    prisma.employeeLicense.findFirst({
      where: {
        userId: input.userId,
        ...(input.organizationId ? { organizationId: input.organizationId } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        organizationId: true,
        systemRole: true,
        dailyTokenLimit: true,
        dailyBudgetMicros: true,
      },
    }),
  );

  // Admin hoặc tài khoản không có hạn mức ngày thì không bị chặn.
  if (!license || license.systemRole === "SUPER_ADMIN") return null;
  if (license.dailyTokenLimit === null && license.dailyBudgetMicros === null) return null;
  if (typeof prisma?.usageRecord?.aggregate !== "function") return null;

  const usage = await readDailyTokenUsage(prisma, input.userId, now, license.organizationId);
  const tokenLimitExceeded =
    usage.dailyTokenLimit !== null && usage.tokensUsedToday >= usage.dailyTokenLimit;
  const budgetLimitExceeded =
    usage.dailyBudgetMicros !== null && usage.costMicrosToday >= usage.dailyBudgetMicros;

  if (!tokenLimitExceeded && !budgetLimitExceeded) {
    return usage;
  }

  const reason = tokenLimitExceeded
    ? `Đã chạm giới hạn Token trong ngày (${usage.tokensUsedToday.toLocaleString("en-US")} / ${usage.dailyTokenLimit?.toLocaleString("en-US")} tokens).`
    : `Đã chạm hạn mức ngân sách AI trong ngày (${(usage.costMicrosToday / 1_000_000).toFixed(4)} / ${((usage.dailyBudgetMicros ?? 0) / 1_000_000).toFixed(4)} USD).`;

  const errorSource =
    input.source === "mcp_server" || input.source === "MCP_SERVER" ? "MCP_SERVER" : "API_GATEWAY";

  // Ghi cảnh báo vào bảng `system_error_logs` để Admin thấy ngay trên Dashboard (không làm gián đoạn việc trả 429).
  if (typeof prisma?.systemErrorLog?.create === "function") {
    bestEffort(
      "record quota exceeded error log",
      runAsSystem("record quota exceeded in system_error_logs", () =>
        prisma.systemErrorLog.create({
          data: {
            organizationId: license.organizationId,
            userId: input.userId,
            source: errorSource,
            severity: "WARN",
            code: "429_QUOTA_EXCEEDED",
            message: reason,
            contextJson: {
              ...(input.botId ? { botId: input.botId } : {}),
              tokensUsedToday: usage.tokensUsedToday,
              dailyTokenLimit: usage.dailyTokenLimit,
              costMicrosToday: usage.costMicrosToday,
              dailyBudgetMicros: usage.dailyBudgetMicros,
            },
          },
        }),
      ),
    );
  }

  throw new TokenQuotaExceededError(reason);
}

/**
 * Wrapper đa tổ chức cho các route đã xác thực qua `verifyEmployeeLicense`.
 * - Bỏ qua nếu là `super_admin` (`enterprise.isAdmin`) hoặc không có license ở tenant hiện tại (`!enterprise.licenseId`).
 * - Truyền `enterprise.organizationId` để không rò rỉ hạn mức giữa các tổ chức.
 */
export async function assertEnterpriseWithinQuota(
  prisma: PrismaClient,
  enterprise: Pick<EnterpriseAccessContext, "isAdmin" | "licenseId" | "organizationId">,
  input: {
    userId: string;
    source: "api_gateway" | "mcp_server" | "API_GATEWAY" | "MCP_SERVER";
    botId?: string;
    now?: Date;
  },
): Promise<DailyQuotaUsage | null> {
  if (enterprise.isAdmin || !enterprise.licenseId) return null;
  return assertEmployeeWithinQuota(prisma, {
    userId: input.userId,
    organizationId: enterprise.organizationId ?? undefined,
    source: input.source,
    botId: input.botId,
    now: input.now,
  });
}
