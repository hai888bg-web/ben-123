import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import type {
  DesktopAiGatewayLoginState,
  DesktopAiGatewayOAuthProvider,
  DesktopAiGatewayStatus,
} from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import { app, shell } from "electron";
import { handleIpc } from "../ipc/ipc.js";
import type { AiGatewayCredentials, AiGatewayPaths } from "./gateway-config.js";
import {
  AI_GATEWAY_BASE_URL,
  AI_GATEWAY_ENGINE_PORT,
  AI_GATEWAY_HOST,
  AI_GATEWAY_PROXY_PORT,
  aiGatewayPaths,
  ensureAiGatewayCredentials,
  listAiGatewayAccounts,
  removeAiGatewayAccount,
  resolveCliProxyBinary,
  toggleAiGatewayAccount,
  writeAiGatewayConfig,
} from "./gateway-config.js";
import { AiGatewayProxyServer } from "./gateway-proxy.js";
import { AiGatewayLoginManager } from "./oauth-login.js";

const ENGINE_READY_WAIT_MS = 10_000;
const ENGINE_POLL_MS = 150;
const MAX_RESTARTS = 2;

function canConnectLoopback(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: AI_GATEWAY_HOST, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(300, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function stopRecordedPid(pidFile: string): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(pidFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const pid = Number.parseInt(raw.trim(), 10);
  if (Number.isInteger(pid) && pid > 1) {
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  await rm(pidFile, { force: true });
}

export class DesktopAiGatewayService {
  private readonly paths: AiGatewayPaths;
  private readonly loginManager: AiGatewayLoginManager;
  private credentials: AiGatewayCredentials | null = null;
  private proxy: AiGatewayProxyServer | null = null;
  private engineChild: ChildProcess | null = null;
  private engineReady = false;
  private binaryPath: string | null = null;
  private lastError: string | null = null;
  private stopping = false;
  private restarts = 0;
  private startPromise: Promise<DesktopAiGatewayStatus> | null = null;

  constructor(
    private readonly options: {
      userDataDir: string;
      resourcesPath?: string;
      openExternal: (url: string) => Promise<unknown>;
    },
  ) {
    this.paths = aiGatewayPaths(options.userDataDir);
    this.loginManager = new AiGatewayLoginManager(options.openExternal);
  }

  async start(): Promise<DesktopAiGatewayStatus> {
    if (this.startPromise) return this.startPromise;
    this.stopping = false;
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async restart(): Promise<DesktopAiGatewayStatus> {
    await this.stop();
    this.restarts = 0;
    return this.start();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.loginManager.cancelAll();
    if (this.proxy) {
      await this.proxy.stop();
      this.proxy = null;
    }
    const child = this.engineChild;
    this.engineChild = null;
    this.engineReady = false;
    if (child && !child.killed) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (!child.killed) child.kill("SIGKILL");
          resolve();
        }, 2_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill("SIGTERM");
      });
    }
    await bestEffort("remove embedded gateway pid file", rm(this.paths.pidFile, { force: true }));
  }

  async status(): Promise<DesktopAiGatewayStatus> {
    const accounts = await listAiGatewayAccounts(this.paths.authDir);
    return {
      available: true,
      running: Boolean(this.proxy?.isRunning() && this.engineReady),
      baseUrl: this.proxy?.baseUrl() ?? AI_GATEWAY_BASE_URL,
      apiKey: this.credentials?.poolKey ?? null,
      port: this.proxy?.port() ?? AI_GATEWAY_PROXY_PORT,
      enginePort: AI_GATEWAY_ENGINE_PORT,
      binaryFound: this.binaryPath !== null,
      error: this.lastError,
      accounts,
    };
  }

  async startLogin(provider: DesktopAiGatewayOAuthProvider): Promise<DesktopAiGatewayLoginState> {
    await this.ensurePrepared();
    const binary = this.binaryPath ?? resolveCliProxyBinary(this.options.resourcesPath);
    if (!binary) {
      throw new Error("Không tìm thấy cliproxyapi trên máy để bắt đầu đăng nhập.");
    }
    return this.loginManager.start(provider, {
      binaryPath: binary,
      configFile: this.paths.configFile,
      cwd: this.paths.rootDir,
    });
  }

  loginStatus(sessionId: string): DesktopAiGatewayLoginState | null {
    return this.loginManager.status(sessionId);
  }

  sendLoginInput(sessionId: string, text: string): DesktopAiGatewayLoginState | null {
    return this.loginManager.sendInput(sessionId, text);
  }

  cancelLogin(sessionId: string): void {
    this.loginManager.cancel(sessionId);
  }

  async removeAccount(fileName: string): Promise<DesktopAiGatewayStatus> {
    await removeAiGatewayAccount(this.paths.authDir, fileName);
    return this.status();
  }

  async toggleAccount(fileName: string, disabled: boolean): Promise<DesktopAiGatewayStatus> {
    await toggleAiGatewayAccount(this.paths.authDir, fileName, disabled);
    return this.status();
  }

  private async ensurePrepared(): Promise<AiGatewayCredentials> {
    const creds = await ensureAiGatewayCredentials(this.paths);
    this.credentials = creds;
    await writeAiGatewayConfig(this.paths, creds);
    this.binaryPath = resolveCliProxyBinary(this.options.resourcesPath);
    return creds;
  }

  private async doStart(): Promise<DesktopAiGatewayStatus> {
    this.lastError = null;
    try {
      const creds = await this.ensurePrepared();
      if (!this.proxy) {
        this.proxy = new AiGatewayProxyServer({
          poolKey: () => creds.poolKey,
          internalKey: () => creds.internalKey,
          engineRunning: () => this.engineReady,
          accounts: () => listAiGatewayAccounts(this.paths.authDir),
        });
      }
      await this.proxy.start();

      if (!this.binaryPath) {
        this.lastError = "Chưa tìm thấy binary cliproxyapi trên máy.";
        return this.status();
      }
      if (!this.engineChild) {
        await this.spawnEngine();
      }
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
    }
    return this.status();
  }

  private async spawnEngine(): Promise<void> {
    if (!this.binaryPath) return;
    await stopRecordedPid(this.paths.pidFile);
    const child = spawn(this.binaryPath, ["-config", this.paths.configFile], {
      cwd: this.paths.rootDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.engineChild = child;
    if (child.pid) {
      await writeFile(this.paths.pidFile, `${child.pid}\n`, { encoding: "utf8", mode: 0o600 });
    }
    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-1000);
    });
    child.on("exit", (code) => {
      if (this.engineChild === child) {
        this.engineChild = null;
        this.engineReady = false;
      }
      if (!this.stopping && this.restarts < MAX_RESTARTS) {
        this.restarts += 1;
        this.lastError = stderrTail.trim() || `Tổng đài nội bộ đã dừng (mã ${code ?? "unknown"}).`;
        void bestEffort("restart embedded ai gateway engine", this.spawnEngine());
      } else if (!this.stopping) {
        this.lastError =
          stderrTail.trim() || `Tổng đài nội bộ không khởi động được (mã ${code ?? "unknown"}).`;
      }
    });

    const deadline = Date.now() + ENGINE_READY_WAIT_MS;
    while (Date.now() < deadline && !this.stopping && this.engineChild === child) {
      if (await canConnectLoopback(AI_GATEWAY_ENGINE_PORT)) {
        this.engineReady = true;
        this.lastError = null;
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, ENGINE_POLL_MS));
    }
    if (!this.engineReady && !this.stopping) {
      this.lastError = stderrTail.trim() || "Tổng đài nội bộ chưa sẵn sàng trên cổng 18317.";
    }
  }
}

