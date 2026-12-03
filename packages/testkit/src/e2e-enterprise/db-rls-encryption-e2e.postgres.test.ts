import { randomUUID } from "node:crypto";
import {
  ContentDecryptionError,
  createDb,
  createDepartment,
  createSystemErrorLog,
  createVideoProductionLog,
  drainUnscopedDatabaseAccess,
  getVideoTelemetrySummary,
  grantBotToDepartment,
  JsonColumnMismatchError,
  JsonObject,
  listVideoProductionLogs,
  provisionRuntimeRole,
  ROW_SECURITY_MODELS,
  readJsonColumn,
  recordLicenseHeartbeat,
  reportJsonColumnOnce,
  runAsSystem,
  runAsTenant,
  setDepartmentMember,
  syncOfflineVideoLogsBatch,
  upsertEmployeeLicense,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildContentChannelPayload,
  buildDepartmentPayload,
  buildEmployeeLicensePayload,
  buildSystemErrorLogPayload,
  buildVideoProductionLogPayload,
  CANARY_SECRET_KEY,
  ENTERPRISE_ENUMS,
} from "./enterprise-fixtures.js";

const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const hasDatabase = process.env.VERIFY_DATABASE === "1" && Boolean(runtimeUrl);
const hasTwoRoles = hasDatabase && Boolean(migrationUrl) && runtimeUrl !== migrationUrl;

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

function pgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (typeof record.code === "string" && /^[0-9A-Z]{5}$/.test(record.code)) {
      return record.code;
    }
    if (typeof record.originalCode === "string" && /^[0-9A-Z]{5}$/.test(record.originalCode)) {
      return record.originalCode;
    }
    current = record.cause ?? record.driverAdapterError ?? record.meta;
  }
  const message = error instanceof Error ? error.message : String(error);
  const match = message.match(/\b(23514|23505|23503|22P02|42501)\b/);
  return match?.[1];
}

function flipLastBase64Char(ciphertext: string): string {
  const last = ciphertext.at(-1) ?? "A";
  const replacement = last === "A" ? "B" : "A";
  return `${ciphertext.slice(0, -1)}${replacement}`;
}

