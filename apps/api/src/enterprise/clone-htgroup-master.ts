import { skillFiles } from "@rakazo/adapters";
import type { Actor, BotAvatarSet } from "@rakazo/contracts";
import { isBotAvatarValue, isEmptyBotMemory } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem, runAsTenant } from "@rakazo/db";
import { isConfiguredAdminEmail } from "./license-gate.js";

export const HTG_ROLES = ["Sỹ", "Trang", "Huy", "Duy"] as const;
export type HtgRole = (typeof HTG_ROLES)[number];

export type CatalogBot = {
  role: string;
  name: string;
  description: string;
  instructions: string;
  modelProvider?: string | null;
  modelId?: string | null;
  thinkingLevel?: string | null;
  disabledBuiltinTools?: string[];
  color?: string;
  avatarSet?: BotAvatarSet;
  avatarSetPinned?: boolean;
  fleetManagement?: boolean;
  notifyOnFinish?: boolean;
  replyMode?: string;
};

export type CatalogSkill = {
  role: string;
  name: string;
  description: string;
  content: string;
  /** Tệp phụ thuộc đi kèm SKILL.md (đường dẫn tương đối → nội dung văn bản). */
  files?: Record<string, string>;
};

export type CatalogRoutine = {
  role: string;
  name: string;
  prompt: string;
  crons: string;
  active: boolean;
};

export type CatalogMemory = { role: string; scope: string; path: string; content: string };

export type Catalog = {
  version: number;
  bots: CatalogBot[];
  skills: CatalogSkill[];
  routines: CatalogRoutine[];
  memory: CatalogMemory[];
};

export type BlueprintSkill = {
  name: string;
  description: string;
  content: string;
  files?: Record<string, string>;
};

export type BlueprintSkillGrant = {
  role: string;
  skillName: string;
};

export type BlueprintRoutine = {
  role: "Sỹ";
  name: string;
  prompt: string;
  crons: string[];
  timezone: string;
};

export type BlueprintSpacePreferences = {
  notifications?: { finish: boolean; help: boolean; takeover: boolean };
  autoReview?: { enabled: boolean; skipApprovals: boolean };
};

