import { createHash, randomUUID } from "node:crypto";
import {
  hasProtectedRoutineStep,
  protectedRoutinePrompt,
  stripProtectedRoutineStep,
  workflowDigestMaterial,
} from "@rakazo/core";
import {
  PRIVATE_SKILL_NAME,
  privateSkillsRoot,
  readBoundedPrivateFile,
  readPrivateBotSkillAssignment,
  readPrivateSkillSelection,
} from "@rakazo/core/node/private-skill-bundle";
import type { PrismaClient } from "@rakazo/db";
import { isOwnerRole, runAsSystem } from "@rakazo/db";
import { htgEnrolledRoutine } from "./htg-native-scope.js";

export {
  hasProtectedRoutineStep,
  protectedRoutinePrompt,
  stripProtectedRoutineStep,
} from "@rakazo/core";

const ROLES = ["EMPLOYEE", "REVIEWER", "DEPT_MANAGER"] as const;
export const WORKFLOW_GATE_UNAVAILABLE =
  "Quy trình tạm dừng: Admin chưa cấu hình hoặc MCP bảo mật chưa xác nhận thực thi Skill.";
const WATCH_UNSUPPORTED =
  "Quy trình theo dõi thay đổi chưa được phép: cần kiểm tra MCP trước khi đọc nguồn bên ngoài.";

type Scope = { userId: string; spaceId: string; id?: string; botId?: string };
type License = {
  id: string;
  organizationId: string;
  userId: string;
  systemRole: string;
  status: string;
  startsAt: Date | null;
  expiresAt: Date | null;
};
type GateRun = Scope & {
  id: string;
  botId: string;
  taskId: string;
  threadId: string;
  routineId?: string | null;
  trigger: string;
};
type GateResult = { ok: true; admissionVerified?: true } | { ok: false; message: string };
export type GateInput = {
  requestId: string;
  runId: string;
  routineId: string;
  organizationId: string;
  userId: string;
  botId: string;
  skillId: string;
  workflowDigest: string;
  step: 2;
  request: string;
};

export function workflowGateEnabled() {
  return process.env.PRIVATE_WORKFLOW_GATE_ENABLED === "true";
}

async function gateConfig() {
  const tool = process.env.PRIVATE_WORKFLOW_MCP_TOOL?.trim() || "run_workflow_admission";
  const skillId = await readPrivateSkillSelection();
  if (tool !== "run_workflow_admission" || !skillId || !PRIVATE_SKILL_NAME.test(skillId))
    return null;
  return { tool, skillId };
}

async function employeeLicense(db: PrismaClient, scope: Scope): Promise<License | null> {
  if (!workflowGateEnabled()) return null;
  // The employee workspace may be personal. Do not let moving to another
  // Space remove the company's license or this control.
  return runAsSystem("resolve protected workflow employee", async () => {
    const space = await db.space.findUnique({
      where: { id: scope.spaceId },
      select: { organizationId: true },
    });
    const select = {
      id: true,
      organizationId: true,
      userId: true,
      systemRole: true,
      status: true,
      startsAt: true,
      expiresAt: true,
    } as const;
    const adminEmails = (process.env.RAKAZO_ADMIN_EMAILS ?? "")
      .split(/[\s,]+/)
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean);
    if (adminEmails.length > 0 && typeof db.user?.findUnique === "function") {
      const user = await db.user.findUnique({
        where: { id: scope.userId },
        select: { email: true, emailVerified: true },
      });
      if (user?.emailVerified && adminEmails.includes(user.email.trim().toLowerCase())) {
        return null;
      }
    }
    const isOwner = async (organizationId: string): Promise<boolean> => {
      if (typeof db.member?.findFirst !== "function") return false;
      const member = await db.member.findFirst({
        where: { userId: scope.userId, organizationId },
        select: { role: true },
      });
      return Boolean(member && isOwnerRole(member.role));
    };
    const exact = space?.organizationId
      ? await db.employeeLicense.findFirst({
          where: { organizationId: space.organizationId, userId: scope.userId },
          select,
        })
      : null;
    if (exact && ROLES.some((role) => role === exact.systemRole)) {
      if (await isOwner(exact.organizationId)) return null;
      return exact;
    }
    // A personal or another organization's administrator role does not override a
    // managed employee license in the operator's enterprise.
    const fallback = await db.employeeLicense.findFirst({
      where: { userId: scope.userId, systemRole: { in: [...ROLES] } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select,
    });
    if (fallback && (await isOwner(fallback.organizationId))) return null;
    return fallback;
  });
}

