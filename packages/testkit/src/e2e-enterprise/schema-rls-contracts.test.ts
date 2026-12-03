import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import * as contracts from "@rakazo/contracts";
import { appContract, MeSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { createDb, ROW_SECURITY_MODELS } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildContentChannelPayload,
  buildDepartmentPayload,
  buildInvalidDepartmentPayloads,
  buildInvalidEmployeeLicensePayloads,
  buildInvalidSyncOfflineBatchPayloads,
  buildInvalidSystemErrorLogPayloads,
  buildInvalidVideoProductionLogPayloads,
  buildSyncOfflineBatchPayload,
  buildSystemErrorLogPayload,
  buildVideoProductionLogPayload,
  INVALID_ENUM_LITERALS,
} from "./enterprise-fixtures.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

const ENTERPRISE_MODELS = [
  "Department",
  "DepartmentMember",
  "DepartmentBotGrant",
  "EmployeeLicense",
  "ContentChannel",
  "ChannelAssignment",
  "VideoProductionLog",
  "SystemErrorLog",
] as const;

const ENTERPRISE_TABLES = [
  "departments",
  "department_members",
  "department_bot_grants",
  "employee_licenses",
  "content_channels",
  "channel_assignments",
  "video_production_logs",
  "system_error_logs",
] as const;

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(REPO_ROOT, relativePath), "utf8");
}

function getNestedRecord(
  root: unknown,
  segments: readonly string[],
): Record<string, unknown> | null {
  let current: unknown = root;
  for (const seg of segments) {
    if (typeof current !== "object" || current === null || !(seg in current)) {
      return null;
    }
    current = (current as Record<string, unknown>)[seg];
  }
  return typeof current === "object" && current !== null
    ? (current as Record<string, unknown>)
    : null;
}

type SafeParseSchema = {
  safeParse: (value: unknown) => { success: boolean; data?: unknown };
};
type ContractProc = {
  "~orpc": { inputSchema?: SafeParseSchema; outputSchema?: SafeParseSchema };
};

function requireEnterpriseProc(subgroup: string, procName: string): ContractProc {
  const proc = getNestedRecord(appContract, ["enterprise", subgroup, procName]);
  expect(
    proc && "~orpc" in proc,
    `Missing oRPC contract procedure appContract.enterprise.${subgroup}.${procName}`,
  ).toBe(true);
  return proc as unknown as ContractProc;
}

