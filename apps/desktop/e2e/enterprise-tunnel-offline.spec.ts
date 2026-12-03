import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders, Server } from "node:http";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ElectronApplication } from "@playwright/test";
import { _electron as electron, expect, test } from "@playwright/test";
import type { RakazoDesktop } from "@rakazo/contracts";
import { shownWindow } from "./shown-window.js";

let userData: string;
let app: ElectronApplication | undefined;

async function reserveClosedPort(): Promise<string> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  if (address === null || typeof address === "string") throw new Error("probe has no port");
  const { port } = address;
  await new Promise<void>((resolve, reject) => {
    probe.close((error) => (error ? reject(error) : resolve()));
  });
  return `http://127.0.0.1:${port}`;
}

async function startStubServer(options: {
  marker: string;
  cookieName?: string;
  onRequest?: (url: string | undefined, headers: IncomingHttpHeaders) => void;
}): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    options.onRequest?.(request.url, request.headers);
    if (request.url === "/api/monitoring/config") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ dsn: null }));
      return;
    }
    if (request.url === "/rpc/health" && request.method === "POST") {
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ json: { ok: true, version: "0.1.0" } }));
      return;
    }
    if (
      (request.url === "/rpc/presence/heartbeat" ||
        request.url === "/rpc/enterprise/licenses/heartbeat") &&
      request.method === "POST"
    ) {
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(
        JSON.stringify({
          json: {
            ok: true,
            status: "online",
            serverTime: new Date().toISOString(),
            lastHeartbeatAt: new Date().toISOString(),
            licenseStatus: "active",
            expiresAt: null,
          },
        }),
      );
      return;
    }
    const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8" };
    if (options.cookieName) {
      headers["set-cookie"] = `${options.cookieName}=1; Path=/; SameSite=Lax`;
    }
    response.writeHead(200, headers);
    response.end(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Rakazo</title></head><body><main data-rakazo-app-state="ready"><div data-testid="shell-root" data-ready="true">${options.marker}</div></main><script>fetch('/rpc/presence/heartbeat',{method:'POST',headers:{'content-type':'application/json'},body:'{"json":{"deviceId":"desktop-e2e","appVersion":"0.16.0"}}'}).catch(()=>{});</script></body></html>`,
    );
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("stub server has no port");
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function closeStubServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function launch(extraEnv: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    RAKAZO_PERFORMANCE_USER_DATA: userData,
  };
  delete env.RAKAZO_WEB_URL;
  if (!extraEnv.RAKAZO_WEB_URL && !existsSync(path.join(userData, "setup.json"))) {
    env.RAKAZO_FORCE_SETUP = "1";
  }
  const executablePath = process.env.RAKAZO_E2E_EXECUTABLE;
  return electron.launch({
    ...(executablePath ? { executablePath: path.resolve(executablePath) } : {}),
    args: executablePath ? [] : ["."],
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { ...env, ...extraEnv } as Record<string, string>,
  });
}

test.beforeEach(async () => {
  userData = await mkdtemp(path.join(tmpdir(), "rakazo-enterprise-desktop-e2e-"));
  await writeFile(path.join(userData, "ui-locale.txt"), "en\n");
});

test.afterEach(async () => {
  try {
    await app?.close();
  } finally {
    app = undefined;
    await rm(userData, { recursive: true, force: true });
  }
});

test("[E2E-T1-F10-01] configures dynamic SERVER_URL via Setup UI, canonicalizes origin, and saves 0o600 setup.json", async () => {
  const serverA = await startStubServer({ marker: "Admin Local Server A" });
  try {
    app = await launch();
    const setup = await app.firstWindow();

    await setup.getByRole("radio", { name: /Existing instance/ }).check();
    await setup.locator("#server-url").fill(`${serverA.url}/team/workspace`);
    await setup.getByRole("button", { name: "Check connection" }).click();
    await expect(setup.locator("#status")).toHaveText(`Rakazo answered at ${serverA.url}.`);

    const appWindow = await Promise.all([
      app.waitForEvent("window"),
      setup.getByRole("button", { name: "Continue" }).click(),
    ]).then(([win]) => win);

    await expect(appWindow.getByText("Admin Local Server A")).toBeVisible();

    const setupPath = path.join(userData, "setup.json");
    await expect
      .poll(async () => {
        try {
          return JSON.parse(await readFile(setupPath, "utf8"));
        } catch {
          return null;
        }
      })
      .toEqual({ mode: "existing", serverUrl: serverA.url });

    if (process.platform !== "win32") {
      expect((await stat(setupPath)).mode & 0o777).toBe(0o600);
    }
  } finally {
    await closeStubServer(serverA.server);
  }
});

test("[E2E-T1-F10-04] desktop.server.change switches Employee client to new tunnel domain with isolated session partition", async () => {
  const serverA = await startStubServer({
    marker: "Tunnel Server A",
    cookieName: "tunnel_a_cookie",
  });
  let serverBCookies: string | undefined;
  const serverB = await startStubServer({
    marker: "Tunnel Server B",
    onRequest: (_url, headers) => {
      if (headers.cookie) serverBCookies = headers.cookie;
    },
  });

  try {
    await writeFile(
      path.join(userData, "setup.json"),
      `${JSON.stringify({ mode: "existing", serverUrl: serverA.url }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );

    app = await launch();
    const appWindow = await shownWindow(app);
    await expect(appWindow.getByText("Tunnel Server A")).toBeVisible();
    await expect.poll(() => appWindow.evaluate(() => document.cookie)).toContain("tunnel_a_cookie");

    // Trigger desktop.server.change from the connected Employee page.
    const setupPromise = app.waitForEvent("window");
    await appWindow.evaluate(() =>
      (window as typeof window & { rakazoDesktop: RakazoDesktop }).rakazoDesktop.server?.change(),
    );
    const setup = await setupPromise;

    await setup.getByRole("radio", { name: /Existing instance/ }).check();
    await setup.locator("#server-url").fill(serverB.url);
    const nextAppWindow = await Promise.all([
      app.waitForEvent("window"),
      setup.getByRole("button", { name: "Continue" }).click(),
    ]).then(([win]) => win);

    await expect(nextAppWindow.getByText("Tunnel Server B")).toBeVisible();
    expect(serverBCookies ?? "").not.toContain("tunnel_a_cookie");

    await expect
      .poll(async () => JSON.parse(await readFile(path.join(userData, "setup.json"), "utf8")))
      .toEqual({ mode: "existing", serverUrl: serverB.url });
  } finally {
    await closeStubServer(serverA.server);
    await closeStubServer(serverB.server);
  }
});