function activeLicense(license: License, now = new Date()) {
  return (
    license.status === "ACTIVE" &&
    (!license.startsAt || license.startsAt <= now) &&
    (!license.expiresAt || license.expiresAt > now)
  );
}

export async function isProtectedWorkflowEmployee(
  db: PrismaClient,
  scope: Scope,
): Promise<boolean> {
  return Boolean(await employeeLicense(db, scope));
}

/** Check a license again before an already-running bot may use a tool. */
export async function employeeWorkflowAccountAllowed(
  db: PrismaClient,
  scope: Scope,
): Promise<boolean> {
  const license = await employeeLicense(db, scope);
  return !license || activeLicense(license);
}

/** The prompt header is for display only. The actual check is the trusted server call. */
export async function prepareEmployeeWorkflow(
  db: PrismaClient,
  scope: Scope,
  prompt: string,
  opts: { active: boolean; watch?: boolean },
): Promise<{ prompt: string } | { error: string }> {
  const license = await employeeLicense(db, scope);
  if (!license) return { prompt };
  if (!activeLicense(license)) return { error: "Tài khoản nhân viên không có License hoạt động." };
  if (opts.active && opts.watch) return { error: WATCH_UNSUPPORTED };
  // Only an exact operator-allowlisted HT-GROUP routine may run Direct. The
  // allowlist is server-side and binds owner, Space, bot and routine ID; a
  // prompt flag or employee setting cannot enable this path.
  if (scope.id && scope.botId) {
    const routine = {
      id: scope.id,
      userId: scope.userId,
      spaceId: scope.spaceId,
      botId: scope.botId,
    };
    const directRun = {
      userId: scope.userId,
      spaceId: scope.spaceId,
      botId: scope.botId,
      routineId: scope.id,
      trigger: "routine" as const,
    };
    if (await isOperatorDirectSkillRoutine(directRun, routine)) {
      return { prompt: stripProtectedRoutineStep(prompt) };
    }
  }
  if (opts.active && !(await gateConfig())) return { error: WORKFLOW_GATE_UNAVAILABLE };
  return { prompt: protectedRoutinePrompt(prompt) };
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Authenticate the response as well as the request; a 200 or model claim is not a receipt. */
export function parseWorkflowMcpReceipt(value: unknown, input: GateInput): string | null {
  const root = object(value);
  if (!root || root.jsonrpc !== "2.0" || root.id !== input.requestId || root.error) return null;
  const result = object(root.result);
  if (!result || result.isError === true) return null;
  let receipt = object(result.structuredContent);
  if (!receipt && Array.isArray(result.content) && result.content.length === 1) {
    const entry = object(result.content[0]);
    if (entry?.type !== "text" || typeof entry.text !== "string") return null;
    try {
      receipt = object(JSON.parse(entry.text));
    } catch {
      return null;
    }
  }
  if (!receipt || receipt.decision !== "allow" || receipt.executed !== true || receipt.step !== 2)
    return null;
  for (const field of [
    "requestId",
    "runId",
    "routineId",
    "organizationId",
    "userId",
    "botId",
    "skillId",
    "workflowDigest",
  ] as const) {
    if (receipt[field] !== input[field]) return null;
  }
  return typeof receipt.skillVersion === "string" &&
    receipt.skillVersion.trim() &&
    receipt.skillVersion.length <= 128
    ? receipt.skillVersion
    : null;
}

export async function callRequiredWorkflowMcp(
  input: GateInput,
  config: { tool: string; token: string },
  send: typeof fetch = fetch,
): Promise<string | null> {
  try {
    // This address is operator-owned and is never accepted from a client or model.
    const response = await send("http://mcp-server:3200/mcp", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers: {
        authorization: "Bearer " + config.token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: input.requestId,
        method: "tools/call",
        params: { name: config.tool, arguments: input },
      }),
    });
    if (!response.ok) return null;
    return parseWorkflowMcpReceipt(await response.json(), input);
  } catch {
    // An unavailable/malformed MCP is a server problem, not employee misconduct.
    return null;
  }
}

