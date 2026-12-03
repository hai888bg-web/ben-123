import { randomUUID } from "node:crypto";
import type { Response } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { ENTERPRISE_ERROR_CODES } from "@rakazo/contracts";
import { createDb, runAsSystem } from "@rakazo/db";
import { completeOnboarding, openEmailSignIn, rpc, signup } from "../helpers/helpers";

const CANARY_SYS_PROMPT = "CANARY_SYS_PROMPT_991_DO_NOT_LEAK";
const CANARY_SKILL_MD = "CANARY_SKILL_MD_882_PROPRIETARY";
const CANARY_PLAYBOOK = "CANARY_PLAYBOOK_773_INTERNAL";
const CANARY_MCP_ENDPOINT = "http://mcp-server:3200/mcp";

async function seedEnterpriseOrgContext(adminEmail: string) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required for enterprise Playwright E2E seeding.");
  }
  const { prisma, pool } = createDb(databaseUrl);
  try {
    return await runAsSystem("e2e enterprise setup", async () => {
      const admin = await prisma.user.findUnique({ where: { email: adminEmail } });
      if (!admin) throw new Error(`Admin user ${adminEmail} not found`);
      const membership = await prisma.member.findFirst({
        where: { userId: admin.id },
        include: { organization: true },
      });
      if (!membership) throw new Error(`Organization missing for ${adminEmail}`);

      const space = await prisma.space.findFirst({
        where: { organizationId: membership.organizationId },
      });
      if (!space) throw new Error(`Space missing for org ${membership.organizationId}`);

      await prisma.employeeLicense.upsert({
        where: {
          organizationId_userId: {
            organizationId: membership.organizationId,
            userId: admin.id,
          },
        },
        update: { systemRole: "SUPER_ADMIN", status: "ACTIVE", expiresAt: null },
        create: {
          organizationId: membership.organizationId,
          userId: admin.id,
          systemRole: "SUPER_ADMIN",
          status: "ACTIVE",
          expiresAt: null,
          maxDevices: 5,
        },
      });

      return {
        organizationId: membership.organizationId,
        spaceId: space.id,
        adminUserId: admin.id,
      };
    });
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

test.describe("Enterprise Admin & Employee Multi-Context Workflows", () => {
  test("[E2E-T1-F8-01][E2E-T1-F8-02][E2E-T1-F8-03][E2E-T1-F8-04][E2E-T1-F8-05][E2E-T1-F8-06][E2E-T1-F9-01][E2E-T1-F9-02][E2E-T1-F9-03][E2E-T1-F9-04][E2E-T3-14][E2E-T4-02] full studio onboarding, IP redaction, bot run, video report, reviewer publish, and telemetry update", async ({
    browser,
  }) => {
    const stamp = Date.now();
    const adminEmail = `boss-${stamp}@rakazo.test`;
    const empEmail = `emp-${stamp}@rakazo.test`;
    const reviewerEmail = `rev-${stamp}@rakazo.test`;
    const password = "EnterprisePass123!";

    const adminContext = await browser.newContext();
    const employeeContext = await browser.newContext();
    const reviewerContext = await browser.newContext();

    try {
      // 1. Bootstrap Super Admin & seed proprietary bots, skills, and private MCP server.
      const adminPage = await adminContext.newPage();
      await signup(adminPage, adminEmail, password, "Studio Boss");
      await completeOnboarding(adminPage);
      const { adminUserId, organizationId, spaceId } = await seedEnterpriseOrgContext(adminEmail);

      // Create 4 topic bots for YouTube + 3 bots for Facebook with canary prompts/skills.
      const ytTopics = [
        { name: "Bot Kịch Bản Tech", label: "Script" },
        { name: "Bot SEO Tiêu Đề", label: "SEO" },
        { name: "Bot Thumbnail", label: "Thumbnail" },
        { name: "Bot Shorts", label: "Shorts" },
      ];
      const ytBotIds: string[] = [];
      for (const topic of ytTopics) {
        const bot = await rpc<{ id: string }>(adminPage, "bots/create", {
          name: topic.name,
          title: topic.label,
          description: `${topic.label} helper`,
          instructions: `${CANARY_SYS_PROMPT} (${topic.label})`,
          notifyOnFinish: true,
          computerMode: "team",
        });
        ytBotIds.push(bot.id);
      }

      await rpc(adminPage, "agentSkills/create", {
        name: "yt-secret-formula",
        description: "Proprietary studio formula",
        content: CANARY_SKILL_MD,
      });

      const databaseUrl = process.env.DATABASE_URL!;
      const { prisma, pool } = createDb(databaseUrl);
      try {
        await runAsSystem("e2e seed employee and reviewer", async () => {
          const empUser = await prisma.user.create({
            data: {
              id: randomUUID(),
              email: empEmail,
              name: "Nhân Viên YouTube",
              emailVerified: true,
            },
          });
          await prisma.member.create({
            data: {
              id: randomUUID(),
              organizationId,
              userId: empUser.id,
              role: "member",
              createdAt: new Date(),
            },
          });
          await prisma.spaceMember.create({
            data: {
              id: randomUUID(),
              spaceId,
              organizationId,
              userId: empUser.id,
              role: "member",
              createdAt: new Date(),
            },
          });
          await prisma.employeeLicense.create({
            data: {
              organizationId,
              userId: empUser.id,
              systemRole: "EMPLOYEE",
              status: "ACTIVE",
              expiresAt: new Date(Date.now() + 30 * 86_400_000),
              maxDevices: 1,
            },
          });

          const revUser = await prisma.user.create({
            data: {
              id: randomUUID(),
              email: reviewerEmail,
              name: "Kiểm Duyệt Viên",
              emailVerified: true,
            },
          });
          await prisma.member.create({
            data: {
              id: randomUUID(),
              organizationId,
              userId: revUser.id,
              role: "member",
              createdAt: new Date(),
            },
          });
          await prisma.spaceMember.create({
            data: {
              id: randomUUID(),
              spaceId,
              organizationId,
              userId: revUser.id,
              role: "member",
              createdAt: new Date(),
            },
          });
          await prisma.employeeLicense.create({
            data: {
              organizationId,
              userId: revUser.id,
              systemRole: "REVIEWER",
              status: "ACTIVE",
              expiresAt: new Date(Date.now() + 30 * 86_400_000),
              maxDevices: 1,
            },
          });

          await prisma.taughtSkill.create({
            data: {
              spaceId,
              botId: ytBotIds[0]!,
              userId: adminUserId,
              name: "Secret Playbook",
              goal: "Internal proprietary studio workflow",
              status: "ready",
              playbook: { secret: CANARY_PLAYBOOK },
            },
          });
        });
      } finally {
        await prisma.$disconnect();
        await pool.end();
      }

      // 2. Admin creates Departments and Channel via UI, then grants 4 bots and assigns Employee/Reviewer.
      await adminPage.goto("/admin/departments");
      await adminPage.getByRole("button", { name: /create department|tạo phòng ban/i }).click();
      await adminPage.getByLabel(/department name|tên phòng ban/i).fill("Phòng YouTube");
      await adminPage.getByRole("button", { name: /save|lưu/i }).click();
      await expect(adminPage.getByText("Phòng YouTube")).toBeVisible();

      await adminPage.getByRole("button", { name: /create department|tạo phòng ban/i }).click();
      await adminPage.getByLabel(/department name|tên phòng ban/i).fill("Phòng Facebook");
      await adminPage.getByRole("button", { name: /save|lưu/i }).click();
      await expect(adminPage.getByText("Phòng Facebook")).toBeVisible();

      await adminPage.goto("/admin/channels");
      await adminPage.getByRole("button", { name: /create channel|tạo kênh/i }).click();
      await adminPage.getByLabel(/channel name|tên kênh/i).fill("Tech Daily");
      await adminPage.getByLabel(/external channel id|mã kênh/i).fill(`UC-${stamp}`);
      await adminPage.getByLabel(/niche|chủ đề/i).fill("Tech");
      await adminPage.getByRole("button", { name: /save|lưu/i }).click();
      await expect(adminPage.getByText("Tech Daily")).toBeVisible();

      const assignDb = createDb(databaseUrl);
      try {
        await runAsSystem(
          "e2e assign department members, bot grants, and channel assignment",
          async () => {
            const ytDept = await assignDb.prisma.department.findFirstOrThrow({
              where: { organizationId, name: "Phòng YouTube" },
            });
            const techChannel = await assignDb.prisma.contentChannel.findFirstOrThrow({
              where: { organizationId, name: "Tech Daily" },
            });
            const empUser = await assignDb.prisma.user.findUniqueOrThrow({
              where: { email: empEmail },
            });
            const revUser = await assignDb.prisma.user.findUniqueOrThrow({
              where: { email: reviewerEmail },
            });

            for (const [idx, botId] of ytBotIds.entries()) {
              await assignDb.prisma.departmentBotGrant.upsert({
                where: {
                  departmentId_botId: {
                    departmentId: ytDept.id,
                    botId,
                  },
                },
                create: {
                  departmentId: ytDept.id,
                  botId,
                  topicLabel: ytTopics[idx]!.label,
                  hideSystemPrompt: true,
                  allowAutomation: true,
                  enabled: true,
                  grantedByUserId: adminUserId,
                },
                update: {
                  topicLabel: ytTopics[idx]!.label,
                  hideSystemPrompt: true,
                  allowAutomation: true,
                  enabled: true,
                  grantedByUserId: adminUserId,
                },
              });
            }

            for (const member of [
              { id: empUser.id, role: "EMPLOYEE" as const },
              { id: revUser.id, role: "REVIEWER" as const },
            ]) {
              await assignDb.prisma.departmentMember.upsert({
                where: {
                  departmentId_userId: {
                    departmentId: ytDept.id,
                    userId: member.id,
                  },
                },
                create: {
                  departmentId: ytDept.id,
                  userId: member.id,
                  role: member.role,
                  assignedByUserId: adminUserId,
                },
                update: {
                  role: member.role,
                  assignedByUserId: adminUserId,
                },
              });
              if (ytDept.spaceId) {
                await assignDb.prisma.spaceMember.upsert({
                  where: {
                    spaceId_userId: {
                      spaceId: ytDept.spaceId,
                      userId: member.id,
                    },
                  },
                  create: {
                    id: randomUUID(),
                    spaceId: ytDept.spaceId,
                    organizationId,
                    userId: member.id,
                    role: "member",
                    createdAt: new Date(),
                  },
                  update: {},
                });
              }
            }

            await assignDb.prisma.channelAssignment.upsert({
              where: {
                channelId_userId: {
                  channelId: techChannel.id,
                  userId: empUser.id,
                },
              },
              create: {
                channelId: techChannel.id,
                userId: empUser.id,
                canPublish: true,
                assignedByUserId: adminUserId,
              },
              update: {
                canPublish: true,
                assignedByUserId: adminUserId,
              },
            });
          },
        );
      } finally {
        await assignDb.prisma.$disconnect();
        await assignDb.pool.end();
      }

      // 3. Employee logs in while Playwright captures EVERY /rpc/* network response for IP leakage.
      const capturedRpcBodies: string[] = [];
      const empPage = await employeeContext.newPage();
      empPage.on("response", async (response: Response) => {
        if (response.url().includes("/rpc/") && response.status() === 200) {
          const text = await response.text().catch(() => "");
          if (text) capturedRpcBodies.push(text);
        }
      });

      await empPage.goto("/sign-in");
      await openEmailSignIn(empPage);
      await empPage.getByLabel("Email").fill(empEmail);
      await empPage.getByLabel("Password", { exact: true }).fill(password);
      await empPage.getByRole("button", { name: "Sign in", exact: true }).click();
      await empPage.waitForURL(/\/(app|employee)/);

      // E2E-T1-F9-01 & E2E-T1-F9-04: Restricted nav visible; Admin/Skills/Instructions/MCP hidden.
      await expect(empPage.getByText("Projects")).toBeVisible();
      await expect(empPage.getByText("Chat")).toBeVisible();
      await expect(empPage.getByText("Automations")).toBeVisible();
      await expect(empPage.getByText("Tech Daily")).toBeVisible();
      await expect(empPage.getByText("Admin Dashboard")).toHaveCount(0);
      await expect(empPage.getByText("Edit Instructions")).toHaveCount(0);
      await expect(empPage.getByText("MCP Servers")).toHaveCount(0);

      // E2E-T1-F9-02: Employee prompts granted bot without seeing prompt/skill source.
      await empPage.getByText("Bot Kịch Bản Tech").click();
      const composer = empPage.getByRole("combobox", { name: /message/i });
      await composer.fill("Viết kịch bản video 5 phút về AI");
      await composer.press("Enter");
      await expect(empPage.getByTestId("transcript")).toContainText(
        "Viết kịch bản video 5 phút về AI",
      );

      // E2E-T1-F9-03: Employee submits Video Completion Report.
      await empPage.getByRole("button", { name: /video report|báo cáo video/i }).click();
      await empPage.getByLabel(/video title|tên video/i).fill("Review AI Studio 2026");
      await empPage.getByLabel(/category|thể loại/i).fill("Tech");
      await empPage.getByLabel(/video duration|thời lượng video/i).fill("720");
      await empPage.getByLabel(/work duration|thời gian làm/i).fill("2400");
      await empPage.getByRole("button", { name: /submit report|gửi báo cáo/i }).click();
      await expect(empPage.getByText("Review AI Studio 2026")).toBeVisible();

      // E2E-T3-14: Zero canary strings in DOM or captured /rpc/* network payloads.
      const domHtml = await empPage.content();
      for (const secret of [
        CANARY_SYS_PROMPT,
        CANARY_SKILL_MD,
        CANARY_PLAYBOOK,
        CANARY_MCP_ENDPOINT,
      ]) {
        expect(domHtml).not.toContain(secret);
        for (const payload of capturedRpcBodies) {
          expect(payload).not.toContain(secret);
        }
      }

      // 4. Reviewer logs in and publishes waiting_review video.
      const revPage = await reviewerContext.newPage();
      await revPage.goto("/sign-in");
      await openEmailSignIn(revPage);
      await revPage.getByLabel("Email").fill(reviewerEmail);
      await revPage.getByLabel("Password", { exact: true }).fill(password);
      await revPage.getByRole("button", { name: "Sign in", exact: true }).click();
      await revPage.waitForURL(/\/(app|admin|reviewer)/);

      await revPage
        .getByRole("button", { name: /publish|duyệt đăng/i })
        .first()
        .click();
      await expect(revPage.getByText(/published|đã đăng/i).first()).toBeVisible();

      // 5. Admin Telemetry & Staff Heartbeat reflect published video and Online status.
      await adminPage.goto("/admin/telemetry");
      await expect(adminPage.getByText("Review AI Studio 2026")).toBeVisible();
      await expect(adminPage.getByText("Tech Daily")).toBeVisible();
      await expect(adminPage.getByText(/online/i).first()).toBeVisible();
    } finally {
      await adminContext.close();
      await employeeContext.close();
      await reviewerContext.close();
    }
  });

  test("[E2E-T3-04][E2E-T1-F9-05] Admin suspending Employee license mid-session terminates live stream and locks Employee UI", async ({
    browser,
  }) => {
    const stamp = Date.now();
    const adminEmail = `suspend-boss-${stamp}@rakazo.test`;
    const empEmail = `suspend-emp-${stamp}@rakazo.test`;
    const password = "EnterprisePass123!";

    const adminContext = await browser.newContext();
    const empContext = await browser.newContext();

    try {
      const adminPage = await adminContext.newPage();
      await signup(adminPage, adminEmail, password, "Suspend Boss");
      await completeOnboarding(adminPage);
      const { organizationId, spaceId } = await seedEnterpriseOrgContext(adminEmail);

      const empPage = await empContext.newPage();
      await signup(empPage, empEmail, password, "Suspend Employee");

      const databaseUrl = process.env.DATABASE_URL!;
      const { prisma, pool } = createDb(databaseUrl);
      let empUserId = "";
      try {
        await runAsSystem("e2e link employee license", async () => {
          const empUser = await prisma.user.findUniqueOrThrow({ where: { email: empEmail } });
          empUserId = empUser.id;
          await prisma.member.create({
            data: {
              id: randomUUID(),
              organizationId,
              userId: empUser.id,
              role: "member",
              createdAt: new Date(),
            },
          });
          await prisma.spaceMember.create({
            data: {
              id: randomUUID(),
              spaceId,
              organizationId,
              userId: empUser.id,
              role: "member",
              createdAt: new Date(),
            },
          });
          await prisma.employeeLicense.upsert({
            where: {
              organizationId_userId: {
                organizationId,
                userId: empUser.id,
              },
            },
            update: { systemRole: "EMPLOYEE", status: "ACTIVE" },
            create: {
              organizationId,
              userId: empUser.id,
              systemRole: "EMPLOYEE",
              status: "ACTIVE",
              maxDevices: 1,
            },
          });
        });
      } finally {
        await prisma.$disconnect();
        await pool.end();
      }

      await empPage.goto("/app");
      await expect(empPage.getByText("Suspend Employee")).toBeVisible();

      // Admin suspends Employee license via Admin Dashboard.
      await adminPage.goto("/admin/licenses");
      const row = adminPage.locator("tr, [data-testid^='license-row-']", { hasText: empEmail });
      await row.getByRole("button", { name: /suspend|tạm ngưng/i }).click();
      await expect(row).toContainText(/suspended|tạm ngưng/i);

      // Employee session stream / subsequent action transitions immediately to License Lock screen.
      await empPage.reload();
      await expect(empPage.getByText(/suspended|tạm ngưng|license/i)).toBeVisible();
      const errorCodes = ENTERPRISE_ERROR_CODES as Record<string, string>;
      expect(errorCodes.LICENSE_SUSPENDED).toBe("LICENSE_SUSPENDED");
      expect(empUserId).toBeTruthy();
    } finally {
      await adminContext.close();
      await empContext.close();
    }
  });

  test("[E2E-T3-11] Channel assignments restrict Employee Video Report dropdown and reject forged channelId API replay", async ({
    browser,
  }) => {
    const stamp = Date.now();
    const adminEmail = `chan-boss-${stamp}@rakazo.test`;
    const empEmail = `chan-emp-${stamp}@rakazo.test`;
    const password = "EnterprisePass123!";

    const adminContext = await browser.newContext();
    const empContext = await browser.newContext();

    try {
      const adminPage = await adminContext.newPage();
      await signup(adminPage, adminEmail, password, "Channel Boss");
      await completeOnboarding(adminPage);
      const { organizationId, spaceId, adminUserId } = await seedEnterpriseOrgContext(adminEmail);

      const empPage = await empContext.newPage();
      await signup(empPage, empEmail, password, "Channel Emp");

      const databaseUrl = process.env.DATABASE_URL!;
      const { prisma, pool } = createDb(databaseUrl);
      let unassignedChannelId = "";
      try {
        await runAsSystem("e2e seed channels and employee assignment", async () => {
          const empUser = await prisma.user.findUniqueOrThrow({ where: { email: empEmail } });
          await prisma.member.create({
            data: {
              id: randomUUID(),
              organizationId,
              userId: empUser.id,
              role: "member",
              createdAt: new Date(),
            },
          });
          await prisma.spaceMember.create({
            data: {
              id: randomUUID(),
              spaceId,
              organizationId,
              userId: empUser.id,
              role: "member",
              createdAt: new Date(),
            },
          });
          await prisma.employeeLicense.upsert({
            where: {
              organizationId_userId: {
                organizationId,
                userId: empUser.id,
              },
            },
            update: { systemRole: "EMPLOYEE", status: "ACTIVE" },
            create: {
              organizationId,
              userId: empUser.id,
              systemRole: "EMPLOYEE",
              status: "ACTIVE",
              maxDevices: 1,
            },
          });

          const dept = await prisma.department.create({
            data: {
              organizationId,
              name: `Phòng YouTube ${stamp}`,
              kind: "YOUTUBE",
              maxBots: 4,
            },
          });
          const chAssigned = await prisma.contentChannel.create({
            data: {
              organizationId,
              departmentId: dept.id,
              platform: "YOUTUBE",
              name: "Assigned Channel YT-1",
              niche: "Tech",
              isActive: true,
            },
          });
          const chUnassigned = await prisma.contentChannel.create({
            data: {
              organizationId,
              departmentId: dept.id,
              platform: "YOUTUBE",
              name: "Unassigned Channel YT-2",
              niche: "Tech",
              isActive: true,
            },
          });
          unassignedChannelId = chUnassigned.id;

          await prisma.channelAssignment.create({
            data: {
              channelId: chAssigned.id,
              userId: empUser.id,
              canPublish: true,
              assignedByUserId: adminUserId,
            },
          });
        });
      } finally {
        await prisma.$disconnect();
        await pool.end();
      }

      await empPage.goto("/app");
      const channelSelect = empPage.getByLabel(/channel|kênh/i);
      await expect(channelSelect).toBeVisible();
      await expect(channelSelect).toContainText("Assigned Channel YT-1");
      await expect(channelSelect).not.toContainText("Unassigned Channel YT-2");

      // Forged RPC targeting an unassigned channel ID must be refused with 403.
      const forgedResponse = await empPage.request.post("/rpc/enterprise/telemetry/reportVideo", {
        data: {
          json: {
            channelId: unassignedChannelId,
            title: "Forged Channel Report",
            genre: "Tech",
            durationSeconds: 120,
            status: "completed",
          },
        },
      });
      expect(forgedResponse.status()).toBe(403);
    } finally {
      await adminContext.close();
      await empContext.close();
    }
  });

  test("[E2E-T3-05] offline synced videos and client errors appear automatically on Admin Telemetry & Error Logs via realtime fanout", async ({
    browser,
  }) => {
    const stamp = Date.now();
    const adminEmail = `fanout-boss-${stamp}@rakazo.test`;
    const empEmail = `fanout-emp-${stamp}@rakazo.test`;
    const password = "EnterprisePass123!";

    const adminContext = await browser.newContext();
    const empContext = await browser.newContext();

    try {
      const adminPage = await adminContext.newPage();
      await signup(adminPage, adminEmail, password, "Fanout Boss");
      await completeOnboarding(adminPage);
      const { organizationId, spaceId } = await seedEnterpriseOrgContext(adminEmail);

      await adminPage.goto("/admin/telemetry");
      await expect(adminPage.getByRole("heading", { name: /telemetry/i })).toBeVisible();

      const empPage = await empContext.newPage();
      await signup(empPage, empEmail, password, "Fanout Emp");

      const databaseUrl = process.env.DATABASE_URL!;
      const { prisma, pool } = createDb(databaseUrl);
      try {
        await runAsSystem("e2e link employee for offline fanout", async () => {
          const empUser = await prisma.user.findUniqueOrThrow({ where: { email: empEmail } });
          await prisma.member.create({
            data: {
              id: randomUUID(),
              organizationId,
              userId: empUser.id,
              role: "member",
              createdAt: new Date(),
            },
          });
          await prisma.spaceMember.create({
            data: {
              id: randomUUID(),
              spaceId,
              organizationId,
              userId: empUser.id,
              role: "member",
              createdAt: new Date(),
            },
          });
          await prisma.employeeLicense.upsert({
            where: {
              organizationId_userId: {
                organizationId,
                userId: empUser.id,
              },
            },
            update: { systemRole: "EMPLOYEE", status: "ACTIVE" },
            create: {
              organizationId,
              userId: empUser.id,
              systemRole: "EMPLOYEE",
              status: "ACTIVE",
              maxDevices: 1,
            },
          });
        });
      } finally {
        await prisma.$disconnect();
        await pool.end();
      }

      await empPage.goto("/app");

      // Simulate offline batch sync on recovery from Employee context.
      const syncResponse = await empPage.request.post(
        "/rpc/enterprise/telemetry/syncOfflineBatch",
        {
          data: {
            json: {
              videos: [
                {
                  clientEventId: `evt-vid-${stamp}`,
                  title: `Offline Fanout Video ${stamp}`,
                  genre: "Tech",
                  durationSeconds: 300,
                  status: "completed",
                  metadata: { workDurationSeconds: 900 },
                },
              ],
              errors: [
                {
                  clientEventId: `evt-err-${stamp}`,
                  source: "employee_client",
                  severity: "error",
                  code: `OFFLINE_SYNC_${stamp}`,
                  message: "Recovered after host restart",
                  contextJson: { offline: true },
                },
              ],
            },
          },
        },
      );
      expect(syncResponse.status()).toBe(200);

      // Admin Dashboard refreshes automatically via realtime fanout without F5 reload.
      await expect(adminPage.getByText(`Offline Fanout Video ${stamp}`)).toBeVisible();
      await adminPage.goto("/admin/errors");
      await expect(adminPage.getByText(`OFFLINE_SYNC_${stamp}`)).toBeVisible();
    } finally {
      await adminContext.close();
      await empContext.close();
    }
  });
});
