import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type { DesktopAiGatewayLoginState, DesktopAiGatewayOAuthProvider } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";

const LOGIN_FLAGS: Record<DesktopAiGatewayOAuthProvider, string> = {
  antigravity: "-antigravity-login",
  codex: "-codex-login",
  claude: "-claude-login",
  geminicli: "-antigravity-login",
};

const OAUTH_DOMAINS = [
  "accounts.google.com",
  "auth.openai.com",
  "chatgpt.com",
  "claude.ai",
  "console.anthropic.com",
  "github.com",
];

const INPUT_PROMPTS = [
  "Paste the antigravity callback URL",
  "paste the callback URL",
  "callback URL",
  "Enter project ID",
  "or ALL:",
  "Available Google Cloud projects",
  "Enter choice",
  "Enter your choice",
  "Enter 1 or 2",
  "Please paste",
  "paste the URL",
  "press Enter",
];

const SUCCESS_PATTERNS = [
  "authentication saved",
  "antigravity authentication successful",
  "codex authentication successful",
  "claude authentication successful",
  "authentication completed",
  "successfully authenticated",
  "login successful",
  "token saved",
  "credentials saved",
  "saved to ",
  "oauth login succeeded",
];

function extractExitError(output: string, code: number | null): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("===") && !line.startsWith("http"));
  const last = lines.at(-1);
  if (last && /error|fail|denied|invalid|refused|onboard|project|timeout|cancel/i.test(last)) {
    return `${last} (mã ${code ?? "unknown"})`;
  }
  return `OAuth process exited with code ${code ?? "unknown"}.`;
}

const URL_RE = /https?:\/\/[^\s<>"'`]+/g;
const MAX_OUTPUT_CHARS = 4000;

function stripControlChars(input: string): string {
  const stripped = stripVTControlCharacters(input);
  let clean = "";
  for (let i = 0; i < stripped.length; i += 1) {
    const code = stripped.charCodeAt(i);
    if (code >= 32 || code === 9 || code === 10 || code === 13) clean += stripped[i];
  }
  return clean;
}

export type SpawnLoginProcess = (
  binary: string,
  args: string[],
  cwd: string,
) => ChildProcessWithoutNullStreams;

function defaultSpawn(binary: string, args: string[], cwd: string): ChildProcessWithoutNullStreams {
  return spawn(binary, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
}

interface LoginSessionRecord {
  state: DesktopAiGatewayLoginState;
  process: ChildProcessWithoutNullStreams;
  openedExternal: boolean;
}

export class AiGatewayLoginManager {
  private readonly sessions = new Map<string, LoginSessionRecord>();

  constructor(
    private readonly openExternal: (url: string) => Promise<unknown>,
    private readonly spawnLogin: SpawnLoginProcess = defaultSpawn,
  ) {}

  start(
    provider: DesktopAiGatewayOAuthProvider,
    options: { binaryPath: string; configFile: string; cwd: string },
  ): DesktopAiGatewayLoginState {
    const flag = LOGIN_FLAGS[provider];
    const sessionId = randomUUID().slice(0, 8);
    const child = this.spawnLogin(
      options.binaryPath,
      ["-config", options.configFile, flag, "-no-browser"],
      options.cwd,
    );
    const state: DesktopAiGatewayLoginState = {
      sessionId,
      provider,
      status: "starting",
      authUrl: null,
      inputPrompt: null,
      output: "",
      error: null,
    };
    const record: LoginSessionRecord = { state, process: child, openedExternal: false };
    this.sessions.set(sessionId, record);

    const onChunk = (chunk: Buffer) => {
      const cleaned = stripControlChars(chunk.toString("utf8"));
      if (!cleaned) return;
      state.output = `${state.output}${cleaned}`.slice(-MAX_OUTPUT_CHARS);
      this.inspectOutput(record, cleaned);
    };
    child.stdout.on("data", onChunk);
    child.stderr.on("data", onChunk);
    child.on("error", (error) => {
      if (state.status !== "ok" && state.status !== "canceled") {
        state.status = "error";
        state.error = error.message;
      }
    });
    child.on("close", (code) => {
      if (state.status === "ok" || state.status === "canceled") return;
      if (code === 0) {
        state.status = "ok";
        state.inputPrompt = null;
        return;
      }
      state.status = "error";
      state.error = state.error ?? extractExitError(state.output, code);
    });
    return { ...state };
  }

  status(sessionId: string): DesktopAiGatewayLoginState | null {
    const record = this.sessions.get(sessionId);
    return record ? { ...record.state } : null;
  }

  sendInput(sessionId: string, text: string): DesktopAiGatewayLoginState | null {
    const record = this.sessions.get(sessionId);
    if (!record) return null;
    if (record.state.status === "ok" || record.state.status === "canceled") {
      return { ...record.state };
    }
    record.process.stdin.write(`${text.replace(/[\r\n]+$/, "")}\n`);
    record.state.inputPrompt = null;
    record.state.status = record.state.authUrl ? "waiting_callback" : "starting";
    return { ...record.state };
  }

  cancel(sessionId: string): void {
    const record = this.sessions.get(sessionId);
    if (!record) return;
    record.state.status = "canceled";
    record.state.inputPrompt = null;
    record.process.kill("SIGTERM");
  }

  cancelAll(): void {
    for (const sessionId of this.sessions.keys()) {
      this.cancel(sessionId);
    }
    this.sessions.clear();
  }

  private inspectOutput(record: LoginSessionRecord, latestChunk: string): void {
    const { state } = record;
    const lowerChunk = latestChunk.toLowerCase();
    if (SUCCESS_PATTERNS.some((pattern) => lowerChunk.includes(pattern))) {
      state.status = "ok";
      state.inputPrompt = null;
      return;
    }

    const recentLower = state.output.slice(-1000).toLowerCase();
    const matchedPrompt = INPUT_PROMPTS.find((prompt) =>
      recentLower.includes(prompt.toLowerCase()),
    );

    const matches = state.output.match(URL_RE) ?? [];
    for (const raw of matches) {
      const candidate = raw.replace(/[),.;]+$/, "");
      if (!OAUTH_DOMAINS.some((domain) => candidate.includes(domain))) continue;
      if (state.authUrl === null || candidate.length > state.authUrl.length) {
        state.authUrl = candidate;
      }
    }

    if (state.authUrl && !record.openedExternal) {
      record.openedExternal = true;
      void bestEffort("open gateway oauth url in browser", this.openExternal(state.authUrl));
    }

    if (matchedPrompt) {
      state.status = "needs_input";
      state.inputPrompt = matchedPrompt;
    } else if (state.authUrl && state.status === "starting") {
      state.status = "waiting_callback";
    }
  }
}
