import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { ClientError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { resolveHtgBridgeRoot } from "./htg-paths.js";

const YT_ACCOUNT_RE = /^yt-[0-9a-f]{16}$/;
const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const CATEGORY_RE = /^[0-9]{1,3}$/;

export interface CloneDuyChannelsOptions {
  userId: string;
  duyStateRoot?: string;
  refreshAccess?: boolean;
}

export interface CloneDuyChannelsResult {
  cloned: boolean;
  preservedExisting: boolean;
  skippedReason?: string;
  channelsCloned: number;
  accessUpdated: boolean;
  accountIds: string[];
}

export function resolveDuyStateRoot(explicitRoot?: string): string {
  const configured = explicitRoot?.trim() || process.env.DUY_STATE_ROOT?.trim();
  if (configured) return path.resolve(configured);
  return path.resolve(resolveHtgBridgeRoot(), "../../duy-youtube-publisher/state");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function statIfExists(targetPath: string) {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function assertNotSymlink(targetPath: string, label: string): Promise<void> {
  const st = await statIfExists(targetPath);
  if (st?.isSymbolicLink()) {
    throw new ClientError("CONFLICT", `Đường dẫn ${label} không được là symlink.`);
  }
}

async function readRegularJson(filePath: string): Promise<Record<string, unknown> | null> {
  const st = await statIfExists(filePath);
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
  return isPlainObject(parsed) ? parsed : null;
}

async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
  } catch (error) {
    await bestEffort("close temp duy json on failure", handle.close());
    await bestEffort("remove temp duy json on failure", unlink(tmp));
    throw error;
  }
  await handle.close();
  await chmod(tmp, 0o600);
  try {
    await rename(tmp, filePath);
  } catch (error) {
    await bestEffort("remove temp duy json after rename error", unlink(tmp));
    throw error;
  }
}

function sanitizeChannelTemplate(
  src: Record<string, unknown>,
  newId: string,
  newRev: string,
  defaultProjectId: string,
  nowIso: string,
): Record<string, unknown> {
  const rawTimes = Array.isArray(src.release_times)
    ? src.release_times.filter((t): t is string => typeof t === "string" && HHMM_RE.test(t.trim()))
    : [];
  const releaseTimes = [...new Set(rawTimes.map((t) => t.trim()))].sort();
  const rawDailyLimit =
    typeof src.daily_limit === "number" &&
    Number.isInteger(src.daily_limit) &&
    src.daily_limit >= 0 &&
    src.daily_limit <= 100
      ? src.daily_limit
      : releaseTimes.length;
  const dailyLimit = rawDailyLimit === releaseTimes.length ? rawDailyLimit : releaseTimes.length;

  const rawLabel = typeof src.label === "string" ? src.label.trim() : "";
  const rawCategory = typeof src.category_id === "string" ? src.category_id.trim() : "";
  const rawLead = src.minimum_lead_minutes;
  const minimumLeadMinutes =
    typeof rawLead === "number" && Number.isInteger(rawLead) && rawLead >= 30 ? rawLead : 300;
  const oauthProject =
    typeof src.oauth_project === "string" && src.oauth_project.trim()
      ? src.oauth_project.trim()
      : defaultProjectId;

  return {
    account_id: newId,
    config_revision: newRev,
    label: (rawLabel || "Kênh mẫu").slice(0, 80),
    privacy: "unlisted",
    daily_limit: dailyLimit,
    release_times: releaseTimes,
    made_for_kids: typeof src.made_for_kids === "boolean" ? src.made_for_kids : false,
    audience_confirmed:
      typeof src.audience_confirmed === "boolean" ? src.audience_confirmed : false,
    category_id: CATEGORY_RE.test(rawCategory) ? rawCategory : "22",
    notify_subscribers: false,
    minimum_lead_minutes: minimumLeadMinutes,
    oauth_project: oauthProject,
    oauth_kind: "web",
    oauth_scopes: [],
    enabled: false,
    channel_id: "",
    expected_channel_id: "",
    channel_title: "",
    channel_url: "",
    channel_avatar: "",
    email_hint: "",
    reauth_required: false,
    created_at: nowIso,
  };
}

/**
 * Cập nhật `duy-state/access.json` an toàn (chỉ khi tệp đã tồn tại và không phải symlink)
 * để nhân viên mới được kích hoạt có quyền truy cập `/duy-youtube/` ngay lập tức.
 */
export async function refreshDuyAccessSnapshot(options: {
  userId: string;
  duyStateRoot?: string;
}): Promise<boolean> {
  const userId = options.userId.trim();
  if (!userId || userId.length > 200) return false;

  const duyStateRoot = resolveDuyStateRoot(options.duyStateRoot);
  const accessPath = path.join(duyStateRoot, "access.json");
  const st = await statIfExists(accessPath);
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ClientError("CONFLICT", "Tệp Duy access.json không hợp lệ.");
  }

  let existingUsers: string[] = [];
  try {
    const parsed = await readRegularJson(accessPath);
    if (parsed && parsed.version === 1 && Array.isArray(parsed.users)) {
      existingUsers = parsed.users.filter(
        (u): u is string => typeof u === "string" && u.length > 0 && u.length <= 200,
      );
    }
  } catch {
    existingUsers = [];
  }

  const users = [...new Set([...existingUsers, userId])].sort();
  await atomicWriteJson(accessPath, {
    version: 1,
    issued_at: Date.now() / 1000,
    users,
  });
  return true;
}

