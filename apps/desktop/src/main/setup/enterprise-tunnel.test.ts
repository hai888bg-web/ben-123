import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DesktopSetup } from "@rakazo/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  isRakazoHealth,
  maySendDesktopStackToken,
  normalizeServerUrl,
  parseSetupInput,
  serverHeadersFor,
  sessionPartitionForServerUrl,
} from "./setup-config.js";
import { readSetup, setupFilePath, writeSetup } from "./setup-store.js";

let userDataDir: string;

beforeEach(async () => {
  userDataDir = await mkdtemp(path.join(tmpdir(), "rakazo-enterprise-tunnel-"));
});

afterEach(async () => {
  await rm(userDataDir, { recursive: true, force: true });
});

describe("Enterprise Tunnel SERVER_URL configuration", () => {
  it("[E2E-T1-F10-01] canonicalizes Cloudflare Tunnel HTTPS URL to origin and persists setup.json with 0o600 permissions", async () => {
    const normalized = normalizeServerUrl("  https://studio.example.com/some/path?tab=chat#top  ");
    expect(normalized).toBe("https://studio.example.com");

    const parsed = parseSetupInput({
      mode: "existing",
      serverUrl: "https://studio.example.com/some/path",
    });
    expect(parsed).toEqual({
      mode: "existing",
      serverUrl: "https://studio.example.com",
    });

    expect(isRakazoHealth({ json: { ok: true, version: "0.1.0" } })).toBe(true);
    expect(isRakazoHealth({ ok: true })).toBe(false);

    await writeSetup(userDataDir, parsed!, []);
    await expect(readSetup(userDataDir)).resolves.toEqual({
      mode: "existing",
      serverUrl: "https://studio.example.com",
    });

    if (process.platform !== "win32") {
      const info = await stat(setupFilePath(userDataDir));
      expect(info.mode & 0o777).toBe(0o600);
    }
    const raw = await readFile(setupFilePath(userDataDir), "utf8");
    expect(JSON.parse(raw)).toEqual({
      mode: "existing",
      serverUrl: "https://studio.example.com",
    });
  });

  it("[E2E-T1-F10-02] accepts Tailscale CGNAT 100.64.0.0/10 HTTP addresses and upgrades .ts.net hostnames to HTTPS", () => {
    expect(normalizeServerUrl("http://100.64.12.34:5173")).toBe("http://100.64.12.34:5173");
    expect(normalizeServerUrl("100.127.255.10:3100/app")).toBe("http://100.127.255.10:3100");
    expect(normalizeServerUrl("myhost.tailnet.ts.net")).toBe("https://myhost.tailnet.ts.net");
    expect(normalizeServerUrl("https://myhost.tailnet.ts.net/app")).toBe(
      "https://myhost.tailnet.ts.net",
    );
  });

  it("[E2E-T1-F10-03] scopes custom tunnel headers and persistent session partition strictly per SERVER_URL origin", () => {
    const setup: DesktopSetup = {
      mode: "existing",
      serverUrl: "https://studio.example.com",
      headers: {
        "CF-Access-Client-Id": "id1",
        "CF-Access-Client-Secret": "secret1",
      },
    };

    expect(serverHeadersFor("https://studio.example.com/rpc/me", setup)).toEqual(setup.headers);
    expect(serverHeadersFor("wss://studio.example.com/ws", setup)).toEqual(setup.headers);

    const partition = sessionPartitionForServerUrl("https://studio.example.com");
    expect(partition).toMatch(/^persist:rakazo-[a-f0-9]{24}$/);
    expect(partition).toBe(sessionPartitionForServerUrl("https://studio.example.com/other"));
    expect(partition).not.toBe(sessionPartitionForServerUrl("https://other-studio.example.com"));
    expect(partition).not.toContain("studio.example.com");
  });

  it("[E2E-T2-F10-01] rejects empty, non-HTTP scheme, and embedded-credential URLs", () => {
    expect(normalizeServerUrl("")).toBeNull();
    expect(normalizeServerUrl("   ")).toBeNull();
    expect(normalizeServerUrl("ftp://files.local")).toBeNull();
    expect(normalizeServerUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeServerUrl("https://user:pass@studio.example.com")).toBeNull();
    expect(
      parseSetupInput({
        mode: "existing",
        serverUrl: "https://user:pass@studio.example.com",
      }),
    ).toBeNull();
  });

  it("[E2E-T2-F10-02] rejects public cleartext http:// and link-local 169.254.169.254 while accepting Tailscale CGNAT http://", () => {
    expect(normalizeServerUrl("http://studio.example.com")).toBeNull();
    expect(normalizeServerUrl("http://169.254.169.254")).toBeNull();
    expect(normalizeServerUrl("http://169.254.169.254/latest/meta-data")).toBeNull();
    expect(normalizeServerUrl("http://100.100.100.200")).toBeNull();
    expect(normalizeServerUrl("http://100.64.10.20:5173")).toBe("http://100.64.10.20:5173");
  });

  it("[E2E-T2-F10-03] never leaks custom tunnel headers to third-party origins, different ports, or downgraded schemes", () => {
    const setup: DesktopSetup = {
      mode: "existing",
      serverUrl: "https://studio.example.com",
      headers: {
        "CF-Access-Client-Id": "id1",
        "CF-Access-Client-Secret": "super-secret-token",
      },
    };

    expect(serverHeadersFor("https://evil.example.com/hook", setup)).toEqual({});
    expect(serverHeadersFor("https://studio.example.com:8443/rpc", setup)).toEqual({});
    expect(serverHeadersFor("https://studio.example.com.evil.test/rpc", setup)).toEqual({});
    expect(serverHeadersFor("http://studio.example.com/rpc", setup)).toEqual({});
  });

  it("[E2E-T2-F10-05] refuses to transmit desktop stack token over non-loopback LAN or Tailscale cleartext HTTP", () => {
    expect(maySendDesktopStackToken("http://100.64.10.20:5173")).toBe(false);
    expect(maySendDesktopStackToken("http://192.168.1.50:5173")).toBe(false);
    expect(maySendDesktopStackToken("http://rakazo.local:5173")).toBe(false);
    expect(maySendDesktopStackToken("http://127.0.0.1:45173")).toBe(true);
    expect(maySendDesktopStackToken("http://localhost:5173")).toBe(true);
    expect(maySendDesktopStackToken("https://studio.example.com")).toBe(true);
  });
});
