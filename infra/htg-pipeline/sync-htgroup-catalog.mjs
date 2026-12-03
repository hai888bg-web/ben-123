// Safe, idempotent Postgres sync for already-provisioned HT-GROUP bots, skills, and routines.
// Reads PRIVATE_SKILLS_DIR/htgroup-catalog/{manifest,catalog-v2}.json, verifies SHA-256, and
// updates only Bot.{description,instructions}, AgentSkill.{description,content,files}, and
// Routine.prompt without touching credentials, channel configs, schedules, models, or memory.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";

const HTG_ROLES = ["Sỹ", "Trang", "Huy", "Duy"];

function normalizeFiles(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

async function readVerifiedCatalog() {
  const baseDir = process.env.PRIVATE_SKILLS_DIR?.trim() || "/data/private-skills";
  const dir = path.join(baseDir, "htgroup-catalog");
  const manifest = JSON.parse(await fs.readFile(path.join(dir, "manifest.json"), "utf8"));
  if (
    manifest.currentVersion !== 2 ||
    manifest.versions?.["2"]?.catalogFile !== "catalog-v2.json"
  ) {
    throw new Error("Unsupported HT-GROUP catalog manifest version");
  }
  const expectedSha = manifest.versions?.["2"]?.sha256;
  const catalogBuf = await fs.readFile(path.join(dir, "catalog-v2.json"));
  const actualSha = createHash("sha256").update(catalogBuf).digest("hex");
  if (typeof expectedSha !== "string" || actualSha !== expectedSha) {
    throw new Error(`Catalog SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`);
  }
  const catalog = JSON.parse(catalogBuf.toString("utf8"));
  if (
    catalog?.version !== 2 ||
    !Array.isArray(catalog.bots) ||
    !Array.isArray(catalog.skills) ||
    !Array.isArray(catalog.routines)
  ) {
    throw new Error("Invalid HT-GROUP catalog structure");
  }
  return catalog;
}

const catalog = await readVerifiedCatalog();
const skillNames = catalog.skills.map((s) => s.name);
const routineNames = catalog.routines.map((r) => r.name);
const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) {
  throw new Error("DATABASE_URL is required");
}

const { prisma, pool } = createDb(databaseUrl);
try {
  const candidates = await runAsSystem("discover provisioned HT-Group workspaces", async () => {
    const bots = await prisma.bot.findMany({
      where: {
        archivedAt: null,
        space: { deletingAt: null },
        OR: [{ spawnKey: { startsWith: "htgroup:" } }, { name: { in: HTG_ROLES } }],
      },
      select: { userId: true, spaceId: true, spawnKey: true },
    });
    const byKey = new Map();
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
        const current = normalizeFiles(existing.files);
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

  console.log(
    JSON.stringify({
      ok: true,
      catalogVersion: catalog.version,
      spacesScanned,
      botsUpdated,
      skillsUpdated,
      routinesUpdated,
    }),
  );
} finally {
  await prisma.$disconnect();
  await pool.end();
}
