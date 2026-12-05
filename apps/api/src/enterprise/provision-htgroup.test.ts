import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PrismaClient } from "@rakazo/db";
import { installAuditEventStore, runAsSystem } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEnterpriseEmployee } from "./admin-employees.js";
import { cloneDuyChannels } from "./clone-duy-channels.js";
import { cloneHtgTenantAssets } from "./clone-htg-tenant-assets.js";
import { provisionHtGroup, validateHtGroupCatalog } from "./provision-htgroup.js";

const NOW = new Date("2026-12-02T09:30:00.000Z");

type Row = Record<string, unknown>;
type QueryArgs = {
  where?: Row;
  select?: Row;
  include?: Row;
  data?: Row;
};
type MemDb = ReturnType<typeof createInMemoryEnterpriseDb>;

function createInMemoryEnterpriseDb() {
  let idSeq = 0;
  const nextId = (prefix: string) => `${prefix}-${++idSeq}`;

  const users: Row[] = [
    {
      id: "master-user",
      name: "Master Admin",
      email: "owner@example.org",
      emailVerified: true,
      botAvatarSet: "organic",
      deactivatedAt: null,
      createdAt: NOW,
    },
  ];
  const accounts: Row[] = [
    {
      id: "acc-master",
      userId: "master-user",
      providerId: "credential",
      password: "master-secret-hash",
    },
  ];
  const sessions: Row[] = [
    {
      id: "sess-master",
      userId: "master-user",
      token: "master-session-token",
      expiresAt: new Date(NOW.getTime() + 86_400_000),
    },
  ];
  const organizations: Row[] = [{ id: "org-1", name: "HT Group", slug: "ht-group" }];
  const members: Row[] = [
    {
      id: "mem-master",
      organizationId: "org-1",
      userId: "master-user",
      role: "owner",
      createdAt: NOW,
    },
  ];
  const spaces: Row[] = [
    {
      id: "master-space",
      organizationId: "org-1",
      name: "Personal",
      isDefault: true,
      createdByUserId: "master-user",
      deletingAt: null,
      createdAt: NOW,
    },
  ];
  const spaceMembers: Row[] = [
    {
      id: "sm-master",
      spaceId: "master-space",
      organizationId: "org-1",
      userId: "master-user",
      role: "owner",
      createdAt: NOW,
    },
  ];
  const employeeLicenses: Row[] = [];
  const bots: Row[] = [];
  const threads: Row[] = [];
  const messages: Row[] = [
    {
      id: "msg-master-1",
      threadId: "thr-master-sy",
      role: "user",
      blocks: [{ kind: "text", text: "Master private chat" }],
    },
  ];
  const runs: Row[] = [
    { id: "run-master-1", spaceId: "master-space", userId: "master-user", status: "completed" },
  ];
  const browserProfiles: Row[] = [];
  const computers: Row[] = [];
  const agentSkills: Row[] = [];
  const botSkillGrants: Row[] = [];
  const routines: Row[] = [];
  const memoryDocuments: Row[] = [
    {
      id: "mem-master-user",
      spaceId: "master-space",
      userId: "master-user",
      botId: null,
      scope: "user",
      path: "MEMORY.md",
      content:
        "Master operational rule: keep 10-35% source retention. Leak check sk-proj-SecretKey1234567890abcdef",
      revision: 3,
    },
  ];
  const memoryRevisions: Row[] = [
    {
      id: "rev-master-1",
      documentId: "mem-master-user",
      revision: 1,
      content: "old master revision",
    },
  ];
  const notificationPreferences: Row[] = [
    {
      id: "notif-master",
      spaceId: "master-space",
      userId: "master-user",
      finish: false,
      help: true,
      takeover: false,
    },
  ];
  const actionAutoReviewPreferences: Row[] = [
    {
      id: "auto-master",
      spaceId: "master-space",
      userId: "master-user",
      enabled: true,
      skipApprovals: false,
    },
  ];

  // Forbidden secret/auth/device/channel records on Master Admin — must NEVER be cloned.
  const userModelCredentials: Row[] = [
    { id: "umc-master", userId: "master-user", provider: "openai", secretId: "sec-master" },
  ];
  const userModelRoleChoices: Row[] = [
    { userId: "master-user", role: "main", position: 0, provider: "openai", modelId: "gpt-4o" },
  ];
  const vaultCredentials: Row[] = [
    { id: "vc-master", spaceId: "master-space", userId: "master-user", label: "Master Vault" },
  ];
  const botSecrets: Row[] = [
    { id: "bs-master", botId: "bot-master-sy", spaceId: "master-space", key: "BOT_TOKEN" },
  ];
  const agentSecrets: Row[] = [
    { id: "as-master", spaceId: "master-space", userId: "master-user", name: "AGENT_TOKEN" },
  ];
  const apiKeys: Row[] = [
    { id: "ak-master", referenceId: "master-user", key: "hash-master-api-key" },
  ];
  const connections: Row[] = [
    { id: "conn-master", spaceId: "master-space", userId: "master-user", provider: "youtube" },
  ];
  const mcpServers: Row[] = [
    { id: "mcp-master", spaceId: "master-space", userId: "master-user", slug: "master-mcp" },
  ];
  const userVoiceCredentials: Row[] = [
    { id: "uvc-master", userId: "master-user", provider: "elevenlabs" },
  ];
  const htgWorkerDevices: Row[] = [
    { id: "dev-master", userId: "master-user", organizationId: "org-1" },
  ];
  const htgWorkerPairings: Row[] = [
    { id: "pair-master", userId: "master-user", organizationId: "org-1" },
  ];
  const htgWorkerLeases: Row[] = [{ id: "lease-master", workerId: "dev-master" }];
  const contentChannels: Row[] = [
    { id: "cc-master", organizationId: "org-1", name: "Master YouTube Channel" },
  ];

  function matchWhere(row: Row, where?: Row): boolean {
    if (!where) return true;
    for (const [key, cond] of Object.entries(where)) {
      if (key === "AND" && Array.isArray(cond)) {
        if (!cond.every((sub) => matchWhere(row, sub as Row))) return false;
        continue;
      }
      if (key === "OR" && Array.isArray(cond)) {
        if (!cond.some((sub) => matchWhere(row, sub as Row))) return false;
        continue;
      }
      if (key === "NOT" && cond && typeof cond === "object") {
        if (matchWhere(row, cond as Row)) return false;
        continue;
      }
      if (key === "space" && cond && typeof cond === "object") {
        const sp = spaces.find((s) => s.id === row.spaceId);
        if (!sp || !matchWhere(sp, cond as Row)) return false;
        continue;
      }
      if (key === "user" && cond && typeof cond === "object") {
        const u = users.find((x) => x.id === row.userId);
        if (!u || !matchWhere(u, cond as Row)) return false;
        continue;
      }
      if (key === "spaceId_spawnKey" && cond && typeof cond === "object") {
        const c = cond as Row;
        if (row.spaceId !== c.spaceId || row.spawnKey !== c.spawnKey) return false;
        continue;
      }
      const val = row[key];
      if (
        cond !== null &&
        typeof cond === "object" &&
        !Array.isArray(cond) &&
        !(cond instanceof Date)
      ) {
        const c = cond as Row;
        if ("in" in c && Array.isArray(c.in)) {
          if (!c.in.includes(val)) return false;
        }
        if ("startsWith" in c && typeof c.startsWith === "string") {
          if (typeof val !== "string" || !val.startsWith(c.startsWith)) return false;
        }
        if ("lte" in c && c.lte instanceof Date) {
          if (!(val instanceof Date) || val.getTime() > c.lte.getTime()) return false;
        }
        if ("gt" in c && c.gt instanceof Date) {
          if (!(val instanceof Date) || val.getTime() <= c.gt.getTime()) return false;
        }
        if ("not" in c) {
          if (val === c.not) return false;
        }
      } else if (val !== cond) {
        return false;
      }
    }
    return true;
  }

  function applySelect(row: Row | null, select?: Row, include?: Row) {
    if (!row) return null;
    const out: Row = { ...row };
    if (include?.thread) {
      const thr = threads.find((t) => t.botId === row.id) ?? null;
      out.thread = thr ? { ...thr, reads: [] } : null;
    }
    if (include?.computer) {
      out.computer = computers.find((c) => c.id === row.computerId) ?? null;
    }
    if (select) {
      const picked: Row = {};
      for (const [k, v] of Object.entries(select)) {
        if (!v) continue;
        if (k === "user" && typeof v === "object") {
          const u = users.find((x) => x.id === row.userId) ?? null;
          picked.user = applySelect(u, (v as { select?: Row }).select);
        } else if (k === "space" && typeof v === "object") {
          const sp = spaces.find((s) => s.id === row.spaceId) ?? null;
          picked.space = applySelect(sp, (v as { select?: Row }).select);
        } else {
          picked[k] = out[k];
        }
      }
      return picked;
    }
    return out;
  }

  const db = {
    $queryRaw: vi.fn(async () => [{ botAvatarSet: "organic" }]),
    deploymentSettings: {
      findUnique: vi.fn(async () => ({ id: "default", computerHost: null })),
    },
    organization: {
      findUnique: vi.fn(
        async ({ where }: QueryArgs) => organizations.find((o) => matchWhere(o, where)) ?? null,
      ),
    },
    user: {
      findUnique: vi.fn(async ({ where, select }: QueryArgs) =>
        applySelect(users.find((u) => matchWhere(u, where)) ?? null, select),
      ),
      findFirst: vi.fn(async ({ where, select }: QueryArgs) =>
        applySelect(users.find((u) => matchWhere(u, where)) ?? null, select),
      ),
      create: vi.fn(async ({ data = {}, select }: QueryArgs) => {
        const row: Row = {
          ...data,
          emailVerified: data.emailVerified ?? false,
          botAvatarSet: "organic",
          deactivatedAt: null,
          createdAt: NOW,
        };
        const nestedAccounts = data.accounts as { create?: Row } | undefined;
        if (nestedAccounts?.create) {
          accounts.push({ ...nestedAccounts.create, userId: row.id });
        }
        delete row.accounts;
        users.push(row);
        return applySelect(row, select);
      }),
    },
    member: {
      findFirst: vi.fn(async ({ where, select }: QueryArgs) =>
        applySelect(members.find((m) => matchWhere(m, where)) ?? null, select),
      ),
      findMany: vi.fn(async ({ where, select }: QueryArgs) =>
        members.filter((m) => matchWhere(m, where)).map((m) => applySelect(m, select)),
      ),
      create: vi.fn(async ({ data = {} }: QueryArgs) => {
        members.push({ ...data });
        return data;
      }),
    },
    space: {
      findUnique: vi.fn(async ({ where, select }: QueryArgs) =>
        applySelect(spaces.find((s) => matchWhere(s, where)) ?? null, select),
      ),
      findFirst: vi.fn(async ({ where, select }: QueryArgs) =>
        applySelect(spaces.find((s) => matchWhere(s, where)) ?? null, select),
      ),
      create: vi.fn(async ({ data = {} }: QueryArgs) => {
        const row = { isDefault: false, deletingAt: null, ...data };
        spaces.push(row);
        return row;
      }),
    },
    spaceMember: {
      findUnique: vi.fn(async ({ where, select }: QueryArgs) => {
        const key = where?.spaceId_userId as { spaceId: string; userId: string } | undefined;
        const found = key
          ? (spaceMembers.find((sm) => sm.spaceId === key.spaceId && sm.userId === key.userId) ??
            null)
          : (spaceMembers.find((sm) => matchWhere(sm, where)) ?? null);
        return applySelect(found, select);
      }),
      findFirst: vi.fn(async ({ where, select }: QueryArgs) =>
        applySelect(spaceMembers.find((sm) => matchWhere(sm, where)) ?? null, select),
      ),
      count: vi.fn(
        async ({ where }: QueryArgs) => spaceMembers.filter((sm) => matchWhere(sm, where)).length,
      ),
      create: vi.fn(async ({ data = {} }: QueryArgs) => {
        spaceMembers.push({ ...data });
        return data;
      }),
      deleteMany: vi.fn(async ({ where }: QueryArgs) => {
        const before = spaceMembers.length;
        for (let i = spaceMembers.length - 1; i >= 0; i -= 1) {
          if (matchWhere(spaceMembers[i]!, where)) spaceMembers.splice(i, 1);
        }
        return { count: before - spaceMembers.length };
      }),
    },
    employeeLicense: {
      findFirst: vi.fn(async ({ where, select }: QueryArgs) =>
        applySelect(employeeLicenses.find((l) => matchWhere(l, where)) ?? null, select),
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: QueryArgs) => {
        const found = employeeLicenses.find((l) => matchWhere(l, where));
        if (!found) throw new Error("License not found");
        return found;
      }),
      create: vi.fn(async ({ data = {} }: QueryArgs) => {
        const row = { id: nextId("lic"), revokedAt: null, ...data };
        employeeLicenses.push(row);
        return row;
      }),
      updateMany: vi.fn(async ({ where, data = {} }: QueryArgs) => {
        let count = 0;
        for (const row of employeeLicenses) {
          if (matchWhere(row, where)) {
            Object.assign(row, data);
            count += 1;
          }
        }
        return { count };
      }),
    },
    computer: {
      findFirst: vi.fn(
        async ({ where }: QueryArgs) => computers.find((c) => matchWhere(c, where)) ?? null,
      ),
      findUnique: vi.fn(async ({ where, select }: QueryArgs) =>
        applySelect(computers.find((c) => matchWhere(c, where)) ?? null, select),
      ),
      count: vi.fn(
        async ({ where }: QueryArgs) => computers.filter((c) => matchWhere(c, where)).length,
      ),
      create: vi.fn(async ({ data = {} }: QueryArgs) => {
        const row = { id: nextId("comp"), ...data };
        computers.push(row);
        return row;
      }),
      upsert: vi.fn(
        async ({ where, create = {}, update = {} }: QueryArgs & { create?: Row; update?: Row }) => {
          const existing = computers.find((c) => matchWhere(c, where));
          if (existing) {
            Object.assign(existing, update);
            return existing;
          }
          const row = { id: nextId("comp"), ...create };
          computers.push(row);
          return row;
        },
      ),
    },
    bot: {
      findFirst: vi.fn(async ({ where, select, include }: QueryArgs) =>
        applySelect(bots.find((b) => matchWhere(b, where)) ?? null, select, include),
      ),
      findFirstOrThrow: vi.fn(async ({ where, select, include }: QueryArgs) => {
        const found = bots.find((b) => matchWhere(b, where));
        if (!found) throw new Error("Bot not found");
        return applySelect(found, select, include);
      }),
      findMany: vi.fn(async ({ where, select, include }: QueryArgs) =>
        bots.filter((b) => matchWhere(b, where)).map((b) => applySelect(b, select, include)),
      ),
      findUnique: vi.fn(async ({ where, select, include }: QueryArgs) =>
        applySelect(bots.find((b) => matchWhere(b, where)) ?? null, select, include),
      ),
      aggregate: vi.fn(async ({ where }: QueryArgs) => {
        const matching = bots.filter((b) => matchWhere(b, where));
        const maxPos = matching.reduce(
          (acc, b) => Math.max(acc, typeof b.position === "number" ? b.position : 0),
          -1,
        );
        return { _max: { position: maxPos >= 0 ? maxPos : null } };
      }),
      create: vi.fn(async ({ data = {} }: QueryArgs) => {
        const row = {
          id: (data.id as string | undefined) ?? nextId("bot"),
          archivedAt: null,
          parentBotId: null,
          memoryScope: null,
          pinned: false,
          sectionId: null,
          crossSpaceCommunication: true,
          dailyCheckIns: true,
          fleetManagement: true,
          replyMode: "chat",
          disabledBuiltinTools: [],
          createdAt: NOW,
          updatedAt: NOW,
          ...data,
        };
        bots.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data = {} }: QueryArgs) => {
        const row = bots.find((b) => matchWhere(b, where));
        if (!row) throw new Error("Bot not found for update");
        Object.assign(row, data);
        return row;
      }),
    },
    thread: {
      create: vi.fn(async ({ data = {} }: QueryArgs) => {
        const row = { id: nextId("thr"), ...data };
        threads.push(row);
        return row;
      }),
    },
    browserProfile: {
      create: vi.fn(async ({ data = {} }: QueryArgs) => {
        const row = { id: nextId("bp"), ...data };
        browserProfiles.push(row);
        return row;
      }),
    },
    agentSkill: {
      findFirst: vi.fn(async ({ where, select }: QueryArgs) =>
        applySelect(agentSkills.find((s) => matchWhere(s, where)) ?? null, select),
      ),
      findMany: vi.fn(async ({ where, select }: QueryArgs) =>
        agentSkills.filter((s) => matchWhere(s, where)).map((s) => applySelect(s, select)),
      ),
      create: vi.fn(async ({ data = {} }: QueryArgs) => {
        const row = { id: nextId("skill"), createdAt: NOW, ...data };
        agentSkills.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data = {} }: QueryArgs) => {
        const row = agentSkills.find((s) => matchWhere(s, where));
        if (!row) throw new Error("Skill not found");
        Object.assign(row, data);
        return row;
      }),
    },
    botSkillGrant: {
      findFirst: vi.fn(async ({ where, select }: QueryArgs) =>
        applySelect(botSkillGrants.find((g) => matchWhere(g, where)) ?? null, select),
      ),
      findMany: vi.fn(async ({ where, select }: QueryArgs) =>
        botSkillGrants.filter((g) => matchWhere(g, where)).map((g) => applySelect(g, select)),
      ),
      create: vi.fn(async ({ data = {} }: QueryArgs) => {
        const row = { id: nextId("grant"), ...data };
        botSkillGrants.push(row);
        return row;
      }),
    },
    routine: {
      findFirst: vi.fn(async ({ where, select }: QueryArgs) =>
        applySelect(routines.find((r) => matchWhere(r, where)) ?? null, select),
      ),
      findMany: vi.fn(async ({ where, select }: QueryArgs) =>
        routines.filter((r) => matchWhere(r, where)).map((r) => applySelect(r, select)),
      ),
      create: vi.fn(async ({ data = {} }: QueryArgs) => {
        const row = { id: nextId("rtn"), createdAt: NOW, ...data };
        routines.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data = {} }: QueryArgs) => {
        const row = routines.find((r) => matchWhere(r, where));
        if (!row) throw new Error("Routine not found");
        Object.assign(row, data);
        return row;
      }),
    },
    memoryDocument: {
      findFirst: vi.fn(async ({ where, select }: QueryArgs) =>
        applySelect(memoryDocuments.find((m) => matchWhere(m, where)) ?? null, select),
      ),
      findFirstOrThrow: vi.fn(async ({ where, select }: QueryArgs) => {
        const found = memoryDocuments.find((m) => matchWhere(m, where));
        if (!found) throw new Error("MemoryDocument not found");
        return applySelect(found, select);
      }),
      findMany: vi.fn(async ({ where, select }: QueryArgs) =>
        memoryDocuments.filter((m) => matchWhere(m, where)).map((m) => applySelect(m, select)),
      ),
      create: vi.fn(async ({ data = {} }: QueryArgs) => {
        const row = { id: nextId("memdoc"), revision: 1, ...data };
        memoryDocuments.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data = {} }: QueryArgs) => {
        const row = memoryDocuments.find((m) => matchWhere(m, where));
        if (!row) throw new Error("MemoryDocument not found for update");
        Object.assign(row, data);
        return row;
      }),
    },
    memoryRevision: {
      findMany: vi.fn(async () => memoryRevisions),
    },
    notificationPreference: {
      findFirst: vi.fn(async ({ where, select }: QueryArgs) =>
        applySelect(notificationPreferences.find((n) => matchWhere(n, where)) ?? null, select),
      ),
      create: vi.fn(async ({ data = {} }: QueryArgs) => {
        const row = { id: nextId("notif"), finish: true, help: true, takeover: true, ...data };
        notificationPreferences.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data = {} }: QueryArgs) => {
        const row = notificationPreferences.find((n) => matchWhere(n, where));
        if (!row) throw new Error("NotificationPreference not found");
        Object.assign(row, data);
        return row;
      }),
    },
    actionAutoReviewPreference: {
      findFirst: vi.fn(async ({ where, select }: QueryArgs) =>
        applySelect(actionAutoReviewPreferences.find((a) => matchWhere(a, where)) ?? null, select),
      ),
      create: vi.fn(async ({ data = {} }: QueryArgs) => {
        const row = { id: nextId("auto"), enabled: false, skipApprovals: false, ...data };
        actionAutoReviewPreferences.push(row);
        return row;
      }),
    },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) =>
      run({ ...db, $transaction: undefined }),
  };

  return {
    prisma: db as unknown as PrismaClient,
    tables: {
      users,
      accounts,
      sessions,
      organizations,
      members,
      spaces,
      spaceMembers,
      employeeLicenses,
      bots,
      threads,
      messages,
      runs,
      agentSkills,
      botSkillGrants,
      routines,
      memoryDocuments,
      memoryRevisions,
      notificationPreferences,
      actionAutoReviewPreferences,
      userModelCredentials,
      userModelRoleChoices,
      vaultCredentials,
      botSecrets,
      agentSecrets,
      apiKeys,
      connections,
      mcpServers,
      userVoiceCredentials,
      htgWorkerDevices,
      htgWorkerPairings,
      htgWorkerLeases,
      contentChannels,
    },
  };
}

