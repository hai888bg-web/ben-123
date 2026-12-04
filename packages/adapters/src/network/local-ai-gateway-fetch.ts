import { isIP } from "node:net";
import { bestEffort } from "@rakazo/logging";
import {
  FORBIDDEN_LOCAL_AI_PORTS,
  HOST_COMPUTER_MAX_FILE_BYTES,
} from "../computers/host/host-computer-protocol.js";
import { dispatcherFetch, fetchForRequest } from "./undici-fetch.js";

/** Maximum serialized request body forwarded to a paired local AI gateway (~8 MiB binary before base64). */
export const LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES = HOST_COMPUTER_MAX_FILE_BYTES;

const BLOCKED_GATEWAY_URL_MESSAGE = "Blocked disallowed local AI gateway port or path.";
const MISSING_USER_MESSAGE = "Local AI gateway requires an authenticated user.";
const BLOCKED_PRIVATE_ADDRESS_MESSAGE =
  "Private network addresses are not allowed for AI Gateway connections.";

const LOOPBACK_GATEWAY_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

const ALLOWED_GATEWAY_PATH_RE =
  /^(?:\/(?:v1|api\/v1|v1\/openai|openai\/v1|v1beta\/openai))?\/(?:models|chat\/completions|responses|messages|images\/(?:generations|edits))$/;

const REQUEST_HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const RESPONSE_HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "proxy-connection",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export interface LocalAiGatewayRequest {
  userId: string;
  /** Canonical loopback URL on the user's machine, e.g. `http://127.0.0.1:8317/v1/chat/completions`. */
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Uint8Array;
  signal: AbortSignal;
}

export interface LocalAiGatewayStreamResponse {
  status: number;
  statusText?: string;
  headers: Record<string, string> | Iterable<[string, string]>;
  body?: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Uint8Array | null;
}

/**
 * Executes an HTTP request against `request.userId`'s paired local AI gateway.
 *
 * - Return a `Response` or `LocalAiGatewayStreamResponse` when handled over the user's tunnel.
 * - Return `null` when this deployment has no remote tunnel for `userId` and wants the caller to
 *   fall back to direct host networking on a local desktop stack.
 * - Throw a `TypeError` when remote routing is required and the user's local gateway is offline
 *   or unreachable so SDK callers classify it as a connection error rather than an unhandled fault.
 */
export type LocalAiGatewayTransport = (
  request: LocalAiGatewayRequest,
) => Promise<Response | LocalAiGatewayStreamResponse | null>;

export interface CreateLocalAiGatewayFetchOptions {
  transport?: LocalAiGatewayTransport;
  userId?: string;
  baseFetch?: typeof globalThis.fetch;
  env?: { RAKAZO_LOOPBACK_HOST?: string };
}

function extractHref(rawInput: string | URL | Request): string {
  if (rawInput instanceof URL) return rawInput.href;
  if (typeof rawInput === "string") return rawInput;
  return rawInput.url;
}

function normalizeHostname(raw: string): string {
  const trimmed = raw.trim().toLowerCase().replace(/\.$/, "");
  return trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
}