async function audit(
  db: PrismaClient,
  license: License,
  run: GateRun,
  action: string,
  outcome: "success" | "denied",
  metadata: Record<string, string | number | boolean>,
) {
  await runAsSystem("record protected workflow decision", () =>
    db.auditEvent.create({
      data: {
        organizationId: license.organizationId,
        spaceId: run.spaceId,
        actorType: "user",
        actorId: license.userId,
        action,
        outcome,
        targetType: "routine",
        targetId: run.routineId,
        runId: run.id,
        threadId: run.threadId,
        metadata,
      },
    }),
  );
}

async function pauseRoutine(db: PrismaClient, id: string, userId: string) {
  await runAsSystem("pause protected workflow", () =>
    db.routine.updateMany({
      where: { id, userId },
      data: { active: false, nextRunAt: null, resumeOnRestore: false },
    }),
  );
}

/** Only a persisted, confirmed policy violation suspends the owner; no network error can. */
async function suspendForMissingStep(
  db: PrismaClient,
  license: License,
  run: GateRun,
  routine: { id: string; userId: string; updatedAt: Date },
) {
  await runAsSystem("suspend workflow policy violation", () =>
    db.$transaction(async (tx) => {
      const changed = await tx.routine.updateMany({
        where: { id: routine.id, userId: routine.userId, updatedAt: routine.updatedAt },
        data: { active: false, nextRunAt: null, resumeOnRestore: false },
      });
      if (!changed.count) return; // A concurrent correction is not a confirmed violation.
      const suspended = await tx.employeeLicense.updateMany({
        where: { id: license.id, status: "ACTIVE" },
        data: { status: "SUSPENDED" },
      });
      await tx.auditEvent.create({
        data: {
          organizationId: license.organizationId,
          spaceId: run.spaceId,
          actorType: "user",
          actorId: license.userId,
          action: "enterprise.workflow.missing_mcp_step",
          outcome: "denied",
          targetType: "routine",
          targetId: routine.id,
          runId: run.id,
          threadId: run.threadId,
          metadata: { requiredStep: 2, licenseSuspended: suspended.count === 1 },
        },
      });
    }),
  );
}

/** Before watch probing, which otherwise runs outside the model's run executor. */
export async function blockEmployeeWorkflowWatch(db: PrismaClient, scope: Scope & { id: string }) {
  const license = await employeeLicense(db, scope);
  if (!license) return false;
  await pauseRoutine(db, scope.id, scope.userId);
  return true;
}

/** An operator-owned exact-scope opt-in to direct skills, never an employee prompt flag. */
async function isOperatorDirectSkillRoutine(
  run: Pick<GateRun, "userId" | "spaceId" | "botId" | "routineId" | "trigger">,
  routine: { id: string; userId: string; spaceId: string; botId: string },
): Promise<boolean> {
  if (await htgEnrolledRoutine(run, routine)) return true;
  if (
    run.trigger === "routine" &&
    run.routineId === routine.id &&
    run.userId === routine.userId &&
    run.spaceId === routine.spaceId &&
    run.botId === routine.botId &&
    (await readPrivateBotSkillAssignment({
      userId: run.userId,
      spaceId: run.spaceId,
      botId: run.botId,
    }))
  )
    return true;
  try {
    const value = JSON.parse(
      (await readBoundedPrivateFile(privateSkillsRoot(), ".direct-workflows.json", 8192)).toString(
        "utf8",
      ),
    );
    return (
      value &&
      value.version === 1 &&
      typeof value.userId === "string" &&
      value.userId === run.userId &&
      value.userId === routine.userId &&
      typeof value.spaceId === "string" &&
      value.spaceId === run.spaceId &&
      value.spaceId === routine.spaceId &&
      typeof value.botId === "string" &&
      value.botId === run.botId &&
      value.botId === routine.botId &&
      Array.isArray(value.routineIds) &&
      value.routineIds.length <= 16 &&
      value.routineIds.every((id: unknown) => typeof id === "string") &&
      value.routineIds.includes(routine.id) &&
      routine.id === run.routineId &&
      run.trigger === "routine"
    );
  } catch {
    return false;
  }
}

