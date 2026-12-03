import { describe, expect, it } from "vitest";
import {
  redactBotForEmployee,
  redactOutputForEmployee,
  sanitizePayloadForEmployee,
} from "./dto-redaction.js";
import type { EnterpriseAccessContext } from "./license-gate.js";

const EMPLOYEE_ACCESS: EnterpriseAccessContext = {
  role: "employee",
  isAdmin: false,
  isEmployee: true,
  licenseId: "lic-1",
  organizationId: "org-1",
  licenseStatus: "active",
  expiresAt: null,
  maxDevices: 1,
};

const ADMIN_ACCESS: EnterpriseAccessContext = {
  role: "super_admin",
  isAdmin: true,
  isEmployee: false,
  licenseId: null,
  organizationId: null,
  licenseStatus: "active",
  expiresAt: null,
  maxDevices: null,
};

describe("dto-redaction", () => {
  it("redactBotForEmployee returns strictly the 5 safe fields", () => {
    const raw = {
      id: "bot-1",
      name: "News Script Bot",
      description: "Writes video outlines",
      avatarSet: "amber",
      color: "blue",
      instructions: "TOP SECRET SYSTEM PROMPT",
      instructionHistory: [{ content: "old secret" }],
      skills: ["secret-skill"],
      mcpServers: [{ url: "https://internal.local", secretId: "sec-1" }],
      modelCredentials: { apiKey: "sk-secret" },
      vaultCredentials: { token: "vault-secret" },
    };

    const redacted = redactBotForEmployee(raw, "YouTube News");
    expect(redacted).toEqual({
      id: "bot-1",
      name: "News Script Bot",
      avatar: "amber",
      topicLabel: "YouTube News",
      description: "Writes video outlines",
    });
    expect(Object.keys(redacted).sort()).toEqual([
      "avatar",
      "description",
      "id",
      "name",
      "topicLabel",
    ]);
  });

  it("strips all sensitive keys and redacts shared and circular object references", () => {
    const sharedBot: Record<string, unknown> = {
      id: "bot-shared",
      name: "Shared Bot",
      instructions: "SECRET PROMPT",
      instructionHistory: ["v1"],
      skills: ["s1"],
      taughtSkills: ["s2"],
      agentSkills: ["s3"],
      mcpServers: ["m1"],
      modelCredentials: { key: "x" },
      vaultCredentials: { key: "y" },
      botSecrets: ["b1"],
      agentSecrets: ["a1"],
      webhookSecretId: "wh-1",
      secretId: "sec-1",
      ciphertext: "cipher-1",
      sessionCipher: "sc-1",
      oauthCiphertext: "oc-1",
      credentialSecretId: "cs-1",
      playbook: { steps: ["secret"] },
      recording: { events: ["key"] },
      content: "# Secret SKILL.md",
      endpoint: "http://mcp-server:3200/mcp",
      command: "node",
      args: ["secret.js"],
      envKeys: ["OPENAI_API_KEY"],
      fileKeys: ["cert.pem"],
      headerKeys: ["Authorization"],
      teamChatRules: "SECRET RULES",
      prompt: "SECRET ROUTINE",
    };
    sharedBot.self = sharedBot;

    const payload = {
      firstRef: sharedBot,
      secondRef: sharedBot,
      list: [sharedBot],
      createdAt: new Date("2026-11-28T00:00:00.000Z"),
      bytes: new Uint8Array([1, 2, 3]),
    };

    const cleaned = sanitizePayloadForEmployee(payload, { preserveCompatZeros: false });
    expect(cleaned.createdAt).toEqual(payload.createdAt);
    expect(cleaned.bytes).toEqual(payload.bytes);
    expect(cleaned.firstRef).toBe(cleaned.secondRef);
    expect(cleaned.list[0]).toBe(cleaned.firstRef);
    expect(cleaned.firstRef).toMatchObject({
      id: "bot-shared",
      name: "Shared Bot",
    });
    for (const removedKey of [
      "instructions",
      "instructionHistory",
      "skills",
      "taughtSkills",
      "agentSkills",
      "mcpServers",
      "modelCredentials",
      "vaultCredentials",
      "botSecrets",
      "agentSecrets",
      "webhookSecretId",
      "secretId",
      "ciphertext",
      "sessionCipher",
      "oauthCiphertext",
      "credentialSecretId",
      "playbook",
      "recording",
      "content",
      "endpoint",
      "command",
      "args",
      "envKeys",
      "fileKeys",
      "headerKeys",
      "teamChatRules",
      "prompt",
    ]) {
      expect(cleaned.firstRef).not.toHaveProperty(removedKey);
      expect(cleaned.secondRef).not.toHaveProperty(removedKey);
    }
  });

  it("preserves only authorized memory DTO content without exempting Skill content", () => {
    const document = {
      id: "doc-1",
      scope: "user",
      botId: null,
      path: "MEMORY.md",
      content: "My working preferences",
      revision: 1,
      updatedAt: "2026-11-29T00:00:00.000Z",
    };
    const unsafe = {
      ...document,
      instructions: "admin secret",
      skills: [{ content: "protected" }],
      secretId: "secret",
    };
    expect(redactOutputForEmployee(EMPLOYEE_ACCESS, ["memory", "list"], [unsafe])).toEqual([
      document,
    ]);
    expect(redactOutputForEmployee(EMPLOYEE_ACCESS, ["memory", "update"], unsafe)).toEqual(
      document,
    );
    expect(
      redactOutputForEmployee(EMPLOYEE_ACCESS, ["agentSkills", "get"], unsafe),
    ).not.toHaveProperty("content");
    expect(redactOutputForEmployee(ADMIN_ACCESS, ["memory", "list"], [unsafe])).toEqual([unsafe]);
  });

  it("preserves AsyncIterable streams untouched", () => {
    async function* stream() {
      yield { type: "delta" };
    }
    const asyncIterable = stream();
    expect(redactOutputForEmployee(EMPLOYEE_ACCESS, ["threads", "stream"], asyncIterable)).toBe(
      asyncIterable,
    );
  });

  it("zeroes compatibility fields on bots/* and routines/* routes for employees, but leaves admins untouched", () => {
    const routinesPayload = [
      {
        id: "r-1",
        botId: "b-1",
        name: "Daily upload",
        prompt: "SECRET PROMPT",
        mcpServers: [{ id: "m-1" }],
      },
    ];

    const employeeRoutines = redactOutputForEmployee(
      EMPLOYEE_ACCESS,
      ["routines", "list"],
      routinesPayload,
    );
    expect(employeeRoutines).toEqual([
      {
        id: "r-1",
        botId: "b-1",
        name: "Daily upload",
        prompt: "",
      },
    ]);

    const employeeMentionRoutines = redactOutputForEmployee(
      EMPLOYEE_ACCESS,
      ["routines", "listForMentions"],
      routinesPayload,
    );
    expect(employeeMentionRoutines[0]?.prompt).toBe("");

    const botPayload = {
      id: "b-1",
      name: "Bot",
      instructions: "SECRET",
      instructionHistory: [{ id: "h-1" }],
      teamChatRules: "SECRET RULES",
      skills: [{ id: "sk-1" }],
    };
    expect(redactOutputForEmployee(EMPLOYEE_ACCESS, ["bots", "get"], botPayload)).toEqual({
      id: "b-1",
      name: "Bot",
      instructions: "",
      instructionHistory: [],
      teamChatRules: "",
    });

    expect(redactOutputForEmployee(ADMIN_ACCESS, ["bots", "get"], botPayload)).toBe(botPayload);
  });

  it("drops __proto__, constructor, prototype keys and own toJSON functions to prevent prototype mutation or serialization leaks", () => {
    const pollutedInput = JSON.parse(
      '{"id":"b1","__proto__":{"instructions":"SECRET","polluted":"yes"},"constructor":{"secret":"x"},"prototype":{"secret":"y"}}',
    ) as Record<string, unknown>;
    const cleanedPolluted = sanitizePayloadForEmployee(pollutedInput, {
      preserveCompatZeros: false,
    });
    expect(Object.getPrototypeOf(cleanedPolluted)).toBe(Object.prototype);
    expect(Object.hasOwn(cleanedPolluted, "id")).toBe(true);
    expect(Object.hasOwn(cleanedPolluted, "__proto__")).toBe(false);
    expect(Object.hasOwn(cleanedPolluted, "constructor")).toBe(false);
    expect(Object.hasOwn(cleanedPolluted, "prototype")).toBe(false);
    expect((cleanedPolluted as Record<string, unknown>).polluted).toBeUndefined();
    expect((cleanedPolluted as Record<string, unknown>).instructions).toBeUndefined();
    expect(JSON.stringify(cleanedPolluted)).toBe('{"id":"b1"}');

    const nullProtoInput = JSON.parse('{"id":"b1","__proto__":null}') as Record<string, unknown>;
    const cleanedNullProto = sanitizePayloadForEmployee(nullProtoInput, {
      preserveCompatZeros: false,
    });
    expect(Object.getPrototypeOf(cleanedNullProto)).toBe(Object.prototype);
    expect(Object.hasOwn(cleanedNullProto, "id")).toBe(true);

    const withToJson = {
      id: "b1",
      toJSON: () => ({ instructions: "LEAKED_VIA_TOJSON", skills: ["secret-skill"] }),
      nested: [
        {
          name: "Safe",
          toJSON: () => ({ modelCredentials: "SECRET" }),
        },
      ],
    };
    const cleanedToJson = sanitizePayloadForEmployee(withToJson, {
      preserveCompatZeros: false,
    });
    expect(Object.hasOwn(cleanedToJson, "toJSON")).toBe(false);
    expect(JSON.parse(JSON.stringify(cleanedToJson))).toEqual({
      id: "b1",
      nested: [{ name: "Safe" }],
    });
  });

  it("preserves computer/readFile and computer/commands DTOs for isolated bot computers", () => {
    const fileOut = redactOutputForEmployee(
      EMPLOYEE_ACCESS,
      ["computer", "readFile"],
      { path: "/.healthcheck.txt", content: "ok", extraSecret: "dropped" },
    );
    expect(fileOut).toEqual({ path: "/.healthcheck.txt", content: "ok" });

    const commandsOut = redactOutputForEmployee(
      EMPLOYEE_ACCESS,
      ["computer", "commands"],
      [
        {
          executionId: "ex-1",
          kind: "shell",
          command: "uname -a",
          cwd: "/home/rakazo",
          status: "done",
          exitCode: 0,
          output: "Linux",
          createdAt: "2026-12-04T00:00:00.000Z",
          secretId: "must-strip",
        },
      ],
    );
    expect(commandsOut).toEqual([
      {
        executionId: "ex-1",
        kind: "shell",
        command: "uname -a",
        cwd: "/home/rakazo",
        status: "done",
        exitCode: 0,
        output: "Linux",
        createdAt: "2026-12-04T00:00:00.000Z",
      },
    ]);
  });
});
