import { createHash, timingSafeEqual } from "node:crypto";

export const DEFAULT_PRIVATE_MCP_PORT = 3200;

export interface PrivateMcpConfig {
  host: string;
  port: number;
  token: string;
}

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function timingSafeTokenEqual(expected: string, actual: string): boolean {
  const expectedNormalized = expected.trim();
  const actualNormalized = actual.trim();
  if (expectedNormalized.length === 0 || actualNormalized.length === 0) return false;
  const expectedDigest = sha256Digest(expectedNormalized);
  const actualDigest = sha256Digest(actualNormalized);
  return (
    timingSafeEqual(expectedDigest, actualDigest) &&
    expectedNormalized.length === actualNormalized.length
  );
}

export function extractBearerToken(authorizationHeader: string | null | undefined): string | null {
  if (!authorizationHeader) return null;
  const match = authorizationHeader.trim().match(/^Bearer\s+([^\s]+)$/i);
  if (!match) return null;
  const token = match[1]?.trim() ?? "";
  return token.length > 0 ? token : null;
}

export function hasValidPrivateMcpBearerToken(
  authorizationHeader: string | null | undefined,
  expectedToken: string,
): boolean {
  const presented = extractBearerToken(authorizationHeader);
  if (!presented) return false;
  return timingSafeTokenEqual(expectedToken, presented);
}

export function requirePrivateMcpToken(token: string | undefined): string {
  const trimmed = token?.trim() ?? "";
  if (trimmed.length === 0) {
    throw new Error("PRIVATE_MCP_TOKEN is required to start the private MCP server.");
  }
  return trimmed;
}

export function parsePrivateMcpPort(
  rawPort: string | undefined,
  fallback = DEFAULT_PRIVATE_MCP_PORT,
): number {
  const trimmed = rawPort?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid PRIVATE_MCP_PORT: ${trimmed}. Expected integer between 1 and 65535.`);
  }
  return parsed;
}

export function resolvePrivateMcpConfig(env: NodeJS.ProcessEnv = process.env): PrivateMcpConfig {
  const host =
    env.PRIVATE_MCP_HOST?.trim() || (env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");
  const port = parsePrivateMcpPort(env.PRIVATE_MCP_PORT, DEFAULT_PRIVATE_MCP_PORT);
  const token = env.PRIVATE_MCP_TOKEN?.trim() ?? "";
  return { host, port, token };
}
