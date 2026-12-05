import { createRouterClient } from "@orpc/server";
import { ENTERPRISE_ERROR_CODES } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

function makeMinimalRouterDeps(prisma: PrismaClient, adminEmails: string[] = []): RouterDeps {
  return {
    prisma,
    auth: {
      $context: Promise.resolve({
        password: { hash: vi.fn().mockResolvedValue("hashed") },
      }),
    } as never,
    events: {
      publishOrganizationChange: vi.fn(),
      publishRosterChange: vi.fn(),
      publishSpaceChange: vi.fn(),
    } as never,
    boardEvents: {} as never,
    ticketChanges: vi.fn(),
    pushTokens: {} as never,
    jobs: { enqueue: vi.fn() } as never,
    sandbox: {} as never,
    memory: {} as never,
    memoryProviders: {} as never,
    home: {} as never,
    secrets: {} as never,
    oauthLogins: {} as never,
    connectors: {} as never,
    artifacts: {} as never,
    dataDir: "/var/empty/rakazo-test",
    env: {
      adminEmails,
      agentRuntime: "scripted",
      defaultProvider: "openai",
      defaultModel: "gpt-4o-mini",
      webOrigin: "http://localhost:3000",
      screenProxySecret: "test-secret",
      invitationRecipientKey: "test-invite-key",
      sandboxProvider: "local",
    },
  };
}

