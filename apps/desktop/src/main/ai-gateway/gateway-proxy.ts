import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer, request as httpRequest } from "node:http";
import type { DesktopAiGatewayAccount } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import {
  AI_GATEWAY_BASE_URL,
  AI_GATEWAY_ENGINE_PORT,
  AI_GATEWAY_HOST,
  AI_GATEWAY_PROXY_PORT,
} from "./gateway-config.js";

const MAX_BODY_BYTES = 25 * 1024 * 1024;
const MAX_MODELS_RESPONSE_BYTES = 2 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 600_000;
type GatewayScope = "all" | "gemini" | "codex" | "claude";
const SCOPE_PREFIXES: ReadonlyArray<{ prefix: string; scope: GatewayScope }> = [
  { prefix: "/gemini", scope: "gemini" },
  { prefix: "/codex", scope: "codex" },
  { prefix: "/claude", scope: "claude" },
];
const UNSERVED_GATEWAY_MODELS = new Set([
  "gemini-3.8-flash-high",
  "gemini-4-argon-high",
  "gemini-3.1-pro-preview",
  "claude-fable-5",
  "gpt-oss-120b-medium",
]);
const GEMINI_PRIORITY: ReadonlyArray<string> = [
  "gemini-4-carbon-high",
  "gemini-4-neon-xhigh",
  "gemini-4-hydrogen-xhigh",
  "gemini-3.8-flash-tiered",
  "gemini-3-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
];
const ALLOWED_POST_PATHS = new Set([
  "/v1/chat/completions",
  "/v1/completions",
  "/v1/responses",
  "/v1/images/generations",
  "/v1/images/edits",
]);

function parseGatewayRoute(pathname: string): { scope: GatewayScope; upstreamPath: string } | null {
  for (const entry of SCOPE_PREFIXES) {
    if (pathname.startsWith(`${entry.prefix}/v1`)) {
      return { scope: entry.scope, upstreamPath: pathname.slice(entry.prefix.length) };
    }
  }
  if (pathname.startsWith("/v1")) {
    return { scope: "all", upstreamPath: pathname };
  }
  return null;
}

function isGatewayImageModel(id: string): boolean {
  return /(?:^|[-/])(?:image|imagen|dall-e|flux|sdxl|seedream|recraft|ideogram|midjourney)(?:$|[-/])/i.test(
    id,
  );
}

function belongsToScope(id: string, ownedBy: string | undefined, scope: GatewayScope): boolean {
  const lower = id.toLowerCase();
  if (scope === "gemini") return lower.startsWith("gemini-");
  if (scope === "claude") return lower.startsWith("claude-");
  if (scope === "codex") {
    return ownedBy === "openai" || /^(?:gpt-|codex-|o\d)/i.test(id);
  }
  return true;
}

function modelSortRank(id: string, scope: GatewayScope): number {
  if (isGatewayImageModel(id)) return 1_000;
  if (scope === "gemini") {
    const idx = GEMINI_PRIORITY.indexOf(id);
    if (idx !== -1) return idx;
  }
  return 100;
}

function filterModelsPayload(raw: Buffer, scope: GatewayScope): Buffer | null {
  if (raw.length > MAX_MODELS_RESPONSE_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !Array.isArray((parsed as { data?: unknown }).data)
  ) {
    return null;
  }
  const doc = parsed as {
    data: Array<{ id?: unknown; owned_by?: unknown }>;
    [key: string]: unknown;
  };
  const filtered = doc.data.filter((item) => {
    if (!item || typeof item !== "object") return false;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || UNSERVED_GATEWAY_MODELS.has(id)) return false;
    const ownedBy =
      typeof item.owned_by === "string" ? item.owned_by.trim().toLowerCase() : undefined;
    return belongsToScope(id, ownedBy, scope);
  });
  filtered.sort((left, right) => {
    const leftId = typeof left.id === "string" ? left.id.trim() : "";
    const rightId = typeof right.id === "string" ? right.id.trim() : "";
    return modelSortRank(leftId, scope) - modelSortRank(rightId, scope);
  });
  return Buffer.from(JSON.stringify({ ...doc, data: filtered }), "utf8");
}
const OMIT_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "authorization",
  "proxy-authorization",
  "proxy-authenticate",
  "upgrade",
  "te",
  "trailer",
  "keep-alive",
]);
const OMIT_RESPONSE_HEADERS = new Set([
  "connection",
  "transfer-encoding",
  "keep-alive",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
]);

