import { createRouterClient } from "@orpc/server";
import { ENTERPRISE_ERROR_CODES } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { installAuditEventStore, installSecurityEventStore } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { meDto } from "../routes/shared.js";
import { scrubErrorContext } from "./enterprise-context.js";

const NOW = new Date("2026-11-28T12:00:00.000Z");

beforeEach(() => {
  installAuditEventStore({
    auditEvent: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
    space: { findUnique: vi.fn().mockResolvedValue(null) },
    user: { findUnique: vi.fn().mockResolvedValue({ email: "boss@example.org" }) },
    member: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
  } as never);
  installSecurityEventStore({
    securityEvent: { create: vi.fn().mockResolvedValue({}) },
  } as never);
});

afterEach(() => {
  installAuditEventStore(undefined);
  installSecurityEventStore(undefined);
});

function makeDeps(
  prisma: PrismaClient,
  events?: Partial<RouterDeps["events"]>,
  adminEmails: string[] = [],
): RouterDeps {
  return {
    prisma,
    auth: {
      $context: Promise.resolve({
        password: { hash: vi.fn().mockResolvedValue("hashed") },
      }),
    } as never,
    events: {
      publishOrganizationChange: vi.fn().mockResolvedValue(undefined),
      publishRosterChange: vi.fn().mockResolvedValue(undefined),
      publishSpaceChange: vi.fn().mockResolvedValue(undefined),
      ...events,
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
      defaultProvider: "openrouter",
      defaultModel: "scripted/model",
      webOrigin: "http://localhost:3000",
      screenProxySecret: "test-secret",
      invitationRecipientKey: "test-invite-key",
      sandboxProvider: "fake",
    },
  };
}

describe("scrubErrorContext", () => {
  it("recursively redacts Bearer tokens and credential keys without mutating prototype", () => {
    const input = {
      header: "Authorization: Bearer super-secret-jwt-123",
      nested: {
        apiKey: "sk-live-secret",
        password: "pw",
        cookie: "sid=abc",
        token: "tok-1",
        secret: "sec-1",
        safeDetail: "timeout after 5000ms",
      },
      items: ["Bearer abc.def.ghi", "token=xyz123"],
    };

    const scrubbed = scrubErrorContext(input);
    const serialized = JSON.stringify(scrubbed);
    expect(serialized).not.toContain("super-secret-jwt-123");
    expect(serialized).not.toContain("sk-live-secret");
    expect(serialized).not.toContain("abc.def.ghi");
    expect(serialized).not.toContain("xyz123");
    expect(scrubbed).toEqual({
      header: "Authorization: Bearer [REDACTED]",
      nested: {
        apiKey: "[REDACTED]",
        password: "[REDACTED]",
        cookie: "[REDACTED]",
        token: "[REDACTED]",
        secret: "[REDACTED]",
        safeDetail: "timeout after 5000ms",
      },
      items: ["Bearer [REDACTED]", "token=[REDACTED]"],
    });
  });
});

