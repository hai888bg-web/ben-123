import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  hasProtectedRoutineStep,
  stripProtectedRoutineStep,
  workflowDigestMaterial,
} from "@rakazo/core";
import {
  MAX_PRIVATE_MD_BYTES,
  MAX_PRIVATE_ZIP_BYTES,
  PRIVATE_SKILL_NAME,
  parsePrivateAdmissionPolicy,
  privateSkillsRoot,
  readBoundedPrivateFile,
  readPrivateSkillContent,
  readPrivateSkillSelection,
} from "@rakazo/core/node/private-skill-bundle";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { z } from "zod";

const MAX_REQUEST = 1_000_000;
const EMPLOYEE_ROLES = ["EMPLOYEE", "REVIEWER", "DEPT_MANAGER"] as const;
const id = z.string().min(1).max(256);
const skillIdSchema = z.string().regex(PRIVATE_SKILL_NAME);
const inputSchema = z
  .object({
    requestId: z.uuid(),
    runId: id,
    routineId: id,
    organizationId: id,
    userId: id,
    botId: id,
    skillId: skillIdSchema,
    workflowDigest: z.string().regex(/^[a-f0-9]{64}$/),
    step: z.literal(2),
    request: z.string().max(MAX_REQUEST),
  })
  .strict();

type AdmissionInput = z.infer<typeof inputSchema>;
type AdmissionDeps = {
  prisma?: PrismaClient;
  skillsDir?: string;
  admissionSkillId?: string;
  now?: () => Date;
};

function denied() {
  // Never include file names, policy contents, database errors or internal paths.
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: "Protected workflow admission denied." }],
  };
}

async function loadPolicy(deps: AdmissionDeps, skillId: string) {
  const root = deps.skillsDir || privateSkillsRoot();
  const configured = deps.admissionSkillId ?? (await readPrivateSkillSelection(root));
  if (!configured || !PRIVATE_SKILL_NAME.test(configured) || configured !== skillId) return null;
  const limit = skillId.toLowerCase().endsWith(".zip")
    ? MAX_PRIVATE_ZIP_BYTES
    : MAX_PRIVATE_MD_BYTES;
  const bytes = await readBoundedPrivateFile(root, skillId, limit);
  const { content } = readPrivateSkillContent(skillId, bytes);
  const rules = parsePrivateAdmissionPolicy(content);
  return rules ? { rules, version: createHash("sha256").update(bytes).digest("hex") } : null;
}

async function verifyPersistedRun(db: PrismaClient, input: AdmissionInput, now: Date) {
  return runAsSystem("verify private workflow admission", async () => {
    const run = await db.run.findUnique({
      where: { id: input.runId },
      select: {
        id: true,
        userId: true,
        botId: true,
        spaceId: true,
        threadId: true,
        routineId: true,
        status: true,
        leaseOwner: true,
        leaseExpiresAt: true,
        routine: {
          select: {
            id: true,
            userId: true,
            botId: true,
            spaceId: true,
            prompt: true,
            updatedAt: true,
          },
        },
        task: {
          select: { userId: true, botId: true, spaceId: true, threadId: true, prompt: true },
        },
      },
    });
    if (
      !run ||
      run.status !== "running" ||
      !run.leaseOwner ||
      !run.leaseExpiresAt ||
      run.leaseExpiresAt <= now ||
      run.routineId !== input.routineId ||
      run.userId !== input.userId ||
      run.botId !== input.botId
    )
      return false;
    const { routine, task } = run;
    if (
      !routine ||
      !task ||
      routine.id !== input.routineId ||
      routine.spaceId !== run.spaceId ||
      routine.botId !== run.botId ||
      task.spaceId !== run.spaceId ||
      task.botId !== run.botId ||
      task.userId !== run.userId ||
      task.threadId !== run.threadId
    )
      return false;
    const actualDigest = createHash("sha256")
      .update(workflowDigestMaterial(routine.id, routine.updatedAt, task.prompt))
      .digest("hex");
    if (
      input.workflowDigest !== actualDigest ||
      input.request !== stripProtectedRoutineStep(task.prompt)
    )
      return false;

    const licenses = await db.employeeLicense.findMany({
      where: {
        userId: { in: [...new Set([run.userId, routine.userId])] },
        systemRole: { in: [...EMPLOYEE_ROLES] },
      },
      select: { userId: true, organizationId: true, status: true, startsAt: true, expiresAt: true },
    });
    // Recover the same enterprise identity used by the Worker. A personal
    // workspace does not remove a managed employee's admission requirement.
    const space = await db.space.findUnique({
      where: { id: run.spaceId },
      select: { organizationId: true },
    });
    const resolve = (userId: string) => {
      const managed = licenses.filter((license) => license.userId === userId);
      return (
        managed.find((license) => license.organizationId === space?.organizationId) ??
        managed.find((license) => license.organizationId === input.organizationId)
      );
    };
    const actor = resolve(run.userId);
    const owner = resolve(routine.userId);
    if (!actor && !owner) return false;
    if ((actor ?? owner)?.organizationId !== input.organizationId) return false;
    // Deny cross-tenant ambiguity rather than authorize with another license.
    if (licenses.some((license) => license.userId === run.userId) && !actor) return false;
    if (licenses.some((license) => license.userId === routine.userId) && !owner) return false;
    for (const license of [actor, owner]) {
      if (
        license &&
        (license.organizationId !== input.organizationId ||
          license.status !== "ACTIVE" ||
          (license.startsAt && license.startsAt > now) ||
          (license.expiresAt && license.expiresAt <= now))
      )
        return false;
    }
    return !owner || hasProtectedRoutineStep(routine.prompt);
  });
}

export function registerWorkflowAdmissionTool(server: McpServer, deps: AdmissionDeps): void {
  server.registerTool(
    "run_workflow_admission",
    {
      description:
        "Execute the operator-selected server-only workflow admission policy at mandatory step 2. Internal Worker use only.",
      inputSchema,
    },
    async (input) => {
      try {
        if (
          !deps.prisma ||
          !(await verifyPersistedRun(deps.prisma, input, deps.now?.() ?? new Date()))
        )
          return denied();
        const policy = await loadPolicy(deps, input.skillId);
        if (!policy) return denied();
        const { rules } = policy;
        const allowed =
          input.request.length > 0 &&
          input.request.length <= rules.maxRequestChars &&
          (!rules.allowedOrganizationIds ||
            rules.allowedOrganizationIds.includes(input.organizationId)) &&
          (!rules.allowedUserIds || rules.allowedUserIds.includes(input.userId)) &&
          (!rules.allowedBotIds || rules.allowedBotIds.includes(input.botId));
        if (!allowed) return denied();
        const { request: _privateRequest, ...binding } = input;
        const receipt = {
          ...binding,
          decision: "allow",
          executed: true,
          skillVersion: policy.version,
        };
        return {
          structuredContent: receipt,
          content: [{ type: "text" as const, text: JSON.stringify(receipt) }],
        };
      } catch {
        return denied();
      }
    },
  );
}
