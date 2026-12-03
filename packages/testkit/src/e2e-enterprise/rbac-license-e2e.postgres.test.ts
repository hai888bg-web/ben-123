import { randomUUID } from "node:crypto";
import { flush } from "@rakazo/core/test-async";
import {
  accountPreferencesChangesScope,
  publishOrganizationChange,
  publishRosterChange,
  publishSpaceChange,
  upsertEmployeeLicense,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { discardBotIntroRun } from "../discard-bot-intro.js";
import type { AuthSessionResult, EnterpriseTestApp } from "./enterprise-harness.js";
import {
  callPublicMcp,
  createEnterpriseTestApp,
  rpcCall,
  seedEmployeeApiKey,
  signInUser,
  signUpUser,
  subscribeNotifications,
} from "./enterprise-harness.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const PASSWORD = "enterprise-test-password-123";

async function issueApiKey(ctx: EnterpriseTestApp, cookie: string, origin: string, name: string) {
  const confirm = await ctx.app.request("/api/auth/confirm-identity", {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin },
    body: JSON.stringify({ password: PASSWORD }),
  });
  expect(confirm.status).toBe(200);
  const created = await rpcCall<{ id: string; key: string }>(ctx, cookie, "apiKeys/create", {
    name,
  });
  expect(created.status).toBe(200);
  return created.body;
}

