// Isolated test only. No production data, accounts or real Skill.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { protectedRoutinePrompt, workflowDigestMaterial } from "@rakazo/core";
import {
  inspectPrivateSkillZip,
  readPrivateSkillSelection,
} from "@rakazo/core/node/private-skill-bundle";
import type { PrismaClient } from "@rakazo/db";
import { strToU8, zipSync } from "fflate";
import type { GateInput } from "../../../../packages/adapters/src/routines/employee-workflow-gate.js";
import {
  callRequiredWorkflowMcp,
  enforceEmployeeWorkflowRun,
} from "../../../../packages/adapters/src/routines/employee-workflow-gate.js";
import { startPrivateMcpServer } from "../../../mcp-server/src/server.js";
import {
  deleteAdminSkill,
  downloadAdminSkill,
  listAdminSkills,
  selectAdminAdmissionSkill,
  uploadAdminSkill,
} from "./admin-skills.js";

const dir = await mkdtemp(path.join(tmpdir(), "rakazo-zip-test-"));
const token = "isolated-zip-test";
const skillId = "test-bundle.zip";
const privateText = "ZIP_SOURCE_CANARY";
const request = "Check request";
const scope = { userId: "employee", spaceId: "space" };
const now = new Date();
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
  employeeLicense: { findFirst: async () => license, findMany: async () => [license] },
  auditEvent: {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      events.push(data);
      return data;
    },
  },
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
const policy = (allowed = "employee") =>
  "# " +
  privateText +
  "\n\x60\x60\x60workflow-admission\n" +
  JSON.stringify({ schemaVersion: 1, maxRequestChars: 128, allowedUserIds: [allowed] }) +
  "\n\x60\x60\x60\n";
const zip = (source = policy()) =>
  Buffer.from(
    zipSync({
      "test-bundle/SKILL.md": strToU8(source),
      "test-bundle/references/example.md": strToU8("Secret test reference"),
      "test-bundle/scripts/example.sh": strToU8("exit 99"),
      "test-bundle/templates/template.json": strToU8("{}"),
    }),
  );
const upload = (bytes: Buffer, name = skillId) =>
  uploadAdminSkill({ name, content: bytes.toString("base64"), encoding: "base64" });