function seedMasterAdminInDb(mem: MemDb) {
  const roles = ["Sỹ", "Trang", "Huy", "Duy"] as const;
  for (const role of roles) {
    const botId = `bot-master-${role}`;
    mem.tables.bots.push({
      id: botId,
      spaceId: "master-space",
      userId: "master-user",
      name: role,
      description: `Master ${role} description`,
      instructions: `Master ${role} customized instructions v2`,
      color: "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
      avatarSet: "organic",
      avatarSetPinned: true,
      fleetManagement: role === "Sỹ",
      notifyOnFinish: true,
      replyMode: "chat",
      thinkingLevel: "high",
      disabledBuiltinTools: ["shell"],
      modelProvider: "openai",
      modelId: "gpt-4o",
      crossSpaceCommunication: true,
      spawnKey: `htgroup:master-user:${role}`,
      archivedAt: null,
      position: roles.indexOf(role),
      createdAt: NOW,
      updatedAt: NOW,
    });
    mem.tables.threads.push({
      id: `thr-master-${role}`,
      spaceId: "master-space",
      botId,
      userId: "master-user",
    });
    mem.tables.memoryDocuments.push({
      id: `mem-master-${role}`,
      spaceId: "master-space",
      userId: "master-user",
      botId,
      scope: "bot",
      path: "MEMORY.md",
      content:
        role === "Trang"
          ? "Trang watchlist: Flagler Sheriff Office. Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature"
          : `Operational notes for ${role} from Master Admin`,
      revision: 2,
    });
  }

  for (let i = 0; i < 20; i += 1) {
    const role = roles[i % 4]!;
    const skillId = `skill-master-${i + 1}`;
    mem.tables.agentSkills.push({
      id: skillId,
      spaceId: "master-space",
      userId: "master-user",
      name: `master-skill-${i + 1}`,
      description: `Skill ${i + 1} edited by Master`,
      content: `# Skill ${i + 1}\nMaster workflow instructions`,
      files: { "references/guide.md": `Guide for skill ${i + 1}` },
      source: "user",
      createdAt: NOW,
    });
    mem.tables.botSkillGrants.push({
      id: `grant-master-${i + 1}`,
      spaceId: "master-space",
      botId: `bot-master-${role}`,
      skillId,
    });
  }

  mem.tables.routines.push(
    {
      id: "rtn-master-prod",
      spaceId: "master-space",
      userId: "master-user",
      botId: "bot-master-Sỹ",
      threadId: "thr-master-Sỹ",
      name: "HT-GROUP — QUY TRÌNH HẰNG NGÀY",
      prompt: "Master daily production routine prompt",
      crons: ["0 7 * * *"],
      timezone: "Asia/Ho_Chi_Minh",
      active: true,
      createdAt: NOW,
    },
    {
      id: "rtn-master-preview",
      spaceId: "master-space",
      userId: "master-user",
      botId: "bot-master-Sỹ",
      threadId: "thr-master-Sỹ",
      name: "HT-GROUP 01 — KIỂM THỬ DIRECT SỸ → TRANG → HUY",
      prompt: "Master direct preview routine prompt",
      crons: ["0 9 * * *"],
      timezone: "Asia/Ho_Chi_Minh",
      active: true,
      createdAt: NOW,
    },
  );
}