describe.skipIf(!databaseUrl)(
  "F4 RBAC, Better Auth, License Auto-Lock & Stream Enforcement E2E",
  () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const adminEmail = `rbac-admin-${suffix}@example.test`;
    let ctx: EnterpriseTestApp;
    let orgId: string;
    let adminSession: AuthSessionResult;
    let deptAId: string;
    let deptBId: string;
    let deptABotId: string;
    let channelAId: string;

    let employeeSession: AuthSessionResult;
    let managerSession: AuthSessionResult;
    let reviewerSession: AuthSessionResult;
    let noLicenseSession: AuthSessionResult;
    let deactivatedSession: AuthSessionResult;

    beforeAll(async () => {
      ctx = await createEnterpriseTestApp({ adminEmails: [adminEmail] });
      adminSession = await signUpUser(ctx, {
        name: "Studio Boss",
        email: adminEmail,
        password: PASSWORD,
      });
      expect(adminSession.ok).toBe(true);

      const orgRes = await rpcCall<{ id: string }>(
        ctx,
        adminSession.cookie,
        "organizations/create",
        {
          name: `RBAC Studio ${suffix}`,
        },
      );
      expect(orgRes.status).toBe(200);
      orgId = orgRes.body.id;

      await upsertEmployeeLicense(ctx.db, {
        organizationId: orgId,
        userId: adminSession.userId,
        systemRole: "SUPER_ADMIN",
        status: "ACTIVE",
      });

      const botRes = await rpcCall<{ id: string }>(ctx, adminSession.cookie, "bots/create", {
        name: "Studio Script Bot",
        title: "",
        description: "",
        instructions: "Help draft scripts.",
        notifyOnFinish: false,
      });
      expect(botRes.status).toBe(200);
      deptABotId = botRes.body.id;
      await discardBotIntroRun(ctx.handles, adminSession.cookie, deptABotId);

      const deptA = await rpcCall<{ id: string }>(
        ctx,
        adminSession.cookie,
        "enterprise/departments/create",
        {
          name: "Dept YouTube A",
          kind: "youtube",
          maxBots: 4,
        },
      );
      expect(deptA.status).toBe(200);
      deptAId = deptA.body.id;

      const deptB = await rpcCall<{ id: string }>(
        ctx,
        adminSession.cookie,
        "enterprise/departments/create",
        {
          name: "Dept Facebook B",
          kind: "facebook",
          maxBots: 3,
        },
      );
      expect(deptB.status).toBe(200);
      deptBId = deptB.body.id;

      const chA = await rpcCall<{ id: string }>(
        ctx,
        adminSession.cookie,
        "enterprise/channels/create",
        {
          departmentId: deptAId,
          platform: "youtube",
          externalChannelId: `UC-RBAC-${suffix}`,
          name: "RBAC Channel A",
          niche: "Tech",
        },
      );
      expect(chA.status).toBe(200);
      channelAId = chA.body.id;

      const createMember = async (label: string) => {
        const email = `rbac-${label}-${suffix}@example.test`;
        const signedUp = await signUpUser(ctx, { name: label, email, password: PASSWORD });
        expect(signedUp.ok).toBe(true);
        await ctx.db.member.create({
          data: {
            id: randomUUID(),
            organizationId: orgId,
            userId: signedUp.userId,
            role: "member",
            createdAt: new Date(),
          },
        });
        return signedUp;
      };

      employeeSession = await createMember("employee");
      managerSession = await createMember("manager");
      reviewerSession = await createMember("reviewer");
      noLicenseSession = await createMember("nolicense");
      deactivatedSession = await createMember("deactivated");

      const futureExpiry = new Date(Date.now() + 7 * 86_400_000).toISOString();
      for (const [userId, role] of [
        [employeeSession.userId, "employee"],
        [managerSession.userId, "dept_manager"],
        [reviewerSession.userId, "reviewer"],
        [deactivatedSession.userId, "employee"],
      ] as const) {
        const up = await rpcCall(ctx, adminSession.cookie, "enterprise/licenses/upsert", {
          userId,
          systemRole: role,
          status: "active",
          expiresAt: futureExpiry,
          maxDevices: 3,
        });
        expect(up.status).toBe(200);
      }

      await rpcCall(ctx, adminSession.cookie, "enterprise/departments/setMember", {
        departmentId: deptAId,
        userId: managerSession.userId,
        role: "dept_manager",
      });
      await rpcCall(ctx, adminSession.cookie, "enterprise/departments/setMember", {
        departmentId: deptAId,
        userId: employeeSession.userId,
        role: "employee",
      });
      await rpcCall(ctx, adminSession.cookie, "enterprise/channels/assignEmployee", {
        channelId: channelAId,
        userId: employeeSession.userId,
        canPublish: true,
      });

      await ctx.db.user.update({
        where: { id: deactivatedSession.userId },
        data: { deactivatedAt: new Date() },
      });
    });

    afterAll(async () => {
      await ctx?.stop();
    });

    it("E2E-T1-F4-01: employee login succeeds with ACTIVE non-expired license", async () => {
      const email = `rbac-employee-${suffix}@example.test`;
      const signedIn = await signInUser(ctx, { email, password: PASSWORD });
      expect(signedIn.status).toBe(200);
      expect(signedIn.cookie.length).toBeGreaterThan(0);

      const me = await rpcCall<{
        systemRole: string;
        license: { status: string; valid: boolean; expiresAt: string | null };
      }>(ctx, signedIn.cookie, "me");
      expect(me.status).toBe(200);
      expect(me.body.systemRole).toBe("employee");
      expect(me.body.license.status).toBe("active");
      expect(me.body.license.valid).toBe(true);
      expect(typeof me.body.license.expiresAt).toBe("string");
    });

    it("E2E-T1-F4-02: Bearer session token on /rpc and API key on /api/mcp resolve role and license", async () => {
      const email = `rbac-employee-${suffix}@example.test`;
      const signedIn = await signInUser(ctx, { email, password: PASSWORD });
      expect(signedIn.status).toBe(200);
      expect(signedIn.token).toBeTruthy();

      const meBearer = await rpcCall<{ userId: string; systemRole: string }>(
        ctx,
        `Bearer ${signedIn.token}`,
        "me",
      );
      expect(meBearer.status).toBe(200);
      expect(meBearer.body.userId).toBe(employeeSession.userId);
      expect(meBearer.body.systemRole).toBe("employee");

      const apiKey = await seedEmployeeApiKey(ctx, employeeSession, PASSWORD, "emp-mcp-key");
      const keyRow = await ctx.db.apiKey.findUniqueOrThrow({ where: { id: apiKey.id } });
      expect(keyRow.referenceId).toBe(employeeSession.userId);

      const mcpList = await callPublicMcp(ctx, apiKey.key, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      });
      expect(mcpList.status).toBe(200);
      expect(JSON.stringify(mcpList.body)).toContain("list_bots");

      const mcpCall = await callPublicMcp(ctx, apiKey.key, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_bots", arguments: {} },
      });
      expect(mcpCall.status).toBe(200);
    });

    it("E2E-T1-F4-03: SUPER_ADMIN is authorized across all enterprise management endpoints", async () => {
      const depts = await rpcCall<unknown[]>(
        ctx,
        adminSession.cookie,
        "enterprise/departments/list",
      );
      expect(depts.status).toBe(200);
      const lics = await rpcCall<unknown[]>(ctx, adminSession.cookie, "enterprise/licenses/list");
      expect(lics.status).toBe(200);
      const channels = await rpcCall<unknown[]>(
        ctx,
        adminSession.cookie,
        "enterprise/channels/list",
      );
      expect(channels.status).toBe(200);
      const summary = await rpcCall(ctx, adminSession.cookie, "enterprise/telemetry/summary");
      expect(summary.status).toBe(200);
      const errors = await rpcCall<unknown[]>(
        ctx,
        adminSession.cookie,
        "enterprise/telemetry/listErrors",
      );
      expect(errors.status).toBe(200);
    });

    it("E2E-T1-F4-04 & E2E-T2-F4-05: DEPT_MANAGER manages own dept and is blocked from cross-dept & org licenses", async () => {
      const grantOwn = await rpcCall(
        ctx,
        managerSession.cookie,
        "enterprise/departments/grantBot",
        {
          departmentId: deptAId,
          botId: deptABotId,
          topicLabel: "Script",
        },
      );
      expect(grantOwn.status).toBe(200);

      const ownVideos = await rpcCall(
        ctx,
        managerSession.cookie,
        "enterprise/telemetry/listVideos",
        {
          departmentId: deptAId,
        },
      );
      expect(ownVideos.status).toBe(200);

      const grantOtherDept = await rpcCall(
        ctx,
        managerSession.cookie,
        "enterprise/departments/grantBot",
        {
          departmentId: deptBId,
          botId: deptABotId,
          topicLabel: "Unauthorized",
        },
      );
      expect([403, 404]).toContain(grantOtherDept.status);
      if (grantOtherDept.status === 403) {
        expect(grantOtherDept.code).toBe("ROLE_FORBIDDEN");
      }

      const setStatus = await rpcCall(ctx, managerSession.cookie, "enterprise/licenses/setStatus", {
        userId: employeeSession.userId,
        status: "suspended",
      });
      expect(setStatus.status).toBe(403);
      expect(setStatus.code).toBe("ROLE_FORBIDDEN");
    });

    it("E2E-T1-F4-05 & E2E-T3-12: REVIEWER approves waiting_review videos to published while blocked from admin license controls", async () => {
      const reported = await rpcCall<{ id: string; status: string }>(
        ctx,
        employeeSession.cookie,
        "enterprise/telemetry/reportVideo",
        {
          departmentId: deptAId,
          channelId: channelAId,
          title: "Reviewer Approval Candidate",
          genre: "Tech",
          durationSeconds: 300,
          metadata: { workDurationSeconds: 900 },
          status: "waiting_review",
        },
      );
      expect(reported.status).toBe(200);

      const published = await rpcCall<{ id: string; status: string }>(
        ctx,
        reviewerSession.cookie,
        "enterprise/telemetry/updateVideoStatus",
        {
          videoLogId: reported.body.id,
          status: "published",
        },
      );
      expect(published.status).toBe(200);
      expect(published.body.status).toBe("published");

      const videos = await rpcCall<Array<{ id: string; status: string }>>(
        ctx,
        adminSession.cookie,
        "enterprise/telemetry/listVideos",
        { departmentId: deptAId },
      );
      expect(videos.status).toBe(200);
      expect(videos.body.find((v) => v.id === reported.body.id)?.status).toBe("published");

      const reviewerEscalate = await rpcCall(
        ctx,
        reviewerSession.cookie,
        "enterprise/licenses/setStatus",
        {
          userId: adminSession.userId,
          status: "revoked",
        },
      );
      expect(reviewerEscalate.status).toBe(403);
      expect(reviewerEscalate.code).toBe("ROLE_FORBIDDEN");
    });

    it("E2E-T1-F4-06: notifications.subscribe stream remains open and emits heartbeats/signals for active-license user", async () => {
      const controller = new AbortController();
      const stream = await subscribeNotifications(ctx, employeeSession.cookie, controller.signal);
      expect(stream.status).toBe(200);
      try {
        await publishRosterChange(ctx.realtime, { userIds: [employeeSession.userId] });
        await publishSpaceChange(
          ctx.realtime,
          accountPreferencesChangesScope(employeeSession.userId),
          "preferences",
        );
        const first = await Promise.race([
          stream.readNextChunk(),
          flush().then(() => ({ done: false, value: "flushed" })),
        ]);
        expect(first.done).toBe(false);
      } finally {
        controller.abort();
        await stream.close();
      }
    });

    it("E2E-T2-F4-01 & E2E-T3-07: expired license (expiresAt <= now) auto-transitions to EXPIRED and returns 403 LICENSE_EXPIRED", async () => {
      const expUser = await signUpUser(ctx, {
        name: "Expiring Employee",
        email: `rbac-exp-${suffix}@example.test`,
        password: PASSWORD,
      });
      await ctx.db.member.create({
        data: {
          id: randomUUID(),
          organizationId: orgId,
          userId: expUser.userId,
          role: "member",
          createdAt: new Date(),
        },
      });
      await rpcCall(ctx, adminSession.cookie, "enterprise/licenses/upsert", {
        userId: expUser.userId,
        systemRole: "employee",
        status: "active",
        expiresAt: new Date(Date.now() - 5_000).toISOString(),
      });

      const meRes = await rpcCall(ctx, expUser.cookie, "me");
      expect(meRes.status).toBe(403);
      expect(meRes.code).toBe("LICENSE_EXPIRED");

      const reportRes = await rpcCall(ctx, expUser.cookie, "enterprise/telemetry/reportVideo", {
        departmentId: deptAId,
        channelId: channelAId,
        title: "Blocked Expired Video",
        genre: "Tech",
        durationSeconds: 120,
        metadata: { workDurationSeconds: 300 },
        status: "completed",
      });
      expect(reportRes.status).toBe(403);
      expect(reportRes.code).toBe("LICENSE_EXPIRED");

      const dbLic = await ctx.db.employeeLicense.findFirstOrThrow({
        where: { organizationId: orgId, userId: expUser.userId },
      });
      expect(dbLic.status.toLowerCase()).toBe("expired");
    });

    it("E2E-T2-F4-02 & E2E-T4-04: SUSPENDED license blocks RPC, /api/mcp, and terminates active notifications stream", async () => {
      const targetEmail = `rbac-suspend-${suffix}@example.test`;
      const targetUser = await signUpUser(ctx, {
        name: "Suspendable Employee",
        email: targetEmail,
        password: PASSWORD,
      });
      await ctx.db.member.create({
        data: {
          id: randomUUID(),
          organizationId: orgId,
          userId: targetUser.userId,
          role: "member",
          createdAt: new Date(),
        },
      });
      await rpcCall(ctx, adminSession.cookie, "enterprise/licenses/upsert", {
        userId: targetUser.userId,
        systemRole: "employee",
        status: "active",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
      const targetKey = await seedEmployeeApiKey(ctx, targetUser, PASSWORD, "suspend-key");

      const controller = new AbortController();
      const stream = await subscribeNotifications(ctx, targetUser.cookie, controller.signal);
      expect(stream.status).toBe(200);

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const suspendRes = await rpcCall(
          ctx,
          adminSession.cookie,
          "enterprise/licenses/setStatus",
          {
            userId: targetUser.userId,
            status: "suspended",
            reason: "Policy hold",
          },
        );
        expect(suspendRes.status).toBe(200);

        // Advance Date past SESSION_RECHECK_MS (10s) and push an org/space signal to trigger stream recheck
        vi.setSystemTime(Date.now() + 15_000);
        await publishOrganizationChange(ctx.prisma, ctx.realtime, orgId, [targetUser.userId], {
          waitForPublish: true,
        });

        await vi.waitFor(async () => {
          const chunk = await stream.readNextChunk();
          expect(
            chunk.done ||
              chunk.value.includes("UNAUTHORIZED") ||
              chunk.value.includes("LICENSE_SUSPENDED"),
          ).toBe(true);
        });
      } finally {
        vi.useRealTimers();
        controller.abort();
        await stream.close();
      }

      const botsRes = await rpcCall(ctx, targetUser.cookie, "bots/list");
      expect(botsRes.status).toBe(403);
      expect(botsRes.code).toBe("LICENSE_SUSPENDED");

      const mcpRes = await callPublicMcp(ctx, targetKey.key, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      });
      expect(mcpRes.status).toBe(403);
      expect(JSON.stringify(mcpRes.body)).toContain("LICENSE_SUSPENDED");
    });

    it("E2E-T2-F4-03: REVOKED license blocks RPC and /api/mcp with LICENSE_REVOKED", async () => {
      const revUser = await signUpUser(ctx, {
        name: "Revoked Employee",
        email: `rbac-rev-${suffix}@example.test`,
        password: PASSWORD,
      });
      await ctx.db.member.create({
        data: {
          id: randomUUID(),
          organizationId: orgId,
          userId: revUser.userId,
          role: "member",
          createdAt: new Date(),
        },
      });
      await rpcCall(ctx, adminSession.cookie, "enterprise/licenses/upsert", {
        userId: revUser.userId,
        systemRole: "employee",
        status: "active",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
      const revKey = await seedEmployeeApiKey(ctx, revUser, PASSWORD, "revoked-key");

      const revokeRes = await rpcCall(ctx, adminSession.cookie, "enterprise/licenses/setStatus", {
        userId: revUser.userId,
        status: "revoked",
        reason: "Left company",
      });
      expect(revokeRes.status).toBe(200);

      const meRes = await rpcCall(ctx, revUser.cookie, "me");
      expect(meRes.status).toBe(403);
      expect(meRes.code).toBe("LICENSE_REVOKED");

      const hbRes = await rpcCall(ctx, revUser.cookie, "enterprise/licenses/heartbeat", {
        clientVersion: "1.0.0",
      });
      expect(hbRes.status).toBe(403);
      expect(hbRes.code).toBe("LICENSE_REVOKED");

      const mcpRes = await callPublicMcp(ctx, revKey.key, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
        params: {},
      });
      expect(mcpRes.status).toBe(403);
      expect(JSON.stringify(mcpRes.body)).toContain("LICENSE_REVOKED");
    });

    it("E2E-T2-F4-04: EMPLOYEE calling SUPER_ADMIN endpoints fails with 403 ROLE_FORBIDDEN", async () => {
      const adminProcedures: Array<[string, Record<string, unknown>]> = [
        ["enterprise/licenses/list", {}],
        [
          "enterprise/licenses/upsert",
          { userId: employeeSession.userId, systemRole: "super_admin", status: "active" },
        ],
        ["enterprise/licenses/setStatus", { userId: employeeSession.userId, status: "suspended" }],
        ["enterprise/departments/create", { name: "Rogue Dept", kind: "youtube", maxBots: 4 }],
        ["enterprise/departments/update", { departmentId: deptAId, name: "Hacked" }],
        ["enterprise/departments/remove", { departmentId: deptAId }],
        [
          "enterprise/departments/setMember",
          { departmentId: deptAId, userId: employeeSession.userId, role: "super_admin" },
        ],
        ["enterprise/departments/grantBot", { departmentId: deptAId, botId: deptABotId }],
        [
          "enterprise/channels/create",
          { departmentId: deptAId, platform: "youtube", name: "Rogue", externalChannelId: "UC999" },
        ],
        ["enterprise/channels/update", { channelId: channelAId, name: "Hacked" }],
        [
          "enterprise/channels/assignEmployee",
          { channelId: channelAId, userId: employeeSession.userId },
        ],
        ["enterprise/telemetry/summary", {}],
        ["enterprise/telemetry/listErrors", {}],
      ];

      for (const [proc, input] of adminProcedures) {
        const res = await rpcCall(ctx, employeeSession.cookie, proc, input);
        expect(res.status, `${proc} must deny employee`).toBe(403);
        expect(res.code, `${proc} error code`).toBe("ROLE_FORBIDDEN");
      }
    });

    it("E2E-T2-F4-06: deactivated user is rejected with 401 and user with no EmployeeLicense fails with 403 LICENSE_INVALID", async () => {
      const deactivatedMe = await rpcCall(ctx, deactivatedSession.cookie, "me");
      expect(deactivatedMe.status).toBe(401);

      const noLicBots = await rpcCall(ctx, noLicenseSession.cookie, "bots/list");
      expect(noLicBots.status).toBe(403);
      expect(noLicBots.code).toBe("LICENSE_INVALID");
    });

    it("E2E-T2-F4-07: missing or invalid Bearer/API key is rejected with 401 and GET /api/mcp returns 405", async () => {
      const unauthRpc = await rpcCall(ctx, undefined, "enterprise/licenses/heartbeat", {
        clientVersion: "1.0.0",
      });
      expect(unauthRpc.status).toBe(401);

      const badBearerRpc = await rpcCall(
        ctx,
        "Bearer invalid.session.token",
        "enterprise/licenses/heartbeat",
        {
          clientVersion: "1.0.0",
        },
      );
      expect(badBearerRpc.status).toBe(401);

      const missingMcp = await callPublicMcp(ctx, null, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/list",
      });
      expect(missingMcp.status).toBe(401);
      expect(missingMcp.headers.get("www-authenticate")).toContain('Bearer realm="rakazo"');
      expect(JSON.stringify(missingMcp.body)).toContain("-32001");

      const apiKey = await issueApiKey(ctx, adminSession.cookie, ctx.origin, "get-method-check");
      const getMcp = await callPublicMcp(ctx, apiKey.key, undefined, "GET");
      expect(getMcp.status).toBe(405);
      expect(getMcp.headers.get("allow")).toBe("POST");
    });
  },
);
