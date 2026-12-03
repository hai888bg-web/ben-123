// Run only from trusted admin server against the real database, never a bot tool.
// HTG_ENROLL_USER_ID and HTG_ENROLL_SPACE_ID are the account/Space selected by admin.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
const { createDb, runAsSystem } = await import("@rakazo/db").catch(
  () => import("../../packages/db/src/index.ts"),
);

const userId = process.env.HTG_ENROLL_USER_ID,
  spaceId = process.env.HTG_ENROLL_SPACE_ID;
if (!userId || !spaceId || [userId, spaceId].some((v) => v.length > 200 || v.includes("|")))
  throw Error("Invalid explicit enrollment scope");
const roles = ["Sỹ", "Trang", "Huy", "Duy"];
const root = process.env.HTG_BRIDGE_ROOT || "/data/htg-bridge";
const { prisma, pool } = createDb(process.env.DATABASE_URL);
try {
  await runAsSystem("Admin HTG scope enrollment", async () => {
    const space = await prisma.space.findFirst({
      where: { id: spaceId, deletingAt: null },
      select: { organizationId: true },
    });
    if (!space) throw Error("SPACE_NOT_FOUND");
    const member = await prisma.spaceMember.findFirst({
      where: { spaceId, userId, organizationId: space.organizationId },
      select: { id: true, role: true },
    });
    const now = new Date();
    const license = await prisma.employeeLicense.findFirst({
      where: {
        userId,
        organizationId: space.organizationId,
        status: "ACTIVE",
        revokedAt: null,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        ],
      },
      select: { id: true },
    });
    let standaloneOwner = false;
    if (member && !license && member.role === "owner") {
      const orgAnyLicense = await prisma.employeeLicense.findFirst({
        where: { organizationId: space.organizationId },
        select: { id: true },
      });
      standaloneOwner = !orgAnyLicense;
    }
    if (!member || (!license && !standaloneOwner)) throw Error("ACTIVE_MEMBER_LICENSE_REQUIRED");
    const bots = await prisma.bot.findMany({
      where: { userId, spaceId, name: { in: roles }, archivedAt: null },
      select: { id: true, name: true },
    });
    if (bots.length !== 4 || new Set(bots.map((x) => x.name)).size !== 4)
      throw Error("FOUR_UNIQUE_ROLE_BOTS_REQUIRED");
    const obj = {
      version: 1,
      userId,
      spaceId,
      bots: Object.fromEntries(bots.map((b) => [b.id, b.name])),
    };
    const previewRoutineId = process.env.HTG_ENROLL_PREVIEW_ROUTINE_ID,
      productionRoutineId = process.env.HTG_ENROLL_PRODUCTION_ROUTINE_ID;
    if (previewRoutineId || productionRoutineId) {
      if (!previewRoutineId || !productionRoutineId || previewRoutineId === productionRoutineId)
        throw Error("TWO_EXPLICIT_ROUTINE_IDS_REQUIRED");
      const sy = bots.find((b) => b.name === "Sỹ").id;
      const rs = await prisma.routine.findMany({
        where: { id: { in: [previewRoutineId, productionRoutineId] }, userId, spaceId, botId: sy },
        select: { id: true, active: true },
      });
      if (rs.length !== 2 || rs.some((r) => r.active))
        throw Error("ENROLLMENT_REQUIRES_TWO_OWNED_INACTIVE_ROUTINES");
      obj.wakeups = {
        enabled: true,
        after: Date.now() / 1000,
        previewRoutineId,
        productionRoutineId,
      };
    }
    const scope = createHash("sha256")
      .update(userId + "|" + spaceId)
      .digest("hex");
    const dir = path.join(root, "scopes");
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    for (const name of ["wakeups", "wake-receipts"])
      await fs.mkdir(path.join(root, name), { recursive: true, mode: 0o700 });
    const target = path.join(dir, scope + ".json");
    let prior;
    try {
      prior = JSON.parse(await fs.readFile(target, "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    if (prior) {
      const exact =
        prior.userId === userId &&
        prior.spaceId === spaceId &&
        Object.keys(prior.bots).length === 4 &&
        bots.every((b) => prior.bots[b.id] === b.name);
      if (!exact) throw Error("EXISTING_SCOPE_CONFLICT; explicit migration needed");
      if (!obj.wakeups) {
        console.log("SCOPE_ALREADY_REGISTERED");
        return;
      }
      if (prior.wakeups) {
        if (
          prior.wakeups.previewRoutineId !== obj.wakeups.previewRoutineId ||
          prior.wakeups.productionRoutineId !== obj.wakeups.productionRoutineId
        )
          throw Error("EXISTING_ROUTINE_ENROLLMENT_CONFLICT");
        console.log("WAKEUPS_ALREADY_REGISTERED");
        return;
      }
      const tmp = target + ".tmp";
      const g = await fs.open(tmp, "wx", 0o600);
      try {
        await g.writeFile(JSON.stringify({ ...prior, wakeups: obj.wakeups }));
        await g.sync();
        const st = await fs.stat(dir);
        if (process.getuid?.() === 0) await g.chown(st.uid, st.gid);
      } finally {
        await g.close();
      }
      await fs.rename(tmp, target);
      console.log("SCOPED_WAKEUPS_ENROLLED");
      return;
    }
    const f = await fs.open(target, "wx", 0o600);
    try {
      await f.writeFile(JSON.stringify(obj));
      await f.sync();
      const st = await fs.stat(dir);
      if (process.getuid?.() === 0) await f.chown(st.uid, st.gid);
    } finally {
      await f.close();
    }
    console.log("SCOPE_REGISTERED");
  });
} finally {
  await pool.end();
}
