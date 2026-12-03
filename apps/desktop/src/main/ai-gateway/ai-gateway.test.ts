import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AI_GATEWAY_ENGINE_PORT,
  AI_GATEWAY_PROXY_PORT,
  aiGatewayPaths,
  ensureAiGatewayCredentials,
  listAiGatewayAccounts,
  removeAiGatewayAccount,
  toggleAiGatewayAccount,
  writeAiGatewayConfig,
} from "./gateway-config.js";
import { AiGatewayProxyServer } from "./gateway-proxy.js";
import type { SpawnLoginProcess } from "./oauth-login.js";
import { AiGatewayLoginManager } from "./oauth-login.js";

describe("ai-gateway config & accounts", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("uses dedicated desktop ports distinct from the external TongDai ports", () => {
    expect(AI_GATEWAY_ENGINE_PORT).toBe(18317);
    expect(AI_GATEWAY_PROXY_PORT).toBe(18331);
  });

  it("persists credentials, lists accounts, toggles disabled state, and blocks path traversal", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "htg-gw-"));
    dirs.push(dir);
    const paths = aiGatewayPaths(dir);
    const first = await ensureAiGatewayCredentials(paths);
    const second = await ensureAiGatewayCredentials(paths);
    expect(second).toEqual(first);
    expect(first.poolKey.startsWith("tdapp_")).toBe(true);
    await writeAiGatewayConfig(paths, first);

    await writeFile(
      path.join(paths.authDir, "antigravity-user@example.com.json"),
      JSON.stringify({ type: "antigravity", email: "user@example.com" }),
    );
    let accounts = await listAiGatewayAccounts(paths.authDir);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      provider: "antigravity",
      email: "user@example.com",
      disabled: false,
    });

    await toggleAiGatewayAccount(paths.authDir, "antigravity-user@example.com.json", true);
    accounts = await listAiGatewayAccounts(paths.authDir);
    expect(accounts[0]?.disabled).toBe(true);

    await expect(toggleAiGatewayAccount(paths.authDir, "../escape.json", false)).rejects.toThrow();

    await removeAiGatewayAccount(paths.authDir, "antigravity-user@example.com.json.disabled");
    expect(await listAiGatewayAccounts(paths.authDir)).toEqual([]);
  });
});

