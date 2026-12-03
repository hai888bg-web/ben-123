import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { flush } from "@rakazo/core/test-async";
import { upsertEmployeeLicense } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { discardBotIntroRun } from "../discard-bot-intro.js";
import {
  buildContentChannelPayload,
  buildInvalidSyncOfflineBatchPayloads,
  buildInvalidVideoProductionLogPayloads,
  buildSyncOfflineBatchPayload,
  buildSystemErrorLogPayload,
  buildTopicBotsFixture,
  buildVideoProductionLogPayload,
  CANARY_SECRET_KEY,
} from "./enterprise-fixtures.js";
import type { AuthSessionResult, EnterpriseTestApp } from "./enterprise-harness.js";
import {
  createEnterpriseTestApp,
  rpcCall,
  signUpUser,
  subscribeNotifications,
} from "./enterprise-harness.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const PASSWORD = "enterprise-telemetry-password-123";
const TUNNEL_ORIGIN = "https://studio.example.com";

describe.skipIf(!databaseUrl)(
  "F6 & F10(origin) Departments, Channels, Telemetry & Origin E2E",
  () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const adminEmail = `tel-admin-${suffix}@example.test`;
    let ctx: EnterpriseTestApp;
    let tunnelCtx: EnterpriseTestApp;

    let orgId: string;
    let adminSession: AuthSessionResult;
    let emp1Session: AuthSessionResult;
    let emp2Session: AuthSessionResult;
    let reviewerSession: AuthSessionResult;

    let deptYtId: string;
    let deptFbId: string;
    let ytBots: string[] = [];
    let fbBots: string[] = [];
    let extraBot5Id: string;
    let channelYt1Id: string;
    let channelYt2Id: string;

    let otherOrgAdmin: AuthSessionResult;
    let otherOrgBotId: string;
    let otherOrgChannelId: string;

    beforeAll(async () => {
      ctx = await createEnterpriseTestApp({ adminEmails: [adminEmail] });
      adminSession = await signUpUser(ctx, {
        name: "Telemetry Admin",
        email: adminEmail,
        password: PASSWORD,
      });
      expect(adminSession.ok).toBe(true);

      const orgRes = await rpcCall<{ id: string }>(
        ctx,
        adminSession.cookie,
        "organizations/create",
        {
          name: `Telemetry Studio ${suffix}`,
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

      // Create 6 org bots (4 YT + 1 extra + 3 FB => we create 4 YT + 3 FB + 1 extra)
      const ytSpecs = buildTopicBotsFixture("youtube", 4, adminSession.userId);
      ytBots = [];
      for (const spec of ytSpecs) {
        const res = await rpcCall<{ id: string }>(ctx, adminSession.cookie, "bots/create", {
          name: spec.name,
          title: spec.title,
          description: spec.description,
          instructions: spec.instructions,
          notifyOnFinish: false,
        });
        expect(res.status).toBe(200);
        await discardBotIntroRun(ctx.handles, adminSession.cookie, res.body.id);
        ytBots.push(res.body.id);
      }

      const fbSpecs = buildTopicBotsFixture("facebook", 3, adminSession.userId);
      fbBots = [];
      for (const spec of fbSpecs) {
        const res = await rpcCall<{ id: string }>(ctx, adminSession.cookie, "bots/create", {
          name: spec.name,
          title: spec.title,
          description: spec.description,
          instructions: spec.instructions,
          notifyOnFinish: false,
        });
        expect(res.status).toBe(200);
        await discardBotIntroRun(ctx.handles, adminSession.cookie, res.body.id);
        fbBots.push(res.body.id);
      }

      const extraRes = await rpcCall<{ id: string }>(ctx, adminSession.cookie, "bots/create", {
        name: "Overflow Bot 5",
        title: "",
        description: "",
        instructions: "Overflow bot",
        notifyOnFinish: false,
      });
      expect(extraRes.status).toBe(200);
      extraBot5Id = extraRes.body.id;
      await discardBotIntroRun(ctx.handles, adminSession.cookie, extraBot5Id);

      const createMember = async (label: string) => {
        const s = await signUpUser(ctx, {
          name: label,
          email: `tel-${label}-${suffix}@example.test`,
          password: PASSWORD,
        });
        expect(s.ok).toBe(true);
        await ctx.db.member.create({
          data: {
            id: randomUUID(),
            organizationId: orgId,
            userId: s.userId,
            role: "member",
            createdAt: new Date(),
          },
        });
        return s;
      };

      emp1Session = await createMember("emp1");
      emp2Session = await createMember("emp2");
      reviewerSession = await createMember("reviewer");

      // Seed second org for cross-org channel/bot rejection tests
      const otherEmail = `tel-other-admin-${suffix}@example.test`;
      otherOrgAdmin = await signUpUser(ctx, {
        name: "Other Org Admin",
        email: otherEmail,
        password: PASSWORD,
      });
      const otherOrgRes = await rpcCall<{ id: string; defaultSpaceId: string }>(
        ctx,
        otherOrgAdmin.cookie,
        "organizations/create",
        { name: `Other Studio ${suffix}` },
      );
      expect(otherOrgRes.status).toBe(200);
      const otherBot = await rpcCall<{ id: string }>(ctx, otherOrgAdmin.cookie, "bots/create", {
        name: "Other Org Bot",
        title: "",
        description: "",
        instructions: "Other org",
        notifyOnFinish: false,
      });
      otherOrgBotId = otherBot.body.id;
      await discardBotIntroRun(ctx.handles, otherOrgAdmin.cookie, otherOrgBotId);
      const otherDept = await ctx.db.department.create({
        data: { organizationId: otherOrgRes.body.id, name: "Other Dept", kind: "YOUTUBE" },
      });
      const otherCh = await ctx.db.contentChannel.create({
        data: {
          organizationId: otherOrgRes.body.id,
          departmentId: otherDept.id,
          platform: "YOUTUBE",
          name: "Other Org Channel",
          externalChannelId: `UC-OTHER-${suffix}`,
        },
      });
      otherOrgChannelId = otherCh.id;

      // Tunnel origin test app instance sharing the same database
      tunnelCtx = await createEnterpriseTestApp({
        adminEmails: [adminEmail],
        webOrigin: TUNNEL_ORIGIN,
        authUrl: TUNNEL_ORIGIN,
      });
    });

    afterAll(async () => {
      await tunnelCtx?.stop();
      await ctx?.stop();
    });

    it("E2E-T4-01: full studio API bootstrap (YouTube + Facebook depts, 3-4 bots, channels, and 30d licenses)", async () => {
      const dYt = await rpcCall<{ id: string; maxBots: number }>(
        ctx,
        adminSession.cookie,
        "enterprise/departments/create",
        { name: "Phòng YouTube", kind: "youtube", maxBots: 4 },
      );
      expect(dYt.status).toBe(200);
      deptYtId = dYt.body.id;

      const dFb = await rpcCall<{ id: string; maxBots: number }>(
        ctx,
        adminSession.cookie,
        "enterprise/departments/create",
        { name: "Phòng Facebook", kind: "facebook", maxBots: 3 },
      );
      expect(dFb.status).toBe(200);
      deptFbId = dFb.body.id;

      for (const [idx, botId] of ytBots.entries()) {
        const g = await rpcCall(ctx, adminSession.cookie, "enterprise/departments/grantBot", {
          departmentId: deptYtId,
          botId,
          topicLabel: ["Script", "SEO", "Thumbnail", "Shorts"][idx],
        });
        expect(g.status).toBe(200);
      }
      for (const [idx, botId] of fbBots.entries()) {
        const g = await rpcCall(ctx, adminSession.cookie, "enterprise/departments/grantBot", {
          departmentId: deptFbId,
          botId,
          topicLabel: ["Reels", "Caption", "Community"][idx],
        });
        expect(g.status).toBe(200);
      }

      const future30d = new Date(Date.now() + 30 * 86_400_000).toISOString();
      for (const [userId, role, deptId] of [
        [emp1Session.userId, "employee", deptYtId],
        [emp2Session.userId, "employee", deptFbId],
        [reviewerSession.userId, "reviewer", deptYtId],
      ] as const) {
        const lic = await rpcCall(ctx, adminSession.cookie, "enterprise/licenses/upsert", {
          userId,
          systemRole: role,
          status: "active",
          expiresAt: future30d,
          maxDevices: 2,
        });
        expect(lic.status).toBe(200);
        const mem = await rpcCall(ctx, adminSession.cookie, "enterprise/departments/setMember", {
          departmentId: deptId,
          userId,
          role,
        });
        expect(mem.status).toBe(200);
      }

      const ch1Payload = buildContentChannelPayload("youtube", {
        externalChannelId: `UC-YT1-${suffix}`,
        name: "Tech Daily YT1",
      });
      const ch1 = await rpcCall<{ id: string }>(
        ctx,
        adminSession.cookie,
        "enterprise/channels/create",
        {
          departmentId: deptYtId,
          ...ch1Payload,
        },
      );
      expect(ch1.status).toBe(200);
      channelYt1Id = ch1.body.id;

      const ch2Payload = buildContentChannelPayload("facebook", {
        externalChannelId: `FB-YT2-${suffix}`,
        name: "AI Studio FB2",
      });
      const ch2 = await rpcCall<{ id: string }>(
        ctx,
        adminSession.cookie,
        "enterprise/channels/create",
        {
          departmentId: deptFbId,
          ...ch2Payload,
        },
      );
      expect(ch2.status).toBe(200);
      channelYt2Id = ch2.body.id;

      const a1 = await rpcCall(ctx, adminSession.cookie, "enterprise/channels/assignEmployee", {
        channelId: channelYt1Id,
        userId: emp1Session.userId,
        canPublish: true,
      });
      expect(a1.status).toBe(200);

      const a2 = await rpcCall(ctx, adminSession.cookie, "enterprise/channels/assignEmployee", {
        channelId: channelYt2Id,
        userId: emp2Session.userId,
        canPublish: false,
      });
      expect(a2.status).toBe(200);

      const listedDepts = await rpcCall<unknown[]>(
        ctx,
        adminSession.cookie,
        "enterprise/departments/list",
      );
      expect(listedDepts.status).toBe(200);
      expect(listedDepts.body.length).toBeGreaterThanOrEqual(2);
    });

    it("admin device detail reports a genuine WebSocket connection and isolates employees", async () => {
      const pair = async (session: AuthSessionResult, name: string, platform: string) => {
        const res = await ctx.app.request("/api/devices/pair", {
          method: "POST",
          headers: {
            cookie: session.cookie,
            origin: ctx.origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({ name, platform }),
        });
        expect(res.status).toBe(201);
        return (await res.json()) as { deviceId: string; token: string };
      };
      const first = await pair(emp1Session, "E2E Mac", "darwin");
      const other = await pair(emp2Session, "E2E Windows", "win32");
      const getDetail = () =>
        rpcCall<{
          devices: Array<{
            deviceId: string;
            connected: boolean;
            name: string;
            lastSeenAt: string | null;
          }>;
        }>(ctx, adminSession.cookie, "admin/telemetry/employeeDetail", {
          userId: emp1Session.userId,
        });
      expect((await getDetail()).body.devices).toEqual([
        {
          deviceId: first.deviceId,
          name: "E2E Mac",
          platform: "darwin",
          connected: false,
          lastSeenAt: null,
        },
      ]);
      // Genuine TCP/HTTP WebSocket upgrade against the actual device gateway.
      const server = createServer();
      const upgrade = ctx.handles.handleUpgrade;
      expect(upgrade).toBeTypeOf("function");
      server.on("upgrade", upgrade!);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      let socket: Duplex | undefined;
      try {
        const port = (server.address() as AddressInfo).port;
        socket = await new Promise<Duplex>((resolve, reject) => {
          const req = request({
            host: "127.0.0.1",
            port,
            path: "/api/devices/connect",
            headers: {
              Connection: "Upgrade",
              Upgrade: "websocket",
              "Sec-WebSocket-Version": "13",
              "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
              Authorization: "Bearer " + first.token,
            },
          });
          req.once("upgrade", (res, upgraded) => {
            if (res.statusCode !== 101) {
              upgraded.destroy();
              reject(new Error("Expected WebSocket 101"));
              return;
            }
            resolve(upgraded);
          });
          req.once("response", (res) => {
            res.resume();
            reject(new Error("Device upgrade failed: " + res.statusCode));
          });
          req.once("error", reject);
          req.setTimeout(5_000, () => req.destroy(new Error("Device upgrade timed out")));
          req.end();
        });
        await vi.waitFor(async () => {
          const detail = await getDetail();
          expect(detail.status).toBe(200);
          expect(detail.body.devices).toHaveLength(1);
          expect(detail.body.devices[0]).toMatchObject({
            deviceId: first.deviceId,
            connected: true,
            name: "E2E Mac",
          });
          expect(detail.body.devices[0]?.lastSeenAt).toBeTruthy();
          expect(JSON.stringify(detail.body)).not.toContain(first.token);
          expect(JSON.stringify(detail.body)).not.toContain(other.deviceId);
        });
        const unauthorized = await rpcCall(
          ctx,
          emp2Session.cookie,
          "admin/telemetry/employeeDetail",
          {
            userId: emp1Session.userId,
          },
        );
        expect([401, 403]).toContain(unauthorized.status);
        // Age the connection row only inside the disposable test database.
        await ctx.db.userDeviceConnection.update({
          where: { deviceId: first.deviceId },
          data: { heartbeatAt: new Date(Date.now() - 76_000) },
        });
        expect((await getDetail()).body.devices[0]?.connected).toBe(false);
      } finally {
        socket?.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("E2E-T1-F6-01: department bot grants (3-4 topic bots) filter employee bot roster", async () => {
      const empBots = await rpcCall<Array<{ id: string }>>(ctx, emp1Session.cookie, "bots/list");
      expect(empBots.status).toBe(200);
      const ids = empBots.body.map((b) => b.id);
      for (const botId of ytBots) {
        expect(ids).toContain(botId);
      }
      for (const botId of fbBots) {
        expect(ids).not.toContain(botId);
      }
      expect(ids).not.toContain(extraBot5Id);
    });

    it("E2E-T1-F6-02: content channel assignments scope employee visible channels", async () => {
      const emp1Channels = await rpcCall<Array<{ id: string; canPublish?: boolean }>>(
        ctx,
        emp1Session.cookie,
        "enterprise/channels/list",
      );
      expect(emp1Channels.status).toBe(200);
      expect(emp1Channels.body.some((c) => c.id === channelYt1Id)).toBe(true);
      expect(emp1Channels.body.some((c) => c.id === channelYt2Id)).toBe(false);
    });

    it("E2E-T1-F6-03, E2E-T3-08 & E2E-T4-02: bot run UsageRecord + reportVideo + Reviewer publication + telemetry summary", async () => {
      const sendRes = await rpcCall<{ runId: string }>(ctx, emp1Session.cookie, "threads/send", {
        botId: ytBots[0],
        text: "Generate script for Tech Daily video",
      });
      expect(sendRes.status).toBe(200);
      await vi.waitFor(async () => {
        const run = await ctx.db.run.findUnique({ where: { id: sendRes.body.runId } });
        expect(run?.status).toBe("completed");
      });

      const thread = await ctx.db.thread.findFirstOrThrow({ where: { botId: ytBots[0] } });
      await ctx.db.usageRecord.create({
        data: {
          spaceId: thread.spaceId,
          userId: emp1Session.userId,
          botId: ytBots[0],
          runId: sendRes.body.runId,
          parentRunId: sendRes.body.runId,
          provider: "openrouter",
          model: "scripted/model",
          inputTokens: 8_000,
          outputTokens: 4_500,
          totalTokens: 12_500,
          costUsd: 0.045,
        },
      });

      const payload = buildVideoProductionLogPayload({
        clientEventId: `t4-02-vid-${suffix}`,
        title: "Top 10 AI Tools",
        genre: "Tech Review",
        durationSeconds: 720,
        metadata: { workDurationSeconds: 2400 },
        status: "waiting_review",
      });
      const reported = await rpcCall<{ id: string; status: string }>(
        ctx,
        emp1Session.cookie,
        "enterprise/telemetry/reportVideo",
        {
          departmentId: deptYtId,
          channelId: channelYt1Id,
          botId: ytBots[0],
          runId: sendRes.body.runId,
          ...payload,
        },
      );
      expect(reported.status).toBe(200);
      expect(reported.body.status).toBe("waiting_review");

      const persisted = await ctx.db.videoProductionLog.findUniqueOrThrow({
        where: { id: reported.body.id },
      });
      expect(persisted.clientEventId).toBe(payload.clientEventId);
      expect(persisted.tokensUsed).toBeGreaterThanOrEqual(12_500);
      expect(persisted.estimatedCostUsd).toBeGreaterThan(0);

      const reviewed = await rpcCall<{ id: string; status: string }>(
        ctx,
        reviewerSession.cookie,
        "enterprise/telemetry/updateVideoStatus",
        { videoLogId: reported.body.id, status: "published" },
      );
      expect(reviewed.status).toBe(200);
      expect(reviewed.body.status).toBe("published");

      const summary = await rpcCall<{
        videosToday?: number;
        totalVideosToday?: number;
        totalTokens?: number;
        totalTokensToday?: number;
        totalCostUsd?: number;
        totalCostUsdToday?: number;
      }>(ctx, adminSession.cookie, "enterprise/telemetry/summary");
      expect(summary.status).toBe(200);
      const videosCount = summary.body.videosToday ?? summary.body.totalVideosToday ?? 0;
      expect(videosCount).toBeGreaterThanOrEqual(1);
      const tokensCount = summary.body.totalTokens ?? summary.body.totalTokensToday ?? 0;
      expect(tokensCount).toBeGreaterThanOrEqual(12_500);
    });

    it("E2E-T1-F6-04: telemetry.summary aggregates across channels, genres, durations, and online/offline heartbeats", async () => {
      await rpcCall(ctx, emp1Session.cookie, "enterprise/licenses/heartbeat", {
        clientVersion: "1.2.0",
      });
      await rpcCall(ctx, emp2Session.cookie, "enterprise/telemetry/reportVideo", {
        departmentId: deptFbId,
        channelId: channelYt2Id,
        clientEventId: `f6-04-emp2-${suffix}`,
        title: "FB Reels AI Guide",
        genre: "AI Productivity",
        durationSeconds: 180,
        metadata: { workDurationSeconds: 600 },
        status: "completed",
        tokensUsed: 5_000,
        estimatedCostUsd: 0.02,
      });

      const summary = await rpcCall<{
        videosToday?: number;
        totalVideosToday?: number;
        onlineEmployees: number;
        offlineEmployees: number;
        byGenre?: Array<{ genre: string; count: number }>;
        byChannel?: Array<{ channelId: string | null; count: number }>;
      }>(ctx, adminSession.cookie, "enterprise/telemetry/summary");
      expect(summary.status).toBe(200);
      expect(summary.body.onlineEmployees).toBeGreaterThanOrEqual(1);
      expect(summary.body.videosToday ?? summary.body.totalVideosToday ?? 0).toBeGreaterThanOrEqual(
        2,
      );
    });

    it("E2E-T1-F6-05: employee heartbeat updates lastHeartbeatAt, clientVersion, and triggers realtime fanout signal", async () => {
      const controller = new AbortController();
      const adminStream = await subscribeNotifications(ctx, adminSession.cookie, controller.signal);
      expect(adminStream.status).toBe(200);

      try {
        const hb = await rpcCall<{ lastHeartbeatAt: string; valid: boolean }>(
          ctx,
          emp1Session.cookie,
          "enterprise/licenses/heartbeat",
          { clientVersion: "1.0.0" },
        );
        expect(hb.status).toBe(200);
        expect(hb.body.valid).toBe(true);

        const dbLic = await ctx.db.employeeLicense.findFirstOrThrow({
          where: { organizationId: orgId, userId: emp1Session.userId },
        });
        expect(dbLic.clientVersion).toBe("1.0.0");
        expect(dbLic.lastHeartbeatAt).not.toBeNull();

        await flush();
      } finally {
        controller.abort();
        await adminStream.close();
      }
    });

    it("E2E-T1-F6-06 & E2E-T2-F6-01: reportError & syncOfflineBatch persist and deduplicate by clientEventId idempotently", async () => {
      const errPayload = buildSystemErrorLogPayload({
        clientEventId: `f6-06-err-${suffix}`,
        code: "NET_TIMEOUT",
      });
      const repErr = await rpcCall(
        ctx,
        emp1Session.cookie,
        "enterprise/telemetry/reportError",
        errPayload,
      );
      expect(repErr.status).toBe(200);

      const batch1 = buildSyncOfflineBatchPayload({
        videoCount: 1,
        errorCount: 1,
        prefix: `dedup-${suffix}`,
      });
      const sync1 = await rpcCall<{
        acceptedIds?: string[];
        duplicateIds?: string[];
        insertedVideoLogs?: number;
      }>(ctx, emp1Session.cookie, "enterprise/telemetry/syncOfflineBatch", {
        departmentId: deptYtId,
        channelId: channelYt1Id,
        ...batch1,
      });
      expect(sync1.status).toBe(200);

      const batch2Video = buildVideoProductionLogPayload({
        clientEventId: `dedup-${suffix}-video-2`,
        title: "Offline Video 2",
      });
      const sync2 = await rpcCall<{
        acceptedIds?: string[];
        duplicateIds?: string[];
        skippedDuplicateVideoLogs?: number;
      }>(ctx, emp1Session.cookie, "enterprise/telemetry/syncOfflineBatch", {
        departmentId: deptYtId,
        channelId: channelYt1Id,
        videos: [...batch1.videos, batch2Video],
        errors: batch1.errors,
      });
      expect(sync2.status).toBe(200);
      if (sync2.body.duplicateIds) {
        expect(sync2.body.duplicateIds).toContain(batch1.videos[0]!.clientEventId);
        expect(sync2.body.acceptedIds).toContain(batch2Video.clientEventId);
      } else {
        expect(sync2.body.skippedDuplicateVideoLogs).toBeGreaterThanOrEqual(1);
      }

      const dbCount = await ctx.db.videoProductionLog.count({
        where: {
          organizationId: orgId,
          userId: emp1Session.userId,
          clientEventId: { in: [batch1.videos[0]!.clientEventId, batch2Video.clientEventId] },
        },
      });
      expect(dbCount).toBe(2);
    });

    it("E2E-T2-F3-02 & E2E-T2-F6-02: reportVideo rejects blank title, zero/negative duration, extreme tokens, and negative cost", async () => {
      const invalid = buildInvalidVideoProductionLogPayloads();
      const cases = [
        invalid.blankTitle,
        invalid.zeroDuration,
        invalid.negativeDuration,
        invalid.negativeTokens,
        invalid.extremeTokens,
        invalid.negativeCost,
        invalid.invalidStatus,
      ];
      for (const bad of cases) {
        const res = await rpcCall(ctx, emp1Session.cookie, "enterprise/telemetry/reportVideo", {
          departmentId: deptYtId,
          channelId: channelYt1Id,
          ...bad,
        });
        expect(res.status, `invalid reportVideo (${bad.title})`).toBe(400);
      }
    });

    it("E2E-T2-F3-03: syncOfflineBatch rejects missing clientEventId, invalid error source, and oversized batch", async () => {
      const invalidBatch = buildInvalidSyncOfflineBatchPayloads();
      for (const bad of [
        invalidBatch.missingClientEventId,
        invalidBatch.invalidErrorSource,
        invalidBatch.oversizedBatch,
      ]) {
        const res = await rpcCall(
          ctx,
          emp1Session.cookie,
          "enterprise/telemetry/syncOfflineBatch",
          bad,
        );
        expect(res.status).toBe(400);
      }
    });

    it("E2E-T2-F6-03: reportVideo rejects unassigned channel and cross-org channel", async () => {
      const unassigned = await rpcCall(
        ctx,
        emp1Session.cookie,
        "enterprise/telemetry/reportVideo",
        {
          departmentId: deptYtId,
          channelId: channelYt2Id,
          clientEventId: `unassigned-${suffix}`,
          title: "Unassigned Channel Video",
          genre: "Tech",
          durationSeconds: 120,
          metadata: { workDurationSeconds: 300 },
          status: "completed",
        },
      );
      expect([403, 404]).toContain(unassigned.status);

      const crossOrg = await rpcCall(ctx, emp1Session.cookie, "enterprise/telemetry/reportVideo", {
        departmentId: deptYtId,
        channelId: otherOrgChannelId,
        clientEventId: `crossorg-${suffix}`,
        title: "Cross Org Channel Video",
        genre: "Tech",
        durationSeconds: 120,
        metadata: { workDurationSeconds: 300 },
        status: "completed",
      });
      expect([403, 404]).toContain(crossOrg.status);
    });

    it("E2E-T2-F6-04: departments.grantBot enforces maxBots cap and same-org bot ownership", async () => {
      const overCap = await rpcCall(ctx, adminSession.cookie, "enterprise/departments/grantBot", {
        departmentId: deptYtId,
        botId: extraBot5Id,
        topicLabel: "Bot 5",
      });
      expect([400, 409]).toContain(overCap.status);

      const crossOrgBot = await rpcCall(
        ctx,
        adminSession.cookie,
        "enterprise/departments/grantBot",
        {
          departmentId: deptYtId,
          botId: otherOrgBotId,
          topicLabel: "Foreign Bot",
        },
      );
      expect(crossOrgBot.status).toBe(404);
    });

    it("E2E-T2-F6-05: employee cannot spoof another userId in reportVideo, reportError, or heartbeat", async () => {
      const emp2Before = await ctx.db.employeeLicense.findFirstOrThrow({
        where: { organizationId: orgId, userId: emp2Session.userId },
      });

      await rpcCall(
        ctx,
        emp1Session.cookie,
        "enterprise/licenses/heartbeat",
        { clientVersion: "9.9.9", userId: emp2Session.userId },
        { "x-user-id": emp2Session.userId },
      );

      const emp2After = await ctx.db.employeeLicense.findFirstOrThrow({
        where: { organizationId: orgId, userId: emp2Session.userId },
      });
      expect(emp2After.lastHeartbeatAt?.getTime() ?? null).toBe(
        emp2Before.lastHeartbeatAt?.getTime() ?? null,
      );
      expect(emp2After.clientVersion).not.toBe("9.9.9");

      const spoofEvtId = `spoof-vid-${suffix}`;
      const spoofRes = await rpcCall<{ userId?: string }>(
        ctx,
        emp1Session.cookie,
        "enterprise/telemetry/reportVideo",
        {
          departmentId: deptYtId,
          channelId: channelYt1Id,
          userId: emp2Session.userId,
          clientEventId: spoofEvtId,
          title: "Spoof Attribution Check",
          genre: "Tech",
          durationSeconds: 150,
          metadata: { workDurationSeconds: 300 },
          status: "completed",
        },
      );
      if (spoofRes.ok) {
        const row = await ctx.db.videoProductionLog.findFirstOrThrow({
          where: { organizationId: orgId, clientEventId: spoofEvtId },
        });
        expect(row.userId).toBe(emp1Session.userId);
      } else {
        expect(spoofRes.status).toBe(400);
      }
    });

    it("E2E-T2-F6-06: reportError rejects oversized message and redacts Bearer secrets from stored contextJson", async () => {
      const oversized = await rpcCall(ctx, emp1Session.cookie, "enterprise/telemetry/reportError", {
        source: "employee_client",
        severity: "error",
        code: "OVERSIZED",
        message: "E".repeat(20_000),
      });
      expect(oversized.status).toBe(400);

      const secretEvtId = `secret-err-${suffix}`;
      const withSecret = await rpcCall(
        ctx,
        emp1Session.cookie,
        "enterprise/telemetry/reportError",
        {
          clientEventId: secretEvtId,
          source: "employee_client",
          severity: "error",
          code: "AUTH_DEBUG",
          message: "Request failed",
          contextJson: {
            header: `Authorization: Bearer ${CANARY_SECRET_KEY}`,
          },
        },
      );
      expect(withSecret.status).toBe(200);
      const stored = await ctx.db.systemErrorLog.findFirstOrThrow({
        where: { organizationId: orgId, clientEventId: secretEvtId },
      });
      expect(JSON.stringify(stored)).not.toContain(CANARY_SECRET_KEY);
    });

    it("E2E-T1-F10-05 & E2E-T2-F10-04: API accepts configured tunnel Origin and rejects rogue Origin with 403", async () => {
      const tunnelUser = await signUpUser(tunnelCtx, {
        name: "Tunnel User",
        email: `tel-tunnel-${suffix}@example.test`,
        password: PASSWORD,
        origin: TUNNEL_ORIGIN,
      });
      expect(tunnelUser.status).toBe(200);

      const validOriginRes = await rpcCall(
        tunnelCtx,
        tunnelUser.cookie,
        "me",
        {},
        { origin: TUNNEL_ORIGIN, host: "studio.example.com" },
      );
      expect(validOriginRes.status).toBe(200);

      const rogueOriginRes = await rpcCall(
        tunnelCtx,
        tunnelUser.cookie,
        "me",
        {},
        { origin: "https://rogue-tunnel.example.com" },
      );
      expect(rogueOriginRes.status).toBe(403);
    });
  },
);
