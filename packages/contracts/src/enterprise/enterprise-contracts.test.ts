import { describe, expect, it } from "vitest";
import {
  appContract,
  ChannelPlatformSchema,
  DepartmentKindSchema,
  ENTERPRISE_ERROR_CODES,
  EnterpriseRoleSchema,
  ErrorSeveritySchema,
  ErrorSourceSchema,
  LicenseStatusSchema,
  MeSchema,
  SystemRoleSchema,
  VideoProductionStatusSchema,
  VideoStatusSchema,
} from "../index.js";

const baseMe = {
  ticketBoardEnabled: false,
  userId: "user-1",
  email: "employee@example.test",
  name: "Employee",
  spaceId: "space-1",
  isDeploymentOwner: false,
  isAdmin: false,
  needsModel: false,
  defaultProvider: "openrouter",
  defaultModel: "anthropic/claude-sonnet-4",
  hostCredentialProvider: null,
  hostCredentialSource: null,
  computerHost: null,
  canChooseHostComputer: false,
  sandboxProvider: "fake",
  avatarStyle: "organic" as const,
  billingEnabled: false,
};

describe("enterprise shared enum schemas and error codes", () => {
  it("validates all 7 lowercase enterprise enums and rejects uppercase or unknown values", () => {
    expect(SystemRoleSchema).toBe(EnterpriseRoleSchema);
    expect(VideoProductionStatusSchema).toBe(VideoStatusSchema);

    const validCases: Array<
      [{ safeParse: (v: unknown) => { success: boolean } }, readonly string[]]
    > = [
      [SystemRoleSchema, ["super_admin", "dept_manager", "employee", "reviewer"]],
      [DepartmentKindSchema, ["youtube", "facebook", "tiktok", "general"]],
      [LicenseStatusSchema, ["active", "suspended", "expired", "revoked"]],
      [ChannelPlatformSchema, ["youtube", "facebook", "tiktok"]],
      [VideoStatusSchema, ["in_progress", "waiting_review", "completed", "published", "failed"]],
      [
        ErrorSourceSchema,
        ["employee_client", "api_gateway", "mcp_server", "bot_worker", "video_pipeline"],
      ],
      [ErrorSeveritySchema, ["warn", "error", "critical"]],
    ];

    for (const [schema, validValues] of validCases) {
      for (const value of validValues) {
        expect(schema.safeParse(value).success, `${value} should be valid`).toBe(true);
        expect(schema.safeParse(value.toUpperCase()).success, `${value} uppercase must fail`).toBe(
          false,
        );
      }
      expect(schema.safeParse("").success).toBe(false);
      expect(schema.safeParse("unknown_value").success).toBe(false);
    }
  });

  it("exposes reconciled ENTERPRISE_ERROR_CODES constants", () => {
    expect(ENTERPRISE_ERROR_CODES).toEqual({
      LICENSE_INVALID: "LICENSE_INVALID",
      LICENSE_EXPIRED: "LICENSE_EXPIRED",
      LICENSE_SUSPENDED: "LICENSE_SUSPENDED",
      LICENSE_REVOKED: "LICENSE_REVOKED",
      ROLE_FORBIDDEN: "ROLE_FORBIDDEN",
      ADMIN_REQUIRED: "ROLE_FORBIDDEN",
      RESTRICTED_FOR_EMPLOYEE: "ROLE_FORBIDDEN",
      DEVICE_LIMIT_EXCEEDED: "DEVICE_LIMIT_EXCEEDED",
      QUOTA_EXCEEDED: "429_QUOTA_EXCEEDED",
    });
  });
});

describe("MeSchema enterprise extensions", () => {
  it("keeps enterprise fields optional for backward compatibility while validating them strictly when present", () => {
    expect(MeSchema.safeParse(baseMe).success).toBe(true);

    expect(
      MeSchema.safeParse({
        ...baseMe,
        systemRole: "dept_manager",
        license: null,
      }).success,
    ).toBe(true);

    expect(
      MeSchema.safeParse({
        ...baseMe,
        systemRole: "employee",
        license: {
          status: "active",
          expiresAt: "2027-02-01T00:00:00.000Z",
          valid: true,
        },
      }).success,
    ).toBe(true);

    expect(
      MeSchema.safeParse({
        ...baseMe,
        systemRole: "EMPLOYEE",
      }).success,
    ).toBe(false);

    expect(
      MeSchema.safeParse({
        ...baseMe,
        systemRole: "employee",
        license: {
          status: "active",
          expiresAt: "2027-02-01T00:00:00",
          valid: true,
        },
      }).success,
    ).toBe(false);

    expect(
      MeSchema.safeParse({
        ...baseMe,
        systemRole: "employee",
        license: {
          status: "active",
          expiresAt: null,
        },
      }).success,
    ).toBe(false);
  });
});

