import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { ComposioProvider } from "@rakazo/adapters";
import { ComposioConnector, FakeComposioClient, InMemoryRealtimeFanout } from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import type { PrismaClient } from "@rakazo/db";
import type { AppCall, AppTool, AppWrite, ToolSchema } from "../apps/app-emulator.js";
import { AppEmulator } from "../apps/app-emulator.js";
import type { HostedApp } from "../apps/mcp-host.js";
import { hostOverMcp } from "../apps/mcp-host.js";
import { sessionCookieHeader } from "../index.js";
import { asSystem } from "../system-db.js";

export type RequestableApp = {
  request: (input: string, init?: RequestInit) => Response | Promise<Response>;
};

export type AppHandles = Awaited<ReturnType<typeof createApp>>;
export type CreateEnterpriseAppOverrides = NonNullable<Parameters<typeof createApp>[0]>;

export const DEFAULT_TEST_ORIGIN = "http://127.0.0.1:5173";
export const DEFAULT_TEST_ENCRYPTION_KEY = "enterprise-e2e-encryption-key-32-chars-min";

export interface EnterpriseTestApp {
  handles: AppHandles;
  app: RequestableApp;
  prisma: PrismaClient;
  db: PrismaClient;
  origin: string;
  dataDir: string;
  realtime: RealtimeFanout;
  stop: () => Promise<void>;
}

export interface CreateEnterpriseTestAppOptions {
  databaseUrl?: string;
  encryptionKey?: string;
  dataDir?: string;
  signupsEnabled?: string;
  webOrigin?: string;
  authUrl?: string;
  adminEmails?: string[];
  extraAuthOrigins?: string[];
  realtime?: RealtimeFanout;
  composio?: ComposioProvider;
  now?: () => Date;
  overrides?: Omit<
    CreateEnterpriseAppOverrides,
    | "databaseUrl"
    | "encryptionKey"
    | "dataDir"
    | "sandboxProvider"
    | "agentRuntime"
    | "wakeupDriver"
  >;
}

function toApp(target: RequestableApp | { app: RequestableApp }): RequestableApp {
  return "app" in target ? target.app : target;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Boot a full composed Rakazo API instance configured strictly for deterministic, offline
 * enterprise E2E verification (`sandboxProvider: "fake"`, `agentRuntime: "scripted"`,
 * `wakeupDriver: "memory"`, `InMemoryRealtimeFanout`, `FakeComposioClient`).
 */
export async function createEnterpriseTestApp(
  options: CreateEnterpriseTestAppOptions = {},
): Promise<EnterpriseTestApp> {
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("createEnterpriseTestApp requires databaseUrl or process.env.DATABASE_URL");
  }
  const ownDataDir = !options.dataDir;
  const dataDir = options.dataDir ?? mkdtempSync(path.join(tmpdir(), "rakazo-e2e-enterprise-"));
  const origin = options.webOrigin ?? DEFAULT_TEST_ORIGIN;
  const realtime = options.realtime ?? new InMemoryRealtimeFanout();
  const composio = options.composio ?? new ComposioConnector({ client: new FakeComposioClient() });

  const { createApp } = await import("@rakazo/api/app");
  const handles = await createApp({
    ...options.overrides,
    databaseUrl,
    encryptionKey: options.encryptionKey ?? DEFAULT_TEST_ENCRYPTION_KEY,
    dataDir,
    sandboxProvider: "fake",
    agentRuntime: "scripted",
    wakeupDriver: "memory",
    realtime,
    composio,
    signupsEnabled: options.signupsEnabled ?? "true",
    webOrigin: origin,
    authUrl: options.authUrl ?? origin,
    ...(options.adminEmails ? { adminEmails: options.adminEmails } : {}),
    ...(options.extraAuthOrigins ? { extraAuthOrigins: options.extraAuthOrigins } : {}),
    ...(options.now ? { now: options.now } : {}),
  });

  return {
    handles,
    app: handles.app,
    prisma: handles.prisma,
    db: asSystem(handles.prisma),
    origin,
    dataDir,
    realtime,
    stop: async () => {
      await handles.stop();
      if (ownDataDir) {
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
}

export interface AuthSessionResult {
  status: number;
  ok: boolean;
  cookie: string;
  userId: string;
  token: string | null;
  headers: Record<string, string>;
  body: unknown;
}

export async function signUpUser(
  target: RequestableApp | { app: RequestableApp },
  input: { name: string; email: string; password: string; origin?: string },
): Promise<AuthSessionResult> {
  const app = toApp(target);
  const origin = input.origin ?? DEFAULT_TEST_ORIGIN;
  const response = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({
      name: input.name,
      email: input.email,
      password: input.password,
    }),
  });
  return parseAuthResponse(response, origin);
}

export async function signInUser(
  target: RequestableApp | { app: RequestableApp },
  input: { email: string; password: string; origin?: string },
): Promise<AuthSessionResult> {
  const app = toApp(target);
  const origin = input.origin ?? DEFAULT_TEST_ORIGIN;
  const response = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({
      email: input.email,
      password: input.password,
    }),
  });
  return parseAuthResponse(response, origin);
}