const OAUTH_PROVIDER_SET = new Set<DesktopAiGatewayOAuthProvider>([
  "antigravity",
  "codex",
  "claude",
  "geminicli",
]);

function asOAuthProvider(value: unknown): DesktopAiGatewayOAuthProvider {
  if (typeof value === "string" && OAUTH_PROVIDER_SET.has(value as DesktopAiGatewayOAuthProvider)) {
    return value as DesktopAiGatewayOAuthProvider;
  }
  throw new Error("Invalid AI gateway login provider.");
}

function asString(value: unknown, label: string): string {
  if (typeof value === "string" && value.length > 0) return value;
  throw new Error(`Invalid AI gateway ${label}.`);
}

export function registerAiGateway(options?: {
  userDataDir?: string;
  resourcesPath?: string;
  openExternal?: (url: string) => Promise<unknown>;
}): DesktopAiGatewayService {
  const service = new DesktopAiGatewayService({
    userDataDir: options?.userDataDir ?? app.getPath("userData"),
    resourcesPath: options?.resourcesPath ?? (app.isPackaged ? process.resourcesPath : undefined),
    openExternal: options?.openExternal ?? ((target) => shell.openExternal(target)),
  });
  handleIpc("desktop.aiGateway.status", () => service.status());
  handleIpc("desktop.aiGateway.restart", () => service.restart());
  handleIpc("desktop.aiGateway.startLogin", (_event, provider) =>
    service.startLogin(asOAuthProvider(provider)),
  );
  handleIpc("desktop.aiGateway.loginStatus", (_event, sessionId) =>
    service.loginStatus(asString(sessionId, "session id")),
  );
  handleIpc("desktop.aiGateway.sendLoginInput", (_event, sessionId, text) =>
    service.sendLoginInput(asString(sessionId, "session id"), typeof text === "string" ? text : ""),
  );
  handleIpc("desktop.aiGateway.cancelLogin", (_event, sessionId) => {
    if (typeof sessionId === "string" && sessionId) service.cancelLogin(sessionId);
  });
  handleIpc("desktop.aiGateway.removeAccount", (_event, fileName) =>
    service.removeAccount(asString(fileName, "account file")),
  );
  handleIpc("desktop.aiGateway.toggleAccount", (_event, fileName, disabled) =>
    service.toggleAccount(asString(fileName, "account file"), disabled === true),
  );
  void bestEffort("start embedded ai gateway", service.start());
  app.on("before-quit", () => {
    void bestEffort("stop embedded ai gateway", service.stop());
  });
  return service;
}