test("[E2E-T2-F11-01] cold launch with unreachable Admin server stays alive without crash and shows Server Offline / Đang bảo trì UI", async () => {
  const closedUrl = await reserveClosedPort();
  await writeFile(
    path.join(userData, "setup.json"),
    `${JSON.stringify({ mode: "existing", serverUrl: closedUrl }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );

  app = await launch();
  const activeWindow = await shownWindow(app);

  // App must stay alive without crashing and present graceful maintenance UI + Retry / Change Server actions.
  await expect(activeWindow.getByText("Server Offline / Đang bảo trì")).toBeVisible();
  await expect(activeWindow.getByRole("button", { name: /retry|thử lại/i })).toBeVisible();
  await expect(
    activeWindow.getByRole("button", { name: /change server|đổi máy chủ/i }),
  ).toBeVisible();
});

test("[E2E-T3-13][E2E-T4-06] handles cold-launch offline, rotates to new tunnel URL with scoped custom headers, and emits heartbeat on recovery", async () => {
  const offlineUrl = await reserveClosedPort();
  const seenHeadersOnNewTunnel: IncomingHttpHeaders[] = [];
  let heartbeatRequests = 0;

  const newTunnelServer = await startStubServer({
    marker: "Rotated Tunnel Host Ready",
    onRequest: (url, headers) => {
      seenHeadersOnNewTunnel.push(headers);
      if (url === "/rpc/presence/heartbeat" || url === "/rpc/enterprise/licenses/heartbeat") {
        heartbeatRequests += 1;
      }
    },
  });

  try {
    await writeFile(
      path.join(userData, "setup.json"),
      `${JSON.stringify(
        {
          mode: "existing",
          serverUrl: offlineUrl,
          headers: {
            "CF-Access-Client-Id": "old-tunnel-id",
            "CF-Access-Client-Secret": "old-tunnel-secret",
          },
        },
        null,
        2,
      )}\n`,
      { encoding: "utf8", mode: 0o600 },
    );

    app = await launch();
    const firstWindow = await shownWindow(app);
    await expect(firstWindow.locator("body")).toBeVisible();

    // Open Setup via Change Server / Setup fallback and switch to the new rotated tunnel server.
    const setupWindow =
      (await firstWindow.locator("#server-url").count()) > 0
        ? firstWindow
        : await (async () => {
            const winPromise = app!.waitForEvent("window");
            await firstWindow.getByRole("button", { name: /change server|đổi máy chủ/i }).click();
            return winPromise;
          })();

    await setupWindow.getByRole("radio", { name: /Existing instance/ }).check();
    await setupWindow.locator("#server-url").fill(newTunnelServer.url);

    const connectedWindow = await Promise.all([
      app.waitForEvent("window"),
      setupWindow.getByRole("button", { name: "Continue" }).click(),
    ]).then(([win]) => win);

    await expect(connectedWindow.getByText("Rotated Tunnel Host Ready")).toBeVisible();
    await expect.poll(() => heartbeatRequests).toBeGreaterThanOrEqual(1);

    // Old tunnel credentials must never be forwarded to the new origin.
    for (const headers of seenHeadersOnNewTunnel) {
      expect(headers["cf-access-client-secret"]).toBeUndefined();
    }
  } finally {
    await closeStubServer(newTunnelServer.server);
  }
});