async function createTempCatalogDir(root: string, nonEmptyMemory = false) {
  const dir = path.join(root, "private-skills", "htgroup-catalog");
  await mkdir(dir, { recursive: true });
  const roles = ["Sỹ", "Trang", "Huy", "Duy"] as const;
  const catalog = {
    schema: "htgroup-catalog",
    version: 2,
    roles: [...roles],
    bots: roles.map((role) => ({
      role,
      name: role,
      description: `Catalog ${role}`,
      instructions: `Catalog ${role} instructions`,
      color: "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
      avatarSet: "organic" as const,
      avatarSetPinned: false,
      fleetManagement: role === "Sỹ",
      notifyOnFinish: true,
      replyMode: "chat",
      modelProvider: null,
      modelId: null,
    })),
    skills: Array.from({ length: 20 }, (_, i) => ({
      role: roles[i % 4]!,
      name: `catalog-skill-${i + 1}`,
      description: `Catalog skill ${i + 1}`,
      content: `# Catalog skill ${i + 1}`,
    })),
    routines: [
      {
        role: "Sỹ",
        name: "HT-GROUP — QUÉT YOUTUBE 06:00 (CHƯA BẬT)",
        prompt: "Catalog daily 06:00 prompt",
        crons: "0 6 * * *",
        active: false,
      },
      {
        role: "Sỹ",
        name: "HT-GROUP 01 — KIỂM THỬ DIRECT SỸ → TRANG → HUY",
        prompt: "Catalog preview prompt",
        crons: "0 9 * * *",
        active: false,
      },
    ],
    memory: roles.map((role) => ({
      role,
      scope: "bot",
      path: "MEMORY.md",
      content: nonEmptyMemory ? `Catalog operational memory for ${role}` : "",
    })),
  };
  const buf = Buffer.from(JSON.stringify(catalog), "utf8");
  const digest = createHash("sha256").update(buf).digest("hex");
  await writeFile(path.join(dir, "catalog-v2.json"), buf);
  await writeFile(
    path.join(dir, "manifest.json"),
    JSON.stringify({
      currentVersion: 2,
      versions: { "2": { catalogFile: "catalog-v2.json", sha256: digest } },
    }),
  );
  return path.join(root, "private-skills");
}