describe("enterprise oRPC routes & middleware wiring", () => {
  it("routes presence.heartbeat with context.clientIp and blocks employee from admin.*", async () => {
    const now = new Date();
    const updateLicense = vi.fn().mockResolvedValue({
      organizationId: "org-1",
      status: "ACTIVE",
      expiresAt: null,
      lastHeartbeatAt: now,
    });
    const agentSkillCreate = vi.fn();
    const botCreate = vi.fn();
    const prisma = {
      space: {
        findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }),
      },
      agentImport: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      agentSkill: {
        create: agentSkillCreate,
        findMany: vi.fn().mockResolvedValue([]),
      },
      bot: {
        findFirst: vi.fn().mockResolvedValue({
          id: "bot-1",
          name: "Admin Bot",
          description: "Protected",
          instructions: "Secret admin instructions",
          notifyOnFinish: true,
          dailyCheckIns: false,
          color: "blue",
          avatarSet: "organic",
          avatarSetPinned: false,
          computer: null,
          modelProvider: null,
          modelId: null,
          thinkingLevel: null,
          disabledBuiltinTools: [],
          replyMode: "auto",
        }),
        create: botCreate,
      },
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          id: "lic-1",
          organizationId: "org-1",
          systemRole: "EMPLOYEE",
          status: "ACTIVE",
          startsAt: null,
          expiresAt: null,
          maxDevices: 1,
          note: null,
          dailyTokenLimit: 10_000,
          dailyBudgetMicros: null,
        }),
        update: updateLicense,
      },
      session: {
        findMany: vi.fn().mockResolvedValue([{ id: "sess-1" }]),
      },
      usageRecord: {
        aggregate: vi.fn().mockResolvedValue({
          _sum: { totalTokens: 100, inputTokens: 60, outputTokens: 40, costUsd: 0.001 },
        }),
      },
    } as unknown as PrismaClient;

    const router = createRouter(makeMinimalRouterDeps(prisma));
    const client = createRouterClient(router, {
      context: {
        actor: {
          userId: "emp-1",
          spaceId: "space-1",
          email: "emp@example.org",
          isDeploymentOwner: false,
        },
        sessionId: "sess-1",
        deviceId: "desktop-app-1",
        clientIp: "203.0.113.88",
      },
    });

    const hb = await client.presence.heartbeat({
      deviceId: "desktop-app-1",
      appVersion: "1.0.0",
    });

    expect(hb.ok).toBe(true);
    expect(hb.status).toBe("online");
    expect(hb.licenseStatus).toBe("active");
    expect(updateLicense).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          clientVersion: "1.0.0",
          lastActiveIp: "203.0.113.88",
        }),
      }),
    );

    await expect(client.admin.employees.list()).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: ENTERPRISE_ERROR_CODES.RESTRICTED_FOR_EMPLOYEE,
    });

    await expect(client.availability.items()).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: ENTERPRISE_ERROR_CODES.RESTRICTED_FOR_EMPLOYEE,
    });

    await expect(
      client.bots.importCreate({
        name: "Imported",
        description: "Desc",
        files: [{ path: "AGENTS.md", content: "# Imported" }],
        selection: {
          instructions: [],
          memory: [],
          skills: ["skill-1"],
          mcpServers: [],
          routines: [],
          apiKeys: [],
          model: false,
        },
        includeSecrets: false,
        skillFiles: {},
      }),
    ).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: ENTERPRISE_ERROR_CODES.ROLE_FORBIDDEN,
    });
    await expect(
      client.bots.createFromTemplate({ templateId: "morning-briefing", version: 1 }),
    ).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: ENTERPRISE_ERROR_CODES.ROLE_FORBIDDEN,
    });
    expect(agentSkillCreate).not.toHaveBeenCalled();

    await expect(client.bots.duplicate({ botId: "bot-1" })).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: ENTERPRISE_ERROR_CODES.ROLE_FORBIDDEN,
    });
    expect(botCreate).not.toHaveBeenCalled();

    await expect(client.admin.employees.delete({ userId: "emp-2" })).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: ENTERPRISE_ERROR_CODES.RESTRICTED_FOR_EMPLOYEE,
    });
  });

  it("blocks dept_manager from admin.* with 403_ADMIN_REQUIRED and allows verified configured adminEmails", async () => {
    const prisma = {
      user: {
        findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => {
          if (where.id === "boss-1") {
            return { email: "boss@example.org", emailVerified: true };
          }
          return { email: "mgr@example.org", emailVerified: true };
        }),
      },
      space: {
        findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }),
      },
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          id: "lic-mgr",
          organizationId: "org-1",
          systemRole: "DEPT_MANAGER",
          status: "ACTIVE",
          startsAt: null,
          expiresAt: null,
          maxDevices: 2,
          note: null,
        }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      session: {
        findMany: vi.fn().mockResolvedValue([{ id: "sess-mgr" }]),
      },
      usageRecord: {
        groupBy: vi.fn().mockResolvedValue([]),
      },
    } as unknown as PrismaClient;

    const router = createRouter(makeMinimalRouterDeps(prisma, ["boss@example.org"]));

    const mgrClient = createRouterClient(router, {
      context: {
        actor: {
          userId: "mgr-1",
          spaceId: "space-1",
          email: "mgr@example.org",
          isDeploymentOwner: false,
        },
        sessionId: "sess-mgr",
      },
    });

    await expect(mgrClient.admin.employees.list()).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: ENTERPRISE_ERROR_CODES.ADMIN_REQUIRED,
    });

    const bossClient = createRouterClient(router, {
      context: {
        actor: {
          userId: "boss-1",
          spaceId: "space-1",
          email: "boss@example.org",
          isDeploymentOwner: true,
        },
      },
    });

    const list = await bossClient.admin.employees.list();
    expect(list.onlineThresholdSeconds).toBe(60);
    expect(list.employees).toEqual([]);
  });

  it("rejects unverified adminEmails (emailVerified: false) even when email matches RAKAZO_ADMIN_EMAILS", async () => {
    const licenseFindFirst = vi
      .fn()
      .mockResolvedValueOnce({
        id: "lic-susp",
        organizationId: "org-1",
        systemRole: "EMPLOYEE",
        status: "SUSPENDED",
        startsAt: null,
        expiresAt: null,
        maxDevices: 1,
        note: null,
      })
      .mockResolvedValue(null);

    const prisma = {
      user: {
        findUnique: vi.fn().mockResolvedValue({
          email: "boss@example.org",
          emailVerified: false,
        }),
      },
      space: {
        findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }),
      },
      employeeLicense: {
        findFirst: licenseFindFirst,
        findMany: vi.fn().mockResolvedValue([]),
      },
    } as unknown as PrismaClient;

    const router = createRouter(makeMinimalRouterDeps(prisma, ["boss@example.org"]));
    const fakeBossClient = createRouterClient(router, {
      context: {
        actor: {
          userId: "fake-boss",
          spaceId: "space-1",
          email: "boss@example.org",
          isDeploymentOwner: false,
        },
      },
    });

    await expect(fakeBossClient.admin.employees.list()).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: ENTERPRISE_ERROR_CODES.LICENSE_SUSPENDED,
    });

    await expect(fakeBossClient.admin.employees.list()).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: ENTERPRISE_ERROR_CODES.ADMIN_REQUIRED,
    });
  });

  it("blocks cross-tenant SUPER_ADMIN from org-A when acting in org-B's Space", async () => {
    const licensesByOrg = new Map<string, Array<Record<string, unknown>>>([
      [
        "user-multi-suspended-b",
        [
          {
            id: "lic-a",
            organizationId: "org-A",
            systemRole: "SUPER_ADMIN",
            status: "ACTIVE",
            startsAt: null,
            expiresAt: null,
            maxDevices: 2,
            note: null,
          },
          {
            id: "lic-b",
            organizationId: "org-B",
            systemRole: "EMPLOYEE",
            status: "SUSPENDED",
            startsAt: null,
            expiresAt: null,
            maxDevices: 1,
            note: "Org B suspended",
          },
        ],
      ],
      [
        "user-multi-no-license-b",
        [
          {
            id: "lic-a2",
            organizationId: "org-A",
            systemRole: "SUPER_ADMIN",
            status: "ACTIVE",
            startsAt: null,
            expiresAt: null,
            maxDevices: 2,
            note: null,
          },
        ],
      ],
    ]);

    const employeeFindMany = vi.fn().mockResolvedValue([]);
    const prisma = {
      space: {
        findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => ({
          organizationId: where.id === "space-in-org-B" ? "org-B" : "org-A",
        })),
      },
      employeeLicense: {
        findFirst: vi
          .fn()
          .mockImplementation(
            async ({ where }: { where: { userId: string; organizationId?: string } }) => {
              const rows = licensesByOrg.get(where.userId) ?? [];
              return (
                rows.find(
                  (row) => !where.organizationId || row.organizationId === where.organizationId,
                ) ?? null
              );
            },
          ),
        findMany: employeeFindMany,
      },
    } as unknown as PrismaClient;

    const router = createRouter(makeMinimalRouterDeps(prisma));

    const suspendedInBClient = createRouterClient(router, {
      context: {
        actor: {
          userId: "user-multi-suspended-b",
          spaceId: "space-in-org-B",
          email: "multi1@example.org",
          isDeploymentOwner: false,
        },
      },
    });
    await expect(suspendedInBClient.admin.employees.list()).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: ENTERPRISE_ERROR_CODES.LICENSE_SUSPENDED,
    });

    const unlicensedInBClient = createRouterClient(router, {
      context: {
        actor: {
          userId: "user-multi-no-license-b",
          spaceId: "space-in-org-B",
          email: "multi2@example.org",
          isDeploymentOwner: false,
        },
      },
    });
    await expect(unlicensedInBClient.admin.employees.list()).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: ENTERPRISE_ERROR_CODES.ADMIN_REQUIRED,
    });

    expect(employeeFindMany).not.toHaveBeenCalled();
  });
});
