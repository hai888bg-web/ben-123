import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  MAX_PRIVATE_ZIP_BYTES,
  PRIVATE_SKILL_NAME,
  privateSkillsRoot,
  readBoundedPrivateFile,
  readPrivateSkillContent,
} from "@rakazo/core/node/private-skill-bundle";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { z } from "zod";

const identity = z.string().min(1).max(256);
const inputSchema = z
  .object({
    userId: identity,
    organizationId: identity,
    botId: identity,
    spaceId: identity,
  })
  .strict();
type Scope = z.infer<typeof inputSchema>;

const selectionSchema = z
  .object({
    skillId: z
      .string()
      .regex(PRIVATE_SKILL_NAME)
      .refine((name) => name.toLowerCase().endsWith(".zip")),
    requiredEntries: z.array(z.string().min(1).max(512)).min(1).max(32),
  })
  .strict();
const roles = ["EMPLOYEE", "REVIEWER", "DEPT_MANAGER"] as const;

async function readSelection(root: string) {
  const file = await open(
    path.join(await realpath(root), ".production-connection.json"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.size > 4096) throw new Error("Invalid configuration");
    const bytes = Buffer.alloc(4097);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 4096) throw new Error("Invalid configuration");
    return selectionSchema.parse(JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")));
  } finally {
    await file.close();
  }
}

export async function checkScope(db: PrismaClient, input: Scope, now: Date) {
  return runAsSystem("verify read-only production connection scope", async () => {
    const bot = await db.bot.findFirst({
      where: { id: input.botId, userId: input.userId, spaceId: input.spaceId, archivedAt: null },
      select: { space: { select: { organizationId: true } } },
    });
    if (!bot || (bot.space.organizationId && bot.space.organizationId !== input.organizationId))
      return null;
    const licenses = await db.employeeLicense.findMany({
      where: {
        userId: input.userId,
        organizationId: input.organizationId,
        systemRole: { in: [...roles] },
        status: "ACTIVE",
      },
      select: { startsAt: true, expiresAt: true },
    });
    if (licenses.length !== 1) return null;
    const license = licenses[0]!;
    if (
      (license.startsAt && license.startsAt > now) ||
      (license.expiresAt && license.expiresAt <= now)
    )
      return null;
    const devices = await db.userDevice.findMany({
      where: { userId: input.userId, revokedAt: null },
      select: {
        connections: {
          where: { heartbeatAt: { gt: new Date(now.getTime() - 75_000) } },
          select: { deviceId: true },
        },
      },
    });
    const online = devices.filter((device) => device.connections.length > 0).length;
    return devices.length === 0
      ? "NOT_PAIRED"
      : online === 0
        ? "OFFLINE"
        : online === 1
          ? "CONNECTED"
          : "AMBIGUOUS";
  });
}

function denied() {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: "Production connection check denied." }],
  };
}

/** Internal diagnostic only. No model, script execution, raw skill, media access or publication. */
export function registerProductionConnectionTool(
  server: McpServer,
  deps: { prisma?: PrismaClient; skillsDir?: string; now?: () => Date },
) {
  server.registerTool(
    "check_production_connection",
    {
      description:
        "Internal Worker diagnostic: verify the operator-configured production bundle and assigned-device connectivity. Does not execute production.",
      inputSchema,
    },
    async (input) => {
      try {
        if (!deps.prisma) return denied();
        const device = await checkScope(deps.prisma, input, deps.now?.() ?? new Date());
        if (!device) return denied();
        let bundle: "PASS" | "BLOCKED" = "BLOCKED";
        try {
          const root = deps.skillsDir || privateSkillsRoot();
          const selected = await readSelection(root);
          const bytes = await readBoundedPrivateFile(root, selected.skillId, MAX_PRIVATE_ZIP_BYTES);
          const info = readPrivateSkillContent(selected.skillId, bytes);
          if (selected.requiredEntries.every((entry) => info.entryPaths.includes(entry)))
            bundle = "PASS";
        } catch {
          /* No configuration or private details in response. */
        }
        const result = {
          connection: "PASS",
          bundle,
          device,
          execution: "NOT_CONNECTED",
          ready: false,
        } as const;
        return {
          structuredContent: result,
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
        };
      } catch {
        return denied();
      }
    },
  );
}