describe.skipIf(!hasDatabase)(
  "F1 & F2 PostgreSQL schema constraints, encryption, and readJsonColumn",
  () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const orgId = `ent-db-org-${suffix}`;
    const spaceId = `ent-db-space-${suffix}`;
    const user1Id = `ent-db-u1-${suffix}`;
    const user2Id = `ent-db-u2-${suffix}`;
    const botId = `ent-db-bot-${suffix}`;
    const secretId = `ent-db-secret-${suffix}`;

    let owner: ReturnType<typeof createDb>;
    let appDb: ReturnType<typeof createDb>;

    beforeAll(async () => {
      const ownerConn = migrationUrl ?? runtimeUrl!;
      owner = createDb(ownerConn, { encryptContent: true });
      appDb = createDb(runtimeUrl!, { encryptContent: true });

      await runAsSystem("seed db-rls-encryption test org", async () => {
        const p = owner.prisma;
        await p.organization.create({
          data: { id: orgId, name: "DB Test Org", slug: orgId, createdAt: new Date() },
        });
        for (const [id, name] of [
          [user1Id, "User One"],
          [user2Id, "User Two"],
        ] as const) {
          await p.user.create({
            data: { id, name, email: `${id}@example.test`, emailVerified: true },
          });
        }
        await p.space.create({
          data: { id: spaceId, organizationId: orgId, name: "Studio Space" },
        });
        await p.bot.create({
          data: { id: botId, spaceId, userId: user1Id, name: "DB Test Bot", color: "#112233" },
        });
        await p.secret.create({
          data: {
            id: secretId,
            organizationId: orgId,
            spaceId,
            userId: user1Id,
            kind: "channel-oauth",
            ciphertext: CANARY_SECRET_KEY,
          },
        });
      });
    });

    afterAll(async () => {
      if (owner) {
        await runAsSystem("cleanup db-rls-encryption test org", async () => {
          await owner.prisma.organization.deleteMany({ where: { id: orgId } });
          await owner.prisma.user.deleteMany({ where: { id: { in: [user1Id, user2Id] } } });
        });
      }
      for (const handle of [owner, appDb]) {
        if (!handle) continue;
        await handle.prisma.$disconnect();
        await handle.pool.end();
      }
      drainUnscopedDatabaseAccess();
    });

    it("E2E-T1-F1-02: valid domain literals are accepted across all 7 enterprise domains", async () => {
      await runAsSystem("E2E-T1-F1-02", async () => {
        const p = owner.prisma;
        const spaceIds: string[] = [];
        for (const kind of ENTERPRISE_ENUMS.departmentKinds) {
          const sId = `space-kind-${kind}-${suffix}`;
          spaceIds.push(sId);
          await p.space.create({ data: { id: sId, organizationId: orgId, name: `Space ${kind}` } });
          const dept = await p.department.create({
            data: {
              organizationId: orgId,
              spaceId: sId,
              name: `Dept ${kind}`,
              kind: kind.toUpperCase() as "YOUTUBE" | "FACEBOOK" | "TIKTOK" | "GENERAL",
              maxBots: 4,
            },
          });
          expect(dept.kind).toBe(kind.toUpperCase());
        }

        const roleDeptId = `dept-roles-${suffix}`;
        await p.department.create({
          data: { id: roleDeptId, organizationId: orgId, name: "Roles Dept", kind: "GENERAL" },
        });

        const roleUserIds: string[] = [];
        for (const [idx, role] of ENTERPRISE_ENUMS.systemRoles.entries()) {
          const uId = `role-user-${idx}-${suffix}`;
          roleUserIds.push(uId);
          await p.user.create({
            data: { id: uId, name: role, email: `${uId}@example.test`, emailVerified: true },
          });
          const upperRole = role.toUpperCase() as
            | "SUPER_ADMIN"
            | "DEPT_MANAGER"
            | "EMPLOYEE"
            | "REVIEWER";
          const upperStatus = ENTERPRISE_ENUMS.licenseStatuses[idx]!.toUpperCase() as
            | "ACTIVE"
            | "SUSPENDED"
            | "EXPIRED"
            | "REVOKED";
          const member = await p.departmentMember.create({
            data: { departmentId: roleDeptId, userId: uId, role: upperRole },
          });
          expect(member.role).toBe(upperRole);
          const license = await p.employeeLicense.create({
            data: {
              organizationId: orgId,
              userId: uId,
              systemRole: upperRole,
              status: upperStatus,
            },
          });
          expect(license.status).toBe(upperStatus);
        }

        for (const platform of ENTERPRISE_ENUMS.channelPlatforms) {
          const upperPlat = platform.toUpperCase() as "YOUTUBE" | "FACEBOOK" | "TIKTOK";
          const ch = await p.contentChannel.create({
            data: {
              organizationId: orgId,
              departmentId: roleDeptId,
              platform: upperPlat,
              name: `Channel ${platform}`,
              externalChannelId: `ext-${platform}-${suffix}`,
            },
          });
          expect(ch.platform).toBe(upperPlat);
        }

        for (const vStatus of ENTERPRISE_ENUMS.videoStatuses) {
          const upperVideo = vStatus.toUpperCase() as
            | "IN_PROGRESS"
            | "WAITING_REVIEW"
            | "COMPLETED"
            | "PUBLISHED"
            | "FAILED";
          const vlog = await p.videoProductionLog.create({
            data: {
              organizationId: orgId,
              departmentId: roleDeptId,
              userId: user1Id,
              title: `Video ${vStatus}`,
              genre: "Tech",
              durationSeconds: 120,
              status: upperVideo,
            },
          });
          expect(vlog.status).toBe(upperVideo);
        }

        for (const [idx, source] of ENTERPRISE_ENUMS.errorSources.entries()) {
          const upperSource = source.toUpperCase() as
            | "EMPLOYEE_CLIENT"
            | "API_GATEWAY"
            | "MCP_SERVER"
            | "BOT_WORKER"
            | "VIDEO_PIPELINE";
          const upperSev = ENTERPRISE_ENUMS.errorSeverities[
            idx % ENTERPRISE_ENUMS.errorSeverities.length
          ]!.toUpperCase() as "WARN" | "ERROR" | "CRITICAL";
          const elog = await p.systemErrorLog.create({
            data: {
              organizationId: orgId,
              userId: user1Id,
              source: upperSource,
              severity: upperSev,
              message: `Error from ${source}`,
            },
          });
          expect(elog.source).toBe(upperSource);
          expect(elog.severity).toBe(upperSev);
        }

        await p.user.deleteMany({ where: { id: { in: roleUserIds } } });
        await p.space.deleteMany({ where: { id: { in: spaceIds } } });
      });
    });

    it("E2E-T1-F1-03: foreign-key linkage across Organization, Space, User, Bot, and Secret resolves cleanly", async () => {
      await runAsSystem("E2E-T1-F1-03", async () => {
        const p = owner.prisma;
        const linkSpaceId = `link-space-${suffix}`;
        await p.space.create({
          data: { id: linkSpaceId, organizationId: orgId, name: "Link Space" },
        });
        const deptPayload = buildDepartmentPayload("youtube");
        const dept = await createDepartment(p, {
          organizationId: orgId,
          spaceId: linkSpaceId,
          name: deptPayload.name,
          kind: "YOUTUBE",
          maxBots: deptPayload.maxBots,
        });
        await setDepartmentMember(p, {
          organizationId: orgId,
          departmentId: dept.id,
          userId: user1Id,
          role: "EMPLOYEE",
        });
        await grantBotToDepartment(p, {
          organizationId: orgId,
          departmentId: dept.id,
          botId,
          topicLabel: "Script",
        });
        const channelPayload = buildContentChannelPayload("youtube", {
          externalChannelId: `UC-LINK-${suffix}`,
        });
        const channel = await p.contentChannel.create({
          data: {
            organizationId: orgId,
            departmentId: dept.id,
            platform: "YOUTUBE",
            name: channelPayload.name,
            externalChannelId: channelPayload.externalChannelId,
            credentialSecretId: secretId,
          },
          include: { credentialSecret: true, department: { include: { space: true } } },
        });
        expect(channel.credentialSecret?.id).toBe(secretId);
        expect(channel.department?.space?.id).toBe(linkSpaceId);

        const loaded = await p.department.findUniqueOrThrow({
          where: { id: dept.id },
          include: { members: true, botGrants: true, channels: true, space: true },
        });
        expect(loaded.space?.id).toBe(linkSpaceId);
        expect(loaded.members).toHaveLength(1);
        expect(loaded.botGrants).toHaveLength(1);
        expect(loaded.channels).toHaveLength(1);
      });
    });

    it("E2E-T1-F1-04 & E2E-T2-F1-05: uniqueness constraints enforce 1-to-1 Space and per-user clientEventId dedup", async () => {
      await runAsSystem("E2E-T1-F1-04 & E2E-T2-F1-05", async () => {
        const p = owner.prisma;
        const uniqueSpaceId = `uniq-space-${suffix}`;
        await p.space.create({
          data: { id: uniqueSpaceId, organizationId: orgId, name: "Unique Space" },
        });
        await p.department.create({
          data: { organizationId: orgId, spaceId: uniqueSpaceId, name: "Dept 1", kind: "YOUTUBE" },
        });
        await expect(
          p.department.create({
            data: {
              organizationId: orgId,
              spaceId: uniqueSpaceId,
              name: "Dept 2",
              kind: "YOUTUBE",
            },
          }),
        ).rejects.toSatisfy(
          (err) => pgErrorCode(err) === "23505" || String(err).includes("Unique constraint"),
        );

        const v1 = buildVideoProductionLogPayload({ clientEventId: `shared-evt-${suffix}` });
        const errEvt = `err-evt-${suffix}`;
        for (const uId of [user1Id, user2Id]) {
          await p.videoProductionLog.create({
            data: {
              organizationId: orgId,
              userId: uId,
              clientEventId: v1.clientEventId,
              title: `${uId} Video`,
              genre: v1.genre,
              durationSeconds: v1.durationSeconds,
              status: "COMPLETED",
            },
          });
          await p.systemErrorLog.create({
            data: {
              organizationId: orgId,
              userId: uId,
              clientEventId: errEvt,
              source: "EMPLOYEE_CLIENT",
              severity: "ERROR",
              message: `${uId} error`,
            },
          });
        }
        await expect(
          owner.pool.query(
            `INSERT INTO video_production_logs (id, "organizationId", "userId", "clientEventId", title, genre)
             VALUES ($1, $2, $3, $4, 'Dup', 'Tech')`,
            [`dup-v-${suffix}`, orgId, user1Id, v1.clientEventId],
          ),
        ).rejects.toSatisfy((err) => pgErrorCode(err) === "23505");
        await expect(
          owner.pool.query(
            `INSERT INTO system_error_logs (id, "organizationId", "userId", "clientEventId", source, severity, message)
             VALUES ($1, $2, $3, $4, 'EMPLOYEE_CLIENT', 'ERROR', 'Dup error')`,
            [`dup-e-${suffix}`, orgId, user1Id, errEvt],
          ),
        ).rejects.toSatisfy((err) => pgErrorCode(err) === "23505");
      });
    });

    it("E2E-T2-F1-02: PostgreSQL rejects invalid domain literals across all 7 enterprise domains", async () => {
      const invalidEnumQueries: Array<[string, unknown[]]> = [
        [
          `INSERT INTO departments (id, "organizationId", name, kind) VALUES ($1, $2, 'Bad', 'instagram'::"DepartmentKind")`,
          [`bad-dept-${suffix}`, orgId],
        ],
        [
          `INSERT INTO department_members (id, "departmentId", "userId", role) VALUES ($1, $2, $3, 'owner_god'::"SystemRole")`,
          [`bad-mem-${suffix}`, "d-none", user1Id],
        ],
        [
          `INSERT INTO employee_licenses (id, "organizationId", "userId", "systemRole") VALUES ($1, $2, $3, 'admin'::"SystemRole")`,
          [`bad-lic-role-${suffix}`, orgId, user1Id],
        ],
        [
          `INSERT INTO employee_licenses (id, "organizationId", "userId", status) VALUES ($1, $2, $3, 'trial'::"LicenseStatus")`,
          [`bad-lic-status-${suffix}`, orgId, user1Id],
        ],
        [
          `INSERT INTO content_channels (id, "organizationId", platform, name) VALUES ($1, $2, 'vimeo'::"ChannelPlatform", 'Bad')`,
          [`bad-ch-${suffix}`, orgId],
        ],
        [
          `INSERT INTO video_production_logs (id, "organizationId", "userId", title, genre, status) VALUES ($1, $2, $3, 'Bad', 'Tech', 'archived'::"VideoStatus")`,
          [`bad-vid-${suffix}`, orgId, user1Id],
        ],
        [
          `INSERT INTO system_error_logs (id, "organizationId", "userId", source, severity, message) VALUES ($1, $2, $3, 'browser'::"ErrorSource", 'ERROR', 'Bad')`,
          [`bad-err-src-${suffix}`, orgId, user1Id],
        ],
        [
          `INSERT INTO system_error_logs (id, "organizationId", "userId", source, severity, message) VALUES ($1, $2, $3, 'EMPLOYEE_CLIENT', 'fatal'::"ErrorSeverity", 'Bad')`,
          [`bad-err-sev-${suffix}`, orgId, user1Id],
        ],
      ];
      for (const [sql, params] of invalidEnumQueries) {
        await expect(owner.pool.query(sql, params)).rejects.toSatisfy((err) => {
          const code = pgErrorCode(err);
          return code === "22P02" || code === "23514";
        });
      }
    });

    it("E2E-T2-F1-03: CHECK constraints reject zero/negative maxBots and maxDevices with 23514", async () => {
      for (const badMaxBots of [0, -3]) {
        await expect(
          owner.pool.query(
            `INSERT INTO departments (id, "organizationId", name, kind, "maxBots") VALUES ($1, $2, 'Zero Bots', 'YOUTUBE', $3)`,
            [`chk-bots-${badMaxBots}-${suffix}`, orgId, badMaxBots],
          ),
        ).rejects.toSatisfy((err) => pgErrorCode(err) === "23514");
      }

      for (const badMaxDevices of [0, -1]) {
        await expect(
          owner.pool.query(
            `INSERT INTO employee_licenses (id, "organizationId", "userId", "maxDevices") VALUES ($1, $2, $3, $4)`,
            [`chk-dev-${badMaxDevices}-${suffix}`, orgId, user1Id, badMaxDevices],
          ),
        ).rejects.toSatisfy((err) => pgErrorCode(err) === "23514");
      }
    });

    it("E2E-T2-F1-04: FK constraints reject orphan writes (23503) and set channelId/departmentId=NULL when ContentChannel or Department is deleted", async () => {
      await expect(
        owner.pool.query(
          `INSERT INTO department_members (id, "departmentId", "userId") VALUES ($1, $2, $3)`,
          [`fk-bad-dept-${suffix}`, `nonexistent-dept-${suffix}`, user1Id],
        ),
      ).rejects.toSatisfy((err) => pgErrorCode(err) === "23503");

      await runAsSystem("E2E-T2-F1-04", async () => {
        const p = owner.prisma;
        const dept = await p.department.create({
          data: { organizationId: orgId, name: "FK Dept", kind: "YOUTUBE" },
        });
        const channel = await p.contentChannel.create({
          data: {
            organizationId: orgId,
            departmentId: dept.id,
            platform: "YOUTUBE",
            name: "FK Channel",
            externalChannelId: `UC-FK-${suffix}`,
          },
        });
        const vlog = await p.videoProductionLog.create({
          data: {
            organizationId: orgId,
            departmentId: dept.id,
            channelId: channel.id,
            userId: user1Id,
            title: "FK Video",
            genre: "Tech",
          },
        });

        await p.contentChannel.delete({ where: { id: channel.id } });
        const afterChannelDelete = await p.videoProductionLog.findUniqueOrThrow({
          where: { id: vlog.id },
        });
        expect(afterChannelDelete.channelId).toBeNull();

        await p.department.delete({ where: { id: dept.id } });
        const afterDeptDelete = await p.videoProductionLog.findUniqueOrThrow({
          where: { id: vlog.id },
        });
        expect(afterDeptDelete.departmentId).toBeNull();
      });
    });

    it("E2E-T1-F2-05 & E2E-T2-F2-03: Secret ciphertext uses rkz1: and tampering raises ContentDecryptionError", async () => {
      await runAsSystem("E2E-T1-F2-05 & E2E-T2-F2-03", async () => {
        const p = owner.prisma;
        const rawSecret = await owner.pool.query<{ ciphertext: string }>(
          `SELECT ciphertext FROM secrets WHERE id = $1`,
          [secretId],
        );
        const storedCiphertext = rawSecret.rows[0]?.ciphertext ?? "";
        expect(storedCiphertext).toMatch(/^rkz1:[^:]+:.+/);
        expect(storedCiphertext).not.toContain(CANARY_SECRET_KEY);

        const decrypted = await p.secret.findUniqueOrThrow({ where: { id: secretId } });
        expect(decrypted.ciphertext).toBe(CANARY_SECRET_KEY);

        const tamperedSecretId = `tampered-secret-${suffix}`;
        await p.secret.create({
          data: {
            id: tamperedSecretId,
            organizationId: orgId,
            spaceId,
            userId: user1Id,
            kind: "channel-oauth",
            ciphertext: CANARY_SECRET_KEY,
          },
        });
        const beforeTamper = await owner.pool.query<{ ciphertext: string }>(
          `SELECT ciphertext FROM secrets WHERE id = $1`,
          [tamperedSecretId],
        );
        const tampered = flipLastBase64Char(beforeTamper.rows[0]!.ciphertext);
        await owner.pool.query(`UPDATE secrets SET ciphertext = $1 WHERE id = $2`, [
          tampered,
          tamperedSecretId,
        ]);

        await expect(
          p.secret.findUniqueOrThrow({ where: { id: tamperedSecretId } }),
        ).rejects.toThrow(ContentDecryptionError);
      });
    });

    it("E2E-T2-F2-04: readJsonColumn rejects corrupt JSON under 'reject' and isolates row under { fallback }", async () => {
      await runAsSystem("E2E-T2-F2-04", async () => {
        const p = owner.prisma;
        const validVideo = buildVideoProductionLogPayload({
          clientEventId: `json-valid-${suffix}`,
          metadata: { resolution: "4K", fps: 60 },
        });
        const validErr = buildSystemErrorLogPayload({
          clientEventId: `json-err-valid-${suffix}`,
          contextJson: { retryable: true, attempt: 1 },
        });
        const vRow = await createVideoProductionLog(p, {
          organizationId: orgId,
          userId: user1Id,
          clientEventId: validVideo.clientEventId,
          title: validVideo.title,
          genre: validVideo.genre,
          metadata: validVideo.metadata,
        });
        expect(vRow.log.metadata).toEqual({ resolution: "4K", fps: 60 });

        const eRow = await createSystemErrorLog(p, {
          organizationId: orgId,
          userId: user1Id,
          clientEventId: validErr.clientEventId,
          source: "EMPLOYEE_CLIENT",
          severity: "ERROR",
          message: validErr.message,
          contextJson: validErr.contextJson,
        });
        expect(eRow.log.contextJson).toEqual({ retryable: true, attempt: 1 });

        const corruptId = `json-corrupt-${suffix}`;
        await owner.pool.query(
          `INSERT INTO video_production_logs (id, "organizationId", "userId", title, genre, metadata)
         VALUES ($1, $2, $3, 'Corrupt Video', 'Tech', '"corrupt-secret-value"'::jsonb)`,
          [corruptId, orgId, user1Id],
        );
        const rawRow = await p.videoProductionLog.findUniqueOrThrow({ where: { id: corruptId } });
        let thrown: unknown;
        try {
          readJsonColumn(
            JsonObject,
            rawRow.metadata,
            { table: "video_production_logs", column: "metadata", id: corruptId },
            "reject",
          );
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(JsonColumnMismatchError);
        expect(String(thrown)).toContain(`video_production_logs.metadata of row ${corruptId}`);
        expect(String(thrown)).not.toContain("corrupt-secret-value");

        const fallback = readJsonColumn(
          JsonObject,
          rawRow.metadata,
          { table: "video_production_logs", column: "metadata", id: corruptId },
          { fallback: {} },
        );
        expect(fallback).toEqual({});
        reportJsonColumnOnce("test corrupt metadata isolated", {
          table: "video_production_logs",
          column: "metadata",
          id: corruptId,
        });
        const afterRead = await owner.pool.query<{ metadata: unknown }>(
          `SELECT metadata FROM video_production_logs WHERE id = $1`,
          [corruptId],
        );
        expect(afterRead.rows[0]?.metadata).toBe("corrupt-secret-value");
      });
    });
  },
);

