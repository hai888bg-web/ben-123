import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { skillFiles } from "@rakazo/adapters";
import type {
  Actor,
  AdminProvisionHtGroupInput,
  AdminProvisionHtGroupOutput,
} from "@rakazo/contracts";
import { isBotAvatarValue, isEmptyBotMemory } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createRepos, recordAuditEvent, runAsSystem, runAsTenant } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { RouterDeps } from "../router.js";
import { HTGROUP_PROVISION_PENDING, resolveAdminOrganizationId } from "./admin-employees.js";
import { cloneDuyChannels, refreshDuyAccessSnapshot } from "./clone-duy-channels.js";
import { cloneHtgTenantAssets } from "./clone-htg-tenant-assets.js";
import type { Catalog } from "./clone-htgroup-master.js";
import {
  HTG_ROLES,
  loadHtGroupProvisionBlueprint,
  resolveProductionAndPreviewRoutines,
} from "./clone-htgroup-master.js";
import { resolveHtGroupCatalogDir, resolveHtgBridgeRoot } from "./htg-paths.js";

const htgScopeKey = (userId: string, spaceId: string) =>
  createHash("sha256").update(`${userId}|${spaceId}`).digest("hex");

/** Manifest giữ nguyên SHA-256 v1 cho API cũ; phiên bản mới đọc mục currentVersion. */
async function readHtGroupCatalog(): Promise<{ version: number; catalog: Catalog }> {
  const dir = resolveHtGroupCatalogDir();
  const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8")) as {
    sha256?: unknown;
    currentVersion?: unknown;
    versions?: Record<string, { catalogFile?: unknown; sha256?: unknown }>;
  };
  const version = manifest.currentVersion ?? 1;
  if (version !== 1 && version !== 2) {
    throw new ClientError("CONFLICT", "Phiên bản catalog HT-GROUP không được hỗ trợ.");
  }
  const entry = version === 2 ? manifest.versions?.["2"] : manifest;
  if (version === 2 && manifest.versions?.["2"]?.catalogFile !== "catalog-v2.json") {
    throw new ClientError("CONFLICT", "Catalog v2 không có manifest đúng.");
  }
  const catalogBuf = await readFile(
    path.join(dir, version === 2 ? "catalog-v2.json" : "catalog-v1.json"),
  );
  if (typeof entry?.sha256 !== "string") {
    throw new ClientError("CONFLICT", "Catalog HT-GROUP thiếu sha256 trong manifest.json.");
  }
  const digest = createHash("sha256").update(catalogBuf).digest("hex");
  if (digest !== entry.sha256) {
    throw new ClientError(
      "CONFLICT",
      "Catalog HT-GROUP sai checksum (sha256 không khớp manifest.json).",
    );
  }
  const catalog = JSON.parse(catalogBuf.toString("utf8")) as Catalog;
  if (
    catalog?.version !== version ||
    !Array.isArray(catalog.bots) ||
    !Array.isArray(catalog.skills) ||
    !Array.isArray(catalog.routines) ||
    !Array.isArray(catalog.memory)
  ) {
    throw new ClientError(
      "CONFLICT",
      "Catalog HT-GROUP sai cấu trúc (thiếu bots/skills/routines/memory).",
    );
  }
  if (
    catalog.bots.length !== HTG_ROLES.length ||
    catalog.skills.length !== 20 ||
    catalog.routines.length !== 2 ||
    catalog.memory.length < HTG_ROLES.length
  ) {
    throw new ClientError(
      "CONFLICT",
      "Catalog HT-GROUP phải có đủ 4 bot, 20 skill, 2 routine và 4 bộ nhớ.",
    );
  }
  if (
    new Set(catalog.bots.map((b) => b.role)).size !== HTG_ROLES.length ||
    !HTG_ROLES.every((role) => catalog.bots.some((b) => b.role === role && b.name === role))
  )
    throw new ClientError("CONFLICT", "Catalog không đúng 4 vai trò HT-GROUP.");
  if (
    version === 2 &&
    (catalog.bots.some(
      (b) =>
        b.modelId ||
        b.modelProvider ||
        !b.color ||
        !isBotAvatarValue(b.color) ||
        (b.avatarSet !== "organic" && b.avatarSet !== "rakazo"),
    ) ||
      catalog.routines.some((r) => r.active !== false) ||
      catalog.memory.some(
        (m) =>
          (m.scope !== "bot" && m.scope !== "user") ||
          m.path !== "MEMORY.md" ||
          typeof m.content !== "string",
      ))
  )
    throw new ClientError(
      "CONFLICT",
      "Catalog v2 phải có avatar hợp lệ, không liên kết AI, lịch tắt và bộ nhớ MEMORY.md hợp lệ.",
    );
  for (const skill of catalog.skills) {
    if (skill.files !== undefined && !validSkillFiles(skill.files)) {
      throw new ClientError(
        "CONFLICT",
        `Catalog HT-GROUP có tệp phụ không hợp lệ ở skill "${skill.name}".`,
      );
    }
  }
  return { version: catalog.version, catalog };
}

