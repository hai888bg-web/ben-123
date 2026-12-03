// Run this only in an isolated test container (no production DB or credentials).
// The MCP protocol and both server implementations are real; persistence is fake.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { protectedRoutinePrompt, workflowDigestMaterial } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import type { GateInput } from "../../../packages/adapters/src/routines/employee-workflow-gate.js";
import {
  callRequiredWorkflowMcp,
  enforceEmployeeWorkflowRun,
} from "../../../packages/adapters/src/routines/employee-workflow-gate.js";
import { startPrivateMcpServer } from "./server.js";

const token = "isolated-test-no-production-credentials";
const skillId = "test-admission.md";
const secret = "TEST_SOURCE_CANARY_DO_NOT_RETURN";
const dir = await mkdtemp(path.join(tmpdir(), "rakazo-admission-test-"));
const file = path.join(dir, skillId);
const now = new Date();
const request = "Classify a test request";
const scope = { userId: "employee", spaceId: "space" };
const routine = {
  ...scope,
  id: "routine",
  botId: "bot",
  prompt: protectedRoutinePrompt(request),
  updatedAt: now,
  active: true,
};
const task = { ...scope, botId: "bot", threadId: "thread", prompt: routine.prompt };
const run = {
  ...scope,
  id: "run",
  routineId: routine.id,
  taskId: "task",
  botId: "bot",
  threadId: "thread",
  trigger: "routine",
  status: "running",
  leaseOwner: "worker",
  leaseExpiresAt: new Date(now.getTime() + 600_000),
};
const license = {
  id: "license",
  organizationId: "organization",
  userId: scope.userId,
  systemRole: "EMPLOYEE",
  status: "ACTIVE",
  startsAt: null,
  expiresAt: null,
};
const events: Array<Record<string, unknown>> = [];
const db = {
  run: { findUnique: async () => ({ ...run, routine, task }) },
  routine: {
    findUnique: async () => routine,
    findFirst: async () => ({ id: routine.id }),
    updateMany: async ({ data }: { data: { active: boolean } }) => {
      routine.active = data.active;
      return { count: 1 };
    },
  },
  task: { findUnique: async () => task },
  space: { findUnique: async () => ({ organizationId: license.organizationId }) },
  employeeLicense: {
    findFirst: async () => license,
    findMany: async () => [license],
    updateMany: async ({ data }: { data: { status: string } }) => {
      license.status = data.status;
      return { count: 1 };
    },
  },
  auditEvent: {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      events.push(data);
      return data;
    },
  },
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
} as unknown as PrismaClient;

const config = { token, tool: "run_workflow_admission" };
const input = (): GateInput => ({
  requestId: randomUUID(),
  runId: run.id,
  routineId: routine.id,
  organizationId: license.organizationId,
  userId: scope.userId,
  botId: run.botId,
  skillId,
  step: 2,
  request,
  workflowDigest: createHash("sha256")
    .update(workflowDigestMaterial(routine.id, routine.updatedAt, task.prompt))
    .digest("hex"),
});
const policy = (rules: Record<string, unknown> = {}) =>
  "# Temporary test fixture\n" +
  secret +
  "\n" +
  "\x60\x60\x60workflow-admission\n" +
  JSON.stringify({
    schemaVersion: 1,
    maxRequestChars: 64,
    allowedUserIds: ["employee"],
    ...rules,
  }) +
  "\n\x60\x60\x60\n";
const env = Object.fromEntries(
  [
    "PRIVATE_WORKFLOW_GATE_ENABLED",
    "PRIVATE_WORKFLOW_MCP_TOOL",
    "PRIVATE_WORKFLOW_MCP_SKILL_ID",
    "PRIVATE_MCP_TOKEN",
  ].map((key) => [key, process.env[key]]),
);
Object.assign(process.env, {
  PRIVATE_WORKFLOW_GATE_ENABLED: "true",
  PRIVATE_WORKFLOW_MCP_TOOL: config.tool,
  PRIVATE_WORKFLOW_MCP_SKILL_ID: skillId,
  PRIVATE_MCP_TOKEN: token,
});

