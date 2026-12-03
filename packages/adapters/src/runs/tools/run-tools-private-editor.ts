import { PRIVATE_EDITOR_TOOL } from "./private-workflow-tool-names.js";

export { PRIVATE_EDITOR_TOOL } from "./private-workflow-tool-names.js";

import { randomUUID } from "node:crypto";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import { readPrivateEditorAssignment } from "@rakazo/core/node/private-skill-bundle";
import type { ToolHandler } from "./run-tool-gate.js";
export const privateEditorDefinition: ConnectorTool = {
  name: PRIVATE_EDITOR_TOOL,
  description:
    "Check assigned editing readiness or production submission readiness. Never report a production pass without real media and verified receipt.",
  inputSchema: {
    type: "object",
    properties: { mode: { type: "string", enum: ["check", "submit"] } },
    required: ["mode"],
    additionalProperties: false,
  },
  readOnly: true,
};
export async function privateEditorAllowed(run: {
  botId: string;
  spaceId: string;
  userId: string;
}) {
  const c = await readPrivateEditorAssignment();
  return c && c.botId === run.botId && c.spaceId === run.spaceId && c.userId === run.userId
    ? c
    : null;
}
export const privateEditor: ToolHandler = async (ctx, call) => {
  const config = await privateEditorAllowed(ctx.run);
  const mode = call.args.mode;
  if (
    !config ||
    !ctx.tools.offered.some((t) => t.name === PRIVATE_EDITOR_TOOL) ||
    !["check", "submit"].includes(String(mode)) ||
    Object.keys(call.args).length !== 1
  )
    return call.finish({ status: "DENIED" });
  const token = process.env.PRIVATE_MCP_TOKEN?.trim();
  if (!token) return call.finish({ status: "BLOCKED_CONNECTION" });
  const requestId = randomUUID();
  try {
    const res = await fetch("http://mcp-server:3200/mcp", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(55_000),
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: requestId,
        method: "tools/call",
        params: {
          name: PRIVATE_EDITOR_TOOL,
          arguments: {
            requestId,
            mode,
            runId: ctx.run.id,
            userId: ctx.run.userId,
            botId: ctx.run.botId,
            spaceId: ctx.run.spaceId,
            organizationId: config.organizationId,
          },
        },
      }),
    });
    if (!res.ok) return call.finish({ status: "BLOCKED_CONNECTION" });
    const rpc = (await res.json()) as {
      id?: string;
      error?: unknown;
      result?: {
        isError?: boolean;
        structuredContent?: {
          requestId?: string;
          runId?: string;
          mode?: string;
          status?: string;
          device?: unknown;
          tests?: unknown;
          media?: unknown;
        };
      };
    };
    const proof = rpc?.result?.structuredContent;
    if (
      rpc.id !== requestId ||
      rpc.error ||
      rpc.result?.isError ||
      proof?.requestId !== requestId ||
      proof.runId !== ctx.run.id ||
      proof.mode !== mode ||
      !proof.status ||
      ![
        "SYNTHETIC_PASS",
        "BLOCKED_BUNDLE",
        "BLOCKED_DEVICE",
        "BLOCKED_RUNTIME",
        "BLOCKED_TEST",
      ].includes(proof.status)
    )
      return call.finish({ status: "BLOCKED_RECEIPT" });
    // Only public readiness/QC fields; never return private configuration, raw errors or code.
    return call.finish({
      status: proof.status,
      device: proof.device,
      ready: false,
      ...(proof.status === "SYNTHETIC_PASS"
        ? { tests: proof.tests, media: proof.media, receipt: requestId, executed: true }
        : { executed: false }),
    });
  } catch {
    return call.finish({ status: "BLOCKED_CONNECTION" });
  }
};
