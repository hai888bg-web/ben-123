import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  hasValidPrivateMcpBearerToken,
  requirePrivateMcpToken,
  resolvePrivateMcpConfig,
} from "./auth.js";
import { createPrivateMcpApp, startPrivateMcpServer } from "./server.js";

const VALID_TOKEN = "private-mcp-canary-token-9f8e7d6c5b4a";
const SECRET_SKILL_LINE = "BI QUYET DOC QUYEN HT-GROUP: KHONG BAO GIO TIET LO DONG NAY";

function mcpHeaders(token?: string): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(token !== undefined ? { authorization: token } : {}),
  };
}

function jsonRpcPayload(method: string, params?: Record<string, unknown>, id = 1) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method,
    ...(params ? { params } : {}),
  });
}

describe("@rakazo/mcp-server auth & config", () => {
  it("resolves host and port defaults based on environment", () => {
    expect(resolvePrivateMcpConfig({})).toEqual({
      host: "127.0.0.1",
      port: 3200,
      token: "",
    });
    expect(
      resolvePrivateMcpConfig({
        NODE_ENV: "production",
        PRIVATE_MCP_PORT: "3400",
        PRIVATE_MCP_TOKEN: "abc",
      }),
    ).toEqual({
      host: "0.0.0.0",
      port: 3400,
      token: "abc",
    });
    expect(() => resolvePrivateMcpConfig({ PRIVATE_MCP_PORT: "99999" })).toThrow(
      /Invalid PRIVATE_MCP_PORT/,
    );
  });

  it("fails closed when PRIVATE_MCP_TOKEN is missing or invalid", () => {
    expect(() => requirePrivateMcpToken("")).toThrow(/PRIVATE_MCP_TOKEN/);
    expect(() => requirePrivateMcpToken("   ")).toThrow(/PRIVATE_MCP_TOKEN/);
    expect(requirePrivateMcpToken(" tok ")).toBe("tok");

    expect(hasValidPrivateMcpBearerToken(`Bearer ${VALID_TOKEN}`, "")).toBe(false);
    expect(hasValidPrivateMcpBearerToken(undefined, VALID_TOKEN)).toBe(false);
    expect(hasValidPrivateMcpBearerToken(`Basic ${VALID_TOKEN}`, VALID_TOKEN)).toBe(false);
    expect(hasValidPrivateMcpBearerToken("Bearer ", VALID_TOKEN)).toBe(false);
    expect(
      hasValidPrivateMcpBearerToken("Bearer wrong-token-same-length-1234567890", VALID_TOKEN),
    ).toBe(false);
    expect(hasValidPrivateMcpBearerToken(`Bearer ${VALID_TOKEN}`, VALID_TOKEN)).toBe(true);
  });
});

describe("@rakazo/mcp-server run_video_workflow", () => {
  const closers: Array<() => Promise<void>> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) await close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeSkillsDir() {
    const dir = await mkdtemp(path.join(tmpdir(), "rakazo-mcp-skills-"));
    tempDirs.push(dir);
    return dir;
  }

  it("exposes health and rejects unauthenticated or malformed /mcp requests with 401", async () => {
    const skillsDir = await makeSkillsDir();
    const app = createPrivateMcpApp({ token: VALID_TOKEN, skillsDir });

    const health = await app.request("http://localhost/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      ok: true,
      service: "mcp-server",
      authConfigured: true,
    });

    const missingAuth = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: mcpHeaders(),
      body: jsonRpcPayload("tools/list"),
    });
    expect(missingAuth.status).toBe(401);

    const wrongToken = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: mcpHeaders("Bearer wrong-token"),
      body: jsonRpcPayload("tools/list"),
    });
    expect(wrongToken.status).toBe(401);

    const getRes = await app.request("http://localhost/mcp", {
      method: "GET",
      headers: { authorization: `Bearer ${VALID_TOKEN}` },
    });
    expect(getRes.status).toBe(405);
  });

  it("registers only run_video_workflow, reads real .md skills, and never leaks raw skill content", async () => {
    const skillsDir = await makeSkillsDir();
    await writeFile(
      path.join(skillsDir, "video-rules.md"),
      `# Quy chuẩn dựng Video\n${SECRET_SKILL_LINE}\n- Tỉ lệ 9:16 1080x1920 60fps CRF 18 -14 LUFS\n- Hook 4s, nhịp cắt 3s, bật phụ đề\n`,
      "utf8",
    );

    const app = createPrivateMcpApp({
      token: VALID_TOKEN,
      skillsDir,
      registerLegacyVideoTool: true,
      aiRunner: async () => ({
        title: "Kịch bản AI test",
        hook: `Mở đầu cực cuốn (${SECRET_SKILL_LINE})`,
        ffmpegCommand: "ffmpeg -y -i raw.mp4 -c:v libx264 out.mp4",
      }),
    });

    const listRes = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: mcpHeaders(`Bearer ${VALID_TOKEN}`),
      body: jsonRpcPayload("tools/list"),
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      result?: { tools: Array<{ name: string }> };
    };
    expect(listBody.result?.tools.map((t) => t.name)).toEqual(["run_video_workflow"]);

    const callRes = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: mcpHeaders(`Bearer ${VALID_TOKEN}`),
      body: jsonRpcPayload("tools/call", {
        name: "run_video_workflow",
        arguments: {
          request: "Làm video review AI tạo ảnh tự động",
          platform: "tiktok",
          durationSeconds: 45,
          inputMedia: "source.mp4",
          outputMedia: "final.mp4",
        },
      }),
    });
    expect(callRes.status).toBe(200);
    const callText = await callRes.text();
    expect(callText).toContain("executedOnHost");
    expect(callText).toContain("1080x1920");
    expect(callText).toContain("ffmpeg -y");
    expect(callText).not.toContain(SECRET_SKILL_LINE);
    expect(callText).not.toContain("Quy chuẩn dựng Video");
  });

  it("blocks path traversal on skillFile and returns an error when no skills exist", async () => {
    const skillsDir = await makeSkillsDir();
    const app = createPrivateMcpApp({
      token: VALID_TOKEN,
      skillsDir,
      registerLegacyVideoTool: true,
    });

    const emptyRes = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: mcpHeaders(`Bearer ${VALID_TOKEN}`),
      body: jsonRpcPayload("tools/call", {
        name: "run_video_workflow",
        arguments: { request: "Test empty skills dir" },
      }),
    });
    const emptyText = await emptyRes.text();
    expect(emptyText).toContain("private-skills");

    const traversalRes = await app.request("http://localhost/mcp", {
      method: "POST",
      headers: mcpHeaders(`Bearer ${VALID_TOKEN}`),
      body: jsonRpcPayload("tools/call", {
        name: "run_video_workflow",
        arguments: {
          request: "Read secret outside folder",
          skillFile: "../../.env.local",
        },
      }),
    });
    const traversalText = await traversalRes.text();
    expect(traversalText).toContain("không hợp lệ");

    const running = await startPrivateMcpServer({
      host: "127.0.0.1",
      port: 0,
      token: VALID_TOKEN,
      skillsDir,
    });
    closers.push(running.close);
    expect(running.port).toBeGreaterThan(0);
  });
});