let running: Awaited<ReturnType<typeof startPrivateMcpServer>> | undefined;
try {
  await writeFile(file, policy());
  running = await startPrivateMcpServer({
    host: "0.0.0.0",
    port: 3200,
    token,
    prisma: db,
    skillsDir: dir,
    admissionSkillId: skillId,
  });
  const rpc = (method: string, params?: object, authorization = "Bearer " + token) =>
    fetch(running!.url, {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
    });
  assert.equal((await rpc("tools/list", undefined, "Bearer invalid")).status, 401);
  console.log("PASS 1: bearer authentication");
  const list = (await (await rpc("tools/list")).json()) as {
    result: { tools: { name: string }[] };
  };
  assert.deepEqual(
    list.result.tools.map((t) => t.name),
    ["run_workflow_admission"],
  );
  console.log("PASS 2: only protected admission tool exposed");
  const response = await rpc("tools/call", { name: config.tool, arguments: input() });
  const payload = await response.text();
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(payload).result.structuredContent.executed, true);
  assert(!payload.includes(secret) && !payload.includes(request));
  assert.equal(
    await callRequiredWorkflowMcp(input(), config),
    createHash("sha256").update(policy()).digest("hex"),
  );
  assert((await enforceEmployeeWorkflowRun(db, run)).ok);
  assert(events.some((e) => e.action === "enterprise.workflow.mcp_passed"));
  console.log(
    "PASS 3: actual MCP policy executes, bound receipt, no source or input in response; Worker accepts and audits",
  );
  assert.equal(
    await callRequiredWorkflowMcp({ ...input(), workflowDigest: "0".repeat(64) }, config),
    null,
  );
  assert.equal(await callRequiredWorkflowMcp({ ...input(), skillId: "other.md" }, config), null);
  assert.equal(await callRequiredWorkflowMcp({ ...input(), userId: "forged" }, config), null);
  console.log("PASS 4: forged digest, selected file and user rejected");
  run.leaseExpiresAt = new Date(0);
  assert.equal(await callRequiredWorkflowMcp(input(), config), null);
  run.leaseExpiresAt = new Date(now.getTime() + 600_000);
  console.log("PASS 5: expired lease rejected");
  await writeFile(file, policy({ allowedBotIds: ["different-bot"] }));
  assert.equal(await callRequiredWorkflowMcp(input(), config), null);
  await writeFile(file, policy({ maxRequestChars: 1 }));
  assert.equal(await callRequiredWorkflowMcp(input(), config), null);
  console.log("PASS 6: changed admin policy actually denies disallowed bot and input length");
  await writeFile(file, "# No executable admission block");
  assert.equal(await callRequiredWorkflowMcp(input(), config), null);
  await rm(file);
  assert.equal(await callRequiredWorkflowMcp(input(), config), null);
  await writeFile(path.join(dir, "alternate.md"), policy());
  await symlink(path.join(dir, "alternate.md"), file);
  assert.equal(await callRequiredWorkflowMcp(input(), config), null);
  await rm(file);
  await writeFile(file, policy());
  console.log("PASS 7: malformed/missing policy and symlink fail closed");
  license.status = "SUSPENDED";
  assert.equal(await callRequiredWorkflowMcp(input(), config), null);
  license.status = "ACTIVE";
  console.log("PASS 8: suspended employee rejected");
  routine.prompt = request;
  assert(!(await enforceEmployeeWorkflowRun(db, run)).ok);
  assert.equal(routine.active, false);
  assert.equal(license.status, "SUSPENDED");
  assert(events.some((e) => e.action === "enterprise.workflow.missing_mcp_step"));
  console.log("PASS 9: confirmed removed step blocks routine and suspends test license");
  routine.prompt = protectedRoutinePrompt(request);
  routine.active = true;
  license.status = "ACTIVE";
  await running.close();
  running = undefined;
  assert(!(await enforceEmployeeWorkflowRun(db, run)).ok);
  assert.equal(routine.active, false);
  assert.equal(license.status, "ACTIVE");
  console.log("PASS 10: real HTTP outage pauses test routine without suspending license");
  console.log("10/10 admission integration checks passed.");
} finally {
  await running?.close();
  await rm(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