describe("appContract.enterprise contracts and bounds", () => {
  it("validates enterprise.departments schemas including nullable spaceId and bot caps", () => {
    const createIn = appContract.enterprise.departments.create["~orpc"].inputSchema!;
    const listOut = appContract.enterprise.departments.list["~orpc"].outputSchema!;
    const grantIn = appContract.enterprise.departments.grantBot["~orpc"].inputSchema!;

    const parsed = createIn.parse({
      name: "YouTube Studio",
      kind: "youtube",
      spaceId: null,
      description: null,
      monthlyBudgetMicros: 0,
    });
    expect(parsed.maxBots).toBe(4);
    expect(createIn.safeParse({ name: "   ", kind: "youtube" }).success).toBe(false);
    expect(createIn.safeParse({ name: "YT", maxBots: 0 }).success).toBe(false);
    expect(createIn.safeParse({ name: "YT", maxBots: 21 }).success).toBe(false);
    expect(createIn.safeParse({ name: "YT", monthlyBudgetMicros: -1 }).success).toBe(false);

    expect(
      grantIn.safeParse({
        departmentId: "dept-1",
        botId: "bot-1",
        topicLabel: null,
      }).success,
    ).toBe(true);
    expect(grantIn.safeParse({ departmentId: "dept-1", topicLabel: "   " }).success).toBe(false);

    expect(
      listOut.safeParse([
        {
          id: "dept-1",
          organizationId: "org-1",
          spaceId: null,
          name: "YouTube Studio",
          kind: "youtube",
          description: null,
          maxBots: 4,
          monthlyBudgetMicros: null,
          isActive: true,
          memberCount: 2,
          channelCount: 1,
          botGrants: [
            {
              id: "grant-1",
              botId: "bot-1",
              topicLabel: null,
              hideSystemPrompt: true,
              allowAutomation: true,
              enabled: true,
            },
          ],
          createdAt: "2027-01-10T09:00:00.000Z",
        },
      ]).success,
    ).toBe(true);
  });

  it("validates enterprise.licenses bounds and heartbeat output with or without expiresAt", () => {
    const upsertIn = appContract.enterprise.licenses.upsert["~orpc"].inputSchema!;
    const setStatusIn = appContract.enterprise.licenses.setStatus["~orpc"].inputSchema!;
    const hbOut = appContract.enterprise.licenses.heartbeat["~orpc"].outputSchema!;

    expect(
      upsertIn.safeParse({
        userId: "user-1",
        systemRole: "reviewer",
        status: "active",
        expiresAt: "2027-03-01T00:00:00+07:00",
        maxDevices: 100,
      }).success,
    ).toBe(true);
    expect(upsertIn.safeParse({ userId: "user-1", maxDevices: 0 }).success).toBe(false);
    expect(upsertIn.safeParse({ userId: "user-1", maxDevices: 101 }).success).toBe(false);
    expect(upsertIn.safeParse({ userId: "user-1", expiresAt: "invalid" }).success).toBe(false);

    expect(
      setStatusIn.safeParse({
        userId: "user-1",
        status: "suspended",
        reason: "Policy hold",
        extendDays: 30,
      }).success,
    ).toBe(true);
    expect(
      setStatusIn.safeParse({ userId: "user-1", status: "suspended", extendDays: 0 }).success,
    ).toBe(false);

    expect(
      hbOut.safeParse({
        valid: true,
        status: "active",
        lastHeartbeatAt: "2027-01-10T09:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(
      hbOut.safeParse({
        valid: false,
        status: "expired",
        lastHeartbeatAt: "2027-01-10T09:00:00.000Z",
        expiresAt: null,
      }).success,
    ).toBe(true);
  });

  it("validates enterprise.channels nullable fields and assignment inputs", () => {
    const createIn = appContract.enterprise.channels.create["~orpc"].inputSchema!;
    const listOut = appContract.enterprise.channels.list["~orpc"].outputSchema!;
    const assignIn = appContract.enterprise.channels.assignEmployee["~orpc"].inputSchema!;

    expect(
      createIn.safeParse({
        departmentId: null,
        platform: "tiktok",
        name: "Short Clips",
        externalChannelId: null,
      }).success,
    ).toBe(true);
    expect(createIn.safeParse({ name: "   ", platform: "youtube" }).success).toBe(false);

    expect(
      listOut.safeParse([
        {
          id: "ch-1",
          organizationId: "org-1",
          departmentId: null,
          platform: "youtube",
          externalChannelId: null,
          name: "Studio Channel",
          handle: null,
          isActive: true,
          assignments: [],
          createdAt: "2027-01-10T09:00:00.000Z",
        },
      ]).success,
    ).toBe(true);

    expect(assignIn.safeParse({ channelId: "ch-1", userId: "" }).success).toBe(false);
  });

  it("enforces enterprise.telemetry bounds for reportVideo, syncOfflineBatch, reportError, and summary", () => {
    const reportVideoIn = appContract.enterprise.telemetry.reportVideo["~orpc"].inputSchema!;
    const syncIn = appContract.enterprise.telemetry.syncOfflineBatch["~orpc"].inputSchema!;
    const reportErrorIn = appContract.enterprise.telemetry.reportError["~orpc"].inputSchema!;
    const summaryIn = appContract.enterprise.telemetry.summary["~orpc"].inputSchema!;

    expect(
      reportVideoIn.safeParse({
        title: "Launch Video",
        genre: "Tech",
        durationSeconds: 1,
        tokensUsed: 1_000_000_000,
        estimatedCostUsd: 0,
      }).success,
    ).toBe(true);
    expect(
      reportVideoIn.safeParse({
        title: "Zero duration",
        genre: "Tech",
        durationSeconds: 0,
      }).success,
    ).toBe(false);
    expect(
      reportVideoIn.safeParse({
        title: "Too long",
        genre: "Tech",
        durationSeconds: 86_401,
      }).success,
    ).toBe(false);
    expect(
      reportVideoIn.safeParse({
        title: "Extreme tokens",
        genre: "Tech",
        durationSeconds: 60,
        tokensUsed: 1_000_000_001,
      }).success,
    ).toBe(false);

    expect(syncIn.safeParse({ videos: [], errors: [] }).success).toBe(false);
    const makeVideoItem = (index: number) => ({
      clientEventId: `vid-${index}`,
      title: `Video ${index}`,
      genre: "Tech",
      durationSeconds: 60,
    });
    const makeErrorItem = (index: number) => ({
      clientEventId: `err-${index}`,
      source: "employee_client" as const,
      message: `Error ${index}`,
    });
    expect(
      syncIn.safeParse({
        videos: Array.from({ length: 100 }, (_, i) => makeVideoItem(i)),
        errors: Array.from({ length: 50 }, (_, i) => makeErrorItem(i)),
      }).success,
    ).toBe(true);
    expect(
      syncIn.safeParse({
        videos: Array.from({ length: 80 }, (_, i) => makeVideoItem(i)),
        errors: Array.from({ length: 71 }, (_, i) => makeErrorItem(i)),
      }).success,
    ).toBe(false);
    expect(
      syncIn.safeParse({
        videos: Array.from({ length: 101 }, (_, i) => makeVideoItem(i)),
        errors: [],
      }).success,
    ).toBe(false);
    expect(
      syncIn.safeParse({
        videos: [{ ...makeVideoItem(1), clientEventId: "   " }],
        errors: [],
      }).success,
    ).toBe(false);

    expect(
      reportErrorIn.safeParse({
        source: "video_pipeline",
        message: "x".repeat(4_000),
      }).success,
    ).toBe(true);
    expect(
      reportErrorIn.safeParse({
        source: "video_pipeline",
        message: "x".repeat(4_001),
      }).success,
    ).toBe(false);
    expect(
      reportErrorIn.safeParse({
        source: "video_pipeline",
        message: "   ",
      }).success,
    ).toBe(false);

    expect(summaryIn.safeParse({ dateUtc: "2027-01-10" }).success).toBe(true);
    expect(summaryIn.safeParse({ dateUtc: "2027/01/10" }).success).toBe(false);
  });
});