function hasDisallowedRawPathChars(href: string): boolean {
  const schemeEnd = href.indexOf("://");
  if (schemeEnd === -1) return false;
  const afterScheme = href.slice(schemeEnd + 3);
  if (afterScheme.includes("\\")) return true;
  const pathStart = afterScheme.search(/[/?#]/);
  if (pathStart === -1) return false;
  const rest = afterScheme.slice(pathStart);
  const queryOrHash = rest.search(/[?#]/);
  const rawPath = queryOrHash === -1 ? rest : rest.slice(0, queryOrHash);
  return rawPath.includes("..") || rawPath.includes("%") || rawPath.includes("@");
}

/**
 * If `rawInput` targets a loopback AI gateway (either raw `127.0.0.1` / `localhost` / `[::1]` or
 * rewritten to `RAKAZO_LOOPBACK_HOST` by `loopbackOnHost`), returns the canonical URL on the
 * client's machine (`http://127.0.0.1:<port><pathname><search>` or `http://[::1]:...`).
 */
export function resolveLocalAiGatewayTargetUrl(
  rawInput: string | URL | Request,
  env: { RAKAZO_LOOPBACK_HOST?: string } = process.env,
): URL | null {
  const href = extractHref(rawInput);
  let parsed: URL;
  try {
    parsed = new URL(href);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password) return null;

  const hostname = normalizeHostname(parsed.hostname);
  const configuredLoopback = normalizeHostname(env.RAKAZO_LOOPBACK_HOST ?? "");
  const matchesConfiguredLoopback = configuredLoopback !== "" && hostname === configuredLoopback;

  if (!LOOPBACK_GATEWAY_HOSTS.has(hostname) && !matchesConfiguredLoopback) {
    return null;
  }

  const target = new URL(parsed.href);
  target.hostname = hostname === "::1" ? "[::1]" : "127.0.0.1";
  target.hash = "";
  return target;
}

/**
 * Enforces explicit user-space port (`1024..65535` excluding `FORBIDDEN_LOCAL_AI_PORTS`),
 * strict AI endpoint path allowlist, HTTP method matching, and query string restrictions.
 */
export function validateLocalAiGatewayUrl(targetUrl: URL, method: string): void {
  if (targetUrl.protocol !== "http:" || targetUrl.username || targetUrl.password) {
    throw new TypeError(BLOCKED_GATEWAY_URL_MESSAGE);
  }
  if (!/^\d+$/.test(targetUrl.port)) {
    throw new TypeError(BLOCKED_GATEWAY_URL_MESSAGE);
  }
  const port = Number(targetUrl.port);
  if (
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    FORBIDDEN_LOCAL_AI_PORTS.has(port)
  ) {
    throw new TypeError(BLOCKED_GATEWAY_URL_MESSAGE);
  }

  const { pathname, search } = targetUrl;
  if (
    pathname.includes("..") ||
    pathname.includes("%") ||
    pathname.includes("\\") ||
    pathname.includes("@") ||
    !ALLOWED_GATEWAY_PATH_RE.test(pathname)
  ) {
    throw new TypeError(BLOCKED_GATEWAY_URL_MESSAGE);
  }

  const upperMethod = method.toUpperCase();
  const isModelsPath = pathname.endsWith("/models");
  if (upperMethod === "GET") {
    if (!isModelsPath) throw new TypeError(BLOCKED_GATEWAY_URL_MESSAGE);
  } else if (upperMethod === "POST") {
    if (isModelsPath) throw new TypeError(BLOCKED_GATEWAY_URL_MESSAGE);
  } else {
    throw new TypeError(BLOCKED_GATEWAY_URL_MESSAGE);
  }

  const validSearch = search === "" || (search === "?beta=true" && pathname.endsWith("/messages"));
  if (!validSearch) {
    throw new TypeError(BLOCKED_GATEWAY_URL_MESSAGE);
  }
}

function isBlockedIpv4Octets(a: number, b: number, c: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return isBlockedIpv4Octets(nums[0]!, nums[1]!, nums[2]!);
}

function parseIpv6Groups(host: string): number[] | null {
  const zoneIdx = host.indexOf("%");
  const clean = zoneIdx === -1 ? host : host.slice(0, zoneIdx);
  const halves = clean.split("::");
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (part === "") return [];
    const tokens = part.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const octets = token.split(".").map((o) => (/^\d+$/.test(o) ? Number(o) : Number.NaN));
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null;
        }
        groups.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  const left = parsePart(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]!);
  if (!right || left.length + right.length >= 8) return null;
  const zeros = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...zeros, ...right];
}

function isBlockedIpv6(host: string): boolean {
  if (host.includes("%")) return true;
  const groups = parseIpv6Groups(host);
  if (!groups) return true;
  const allZero = groups.every((g) => g === 0);
  if (allZero) return true;
  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
  if (isLoopback) return true;
  const first = groups[0]!;
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  if ((first & 0xff00) === 0xff00) return true;
  const isV4Mapped =
    groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0);
  const isNat64 =
    groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
  if (isV4Mapped || isNat64) {
    const a = (groups[6]! >> 8) & 0xff;
    const b = groups[6]! & 0xff;
    const c = (groups[7]! >> 8) & 0xff;
    return isBlockedIpv4Octets(a, b, c);
  }
  return false;
}

/**
 * Returns `true` when `rawInput` is an `http:` / `https:` URL that is NOT a valid client loopback
 * AI gateway target yet points at a private, link-local, internal, or single-label host on the
 * server's network.
 */
export function isBlockedNonLoopbackGatewayUrl(
  rawInput: string | URL | Request,
  env: { RAKAZO_LOOPBACK_HOST?: string } = process.env,
): boolean {
  if (resolveLocalAiGatewayTargetUrl(rawInput, env) !== null) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(extractHref(rawInput));
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname) return true;

  const ipVersion = isIP(hostname);
  if (ipVersion === 4) return isBlockedIpv4(hostname);
  if (ipVersion === 6) return isBlockedIpv6(hostname);

  if (
    !hostname.includes(".") ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    return true;
  }
  return false;
}