export async function validateHtGroupCatalog(): Promise<void> {
  const { version } = await readHtGroupCatalog();
  if (version !== 2) throw new ClientError("CONFLICT", "Chưa có bản gốc HT-GROUP V2.");
}

/** Tệp phụ phải là văn bản ở đường dẫn tương đối, không thoát ra ngoài thư mục skill. */
function validSkillFiles(files: unknown): files is Record<string, string> {
  if (!files || typeof files !== "object" || Array.isArray(files)) return false;
  return Object.entries(files as Record<string, unknown>).every(
    ([path, text]) =>
      path.length > 0 &&
      path.length <= 200 &&
      !path.startsWith("/") &&
      !path.split("/").includes("..") &&
      typeof text === "string" &&
      text.length <= 200_000,
  );
}

/**
 * Ghi scope vào `HTG_BRIDGE_ROOT/scopes/<sha256(userId|spaceId)>.json`, đúng định dạng
 * mà `getHtgNativeScope`/`htg-native-dispatch` đọc. Atomic (tmp + rename, mode 0600) và
 * không bao giờ ghi đè một scope khác; nếu đã tồn tại thì chỉ bổ sung wakeups khi khớp.
 */
async function writeHtgScope(opts: {
  userId: string;
  spaceId: string;
  bots: Record<string, string>;
  previewRoutineId?: string | null;
  productionRoutineId: string;
}): Promise<string> {
  const key = htgScopeKey(opts.userId, opts.spaceId);
  const root = resolveHtgBridgeRoot();
  for (const name of ["scopes", "wakeups", "wake-receipts"]) {
    await mkdir(path.join(root, name), { recursive: true, mode: 0o700 });
  }
  const target = path.join(root, "scopes", `${key}.json`);
  const wakeups = {
    enabled: true,
    after: Date.now() / 1000,
    ...(opts.previewRoutineId ? { previewRoutineId: opts.previewRoutineId } : {}),
    productionRoutineId: opts.productionRoutineId,
  };
  const obj = { version: 1, userId: opts.userId, spaceId: opts.spaceId, bots: opts.bots, wakeups };

  let prior: Record<string, unknown> | null = null;
  try {
    prior = JSON.parse(await readFile(target, "utf8")) as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (prior) {
    const priorBots = (prior.bots ?? {}) as Record<string, string>;
    const exact =
      prior.userId === opts.userId &&
      prior.spaceId === opts.spaceId &&
      Object.keys(priorBots).length === HTG_ROLES.length &&
      Object.entries(opts.bots).every(([id, name]) => priorBots[id] === name);
    if (!exact) {
      throw new ClientError(
        "CONFLICT",
        "Scope HT-GROUP đã tồn tại với cấu hình khác; cần di trú thủ công.",
      );
    }
    const priorWakeups = prior.wakeups as
      | { previewRoutineId?: unknown; productionRoutineId?: unknown }
      | undefined;
    if (priorWakeups) {
      if (
        (priorWakeups.previewRoutineId ?? undefined) !== (opts.previewRoutineId ?? undefined) ||
        priorWakeups.productionRoutineId !== opts.productionRoutineId
      ) {
        throw new ClientError(
          "CONFLICT",
          "Scope HT-GROUP đã đăng ký routine wakeup khác; cần di trú thủ công.",
        );
      }
      return key;
    }
    const tmp = `${target}.${randomUUID()}.tmp`;
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify({ ...prior, wakeups }));
      await handle.sync();
    } catch (error) {
      await bestEffort("close scope temp file on write error", handle.close());
      await bestEffort("unlink scope temp file on write error", unlink(tmp));
      throw error;
    }
    await handle.close();
    try {
      await rename(tmp, target);
    } catch (error) {
      await bestEffort("unlink scope temp file on rename error", unlink(tmp));
      throw error;
    }
    return key;
  }

  const handle = await open(target, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(obj));
    await handle.sync();
  } finally {
    await handle.close();
  }
  return key;
}

