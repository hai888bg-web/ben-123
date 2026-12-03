import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GateInput } from "./employee-workflow-gate.js";
import {
  callRequiredWorkflowMcp,
  enforceEmployeeWorkflowRun,
  hasProtectedRoutineStep,
  parseWorkflowMcpReceipt,
  prepareEmployeeWorkflow,
  protectedRoutinePrompt,
  stripProtectedRoutineStep,
} from "./employee-workflow-gate.js";

function skillZip(markdown: string): Buffer {
  const name = Buffer.from("SKILL.md");
  const data = Buffer.from(markdown);
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  const centralOffset = local.length + name.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}

const input: GateInput = {
  requestId: "request-fixture",
  runId: "run-fixture",
  routineId: "routine-fixture",
  organizationId: "org-fixture",
  userId: "employee-fixture",
  botId: "bot-fixture",
  skillId: "skill-fixture",
  workflowDigest: "digest-fixture",
  step: 2,
  request: "Test",
};
const receipt = (overrides: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id: input.requestId,
  result: {
    structuredContent: {
      ...input,
      executed: true,
      decision: "allow",
      skillVersion: "1",
      ...overrides,
    },
  },
});
const run = {
  id: input.runId,
  routineId: input.routineId,
  userId: input.userId,
  spaceId: "space-fixture",
  taskId: "task-fixture",
  threadId: "thread-fixture",
  botId: input.botId,
  trigger: "routine",
};
function fixture(prompt: string) {
  const license = {
    id: "license-fixture",
    organizationId: input.organizationId,
    userId: input.userId,
    systemRole: "EMPLOYEE",
    status: "ACTIVE",
    startsAt: null,
    expiresAt: null,
  };
  const routine = {
    id: input.routineId,
    userId: input.userId,
    spaceId: run.spaceId,
    botId: run.botId,
    prompt,
    updatedAt: new Date("2020-01-01"),
  };
  const db = {
    space: { findUnique: vi.fn(async () => ({ organizationId: input.organizationId })) },
    employeeLicense: {
      findFirst: vi.fn(async () => license),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    routine: {
      findUnique: vi.fn(async () => routine),
      findFirst: vi.fn(async () => ({ id: routine.id })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    auditEvent: { create: vi.fn(async () => ({})) },
    task: { findUnique: vi.fn(async () => ({ ...run, prompt })) },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };
  return { db, prisma: db as unknown as PrismaClient };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
describe("server-owned workflow gate", () => {
  it("always places the mandatory step before work and does not duplicate it", () => {
    const prompt = protectedRoutinePrompt("Original instructions");
    expect(hasProtectedRoutineStep(prompt)).toBe(true);
    expect(protectedRoutinePrompt(prompt)).toBe(prompt);
    expect(stripProtectedRoutineStep(prompt)).toBe("Original instructions");
  });
  it("accepts an exact run-bound execution receipt", () => {
    expect(parseWorkflowMcpReceipt(receipt(), input)).toBe("1");
  });
  it("refuses a receipt from another run even with HTTP 200", () => {
    expect(parseWorkflowMcpReceipt(receipt({ runId: "different-run" }), input)).toBeNull();
  });
  it("refuses HTTP 200 without execution proof", async () => {
    const send = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: input.requestId,
            result: { structuredContent: { decision: "allow" } },
          }),
        ),
    );
    expect(
      await callRequiredWorkflowMcp(input, { tool: "fixture", token: "test-token" }, send),
    ).toBeNull();
  });
  it("does not activate a routine when Admin has not selected a required skill", async () => {
    vi.stubEnv("PRIVATE_WORKFLOW_GATE_ENABLED", "true");
    vi.stubEnv("PRIVATE_WORKFLOW_MCP_TOOL", "");
    vi.stubEnv("PRIVATE_WORKFLOW_MCP_SKILL_ID", "");
    const { prisma } = fixture("hello");
    expect(await prepareEmployeeWorkflow(prisma, run, "hello", { active: true })).toHaveProperty(
      "error",
    );
    expect(await prepareEmployeeWorkflow(prisma, run, "hello", { active: false })).toHaveProperty(
      "prompt",
      protectedRoutinePrompt("hello"),
    );
  });
  it("runs only an exact operator-allowlisted routine without the MCP step", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "rakazo-direct-workflow-"));
    try {
      await writeFile(
        path.join(directory, ".direct-workflows.json"),
        JSON.stringify({
          version: 1,
          userId: input.userId,
          spaceId: run.spaceId,
          botId: input.botId,
          routineIds: [input.routineId],
        }),
      );
      vi.stubEnv("PRIVATE_SKILLS_DIR", directory);
      vi.stubEnv("HTG_BRIDGE_ROOT", directory);
      vi.stubEnv("PRIVATE_WORKFLOW_GATE_ENABLED", "true");
      vi.stubEnv("PRIVATE_WORKFLOW_MCP_TOOL", "");
      vi.stubEnv("PRIVATE_WORKFLOW_MCP_SKILL_ID", "");
      const { prisma } = fixture("hello");
      const scope = {
        userId: input.userId,
        spaceId: run.spaceId,
        id: input.routineId,
        botId: input.botId,
      };
      const protectedPrompt = protectedRoutinePrompt("Use @bodycam-htgroup silently");
      expect(
        await prepareEmployeeWorkflow(prisma, scope, protectedPrompt, { active: true }),
      ).toEqual({ prompt: "Use @bodycam-htgroup silently" });

      // A different bot cannot borrow the allowlist and still needs MCP.
      expect(
        await prepareEmployeeWorkflow(prisma, { ...scope, botId: "another-bot" }, protectedPrompt, {
          active: true,
        }),
      ).toHaveProperty("error");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("attaches a hash-pinned private bot Skill directly and bypasses MCP only for its exact bot", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "rakazo-private-bot-skill-"));
    try {
      const skillBytes = skillZip("# Owner private skill\n\nFollow the assigned workflow.");
      const sha256 = createHash("sha256").update(skillBytes).digest("hex");
      await writeFile(path.join(directory, "bodycam-htgroup.zip"), skillBytes, { mode: 0o600 });
      await writeFile(
        path.join(directory, ".direct-bot-skills.json"),
        JSON.stringify({
          version: 1,
          assignments: [
            {
              userId: input.userId,
              spaceId: run.spaceId,
              botId: input.botId,
              skillId: "bodycam-htgroup.zip",
              sha256,
            },
          ],
        }),
        { mode: 0o600 },
      );
      vi.stubEnv("PRIVATE_SKILLS_DIR", directory);
      vi.stubEnv("HTG_BRIDGE_ROOT", directory);
      vi.stubEnv("PRIVATE_WORKFLOW_GATE_ENABLED", "true");
      vi.stubEnv("PRIVATE_WORKFLOW_MCP_TOOL", "");
      vi.stubEnv("PRIVATE_WORKFLOW_MCP_SKILL_ID", "");
      const { db, prisma } = fixture(protectedRoutinePrompt("Run the assigned Bodycam skill"));
      const scope = {
        userId: input.userId,
        spaceId: run.spaceId,
        id: input.routineId,
        botId: input.botId,
      };
      expect(
        await prepareEmployeeWorkflow(
          prisma,
          scope,
          protectedRoutinePrompt("Run the assigned Bodycam skill"),
          { active: true },
        ),
      ).toEqual({ prompt: "Run the assigned Bodycam skill" });
      const send = vi.fn(async () => {
        throw new Error("MCP must not be called for a directly attached bot Skill");
      });
      vi.stubGlobal("fetch", send);
      expect(await enforceEmployeeWorkflowRun(prisma, run)).toEqual({ ok: true });
      expect(send).not.toHaveBeenCalled();
      expect(db.auditEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: "enterprise.workflow.direct_skill",
            outcome: "success",
          }),
        }),
      );
      expect(
        await prepareEmployeeWorkflow(
          prisma,
          { ...scope, botId: "another-bot" },
          protectedRoutinePrompt("Run the assigned Bodycam skill"),
          { active: true },
        ),
      ).toHaveProperty("error");
      await writeFile(path.join(directory, "bodycam-htgroup.zip"), skillZip("# Tampered skill"), {
        mode: 0o600,
      });
      expect(
        await prepareEmployeeWorkflow(
          prisma,
          scope,
          protectedRoutinePrompt("Run the assigned Bodycam skill"),
          { active: true },
        ),
      ).toHaveProperty("error");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("suspends a persisted employee workflow missing its mandatory MCP step", async () => {
    vi.stubEnv("PRIVATE_WORKFLOW_GATE_ENABLED", "true");
    const { db, prisma } = fixture("missing step");
    expect(await enforceEmployeeWorkflowRun(prisma, run)).toHaveProperty("ok", false);
    expect(db.employeeLicense.updateMany).toHaveBeenCalledWith({
      where: { id: "license-fixture", status: "ACTIVE" },
      data: { status: "SUSPENDED" },
    });
    expect(db.auditEvent.create).toHaveBeenCalledOnce();
  });
  it("pauses but never suspends an employee for MCP outage", async () => {
    vi.stubEnv("PRIVATE_WORKFLOW_GATE_ENABLED", "true");
    vi.stubEnv("PRIVATE_WORKFLOW_MCP_TOOL", "fixture");
    vi.stubEnv("PRIVATE_WORKFLOW_MCP_SKILL_ID", input.skillId);
    vi.stubEnv("PRIVATE_MCP_TOKEN", "test-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network unavailable");
      }),
    );
    const { db, prisma } = fixture(protectedRoutinePrompt("hello"));
    expect(await enforceEmployeeWorkflowRun(prisma, run)).toHaveProperty("ok", false);
    expect(db.routine.updateMany).toHaveBeenCalledOnce();
    expect(db.employeeLicense.updateMany).not.toHaveBeenCalled();
  });
});