describe("enterprise.* oRPC RBAC, fanout, and telemetry", () => {
  it("enforces DEPT_MANAGER scoping across departments, licenses, channels, and errors", async () => {
    const publishOrganizationChange = vi.fn().mockResolvedValue(undefined);
    const publishRosterChange = vi.fn().mockResolvedValue(undefined);

    const prisma = {
      space: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
      spaceMember: { findUnique: vi.fn().mockResolvedValue(null) },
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
      },
      session: { findMany: vi.fn().mockResolvedValue([{ id: "sess-mgr" }]) },
      departmentMember: {
        findMany: vi.fn().mockResolvedValue([{ departmentId: "dept-A" }, { userId: "emp-1" }]),
      },
      department: {
        findFirst: vi.fn().mockResolvedValue({ id: "dept-A", maxBots: 4 }),
      },
      bot: {
        findFirst: vi.fn().mockResolvedValue({ id: "bot-1" }),
        findUnique: vi.fn().mockResolvedValue({ name: "Script Bot" }),
      },
      departmentBotGrant: {
        findUnique: vi.fn().mockResolvedValue(null),
        count: vi.fn().mockResolvedValue(0),
        create: vi.fn().mockResolvedValue({
          id: "grant-1",
          departmentId: "dept-A",
          botId: "bot-1",
          topicLabel: "Script",
          hideSystemPrompt: true,
          allowAutomation: true,
          enabled: true,
        }),
      },
      $queryRaw: vi.fn().mockResolvedValue([{ lock: "1" }]),
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $queryRaw: vi.fn().mockResolvedValue([{ lock: "1" }]),
          department: { findFirst: vi.fn().mockResolvedValue({ id: "dept-A", maxBots: 4 }) },
          bot: { findFirst: vi.fn().mockResolvedValue({ id: "bot-1" }) },
          departmentBotGrant: {
            findUnique: vi.fn().mockResolvedValue(null),
            count: vi.fn().mockResolvedValue(0),
            create: vi.fn().mockResolvedValue({
              id: "grant-1",
              departmentId: "dept-A",
              botId: "bot-1",
              topicLabel: "Script",
              hideSystemPrompt: true,
              allowAutomation: true,
              enabled: true,
            }),
          },
        }),
      ),
    } as unknown as PrismaClient;

    const router = createRouter(
      makeDeps(prisma, { publishOrganizationChange, publishRosterChange }),
    );
    const mgrClient = createRouterClient(router, {
      context: {
        actor: { userId: "mgr-1", spaceId: "space-1", email: "mgr@org", isDeploymentOwner: false },
        sessionId: "sess-mgr",
      },
    });

    const granted = await mgrClient.enterprise.departments.grantBot({
      departmentId: "dept-A",
      botId: "bot-1",
      topicLabel: "Script",
    });
    expect(granted.botId).toBe("bot-1");
    expect(publishOrganizationChange).toHaveBeenCalledWith("org-1");
    expect(publishRosterChange).toHaveBeenCalled();

    await expect(
      mgrClient.enterprise.departments.grantBot({
        departmentId: "dept-B",
        botId: "bot-1",
        topicLabel: "Cross Dept",
      }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN", code: ENTERPRISE_ERROR_CODES.ROLE_FORBIDDEN });

    await expect(
      mgrClient.enterprise.departments.create({ name: "New Dept", kind: "youtube", maxBots: 4 }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN", code: ENTERPRISE_ERROR_CODES.ROLE_FORBIDDEN });

    await expect(
      mgrClient.enterprise.licenses.setStatus({ userId: "emp-1", status: "suspended" }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN", code: ENTERPRISE_ERROR_CODES.ROLE_FORBIDDEN });

    await expect(mgrClient.enterprise.telemetry.listErrors()).rejects.toMatchObject({
      kind: "FORBIDDEN",
      code: ENTERPRISE_ERROR_CODES.ROLE_FORBIDDEN,
    });
  });

  it("preserves sessions and apiKeys on enterprise.licenses.setStatus and emits realtime fanout", async () => {
    const publishOrganizationChange = vi.fn().mockResolvedValue(undefined);
    const sessionDeleteMany = vi.fn();
    const apiKeyUpdateMany = vi.fn();

    const prisma = {
      user: {
        findUnique: vi.fn().mockResolvedValue({ email: "boss@example.org", emailVerified: true }),
      },
      space: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
      spaceMember: { findUnique: vi.fn().mockResolvedValue(null) },
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({ id: "lic-emp" }),
        update: vi.fn().mockResolvedValue({
          id: "lic-emp",
          organizationId: "org-1",
          userId: "emp-1",
          systemRole: "EMPLOYEE",
          status: "SUSPENDED",
          startsAt: null,
          expiresAt: null,
          maxDevices: 2,
          dailyTokenLimit: null,
          monthlyTokenLimit: null,
          dailyBudgetMicros: null,
          lastHeartbeatAt: null,
          clientVersion: null,
          note: "Hold",
          revokedAt: null,
          createdAt: NOW,
          updatedAt: NOW,
        }),
      },
      session: { deleteMany: sessionDeleteMany },
      apiKey: { updateMany: apiKeyUpdateMany },
    } as unknown as PrismaClient;

    const router = createRouter(
      makeDeps(prisma, { publishOrganizationChange }, ["boss@example.org"]),
    );
    const adminClient = createRouterClient(router, {
      context: {
        actor: {
          userId: "admin-1",
          spaceId: "space-1",
          email: "boss@example.org",
          isDeploymentOwner: false,
        },
      },
    });

    const updated = await adminClient.enterprise.licenses.setStatus({
      userId: "emp-1",
      status: "suspended",
      reason: "Hold",
    });

    expect(updated.status).toBe("suspended");
    expect(sessionDeleteMany).not.toHaveBeenCalled();
    expect(apiKeyUpdateMany).not.toHaveBeenCalled();
    expect(publishOrganizationChange).toHaveBeenCalledWith("org-1");
  });

  it("reconciles UsageRecord tokens in reportVideo, enforces channel assignment, and scrubs secrets in reportError", async () => {
    const publishOrganizationChange = vi.fn().mockResolvedValue(undefined);
    const videoCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "vlog-1",
      ...data,
      createdAt: NOW,
      updatedAt: NOW,
      completedAt: NOW,
    }));
    const errorCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "err-1",
      ...data,
      occurredAt: NOW,
      resolvedAt: null,
      createdAt: NOW,
    }));

    const prisma = {
      space: {
        findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }),
        findMany: vi.fn().mockResolvedValue([{ id: "space-1" }]),
      },
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          id: "lic-emp",
          organizationId: "org-1",
          systemRole: "EMPLOYEE",
          status: "ACTIVE",
          startsAt: null,
          expiresAt: null,
          maxDevices: 2,
          note: null,
        }),
      },
      session: { findMany: vi.fn().mockResolvedValue([{ id: "sess-1" }]) },
      contentChannel: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([
            { id: "ch-assigned", departmentId: "dept-1", assignments: [{ id: "assign-1" }] },
          ])
          .mockResolvedValueOnce([{ id: "ch-assigned" }])
          .mockResolvedValueOnce([
            { id: "ch-unassigned", departmentId: "dept-1", assignments: [] },
          ]),
      },
      department: { findMany: vi.fn().mockResolvedValue([{ id: "dept-1" }]) },
      run: { findMany: vi.fn().mockResolvedValue([{ id: "run-1" }]) },
      usageRecord: {
        groupBy: vi.fn().mockResolvedValue([
          {
            runId: "run-1",
            _sum: { totalTokens: 12_500, inputTokens: 8_000, outputTokens: 4_500, costUsd: 0.045 },
          },
        ]),
      },
      videoProductionLog: { create: videoCreate },
      systemErrorLog: { create: errorCreate },
    } as unknown as PrismaClient;

    const router = createRouter(makeDeps(prisma, { publishOrganizationChange }));
    const empClient = createRouterClient(router, {
      context: {
        actor: { userId: "emp-1", spaceId: "space-1", email: "emp@org", isDeploymentOwner: false },
        sessionId: "sess-1",
      },
    });

    const video = await empClient.enterprise.telemetry.reportVideo({
      departmentId: "dept-1",
      channelId: "ch-assigned",
      runId: "run-1",
      title: "Top 10 Tools",
      genre: "Tech",
      durationSeconds: 300,
      tokensUsed: 100,
      status: "waiting_review",
    });

    expect(video.userId).toBe("emp-1");
    expect(video.tokensUsed).toBe(12_500);
    expect(video.estimatedCostUsd).toBe(0.045);

    await expect(
      empClient.enterprise.telemetry.reportVideo({
        channelId: "ch-unassigned",
        title: "Forbidden",
        genre: "Tech",
        durationSeconds: 60,
      }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN", code: ENTERPRISE_ERROR_CODES.ROLE_FORBIDDEN });

    await expect(
      empClient.enterprise.telemetry.updateVideoStatus({
        videoLogId: "vlog-1",
        status: "published",
      }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN", code: ENTERPRISE_ERROR_CODES.ROLE_FORBIDDEN });

    const err = await empClient.enterprise.telemetry.reportError({
      source: "employee_client",
      severity: "error",
      code: "AUTH_FAIL",
      message: "Request failed",
      contextJson: { header: "Authorization: Bearer CANARY_KEY_XYZ" },
    });
    expect(JSON.stringify(err.contextJson)).not.toContain("CANARY_KEY_XYZ");
    expect(publishOrganizationChange).toHaveBeenCalledWith("org-1");
  });

  it("allows REVIEWER to update video status while rejecting admin routes", async () => {
    const prisma = {
      space: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
      spaceMember: { findUnique: vi.fn().mockResolvedValue(null) },
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          id: "lic-rev",
          organizationId: "org-1",
          systemRole: "REVIEWER",
          status: "ACTIVE",
          startsAt: null,
          expiresAt: null,
          maxDevices: 2,
          note: null,
        }),
      },
      session: { findMany: vi.fn().mockResolvedValue([{ id: "sess-rev" }]) },
      videoProductionLog: {
        findFirst: vi.fn().mockResolvedValue({ id: "vlog-1", departmentId: "dept-1" }),
        update: vi.fn().mockResolvedValue({
          id: "vlog-1",
          organizationId: "org-1",
          spaceId: null,
          departmentId: "dept-1",
          channelId: "ch-1",
          userId: "emp-1",
          botId: null,
          runId: null,
          usageRecordId: null,
          clientEventId: null,
          title: "Reviewed Video",
          genre: "Tech",
          durationSeconds: 300,
          status: "PUBLISHED",
          tokensUsed: 1000,
          estimatedCostUsd: 0.01,
          metadata: {},
          startedAt: null,
          completedAt: NOW,
          createdAt: NOW,
          updatedAt: NOW,
        }),
      },
    } as unknown as PrismaClient;

    const router = createRouter(makeDeps(prisma));
    const reviewerClient = createRouterClient(router, {
      context: {
        actor: { userId: "rev-1", spaceId: "space-1", email: "rev@org", isDeploymentOwner: false },
        sessionId: "sess-rev",
      },
    });

    const updated = await reviewerClient.enterprise.telemetry.updateVideoStatus({
      videoLogId: "vlog-1",
      status: "published",
    });
    expect(updated.status).toBe("published");

    await expect(
      reviewerClient.enterprise.licenses.setStatus({ userId: "emp-1", status: "revoked" }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN", code: ENTERPRISE_ERROR_CODES.ROLE_FORBIDDEN });
  });
});