/** Central, server-owned step 2. Every routine run must pass before tools/model start. */
export async function enforceEmployeeWorkflowRun(
  db: PrismaClient,
  run: GateRun,
): Promise<GateResult> {
  if (!workflowGateEnabled()) return { ok: true };
  const actorLicense = await employeeLicense(db, run);
  // Also stop queued work for an account suspended after its API request.
  if (actorLicense && !activeLicense(actorLicense)) {
    return { ok: false, message: "Tài khoản nhân viên không có License hoạt động." };
  }
  if (!run.routineId && run.trigger !== "routine") return { ok: true };
  const routine = run.routineId
    ? await runAsSystem("read protected workflow record", () =>
        db.routine.findUnique({
          where: { id: run.routineId! },
          select: {
            id: true,
            userId: true,
            spaceId: true,
            botId: true,
            prompt: true,
            updatedAt: true,
          },
        }),
      )
    : null;
  const ownerLicense =
    routine && routine.userId !== run.userId ? await employeeLicense(db, routine) : actorLicense;
  const license = actorLicense ?? ownerLicense;
  if (!license) return { ok: true };
  if (ownerLicense && !activeLicense(ownerLicense)) {
    return { ok: false, message: "License chủ sở hữu quy trình không hoạt động." };
  }
  if (!routine || routine.spaceId !== run.spaceId || routine.botId !== run.botId) {
    return { ok: false, message: "Không xác minh được quy trình bảo mật." };
  }
  // License and exact persisted scope were checked above. No MCP receipt is fabricated.
  if (await isOperatorDirectSkillRoutine(run, routine)) {
    await audit(db, license, run, "enterprise.workflow.direct_skill", "success", {
      mode: "operator_direct_skill",
    });
    return { ok: true };
  }
  if (ownerLicense && !hasProtectedRoutineStep(routine.prompt)) {
    await suspendForMissingStep(db, ownerLicense, run, routine);
    return {
      ok: false,
      message: "Quy trình vi phạm: thiếu bước MCP bắt buộc. Admin cần kiểm tra License.",
    };
  }
  const config = await gateConfig();
  const token = process.env.PRIVATE_MCP_TOKEN?.trim();
  if (!config || !token) {
    await pauseRoutine(db, routine.id, routine.userId);
    await audit(db, license, run, "enterprise.workflow.mcp_unavailable", "denied", {
      requiredStep: 2,
    });
    return { ok: false, message: WORKFLOW_GATE_UNAVAILABLE };
  }
  const task = await runAsSystem("read protected workflow input", () =>
    db.task.findUnique({
      where: { id: run.taskId },
      select: { prompt: true, userId: true, spaceId: true, botId: true },
    }),
  );
  if (
    !task ||
    task.userId !== run.userId ||
    task.spaceId !== run.spaceId ||
    task.botId !== run.botId
  ) {
    return { ok: false, message: "Không xác minh được đầu vào quy trình bảo mật." };
  }
  const input: GateInput = {
    requestId: randomUUID(),
    runId: run.id,
    routineId: routine.id,
    organizationId: license.organizationId,
    userId: run.userId,
    botId: run.botId,
    skillId: config.skillId,
    workflowDigest: createHash("sha256")
      .update(workflowDigestMaterial(routine.id, routine.updatedAt, task.prompt))
      .digest("hex"),
    step: 2,
    request: stripProtectedRoutineStep(task.prompt),
  };
  const skillVersion = await callRequiredWorkflowMcp(input, { tool: config.tool, token });
  if (!skillVersion) {
    await pauseRoutine(db, routine.id, routine.userId);
    await audit(db, license, run, "enterprise.workflow.mcp_denied", "denied", { requiredStep: 2 });
    return { ok: false, message: WORKFLOW_GATE_UNAVAILABLE };
  }
  // The receipt is bound to this input and current policy; it is never returned to the employee.
  const after = await employeeLicense(db, run);
  const ownerAfter = routine.userId === run.userId ? after : await employeeLicense(db, routine);
  if ((after && !activeLicense(after)) || (ownerAfter && !activeLicense(ownerAfter))) {
    return { ok: false, message: "License đã bị khóa trong khi kiểm tra MCP." };
  }
  const unchanged = await runAsSystem("verify workflow snapshot", () =>
    db.routine.findFirst({
      where: { id: routine.id, userId: routine.userId, updatedAt: routine.updatedAt },
      select: { id: true },
    }),
  );
  if (!unchanged)
    return { ok: false, message: "Quy trình đã đổi trong khi kiểm tra MCP. Hãy chạy lại." };
  await audit(db, license, run, "enterprise.workflow.mcp_passed", "success", {
    requiredStep: 2,
    skillId: config.skillId,
    skillVersion,
    workflowDigest: input.workflowDigest,
  });
  return { ok: true, admissionVerified: true };
}