async function parseAuthResponse(response: Response, origin: string): Promise<AuthSessionResult> {
  const cookie = sessionCookieHeader(response);
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = text;
    }
  }
  const userObj = isRecord(body) && isRecord(body.user) ? body.user : undefined;
  const userId = typeof userObj?.id === "string" ? userObj.id : "";
  const token = isRecord(body) && typeof body.token === "string" ? body.token : null;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    origin,
    ...(cookie ? { cookie } : {}),
  };
  return {
    status: response.status,
    ok: response.ok,
    cookie,
    userId,
    token,
    headers,
    body,
  };
}

/**
 * Mint a real Better Auth API key owned by `userSession.userId` even when an EmployeeLicense
 * blocks `apiKeys/create` for `EMPLOYEE` callers, restoring the original role in `finally`.
 */
export async function seedEmployeeApiKey(
  ctx: EnterpriseTestApp,
  userSession: AuthSessionResult,
  password: string,
  name = "emp-mcp-key",
): Promise<{ id: string; key: string }> {
  const existingLicenses = await ctx.db.employeeLicense.findMany({
    where: { userId: userSession.userId },
    select: { id: true, systemRole: true },
  });
  const nonAdminIds = existingLicenses
    .filter((lic) => lic.systemRole !== "SUPER_ADMIN")
    .map((lic) => lic.id);

  if (nonAdminIds.length > 0) {
    await ctx.db.employeeLicense.updateMany({
      where: { id: { in: nonAdminIds } },
      data: { systemRole: "SUPER_ADMIN" },
    });
  }

  try {
    const confirm = await ctx.app.request("/api/auth/confirm-identity", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: userSession.cookie,
        origin: ctx.origin,
      },
      body: JSON.stringify({ password }),
    });
    if (confirm.status !== 200) {
      throw new Error(`seedEmployeeApiKey confirm-identity failed with status ${confirm.status}`);
    }
    const created = await rpcCall<{ id: string; key: string }>(
      ctx,
      userSession.cookie,
      "apiKeys/create",
      { name },
    );
    if (created.status !== 200 || !created.body?.key) {
      throw new Error(`seedEmployeeApiKey apiKeys/create failed with status ${created.status}`);
    }
    const row = await ctx.db.apiKey.findFirstOrThrow({
      where: { id: created.body.id },
      select: { referenceId: true },
    });
    if (row.referenceId !== userSession.userId) {
      throw new Error(
        `API key ${created.body.id} owner mismatch: expected ${userSession.userId}, got ${row.referenceId}`,
      );
    }
    return created.body;
  } finally {
    for (const lic of existingLicenses) {
      if (lic.systemRole !== "SUPER_ADMIN") {
        await ctx.db.employeeLicense.update({
          where: { id: lic.id },
          data: { systemRole: lic.systemRole },
        });
      }
    }
  }
}

export interface RpcCallResult<TBody = unknown> {
  status: number;
  ok: boolean;
  body: TBody;
  rawBody: unknown;
  code: string | undefined;
  headers: Headers;
}