describe("meDto enterprise systemRole and license", () => {
  it("populates systemRole and license summary from EmployeeLicense", async () => {
    const expiresAt = new Date("2027-01-15T00:00:00.000Z");
    const prisma = {
      user: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          email: "emp@org",
          name: "Employee",
          timezone: null,
          locale: null,
          botAvatarSet: null,
          composerModelPicker: true,
          streamReplies: true,
          notificationSounds: true,
          labs: [],
          signupSurvey: null,
        }),
      },
      space: { findUnique: vi.fn().mockResolvedValue({ organizationId: "org-1" }) },
      spaceMember: { findUnique: vi.fn().mockResolvedValue(null) },
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          systemRole: "EMPLOYEE",
          status: "ACTIVE",
          startsAt: null,
          expiresAt,
        }),
      },
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
      userModelRoleChoice: { findMany: vi.fn().mockResolvedValue([]) },
      userModelCredential: { findMany: vi.fn().mockResolvedValue([]) },
      spaceModelPreference: { findUnique: vi.fn().mockResolvedValue(null) },
      deploymentSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;

    const deps = makeDeps(prisma);
    const me = await meDto(deps, {
      userId: "emp-1",
      spaceId: "space-1",
      email: "emp@org",
      isDeploymentOwner: false,
    });

    expect(me.systemRole).toBe("employee");
    expect(me.license).toEqual({
      status: "active",
      expiresAt: expiresAt.toISOString(),
      valid: true,
    });
  });
});