export interface HtGroupProvisionBlueprint {
  source: "master_admin" | "catalog";
  masterActor: { userId: string; spaceId: string } | null;
  bots: CatalogBot[];
  skills: BlueprintSkill[];
  grants: BlueprintSkillGrant[];
  routines: BlueprintRoutine[];
  botMemories: Record<string, string>;
  userMemory: string | null;
  preferences: BlueprintSpacePreferences | null;
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]",
  ],
  [/\bsk-(?:proj-|ant-|or-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_API_KEY]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED_TOKEN]"],
  [/\bGOCSPX-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_SECRET]"],
  [/\bya29\.[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_TOKEN]"],
  [/\b1\/\/[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_TOKEN]"],
  [/\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g, "[REDACTED_TOKEN]"],
  [/\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g, "[REDACTED_TOKEN]"],
  [/\bBearer\s+[A-Za-z0-9._+/=-]{20,}\b/gi, "Bearer [REDACTED]"],
  [
    /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password)\s*[:=]\s*["']?)([A-Za-z0-9._+/=-]{12,})(["']?)/gi,
    "$1[REDACTED]$3",
  ],
];

/** Loại bỏ API key, OAuth token hoặc chuỗi bí mật vô tình lọt vào bộ nhớ vận hành. */
export function scrubOperationalMemory(content: string): string {
  let sanitized = content;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  return sanitized;
}

/** Giờ trong biểu thức cron "m h d mo dow" (null nếu không phải 5 trường). */
export function cronHour(crons: string | undefined): number | null {
  if (!crons) return null;
  const parts = crons.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const hour = Number.parseInt(parts[1]!, 10);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : null;
}

export function isDailyCron(crons: string | undefined): boolean {
  if (!crons) return false;
  const parts = crons.trim().split(/\s+/);
  return (
    parts.length === 5 &&
    cronHour(crons) !== null &&
    parts[2] === "*" &&
    parts[3] === "*" &&
    parts[4] === "*"
  );
}

/** Chọn cặp routine production (lịch hằng ngày 06:00/07:00) và preview từ danh sách routine Sỹ. */
export function resolveProductionAndPreviewRoutines<
  T extends { name: string; crons: readonly string[] },
>(routines: readonly T[]): { production: T; preview: T } {
  if (routines.length < 2) {
    throw new ClientError(
      "CONFLICT",
      "Catalog HT-GROUP cần hai routine Sỹ phân biệt (preview/production).",
    );
  }
  const production =
    routines.find(
      (r) =>
        r.name === "HT-GROUP — QUY TRÌNH HẰNG NGÀY" ||
        r.name.startsWith("HT-GROUP — QUÉT YOUTUBE ") ||
        /HẰNG NGÀY|QUÉT YOUTUBE/i.test(r.name),
    ) ??
    routines.find((r) => r.crons.some((c) => cronHour(c) === 6 || cronHour(c) === 7)) ??
    routines.find((r) => r.crons.some((c) => isDailyCron(c))) ??
    routines[0]!;

  const preview =
    routines.find((r) => r !== production && /KIỂM THỬ|PREVIEW|DIRECT/i.test(r.name)) ??
    routines.find((r) => r !== production) ??
    routines[0]!;

  if (production.name === preview.name) {
    throw new ClientError(
      "CONFLICT",
      "Catalog HT-GROUP cần hai routine Sỹ phân biệt (preview/production).",
    );
  }
  return { production, preview };
}

function parseAdminEmailsEnv(): string[] {
  return (process.env.RAKAZO_ADMIN_EMAILS ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

function resolveRoleFromBot(
  bot: { name: string; spawnKey: string | null },
  ownerUserId: string,
): HtgRole | null {
  const prefix = `htgroup:${ownerUserId}:`;
  if (bot.spawnKey?.startsWith(prefix)) {
    const candidate = bot.spawnKey.slice(prefix.length);
    if ((HTG_ROLES as readonly string[]).includes(candidate)) {
      return candidate as HtgRole;
    }
  }
  if ((HTG_ROLES as readonly string[]).includes(bot.name)) {
    return bot.name as HtgRole;
  }
  return null;
}

export async function resolveMasterAdminActor(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId"> & {
    email?: string | null;
    isDeploymentOwner?: boolean;
  },
  organizationId: string,
  adminEmailsInput?: readonly string[],
): Promise<{ userId: string; spaceId: string } | null> {
  const adminEmails =
    adminEmailsInput && adminEmailsInput.length > 0 ? adminEmailsInput : parseAdminEmailsEnv();

  return runAsSystem("resolve HTG master admin space", async () => {
    let masterUserId: string | null = null;

    if (typeof prisma.member?.findMany === "function") {
      const members = await prisma.member.findMany({
        where: { organizationId, role: { in: ["owner", "admin"] } },
        orderBy: [{ createdAt: "asc" }],
        select: {
          userId: true,
          role: true,
          user: { select: { email: true, emailVerified: true, deactivatedAt: true } },
        },
      });
      const activeMembers = members.filter((m) => !m.user?.deactivatedAt);

      const configuredOwner = activeMembers.find(
        (m) =>
          m.user?.emailVerified &&
          isConfiguredAdminEmail(m.user.email, adminEmails) &&
          m.role === "owner",
      );
      const configuredAdmin = activeMembers.find(
        (m) => m.user?.emailVerified && isConfiguredAdminEmail(m.user.email, adminEmails),
      );
      const orgOwner = activeMembers.find((m) => m.role === "owner");
      masterUserId = configuredOwner?.userId ?? configuredAdmin?.userId ?? orgOwner?.userId ?? null;
    }

    if (!masterUserId) {
      if (actor.isDeploymentOwner || isConfiguredAdminEmail(actor.email, adminEmails)) {
        return { userId: actor.userId, spaceId: actor.spaceId };
      }
      return { userId: actor.userId, spaceId: actor.spaceId };
    }

    if (typeof prisma.spaceMember?.findFirst === "function") {
      const spaceMember = await prisma.spaceMember.findFirst({
        where: {
          userId: masterUserId,
          organizationId,
          space: { deletingAt: null },
        },
        orderBy: [{ space: { isDefault: "desc" } }, { createdAt: "asc" }],
        select: { spaceId: true },
      });
      if (spaceMember?.spaceId) {
        return { userId: masterUserId, spaceId: spaceMember.spaceId };
      }
    }

    if (masterUserId === actor.userId) {
      return { userId: actor.userId, spaceId: actor.spaceId };
    }
    return null;
  });
}

function catalogToBlueprint(catalog: Catalog): HtGroupProvisionBlueprint {
  const botMemories: Record<string, string> = {};
  for (const mem of catalog.memory) {
    if (mem.scope === "bot" && mem.path === "MEMORY.md") {
      const scrubbed = scrubOperationalMemory(mem.content ?? "");
      if (scrubbed) botMemories[mem.role] = scrubbed;
    }
  }
  return {
    source: "catalog",
    masterActor: null,
    bots: catalog.bots.map((b) => ({ ...b, modelProvider: null, modelId: null })),
    skills: catalog.skills.map((s) => ({
      name: s.name,
      description: s.description,
      content: s.content,
      ...(s.files ? { files: s.files } : {}),
    })),
    grants: catalog.skills.map((s) => ({ role: s.role, skillName: s.name })),
    routines: catalog.routines.map((r) => ({
      role: "Sỹ",
      name: r.name,
      prompt: r.prompt,
      crons: r.crons ? [r.crons] : [],
      timezone: "Asia/Ho_Chi_Minh",
    })),
    botMemories,
    userMemory: null,
    preferences: null,
  };
}

/**
 * Tải blueprint cấp phát từ Space của Master Admin (nếu đã có đủ 4 bot HT-GROUP),
 * kèm fallback sạch về `catalog-v2.json` khi Master Admin chưa thiết lập bot HTG.
 * Chỉ đọc danh sách trường allowlist, tuyệt đối không đụng secrets/OAuth/chat history.
 */
export async function loadHtGroupProvisionBlueprint(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId"> & {
    email?: string | null;
    isDeploymentOwner?: boolean;
  },
  organizationId: string,
  catalog: Catalog,
  options: {
    adminMaster: boolean;
    targetUserId: string;
    targetSpaceId: string;
    adminEmails?: readonly string[];
  },
): Promise<HtGroupProvisionBlueprint> {
  const fallback = catalogToBlueprint(catalog);
  if (options.adminMaster) return fallback;

  const masterActor = await resolveMasterAdminActor(
    prisma,
    actor,
    organizationId,
    options.adminEmails,
  );
  if (!masterActor) return fallback;
  if (
    masterActor.userId === options.targetUserId &&
    masterActor.spaceId === options.targetSpaceId
  ) {
    return fallback;
  }

  return runAsTenant(masterActor, async () => {
    const rawBots = await prisma.bot.findMany({
      where: {
        userId: masterActor.userId,
        spaceId: masterActor.spaceId,
        archivedAt: null,
        OR: [
          { spawnKey: { startsWith: `htgroup:${masterActor.userId}:` } },
          { name: { in: [...HTG_ROLES] } },
        ],
      },
      select: {
        id: true,
        name: true,
        description: true,
        instructions: true,
        color: true,
        avatarSet: true,
        avatarSetPinned: true,
        fleetManagement: true,
        notifyOnFinish: true,
        replyMode: true,
        thinkingLevel: true,
        disabledBuiltinTools: true,
        spawnKey: true,
      },
    });

    const masterBotByRole = new Map<HtgRole, (typeof rawBots)[number]>();
    for (const bot of rawBots) {
      const role = resolveRoleFromBot(bot, masterActor.userId);
      if (role && !masterBotByRole.has(role)) {
        masterBotByRole.set(role, bot);
      }
    }

    // Read Space user MEMORY.md regardless, so operational knowledge clones even if bots fall back.
    let userMemory: string | null = null;
    if (typeof prisma.memoryDocument?.findMany === "function") {
      const userDocs = await prisma.memoryDocument.findMany({
        where: {
          spaceId: masterActor.spaceId,
          userId: masterActor.userId,
          scope: "user",
          botId: null,
          path: "MEMORY.md",
        },
        select: { content: true },
      });
      const rawUserContent = userDocs[0]?.content;
      if (typeof rawUserContent === "string") {
        const scrubbed = scrubOperationalMemory(rawUserContent);
        if (scrubbed.trim() && scrubbed !== "# Space memory\n\n") {
          userMemory = scrubbed;
        }
      }
    }

    if (masterBotByRole.size !== HTG_ROLES.length) {
      return { ...fallback, masterActor, userMemory };
    }

    const catalogBotByRole = new Map(catalog.bots.map((b) => [b.role, b]));
    const bots: CatalogBot[] = HTG_ROLES.map((role) => {
      const m = masterBotByRole.get(role)!;
      const cat = catalogBotByRole.get(role);
      const avatarSet: BotAvatarSet =
        m.avatarSet === "organic" || m.avatarSet === "rakazo"
          ? m.avatarSet
          : (cat?.avatarSet ?? "organic");
      const color = isBotAvatarValue(m.color) ? m.color : cat?.color;
      return {
        role,
        name: m.name,
        description: m.description,
        instructions: m.instructions,
        modelProvider: null,
        modelId: null,
        thinkingLevel: m.thinkingLevel ?? cat?.thinkingLevel ?? null,
        disabledBuiltinTools: [...m.disabledBuiltinTools],
        ...(color ? { color } : {}),
        avatarSet,
        avatarSetPinned: m.avatarSetPinned,
        fleetManagement: m.fleetManagement,
        notifyOnFinish: m.notifyOnFinish,
        replyMode: m.replyMode,
      };
    });

    const masterBotIds = [...masterBotByRole.values()].map((b) => b.id);
    const roleByMasterBotId = new Map<string, HtgRole>(
      [...masterBotByRole.entries()].map(([role, bot]) => [bot.id, role]),
    );

    // Clone Skills + BotSkillGrants (fall back to catalog skills if Master Admin has none).
    let skills = fallback.skills;
    let grants = fallback.grants;
    if (
      typeof prisma.botSkillGrant?.findMany === "function" &&
      typeof prisma.agentSkill?.findMany === "function"
    ) {
      const masterGrants = await prisma.botSkillGrant.findMany({
        where: { spaceId: masterActor.spaceId, botId: { in: masterBotIds } },
        select: { botId: true, skillId: true },
      });
      const skillIds = [...new Set(masterGrants.map((g) => g.skillId))];
      if (skillIds.length > 0) {
        const masterSkills = await prisma.agentSkill.findMany({
          where: {
            id: { in: skillIds },
            spaceId: masterActor.spaceId,
            userId: masterActor.userId,
          },
          orderBy: [{ createdAt: "asc" }],
          select: { id: true, name: true, description: true, content: true, files: true },
        });
        if (masterSkills.length > 0) {
          const skillNameById = new Map(masterSkills.map((s) => [s.id, s.name]));
          skills = masterSkills.map((s) => {
            const parsedFiles = skillFiles(s.files);
            return {
              name: s.name,
              description: s.description,
              content: s.content,
              ...(Object.keys(parsedFiles).length > 0 ? { files: parsedFiles } : {}),
            };
          });
          const mappedGrants: BlueprintSkillGrant[] = [];
          const seenGrantKeys = new Set<string>();
          for (const g of masterGrants) {
            const role = roleByMasterBotId.get(g.botId);
            const skillName = skillNameById.get(g.skillId);
            if (!role || !skillName) continue;
            const key = `${role}|${skillName}`;
            if (seenGrantKeys.has(key)) continue;
            seenGrantKeys.add(key);
            mappedGrants.push({ role, skillName });
          }
          if (mappedGrants.length > 0) {
            grants = mappedGrants;
          }
        }
      }
    }

    // Clone Sỹ routines (always inactive when created in target; supplement from catalog if < 2).
    const syMasterBot = masterBotByRole.get("Sỹ")!;
    let routines = fallback.routines;
    if (typeof prisma.routine?.findMany === "function") {
      const masterRoutines = await prisma.routine.findMany({
        where: {
          spaceId: masterActor.spaceId,
          userId: masterActor.userId,
          botId: syMasterBot.id,
        },
        orderBy: [{ createdAt: "asc" }],
        select: { name: true, prompt: true, crons: true, timezone: true },
      });
      if (masterRoutines.length > 0) {
        const clonedRoutines: BlueprintRoutine[] = masterRoutines.map((r) => ({
          role: "Sỹ",
          name: r.name,
          prompt: r.prompt,
          crons: [...r.crons],
          timezone: r.timezone || "Asia/Ho_Chi_Minh",
        }));
        const existingNames = new Set(clonedRoutines.map((r) => r.name));
        if (clonedRoutines.length < 2) {
          for (const catRoutine of fallback.routines) {
            if (!existingNames.has(catRoutine.name)) {
              clonedRoutines.push(catRoutine);
              existingNames.add(catRoutine.name);
            }
          }
        }
        routines = clonedRoutines;
      }
    }

    // Clone operational bot MEMORY.md documents (decrypted via runAsTenant, scrubbed, no MemoryRevision).
    const botMemories: Record<string, string> = { ...fallback.botMemories };
    if (typeof prisma.memoryDocument?.findMany === "function") {
      const botDocs = await prisma.memoryDocument.findMany({
        where: {
          spaceId: masterActor.spaceId,
          userId: masterActor.userId,
          scope: "bot",
          botId: { in: masterBotIds },
          path: "MEMORY.md",
        },
        select: { botId: true, path: true, content: true },
      });
      for (const doc of botDocs) {
        if (!doc.botId) continue;
        const role = roleByMasterBotId.get(doc.botId);
        if (!role) continue;
        const scrubbed = scrubOperationalMemory(doc.content);
        if (!isEmptyBotMemory({ path: "MEMORY.md", content: scrubbed })) {
          botMemories[role] = scrubbed;
        }
      }
    }

    // Clone non-secret Space notification / auto-review workflow preferences if present.
    let preferences: BlueprintSpacePreferences | null = null;
    const notif =
      typeof prisma.notificationPreference?.findFirst === "function"
        ? await prisma.notificationPreference.findFirst({
            where: { spaceId: masterActor.spaceId, userId: masterActor.userId },
            select: { finish: true, help: true, takeover: true },
          })
        : null;
    const autoReview =
      typeof prisma.actionAutoReviewPreference?.findFirst === "function"
        ? await prisma.actionAutoReviewPreference.findFirst({
            where: { spaceId: masterActor.spaceId, userId: masterActor.userId },
            select: { enabled: true, skipApprovals: true },
          })
        : null;
    if (notif || autoReview) {
      preferences = {
        ...(notif ? { notifications: notif } : {}),
        ...(autoReview ? { autoReview } : {}),
      };
    }

    return {
      source: "master_admin",
      masterActor,
      bots,
      skills,
      grants,
      routines,
      botMemories,
      userMemory,
      preferences,
    };
  });
}
