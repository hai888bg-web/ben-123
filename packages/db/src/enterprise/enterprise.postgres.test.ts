import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { runAsSystem, runAsTenant } from "../database/row-security.js";
import {
  assignEmployeeToChannel,
  createContentChannel,
  listAssignedChannelsForUser,
} from "./channels.js";
import {
  createDepartment,
  grantBotToDepartment,
  listGrantedBotIdsForUser,
  setDepartmentMember,
} from "./departments.js";
import {
  createSystemErrorLog,
  listSystemErrorLogs,
  syncOfflineErrorLogsBatch,
} from "./error-logs.js";
import { ChannelNotFoundError, DepartmentBotLimitError, LicenseInvalidError } from "./errors.js";
import {
  recordLicenseHeartbeat,
  resolveAndEnforceLicense,
  upsertEmployeeLicense,
} from "./licenses.js";
import {
  createVideoProductionLog,
  getVideoTelemetrySummary,
  syncOfflineVideoLogsBatch,
} from "./video-logs.js";

const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl
    ? describe
    : describe.skip;

describePostgres("enterprise tables RLS, cascade, and repositories (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const orgAId = `ent-org-a-${suffix}`;
  const orgBId = `ent-org-b-${suffix}`;
  const spaceAId = `ent-space-a-${suffix}`;
  const spaceBId = `ent-space-b-${suffix}`;
  const adminAId = `ent-admin-a-${suffix}`;
  const empAId = `ent-emp-a-${suffix}`;
  const guestAId = `ent-guest-a-${suffix}`;
  const outsiderId = `ent-outsider-${suffix}`;
  const adminBId = `ent-admin-b-${suffix}`;
  const botA1Id = `ent-bot-a1-${suffix}`;
  const botA2Id = `ent-bot-a2-${suffix}`;
  const botB1Id = `ent-bot-b1-${suffix}`;

  const ctxAdminA = { spaceId: spaceAId, userId: adminAId };
  const ctxEmpA = { spaceId: spaceAId, userId: empAId };
  const ctxAdminB = { spaceId: spaceBId, userId: adminBId };

  let owner: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createDb>;
  let db: PrismaClient;

  beforeAll(async () => {
    owner = createDb(migrationUrl!);
    app = createDb(runtimeUrl!, { poolMax: 4 });
    db = app.prisma;
    const o = owner.prisma;

    await o.organization.createMany({
      data: [
        { id: orgAId, name: "Org A", slug: orgAId, createdAt: new Date() },
        { id: orgBId, name: "Org B", slug: orgBId, createdAt: new Date() },
      ],
    });
    await o.user.createMany({
      data: [
        { id: adminAId, name: "Admin A", email: `${adminAId}@rakazo.test`, emailVerified: true },
        { id: empAId, name: "Employee A", email: `${empAId}@rakazo.test`, emailVerified: true },
        { id: guestAId, name: "Guest A", email: `${guestAId}@rakazo.test`, emailVerified: true },
        {
          id: outsiderId,
          name: "Outsider",
          email: `${outsiderId}@rakazo.test`,
          emailVerified: true,
        },
        { id: adminBId, name: "Admin B", email: `${adminBId}@rakazo.test`, emailVerified: true },
      ],
    });
    await o.space.createMany({
      data: [
        { id: spaceAId, organizationId: orgAId, name: "Space A" },
        { id: spaceBId, organizationId: orgBId, name: "Space B" },
      ],
    });
    await o.member.createMany({
      data: [
        {
          id: `${adminAId}-mem`,
          organizationId: orgAId,
          userId: adminAId,
          role: "owner",
          createdAt: new Date(),
        },
        {
          id: `${empAId}-mem`,
          organizationId: orgAId,
          userId: empAId,
          role: "member",
          createdAt: new Date(),
        },
        {
          id: `${empAId}-mem-b`,
          organizationId: orgBId,
          userId: empAId,
          role: "member",
          createdAt: new Date(),
        },
        {
          id: `${guestAId}-mem`,
          organizationId: orgAId,
          userId: guestAId,
          role: "guest",
          createdAt: new Date(),
        },
        {
          id: `${adminBId}-mem`,
          organizationId: orgBId,
          userId: adminBId,
          role: "owner",
          createdAt: new Date(),
        },
      ],
    });
    await runAsSystem("seed enterprise test bots", () =>
      o.bot.createMany({
        data: [
          { id: botA1Id, spaceId: spaceAId, userId: adminAId, name: "Bot A1", color: "#111" },
          { id: botA2Id, spaceId: spaceAId, userId: adminAId, name: "Bot A2", color: "#222" },
          { id: botB1Id, spaceId: spaceBId, userId: adminBId, name: "Bot B1", color: "#333" },
        ],
      }),
    );
  });

  afterAll(async () => {
    if (owner) {
      await runAsSystem("cleanup enterprise test logs", () =>
        owner.prisma.systemErrorLog.deleteMany({
          where: { clientEventId: `sys-null-${suffix}` },
        }),
      );
      await owner.prisma.organization.deleteMany({ where: { id: { in: [orgAId, orgBId] } } });
      await owner.prisma.user.deleteMany({
        where: { id: { in: [adminAId, empAId, guestAId, outsiderId, adminBId] } },
      });
      await owner.pool.end();
    }
    if (app) {
      await app.pool.end();
    }
  });

  it("enforces cross-organization RLS isolation across all 8 enterprise tables", async () => {
    const setup = await runAsTenant(ctxAdminA, async () => {
      const dept = await createDepartment(db, {
        organizationId: orgAId,
        spaceId: spaceAId,
        name: "YouTube Dept",
        kind: "YOUTUBE",
        maxBots: 1,
      });
      await setDepartmentMember(db, {
        organizationId: orgAId,
        departmentId: dept.id,
        userId: empAId,
        role: "EMPLOYEE",
        assignedByUserId: adminAId,
      });
      await grantBotToDepartment(db, {
        organizationId: orgAId,
        departmentId: dept.id,
        botId: botA1Id,
        topicLabel: "Finance",
        grantedByUserId: adminAId,
      });
      await expect(
        grantBotToDepartment(db, {
          organizationId: orgAId,
          departmentId: dept.id,
          botId: botA2Id,
          topicLabel: "Gaming",
        }),
      ).rejects.toThrow(DepartmentBotLimitError);

      await upsertEmployeeLicense(db, {
        organizationId: orgAId,
        userId: empAId,
        systemRole: "EMPLOYEE",
        status: "ACTIVE",
        issuedByUserId: adminAId,
      });

      const channel = await createContentChannel(db, {
        organizationId: orgAId,
        departmentId: dept.id,
        platform: "YOUTUBE",
        name: "Org A Finance",
        externalChannelId: `UC-A-${suffix}`,
        niche: "Finance",
      });
      await assignEmployeeToChannel(db, {
        organizationId: orgAId,
        channelId: channel.id,
        userId: empAId,
        canPublish: true,
        assignedByUserId: adminAId,
      });
      return { dept, channel };
    });

    // Employee in Org A can read granted bots, assigned channels, own license, and write own telemetry/error logs.
    await runAsTenant(ctxEmpA, async () => {
      await expect(
        listGrantedBotIdsForUser(db, { organizationId: orgAId, userId: empAId }),
      ).resolves.toEqual([botA1Id]);

      const assignedChannels = await listAssignedChannelsForUser(db, {
        organizationId: orgAId,
        userId: empAId,
      });
      expect(assignedChannels.map((c) => c.id)).toEqual([setup.channel.id]);

      const license = await resolveAndEnforceLicense(db, {
        organizationId: orgAId,
        userId: empAId,
      });
      expect(license.status).toBe("ACTIVE");

      // Employee cannot escalate their own role or license status via SQL under RLS.
      const escalated = await db.employeeLicense.updateMany({
        where: { id: license.id },
        data: { systemRole: "SUPER_ADMIN" },
      });
      expect(escalated.count).toBe(0);

      const hb = await recordLicenseHeartbeat(db, {
        organizationId: orgAId,
        userId: empAId,
        clientVersion: "2.0.0",
        lastActiveIp: "198.51.100.5",
      });
      expect(hb.clientVersion).toBe("2.0.0");

      await createVideoProductionLog(db, {
        organizationId: orgAId,
        spaceId: spaceAId,
        departmentId: setup.dept.id,
        channelId: setup.channel.id,
        userId: empAId,
        botId: botA1Id,
        clientEventId: `vid-${suffix}`,
        title: "Market Recap",
        genre: "Finance",
        durationSeconds: 180,
        status: "COMPLETED",
        tokensUsed: 1500,
        estimatedCostUsd: 0.05,
      });

      // Spoofing Org B insert must fail RLS.
      await expect(
        db.videoProductionLog.create({
          data: {
            organizationId: orgBId,
            userId: empAId,
            title: "Cross-org spoof",
            genre: "Finance",
          },
        }),
      ).rejects.toThrow(/row-level security/);

      await createSystemErrorLog(db, {
        organizationId: orgAId,
        userId: empAId,
        clientEventId: `err-org-${suffix}`,
        source: "EMPLOYEE_CLIENT",
        severity: "WARN",
        code: "SERVER_OFFLINE",
        message: "Admin host offline",
        contextJson: { retries: 1 },
      });
      await createSystemErrorLog(db, {
        organizationId: null,
        userId: empAId,
        clientEventId: `err-orgless-${suffix}`,
        source: "EMPLOYEE_CLIENT",
        severity: "ERROR",
        code: "COLD_START",
        message: "Failed initial connect",
      });
    });

    // Org B Admin must see zero rows from Org A across all 8 tables.
    await runAsTenant(ctxAdminB, async () => {
      expect(await db.department.count({ where: { organizationId: orgAId } })).toBe(0);
      expect(await db.departmentMember.count({ where: { departmentId: setup.dept.id } })).toBe(0);
      expect(await db.departmentBotGrant.count({ where: { departmentId: setup.dept.id } })).toBe(0);
      expect(await db.employeeLicense.count({ where: { organizationId: orgAId } })).toBe(0);
      expect(await db.contentChannel.count({ where: { organizationId: orgAId } })).toBe(0);
      expect(await db.channelAssignment.count({ where: { channelId: setup.channel.id } })).toBe(0);
      expect(await db.videoProductionLog.count({ where: { organizationId: orgAId } })).toBe(0);
      expect(await db.systemErrorLog.count({ where: { organizationId: orgAId } })).toBe(0);
    });
  });

  it("supports multi-org employee licenses, auto-expiry, idempotent offline sync, and telemetry summary", async () => {
    await runAsSystem("multi-org license & offline sync test", async () => {
      // Same user can hold licenses in two organizations simultaneously.
      await upsertEmployeeLicense(db, {
        organizationId: orgBId,
        userId: empAId,
        systemRole: "REVIEWER",
        status: "ACTIVE",
        expiresAt: new Date("2020-01-01T00:00:00.000Z"),
      });

      await expect(
        resolveAndEnforceLicense(db, { organizationId: orgBId, userId: empAId }),
      ).rejects.toThrow(LicenseInvalidError);

      const expired = await db.employeeLicense.findFirst({
        where: { organizationId: orgBId, userId: empAId },
      });
      expect(expired?.status).toBe("EXPIRED");

      // Idempotent offline video sync
      const firstVideoSync = await syncOfflineVideoLogsBatch(db, {
        organizationId: orgAId,
        userId: empAId,
        items: [
          {
            clientEventId: `vid-${suffix}`, // already exists from previous test
            title: "Market Recap",
            genre: "Finance",
            durationSeconds: 180,
            status: "COMPLETED",
            tokensUsed: 1500,
            estimatedCostUsd: 0.05,
          },
          {
            clientEventId: `vid-batch-2-${suffix}`,
            title: "AI News",
            genre: "Tech",
            durationSeconds: 120,
            status: "PUBLISHED",
            tokensUsed: 2500,
            estimatedCostUsd: 0.1,
          },
        ],
      });
      expect(firstVideoSync).toEqual({ submitted: 2, inserted: 1, deduplicated: 1 });

      const secondVideoSync = await syncOfflineVideoLogsBatch(db, {
        organizationId: orgAId,
        userId: empAId,
        items: [
          {
            clientEventId: `vid-batch-2-${suffix}`,
            title: "AI News",
            genre: "Tech",
            durationSeconds: 120,
            status: "PUBLISHED",
            tokensUsed: 2500,
            estimatedCostUsd: 0.1,
          },
        ],
      });
      expect(secondVideoSync).toEqual({ submitted: 1, inserted: 0, deduplicated: 1 });

      // Idempotent offline error sync (both org-scoped and org-less)
      const errorSync = await syncOfflineErrorLogsBatch(db, {
        organizationId: orgAId,
        userId: empAId,
        items: [
          {
            clientEventId: `err-org-${suffix}`, // duplicate org-scoped
            source: "EMPLOYEE_CLIENT",
            message: "Dup org err",
          },
          {
            organizationId: null,
            clientEventId: `err-orgless-${suffix}`, // duplicate org-less
            source: "EMPLOYEE_CLIENT",
            message: "Dup orgless err",
          },
          {
            organizationId: null,
            clientEventId: `err-orgless-new-${suffix}`,
            source: "EMPLOYEE_CLIENT",
            message: "New orgless err",
          },
        ],
      });
      expect(errorSync).toEqual({ submitted: 3, inserted: 1, deduplicated: 2 });

      const errorRows = await listSystemErrorLogs(db, { organizationId: orgAId });
      expect(errorRows.length).toBeGreaterThanOrEqual(1);

      const summary = await getVideoTelemetrySummary(db, { organizationId: orgAId });
      expect(summary.totalVideos).toBe(2);
      expect(summary.totalTokensUsed).toBe(4000);
      expect(summary.avgDurationSeconds).toBe(150);
      expect(summary.onlineEmployeesCount).toBe(1);
    });
  });

  it("blocks multi-org self-read leaks, cross-org FKs, non-member assignments, empty clientEventId, and null-org error duplicates", async () => {
    const orgBSetup = await runAsTenant(ctxAdminB, async () => {
      const deptB = await createDepartment(db, {
        organizationId: orgBId,
        spaceId: spaceBId,
        name: "Org B Dept",
      });
      await setDepartmentMember(db, {
        organizationId: orgBId,
        departmentId: deptB.id,
        userId: empAId,
        role: "EMPLOYEE",
      });
      const channelB = await createContentChannel(db, {
        organizationId: orgBId,
        departmentId: deptB.id,
        platform: "YOUTUBE",
        name: "Org B Channel",
        externalChannelId: `UC-B-${suffix}`,
      });
      await assignEmployeeToChannel(db, {
        organizationId: orgBId,
        channelId: channelB.id,
        userId: empAId,
      });
      return { deptB, channelB };
    });

    // Multi-org user scoped to Org A must NOT see Org B department_members or channel_assignments.
    await runAsTenant(ctxEmpA, async () => {
      const myDepts = await db.departmentMember.findMany({ where: { userId: empAId } });
      expect(myDepts).toHaveLength(1);
      expect(myDepts[0]!.departmentId).not.toBe(orgBSetup.deptB.id);

      const myChannels = await db.channelAssignment.findMany({ where: { userId: empAId } });
      expect(myChannels).toHaveLength(1);
      expect(myChannels[0]!.channelId).not.toBe(orgBSetup.channelB.id);

      // Cross-org FK in createVideoProductionLog rejects with ChannelNotFoundError (not raw P2003).
      await expect(
        createVideoProductionLog(db, {
          organizationId: orgAId,
          userId: empAId,
          channelId: orgBSetup.channelB.id,
          title: "Cross-org channel FK",
          genre: "Tech",
        }),
      ).rejects.toThrow(ChannelNotFoundError);

      // Empty clientEventId normalizes to null so retries never throw P2002.
      const v1 = await createVideoProductionLog(db, {
        organizationId: orgAId,
        userId: empAId,
        clientEventId: "",
        title: "Empty id video 1",
        genre: "Tech",
      });
      const v2 = await createVideoProductionLog(db, {
        organizationId: orgAId,
        userId: empAId,
        clientEventId: "",
        title: "Empty id video 2",
        genre: "Tech",
      });
      expect(v1.deduplicated).toBe(false);
      expect(v2.deduplicated).toBe(false);
      expect(v1.log.clientEventId).toBeNull();
      expect(v2.log.clientEventId).toBeNull();

      const e1 = await createSystemErrorLog(db, {
        organizationId: orgAId,
        userId: empAId,
        clientEventId: "",
        source: "EMPLOYEE_CLIENT",
        message: "Empty id error 1",
      });
      const e2 = await createSystemErrorLog(db, {
        organizationId: orgAId,
        userId: empAId,
        clientEventId: "",
        source: "EMPLOYEE_CLIENT",
        message: "Empty id error 2",
      });
      expect(e1.deduplicated).toBe(false);
      expect(e2.deduplicated).toBe(false);
      expect(e1.log.clientEventId).toBeNull();
      expect(e2.log.clientEventId).toBeNull();
    });

    // Non-member and guest rejection in licenses, departments, and channels.
    await runAsTenant(ctxAdminA, async () => {
      await expect(
        upsertEmployeeLicense(db, { organizationId: orgAId, userId: outsiderId }),
      ).rejects.toMatchObject({ kind: "NOT_FOUND", code: "ORGANIZATION_MEMBER_NOT_FOUND" });
      await expect(
        upsertEmployeeLicense(db, { organizationId: orgAId, userId: guestAId }),
      ).rejects.toMatchObject({ kind: "NOT_FOUND", code: "ORGANIZATION_MEMBER_NOT_FOUND" });

      const deptA = await db.department.findFirstOrThrow({ where: { organizationId: orgAId } });
      await expect(
        setDepartmentMember(db, {
          organizationId: orgAId,
          departmentId: deptA.id,
          userId: outsiderId,
        }),
      ).rejects.toMatchObject({ kind: "NOT_FOUND", code: "ORGANIZATION_MEMBER_NOT_FOUND" });

      const channelA = await db.contentChannel.findFirstOrThrow({
        where: { organizationId: orgAId },
      });
      await expect(
        assignEmployeeToChannel(db, {
          organizationId: orgAId,
          channelId: channelA.id,
          userId: guestAId,
        }),
      ).rejects.toMatchObject({ kind: "NOT_FOUND", code: "ORGANIZATION_MEMBER_NOT_FOUND" });
    });

    // Null-org, null-user SystemErrorLog batch deduplication + expired license exclusion from online count.
    await runAsSystem("system error dedupe and online expiry filter", async () => {
      const sysKey = `sys-null-${suffix}`;
      const batch1 = await syncOfflineErrorLogsBatch(db, {
        organizationId: null,
        userId: null,
        items: [{ clientEventId: sysKey, source: "API_GATEWAY", message: "Boot err" }],
      });
      const batch2 = await syncOfflineErrorLogsBatch(db, {
        organizationId: null,
        userId: null,
        items: [{ clientEventId: sysKey, source: "API_GATEWAY", message: "Boot err" }],
      });
      expect(batch1).toEqual({ submitted: 1, inserted: 1, deduplicated: 0 });
      expect(batch2).toEqual({ submitted: 1, inserted: 0, deduplicated: 1 });

      const now = new Date("2026-11-28T16:00:00.000Z");
      await db.employeeLicense.update({
        where: { organizationId_userId: { organizationId: orgBId, userId: empAId } },
        data: {
          status: "ACTIVE",
          lastHeartbeatAt: now,
          expiresAt: new Date(now.getTime() - 1_000),
        },
      });
      const summaryB = await getVideoTelemetrySummary(db, { organizationId: orgBId, now });
      expect(summaryB.onlineEmployeesCount).toBe(0);
    });
  });

  it("cascades Space, Department, and Organization deletion cleanly without FK Restrict errors", async () => {
    const cascadeOrgId = `ent-cascade-org-${suffix}`;
    const cascadeSpaceId = `ent-cascade-space-${suffix}`;
    const cascadeUserId = `ent-cascade-user-${suffix}`;

    await owner.prisma.organization.create({
      data: { id: cascadeOrgId, name: "Cascade Org", slug: cascadeOrgId, createdAt: new Date() },
    });
    await owner.prisma.user.create({
      data: {
        id: cascadeUserId,
        name: "Cascade User",
        email: `${cascadeUserId}@rakazo.test`,
        emailVerified: true,
      },
    });
    await owner.prisma.space.create({
      data: { id: cascadeSpaceId, organizationId: cascadeOrgId, name: "Cascade Space" },
    });

    await runAsSystem("cascade deletion fixture", async () => {
      const dept = await createDepartment(db, {
        organizationId: cascadeOrgId,
        spaceId: cascadeSpaceId,
        name: "Cascade Dept",
      });
      const channel = await createContentChannel(db, {
        organizationId: cascadeOrgId,
        departmentId: dept.id,
        name: "Cascade Channel",
      });
      const created = await createVideoProductionLog(db, {
        organizationId: cascadeOrgId,
        spaceId: cascadeSpaceId,
        departmentId: dept.id,
        channelId: channel.id,
        userId: cascadeUserId,
        title: "Cascade Video",
        genre: "News",
        durationSeconds: 60,
      });

      // 1. Delete Space: Department.spaceId and VideoProductionLog.spaceId become NULL cleanly.
      await owner.prisma.space.delete({ where: { id: cascadeSpaceId } });
      const logAfterSpace = await db.videoProductionLog.findUnique({
        where: { id: created.log.id },
      });
      expect(logAfterSpace?.spaceId).toBeNull();
      expect(logAfterSpace?.departmentId).toBe(dept.id);

      // 2. Delete Department: VideoProductionLog.departmentId becomes NULL cleanly (not Restrict!).
      await owner.prisma.department.delete({ where: { id: dept.id } });
      const logAfterDept = await db.videoProductionLog.findUnique({
        where: { id: created.log.id },
      });
      expect(logAfterDept?.departmentId).toBeNull();

      // 3. Delete Organization: all remaining org-scoped rows cascade delete cleanly.
      await owner.prisma.organization.delete({ where: { id: cascadeOrgId } });
      await expect(
        db.videoProductionLog.findUnique({ where: { id: created.log.id } }),
      ).resolves.toBeNull();
    });

    await owner.prisma.user.delete({ where: { id: cascadeUserId } });
  });
});
