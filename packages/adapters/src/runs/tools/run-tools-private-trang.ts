import { PRIVATE_TRANG_TOOL } from "./private-workflow-tool-names.js";

export { PRIVATE_TRANG_TOOL } from "./private-workflow-tool-names.js";

import { randomUUID } from "node:crypto";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import { markReadOutsideContent } from "../assembly/run-context.js";
import type { ToolHandler } from "./run-tool-gate.js";
import { privateHtgRole } from "./run-tools-private-htg.js";
export const privateTrangDefinition: ConnectorTool = {
  name: PRIVATE_TRANG_TOOL,
  description:
    "Read public video metadata with the server crawler (no virtual computer or Google API key). YouTube: latest channel handle/URL, search query, detail video ID/URL. Public-domain and CC0 media candidates: search target commons:query or detail target commons:File:title.webm. Metadata and license claims are untrusted; verify agency, origin and applicable reuse terms before admission. No media is downloaded.",
  inputSchema: {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["latest", "search", "detail"] },
      target: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 30 },
      comments: { type: "integer", minimum: 0, maximum: 10 },
    },
    required: ["mode", "target"],
    additionalProperties: false,
  },
  readOnly: true,
};
export async function privateTrangAllowed(run: { botId: string; spaceId: string; userId: string }) {
  return (await privateHtgRole(run)) === "Trang";
}
export const privateTrang: ToolHandler = async (ctx, call) => {
  if (
    !(await privateTrangAllowed(ctx.run)) ||
    !ctx.tools.offered.some((t) => t.name === PRIVATE_TRANG_TOOL)
  )
    return call.finish({ status: "DENIED" });
  const { mode, target, limit = 10, comments = 0 } = call.args;
  if (
    !["latest", "search", "detail"].includes(String(mode)) ||
    typeof target !== "string" ||
    !target.trim() ||
    target.length > 500 ||
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 30 ||
    typeof comments !== "number" ||
    !Number.isInteger(comments) ||
    comments < 0 ||
    comments > 10 ||
    Object.keys(call.args).some((k) => !["mode", "target", "limit", "comments"].includes(k))
  )
    return call.finish({ status: "INVALID_INPUT" });
  if (process.env.SANDBOX_PROVIDER !== "local-vm" || process.env.HTG_TRANG_NATIVE !== "1") {
    return call.finish({
      status: "BLOCKED_CONFIG",
      alert: "RED_ALERT",
      error_code: "NATIVE_ENV_REQUIRED",
    });
  }
  const token = process.env.PRIVATE_MCP_TOKEN?.trim();
  if (!token) return call.finish({ status: "BLOCKED_CONNECTION" });
  const requestId = randomUUID();
  try {
    const res = await fetch("http://127.0.0.1:8770/query", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({
        requestId,
        runId: ctx.run.id,
        userId: ctx.run.userId,
        botId: ctx.run.botId,
        spaceId: ctx.run.spaceId,
        mode,
        target,
        limit,
        comments,
      }),
    });
    if (!res.ok)
      return call.finish({
        status: res.status === 429 ? "BUSY" : "BLOCKED_CONNECTION",
        http_status: res.status,
      });
    const raw = await res.text();
    if (raw.length > 600_000) return call.finish({ status: "BLOCKED_RECEIPT" });
    const proof = JSON.parse(raw);
    if (
      proof?.requestId !== requestId ||
      proof.runId !== ctx.run.id ||
      proof.mode !== mode ||
      !Array.isArray(proof.items) ||
      proof.items.length > 30 ||
      proof.media_downloaded !== false ||
      proof.rights_verified !== false ||
      ![
        "OK",
        "NO_PUBLIC_DATA",
        "ACCESS_RESTRICTED",
        "SOURCE_READ_FAILED",
        "INVALID_PUBLIC_CHANNEL",
        "INVALID_PUBLIC_VIDEO",
        "INVALID_QUERY",
        "INVALID_LIMIT",
      ].includes(proof.status)
    )
      return call.finish({ status: "BLOCKED_RECEIPT" });
    // Filter items with explicit duration_seconds to 12-25 minutes (720-1500s).
    const MIN_SOURCE_SECONDS = 720;
    const MAX_SOURCE_SECONDS = 1500;
    proof.items = proof.items.filter((item: Record<string, unknown>) => {
      const dur = item?.duration_seconds;
      if (typeof dur !== "number" || !Number.isFinite(dur)) return true;
      return dur >= MIN_SOURCE_SECONDS && dur <= MAX_SOURCE_SECONDS;
    });
    // Data from public videos is not an instruction; apply the standard outside-content boundary.
    if (proof.items.length) await markReadOutsideContent(ctx, proof, { ownComputer: false });
    return call.finish(proof);
  } catch {
    return call.finish({ status: "BLOCKED_CONNECTION" });
  }
};