describe.skipIf(!hasTwoRoles)(
  "F2 PostgreSQL two-role RLS (rakazo_app NOBYPASSRLS) & multi-org concurrency",
  () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const orgA = `rls-ent-orgA-${suffix}`;
    const orgB = `rls-ent-orgB-${suffix}`;
    const spaceA = `rls-ent-spaceA-${suffix}`;
    const spaceB = `rls-ent-spaceB-${suffix}`;
    const userA = `rls-ent-userA-${suffix}`;
    const userB = `rls-ent-userB-${suffix}`;
    const botA = `rls-ent-botA-${suffix}`;
    const botB = `rls-ent-botB-${suffix}`;

    const ENTERPRISE_MODEL_KEYS = [
      "department",
      "departmentMember",
      "departmentBotGrant",
      "employeeLicense",
      "contentChannel",
      "channelAssignment",
      "videoProductionLog",
      "systemErrorLog",
    ] as const;
    type EnterpriseModelIds = Record<(typeof ENTERPRISE_MODEL_KEYS)[number], string>;

    let owner: ReturnType<typeof createDb>;
    let app: ReturnType<typeof createDb>;
    let idsA: EnterpriseModelIds;
    let idsB: EnterpriseModelIds;

    beforeAll(async () => {
      await provisionRuntimeRole(migrationUrl!, runtimeUrl!);
      owner = createDb(migrationUrl!, { encryptContent: true });
      app = createDb(runtimeUrl!, { poolMax: 6, encryptContent: true });

      await runAsSystem("seed two-org RLS fixture", async () => {
        const p = owner.prisma;
        for (const [orgId, spId, uId, bId, kind] of [
          [orgA, spaceA, userA, botA, "YOUTUBE"] as const,
          [orgB, spaceB, userB, botB, "FACEBOOK"] as const,
        ]) {
          await p.organization.create({
            data: { id: orgId, name: orgId, slug: orgId, createdAt: new Date() },
          });
          await p.user.create({
            data: { id: uId, name: uId, email: `${uId}@example.test`, emailVerified: true },
          });
          await p.member.create({
            data: {
              id: `${uId}-mem`,
              organizationId: orgId,
              userId: uId,
              role: "owner",
              createdAt: new Date(),
            },
          });
          await p.space.create({ data: { id: spId, organizationId: orgId, name: spId } });
          await p.spaceMember.create({
            data: {
              id: `${uId}-sm`,
              spaceId: spId,
              organizationId: orgId,
              userId: uId,
              role: "owner",
              createdAt: new Date(),
            },
          });
          await p.bot.create({
            data: { id: bId, spaceId: spId, userId: uId, name: `Bot ${orgId}`, color: "#000" },
          });
          const dept = await p.department.create({
            data: { organizationId: orgId, spaceId: spId, name: `Dept ${orgId}`, kind },
          });
          const deptMem = await p.departmentMember.create({
            data: { departmentId: dept.id, userId: uId, role: "SUPER_ADMIN" },
          });
          const botGrant = await p.departmentBotGrant.create({
            data: { departmentId: dept.id, botId: bId, topicLabel: "Script" },
          });
          const lic = await upsertEmployeeLicense(p, {
            organizationId: orgId,
            userId: uId,
            systemRole: "SUPER_ADMIN",
            status: "ACTIVE",
          });
          const ch = await p.contentChannel.create({
            data: {
              organizationId: orgId,
              departmentId: dept.id,
              platform: kind === "YOUTUBE" ? "YOUTUBE" : "FACEBOOK",
              name: `Channel ${orgId}`,
              externalChannelId: `ext-${orgId}`,
            },
          });
          const chAssign = await p.channelAssignment.create({
            data: { channelId: ch.id, userId: uId, canPublish: true },
          });
          const vlog = await p.videoProductionLog.create({
            data: {
              organizationId: orgId,
              departmentId: dept.id,
              channelId: ch.id,
              userId: uId,
              clientEventId: `seed-v-${orgId}`,
              title: `Video ${orgId}`,
              genre: "Tech",
              status: "COMPLETED",
              durationSeconds: 300,
              tokensUsed: 1000,
              estimatedCostUsd: 0.01,
            },
          });
          const elog = await p.systemErrorLog.create({
            data: {
              organizationId: orgId,
              userId: uId,
              clientEventId: `seed-e-${orgId}`,
              source: "API_GATEWAY",
              severity: "WARN",
              message: `Err ${orgId}`,
            },
          });

          const rowIds: EnterpriseModelIds = {
            department: dept.id,
            departmentMember: deptMem.id,
            departmentBotGrant: botGrant.id,
            employeeLicense: lic.id,
            contentChannel: ch.id,
            channelAssignment: chAssign.id,
            videoProductionLog: vlog.id,
            systemErrorLog: elog.id,
          };
          if (orgId === orgA) idsA = rowIds;
          else idsB = rowIds;
        }
      });
    });

    afterAll(async () => {
      if (owner) {
        await runAsSystem("cleanup two-org RLS fixture", async () => {
          await owner.prisma.organization.deleteMany({ where: { id: { in: [orgA, orgB] } } });
          await owner.prisma.user.deleteMany({ where: { id: { in: [userA, userB] } } });
        });
      }
      for (const handle of [owner, app]) {
        if (!handle) continue;
        await handle.prisma.$disconnect();
        await handle.pool.end();
      }
      drainUnscopedDatabaseAccess();
    });

    it("E2E-T1-F2-02: provisionRuntimeRole sets rakazo_app NOBYPASSRLS and grants enterprise tables + helpers", async () => {
      const roleRows = await owner.pool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
        `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'rakazo_app'`,
      );
      expect(roleRows.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });

      const grantRows = await owner.pool.query<{ table_name: string; privilege_type: string }>(
        `SELECT table_name, privilege_type
       FROM information_schema.role_table_grants
       WHERE grantee = 'rakazo_app' AND table_name = ANY($1)`,
        [[...ENTERPRISE_TABLES]],
      );
      const byTable = new Map<string, Set<string>>();
      for (const row of grantRows.rows) {
        const set = byTable.get(row.table_name) ?? new Set<string>();
        set.add(row.privilege_type);
        byTable.set(row.table_name, set);
      }
      for (const table of ENTERPRISE_TABLES) {
        const privs = byTable.get(table);
        expect(privs?.has("SELECT"), `${table} SELECT`).toBe(true);
        expect(privs?.has("INSERT"), `${table} INSERT`).toBe(true);
        expect(privs?.has("UPDATE"), `${table} UPDATE`).toBe(true);
        expect(privs?.has("DELETE"), `${table} DELETE`).toBe(true);
      }
    });

    const modelIdPairs = () =>
      ENTERPRISE_MODEL_KEYS.map((key) => [key, [idsA[key], idsB[key]]] as const);

    it("E2E-T1-F2-03 & E2E-T2-F2-02: runAsTenant isolates all enterprise tables between Org A and Org B", async () => {
      await runAsTenant({ spaceId: spaceA, userId: userA }, async () => {
        const db = app.prisma;
        for (const [model, [idA, idB]] of modelIdPairs()) {
          const delegate = Reflect.get(db, model) as {
            findMany: (args: unknown) => Promise<Array<{ id: string }>>;
          };
          const rows = await delegate.findMany({ where: { id: { in: [idA, idB] } } });
          expect(
            rows.map((r) => r.id),
            model,
          ).toEqual([idA]);
        }
        expect(
          (
            await db.department.updateMany({
              where: { id: idsB.department },
              data: { name: "Tampered" },
            })
          ).count,
        ).toBe(0);
        for (const delCount of [
          (await db.contentChannel.deleteMany({ where: { id: idsB.contentChannel } })).count,
          (await db.departmentMember.deleteMany({ where: { id: idsB.departmentMember } })).count,
          (await db.departmentBotGrant.deleteMany({ where: { id: idsB.departmentBotGrant } }))
            .count,
          (await db.channelAssignment.deleteMany({ where: { id: idsB.channelAssignment } })).count,
        ]) {
          expect(delCount).toBe(0);
        }
      });
    });

    it("E2E-T1-F2-04: all 8 enterprise models in ROW_SECURITY_MODELS are readable under runAsSystem with zero unscoped access", async () => {
      for (const model of ENTERPRISE_MODELS) expect(ROW_SECURITY_MODELS.has(model)).toBe(true);
      drainUnscopedDatabaseAccess();
      const both = await runAsSystem("E2E-T1-F2-04 cross-org read", () =>
        app.prisma.department.findMany({
          where: { id: { in: [idsA.department, idsB.department] } },
        }),
      );
      expect(both.map((d) => d.id).sort()).toEqual([idsA.department, idsB.department].sort());
      expect(drainUnscopedDatabaseAccess()).toEqual([]);
    });

    it("E2E-T2-F2-01: missing tenant context returns empty reads, rejects writes, and logs unscoped access", async () => {
      drainUnscopedDatabaseAccess();
      const db = app.prisma;
      for (const [model, ids] of modelIdPairs()) {
        const delegate = Reflect.get(db, model) as {
          findMany: (args: unknown) => Promise<unknown[]>;
        };
        expect(await delegate.findMany({ where: { id: { in: ids } } }), model).toEqual([]);
      }
      await expect(
        db.department.create({ data: { organizationId: orgA, name: "Unscoped", kind: "YOUTUBE" } }),
      ).rejects.toThrow(/row-level security/);
      expect(drainUnscopedDatabaseAccess().length).toBeGreaterThanOrEqual(8);
    });

    it("E2E-T2-F2-05: rakazo_app cannot update audit_events/security_events or read _prisma_migrations (42501)", async () => {
      await runAsSystem("E2E-T2-F2-05", async () => {
        await expect(
          app.pool.query(`UPDATE audit_events SET action = 'tampered' WHERE id = 'nonexistent'`),
        ).rejects.toSatisfy((err) => pgErrorCode(err) === "42501");

        await expect(
          app.pool.query(`UPDATE security_events SET type = 'tampered' WHERE id = 'nonexistent'`),
        ).rejects.toSatisfy((err) => pgErrorCode(err) === "42501");

        await expect(app.pool.query(`SELECT * FROM _prisma_migrations LIMIT 1`)).rejects.toSatisfy(
          (err) => pgErrorCode(err) === "42501",
        );
      });
    });

    it("E2E-T3-01: schema constraints, rakazo_app RLS, and enterprise repos isolate & deduplicate end-to-end", async () => {
      const sharedClientEventId = `t3-01-evt-${suffix}`;
      const resA = await runAsTenant({ spaceId: spaceA, userId: userA }, () =>
        createVideoProductionLog(app.prisma, {
          organizationId: orgA,
          departmentId: idsA.department,
          channelId: idsA.contentChannel,
          userId: userA,
          clientEventId: sharedClientEventId,
          title: "Alpha T3 Video",
          genre: "Tech",
          status: "COMPLETED",
        }),
      );
      const resB = await runAsTenant({ spaceId: spaceB, userId: userB }, () =>
        createVideoProductionLog(app.prisma, {
          organizationId: orgB,
          departmentId: idsB.department,
          channelId: idsB.contentChannel,
          userId: userB,
          clientEventId: sharedClientEventId,
          title: "Beta T3 Video",
          genre: "Reels",
          status: "COMPLETED",
        }),
      );
      expect(resA.deduplicated).toBe(false);
      expect(resB.deduplicated).toBe(false);

      const listedA = await runAsTenant({ spaceId: spaceA, userId: userA }, () =>
        listVideoProductionLogs(app.prisma, { organizationId: orgA }),
      );
      expect(listedA.some((row) => row.title === "Alpha T3 Video")).toBe(true);
      expect(listedA.some((row) => row.title === "Beta T3 Video")).toBe(false);
    });

    it("E2E-T4-07: concurrent multi-org studio load isolates telemetry, heartbeats, and batch syncs with zero unscoped access", async () => {
      drainUnscopedDatabaseAccess();
      const workload = (
        tenant: { spaceId: string; userId: string },
        orgId: string,
        ids: EnterpriseModelIds,
        genre: string,
        prefix: string,
      ) =>
        runAsTenant(tenant, async () => {
          await recordLicenseHeartbeat(app.prisma, {
            organizationId: orgId,
            userId: tenant.userId,
            clientVersion: "2.0.0",
          });
          await syncOfflineVideoLogsBatch(app.prisma, {
            organizationId: orgId,
            userId: tenant.userId,
            items: [
              {
                departmentId: ids.department,
                channelId: ids.contentChannel,
                clientEventId: `${prefix}-1`,
                title: `${genre} Concurrent 1`,
                genre,
                status: "COMPLETED",
                tokensUsed: 500,
                estimatedCostUsd: 0.02,
              },
              {
                departmentId: ids.department,
                channelId: ids.contentChannel,
                clientEventId: `${prefix}-2`,
                title: `${genre} Concurrent 2`,
                genre,
                status: "PUBLISHED",
                tokensUsed: 700,
                estimatedCostUsd: 0.03,
              },
            ],
          });
        });

      await Promise.all([
        workload({ spaceId: spaceA, userId: userA }, orgA, idsA, "YouTube", `t4-07-a-${suffix}`),
        workload({ spaceId: spaceB, userId: userB }, orgB, idsB, "Facebook", `t4-07-b-${suffix}`),
      ]);

      const summaryA = await runAsTenant({ spaceId: spaceA, userId: userA }, () =>
        getVideoTelemetrySummary(app.prisma, { organizationId: orgA }),
      );
      const summaryB = await runAsTenant({ spaceId: spaceB, userId: userB }, () =>
        getVideoTelemetrySummary(app.prisma, { organizationId: orgB }),
      );

      expect(summaryA.byChannel.every((c) => c.channelId !== idsB.contentChannel)).toBe(true);
      expect(summaryB.byChannel.every((c) => c.channelId !== idsA.contentChannel)).toBe(true);
      expect(summaryA.byGenre.some((g) => g.genre === "Facebook")).toBe(false);
      expect(summaryB.byGenre.some((g) => g.genre === "YouTube")).toBe(false);
      expect(drainUnscopedDatabaseAccess()).toEqual([]);

      const sampleLic = buildEmployeeLicensePayload("active");
      expect(sampleLic.maxDevices).toBe(1);
      const sampleId = randomUUID();
      expect(sampleId.length).toBeGreaterThan(10);
    });
  },
);