function buildAuthHeaders(
  cookieOrHeaders: string | Record<string, string> | undefined,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    origin: DEFAULT_TEST_ORIGIN,
  };
  if (typeof cookieOrHeaders === "string" && cookieOrHeaders.length > 0) {
    if (cookieOrHeaders.startsWith("Bearer ")) {
      headers.authorization = cookieOrHeaders;
    } else {
      headers.cookie = cookieOrHeaders;
    }
  } else if (isRecord(cookieOrHeaders)) {
    Object.assign(headers, cookieOrHeaders);
  }
  if (extraHeaders) {
    Object.assign(headers, extraHeaders);
  }
  return headers;
}

function extractErrorCode(rawBody: unknown): string | undefined {
  if (!isRecord(rawBody)) return undefined;
  if (typeof rawBody.code === "string") return rawBody.code;
  if (isRecord(rawBody.json) && typeof rawBody.json.code === "string") return rawBody.json.code;
  if (isRecord(rawBody.error) && typeof rawBody.error.code === "string") return rawBody.error.code;
  if (isRecord(rawBody.data) && typeof rawBody.data.code === "string") return rawBody.data.code;
  return undefined;
}

/**
 * Invoke an oRPC procedure over HTTP `/rpc/<path>` as an opaque-box caller.
 */
