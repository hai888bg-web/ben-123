/** Operator-owned tenant enrollment. Neither model prompts nor job payloads grant this. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { bestEffort } from "@rakazo/logging";
export const htgBridgeRoot = () => {
  const configured = process.env.HTG_BRIDGE_ROOT?.trim();
  if (configured) return path.resolve(configured);
  const dataDir = process.env.DATA_DIR?.trim();
  return dataDir ? path.join(path.resolve(dataDir), "htg-bridge") : "/data/htg-bridge";
};
/** Trusted administrator Worker transport. No public ingress and no model-facing credentials. */
export const htgRemoteBridgeEnabled = () => Boolean(process.env.HTG_BRIDGE_REMOTE_URL?.trim());
async function htgRemoteRequest(route: string, method = "GET", value?: unknown) {
  const base = process.env.HTG_BRIDGE_REMOTE_URL?.trim();
  const token = process.env.HTG_BRIDGE_REMOTE_TOKEN?.trim();
  if (!base || !token || token.length < 32) throw Error("BRIDGE_REMOTE_CONFIG_REQUIRED");
  const url = new URL(route, base.endsWith("/") ? base : base + "/");
  if (url.origin !== new URL(base).origin) throw Error("BRIDGE_REMOTE_ORIGIN");
  const response = await fetch(url, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
    headers: {
      authorization: "Bearer " + token,
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
    },
    ...(method === "POST" ? { body: JSON.stringify(value) } : {}),
  });
  if (!response.ok) {
    await bestEffort("close failed remote bridge response", response.body?.cancel());
    throw Error("BRIDGE_REMOTE_HTTP_" + response.status);
  }
  const raw = await response.text();
  if (Buffer.byteLength(raw) > 2_100_000) throw Error("BRIDGE_REMOTE_OVERSIZE");
  return JSON.parse(raw);
}
export async function htgRemoteRead(dir: string, name: string, max: number) {
  if (
    !["scopes", "status", "wakeups", "wake-receipts", "requests", "receipts", "thumbnail-inputs", "thumbnail-claims"].includes(dir) ||
    !/^[a-z0-9_-]+\.json$/i.test(name) ||
    !Number.isInteger(max) ||
    max < 1 ||
    max > 2_000_000
  )
    throw Error("INVALID_BRIDGE_PATH");
  return htgRemoteRequest("v1/read/" + dir + "/" + name + "?max=" + max);
}
export async function htgRemoteList(dir: string): Promise<string[]> {
  if (!["wakeups", "wake-receipts"].includes(dir)) throw Error("INVALID_BRIDGE_PATH");
  const result = await htgRemoteRequest("v1/list/" + dir);
  if (
    !Array.isArray(result) ||
    !result.every((x) => typeof x === "string" && /^[0-9a-f]{64}\.json$/.test(x))
  )
    throw Error("INVALID_BRIDGE_LIST");
  return result;
}
export async function htgRemoteWrite(dir: string, name: string, value: unknown) {
  if (!["requests", "wake-receipts", "thumbnail-claims"].includes(dir) || !/^[a-z0-9_-]+\.json$/i.test(name))
    throw Error("INVALID_BRIDGE_PATH");
  return htgRemoteRequest("v1/write/" + dir + "/" + name, "POST", value);
}
export const htgScopeKey = (userId: string, spaceId: string) => {
  if (
    [userId, spaceId].some((x) => typeof x !== "string" || !x || x.length > 200 || x.includes("|"))
  )
    throw Error("INVALID_SCOPE");
  return createHash("sha256")
    .update(userId + "|" + spaceId)
    .digest("hex");
};
export async function htgRead(dir: string, name: string, max = 300_000) {
  if (
    !/^[a-z0-9_-]+\.json$/i.test(name) ||
    !["scopes", "status", "wakeups", "wake-receipts", "receipts", "thumbnail-inputs", "thumbnail-claims"].includes(dir)
  )
    throw Error("INVALID_BRIDGE_PATH");
  if (htgRemoteBridgeEnabled()) return htgRemoteRead(dir, name, max);
  const f = await open(
    path.join(htgBridgeRoot(), dir, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = await f.stat();
    if (!st.isFile() || st.size > max || (st.mode & 0o077) !== 0)
      throw Error("INVALID_PRIVATE_BRIDGE_FILE");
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
export type HtgNativeScope = {
  version: 1;
  userId: string;
  spaceId: string;
  bots: Record<string, string>;
  wakeups?: {
    enabled: boolean;
    after: number;
    previewRoutineId?: string;
    productionRoutineId: string;
  };
};
export async function getHtgNativeScope(key: string): Promise<HtgNativeScope> {
  if (!/^[0-9a-f]{64}$/.test(key)) throw Error("INVALID_SCOPE_KEY");
  const s = await htgRead("scopes", key + ".json", 8192);
  if (
    s?.version !== 1 ||
    htgScopeKey(s.userId, s.spaceId) !== key ||
    !s.bots ||
    Object.keys(s.bots).length !== 4 ||
    !["Sỹ", "Trang", "Huy", "Duy"].every((r) => Object.values(s.bots).includes(r))
  )
    throw Error("INVALID_SCOPE_REGISTRY");
  return s;
}
export async function htgEnrolledRoutine(
  run: {
    userId: string;
    spaceId: string;
    botId: string;
    routineId?: string | null;
    trigger: string;
  },
  routine: { userId: string; spaceId: string; botId: string; id: string },
) {
  try {
    if (
      run.trigger !== "routine" ||
      run.routineId !== routine.id ||
      run.userId !== routine.userId ||
      run.spaceId !== routine.spaceId ||
      run.botId !== routine.botId
    )
      return false;
    const s = await getHtgNativeScope(htgScopeKey(run.userId, run.spaceId));
    const enrolledIds = [s.wakeups?.previewRoutineId, s.wakeups?.productionRoutineId].filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    );
    return (
      s.wakeups?.enabled === true && s.bots[run.botId] === "Sỹ" && enrolledIds.includes(routine.id)
    );
  } catch {
    return false;
  }
}