describe("ai-gateway proxy", () => {
  it("authenticates callers, requires an active account, and proxies /v1/images/generations", async () => {
    let seenAuth = "";
    let seenPath = "";
    const upstream = createServer((req, res) => {
      seenAuth = req.headers.authorization ?? "";
      seenPath = req.url ?? "";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ created: 1, data: [{ b64_json: "abc" }] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamAddress = upstream.address();
    const enginePort =
      typeof upstreamAddress === "object" && upstreamAddress ? upstreamAddress.port : 0;

    let active = false;
    const proxy = new AiGatewayProxyServer({
      poolKey: () => "tdapp_test_pool_key_1234567890",
      internalKey: () => "sk-internal-test-key",
      engineRunning: () => true,
      accounts: async () =>
        active
          ? [
              {
                id: "a.json",
                fileName: "a.json",
                provider: "antigravity",
                email: "a@example.com",
                disabled: false,
                updatedAt: new Date(0).toISOString(),
              },
            ]
          : [],
      port: 0,
      enginePort,
    });
    await proxy.start();
    try {
      const origin = `http://127.0.0.1:${proxy.port()}`;
      const unauthorized = await fetch(`${origin}/v1/models`);
      expect(unauthorized.status).toBe(401);

      const noAccounts = await fetch(`${origin}/v1/images/generations`, {
        method: "POST",
        headers: {
          Authorization: "Bearer tdapp_test_pool_key_1234567890",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "gemini-3.1-flash-image", prompt: "cat" }),
      });
      expect(noAccounts.status).toBe(503);

      active = true;
      const proxied = await fetch(`${origin}/v1/images/generations`, {
        method: "POST",
        headers: {
          Authorization: "Bearer tdapp_test_pool_key_1234567890",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "gemini-3.1-flash-image", prompt: "cat" }),
      });
      expect(proxied.status).toBe(200);
      expect(seenAuth).toBe("Bearer sk-internal-test-key");
      expect(seenPath).toBe("/v1/images/generations");
    } finally {
      await proxy.stop();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("filters unserved aliases, separates /gemini/v1 and /codex/v1, and orders chat models first", async () => {
    const seenPaths: string[] = [];
    const upstream = createServer((req, res) => {
      seenPaths.push(req.url ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/v1/models") {
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "gpt-image-2.5-sunburst", owned_by: "openai" },
              { id: "gemini-4-argon-high", owned_by: "antigravity" },
              { id: "gemini-3.8-flash-high", owned_by: "antigravity" },
              { id: "gemini-3.1-flash-image", owned_by: "antigravity" },
              { id: "gemini-3-flash", owned_by: "antigravity" },
              { id: "gemini-4-carbon-high", owned_by: "antigravity" },
              { id: "gpt-6.2-sol", owned_by: "openai" },
              { id: "claude-sonnet-4-6", owned_by: "antigravity" },
              { id: "gpt-oss-120b-medium", owned_by: "antigravity" },
            ],
          }),
        );
        return;
      }
      res.end(JSON.stringify({ id: "ok" }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamAddress = upstream.address();
    const enginePort =
      typeof upstreamAddress === "object" && upstreamAddress ? upstreamAddress.port : 0;

    const proxy = new AiGatewayProxyServer({
      poolKey: () => "tdapp_test_pool_key_1234567890",
      internalKey: () => "sk-internal-test-key",
      engineRunning: () => true,
      accounts: async () => [
        {
          id: "a.json",
          fileName: "a.json",
          provider: "antigravity",
          email: "a@example.com",
          disabled: false,
          updatedAt: new Date(0).toISOString(),
        },
      ],
      port: 0,
      enginePort,
    });
    await proxy.start();
    try {
      const origin = `http://127.0.0.1:${proxy.port()}`;
      const headers = { Authorization: "Bearer tdapp_test_pool_key_1234567890" };

      const geminiRes = await fetch(`${origin}/gemini/v1/models`, { headers });
      expect(geminiRes.status).toBe(200);
      const geminiIds = ((await geminiRes.json()) as { data: Array<{ id: string }> }).data.map(
        (m) => m.id,
      );
      expect(geminiIds).toEqual([
        "gemini-4-carbon-high",
        "gemini-3-flash",
        "gemini-3.1-flash-image",
      ]);

      const codexRes = await fetch(`${origin}/codex/v1/models`, { headers });
      const codexIds = ((await codexRes.json()) as { data: Array<{ id: string }> }).data.map(
        (m) => m.id,
      );
      expect(codexIds).toEqual(["gpt-6.2-sol", "gpt-image-2.5-sunburst"]);

      const allRes = await fetch(`${origin}/v1/models`, { headers });
      const allIds = ((await allRes.json()) as { data: Array<{ id: string }> }).data.map(
        (m) => m.id,
      );
      expect(allIds).not.toContain("gemini-4-argon-high");
      expect(allIds).not.toContain("gemini-3.8-flash-high");
      expect(allIds).not.toContain("gpt-oss-120b-medium");
      expect(allIds.indexOf("gpt-6.2-sol")).toBeLessThan(allIds.indexOf("gpt-image-2.5-sunburst"));

      const chatRes = await fetch(`${origin}/gemini/v1/chat/completions`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gemini-4-carbon-high", messages: [] }),
      });
      expect(chatRes.status).toBe(200);
      expect(seenPaths.at(-1)).toBe("/v1/chat/completions");
    } finally {
      await proxy.stop();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});

describe("ai-gateway OAuth login manager", () => {
  it("opens auth URL once, handles stdin input prompts, and finishes on success", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    const writes: string[] = [];
    stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));

    const child = Object.assign(new EventEmitter(), {
      stdout,
      stderr,
      stdin,
      kill: vi.fn(),
    });
    const openExternal = vi.fn(async () => undefined);
    const spawnMock: SpawnLoginProcess = () => child as never;
    const manager = new AiGatewayLoginManager(openExternal, spawnMock);

    const started = manager.start("antigravity", {
      binaryPath: "/opt/homebrew/bin/cliproxyapi",
      configFile: "/tmp/config.yaml",
      cwd: "/tmp",
    });
    expect(started.status).toBe("starting");

    stdout.write(
      "Visit:\nhttps://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=123\nPaste the antigravity callback URL:\n",
    );
    await vi.waitFor(() => {
      const current = manager.status(started.sessionId);
      expect(current?.status).toBe("needs_input");
      expect(current?.authUrl).toBe(
        "https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=123",
      );
    });
    expect(openExternal).toHaveBeenCalledTimes(1);

    manager.sendInput(started.sessionId, "http://localhost:51121/oauth-callback?code=abc");
    expect(writes.join("")).toContain("http://localhost:51121/oauth-callback?code=abc\n");

    stdout.write("Authentication completed successfully.\n");
    await vi.waitFor(() => {
      expect(manager.status(started.sessionId)?.status).toBe("ok");
    });
  });

  it("routes geminicli requests through -antigravity-login and surfaces exit error details", async () => {
    const seenArgs: string[][] = [];
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: vi.fn(),
    });
    const manager = new AiGatewayLoginManager(
      vi.fn(async () => undefined),
      (_binary, args) => {
        seenArgs.push(args);
        return child as never;
      },
    );

    const started = manager.start("geminicli", {
      binaryPath: "/opt/homebrew/bin/cliproxyapi",
      configFile: "/tmp/config.yaml",
      cwd: "/tmp",
    });
    expect(seenArgs[0]).toContain("-antigravity-login");
    child.stderr.write("antigravity token exchange failed: invalid request\n");
    child.emit("close", 1);
    await vi.waitFor(() => {
      const status = manager.status(started.sessionId);
      expect(status?.status).toBe("error");
      expect(status?.error).toContain("antigravity token exchange failed");
    });
  });
});
