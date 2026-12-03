import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { EmployeeRestrictedRouteError } from "./enterprise-errors.js";
import type { EnterpriseAccessContext } from "./license-gate.js";

/**
 * Bộ kiểm tra quyền truy cập Bot cấp phòng ban (`department_bot_grants`).
 *
 * Liên kết Database:
 * - `department_bot_grants` (`enabled: true`, `botId`)
 * - `departments` (`isActive: true`, `organizationId`)
 * - `department_members` (`userId`)
 * - `bots` (`archivedAt: null`)
 *
 * Dùng `runAsSystem` để chạy nhất quán cả trong `asTenant` (oRPC) lẫn ngoài `asTenant`
 * (`/api/mcp`, `/api/v1/*`, `spaceNavigationDto`).
 */

export async function listGrantedBotIdsForEmployee(
  prisma: PrismaClient,
  input: { userId: string; organizationId?: string },
): Promise<Set<string>> {
  const grants = await runAsSystem("list granted bot ids for employee", () =>
    prisma.departmentBotGrant.findMany({
      where: {
        enabled: true,
        department: {
          ...(input.organizationId ? { organizationId: input.organizationId } : {}),
          isActive: true,
          members: {
            some: { userId: input.userId },
          },
        },
        bot: {
          archivedAt: null,
        },
      },
      select: { botId: true },
    }),
  );
  return new Set(grants.map((grant) => grant.botId));
}

export async function isEmployeeBotGranted(
  prisma: PrismaClient,
  input: { userId: string; organizationId?: string; botId: string },
): Promise<boolean> {
  const grant = await runAsSystem("check employee department bot grant", () =>
    prisma.departmentBotGrant.findFirst({
      where: {
        enabled: true,
        botId: input.botId,
        department: {
          ...(input.organizationId ? { organizationId: input.organizationId } : {}),
          isActive: true,
          members: {
            some: { userId: input.userId },
          },
        },
        bot: {
          archivedAt: null,
        },
      },
      select: { id: true },
    }),
  );
  return Boolean(grant);
}

/**
 * Chặn tài khoản nhân viên (`employee`, `reviewer`, `dept_manager`) truy cập Bot
 * không nằm trong `DepartmentBotGrant` (`enabled: true`) của phòng ban mình.
 */
export async function assertEmployeeBotGranted(
  prisma: PrismaClient,
  access: Pick<EnterpriseAccessContext, "isEmployee" | "organizationId">,
  userId: string,
  botId: string,
): Promise<void> {
  if (!access.isEmployee) return;
  const granted = await isEmployeeBotGranted(prisma, {
    userId,
    organizationId: access.organizationId ?? undefined,
    botId,
  });
  if (!granted) {
    throw new EmployeeRestrictedRouteError("Nhân viên không có quyền truy cập Bot này.");
  }
}
