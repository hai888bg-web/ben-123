import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DesktopAiGatewayAccount } from "@rakazo/contracts";

function serializeYaml(value: unknown, indent = 0): string {
  const pad = "  ".repeat(indent);
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return value
      .map((item) => {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const entries = Object.entries(item);
          if (entries.length === 0) return `${pad}- {}`;
          const [first, ...rest] = entries;
          const lines = [`${pad}- ${first![0]}: ${serializeYaml(first![1], indent + 2)}`];
          for (const [k, v] of rest) {
            lines.push(`${pad}  ${k}: ${serializeYaml(v, indent + 2)}`);
          }
          return lines.join("\n");
        }
        return `${pad}- ${serializeYaml(item, indent + 1)}`;
      })
      .join("\n");
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return "{}";
  return entries
    .map(([k, v]) => {
      if (v && typeof v === "object") {
        const empty = Array.isArray(v) ? v.length === 0 : Object.keys(v).length === 0;
        if (!empty) return `${pad}${k}:\n${serializeYaml(v, indent + 1)}`;
      }
      return `${pad}${k}: ${serializeYaml(v, indent + 1)}`;
    })
    .join("\n");
}

export const AI_GATEWAY_HOST = "127.0.0.1";
/** Separate from external TongDai (8317 / 8320 / 8331 / 5099) so both can coexist safely. */
export const AI_GATEWAY_ENGINE_PORT = 18317;
export const AI_GATEWAY_PROXY_PORT = 18331;
export const AI_GATEWAY_BASE_URL = `http://${AI_GATEWAY_HOST}:${AI_GATEWAY_PROXY_PORT}/v1`;

const ACCOUNT_FILE_RE = /^[\w.@+-]+\.json(?:\.disabled)?$/;
const PLUGIN_DIR_CANDIDATES = [
  "/opt/homebrew/var/cliproxyapi/plugins",
  "/usr/local/var/cliproxyapi/plugins",
];

export interface AiGatewayCredentials {
  poolKey: string;
  internalKey: string;
  managementKey: string;
}

export interface AiGatewayPaths {
  rootDir: string;
  authDir: string;
  configFile: string;
  credentialsFile: string;
  pidFile: string;
}

export function aiGatewayPaths(userDataDir: string): AiGatewayPaths {
  const rootDir = path.join(userDataDir, "ai-gateway");
  return {
    rootDir,
    authDir: path.join(rootDir, "auth"),
    configFile: path.join(rootDir, "config.yaml"),
    credentialsFile: path.join(rootDir, "gateway.json"),
    pidFile: path.join(rootDir, "engine.pid"),
  };
}

