import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import {
  htgRemoteBridgeEnabled,
  htgRemoteRead,
  htgRemoteWrite,
} from "../../routines/htg-native-scope.js";
import { PRIVATE_HTG_STATUS_TOOL, PRIVATE_HTG_SUBMIT_TOOL } from "./private-workflow-tool-names.js";

export { PRIVATE_HTG_STATUS_TOOL, PRIVATE_HTG_SUBMIT_TOOL } from "./private-workflow-tool-names.js";
export {
  narrationVoiceToolsForBot,
  roleSpecificBuiltinToolsForBot,
} from "./run-tools-narration-voice.js";

import type { ToolHandler } from "./run-tool-gate.js";

const bridgeRoot = () => {
  const configured = process.env.HTG_BRIDGE_ROOT?.trim();
  if (configured) return path.resolve(configured);
  const dataDir = process.env.DATA_DIR?.trim();
  return path.join(dataDir ? path.resolve(dataDir) : "/data", "htg-bridge");
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const JOB = /^htg-[0-9a-f]{32}$/;
const ROLES = ["Sỹ", "Trang", "Huy", "Duy"];
const ACTIONS: Record<string, string[]> = {
  Sỹ: ["preview", "analysis", "start", "retry", "reject"],
  Trang: ["warehouse", "package", "thumbnail"],
  Huy: ["plan", "analysis"],
  Duy: [],
};
type Scope = { botId: string; spaceId: string; userId: string };
function scopeKey(run: Scope) {
  if (
    [run.userId, run.spaceId].some(
      (x) => typeof x !== "string" || !x || x.length > 200 || x.includes("|"),
    )
  ) {
    throw Error("INVALID_SCOPE");
  }
  return createHash("sha256")
    .update(run.userId + "|" + run.spaceId)
    .digest("hex");
}
async function safeRead(dir: string, name: string, max = 2_000_000) {
  if (htgRemoteBridgeEnabled()) return htgRemoteRead(dir, name, max);
  const f = await open(
    path.join(bridgeRoot(), dir, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = await f.stat();
    if (!st.isFile() || st.size > max) throw Error("INVALID_BRIDGE_FILE");
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    while (n < buf.length) {
      const r = await f.read(buf, n, buf.length - n, n);
      if (!r.bytesRead) break;
      n += r.bytesRead;
    }
    if (n > max) throw Error("OVERSIZE");
    return JSON.parse(buf.subarray(0, n).toString("utf8"));
  } finally {
    await f.close();
  }
}
export async function privateHtgRole(run: Scope): Promise<string | null> {
  try {
    const s = await safeRead("scopes", scopeKey(run) + ".json", 4096);
    const role = s.bots?.[run.botId];
    return s.version === 1 &&
      s.userId === run.userId &&
      s.spaceId === run.spaceId &&
      ROLES.includes(role)
      ? role
      : null;
  } catch {
    return null;
  }
}
export const privateHtgStatusDefinition: ConnectorTool = {
  name: PRIVATE_HTG_STATUS_TOOL,
  description:
    "Read actual durable state of the private HT-Group workflow, server heartbeat, runtime blockers, on-request job history, production_evidence (measured duration and target distinct from technical QC), and previously submitted request receipt. Only active jobs may receive assignments; never infer publication from an internal schedule. Not chat or simulated success.",
  inputSchema: {
    type: "object",
    properties: {
      request_id: {
        type: "string",
        description: "Optional request ID issued by htg_job_submit",
      },
      history_job_id: { type: "string", description: "Only when the user explicitly asks about a job's historical errors; never retrieve automatically." },
    },
    additionalProperties: false,
  },
  readOnly: true,
};
export const privateHtgSubmitDefinition: ConnectorTool = {
  name: PRIVATE_HTG_SUBMIT_TOOL,
  description:
    'Submit an internal HT-Group workflow request only: Sỹ start/retry a preview/allowed production slot or job, preview/current job or analysis; Trang warehouse or package; Huy analysis or edit plan. Trang only: thumbnail with job_id and no payload sends the verified post-render frame through the existing configured image API used by Trang, with the same connection/model selection as generate_image. Sỹ only: reject an idle pre-render job (no deletion) with payload_json {"expected_job_revision":integer,"reason_code":"REVISION_MISMATCH|MISSING_EVIDENCE|INVALID_PACKAGE|OPERATOR_HOLD"}; REVISION_MISMATCH requires an actual bound package with fewer than 2 or more than 5 originals; no package or 2–5 originals cannot be held for this reason. Check receipt; JOB_REJECTED is held until explicit retry. Does not approve rights, render video, publish or bypass QC. Read the receipt using htg_job_status; pending is not success. Package payload_json from the source_catalog: {"case_id","titles":[five distinct titles],"selected_title","description","tags","hashtags","category","opener":{"file_index","anchor_seconds","hook_rationale","event_promise"},"thumbnail":{"headline","subheadline"}}. Plan payload_json from the analysis receipt: {"sources":[{"source_id","keep":[[start,end],...],"commentary","evidence_refs":["transcript:<source_id>@<line index>"]}],"outro_card":{duration,title,subtitle,footer,bullets:[{heading,detail}]}}.',
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["start", "retry", "preview", "warehouse", "package", "plan", "analysis", "reject", "thumbnail"],
      },
      job_id: { type: "string" },
      payload_json: {
        type: "string",
        description:
          'JSON object: for retry pass job_id (or action start with job_id and {"retry":true}); for start use mode preview or production; in preview mode pass "video_key", "case_id", or "slot" for an independent job_id per video (reused on retry; pass "retry":true to reopen a BLOCKED_* job) or "count" (1..20) for multiple independent jobs; in production mode pass a verified "slot" or {"mode":"production","daily":true,"retry":true} to reserve/retry eligible selected-channel slots; for warehouse (Trang) pass {"op":"register_research"|"verify_rights"|"ingest_media"|"verify_integrity"|"list_warehouse",...}; for package or plan use artifact contract. No file paths. Max 250000 bytes.',
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
  readOnly: false,
};
export const privateHtgStatus: ToolHandler = async (ctx, call) => {
  const role = await privateHtgRole(ctx.run);
  if (!role || !ctx.tools.offered.some((t) => t.name === PRIVATE_HTG_STATUS_TOOL)) {
    return call.finish({ status: "DENIED" });
  }
  const id = call.args.request_id;
  const historyId = call.args.history_job_id;
  if (
    Object.keys(call.args).some((k) => !["request_id","history_job_id"].includes(k)) ||
    (historyId !== undefined && (typeof historyId !== "string" || !JOB.test(historyId) || id !== undefined)) ||
    (id !== undefined && (typeof id !== "string" || !UUID.test(id)))
  ) {
    return call.finish({ status: "INVALID_INPUT" });
  }
  try {
    const scope = scopeKey(ctx.run);
    const snap = await safeRead("status", scope + ".json", 512_000);
    const age = Math.max(0, Date.now() / 1000 - Number(snap.worker_heartbeat));
    const { worker_online: _wo, heartbeat_age_seconds: _ha, archived_jobs: _archives, job_history: history, ...restSnap } = snap;
    if (historyId !== undefined) {
      if (ctx.run.trigger !== "user" && ctx.run.trigger !== "follow_up") return call.finish({ status: "DENIED" });
      return call.finish({ status: "VERIFIED_JOB_HISTORY", job_id: historyId,
        history: Array.isArray(history) ? history.filter(item => item?.job_id === historyId) : [] });
    }
    const state = {
      worker_online: Number.isFinite(age) && age < 90,
      heartbeat_age_seconds: Math.round(age),
      ...restSnap,
    };
    // Specialist turns need job evidence, not a repeated warehouse catalog.
    // Sỹ and Trang retain the complete catalog on explicit status reads.
    const { source_catalog: _catalog, ...compactState } = state;
    if (id === undefined) {
      return call.finish({
        status: "VERIFIED_STATUS",
        role,
        ...(role === "Huy" || role === "Duy" ? compactState : state),
      });
    }
    const req = await safeRead("requests", id + ".json", 300_000);
    if (req.userId !== ctx.run.userId || req.spaceId !== ctx.run.spaceId) {
      return call.finish({ status: "DENIED" });
    }
    if (req.botId !== ctx.run.botId) {
      const scopeReg = await safeRead("scopes", scope + ".json", 4096);
      const reqBotRole = typeof req.botId === "string" ? scopeReg?.bots?.[req.botId] : undefined;
      const validCrossBot =
        scopeReg?.version === 1 &&
        scopeReg.userId === ctx.run.userId &&
        scopeReg.spaceId === ctx.run.spaceId &&
        typeof reqBotRole === "string" &&
        ROLES.includes(reqBotRole) &&
        (role === "Sỹ" || (role === "Huy" && req.action === "analysis"));
      if (!validCrossBot) {
        return call.finish({ status: "DENIED" });
      }
    }
    try {
      return call.finish({
        status: "VERIFIED_RECEIPT",
        role,
        receipt: await safeRead("receipts", id + ".json"),
        ...compactState,
      });
    } catch {
      return call.finish({
        status: "RECEIVED_PENDING_VERIFICATION",
        role,
        request_id: id,
        ...compactState,
      });
    }
  } catch {
    return call.finish({ status: "BLOCKED_BRIDGE" });
  }
};
export const privateHtgSubmit: ToolHandler = async (ctx, call) => {
  const role = await privateHtgRole(ctx.run);
  if (!role || !ctx.tools.offered.some((t) => t.name === PRIVATE_HTG_SUBMIT_TOOL)) {
    return call.finish({ status: "DENIED" });
  }
  const { action, job_id, payload_json } = call.args;
  if (
    typeof action !== "string" ||
    !ACTIONS[role]?.includes(action) ||
    Object.keys(call.args).some((k) => !["action", "job_id", "payload_json"].includes(k))
  ) {
    return call.finish({ status: "INVALID_INPUT" });
  }
  if (action === "preview") {
    if (job_id !== undefined) return call.finish({ status: "INVALID_INPUT" });
  } else if (action === "warehouse") {
    if (job_id !== undefined && (typeof job_id !== "string" || !JOB.test(job_id))) {
      return call.finish({ status: "INVALID_JOB" });
    }
  } else if (action === "start") {
    if (job_id !== undefined && (typeof job_id !== "string" || !JOB.test(job_id))) {
      return call.finish({ status: "INVALID_JOB" });
    }
  } else if (typeof job_id !== "string" || !JOB.test(job_id)) {
    return call.finish({ status: "INVALID_JOB" });
  }
  if (action === "thumbnail") {
    if (role !== "Trang" || typeof job_id !== "string" || payload_json !== undefined)
      return call.finish({ status: "INVALID_INPUT" });
    try {
      const { createHtgThumbnail } = await import("./htg-thumbnail.js");
      return call.finish(await createHtgThumbnail(ctx,job_id));
    } catch { return call.finish({status:"THUMBNAIL_UNAVAILABLE"}); }
  }
  let payload: unknown;
  if (action === "package" || action === "plan" || action === "start" || action === "warehouse" || action === "reject") {
    if (typeof payload_json !== "string" || Buffer.byteLength(payload_json) > 250_000) {
      return call.finish({ status: "INVALID_PAYLOAD" });
    }
    try {
      payload = JSON.parse(payload_json);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw Error();
    } catch {
      return call.finish({ status: "INVALID_PAYLOAD" });
    }
    if (
      action === "start" &&
      job_id !== undefined &&
      (payload as { retry?: unknown }).retry !== true
    ) {
      return call.finish({ status: "INVALID_INPUT" });
    }
  } else if (action === "retry" || action === "analysis") {
    if (payload_json !== undefined) {
      if (typeof payload_json !== "string" || Buffer.byteLength(payload_json) > 250_000) {
        return call.finish({ status: "INVALID_PAYLOAD" });
      }
      try {
        payload = JSON.parse(payload_json);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw Error();
      } catch {
        return call.finish({ status: "INVALID_PAYLOAD" });
      }
    }
  } else if (payload_json !== undefined) {
    return call.finish({ status: "INVALID_INPUT" });
  }
  const id = randomUUID();
  const requestsDir = path.join(bridgeRoot(), "requests");
  const tmp = path.join(requestsDir, "." + id + ".tmp");
  const target = path.join(requestsDir, id + ".json");
  try {
    if (htgRemoteBridgeEnabled()) {
      await htgRemoteWrite("requests", id + ".json", {
        request_id: id,
        action,
        job_id,
        payload,
        botId: ctx.run.botId,
        spaceId: ctx.run.spaceId,
        userId: ctx.run.userId,
        runId: ctx.run.id,
      });
      return call.finish({ status: "RECEIVED_PENDING_VERIFICATION", request_id: id });
    }
    await mkdir(requestsDir, { recursive: true, mode: 0o700 });
    const f = await open(tmp, "wx", 0o600);
    try {
      await f.writeFile(
        JSON.stringify({
          request_id: id,
          action,
          job_id,
          payload,
          botId: ctx.run.botId,
          spaceId: ctx.run.spaceId,
          userId: ctx.run.userId,
          runId: ctx.run.id,
        }),
      );
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(tmp, target);
    return call.finish({ status: "RECEIVED_PENDING_VERIFICATION", request_id: id });
  } catch {
    await bestEffort("remove htg request temp file", unlink(tmp));
    return call.finish({ status: "BLOCKED_BRIDGE" });
  }
};