function normalizeHeaders(
  source: NonNullable<RequestInit["headers"]> | undefined,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  if (!source) return normalized;
  const headers = source instanceof Headers ? source : new Headers(source);
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (!REQUEST_HOP_BY_HOP_HEADERS.has(lower)) {
      normalized[lower] = value;
    }
  });
  return normalized;
}

async function readStreamBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new TypeError(`Local AI Gateway request body exceeds ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    void bestEffort("release local gateway request stream", reader.cancel());
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function normalizeBody(
  input: string | URL | Request,
  init: RequestInit | undefined,
  method: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Uint8Array | undefined> {
  if (method === "GET" || method === "HEAD") return undefined;

  const rawBody = init?.body;
  if (rawBody === null) return undefined;

  if (rawBody === undefined) {
    if (!(input instanceof Request) || input.body === null) return undefined;
    const buffer = await input.clone().arrayBuffer();
    if (buffer.byteLength > LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES) {
      throw new TypeError(
        `Local AI Gateway request body exceeds ${LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES} bytes.`,
      );
    }
    return buffer.byteLength > 0 ? new Uint8Array(buffer) : undefined;
  }

  if (typeof rawBody === "string") {
    const encoded = new TextEncoder().encode(rawBody);
    if (encoded.byteLength > LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES) {
      throw new TypeError(
        `Local AI Gateway request body exceeds ${LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES} bytes.`,
      );
    }
    return encoded;
  }

  if (rawBody instanceof ArrayBuffer) {
    if (rawBody.byteLength > LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES) {
      throw new TypeError(
        `Local AI Gateway request body exceeds ${LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES} bytes.`,
      );
    }
    return new Uint8Array(rawBody);
  }

  if (ArrayBuffer.isView(rawBody)) {
    if (rawBody.byteLength > LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES) {
      throw new TypeError(
        `Local AI Gateway request body exceeds ${LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES} bytes.`,
      );
    }
    return new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  }

  if (rawBody instanceof Blob) {
    if (rawBody.size > LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES) {
      throw new TypeError(
        `Local AI Gateway request body exceeds ${LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES} bytes.`,
      );
    }
    return new Uint8Array(await rawBody.arrayBuffer());
  }

  if (rawBody instanceof URLSearchParams) {
    const encoded = new TextEncoder().encode(rawBody.toString());
    if (encoded.byteLength > LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES) {
      throw new TypeError(
        `Local AI Gateway request body exceeds ${LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES} bytes.`,
      );
    }
    if (!headers["content-type"]) {
      headers["content-type"] = "application/x-www-form-urlencoded;charset=UTF-8";
    }
    return encoded;
  }

  if (rawBody instanceof FormData) {
    const serialized = new Request("http://127.0.0.1/", { method: "POST", body: rawBody });
    const contentType = serialized.headers.get("content-type");
    if (contentType && !headers["content-type"]) {
      headers["content-type"] = contentType;
    }
    const bytes = new Uint8Array(await serialized.arrayBuffer());
    if (bytes.byteLength > LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES) {
      throw new TypeError(
        `Local AI Gateway request body exceeds ${LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES} bytes.`,
      );
    }
    return bytes;
  }

  if (rawBody instanceof ReadableStream) {
    return readStreamBounded(
      rawBody as ReadableStream<Uint8Array>,
      LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES,
      signal,
    );
  }

  throw new TypeError("Unsupported request body type for Local AI Gateway.");
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof DOMException !== "undefined" &&
      error instanceof DOMException &&
      error.name === "AbortError")
  );
}

function asTransportTypeError(error: unknown, requestSignal: AbortSignal): unknown {
  if (isAbortError(error)) return error;
  if (requestSignal.aborted) {
    return requestSignal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }
  if (error instanceof TypeError) return error;
  const message =
    error instanceof Error && error.message.trim()
      ? error.message
      : "Could not reach your Local AI Gateway. Check that the client bridge and local server are running.";
  return new TypeError(message, error instanceof Error ? { cause: error } : undefined);
}

function sanitizeResponseHeaders(
  raw: Record<string, string> | Iterable<[string, string]>,
): Headers {
  const headers = new Headers();
  const entries =
    Symbol.iterator in Object(raw)
      ? (raw as Iterable<[string, string]>)
      : Object.entries(raw as Record<string, string>);
  for (const [key, value] of entries) {
    if (!RESPONSE_HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      headers.append(key, value);
    }
  }
  return headers;
}

function asyncIterableToReadableStream(
  iterable: AsyncIterable<Uint8Array>,
  upstreamController: AbortController,
  requestSignal: AbortSignal,
): ReadableStream<Uint8Array> {
  let iterator: AsyncIterator<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        iterator ??= iterable[Symbol.asyncIterator]();
        for (;;) {
          const next = await iterator.next();
          if (next.done) {
            controller.close();
            return;
          }
          if (next.value.byteLength > 0) {
            controller.enqueue(next.value);
            return;
          }
        }
      } catch (error) {
        controller.error(asTransportTypeError(error, requestSignal));
      }
    },
    async cancel(reason) {
      upstreamController.abort(reason);
      if (iterator?.return) {
        await bestEffort("close local gateway response iterator", iterator.return());
      }
    },
  });
}

function toGlobalResponse(
  result: Response | LocalAiGatewayStreamResponse,
  upstreamController: AbortController,
  requestSignal: AbortSignal,
): Response {
  if (result instanceof globalThis.Response) {
    return result;
  }
  const headers = sanitizeResponseHeaders(result.headers);
  const responseInit: ResponseInit = {
    status: result.status,
    statusText: result.statusText ?? "",
    headers,
  };
  if (result.body == null || NULL_BODY_STATUSES.has(result.status)) {
    return new Response(null, responseInit);
  }
  if (result.body instanceof Uint8Array) {
    const copy = new Uint8Array(result.body.byteLength);
    copy.set(result.body);
    return new Response(copy, responseInit);
  }
  if (result.body instanceof ReadableStream) {
    const reader = result.body.getReader();
    const wrapped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) {
              controller.close();
              return;
            }
            if (next.value.byteLength > 0) {
              controller.enqueue(next.value);
              return;
            }
          }
        } catch (error) {
          controller.error(asTransportTypeError(error, requestSignal));
        }
      },
      async cancel(reason) {
        upstreamController.abort(reason);
        await bestEffort("cancel local gateway readable stream", reader.cancel(reason));
      },
    });
    return new Response(wrapped, responseInit);
  }
  return new Response(
    asyncIterableToReadableStream(result.body, upstreamController, requestSignal),
    responseInit,
  );
}

/**
 * Wraps `fetch` so loopback OpenAI-compatible requests (`127.0.0.1`, `localhost`, `[::1]`, or
 * `RAKAZO_LOOPBACK_HOST` after `loopbackOnHost`) route through the authenticated owner's
 * `LocalAiGatewayTransport`, server-local private addresses are strictly blocked against SSRF,
 * and public endpoints stay paired with `dispatcherFetch`.
 */
export function createLocalAiGatewayFetch(
  options: CreateLocalAiGatewayFetchOptions,
): typeof globalThis.fetch {
  const { transport, userId, baseFetch, env = process.env } = options;
  const fallbackFetch = baseFetch ?? dispatcherFetch;

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (!transport) {
      return fetchForRequest(fallbackFetch, init)(input, init);
    }

    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const rawHref = extractHref(input);
    const targetUrl = resolveLocalAiGatewayTargetUrl(input, env);

    if (!targetUrl) {
      if (isBlockedNonLoopbackGatewayUrl(input, env)) {
        throw new TypeError(BLOCKED_PRIVATE_ADDRESS_MESSAGE);
      }
      return fetchForRequest(fallbackFetch, init)(input, init);
    }

    if (!userId) {
      throw new TypeError(MISSING_USER_MESSAGE);
    }
    if (hasDisallowedRawPathChars(rawHref)) {
      throw new TypeError(BLOCKED_GATEWAY_URL_MESSAGE);
    }
    validateLocalAiGatewayUrl(targetUrl, method);

    const signals: AbortSignal[] = [];
    if (input instanceof Request && input.signal) signals.push(input.signal);
    if (init?.signal) signals.push(init.signal);
    const callerSignal =
      signals.length === 0
        ? new AbortController().signal
        : signals.length === 1
          ? signals[0]!
          : AbortSignal.any(signals);
    callerSignal.throwIfAborted();

    const upstreamController = new AbortController();
    const requestSignal = AbortSignal.any([callerSignal, upstreamController.signal]);

    const headers = normalizeHeaders(
      init?.headers !== undefined
        ? init.headers
        : input instanceof Request
          ? input.headers
          : undefined,
    );

    let body: Uint8Array | undefined;
    try {
      body = await normalizeBody(input, init, method, headers, requestSignal);
    } catch (error) {
      throw asTransportTypeError(error, callerSignal);
    }

    let gatewayResponse: Response | LocalAiGatewayStreamResponse | null;
    try {
      gatewayResponse = await transport({
        userId,
        url: targetUrl.href,
        method,
        headers,
        body,
        signal: requestSignal,
      });
    } catch (error) {
      throw asTransportTypeError(error, callerSignal);
    }

    if (gatewayResponse === null) {
      return fetchForRequest(fallbackFetch, init)(input, init);
    }

    return toGlobalResponse(gatewayResponse, upstreamController, callerSignal);
  };
}