async function createTempFilesystemState(root: string, masterScopeKey: string) {
  const bridgeRoot = path.join(root, "bridge");
  const tenantsRoot = path.join(root, "tenants");
  const duyRoot = path.join(root, "duy-state");
  await mkdir(bridgeRoot, { recursive: true, mode: 0o700 });

  // Master warehouse
  const masterTenantDir = path.join(tenantsRoot, masterScopeKey);
  const masterAssetsDir = path.join(masterTenantDir, "assets");
  await mkdir(masterAssetsDir, { recursive: true, mode: 0o700 });
  await mkdir(path.join(masterTenantDir, "quarantine"), { recursive: true, mode: 0o700 });
  await writeFile(path.join(masterTenantDir, "quarantine", "bad.webm"), "quarantine");

  const clipContent = Buffer.from("fake-webm-media-payload-0123456789");
  const clipHash = createHash("sha256").update(clipContent).digest("hex");
  await writeFile(path.join(masterAssetsDir, "sample-clip.webm"), clipContent, { mode: 0o600 });
  await symlink("/etc/passwd", path.join(masterAssetsDir, "evil-symlink.webm"));

  await writeFile(
    path.join(masterTenantDir, "source-catalog.json"),
    JSON.stringify({
      version: 1,
      scope: masterScopeKey,
      recorded_at: "2026-12-01T09:00:00+07:00",
      cases: {
        "case-01": {
          agency: "Flagler County Sheriff's Office",
          incident: "Bodycam incident 01",
          files: [
            {
              asset_ref: "asset-case-01-1",
              source_id: "src-case-01-1",
              relative_path: "sample-clip.webm",
              duration_seconds: 120,
              sha256: clipHash,
            },
          ],
        },
      },
    }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(masterTenantDir, "approved-assets.json"),
    JSON.stringify({
      version: 1,
      scope: masterScopeKey,
      recorded_at: "2026-12-01T09:00:00+07:00",
      basis: "Public domain agency release",
      assets: {
        "asset-case-01-1": {
          relative_path: "sample-clip.webm",
          file_sha256: clipHash,
          rights_verified: true,
          rights_evidence_ref: "rights-evidence.json",
        },
      },
    }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(masterTenantDir, "rights-evidence.json"),
    JSON.stringify({
      schema_version: "htg.rights-evidence.v1",
      recorded_at: "2026-12-01T09:00:00+07:00",
      sources: {
        "sample-clip.webm": {
          agency: "Flagler County Sheriff's Office",
          basis: "US public domain",
          limits: "Editorial review",
        },
      },
      operator_directive: {
        recorded_at: "2026-12-01T08:00:00+07:00",
        text: "Master Admin directive for 20-25 minute bodycam compilation.",
      },
    }),
    { mode: 0o600 },
  );
  // Forbidden tenant files — must NEVER be copied.
  await writeFile(
    path.join(masterTenantDir, "case-usage.json"),
    JSON.stringify({ "case-01": "htg-old-job" }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(masterTenantDir, "voice-grant.json"),
    JSON.stringify({ authorized: true, scope: masterScopeKey }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(masterTenantDir, "manual-batch.json"),
    JSON.stringify({ batch: "old" }),
    { mode: 0o600 },
  );
  await writeFile(path.join(masterTenantDir, ".warehouse.lock"), "", { mode: 0o600 });

  // Duy publisher state
  const masterChanDir = path.join(duyRoot, "channels", "yt-1111222233334444");
  await mkdir(masterChanDir, { recursive: true, mode: 0o700 });
  await mkdir(path.join(duyRoot, "inbox", "job-secret"), { recursive: true, mode: 0o700 });
  await mkdir(path.join(duyRoot, "approvals"), { recursive: true, mode: 0o700 });
  await mkdir(path.join(duyRoot, "archived_channels"), { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(duyRoot, "service_web_client.json"),
    JSON.stringify({
      web: {
        client_id: "123456-shared.apps.googleusercontent.com",
        project_id: "ht-group-youtube",
        client_secret: "GOCSPX-shared-web-client-secret",
        auth_uri: "https://accounts.google.com/o/oauth2/auth",
        token_uri: "https://oauth2.googleapis.com/token",
        redirect_uris: ["https://admin.example.org/duy-youtube/oauth/callback"],
      },
    }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(masterChanDir, "config.json"),
    JSON.stringify({
      account_id: "yt-1111222233334444",
      config_revision: "master-rev-001",
      label: "Kênh Bodycam Master",
      privacy: "unlisted",
      daily_limit: 2,
      release_times: ["09:00", "21:00"],
      made_for_kids: false,
      audience_confirmed: true,
      category_id: "22",
      notify_subscribers: false,
      minimum_lead_minutes: 300,
      oauth_project: "ht-group-youtube",
      oauth_kind: "web",
      oauth_scopes: ["https://www.googleapis.com/auth/youtube.upload"],
      enabled: true,
      channel_id: "UC1234567890123456789012",
      expected_channel_id: "UC1234567890123456789012",
      channel_title: "Master Private YouTube",
      channel_url: "https://www.youtube.com/channel/UC1234567890123456789012",
      channel_avatar: "https://yt3.ggpht.com/master-avatar",
      email_hint: "master-private-gmail@gmail.com",
      reauth_required: false,
      created_at: "2026-12-01T00:00:00+00:00",
    }),
    { mode: 0o600 },
  );
  // Forbidden OAuth & ledger files — must NEVER be copied.
  await writeFile(
    path.join(masterChanDir, "token.json"),
    JSON.stringify({ refresh_token: "1//MASTER_SECRET_OAUTH_TOKEN" }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(masterChanDir, "token.pending.json"),
    JSON.stringify({ refresh_token: "1//PENDING" }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(masterChanDir, "pending.json"),
    JSON.stringify({ channel_id: "UC123" }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(masterChanDir, "client_secrets.json"),
    JSON.stringify({ web: { client_secret: "GOCSPX-per-channel-should-not-copy" } }),
    { mode: 0o600 },
  );
  await writeFile(path.join(duyRoot, "ledger.sqlite"), "sqlite-secret-ledger", { mode: 0o600 });
  await writeFile(path.join(duyRoot, "dispatcher_status.json"), JSON.stringify({ version: 1 }), {
    mode: 0o600,
  });
  await writeFile(
    path.join(duyRoot, "access.json"),
    JSON.stringify({ version: 1, issued_at: 1000, users: ["master-user"] }),
    { mode: 0o600 },
  );

  return { bridgeRoot, tenantsRoot, duyRoot };
}

let tempRoot: string | undefined;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "htg-provision-clone-"));
  installAuditEventStore({
    auditEvent: { createMany: vi.fn(async () => ({ count: 1 })) },
    space: { findUnique: vi.fn().mockResolvedValue(null) },
    user: { findUnique: vi.fn().mockResolvedValue({ email: "owner@example.org" }) },
    member: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
  } as never);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  installAuditEventStore(undefined);
  if (tempRoot) {
    await rm(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  }
});

describe("Admin-to-Employee HT-Group Cloning & Isolation", () => {
  it("clones bots, skills, inactive routines, scrubbed memories, warehouse, directive, and sanitized Duy channels on + Tạo nhân viên mới", async () => {
    const mem = createInMemoryEnterpriseDb();
    seedMasterAdminInDb(mem);

    const masterScopeKey = createHash("sha256").update("master-user|master-space").digest("hex");
    const skillsDir = await createTempCatalogDir(tempRoot!, true);
    const { bridgeRoot, tenantsRoot, duyRoot } = await createTempFilesystemState(
      tempRoot!,
      masterScopeKey,
    );

    vi.stubEnv("PRIVATE_SKILLS_DIR", skillsDir);
    vi.stubEnv("HTG_BRIDGE_ROOT", bridgeRoot);
    vi.stubEnv("HTG_TENANTS_ROOT", tenantsRoot);
    vi.stubEnv("DUY_STATE_ROOT", duyRoot);
    vi.stubEnv("HTG_MASTER_WAREHOUSE_SCOPE", masterScopeKey);
    vi.stubEnv("RAKAZO_ADMIN_EMAILS", "owner@example.org");

    // Non-empty memory in catalog-v2.json must NOT block validateHtGroupCatalog.
    await expect(validateHtGroupCatalog()).resolves.toBeUndefined();

    const auth = {
      $context: Promise.resolve({
        password: { hash: vi.fn().mockResolvedValue("emp-hashed-pw") },
      }),
    };
    const adminActor = { userId: "master-user", spaceId: "master-space" };
    const events = { publishOrganizationChange: vi.fn() } as never;

    const created = await createEnterpriseEmployee(
      { prisma: mem.prisma, auth: auth as never },
      adminActor,
      {
        name: "Nhân Viên 01",
        email: "emp01@htgtest.vn",
        password: "strong-password-123",
        role: "employee",
        licenseDays: 30,
        maxDevices: 2,
      },
      NOW,
      async (target) => {
        await provisionHtGroup(
          { prisma: mem.prisma, events, env: { adminEmails: ["owner@example.org"] } },
          adminActor,
          target,
        );
      },
    );

    expect(created.licenseStatus).toBe("active");

    const empSpaceMember = mem.tables.spaceMembers.find((sm) => sm.userId === created.userId);
    expect(empSpaceMember).toBeDefined();
    const empSpaceId = empSpaceMember!.spaceId as string;
    expect(empSpaceId).not.toBe("master-space");

    // 1. Bots cloned with allowlist + stripped model/crossSpace + per-employee spawnKey
    const empBots = mem.tables.bots.filter(
      (b) => b.userId === created.userId && b.spaceId === empSpaceId,
    );
    expect(empBots).toHaveLength(4);
    for (const bot of empBots) {
      expect(bot.instructions).toContain(`Master ${bot.name} customized instructions v2`);
      expect(bot.description).toBe(`Master ${bot.name} description`);
      expect(bot.modelProvider).toBeNull();
      expect(bot.modelId).toBeNull();
      expect(bot.crossSpaceCommunication).toBe(false);
      expect(bot.spawnKey).toBe(`htgroup:${created.userId}:${bot.name}`);
    }

    // 2. Skills & Grants remapped to employee Space and bots
    const empSkills = mem.tables.agentSkills.filter(
      (s) => s.userId === created.userId && s.spaceId === empSpaceId,
    );
    expect(empSkills).toHaveLength(20);
    expect(empSkills[0]!.name).toBe("master-skill-1");
    expect(empSkills[0]!.files).toEqual({ "references/guide.md": "Guide for skill 1" });

    const empGrants = mem.tables.botSkillGrants.filter((g) => g.spaceId === empSpaceId);
    expect(empGrants).toHaveLength(20);
    expect(empGrants.every((g) => empBots.some((b) => b.id === g.botId))).toBe(true);
    expect(empGrants.every((g) => empSkills.some((s) => s.id === g.skillId))).toBe(true);

    // 3. Routines cloned onto employee Sỹ, forced inactive, mapped in scope JSON
    const empSy = empBots.find((b) => b.name === "Sỹ")!;
    const empRoutines = mem.tables.routines.filter(
      (r) => r.userId === created.userId && r.spaceId === empSpaceId,
    );
    expect(empRoutines).toHaveLength(2);
    for (const rtn of empRoutines) {
      expect(rtn.botId).toBe(empSy.id);
      expect(rtn.active).toBe(false);
      expect(rtn.prompt).toContain("Master");
    }
    const empScopeKey = createHash("sha256")
      .update(`${created.userId}|${empSpaceId}`)
      .digest("hex");
    const scopeJson = JSON.parse(
      await readFile(path.join(bridgeRoot, "scopes", `${empScopeKey}.json`), "utf8"),
    );
    const prodRtn = empRoutines.find((r) => r.name === "HT-GROUP — QUY TRÌNH HẰNG NGÀY")!;
    const prevRtn = empRoutines.find(
      (r) => typeof r.name === "string" && r.name.includes("KIỂM THỬ"),
    )!;
    expect(scopeJson.wakeups.productionRoutineId).toBe(prodRtn.id);
    expect(scopeJson.wakeups.previewRoutineId).toBe(prevRtn.id);

    // 4. Operational MemoryDocuments cloned, scrubbed of secrets, NOT wiped to "", NO MemoryRevision copied
    const empDocs = mem.tables.memoryDocuments.filter(
      (m) => m.userId === created.userId && m.spaceId === empSpaceId,
    );
    const empUserMem = empDocs.find(
      (m) => m.scope === "user" && m.botId === null && m.path === "MEMORY.md",
    );
    expect(empUserMem?.content).toContain("Master operational rule: keep 10-35% source retention.");
    expect(empUserMem?.content).not.toContain("sk-proj-SecretKey");
    expect(empUserMem?.content).toContain("[REDACTED_API_KEY]");

    const empTrang = empBots.find((b) => b.name === "Trang")!;
    const empTrangMem = empDocs.find(
      (m) => m.scope === "bot" && m.botId === empTrang.id && m.path === "MEMORY.md",
    );
    expect(empTrangMem?.content).toContain("Trang watchlist: Flagler Sheriff Office.");
    expect(empTrangMem?.content).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(empTrangMem?.content).toContain("Bearer [REDACTED]");
    // Master Admin's secret must NOT be touched/scrubbed in Master Admin's own row
    expect(mem.tables.memoryDocuments.find((m) => m.id === "mem-master-user")?.content).toContain(
      "sk-proj-SecretKey",
    );
    // Zero MemoryRevisions created for employee
    expect(
      mem.tables.memoryRevisions.filter((r) => empDocs.some((d) => d.id === r.documentId)),
    ).toHaveLength(0);

    // Non-secret preferences copied
    const empNotif = mem.tables.notificationPreferences.find(
      (n) => n.userId === created.userId && n.spaceId === empSpaceId,
    );
    expect(empNotif).toMatchObject({ finish: false, help: true, takeover: false });

    // 5. Strict secret/auth/history exclusion in DB
    const dump = JSON.stringify({
      bots: empBots,
      skills: empSkills,
      routines: empRoutines,
      docs: empDocs,
      spaces: mem.tables.spaces.filter((s) => s.id === empSpaceId),
    });
    expect(dump).not.toContain("master-secret-hash");
    expect(dump).not.toContain("master-session-token");
    expect(dump).not.toContain("Master private chat");
    expect(dump).not.toContain("BOT_TOKEN");
    expect(dump).not.toContain("AGENT_TOKEN");
    expect(dump).not.toContain("hash-master-api-key");

    // 6. Python Warehouse cloned with rewritten scope, inherited directive, ready_for_handoff, and exclusions
    const empTenantDir = path.join(tenantsRoot, empScopeKey);
    const empTenantEntries = await readdir(empTenantDir);
    expect(empTenantEntries).toContain("source-catalog.json");
    expect(empTenantEntries).toContain("approved-assets.json");
    expect(empTenantEntries).toContain("rights-evidence.json");
    expect(empTenantEntries).toContain("assets");
    expect(empTenantEntries).not.toContain("case-usage.json");
    expect(empTenantEntries).not.toContain("voice-grant.json");
    expect(empTenantEntries).not.toContain("manual-batch.json");
    expect(empTenantEntries).not.toContain("quarantine");
    expect(empTenantEntries).not.toContain(".warehouse.lock");

    const clonedCatalog = JSON.parse(
      await readFile(path.join(empTenantDir, "source-catalog.json"), "utf8"),
    );
    expect(clonedCatalog.scope).toBe(empScopeKey);
    expect(clonedCatalog.cases["case-01"].files[0].asset_state).toBe("ready_for_handoff");

    const clonedApproved = JSON.parse(
      await readFile(path.join(empTenantDir, "approved-assets.json"), "utf8"),
    );
    expect(clonedApproved.scope).toBe(empScopeKey);
    expect(clonedApproved.assets["asset-case-01-1"].asset_state).toBe("ready_for_handoff");

    const clonedRights = JSON.parse(
      await readFile(path.join(empTenantDir, "rights-evidence.json"), "utf8"),
    );
    expect(clonedRights.operator_directive.text).toBe(
      "Master Admin directive for 20-25 minute bodycam compilation.",
    );
    expect(clonedRights.sources["sample-clip.webm"].basis).toBe("US public domain");

    const empAssetEntries = await readdir(path.join(empTenantDir, "assets"));
    expect(empAssetEntries).toEqual(["sample-clip.webm"]);
    const assetStat = await lstat(path.join(empTenantDir, "assets", "sample-clip.webm"));
    expect(assetStat.mode & 0o777).toBe(0o600);

    // 7. Duy Channel templates cloned & sanitized, access.json updated
    const userHash = createHash("sha256").update(created.userId).digest("hex");
    const empDuyDir = path.join(duyRoot, "employees", userHash);
    const empDuyEntries = await readdir(empDuyDir);
    expect(empDuyEntries).toEqual(["channels"]);

    const empChanIds = await readdir(path.join(empDuyDir, "channels"));
    expect(empChanIds).toHaveLength(1);
    const clonedChanId = empChanIds[0]!;
    expect(clonedChanId).toMatch(/^yt-[0-9a-f]{16}$/);
    expect(clonedChanId).not.toBe("yt-1111222233334444");

    const chanFiles = await readdir(path.join(empDuyDir, "channels", clonedChanId));
    expect(chanFiles.sort()).toEqual(["client_secrets.json", "config.json"]);

    const clonedCfg = JSON.parse(
      await readFile(path.join(empDuyDir, "channels", clonedChanId, "config.json"), "utf8"),
    );
    expect(clonedCfg).toMatchObject({
      account_id: clonedChanId,
      label: "Kênh Bodycam Master",
      privacy: "unlisted",
      daily_limit: 2,
      release_times: ["09:00", "21:00"],
      made_for_kids: false,
      audience_confirmed: true,
      category_id: "22",
      notify_subscribers: false,
      minimum_lead_minutes: 300,
      oauth_project: "ht-group-youtube",
      oauth_kind: "web",
      oauth_scopes: [],
      enabled: false,
      channel_id: "",
      expected_channel_id: "",
      channel_title: "",
      channel_url: "",
      channel_avatar: "",
      email_hint: "",
      reauth_required: false,
    });
    expect(clonedCfg.config_revision).not.toBe("master-rev-001");

    const clonedClientSecrets = JSON.parse(
      await readFile(path.join(empDuyDir, "channels", clonedChanId, "client_secrets.json"), "utf8"),
    );
    expect(clonedClientSecrets.web.client_secret).toBe("GOCSPX-shared-web-client-secret");

    const accessDoc = JSON.parse(await readFile(path.join(duyRoot, "access.json"), "utf8"));
    expect(accessDoc.users).toContain("master-user");
    expect(accessDoc.users).toContain(created.userId);
  });

  it("enforces post-clone mutation isolation between employees and Master Admin, and preserves existing employee state on re-provision", async () => {
    const mem = createInMemoryEnterpriseDb();
    seedMasterAdminInDb(mem);

    const masterScopeKey = createHash("sha256").update("master-user|master-space").digest("hex");
    const skillsDir = await createTempCatalogDir(tempRoot!);
    const { bridgeRoot, tenantsRoot, duyRoot } = await createTempFilesystemState(
      tempRoot!,
      masterScopeKey,
    );

    vi.stubEnv("PRIVATE_SKILLS_DIR", skillsDir);
    vi.stubEnv("HTG_BRIDGE_ROOT", bridgeRoot);
    vi.stubEnv("HTG_TENANTS_ROOT", tenantsRoot);
    vi.stubEnv("DUY_STATE_ROOT", duyRoot);
    vi.stubEnv("HTG_MASTER_WAREHOUSE_SCOPE", masterScopeKey);

    const auth = {
      $context: Promise.resolve({
        password: { hash: vi.fn().mockResolvedValue("emp-hashed-pw") },
      }),
    };
    const adminActor = { userId: "master-user", spaceId: "master-space" };
    const deps = {
      prisma: mem.prisma,
      events: { publishOrganizationChange: vi.fn() } as never,
      auth: auth as never,
    };

    const emp1 = await createEnterpriseEmployee(
      deps,
      adminActor,
      {
        name: "Emp 1",
        email: "emp1@htgtest.vn",
        password: "password-1234",
        role: "employee",
        licenseDays: 30,
        maxDevices: 1,
      },
      NOW,
      async (target) => {
        await provisionHtGroup(deps, adminActor, target);
      },
    );

    const emp2 = await createEnterpriseEmployee(
      deps,
      adminActor,
      {
        name: "Emp 2",
        email: "emp2@htgtest.vn",
        password: "password-1234",
        role: "employee",
        licenseDays: 30,
        maxDevices: 1,
      },
      NOW,
      async (target) => {
        await provisionHtGroup(deps, adminActor, target);
      },
    );

    const emp1SpaceId = mem.tables.spaceMembers.find((sm) => sm.userId === emp1.userId)!
      .spaceId as string;
    const emp2SpaceId = mem.tables.spaceMembers.find((sm) => sm.userId === emp2.userId)!
      .spaceId as string;
    const emp1Scope = createHash("sha256").update(`${emp1.userId}|${emp1SpaceId}`).digest("hex");
    const emp2Scope = createHash("sha256").update(`${emp2.userId}|${emp2SpaceId}`).digest("hex");

    // Mutate Emp 1's memory, warehouse, and Duy channel config
    const emp1UserMem = mem.tables.memoryDocuments.find(
      (m) => m.userId === emp1.userId && m.scope === "user",
    )!;
    emp1UserMem.content = "EMP1 CUSTOM MEMORY";

    const emp1CatalogPath = path.join(tenantsRoot, emp1Scope, "source-catalog.json");
    await writeFile(
      emp1CatalogPath,
      JSON.stringify({ version: 1, scope: emp1Scope, cases: { custom: {} } }),
      { mode: 0o600 },
    );

    const emp1UserHash = createHash("sha256").update(emp1.userId).digest("hex");
    const emp1ChanId = (
      await readdir(path.join(duyRoot, "employees", emp1UserHash, "channels"))
    )[0]!;
    const emp1CfgPath = path.join(
      duyRoot,
      "employees",
      emp1UserHash,
      "channels",
      emp1ChanId,
      "config.json",
    );
    await writeFile(
      emp1CfgPath,
      JSON.stringify({ account_id: emp1ChanId, label: "EMP1 CUSTOM LABEL", enabled: true }),
      { mode: 0o600 },
    );

    // Master Admin & Emp 2 remain completely untouched
    expect(
      mem.tables.memoryDocuments.find((m) => m.id === "mem-master-user")?.content,
    ).not.toContain("EMP1 CUSTOM");
    expect(
      mem.tables.memoryDocuments.find((m) => m.userId === emp2.userId && m.scope === "user")
        ?.content,
    ).not.toContain("EMP1 CUSTOM");
    const emp2Catalog = JSON.parse(
      await readFile(path.join(tenantsRoot, emp2Scope, "source-catalog.json"), "utf8"),
    );
    expect(emp2Catalog.cases["case-01"]).toBeDefined();
    expect(emp2Catalog.cases.custom).toBeUndefined();

    // Re-provisioning Emp 1 must NEVER overwrite Emp 1's customized memory, warehouse, or Duy channels
    await provisionHtGroup(deps, adminActor, { userId: emp1.userId, spaceId: emp1SpaceId });
    expect(emp1UserMem.content).toBe("EMP1 CUSTOM MEMORY");
    expect(JSON.parse(await readFile(emp1CatalogPath, "utf8")).cases.custom).toBeDefined();
    expect(JSON.parse(await readFile(emp1CfgPath, "utf8")).label).toBe("EMP1 CUSTOM LABEL");
  });

  it("falls back to catalog-v2.json when Master Admin has no HTG bots and supplies default operator_directive if missing", async () => {
    const mem = createInMemoryEnterpriseDb();
    // Do NOT seed Master Admin bots!
    const skillsDir = await createTempCatalogDir(tempRoot!);
    const bridgeRoot = path.join(tempRoot!, "bridge");
    const tenantsRoot = path.join(tempRoot!, "tenants");
    const duyRoot = path.join(tempRoot!, "duy-state");
    await mkdir(bridgeRoot, { recursive: true, mode: 0o700 });

    const fallbackSeedScope = "eb85dea2099aa523d16c055ea336378c9eec96ed3aed60eeeba514e60425b38f";
    await mkdir(path.join(tenantsRoot, fallbackSeedScope, "assets"), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(
      path.join(tenantsRoot, fallbackSeedScope, "source-catalog.json"),
      JSON.stringify({ version: 1, scope: fallbackSeedScope, cases: { c1: { files: [] } } }),
    );
    await writeFile(
      path.join(tenantsRoot, fallbackSeedScope, "approved-assets.json"),
      JSON.stringify({ version: 1, scope: fallbackSeedScope, assets: {} }),
    );
    await writeFile(
      path.join(tenantsRoot, fallbackSeedScope, "rights-evidence.json"),
      JSON.stringify({
        schema_version: "htg.rights-evidence.v1",
        sources: {},
        operator_directive: null,
      }),
    );

    vi.stubEnv("PRIVATE_SKILLS_DIR", skillsDir);
    vi.stubEnv("HTG_BRIDGE_ROOT", bridgeRoot);
    vi.stubEnv("HTG_TENANTS_ROOT", tenantsRoot);
    vi.stubEnv("DUY_STATE_ROOT", duyRoot);

    const auth = {
      $context: Promise.resolve({
        password: { hash: vi.fn().mockResolvedValue("emp-hashed-pw") },
      }),
    };
    const adminActor = { userId: "master-user", spaceId: "master-space" };
    const deps = {
      prisma: mem.prisma,
      events: { publishOrganizationChange: vi.fn() } as never,
      auth: auth as never,
    };

    const created = await createEnterpriseEmployee(
      deps,
      adminActor,
      {
        name: "Emp Fallback",
        email: "fallback@htgtest.vn",
        password: "password-1234",
        role: "employee",
        licenseDays: 30,
        maxDevices: 1,
      },
      NOW,
      async (target) => {
        await provisionHtGroup(deps, adminActor, target);
      },
    );

    const empSpaceId = mem.tables.spaceMembers.find((sm) => sm.userId === created.userId)!
      .spaceId as string;
    const empBots = mem.tables.bots.filter(
      (b) => b.userId === created.userId && b.spaceId === empSpaceId,
    );
    expect(empBots).toHaveLength(4);
    expect(empBots[0]!.instructions).toContain("Catalog ");

    const empScope = createHash("sha256").update(`${created.userId}|${empSpaceId}`).digest("hex");
    const clonedRights = JSON.parse(
      await readFile(path.join(tenantsRoot, empScope, "rights-evidence.json"), "utf8"),
    );
    expect(clonedRights.operator_directive).not.toBeNull();
    expect(typeof clonedRights.operator_directive.text).toBe("string");
    expect(clonedRights.operator_directive.text.length).toBeGreaterThan(10);

    // Direct cloner unit assertions for edge cases
    await runAsSystem("verify cloner direct guards", async () => {
      const skipped = await cloneHtgTenantAssets({ targetScopeKey: empScope, tenantsRoot });
      expect(skipped.preservedExisting).toBe(true);
      expect(skipped.cloned).toBe(false);

      const duySkipped = await cloneDuyChannels({ userId: created.userId, duyStateRoot: duyRoot });
      expect(duySkipped.cloned).toBe(false);
    });
  });
});