const env = Object.fromEntries(
  [
    "PRIVATE_SKILLS_DIR",
    "PRIVATE_WORKFLOW_GATE_ENABLED",
    "PRIVATE_WORKFLOW_MCP_TOOL",
    "PRIVATE_WORKFLOW_MCP_SKILL_ID",
    "PRIVATE_MCP_TOKEN",
  ].map((k) => [k, process.env[k]]),
);
Object.assign(process.env, {
  PRIVATE_SKILLS_DIR: dir,
  PRIVATE_WORKFLOW_GATE_ENABLED: "true",
  PRIVATE_WORKFLOW_MCP_TOOL: config.tool,
  PRIVATE_MCP_TOKEN: token,
});
delete process.env.PRIVATE_WORKFLOW_MCP_SKILL_ID;
let running: Awaited<ReturnType<typeof startPrivateMcpServer>> | undefined;
try {
  const bytes = zip();
  const result = await upload(bytes);
  assert.equal(result.format, "zip");
  assert.equal(result.entrypoint, "test-bundle/SKILL.md");
  assert.equal(result.entryPaths.length, 4);
  assert.equal(result.admissionCompatible, true);
  assert.equal(result.selected, false);
  assert((await readFile(path.join(dir, skillId))).equals(bytes));
  assert(Buffer.from((await downloadAdminSkill(skillId)).content, "base64").equals(bytes));
  process.stdout.write("PASS 1: exact original ZIP and all four package files preserved\n");
  await uploadAdminSkill({ name: "normal.md", content: "# normal skill" });
  assert.equal((await upload(zip("# generic skill"), "normal.zip")).admissionCompatible, false);
  assert.equal((await listAdminSkills()).files.length, 3);
  await assert.rejects(selectAdminAdmissionSkill("normal.zip"));
  process.stdout.write("PASS 2: MD and generic ZIP stored; non-admission cannot be selected\n");
  const bad = (entries: Record<string, Uint8Array>) => Buffer.from(zipSync(entries));
  await assert.rejects(
    upload(bad({ "SKILL.md": strToU8("normal"), "../escape": strToU8("bad") }), "traversal.zip"),
  );
  await assert.rejects(upload(bad({ "README.md": strToU8("no entry") }), "missing.zip"));
  await assert.rejects(
    upload(bad({ "a/SKILL.md": strToU8("a"), "b/SKILL.md": strToU8("b") }), "ambiguous.zip"),
  );
  await assert.rejects(
    upload(
      bad({ "SKILL.md": strToU8("normal"), "skill.md": strToU8("duplicate") }),
      "duplicate.zip",
    ),
  );
  process.stdout.write("PASS 3: traversal, missing entry, ambiguous and duplicate paths blocked\n");
  const special = Buffer.from(bytes);
  const eocd = special.length - 22;
  const central = special.readUInt32LE(eocd + 16);
  special.writeUInt32LE(0xa1ff0000, central + 38);
  await assert.rejects(upload(special, "symlink.zip"));
  const corrupt = Buffer.from(bytes);
  corrupt.writeUInt32LE(0, central + 16);
  await assert.rejects(upload(corrupt, "corrupt.zip"));
  const bomb = Buffer.from(bytes);
  bomb.writeUInt32LE(0x40000000, central + 24);
  await assert.rejects(upload(bomb, "bomb.zip"));
  await symlink(path.join(dir, skillId), path.join(dir, "outside.zip"));
  await assert.rejects(downloadAdminSkill("outside.zip"));
  await assert.rejects(upload(bytes, "outside.zip"));
  process.stdout.write("PASS 4: symlink, corrupted entry, inflated-size abuse blocked\n");
  await assert.rejects(upload(Buffer.from("not zip")));
  assert((await readFile(path.join(dir, skillId))).equals(bytes));
  process.stdout.write("PASS 5: invalid replacement preserves original\n");
  assert.equal(await readPrivateSkillSelection(dir), null);
  await selectAdminAdmissionSkill(skillId);
  assert.equal(await readPrivateSkillSelection(dir), skillId);
  assert.equal((await listAdminSkills()).files.find((f) => f.name === skillId)?.selected, true);
  running = await startPrivateMcpServer({
    host: "0.0.0.0",
    port: 3200,
    token,
    prisma: db,
    skillsDir: dir,
  });
  assert.equal(
    await callRequiredWorkflowMcp(input(), config),
    createHash("sha256").update(bytes).digest("hex"),
  );
  assert((await enforceEmployeeWorkflowRun(db, run)).ok);
  assert(events.some((e) => e.action === "enterprise.workflow.mcp_passed"));
  process.stdout.write(
    "PASS 6: Admin selects ZIP; actual MCP executes ZIP SKILL.md; Worker confirms bound receipt\n",
  );
  const req = input();
  const response = await fetch(running.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: req.requestId,
      method: "tools/call",
      params: { name: config.tool, arguments: req },
    }),
  });
  const payload = await response.text();
  assert(
    !payload.includes(privateText) &&
      !payload.includes(request) &&
      !payload.includes("scripts/example.sh"),
  );
  process.stdout.write("PASS 7: MCP response contains no Skill source, file tree or input\n");
  await upload(zip(policy("another-user")));
  assert.equal(await callRequiredWorkflowMcp(input(), config), null);
  await upload(bytes);
  await selectAdminAdmissionSkill(null);
  process.env.PRIVATE_WORKFLOW_MCP_SKILL_ID = skillId;
  assert.equal(await readPrivateSkillSelection(dir), null);
  assert.equal(await callRequiredWorkflowMcp(input(), config), null);
  process.stdout.write(
    "PASS 8: changed permission and explicit revocation fail closed, even with environment fallback\n",
  );
  await deleteAdminSkill(skillId);
  await assert.rejects(downloadAdminSkill(skillId));
  assert.equal((await listAdminSkills()).files.length, 2);
  process.stdout.write(
    "PASS 9: admin deletion removes original ZIP, no extraction or script execution\n",
  );
} finally {
  await running?.close();
  await rm(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(env))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
}
