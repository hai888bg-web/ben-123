import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { DailyBridge, DailyState, DailyStatus } from "@rakazo/adapters";
import { dailyWorkflowView } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, isHtgDailyRoutineName } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { resolveHtgBridgeRoot } from "../enterprise/htg-paths.js";

export { dailyWorkflowView };

// The status file is produced by the existing durable HT-GROUP worker. Never infer
// video progress from a completed chat turn. Only expose counts/labels, not source data or tokens.
export const dailyName = isHtgDailyRoutineName;
const dailyUnknown = (reason: string): DailyStatus => ({
  state: "UNKNOWN" as DailyState,
  reason,
  total: 0,
  completed: 0,
  active: 0,
  blocked: 0,
});

const htgRemoteBridgeEnabled = () => Boolean(process.env.HTG_BRIDGE_REMOTE_URL?.trim());

async function htgRemoteBridgeRequest(route: string, method = "GET", value?: unknown) {
  const base = process.env.HTG_BRIDGE_REMOTE_URL?.trim();
  const token = process.env.HTG_BRIDGE_REMOTE_TOKEN?.trim();
  if (!base || !token || token.length < 32) throw Error("BRIDGE_REMOTE_CONFIG_REQUIRED");
  const url = new URL(route, base.endsWith("/") ? base : `${base}/`);
  if (url.origin !== new URL(base).origin) throw Error("BRIDGE_REMOTE_ORIGIN");
  const body = method === "POST" ? JSON.stringify(value) : undefined;
  const headers = {
    authorization: `Bearer ${token}`,
    ...(body ? { "content-type": "application/json" } : {}),
  };
  const response = await fetch(url, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
    headers,
    body,
  });
  if (!response.ok) {
    if (response.body) await bestEffort("cancel bridge response body", response.body.cancel());
    throw Error(`BRIDGE_REMOTE_HTTP_${response.status}`);
  }
  const raw = await response.text();
  if (Buffer.byteLength(raw) > 2_100_000) throw Error("BRIDGE_REMOTE_OVERSIZE");
  return JSON.parse(raw);
}

export async function queueDailyManualStart(runId: string, actor: Actor, botId: string) {
  const h = createHash("sha256").update(`htg-manual-start:${runId}`).digest("hex");
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  const payload = {
    request_id: id,
    action: "start",
    payload: { mode: "production", daily: true, manual: true },
    botId,
    spaceId: actor.spaceId,
    userId: actor.userId,
    runId,
  };
  if (htgRemoteBridgeEnabled()) {
    await htgRemoteBridgeRequest(`v1/write/requests/${id}.json`, "POST", payload);
    return id;
  }
  const dir = path.join(resolveHtgBridgeRoot(), "requests");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${id}.${process.pid}.${Date.now()}.tmp`);
  try {
    const f = await open(tmp, "wx", 0o600);
    try {
      await f.writeFile(JSON.stringify(payload));
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(tmp, path.join(dir, `${id}.json`));
  } catch (e) {
    await bestEffort("remove manual start temp file", unlink(tmp));
    throw e;
  }
  return id;
}

async function dailyBridgeRead(dir: string, name: string, max: number) {
  const dirOk = dir === "scopes" || dir === "status";
  if (
    !dirOk ||
    !/^[a-z0-9_-]+\.json$/i.test(name) ||
    !Number.isInteger(max) ||
    max < 1 ||
    max > 2_000_000
  )
    throw Error("INVALID_BRIDGE_PATH");
  if (htgRemoteBridgeEnabled()) return htgRemoteBridgeRequest(`v1/read/${dir}/${name}?max=${max}`);
  const file = await open(
    path.join(resolveHtgBridgeRoot(), dir, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > max) throw Error("INVALID_BRIDGE_FILE");
    const buffer = Buffer.alloc(max + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > max) throw Error("INVALID_BRIDGE_FILE");
    return JSON.parse(buffer.subarray(0, offset).toString("utf8"));
  } finally {
    await file.close();
  }
}

export async function readDailyWorkflowStatus(
  db: Pick<PrismaClient, "run">,
  actor: Actor,
  routine: { id: string; userId: string; spaceId: string; botId: string; name: string },
): Promise<DailyStatus> {
  if (
    routine.userId !== actor.userId ||
    routine.spaceId !== actor.spaceId ||
    !dailyName(routine.name)
  )
    throw new IsolationError();
  const scope = createHash("sha256").update(`${actor.userId}|${actor.spaceId}`).digest("hex");
  let snap: DailyBridge;
  try {
    const grant = await dailyBridgeRead("scopes", `${scope}.json`, 4096);
    if (
      grant.version !== 1 ||
      grant.userId !== actor.userId ||
      grant.spaceId !== actor.spaceId ||
      grant.bots?.[routine.botId] !== "Sỹ"
    )
      throw Error("SCOPE_DENIED");
    snap = await dailyBridgeRead("status", `${scope}.json`, 512_000);
  } catch {
    return dailyUnknown("Chưa xác minh được scope và trạng thái worker. Nút tạm khóa.");
  }
  const where = { routineId: routine.id, userId: actor.userId, spaceId: actor.spaceId };
  const select = { status: true, createdAt: true, updatedAt: true, completedAt: true } as const;
  const [last, running] = await Promise.all([
    db.run.findFirst({ where, select, orderBy: { createdAt: "desc" } }),
    db.run.findFirst({
      where: { ...where, status: { in: [...ACTIVE_RUN_STATUSES] } },
      select,
      orderBy: { createdAt: "desc" },
    }),
  ]);
  return dailyWorkflowView(snap, last, running);
}