/**
 * Nhân bản cấu hình mẫu các kênh YouTube từ `duy-state/channels/yt-*\` sang
 * `duy-state/employees/<sha256(userId)>/channels/` với toàn bộ OAuth/identity bị tước sạch.
 * Không bao giờ ghi đè danh sách kênh đã có của nhân viên.
 */
export async function cloneDuyChannels(
  options: CloneDuyChannelsOptions,
): Promise<CloneDuyChannelsResult> {
  const duyStateRoot = resolveDuyStateRoot(options.duyStateRoot);
  const rootStat = await statIfExists(duyStateRoot);
  if (!rootStat) {
    return {
      cloned: false,
      preservedExisting: false,
      skippedReason: "duy_state_unavailable",
      channelsCloned: 0,
      accessUpdated: false,
      accountIds: [],
    };
  }
  await assertNotSymlink(duyStateRoot, "DUY_STATE_ROOT");

  const userHash = createHash("sha256").update(options.userId).digest("hex");
  const employeesRoot = path.join(duyStateRoot, "employees");
  const employeeDir = path.join(employeesRoot, userHash);
  const targetChannelsDir = path.join(employeeDir, "channels");

  await assertNotSymlink(employeesRoot, "duy employees root");
  await assertNotSymlink(employeeDir, "duy employee root");
  await assertNotSymlink(targetChannelsDir, "duy employee channels root");

  const existingChannelsStat = await statIfExists(targetChannelsDir);
  let hasExistingChannels = false;
  if (existingChannelsStat) {
    if (!existingChannelsStat.isDirectory()) {
      throw new ClientError("CONFLICT", "Thư mục kênh của nhân viên không hợp lệ.");
    }
    const existingEntries = await readdir(targetChannelsDir);
    hasExistingChannels = existingEntries.some((name) => !name.startsWith("."));
  }

  let channelsCloned = 0;
  let preservedExisting = false;
  let skippedReason: string | undefined;
  const accountIds: string[] = [];

  if (hasExistingChannels) {
    preservedExisting = true;
    skippedReason = "target_channels_exist";
  } else {
    const masterChannelsDir = path.join(duyStateRoot, "channels");
    const masterChannelsStat = await statIfExists(masterChannelsDir);
    if (
      masterChannelsStat &&
      !masterChannelsStat.isSymbolicLink() &&
      masterChannelsStat.isDirectory()
    ) {
      const sharedClient = await readRegularJson(
        path.join(duyStateRoot, "service_web_client.json"),
      );
      const sharedWeb = sharedClient && isPlainObject(sharedClient.web) ? sharedClient.web : null;
      const defaultProjectId =
        sharedWeb && typeof sharedWeb.project_id === "string" ? sharedWeb.project_id : "";

      const entries = (await readdir(masterChannelsDir, { withFileTypes: true }))
        .filter((e) => YT_ACCOUNT_RE.test(e.name))
        .sort((a, b) => a.name.localeCompare(b.name));

      const templates: Record<string, unknown>[] = [];
      for (const entry of entries) {
        const srcChannelDir = path.join(masterChannelsDir, entry.name);
        const dirStat = await statIfExists(srcChannelDir);
        if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
        const cfg = await readRegularJson(path.join(srcChannelDir, "config.json"));
        if (!cfg) continue;
        templates.push(cfg);
      }

      if (templates.length > 0) {
        await mkdir(employeesRoot, { recursive: true, mode: 0o700 });
        await chmod(employeesRoot, 0o700);
        await mkdir(employeeDir, { recursive: true, mode: 0o700 });
        await chmod(employeeDir, 0o700);
        await mkdir(targetChannelsDir, { recursive: true, mode: 0o700 });
        await chmod(targetChannelsDir, 0o700);

        const usedIds = new Set<string>();
        const nowIso = new Date().toISOString();
        for (const tpl of templates) {
          let newId = `yt-${randomBytes(8).toString("hex")}`;
          while (usedIds.has(newId)) {
            newId = `yt-${randomBytes(8).toString("hex")}`;
          }
          usedIds.add(newId);
          const newRev = randomBytes(16).toString("hex");
          const sanitized = sanitizeChannelTemplate(tpl, newId, newRev, defaultProjectId, nowIso);

          const stagingChannelDir = path.join(targetChannelsDir, `.clone-${newId}-${randomUUID()}`);
          const finalChannelDir = path.join(targetChannelsDir, newId);
          try {
            await mkdir(stagingChannelDir, { mode: 0o700 });
            await chmod(stagingChannelDir, 0o700);
            await atomicWriteJson(path.join(stagingChannelDir, "config.json"), sanitized);
            if (sharedClient) {
              await atomicWriteJson(
                path.join(stagingChannelDir, "client_secrets.json"),
                sharedClient,
              );
            }
            await rename(stagingChannelDir, finalChannelDir);
            channelsCloned += 1;
            accountIds.push(newId);
          } catch (error) {
            await bestEffort(
              "cleanup staging duy channel dir",
              rm(stagingChannelDir, { recursive: true, force: true }),
            );
            throw error;
          }
        }
      } else {
        skippedReason = "no_master_channels";
      }
    } else {
      skippedReason = "master_channels_dir_unavailable";
    }
  }

  const accessUpdated = options.refreshAccess
    ? await refreshDuyAccessSnapshot({ userId: options.userId, duyStateRoot })
    : false;

  return {
    cloned: channelsCloned > 0,
    preservedExisting,
    ...(skippedReason ? { skippedReason } : {}),
    channelsCloned,
    accessUpdated,
    accountIds,
  };
}
