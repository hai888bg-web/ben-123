import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { Actor } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { resolveHtgBridgeRoot } from "../enterprise/htg-paths.js";

// The status file is produced by the existing durable HT-GROUP worker. Never infer
// video progress from a completed chat turn. Only expose counts/labels, not source data or tokens.
type DailyState = "UNKNOWN" | "READY" | "STARTING" | "RUNNING" | "BLOCKED" | "COMPLETE" | "RETRY";
type DailyRun = { status: string; createdAt: Date; updatedAt: Date; completedAt: Date | null };
export const dailyName = (name: string) =>
  name === "HT-GROUP — QUY TRÌNH HẰNG NGÀY" || name.startsWith("HT-GROUP — QUÉT YOUTUBE ");
const dailyUnknown = (reason: string) => ({
  state: "UNKNOWN" as DailyState,
  reason,
  total: 0,
  completed: 0,
  active: 0,
  blocked: 0,
});
type DailyStatus = ReturnType<typeof dailyUnknown>;
const dailyWorking = new Set([
  ..."QUEUED RESEARCHING ASSET_READY ANALYZING WAITING_EDIT_PLAN".split(" "),
  ..."RENDERING RETRY_WAIT QC READY_FOR_PUBLISH UPLOADING".split(" "),
]);
const dailyDone = new Set(["UPLOADED_UNLISTED", "PUBLISHED", "SCHEDULED_PENDING_RELEASE"]);
const dailyBlocked = (s: string) => s.startsWith("BLOCKED_") || s === "FAILED" || s === "CANCELLED";
const vietnamDay = (when: number) => new Date(when + 7 * 3600_000).toISOString().slice(0, 10);
type DailyPlan = {
  date?: string;
  status?: string;
  total_videos_per_day?: number;
  manual_phase?: string;
  slots?: {
    job_slot?: string;
    job_state?: string;
    internal_schedule_verified?: boolean;
    eligible?: boolean;
    upload_complete_by?: string;
  }[];
};
type DailyBridge = {
  worker_heartbeat?: number;
  production_enabled?: boolean;
  production_plan?: DailyPlan;
  manual_plan?: DailyPlan;
  jobs?: { mode: string; slot: string; state: string; internal_schedule_verified?: boolean }[];
};

export function dailyWorkflowView(
  snap: DailyBridge,
  last: DailyRun | null,
  running: DailyRun | null,
  now = Date.now(),
): DailyStatus {
  const beat = Number(snap.worker_heartbeat) * 1000;
  if (
    !Number.isFinite(beat) ||
    beat > now + 5000 ||
    now - beat >= 90_000 ||
    !Array.isArray(snap.jobs)
  )
    return dailyUnknown("Không xác minh được trạng thái worker. Nút tạm khóa.");
  const plan = snap.manual_plan ?? snap.production_plan;
  const day = vietnamDay(now);
  const slots =
    (snap.manual_plan || plan?.date === day) && Array.isArray(plan?.slots) ? plan.slots : [];
  const total = slots.length;
  // Scope active work to today's production slots so unrelated preview jobs or failed slots never hold Start.
  const slotSet = new Set(slots.map((s) => s.job_slot).filter((s): s is string => Boolean(s)));
  const known = new Map<string, string>();
  let active = 0;
  for (const j of snap.jobs) {
    if (j?.mode !== "production" || typeof j.slot !== "string" || typeof j.state !== "string")
      continue;
    const state = j.state === "READY_FOR_PUBLISH" && j.internal_schedule_verified === true
      ? "SCHEDULED_PENDING_RELEASE" : j.state;
    known.set(j.slot, state);
    if (slotSet.has(j.slot) && dailyWorking.has(state)) active++;
  }
  const current = slots.map((slot) => known.get(slot.job_slot ?? "") ??
    (slot.job_state === "READY_FOR_PUBLISH" && slot.internal_schedule_verified === true
      ? "SCHEDULED_PENDING_RELEASE" : slot.job_state) ?? "");
  const completed = current.filter((s) => dailyDone.has(s)).length;
  const missed = current.filter((s) => s === "MISSED").length;
  const blocked = current.filter(dailyBlocked).length;
  const pendingEligible = slots.filter(
    (slot, i) =>
      !current[i] && slot.eligible === true && Date.parse(slot.upload_complete_by ?? "") >= now,
  );
  const pick = (): [DailyState, string] => {
    if (active || current.some((s) => dailyWorking.has(s)))
      return [
        "RUNNING",
        "Worker đang xử lý video. Lịch không tạo lượt mới khi lượt thủ công chưa đủ.",
      ];
    if (total > 0 && total === completed)
      return [
        "COMPLETE",
        "Đã chuẩn bị đủ video và lịch. Không tạo trùng slot; xuất bản chỉ khi được phép.",
      ];
    if (running)
      return [
        running.status === "waiting_input" || running.status === "waiting_takeover"
          ? "BLOCKED"
          : "STARTING",
        "Sỹ đang khởi động quy trình; chưa xác nhận có job sản xuất.",
      ];
    if (plan?.status !== "READY")
      return ["BLOCKED", "Chưa đọc được kế hoạch kênh đang chọn từ Duy."];
    if (!snap.manual_plan && plan.date !== day)
      return ["UNKNOWN", "Đang đồng bộ kế hoạch ngày mới."];
    const invalid =
      typeof plan.total_videos_per_day !== "number" ||
      plan.total_videos_per_day !== total ||
      new Set(slots.map((s) => s.job_slot)).size !== total ||
      slots.some((s) => !s.job_slot);
    if (invalid) return ["UNKNOWN", "Kế hoạch ngày chưa nhất quán. Nút tạm khóa."];
    if (!total) return ["BLOCKED", "Chưa có kênh được chọn."];
    if (snap.production_enabled !== true)
      return ["BLOCKED", "Backend chưa cho phép sản xuất. Chờ xử lý điều kiện thiết lập."];
    if (pendingEligible.length === 0) {
      if (missed > 0 && blocked === 0 && completed + missed === total)
        return ["BLOCKED", "Đã lỡ khung giờ đăng của slot còn lại. Không tự động dời lịch."];
      if (blocked > 0) return ["BLOCKED", "Có job lỗi và không còn slot đủ điều kiện để chạy."];
      if (missed > 0)
        return ["BLOCKED", "Đã lỡ khung giờ đăng và không còn slot đủ điều kiện trong ngày."];
      return ["BLOCKED", "Không còn slot chưa tạo đủ thời hạn trong ngày."];
    }
    if (last && vietnamDay(last.createdAt.getTime()) === day) {
      // The previous run may have submitted a request just before returning.
      if (last.updatedAt.getTime() > beat)
        return ["STARTING", "Chờ worker xác nhận kết quả khởi động."];
      if (plan.manual_phase !== "AVAILABLE")
        return [
          "RETRY",
          "Lượt trước chưa tạo đủ job. Có thể thử lại phần còn thiếu; không báo đã chạy.",
        ];
    }
    if (
      blocked > 0 ||
      missed > 0 ||
      pendingEligible.length < slots.filter((_, i) => !current[i]).length
    )
      return ["RETRY", `Còn ${pendingEligible.length} slot đủ điều kiện có thể chạy độc lập.`];
    return [
      "READY",
      `Bấm để làm ngay ${total} video cho ngày ${plan.date}. Chỉ hoàn thành khi có lịch nội bộ được xác minh hoặc biên nhận xuất bản thật.`,
    ];
  };
  const [state, reason] = pick();
  return { state, reason, total, completed, active, blocked };
}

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