/**
 * API `admin.workflows.provisionHtGroup` — cấp đủ quy trình HT-GROUP cho một nhân viên,
 * idempotent: nhân bản 4 bot, skill, skill grants, routine (inactive), bộ nhớ vận hành,
 * kho nguyên liệu Python và cấu hình kênh Duy mẫu từ Master Admin (fallback catalog-v2.json).
 */
export async function provisionHtGroup(
  deps: Pick<RouterDeps, "prisma" | "events"> & {
    env?: Partial<Pick<RouterDeps["env"], "adminEmails">>;
  },
  actor: Pick<Actor, "userId" | "spaceId"> & {
    email?: string | null;
    isDeploymentOwner?: boolean;
  },
  input: AdminProvisionHtGroupInput,
): Promise<AdminProvisionHtGroupOutput> {
  const organizationId = await resolveAdminOrganizationId(deps.prisma, actor);
  const { version, catalog } = await readHtGroupCatalog();

  // Xác định Space làm việc của nhân viên (dùng tham số, hoặc Space riêng đã có).
  const spaceId = await runAsSystem("resolve HTG provision target space", async () => {
    if (input.spaceId) {
      const space = await deps.prisma.space.findFirst({
        where: { id: input.spaceId, deletingAt: null },
        select: { id: true, organizationId: true },
      });
      if (!space || space.organizationId !== organizationId) {
        throw new ClientError("NOT_FOUND", "Không tìm thấy Space của nhân viên trong tổ chức.");
      }
      return space.id;
    }
    const membership = await deps.prisma.spaceMember.findFirst({
      where: { userId: input.userId, organizationId },
      orderBy: [{ createdAt: "asc" }],
      select: { spaceId: true },
    });
    if (!membership) {
      throw new ClientError("NOT_FOUND", "Nhân viên chưa có Workspace riêng để cấp quy trình.");
    }
    return membership.spaceId;
  });

  // Endpoint này chỉ được gọi sau assertSuperAdmin. Admin không cần license nhân viên
  // khi cấp bản gốc vào chính Workspace cá nhân của mình; không cấp scope vận hành.
  const adminMaster = input.userId === actor.userId && spaceId === actor.spaceId;
  let employeeEmail = "";
  let pendingLicenseId: string | undefined;
  await runAsSystem("validate HTG provision member and license", async () => {
    const now = new Date();
    const [member, license, employee] = await Promise.all([
      deps.prisma.spaceMember.findFirst({
        where: { spaceId, userId: input.userId, organizationId },
        select: { id: true },
      }),
      deps.prisma.employeeLicense.findFirst({
        where: {
          userId: input.userId,
          organizationId,
          revokedAt: null,
          AND: [
            {
              OR: [{ status: "ACTIVE" }, { status: "SUSPENDED", note: HTGROUP_PROVISION_PENDING }],
            },
            { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
            { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
          ],
        },
        select: { id: true, status: true },
      }),
      deps.prisma.user.findFirst({
        where: { id: input.userId },
        select: { email: true },
      }),
    ]);
    if (!member || !employee?.email) {
      throw new ClientError("FORBIDDEN", "Tài khoản phải là thành viên của Workspace.");
    }
    if (adminMaster) {
      const [space, memberCount] = await Promise.all([
        deps.prisma.space.findFirst({
          where: { id: spaceId, organizationId, deletingAt: null, createdByUserId: actor.userId },
          select: { id: true },
        }),
        deps.prisma.spaceMember.count({ where: { spaceId, organizationId } }),
      ]);
      if (!space || memberCount !== 1) {
        throw new ClientError(
          "FORBIDDEN",
          "Bản gốc Admin chỉ được cấp vào Workspace riêng của Admin.",
        );
      }
    } else if (!license) {
      throw new ClientError("FORBIDDEN", "Nhân viên cần có License đang hoạt động.");
    }
    if (license?.status === "SUSPENDED") {
      const [space, memberCount] = await Promise.all([
        deps.prisma.space.findFirst({
          where: { id: spaceId, organizationId, deletingAt: null, createdByUserId: input.userId },
          select: { id: true },
        }),
        deps.prisma.spaceMember.count({ where: { spaceId, organizationId } }),
      ]);
      if (!space || memberCount !== 1 || version !== 2) {
        throw new ClientError(
          "CONFLICT",
          "Cấp tài khoản mới yêu cầu Workspace riêng và bản gốc V2.",
        );
      }
      pendingLicenseId = license.id;
    }
    employeeEmail = employee.email;
  });

  const blueprint = await loadHtGroupProvisionBlueprint(
    deps.prisma,
    actor,
    organizationId,
    catalog,
    {
      adminMaster,
      targetUserId: input.userId,
      targetSpaceId: spaceId,
      adminEmails: deps.env?.adminEmails,
    },
  );

  const employeeActor = {
    userId: input.userId,
    spaceId,
    email: employeeEmail,
    isDeploymentOwner: false,
  };
  const counts = {
    bots: { created: 0, existed: 0 },
    skills: { created: 0, existed: 0 },
    skillFiles: { added: 0 },
    skillGrants: { created: 0, existed: 0 },
    routines: { created: 0, existed: 0 },
    memory: { created: 0, existed: 0 },
  };
  const botsById = new Map<string, string>(); // botId -> role

  await runAsTenant(employeeActor, async () => {
    const repos = createRepos(deps.prisma);

    // 1. Bots (nhân bản từ Master Admin hoặc catalog-v2.json; ép model null, crossSpace=false).
    for (const bot of blueprint.bots) {
      const existing = await deps.prisma.bot.findFirst({
        where: { userId: input.userId, spaceId, name: bot.name, archivedAt: null },
        select: { id: true, description: true, instructions: true },
      });
      if (existing) {
        if (
          existing.description !== bot.description ||
          existing.instructions !== bot.instructions
        ) {
          await deps.prisma.bot.update({
            where: { id: existing.id },
            data: { description: bot.description, instructions: bot.instructions },
          });
        }
        counts.bots.existed += 1;
        botsById.set(existing.id, bot.role);
        continue;
      }
      const operationalMemory = blueprint.botMemories[bot.role];
      const created = await repos.createBot(employeeActor, {
        name: bot.name,
        description: bot.description,
        instructions: bot.instructions,
        notifyOnFinish: bot.notifyOnFinish ?? true,
        dailyCheckIns: false,
        fleetManagement: bot.fleetManagement,
        replyMode: bot.replyMode ?? "chat",
        color: bot.color,
        avatarSet: bot.avatarSet,
        avatarSetPinned: bot.avatarSetPinned,
        modelProvider: null,
        modelId: null,
        thinkingLevel: bot.thinkingLevel ?? null,
        // Stable creation key is generated per target, never taken from the source Workspace.
        spawnKey: `htgroup:${input.userId}:${bot.role}`,
        seed: async (tx, botId) => {
          await tx.bot.update({ where: { id: botId }, data: { crossSpaceCommunication: false } });
          if (
            operationalMemory &&
            !isEmptyBotMemory({ path: "MEMORY.md", content: operationalMemory })
          ) {
            const initialMemory = await tx.memoryDocument.findFirstOrThrow({
              where: { spaceId, userId: input.userId, botId, scope: "bot", path: "MEMORY.md" },
              select: { id: true },
            });
            // Content encryption requires a single row id to resolve its space key.
            await tx.memoryDocument.update({
              where: { id: initialMemory.id },
              data: { content: operationalMemory },
            });
          }
        },
        disabledBuiltinTools: [
          ...new Set([
            ...(bot.disabledBuiltinTools ?? []),
            "shell",
            "computer_observe",
            "computer_act",
            "browser_navigate",
            "browser_snapshot",
            "browser_act",
            "list_files",
            "read_file",
            "write_file",
            "attach_file",
            "open_path",
            "launch_app",
            "request_takeover",
            "user_computer_list",
            "user_computer_shell",
            "user_computer_observe",
            "user_computer_act",
          ]),
        ],
      });
      counts.bots.created += 1;
      botsById.set(created.id, bot.role);
    }

    // 2. Skills (idempotent theo name trong Space). Tệp phụ thuộc được ghi kèm SKILL.md;
    //    đồng bộ description/content/files theo Master Admin hoặc catalog mới nhất.
    for (const skill of blueprint.skills) {
      if (skill.files !== undefined && !validSkillFiles(skill.files)) {
        throw new ClientError("CONFLICT", `Skill "${skill.name}" có tệp phụ không hợp lệ.`);
      }
      const existing = await deps.prisma.agentSkill.findFirst({
        where: { spaceId, userId: input.userId, name: skill.name },
        select: { id: true, description: true, content: true, files: true },
      });
      if (existing) {
        counts.skills.existed += 1;
        const current = skillFiles(existing.files);
        const targetFiles = skill.files ?? {};
        const missing = Object.entries(targetFiles).filter(([filePath]) => !current[filePath]);
        const changedFiles = Object.entries(targetFiles).some(
          ([filePath, text]) => current[filePath] !== text,
        );
        const mergedFiles =
          Object.keys(targetFiles).length > 0 ? { ...current, ...targetFiles } : undefined;
        if (
          existing.description !== skill.description ||
          existing.content !== skill.content ||
          changedFiles
        ) {
          await deps.prisma.agentSkill.update({
            where: { id: existing.id },
            data: {
              description: skill.description,
              content: skill.content,
              ...(mergedFiles ? { files: mergedFiles } : {}),
            },
          });
        }
        if (missing.length > 0) {
          counts.skillFiles.added += missing.length;
        }
        continue;
      }
      await deps.prisma.agentSkill.create({
        data: {
          spaceId,
          userId: input.userId,
          name: skill.name,
          description: skill.description,
          content: skill.content,
          source: "user",
          ...(skill.files ? { files: skill.files } : {}),
        },
      });
      counts.skills.created += 1;
      counts.skillFiles.added += Object.keys(skill.files ?? {}).length;
    }

    // 2b. Grant đọc skill theo đúng ánh xạ bot ↔ skill từ Master Admin / catalog.
    for (const grant of blueprint.grants) {
      const botEntry = [...botsById.entries()].find(([, role]) => role === grant.role);
      const skillRow = await deps.prisma.agentSkill.findFirst({
        where: { spaceId, userId: input.userId, name: grant.skillName },
        select: { id: true },
      });
      if (!botEntry || !skillRow) {
        throw new ClientError(
          "CONFLICT",
          `Không cấp được quyền đọc skill "${grant.skillName}" cho bot.`,
        );
      }
      const [botId] = botEntry;
      const granted = await deps.prisma.botSkillGrant.findFirst({
        where: { botId, skillId: skillRow.id },
        select: { id: true },
      });
      if (granted) {
        counts.skillGrants.existed += 1;
        continue;
      }
      await deps.prisma.botSkillGrant.create({
        data: { spaceId, botId, skillId: skillRow.id },
      });
      counts.skillGrants.created += 1;
    }

    // 3. Routines (đều thuộc Sỹ, luôn inactive khi tạo mới để không bật lịch tự động).
    const syBot = await deps.prisma.bot.findFirst({
      where: { userId: input.userId, spaceId, name: "Sỹ", archivedAt: null },
      include: { thread: true },
    });
    if (!syBot) throw new ClientError("CONFLICT", "Không tìm thấy bot Sỹ sau khi cấp phát.");
    for (const routine of blueprint.routines) {
      const existing = await deps.prisma.routine.findFirst({
        where: { userId: input.userId, spaceId, botId: syBot.id, name: routine.name },
        select: { id: true, prompt: true },
      });
      if (existing) {
        if (existing.prompt !== routine.prompt) {
          await deps.prisma.routine.update({
            where: { id: existing.id },
            data: { prompt: routine.prompt },
          });
        }
        counts.routines.existed += 1;
        continue;
      }
      await deps.prisma.routine.create({
        data: {
          spaceId,
          botId: syBot.id,
          userId: input.userId,
          threadId: syBot.thread?.id ?? null,
          name: routine.name,
          prompt: routine.prompt,
          crons: routine.crons,
          timezone: routine.timezone || "Asia/Ho_Chi_Minh",
          active: false,
        },
      });
      counts.routines.created += 1;
    }

    // 4. Bộ nhớ vận hành (scope=bot MEMORY.md cho 4 bot + scope=user MEMORY.md; không ghi đè thành "" và không chép MemoryRevision).
    for (const role of HTG_ROLES) {
      const botEntry = [...botsById.entries()].find(([, r]) => r === role);
      const botId = botEntry?.[0];
      if (!botId) continue;
      const desired = blueprint.botMemories[role];
      const existing = await deps.prisma.memoryDocument.findFirst({
        where: { spaceId, userId: input.userId, botId, scope: "bot", path: "MEMORY.md" },
        select: { id: true, content: true },
      });
      if (existing) {
        if (
          desired &&
          !isEmptyBotMemory({ path: "MEMORY.md", content: desired }) &&
          isEmptyBotMemory({ path: "MEMORY.md", content: existing.content })
        ) {
          await deps.prisma.memoryDocument.update({
            where: { id: existing.id },
            data: { content: desired },
          });
        }
        counts.memory.existed += 1;
        continue;
      }
      await deps.prisma.memoryDocument.create({
        data: {
          spaceId,
          userId: input.userId,
          botId,
          scope: "bot",
          path: "MEMORY.md",
          content:
            desired && !isEmptyBotMemory({ path: "MEMORY.md", content: desired })
              ? desired
              : `# ${role}\n\n`,
        },
      });
      counts.memory.created += 1;
    }

    if (blueprint.userMemory) {
      const existingUserMem = await deps.prisma.memoryDocument.findFirst({
        where: { spaceId, userId: input.userId, scope: "user", botId: null, path: "MEMORY.md" },
        select: { id: true, content: true },
      });
      if (existingUserMem) {
        if (!existingUserMem.content.trim() || existingUserMem.content === "# Space memory\n\n") {
          await deps.prisma.memoryDocument.update({
            where: { id: existingUserMem.id },
            data: { content: blueprint.userMemory },
          });
        }
      } else {
        await deps.prisma.memoryDocument.create({
          data: {
            spaceId,
            userId: input.userId,
            botId: null,
            scope: "user",
            path: "MEMORY.md",
            content: blueprint.userMemory,
          },
        });
      }
    }

    // 4b. Sao chép tùy chọn thông báo / tự duyệt không chứa bí mật của Space nếu có.
    if (
      blueprint.preferences?.notifications &&
      typeof deps.prisma.notificationPreference?.findFirst === "function"
    ) {
      const existingNotif = await deps.prisma.notificationPreference.findFirst({
        where: { spaceId, userId: input.userId },
        select: { id: true },
      });
      if (existingNotif && pendingLicenseId) {
        await deps.prisma.notificationPreference.update({
          where: { id: existingNotif.id },
          data: blueprint.preferences.notifications,
        });
      } else if (
        !existingNotif &&
        typeof deps.prisma.notificationPreference?.create === "function"
      ) {
        await deps.prisma.notificationPreference.create({
          data: {
            spaceId,
            userId: input.userId,
            ...blueprint.preferences.notifications,
          },
        });
      }
    }
    if (
      blueprint.preferences?.autoReview &&
      typeof deps.prisma.actionAutoReviewPreference?.findFirst === "function"
    ) {
      const existingAuto = await deps.prisma.actionAutoReviewPreference.findFirst({
        where: { spaceId, userId: input.userId },
        select: { id: true },
      });
      if (!existingAuto && typeof deps.prisma.actionAutoReviewPreference?.create === "function") {
        await deps.prisma.actionAutoReviewPreference.create({
          data: {
            spaceId,
            userId: input.userId,
            ...blueprint.preferences.autoReview,
          },
        });
      }
    }
  });

  // 5. Đăng ký scope. Production = routine hằng ngày (06:00/07:00), preview = routine còn lại (nếu có).
  const { production, preview } = resolveProductionAndPreviewRoutines(blueprint.routines);
  const routineNames = [production.name, ...(preview ? [preview.name] : [])];
  const routines = await runAsSystem("resolve provisioned HTG routine ids", async () =>
    deps.prisma.routine.findMany({
      where: { userId: input.userId, spaceId, name: { in: routineNames } },
      select: { id: true, name: true },
    }),
  );
  const productionRoutineId = routines.find((r) => r.name === production.name)?.id;
  const previewRoutineId = preview ? routines.find((r) => r.name === preview.name)?.id : undefined;
  if (!productionRoutineId || (preview && !previewRoutineId)) {
    throw new ClientError(
      "CONFLICT",
      "Không xác định được routine preview/production để đăng ký scope HTG.",
    );
  }

  // Admin keeps a non-running master in the bot Workspace, not an enrolled production tenant.
  const scopeKey = adminMaster
    ? ""
    : await writeHtgScope({
        userId: input.userId,
        spaceId,
        bots: Object.fromEntries(botsById.entries()),
        ...(previewRoutineId ? { previewRoutineId } : {}),
        productionRoutineId,
      });

  const masterScopeKey = blueprint.masterActor
    ? htgScopeKey(blueprint.masterActor.userId, blueprint.masterActor.spaceId)
    : null;
  const warehouseResult = adminMaster
    ? null
    : await cloneHtgTenantAssets({
        targetScopeKey: scopeKey,
        masterScopeKey,
      });
  const duyResult = adminMaster
    ? null
    : await cloneDuyChannels({
        userId: input.userId,
        refreshAccess: false,
      });

  await recordAuditEvent({
    action: "enterprise.workflow.htgroup_provisioned",
    actor: { type: "user", id: actor.userId },
    organizationId,
    target: { type: "user", id: input.userId },
    metadata: {
      catalogVersion: version,
      blueprintSource: blueprint.source,
      adminMaster,
      scopeKey,
      botsCreated: counts.bots.created,
      skillsCreated: counts.skills.created,
      skillFilesAdded: counts.skillFiles.added,
      skillGrantsCreated: counts.skillGrants.created,
      routinesCreated: counts.routines.created,
      memoryCreated: counts.memory.created,
      warehouseCloned: warehouseResult?.cloned ?? false,
      duyChannelsCloned: duyResult?.channelsCloned ?? 0,
    },
  });

  if (pendingLicenseId) {
    const activation = await runAsSystem("activate fully provisioned HTG employee", () =>
      deps.prisma.employeeLicense.updateMany({
        where: {
          id: pendingLicenseId,
          status: "SUSPENDED",
          note: HTGROUP_PROVISION_PENDING,
          revokedAt: null,
        },
        data: { status: "ACTIVE", note: null },
      }),
    );
    if (activation.count !== 1) {
      throw new ClientError(
        "CONFLICT",
        "License thay đổi trong quá trình cấp quy trình; cần kiểm tra lại.",
      );
    }
  }
  if (!adminMaster) {
    await refreshDuyAccessSnapshot({ userId: input.userId });
  }
  void deps.events?.publishOrganizationChange?.(organizationId);

  return { ok: true, catalogVersion: version, ...counts, scopeKey };
}

export interface HtGroupCatalogSyncSummary {
  catalogVersion: number;
  spacesScanned: number;
  botsUpdated: number;
  skillsUpdated: number;
  routinesUpdated: number;
}

/**
 * Đồng bộ an toàn, idempotent nội dung Bot (`description`, `instructions`),
 * AgentSkill (`description`, `content`, `files`) và Routine (`prompt`) từ `catalog-v2.json`
 * cho mọi tài khoản/Space HT-GROUP đã cấp phát trước đó. Không chạm cấu hình kênh,
 * OAuth, credential, lịch đang bật/tắt (`active`/`crons`), model hay bộ nhớ người dùng.
 */
export async function syncExistingHtGroupCatalog(
  prisma: PrismaClient,
): Promise<HtGroupCatalogSyncSummary> {
  const { version, catalog } = await readHtGroupCatalog();
  const skillNames = catalog.skills.map((s) => s.name);
  const routineNames = catalog.routines.map((r) => r.name);

  const candidates = await runAsSystem("discover provisioned HT-Group workspaces", async () => {
    const bots = await prisma.bot.findMany({
      where: {
        archivedAt: null,
        space: { deletingAt: null },
        OR: [{ spawnKey: { startsWith: "htgroup:" } }, { name: { in: [...HTG_ROLES] } }],
      },
      select: { userId: true, spaceId: true, spawnKey: true },
    });
    const byKey = new Map<string, { userId: string; spaceId: string; hasSpawnKey: boolean }>();
    for (const row of bots) {
      const key = `${row.userId}|${row.spaceId}`;
      const prev = byKey.get(key);
      const hasSpawnKey = Boolean(row.spawnKey?.startsWith("htgroup:"));
      if (!prev) {
        byKey.set(key, { userId: row.userId, spaceId: row.spaceId, hasSpawnKey });
      } else if (hasSpawnKey && !prev.hasSpawnKey) {
        prev.hasSpawnKey = true;
      }
    }
    return [...byKey.values()].sort((a, b) =>
      `${a.userId}|${a.spaceId}`.localeCompare(`${b.userId}|${b.spaceId}`),
    );
  });

  let spacesScanned = 0;
  let botsUpdated = 0;
  let skillsUpdated = 0;
  let routinesUpdated = 0;

  for (const target of candidates) {
    await runAsTenant({ userId: target.userId, spaceId: target.spaceId }, async () => {
      if (!target.hasSpawnKey) {
        const [htgSkill, htgRoutine] = await Promise.all([
          prisma.agentSkill.findFirst({
            where: { spaceId: target.spaceId, userId: target.userId, name: { in: skillNames } },
            select: { id: true },
          }),
          prisma.routine.findFirst({
            where: { spaceId: target.spaceId, userId: target.userId, name: { in: routineNames } },
            select: { id: true },
          }),
        ]);
        if (!htgSkill && !htgRoutine) return;
      }
      spacesScanned += 1;

      for (const bot of catalog.bots) {
        const existing = await prisma.bot.findFirst({
          where: {
            userId: target.userId,
            spaceId: target.spaceId,
            archivedAt: null,
            OR: [{ spawnKey: `htgroup:${target.userId}:${bot.role}` }, { name: bot.name }],
          },
          select: { id: true, description: true, instructions: true },
        });
        if (
          existing &&
          (existing.description !== bot.description || existing.instructions !== bot.instructions)
        ) {
          await prisma.bot.update({
            where: { id: existing.id },
            data: { description: bot.description, instructions: bot.instructions },
          });
          botsUpdated += 1;
        }
      }

      for (const skill of catalog.skills) {
        const existing = await prisma.agentSkill.findFirst({
          where: { spaceId: target.spaceId, userId: target.userId, name: skill.name },
          select: { id: true, description: true, content: true, files: true },
        });
        if (!existing) continue;
        const current = skillFiles(existing.files);
        const targetFiles = skill.files ?? {};
        const changedFiles = Object.entries(targetFiles).some(
          ([filePath, text]) => current[filePath] !== text,
        );
        const mergedFiles =
          Object.keys(targetFiles).length > 0 ? { ...current, ...targetFiles } : undefined;
        if (
          existing.description !== skill.description ||
          existing.content !== skill.content ||
          changedFiles
        ) {
          await prisma.agentSkill.update({
            where: { id: existing.id },
            data: {
              description: skill.description,
              content: skill.content,
              ...(mergedFiles ? { files: mergedFiles } : {}),
            },
          });
          skillsUpdated += 1;
        }
      }

      const syBot = await prisma.bot.findFirst({
        where: {
          userId: target.userId,
          spaceId: target.spaceId,
          archivedAt: null,
          OR: [{ spawnKey: `htgroup:${target.userId}:Sỹ` }, { name: "Sỹ" }],
        },
        select: { id: true },
      });
      if (syBot) {
        for (const routine of catalog.routines) {
          const existing = await prisma.routine.findFirst({
            where: {
              userId: target.userId,
              spaceId: target.spaceId,
              botId: syBot.id,
              name: routine.name,
            },
            select: { id: true, prompt: true },
          });
          if (existing && existing.prompt !== routine.prompt) {
            await prisma.routine.update({
              where: { id: existing.id },
              data: { prompt: routine.prompt },
            });
            routinesUpdated += 1;
          }
        }
      }
    });
  }

  return {
    catalogVersion: version,
    spacesScanned,
    botsUpdated,
    skillsUpdated,
    routinesUpdated,
  };
}