export async function rpcCall<TBody = unknown>(
  target: RequestableApp | { app: RequestableApp },
  cookieOrHeaders: string | Record<string, string> | undefined,
  procedurePath: string,
  input: unknown = {},
  extraHeaders?: Record<string, string>,
): Promise<RpcCallResult<TBody>> {
  const app = toApp(target);
  const normalized = procedurePath.replace(/^\/?(?:rpc\/)?/, "");
  const headers = buildAuthHeaders(cookieOrHeaders, extraHeaders);
  const response = await app.request(`/rpc/${normalized}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ json: input }),
  });

  const text = await response.text();
  let rawBody: unknown = null;
  if (text) {
    try {
      rawBody = JSON.parse(text) as unknown;
    } catch {
      rawBody = text;
    }
  }
  const unwrapped = isRecord(rawBody) && "json" in rawBody ? rawBody.json : rawBody;
  return {
    status: response.status,
    ok: response.ok,
    body: unwrapped as TBody,
    rawBody,
    code: extractErrorCode(rawBody),
    headers: response.headers,
  };
}

export interface NotificationStreamHandle {
  status: number;
  ok: boolean;
  headers: Headers;
  readNextChunk: () => Promise<{ done: boolean; value: string }>;
  readChunks: (maxChunks?: number) => Promise<string[]>;
  close: () => Promise<void>;
}

/**
 * Open `/rpc/notifications/subscribe` and expose deterministic chunk reading for stream auth tests.
 */
export async function subscribeNotifications(
  target: RequestableApp | { app: RequestableApp },
  cookieOrHeaders: string | Record<string, string> | undefined,
  signal?: AbortSignal,
  extraHeaders?: Record<string, string>,
): Promise<NotificationStreamHandle> {
  const app = toApp(target);
  const headers = buildAuthHeaders(cookieOrHeaders, {
    accept: "text/event-stream",
    ...extraHeaders,
  });
  const response = await app.request("/rpc/notifications/subscribe", {
    method: "POST",
    headers,
    body: JSON.stringify({ json: {} }),
    signal,
  });
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();

  const readNextChunk = async (): Promise<{ done: boolean; value: string }> => {
    if (!reader) return { done: true, value: "" };
    const next = await reader.read();
    return {
      done: next.done,
      value: next.value ? decoder.decode(next.value, { stream: !next.done }) : "",
    };
  };

  const readChunks = async (maxChunks = 10): Promise<string[]> => {
    const chunks: string[] = [];
    while (chunks.length < maxChunks) {
      const next = await readNextChunk();
      if (next.value) chunks.push(next.value);
      if (next.done) break;
    }
    return chunks;
  };

  const close = async (): Promise<void> => {
    if (reader) {
      await reader.cancel().catch(() => undefined);
    }
  };

  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    readNextChunk,
    readChunks,
    close,
  };
}

export interface PublicMcpCallResult {
  status: number;
  ok: boolean;
  headers: Headers;
  body: unknown;
  text: string;
}

/**
 * Call the public `/api/mcp` Streamable HTTP endpoint using an API key or Bearer token.
 */
export async function callPublicMcp(
  target: RequestableApp | { app: RequestableApp },
  bearerOrApiKey: string | null | undefined,
  rpcPayload: unknown,
  method: "POST" | "GET" | "DELETE" = "POST",
): Promise<PublicMcpCallResult> {
  const app = toApp(target);
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    ...(method === "POST" ? { "content-type": "application/json" } : {}),
  };
  if (bearerOrApiKey) {
    headers.authorization = bearerOrApiKey.startsWith("Bearer ")
      ? bearerOrApiKey
      : `Bearer ${bearerOrApiKey}`;
  }
  const response = await app.request("/api/mcp", {
    method,
    headers,
    ...(method === "POST" ? { body: JSON.stringify(rpcPayload) } : {}),
  });
  const text = await response.text();
  let body: unknown = text;
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = text;
    }
  }
  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    body,
    text,
  };
}

export interface PrivateMcpToolSpec {
  name: string;
  description: string;
  inputSchema?: ToolSchema;
  readOnly?: boolean;
  run: (args: Record<string, unknown>) => unknown;
}

class PrivateMcpEmulator extends AppEmulator {
  readonly kind = "private-enterprise-mcp";
  readonly displayName = "Private Enterprise MCP";
  private readonly toolSpecs: AppTool[];

  constructor(specs: PrivateMcpToolSpec[]) {
    super({ now: new Date("2027-01-10T09:00:00.000Z") });
    this.toolSpecs = specs.map((spec) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema ?? { type: "object", properties: {} },
      readOnly: spec.readOnly ?? true,
      run: spec.run,
    }));
  }

  override tools(): AppTool[] {
    return this.toolSpecs;
  }
}

export interface HostedPrivateMcpServer extends HostedApp {
  calls: AppCall[];
  writes: AppWrite[];
}

/**
 * Host an isolated loopback private MCP server with bearer token authentication for F5 tests.
 */
export async function hostPrivateMcpServer(
  token: string,
  tools: PrivateMcpToolSpec[],
): Promise<HostedPrivateMcpServer> {
  const emulator = new PrivateMcpEmulator(tools);
  const hosted = await hostOverMcp(emulator, token);
  return {
    ...hosted,
    calls: emulator.calls,
    writes: emulator.writes,
  };
}

/**
 * Find any canary secret substrings anywhere in a payload (recursively and via serialized JSON).
 */
export function findSecretLeaks(payload: unknown, canaries: readonly string[]): string[] {
  const activeCanaries = canaries.filter((canary) => canary.length > 0);
  if (activeCanaries.length === 0) return [];

  const leaks = new Set<string>();
  const visited = new WeakSet<object>();

  const scanString = (text: string, location: string) => {
    for (const canary of activeCanaries) {
      if (text.includes(canary)) {
        leaks.add(`${location}: leaked canary "${canary.slice(0, 24)}..."`);
      }
    }
  };

  const walk = (value: unknown, location: string) => {
    if (typeof value === "string") {
      scanString(value, location);
      return;
    }
    if (value === null || value === undefined || typeof value !== "object") return;
    if (visited.has(value)) return;
    visited.add(value);

    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) {
        walk(item, `${location}[${index}]`);
      }
      return;
    }

    for (const [key, entry] of Object.entries(value)) {
      scanString(key, `${location}.<key:${key}>`);
      walk(entry, `${location}.${key}`);
    }
  };

  walk(payload, "$");

  try {
    const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
    if (serialized) {
      scanString(serialized, "$serialized");
    }
  } catch {
    // Non-serializable objects were still traversed recursively above.
  }

  return [...leaks];
}

/**
 * Assert that zero canary strings appear anywhere in the payload (recursively or serialized).
 */
export function assertZeroSecretLeakage(payload: unknown, canaries: readonly string[]): void {
  const leaks = findSecretLeaks(payload, canaries);
  if (leaks.length > 0) {
    throw new Error(`Secret/IP canary leakage detected:\n- ${leaks.join("\n- ")}`);
  }
}