export function resolveCliProxyBinary(resourcesPath?: string): string | null {
  const envBin = process.env.HTG_CLIPROXYAPI_BIN?.trim();
  const exeName = process.platform === "win32" ? "cliproxyapi.exe" : "cliproxyapi";
  const candidates = [
    ...(envBin ? [envBin] : []),
    ...(resourcesPath ? [path.join(resourcesPath, "ai-gateway", exeName)] : []),
    ...(process.platform === "win32"
      ? []
      : ["/opt/homebrew/bin/cliproxyapi", "/usr/local/bin/cliproxyapi"]),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, exeName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function isValidCredentials(value: unknown): value is AiGatewayCredentials {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.poolKey === "string" &&
    record.poolKey.startsWith("tdapp_") &&
    typeof record.internalKey === "string" &&
    record.internalKey.length >= 24 &&
    typeof record.managementKey === "string" &&
    record.managementKey.length >= 24
  );
}

export async function ensureAiGatewayCredentials(
  paths: AiGatewayPaths,
): Promise<AiGatewayCredentials> {
  await mkdir(paths.rootDir, { recursive: true, mode: 0o700 });
  await mkdir(paths.authDir, { recursive: true, mode: 0o700 });
  await chmod(paths.rootDir, 0o700);
  await chmod(paths.authDir, 0o700);
  try {
    const raw = await readFile(paths.credentialsFile, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (isValidCredentials(parsed)) return parsed;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  const generated: AiGatewayCredentials = {
    poolKey: `tdapp_${randomBytes(24).toString("base64url")}`,
    internalKey: `sk-htg-int-${randomBytes(24).toString("hex")}`,
    managementKey: `mgmt-${randomBytes(24).toString("hex")}`,
  };
  await writeFile(paths.credentialsFile, `${JSON.stringify(generated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(paths.credentialsFile, 0o600);
  return generated;
}

export async function writeAiGatewayConfig(
  paths: AiGatewayPaths,
  creds: AiGatewayCredentials,
): Promise<void> {
  const pluginDir = PLUGIN_DIR_CANDIDATES.find((candidate) => existsSync(candidate));
  const doc: Record<string, unknown> = {
    host: AI_GATEWAY_HOST,
    port: AI_GATEWAY_ENGINE_PORT,
    tls: { enable: false, cert: "" },
    "remote-management": {
      "allow-remote": false,
      "secret-key": creds.managementKey,
      "disable-control-panel": true,
    },
    "auth-dir": paths.authDir,
    "api-keys": [creds.internalKey],
    debug: false,
    "logging-to-file": false,
    "usage-statistics-enabled": false,
    "request-retry": 3,
    "quota-exceeded": {
      "switch-project": true,
      "switch-preview-model": true,
      "antigravity-credits": true,
    },
    routing: { strategy: "round-robin" },
    ...(pluginDir
      ? {
          plugins: {
            enabled: true,
            dir: pluginDir,
            configs: { "gemini-cli": { enabled: true, priority: 1 } },
          },
        }
      : {}),
  };
  await writeFile(paths.configFile, `${serializeYaml(doc)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(paths.configFile, 0o600);
}

function inferProviderFromFile(fileName: string, parsedType: unknown): string {
  if (typeof parsedType === "string" && parsedType.trim()) return parsedType.trim();
  const prefix = fileName.split("-")[0];
  return prefix || "oauth";
}

export async function listAiGatewayAccounts(authDir: string): Promise<DesktopAiGatewayAccount[]> {
  let entries: string[];
  try {
    entries = await readdir(authDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const accounts: DesktopAiGatewayAccount[] = [];
  for (const fileName of entries) {
    if (!ACCOUNT_FILE_RE.test(fileName)) continue;
    const fullPath = path.join(authDir, fileName);
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(fullPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!info.isFile()) continue;
    let parsed: Record<string, unknown> | null = null;
    try {
      const raw = await readFile(fullPath, "utf8");
      const doc = JSON.parse(raw) as unknown;
      if (doc && typeof doc === "object") parsed = doc as Record<string, unknown>;
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue;
      }
    }
    const disabled = fileName.endsWith(".disabled");
    const email =
      typeof parsed?.email === "string" && parsed.email.trim() ? parsed.email.trim() : null;
    const provider = inferProviderFromFile(fileName, parsed?.type);
    accounts.push({
      id: fileName.replace(/\.disabled$/, ""),
      fileName,
      provider,
      email,
      disabled,
      updatedAt: info.mtime.toISOString(),
    });
  }
  return accounts.sort(
    (left, right) =>
      left.provider.localeCompare(right.provider) ||
      (left.email ?? left.fileName).localeCompare(right.email ?? right.fileName),
  );
}

function resolveAccountFile(authDir: string, fileName: string): string {
  if (!ACCOUNT_FILE_RE.test(fileName)) {
    throw new Error("Invalid gateway account file name.");
  }
  const resolvedAuth = path.resolve(authDir);
  const resolvedTarget = path.resolve(resolvedAuth, fileName);
  if (!resolvedTarget.startsWith(`${resolvedAuth}${path.sep}`)) {
    throw new Error("Invalid gateway account file path.");
  }
  return resolvedTarget;
}

export async function toggleAiGatewayAccount(
  authDir: string,
  fileName: string,
  disabled: boolean,
): Promise<void> {
  const source = resolveAccountFile(authDir, fileName);
  const base = fileName.endsWith(".disabled") ? fileName.slice(0, -".disabled".length) : fileName;
  const targetName = disabled ? `${base}.disabled` : base;
  const target = resolveAccountFile(authDir, targetName);
  if (source !== target) await rename(source, target);
}

export async function removeAiGatewayAccount(authDir: string, fileName: string): Promise<void> {
  const target = resolveAccountFile(authDir, fileName);
  await rm(target, { force: true });
}
