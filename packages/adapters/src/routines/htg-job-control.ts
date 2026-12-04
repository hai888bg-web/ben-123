import { randomUUID } from "node:crypto";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { ClientError, pollUntil } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import * as z from "zod";
import { getHtgNativeScope, htgBridgeRoot, htgRead, htgRemoteBridgeEnabled, htgRemoteWrite, htgScopeKey } from "./htg-native-scope.js";

const jobId = z.string().regex(/^htg-[a-f0-9]{32}$/);
const row = z.object({
  id: jobId, state: z.string(), slot: z.string(), job_revision: z.number().int().positive(),
  reason: z.string().nullable().optional(), updated: z.number(),
  cancel_allowed: z.boolean().optional(), cancel_blocker: z.string().nullable().optional(),
});
const history = z.object({
  job_id: jobId, previous_state: z.string().nullable(), state: z.string(),
  reason: z.string().nullable(), recorded_at: z.number(), event_seq: z.number().int(),
});
const snapshot = z.object({
  worker_heartbeat: z.number(), jobs: z.array(row), job_history: z.array(history).optional(),
});
type Actor = { userId: string; spaceId: string };

export async function listHtgJobs(actor: Actor) {
  const scope = htgScopeKey(actor.userId, actor.spaceId);
  try {
    const enrolled = await getHtgNativeScope(scope);
    if (enrolled.userId !== actor.userId || enrolled.spaceId !== actor.spaceId) throw Error("DENIED");
    const data = snapshot.parse(await htgRead("status", scope + ".json", 512_000));
    const online = Date.now()/1000 - data.worker_heartbeat < 90;
    return { available: true, workerOnline: online, jobs: data.jobs, history: data.job_history ?? [] };
  } catch {
    return { available: false, workerOnline: false, jobs: [], history: [] };
  }
}

export async function cancelHtgJob(actor: Actor, input: { jobId: string; expectedRevision: number }) {
  const scope = htgScopeKey(actor.userId, actor.spaceId);
  let enrolled;
  try { enrolled = await getHtgNativeScope(scope); }
  catch { throw new ClientError("FORBIDDEN", "Job scope not enrolled"); }
  if (!enrolled || enrolled.userId !== actor.userId || enrolled.spaceId !== actor.spaceId)
    throw new ClientError("FORBIDDEN", "Job scope not enrolled");
  const status = await listHtgJobs(actor);
  const item = status.jobs.find(j => j.id === input.jobId);
  if (!status.workerOnline) throw new ClientError("CONFLICT", "Worker offline");
  if (!item || item.job_revision !== input.expectedRevision) throw new ClientError("CONFLICT", "Job changed; refresh.");
  if (!item.cancel_allowed) throw new ClientError("CONFLICT", item.cancel_blocker ?? "Job cannot be cancelled");
  const coordinator = Object.entries(enrolled.bots).find(([, role]) => role === "Sỹ")?.[0];
  if (!coordinator) throw new ClientError("FORBIDDEN", "Coordinator unavailable");
  const id = randomUUID();
  const request = {
    request_id: id, userId: actor.userId, spaceId: actor.spaceId, botId: coordinator,
    action: "cancel", operator: true, requested_at: Date.now()/1000,
    job_id: input.jobId, payload: { expected_job_revision: input.expectedRevision },
  };
  if (htgRemoteBridgeEnabled()) await htgRemoteWrite("requests", id + ".json", request);
  else {
    const dir = path.join(htgBridgeRoot(), "requests");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, "." + id + ".tmp");
    const f = await open(tmp, "wx", 0o600);
    try {
      try { await f.writeFile(JSON.stringify(request)); await f.sync(); } finally { await f.close(); }
      await rename(tmp, path.join(dir, id + ".json"));
    } catch (error) {
      await bestEffort("remove job cancel temp file", unlink(tmp));
      throw error;
    }
  }
  const receiptSchema = z.object({ request_id: z.literal(id), result: z.object({ status: z.string() }) });
  return pollUntil(async () => {
    try {
      const reply = receiptSchema.parse(await htgRead("receipts", id + ".json"));
      return { status: reply.result.status, requestId: id };
    } catch { return null; }
  }, { intervalMs: 1000, timeoutMs: 12_000, onTimeout: () => ({ status: "REQUESTED", requestId: id }) });
}