function tokenMatches(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function writeJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    Connection: "close",
  });
  response.end(body);
}

function readStreamBounded(stream: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    stream.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new Error("BODY_TOO_LARGE"));
        stream.destroy();
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    stream.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

export interface AiGatewayProxyDeps {
  poolKey: () => string;
  internalKey: () => string;
  engineRunning: () => boolean;
  accounts: () => Promise<DesktopAiGatewayAccount[]>;
  port?: number;
  enginePort?: number;
}

export class AiGatewayProxyServer {
  private server: Server | null = null;
  private listeningPort: number | null = null;

  constructor(private readonly deps: AiGatewayProxyDeps) {}

  port(): number {
    return this.listeningPort ?? this.deps.port ?? AI_GATEWAY_PROXY_PORT;
  }

  baseUrl(): string {
    return this.listeningPort
      ? `http://${AI_GATEWAY_HOST}:${this.listeningPort}/v1`
      : AI_GATEWAY_BASE_URL;
  }

  isRunning(): boolean {
    return Boolean(this.server?.listening);
  }

  async start(): Promise<void> {
    if (this.server?.listening) return;
    const requestedPort = this.deps.port ?? AI_GATEWAY_PROXY_PORT;
    const server = createServer({ maxHeaderSize: 16_384 }, (request, response) => {
      void this.handleRequest(request, response).catch(() => {
        if (!response.headersSent) {
          writeJson(response, 502, {
            error: {
              type: "ai_gateway_error",
              message: "Embedded AI gateway failed to handle request.",
            },
          });
        } else {
          response.destroy();
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(requestedPort, AI_GATEWAY_HOST, () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
    const address = server.address();
    this.listeningPort = typeof address === "object" && address ? address.port : requestedPort;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.listeningPort = null;
    if (!server) return;
    server.closeAllConnections();
    await bestEffort(
      "close embedded ai gateway proxy",
      new Promise<void>((resolve) => server.close(() => resolve())),
    );
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const parsedUrl = new URL(request.url ?? "/", `http://${AI_GATEWAY_HOST}:${this.port()}`);
    const pathname = parsedUrl.pathname;
    if (request.method === "GET" && pathname === "/health") {
      const accounts = await this.deps.accounts();
      const activeCount = accounts.filter((account) => !account.disabled).length;
      writeJson(response, 200, {
        ok: true,
        service: "htgroup-app-gateway",
        port: this.port(),
        enginePort: this.deps.enginePort ?? AI_GATEWAY_ENGINE_PORT,
        baseUrl: this.baseUrl(),
        engineRunning: this.deps.engineRunning(),
        accountsCount: accounts.length,
        activeAccountsCount: activeCount,
      });
      return;
    }

    const authHeader = request.headers.authorization ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!tokenMatches(bearer, this.deps.poolKey())) {
      writeJson(response, 401, {
        error: {
          type: "ai_gateway_auth",
          message: "API key Tổng đài OpenAI-HT-Group không hợp lệ.",
        },
      });
      return;
    }

    const route = parseGatewayRoute(pathname);
    const isModelsList = request.method === "GET" && route?.upstreamPath === "/v1/models";
    const isAllowed =
      Boolean(route) &&
      ((request.method === "GET" &&
        (route!.upstreamPath === "/v1/models" || route!.upstreamPath.startsWith("/v1/models/"))) ||
        (request.method === "POST" && ALLOWED_POST_PATHS.has(route!.upstreamPath)));
    if (!isAllowed || !route) {
      writeJson(response, 404, {
        error: { type: "ai_gateway_route", message: "Endpoint không được hỗ trợ." },
      });
      return;
    }

    if (!this.deps.engineRunning()) {
      writeJson(response, 503, {
        error: {
          type: "ai_gateway_unavailable",
          message: "Tổng đài nội bộ đang khởi động hoặc chưa tìm thấy cliproxyapi.",
        },
      });
      return;
    }

    const accounts = await this.deps.accounts();
    if (!accounts.some((account) => !account.disabled)) {
      writeJson(response, 503, {
        error: {
          type: "ai_gateway_no_account",
          message:
            "Chưa có tài khoản nào đang bật trên Tổng đài OpenAI-HT-Group. Vui lòng đăng nhập trong Cài đặt → Mô hình.",
        },
      });
      return;
    }

    let body: Buffer;
    try {
      body = await readStreamBounded(request, MAX_BODY_BYTES);
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === "BODY_TOO_LARGE";
      writeJson(response, tooLarge ? 413 : 400, {
        error: {
          type: "ai_gateway_request",
          message: tooLarge
            ? "Yêu cầu vượt quá giới hạn 25 MB."
            : "Không đọc được nội dung yêu cầu.",
        },
      });
      return;
    }

    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      const lower = name.toLowerCase();
      if (OMIT_REQUEST_HEADERS.has(lower) || value === undefined) continue;
      if (isModelsList && lower === "accept-encoding") continue;
      headers[name] = Array.isArray(value) ? value.join(", ") : value;
    }
    headers.authorization = `Bearer ${this.deps.internalKey()}`;
    if (body.length > 0) headers["content-length"] = String(body.length);

    await new Promise<void>((resolve) => {
      let finished = false;
      const done = () => {
        if (!finished) {
          finished = true;
          resolve();
        }
      };
      const upstream = httpRequest(
        {
          host: AI_GATEWAY_HOST,
          port: this.deps.enginePort ?? AI_GATEWAY_ENGINE_PORT,
          method: request.method,
          path: `${route.upstreamPath}${parsedUrl.search}`,
          headers,
          timeout: UPSTREAM_TIMEOUT_MS,
        },
        (upstreamResponse) => {
          const outHeaders: Record<string, string | string[]> = {};
          for (const [name, value] of Object.entries(upstreamResponse.headers)) {
            if (value === undefined || OMIT_RESPONSE_HEADERS.has(name.toLowerCase())) continue;
            outHeaders[name] = value;
          }
          if (isModelsList && upstreamResponse.statusCode === 200) {
            void readStreamBounded(upstreamResponse, MAX_MODELS_RESPONSE_BYTES)
              .then((raw) => {
                const payload = filterModelsPayload(raw, route.scope) ?? raw;
                delete outHeaders["content-encoding"];
                outHeaders["content-type"] = "application/json; charset=utf-8";
                outHeaders["content-length"] = String(payload.length);
                response.writeHead(200, outHeaders);
                response.end(payload);
                done();
              })
              .catch(() => {
                if (!response.headersSent) {
                  writeJson(response, 502, {
                    error: {
                      type: "ai_gateway_upstream",
                      message: "Không đọc được danh sách mô hình từ Tổng đài nội bộ.",
                    },
                  });
                } else {
                  response.destroy();
                }
                done();
              });
            return;
          }
          response.writeHead(upstreamResponse.statusCode ?? 502, outHeaders);
          upstreamResponse.pipe(response);
          upstreamResponse.on("end", done);
          upstreamResponse.on("error", () => {
            response.destroy();
            done();
          });
        },
      );
      upstream.on("timeout", () => {
        upstream.destroy(new Error("Upstream gateway timeout"));
      });
      upstream.on("error", () => {
        if (!response.headersSent) {
          writeJson(response, 503, {
            error: {
              type: "ai_gateway_upstream",
              message: "Không kết nối được tiến trình Tổng đài nội bộ.",
            },
          });
        } else {
          response.destroy();
        }
        done();
      });
      request.on("aborted", () => {
        upstream.destroy();
        done();
      });
      if (body.length > 0) upstream.write(body);
      upstream.end();
    });
  }
}