describe("F1 & F2 Prisma schema, migration, RLS registration, and fail-closed startup", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("E2E-T1-F1-01: enterprise migration sorts after 20270105140000, is non-deferred, and enables RLS on all 8 tables", () => {
    const migrationsDir = path.join(REPO_ROOT, "packages/db/prisma/migrations");
    const entries = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("._"))
      .map((entry) => entry.name)
      .sort();

    const prev = "20270105140000_lease_change_signals";
    const target = "20270106000000_enterprise_youtube_workspace";
    expect(entries).toContain(prev);
    expect(entries).toContain(target);
    expect(entries.indexOf(target)).toBeGreaterThan(entries.indexOf(prev));

    const sql = readRepoFile(`packages/db/prisma/migrations/${target}/migration.sql`);
    expect(sql.trimStart().startsWith("-- deferred")).toBe(false);

    for (const table of ENTERPRISE_TABLES) {
      expect(sql).toMatch(new RegExp(`CREATE TABLE "${table}"`));
      expect(sql).toMatch(new RegExp(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`));
      expect(sql).toMatch(
        new RegExp(`CREATE POLICY "${table}_system" ON "${table}"[\\s\\S]*?app_rls_bypass\\(\\)`),
      );
    }
  });

  it("E2E-T1-F1-05: enterprise models in schema.prisma have zero scalar lease/claim/attempt/fence/lockedAt columns", () => {
    const schema = readRepoFile("packages/db/prisma/schema.prisma");
    const modelNames = new Set([...schema.matchAll(/^model (\w+)/gm)].map((match) => match[1]));
    const forbidden = /(?<!re)lease|claim|attempt|fence|lockedAt/i;

    for (const modelName of ENTERPRISE_MODELS) {
      const match = schema.match(new RegExp(`^model ${modelName} \\{\\n([\\s\\S]*?)^\\}`, "m"));
      expect(match, `Missing Prisma model ${modelName}`).toBeTruthy();
      const body = match![1]!;
      for (const line of body.split("\n")) {
        const field = line.match(/^\s+(\w+)\s+(\w+)/);
        if (!field || modelNames.has(field[2])) continue;
        expect(forbidden.test(field[1]!), `${modelName}.${field[1]}`).toBe(false);
      }
    }
  });

  it("E2E-T1-F2-01: createDb composes withTextSanitization(withRowLevelSecurity(withContentEncryption(...)))", () => {
    const clientSource = readRepoFile("packages/db/src/database/client.ts");
    expect(clientSource).toMatch(
      /const prisma\s*=\s*withTextSanitization\s*\(\s*withRowLevelSecurity\s*\(\s*withContentEncryption\s*\(\s*client\s*,/m,
    );
  });

  it("E2E-T1-F2-04: all 8 enterprise models are registered in ROW_SECURITY_MODELS", () => {
    for (const modelName of ENTERPRISE_MODELS) {
      expect(
        ROW_SECURITY_MODELS.has(modelName),
        `Missing ${modelName} in ROW_SECURITY_MODELS`,
      ).toBe(true);
    }
  });

  it("E2E-T1-F2-05: secret-holder-columns.json covers all schema *cipher* columns and ContentChannel links Secret", () => {
    const schema = readRepoFile("packages/db/prisma/schema.prisma");
    const cipherColumns: string[] = [];
    for (const [, model, body] of schema.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)) {
      if (!body) continue;
      const table = body.match(/@@map\("(\w+)"\)/)?.[1] ?? model;
      for (const line of body.split("\n")) {
        const field = line.match(/^\s+(\w+)\s+\w/);
        if (!field || !/cipher/i.test(field[1]!)) continue;
        const column = line.match(/@map\("(\w+)"\)/)?.[1] ?? field[1]!;
        cipherColumns.push(`${table}.${column}`);
      }
    }
    cipherColumns.sort();

    const lists = JSON.parse(
      readRepoFile("packages/adapters/src/secrets/secret-holder-columns.json"),
    ) as { checked: string[]; neverRemote: string[] };
    expect(cipherColumns).toEqual([...lists.checked, ...lists.neverRemote].sort());

    const channelBlock = schema.match(/^model ContentChannel \{\n([\s\S]*?)^\}/m);
    expect(channelBlock?.[1]).toMatch(/credentialSecret\s+Secret\?/);
  });

  it("E2E-T2-F2-06: createDb fails closed synchronously on invalid CONTENT_ENCRYPTION or unconfigured non-local MASTER_KEY_PROVIDER", () => {
    vi.stubEnv("CONTENT_ENCRYPTION", "invalid");
    expect(() => createDb("postgres://rakazo_app:test@127.0.0.1:5432/rakazo")).toThrow();

    vi.stubEnv("CONTENT_ENCRYPTION", "on");
    vi.stubEnv("MASTER_KEY_PROVIDER", "aws-kms");
    expect(() => createDb("postgres://rakazo_app:test@127.0.0.1:5432/rakazo")).toThrow(
      /MASTER_KEY_PROVIDER/,
    );
  });
});

describe("F3 shared @rakazo/contracts, MeSchema, and ClientError RPC translation", () => {
  const baseMePayload = {
    ticketBoardEnabled: false,
    userId: "user-123",
    email: "employee@example.test",
    name: "Studio Employee",
    spaceId: "space-123",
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

  it("E2E-T1-F3-01 & E2E-T2-F3-01: MeSchema preserves systemRole & license validity and rejects malformed values", () => {
    const validParsed = MeSchema.safeParse({
      ...baseMePayload,
      systemRole: "employee",
      license: {
        status: "active",
        expiresAt: "2027-02-01T00:00:00.000Z",
        valid: true,
      },
    });
    expect(validParsed.success).toBe(true);
    if (validParsed.success) {
      const parsedRecord = validParsed.data as Record<string, unknown>;
      expect(parsedRecord.systemRole).toBe("employee");
      expect(parsedRecord.license).toEqual({
        status: "active",
        expiresAt: "2027-02-01T00:00:00.000Z",
        valid: true,
      });
    }

    const invalidRoleParsed = MeSchema.safeParse({
      ...baseMePayload,
      systemRole: "unknown_role",
      license: { status: "active", expiresAt: null, valid: true },
    });
    expect(invalidRoleParsed.success).toBe(false);

    const missingLicenseValidParsed = MeSchema.safeParse({
      ...baseMePayload,
      systemRole: "employee",
      license: { status: "active", expiresAt: "not-a-date" },
    });
    expect(missingLicenseValidParsed.success).toBe(false);
  });

  it("[E2E-T1-F3-02] appContract.enterprise.departments exposes all CRUD/member/bot-grant procedures and validates schemas", () => {
    for (const procName of [
      "list",
      "create",
      "update",
      "remove",
      "setMember",
      "removeMember",
      "grantBot",
      "revokeBot",
    ] as const) {
      requireEnterpriseProc("departments", procName);
    }

    const createProc = requireEnterpriseProc("departments", "create");
    const grantBotProc = requireEnterpriseProc("departments", "grantBot");
    const listProc = requireEnterpriseProc("departments", "list");

    const deptPayload = buildDepartmentPayload("youtube");
    const validCreateInput = {
      ...deptPayload,
      monthlyBudgetMicros:
        deptPayload.monthlyBudgetMicros === null ? null : Number(deptPayload.monthlyBudgetMicros),
    };
    const invalidDept = buildInvalidDepartmentPayloads();

    expect(createProc["~orpc"].inputSchema).toBeDefined();
    expect(createProc["~orpc"].inputSchema?.safeParse(validCreateInput).success).toBe(true);
    expect(createProc["~orpc"].inputSchema?.safeParse(invalidDept.blankName).success).toBe(false);
    expect(createProc["~orpc"].inputSchema?.safeParse(invalidDept.zeroMaxBots).success).toBe(false);

    expect(grantBotProc["~orpc"].inputSchema).toBeDefined();
    expect(
      grantBotProc["~orpc"].inputSchema?.safeParse({
        departmentId: "dept-1",
        botId: "bot-1",
        topicLabel: "Script",
      }).success,
    ).toBe(true);
    expect(
      grantBotProc["~orpc"].inputSchema?.safeParse({
        departmentId: "dept-1",
        topicLabel: "Script",
      }).success,
    ).toBe(false);

    expect(listProc["~orpc"].outputSchema).toBeDefined();
    expect(
      listProc["~orpc"].outputSchema?.safeParse([
        {
          id: "dept-1",
          organizationId: "org-1",
          spaceId: "space-1",
          name: deptPayload.name,
          kind: deptPayload.kind,
          description: null,
          maxBots: deptPayload.maxBots,
          monthlyBudgetMicros: validCreateInput.monthlyBudgetMicros,
          isActive: true,
          memberCount: 0,
          channelCount: 0,
          botGrants: [],
          createdAt: "2027-01-10T09:00:00.000Z",
        },
      ]).success,
    ).toBe(true);
    expect(listProc["~orpc"].outputSchema?.safeParse([{ id: 123 }]).success).toBe(false);
  });

  it("[E2E-T1-F3-03] appContract.enterprise.licenses exposes list/upsert/setStatus/heartbeat procedures and validates schemas", () => {
    for (const procName of ["list", "upsert", "setStatus", "heartbeat"] as const) {
      requireEnterpriseProc("licenses", procName);
    }

    const upsertProc = requireEnterpriseProc("licenses", "upsert");
    const heartbeatProc = requireEnterpriseProc("licenses", "heartbeat");
    const invalidLic = buildInvalidEmployeeLicensePayloads();

    expect(upsertProc["~orpc"].inputSchema).toBeDefined();
    expect(
      upsertProc["~orpc"].inputSchema?.safeParse({
        userId: "user-1",
        systemRole: "employee",
        status: "active",
        maxDevices: 2,
      }).success,
    ).toBe(true);
    expect(
      upsertProc["~orpc"].inputSchema?.safeParse({
        userId: "user-1",
        systemRole: "employee",
        ...invalidLic.zeroMaxDevices,
      }).success,
    ).toBe(false);
    expect(
      upsertProc["~orpc"].inputSchema?.safeParse({
        userId: "user-1",
        ...invalidLic.invalidRole,
      }).success,
    ).toBe(false);
    expect(
      upsertProc["~orpc"].inputSchema?.safeParse({
        userId: "user-1",
        systemRole: "employee",
        ...invalidLic.invalidStatus,
      }).success,
    ).toBe(false);

    expect(heartbeatProc["~orpc"].inputSchema).toBeDefined();
    expect(heartbeatProc["~orpc"].inputSchema?.safeParse({ clientVersion: "1.0.0" }).success).toBe(
      true,
    );
    expect(heartbeatProc["~orpc"].outputSchema).toBeDefined();
    expect(
      heartbeatProc["~orpc"].outputSchema?.safeParse({
        valid: true,
        status: "active",
        lastHeartbeatAt: "2027-01-10T09:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(
      heartbeatProc["~orpc"].outputSchema?.safeParse({
        valid: true,
        status: "UNKNOWN_STATUS",
        lastHeartbeatAt: "2027-01-10T09:00:00.000Z",
      }).success,
    ).toBe(false);
  });

  it("[E2E-T1-F3-04] appContract.enterprise.channels exposes CRUD/assignment procedures and validates schemas", () => {
    for (const procName of [
      "list",
      "create",
      "update",
      "assignEmployee",
      "unassignEmployee",
    ] as const) {
      requireEnterpriseProc("channels", procName);
    }

    const createProc = requireEnterpriseProc("channels", "create");
    const assignProc = requireEnterpriseProc("channels", "assignEmployee");
    const listProc = requireEnterpriseProc("channels", "list");
    const channelPayload = buildContentChannelPayload("youtube");

    expect(createProc["~orpc"].inputSchema).toBeDefined();
    expect(
      createProc["~orpc"].inputSchema?.safeParse({
        ...channelPayload,
        departmentId: "dept-1",
      }).success,
    ).toBe(true);
    expect(
      createProc["~orpc"].inputSchema?.safeParse({
        ...channelPayload,
        platform: "vimeo",
      }).success,
    ).toBe(false);

    expect(assignProc["~orpc"].inputSchema).toBeDefined();
    expect(
      assignProc["~orpc"].inputSchema?.safeParse({
        channelId: "ch-1",
        userId: "user-1",
        canPublish: true,
      }).success,
    ).toBe(true);
    expect(
      assignProc["~orpc"].inputSchema?.safeParse({
        channelId: "",
        userId: "user-1",
      }).success,
    ).toBe(false);

    expect(listProc["~orpc"].outputSchema).toBeDefined();
    expect(
      listProc["~orpc"].outputSchema?.safeParse([
        {
          id: "ch-1",
          organizationId: "org-1",
          departmentId: "dept-1",
          ...channelPayload,
          assignments: [],
          createdAt: "2027-01-10T09:00:00.000Z",
        },
      ]).success,
    ).toBe(true);
    expect(
      listProc["~orpc"].outputSchema?.safeParse([{ id: "ch-1", platform: "vimeo" }]).success,
    ).toBe(false);
  });

  it("[E2E-T1-F3-05] appContract.enterprise.telemetry exposes video/error/sync/summary procedures and validates schemas", () => {
    for (const procName of [
      "reportVideo",
      "syncOfflineBatch",
      "summary",
      "listVideos",
      "listErrors",
      "reportError",
    ] as const) {
      requireEnterpriseProc("telemetry", procName);
    }

    const reportVideoProc = requireEnterpriseProc("telemetry", "reportVideo");
    const syncOfflineBatchProc = requireEnterpriseProc("telemetry", "syncOfflineBatch");
    const reportErrorProc = requireEnterpriseProc("telemetry", "reportError");
    const summaryProc = requireEnterpriseProc("telemetry", "summary");
    const listVideosProc = requireEnterpriseProc("telemetry", "listVideos");
    const listErrorsProc = requireEnterpriseProc("telemetry", "listErrors");

    const validVideo = buildVideoProductionLogPayload();
    const invalidVideos = buildInvalidVideoProductionLogPayloads();
    expect(reportVideoProc["~orpc"].inputSchema).toBeDefined();
    expect(reportVideoProc["~orpc"].inputSchema?.safeParse(validVideo).success).toBe(true);
    expect(reportVideoProc["~orpc"].inputSchema?.safeParse(invalidVideos.blankTitle).success).toBe(
      false,
    );
    expect(
      reportVideoProc["~orpc"].inputSchema?.safeParse(invalidVideos.negativeDuration).success,
    ).toBe(false);
    expect(
      reportVideoProc["~orpc"].inputSchema?.safeParse(invalidVideos.negativeTokens).success,
    ).toBe(false);
    expect(
      reportVideoProc["~orpc"].inputSchema?.safeParse(invalidVideos.negativeCost).success,
    ).toBe(false);
    expect(
      reportVideoProc["~orpc"].inputSchema?.safeParse(invalidVideos.invalidStatus).success,
    ).toBe(false);

    const validBatch = buildSyncOfflineBatchPayload();
    const invalidBatch = buildInvalidSyncOfflineBatchPayloads();
    expect(syncOfflineBatchProc["~orpc"].inputSchema).toBeDefined();
    expect(syncOfflineBatchProc["~orpc"].inputSchema?.safeParse(validBatch).success).toBe(true);
    expect(
      syncOfflineBatchProc["~orpc"].inputSchema?.safeParse(invalidBatch.missingClientEventId)
        .success,
    ).toBe(false);
    expect(
      syncOfflineBatchProc["~orpc"].inputSchema?.safeParse(invalidBatch.invalidErrorSource).success,
    ).toBe(false);
    expect(
      syncOfflineBatchProc["~orpc"].inputSchema?.safeParse(invalidBatch.oversizedBatch).success,
    ).toBe(false);

    const validError = buildSystemErrorLogPayload();
    const invalidErrors = buildInvalidSystemErrorLogPayloads();
    expect(reportErrorProc["~orpc"].inputSchema).toBeDefined();
    expect(reportErrorProc["~orpc"].inputSchema?.safeParse(validError).success).toBe(true);
    expect(
      reportErrorProc["~orpc"].inputSchema?.safeParse(invalidErrors.invalidSource).success,
    ).toBe(false);
    expect(
      reportErrorProc["~orpc"].inputSchema?.safeParse(invalidErrors.invalidSeverity).success,
    ).toBe(false);
    expect(
      reportErrorProc["~orpc"].inputSchema?.safeParse(invalidErrors.oversizedMessage).success,
    ).toBe(false);

    expect(summaryProc["~orpc"].outputSchema).toBeDefined();
    expect(summaryProc["~orpc"].outputSchema?.safeParse(null).success).toBe(false);

    expect(listVideosProc["~orpc"].outputSchema).toBeDefined();
    expect(listVideosProc["~orpc"].outputSchema?.safeParse([{ id: 123 }]).success).toBe(false);

    expect(listErrorsProc["~orpc"].outputSchema).toBeDefined();
    expect(listErrorsProc["~orpc"].outputSchema?.safeParse([{ id: 123 }]).success).toBe(false);
  });

  it("E2E-T2-F3-04: enterprise role, license status, and domain schemas reject uppercase/unknown literals", () => {
    expect(contracts.EnterpriseRoleSchema.safeParse("employee").success).toBe(true);
    for (const badRole of INVALID_ENUM_LITERALS.systemRoles) {
      expect(contracts.EnterpriseRoleSchema.safeParse(badRole).success, badRole).toBe(false);
    }

    expect(contracts.LicenseStatusSchema.safeParse("active").success).toBe(true);
    for (const badStatus of INVALID_ENUM_LITERALS.licenseStatuses) {
      expect(contracts.LicenseStatusSchema.safeParse(badStatus).success, badStatus).toBe(false);
    }

    const contractExports = contracts as Record<string, unknown>;
    const schemaChecks: Array<[string, readonly string[]]> = [
      ["DepartmentKindSchema", INVALID_ENUM_LITERALS.departmentKinds],
      ["ChannelPlatformSchema", INVALID_ENUM_LITERALS.channelPlatforms],
      ["VideoStatusSchema", INVALID_ENUM_LITERALS.videoStatuses],
      ["ErrorSourceSchema", INVALID_ENUM_LITERALS.errorSources],
      ["ErrorSeveritySchema", INVALID_ENUM_LITERALS.errorSeverities],
    ];
    for (const [schemaName, invalidValues] of schemaChecks) {
      const candidate = contractExports[schemaName] as
        | { safeParse?: (v: unknown) => { success: boolean } }
        | undefined;
      expect(
        candidate && typeof candidate.safeParse === "function",
        `Expected ${schemaName} exported from @rakazo/contracts`,
      ).toBe(true);
      for (const bad of invalidValues) {
        expect(candidate!.safeParse!(bad).success, `${schemaName}:${bad}`).toBe(false);
      }
    }

    // Also validate existing enterprise input/output contracts against boundary/invalid payloads.
    expect(
      contracts.PresenceHeartbeatInputSchema.safeParse({ deviceId: "", appVersion: "1.0.0" })
        .success,
    ).toBe(false);
    expect(
      contracts.PresenceHeartbeatInputSchema.safeParse({ deviceId: "dev-1", appVersion: "1.0.0" })
        .success,
    ).toBe(true);

    const invalidDept = buildInvalidDepartmentPayloads();
    const invalidLic = buildInvalidEmployeeLicensePayloads();
    expect(
      contracts.AdminCreateEmployeeInputSchema.safeParse({
        name: "Employee",
        email: "employee@example.test",
        password: "test-password-123",
        role: invalidLic.invalidRole.systemRole,
        maxDevices: invalidLic.zeroMaxDevices.maxDevices,
      }).success,
    ).toBe(false);
    expect(
      contracts.AdminToggleLicenseInputSchema.safeParse({
        userId: "user-1",
        status: invalidLic.invalidStatus.status,
      }).success,
    ).toBe(false);

    // Ensure fixture builders stay aligned with invalid negative/empty domain boundaries.
    const invalidVideos = buildInvalidVideoProductionLogPayloads();
    const invalidErrors = buildInvalidSystemErrorLogPayloads();
    const invalidBatch = buildInvalidSyncOfflineBatchPayloads();
    expect(invalidDept.invalidKind.kind).toBe("instagram");
    expect(invalidVideos.invalidStatus.status).toBe("archived");
    expect(invalidErrors.invalidSource.source).toBe("browser");
    expect(invalidBatch.oversizedBatch.videos.length).toBeGreaterThan(100);
  });

  it("E2E-T2-F3-05: ClientError and handleRpcError preserve exact license/role codes and 403 status without 500 masking", () => {
    const expectedCodes = [
      "LICENSE_INVALID",
      "LICENSE_EXPIRED",
      "LICENSE_SUSPENDED",
      "LICENSE_REVOKED",
      "ROLE_FORBIDDEN",
    ] as const;

    for (const code of expectedCodes) {
      const err = new ClientError("FORBIDDEN", `Refused: ${code}`, code);
      expect(err.kind).toBe("FORBIDDEN");
      expect(err.code).toBe(code);
    }

    const rpcErrorsSource = readRepoFile("apps/api/src/rpc-errors.ts");
    const statusSource = readRepoFile("apps/api/src/client-error-status.ts");
    expect(rpcErrorsSource).toMatch(
      /if\s*\(\s*error instanceof ClientError\s*\)\s*\{[\s\S]*?new ORPCError\(error\.code,\s*\{[\s\S]*?status:\s*clientErrorStatus\(error\.kind\)/m,
    );
    expect(statusSource).toMatch(/FORBIDDEN:\s*403/);
    expect(statusSource).toMatch(/UNAUTHORIZED:\s*401/);
    expect(statusSource).toMatch(/BAD_REQUEST:\s*400/);
    expect(statusSource).toMatch(/NOT_FOUND:\s*404/);
    expect(statusSource).toMatch(/CONFLICT:\s*409/);
    expect(statusSource).toMatch(/TOO_MANY_REQUESTS:\s*429/);
  });
});
