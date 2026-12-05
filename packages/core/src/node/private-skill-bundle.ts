import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { inflateRawSync } from "node:zlib";

export const PRIVATE_SKILL_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.(?:md|zip)$/i;
export const MAX_PRIVATE_MD_BYTES = 512 * 1024;
export const MAX_PRIVATE_ZIP_BYTES = 8 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 512;
export const PRIVATE_SKILL_SELECTION = ".workflow-admission.json";
export const PRIVATE_BOT_SKILL_ASSIGNMENTS = ".direct-bot-skills.json";

const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let crc = i;
  for (let j = 0; j < 8; ++j) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function invalid(): never {
  throw new Error("ZIP không hợp lệ hoặc không an toàn.");
}
function hasForbiddenPathChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x5c || code === 0x3a || code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
function safePath(name: string): string {
  const normalized = name.normalize("NFC");
  const segments = normalized.replace(/\/$/, "").split("/");
  if (
    !normalized ||
    normalized.length > 512 ||
    hasForbiddenPathChar(normalized) ||
    segments.some((s) => !s || s === "." || s === ".." || s.endsWith(".") || s.endsWith(" "))
  )
    invalid();
  return normalized;
}
export type PrivateSkillBundle = {
  entrypoint: string;
  content: string;
  entryPaths: string[];
  references: Array<{ path: string; content: string }>;
  expandedBytes: number;
};

/**
 * Inspect a bounded, normal single-disk ZIP without writing or executing entries.
 * Verify directory/local header agreement, non-overlap, CRC, path safety, actual
 * inflated size and file type. ZIP64, encryption and special files are refused.
 */
export function inspectPrivateSkillZip(bytes: Buffer): PrivateSkillBundle {
  if (bytes.length < 22 || bytes.length > MAX_PRIVATE_ZIP_BYTES) invalid();
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 65557); --at) {
    if (
      bytes.readUInt32LE(at) === 0x06054b50 &&
      at + 22 + bytes.readUInt16LE(at + 20) === bytes.length
    ) {
      end = at;
      break;
    }
  }
  if (end < 0 || bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6)) invalid();
  const count = bytes.readUInt16LE(end + 10);
  const centralSize = bytes.readUInt32LE(end + 12);
  const centralStart = bytes.readUInt32LE(end + 16);
  if (
    !count ||
    count > MAX_ENTRIES ||
    bytes.readUInt16LE(end + 8) !== count ||
    centralStart + centralSize !== end
  )
    invalid();
  let at = centralStart,
    total = 0;
  const entries = new Map<string, { name: string; directory: boolean }>();
  const files = new Map<string, Buffer>();
  const ranges: [number, number][] = [];
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  for (let i = 0; i < count; ++i) {
    if (at + 46 > end || bytes.readUInt32LE(at) !== 0x02014b50) invalid();
    const flags = bytes.readUInt16LE(at + 8),
      method = bytes.readUInt16LE(at + 10);
    const crc = bytes.readUInt32LE(at + 16),
      compressed = bytes.readUInt32LE(at + 20),
      original = bytes.readUInt32LE(at + 24);
    const nl = bytes.readUInt16LE(at + 28),
      extra = bytes.readUInt16LE(at + 30),
      comment = bytes.readUInt16LE(at + 32);
    const external = bytes.readUInt32LE(at + 38),
      local = bytes.readUInt32LE(at + 42);
    const next = at + 46 + nl + extra + comment;
    total += original;
    if (
      !nl ||
      next > end ||
      bytes.readUInt16LE(at + 34) ||
      flags & ~0x080e ||
      (method !== 0 && method !== 8) ||
      original > MAX_ENTRY_BYTES ||
      total > MAX_EXPANDED_BYTES ||
      local + 30 > centralStart
    )
      invalid();
    const rawName = bytes.subarray(at + 46, at + 46 + nl);
    const name = safePath(utf8.decode(rawName));
    const directory = name.endsWith("/");
    const modeType = (external >>> 16) & 0xf000;
    if (modeType && modeType !== (directory ? 0x4000 : 0x8000)) invalid();
    if (external & 0x10 && !directory) invalid();
    if (directory && (original || compressed > 16)) invalid();
    const key = name.replace(/\/$/, "").toLowerCase();
    if (entries.has(key)) invalid();
    entries.set(key, { name, directory });

    if (
      bytes.readUInt32LE(local) !== 0x04034b50 ||
      bytes.readUInt16LE(local + 6) !== flags ||
      bytes.readUInt16LE(local + 8) !== method ||
      bytes.readUInt16LE(local + 26) !== nl ||
      local + 30 + nl > centralStart ||
      !bytes.subarray(local + 30, local + 30 + nl).equals(rawName)
    )
      invalid();
    if (
      !(flags & 8) &&
      (bytes.readUInt32LE(local + 14) !== crc ||
        bytes.readUInt32LE(local + 18) !== compressed ||
        bytes.readUInt32LE(local + 22) !== original)
    )
      invalid();
    const start = local + 30 + nl + bytes.readUInt16LE(local + 28);
    const dataEnd = start + compressed;
    if (dataEnd > centralStart) invalid();
    let recordEnd = dataEnd;
    if (flags & 8) {
      if (dataEnd + 12 > centralStart) invalid();
      const descriptor = (offset: number) =>
        offset + 12 <= centralStart &&
        bytes.readUInt32LE(offset) === crc &&
        bytes.readUInt32LE(offset + 4) === compressed &&
        bytes.readUInt32LE(offset + 8) === original;
      if (bytes.readUInt32LE(dataEnd) === 0x08074b50 && descriptor(dataEnd + 4)) recordEnd += 16;
      else if (descriptor(dataEnd)) recordEnd += 12;
      else invalid();
    }
    ranges.push([local, recordEnd]);
    const raw = bytes.subarray(start, dataEnd);
    const data =
      method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(1, original) });
    if (data.length !== original || crc32(data) !== crc) invalid();
    if (!directory) files.set(name, data);
    at = next;
  }
  if (at !== end) invalid();
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; ++i) if (ranges[i]![0] < ranges[i - 1]![1]) invalid();
  for (const key of entries.keys()) {
    const parts = key.split("/");
    for (let i = 1; i < parts.length; ++i) {
      const parent = entries.get(parts.slice(0, i).join("/"));
      if (parent && !parent.directory) invalid();
    }
  }
  const roots = [...files.keys()].filter((name) => /^skill\.md$/i.test(name));
  const candidates = roots.length
    ? roots
    : [...files.keys()].filter(
        (name) => /^[^/]+\/skill\.md$/i.test(name) && !name.startsWith("__MACOSX/"),
      );
  if (candidates.length !== 1)
    throw new Error("ZIP phải có một SKILL.md ở gốc hoặc trong thư mục Skill chính.");
  const entrypoint = candidates[0]!;
  const source = files.get(entrypoint)!;
  if (!source.length || source.length > MAX_PRIVATE_MD_BYTES)
    throw new Error("SKILL.md rỗng hoặc vượt 512 KB.");
  return {
    entrypoint,
    content: utf8.decode(source),
    entryPaths: [...files.keys()].sort(),
    references: [...files.entries()]
      .filter(
        ([name]) =>
          name !== entrypoint &&
          (/\.(?:md|txt)$/i.test(name) ||
            /^(?:[^/]+\/)?(?:references|examples)\/.*\.(?:md|txt|json|ya?ml)$/i.test(name)),
      )
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, data]) => ({ path: name, content: utf8.decode(data) })),
    expandedBytes: total,
  };
}

export function privateSkillsRoot(): string {
  return process.env.PRIVATE_SKILLS_DIR?.trim() || "/data/private-skills";
}

/** Open without following symlinks, limit bytes even if a file changes mid-read. */
export async function readBoundedPrivateFile(
  root: string,
  name: string,
  maxBytes: number,
): Promise<Buffer> {
  if (
    name !== PRIVATE_SKILL_SELECTION &&
    name !== PRIVATE_BOT_SKILL_ASSIGNMENTS &&
    name !== ".editor-execution.json" &&
    name !== ".direct-workflows.json" &&
    name !== ".trang-research.json" &&
    !PRIVATE_SKILL_NAME.test(name)
  )
    throw new Error("Invalid private file");
  const file = await open(
    path.join(await realpath(root), name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new Error("Invalid private file");
    const buf = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < buf.length) {
      const { bytesRead } = await file.read(buf, size, buf.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > maxBytes) throw new Error("Oversize private file");
    return buf.subarray(0, size);
  } finally {
    await file.close();
  }
}

export type PrivateBotSkillScope = { userId: string; spaceId: string; botId: string };
export type PrivateBotSkillAssignment = PrivateBotSkillScope & { skillId: string; sha256: string };

/** Resolve all valid server-owned account/Space/bot Skill assignments and verify their pinned bytes. */
export async function readPrivateBotSkillAssignments(
  scope: PrivateBotSkillScope,
  root = privateSkillsRoot(),
): Promise<PrivateBotSkillAssignment[]> {
  try {
    const bytes = await readBoundedPrivateFile(root, PRIVATE_BOT_SKILL_ASSIGNMENTS, 16 * 1024);
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const record = value as Record<string, unknown>;
    if (
      Object.keys(record).some((key) => !["version", "assignments"].includes(key)) ||
      record.version !== 1 ||
      !Array.isArray(record.assignments) ||
      record.assignments.length > 32
    )
      return [];
    const matches = record.assignments.filter(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry && typeof entry === "object" && !Array.isArray(entry)) &&
        (entry as Record<string, unknown>).userId === scope.userId &&
        (entry as Record<string, unknown>).spaceId === scope.spaceId &&
        (entry as Record<string, unknown>).botId === scope.botId,
    );
    const valid: PrivateBotSkillAssignment[] = [];
    for (const match of matches) {
      if (
        Object.keys(match).some(
          (key) => !["userId", "spaceId", "botId", "skillId", "sha256"].includes(key),
        ) ||
        ["userId", "spaceId", "botId"].some(
          (key) =>
            typeof match[key] !== "string" || !match[key] || (match[key] as string).length > 256,
        ) ||
        typeof match.skillId !== "string" ||
        !PRIVATE_SKILL_NAME.test(match.skillId) ||
        !match.skillId.toLowerCase().endsWith(".zip") ||
        typeof match.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(match.sha256)
      )
        continue;
      const skillBytes = await readBoundedPrivateFile(root, match.skillId, MAX_PRIVATE_ZIP_BYTES);
      if (createHash("sha256").update(skillBytes).digest("hex") !== match.sha256) continue;
      // A matching digest is not enough: fail closed if the pinned package is no longer a valid Skill ZIP.
      readPrivateSkillContent(match.skillId, skillBytes);
      valid.push({
        userId: match.userId as string,
        spaceId: match.spaceId as string,
        botId: match.botId as string,
        skillId: match.skillId,
        sha256: match.sha256,
      });
    }
    return valid;
  } catch {
    return [];
  }
}

/** Resolve one exact server-owned account/Space/bot Skill assignment and verify its pinned bytes. */
export async function readPrivateBotSkillAssignment(
  scope: PrivateBotSkillScope,
  root = privateSkillsRoot(),
): Promise<PrivateBotSkillAssignment | null> {
  const assignments = await readPrivateBotSkillAssignments(scope, root);
  return assignments.length === 1 ? assignments[0]! : null;
}

/** Load all hash-pinned private Skills for a bot into trusted server prompt context. */
export async function readPrivateBotSkillsForRun(
  scope: PrivateBotSkillScope,
  root = privateSkillsRoot(),
): Promise<
  Array<{
    name: string;
    content: string;
    references: Array<{ path: string; content: string }>;
  }>
> {
  const assignments = await readPrivateBotSkillAssignments(scope, root);
  const loaded: Array<{
    name: string;
    content: string;
    references: Array<{ path: string; content: string }>;
  }> = [];
  for (const assignment of assignments) {
    try {
      const bytes = await readBoundedPrivateFile(root, assignment.skillId, MAX_PRIVATE_ZIP_BYTES);
      if (createHash("sha256").update(bytes).digest("hex") !== assignment.sha256) continue;
      const bundle = readPrivateSkillContent(assignment.skillId, bytes);
      loaded.push({
        name: assignment.skillId.replace(/\.zip$/i, ""),
        content: bundle.content,
        references: bundle.references,
      });
    } catch {}
  }
  return loaded;
}

/** Load a hash-pinned private Skill into trusted server prompt context, never an employee DTO. */
export async function readPrivateBotSkillForRun(
  scope: PrivateBotSkillScope,
  root = privateSkillsRoot(),
): Promise<{
  name: string;
  content: string;
  references: Array<{ path: string; content: string }>;
} | null> {
  const assignment = await readPrivateBotSkillAssignment(scope, root);
  if (!assignment) return null;
  try {
    const bytes = await readBoundedPrivateFile(root, assignment.skillId, MAX_PRIVATE_ZIP_BYTES);
    if (createHash("sha256").update(bytes).digest("hex") !== assignment.sha256) return null;
    const bundle = readPrivateSkillContent(assignment.skillId, bytes);
    return {
      name: assignment.skillId.replace(/\.zip$/i, ""),
      content: bundle.content,
      references: bundle.references,
    };
  } catch {
    return null;
  }
}

export async function readPrivateSkillSelection(
  root = privateSkillsRoot(),
): Promise<string | null> {
  try {
    const bytes = await readBoundedPrivateFile(root, PRIVATE_SKILL_SELECTION, 1024);
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (value === null) return null;
    return typeof value === "string" && PRIVATE_SKILL_NAME.test(value) ? value : null;
  } catch (error) {
    // Only a missing selection record may fall back to the deployment setting.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const name = process.env.PRIVATE_WORKFLOW_MCP_SKILL_ID?.trim();
      return name && PRIVATE_SKILL_NAME.test(name) ? name : null;
    }
    return null;
  }
}
export function readPrivateSkillContent(name: string, bytes: Buffer) {
  return name.toLowerCase().endsWith(".zip")
    ? inspectPrivateSkillZip(bytes)
    : {
        entrypoint: name,
        content: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        entryPaths: [name],
        references: [],
        expandedBytes: bytes.length,
      };
}

export type PrivateAdmissionPolicy = {
  schemaVersion: 1;
  maxRequestChars: number;
  allowedOrganizationIds?: string[];
  allowedUserIds?: string[];
  allowedBotIds?: string[];
};
/** Only this explicit declarative block has an executable admission contract. */
export function parsePrivateAdmissionPolicy(markdown: string): PrivateAdmissionPolicy | null {
  try {
    const blocks = [
      ...markdown.matchAll(
        /^\x60\x60\x60workflow-admission[ \t]*\r?\n([\s\S]*?)^\x60\x60\x60[ \t]*\r?$/gm,
      ),
    ];
    if (blocks.length !== 1) return null;
    const p: unknown = JSON.parse(blocks[0]![1]!);
    if (!p || typeof p !== "object" || Array.isArray(p)) return null;
    const r = p as Record<string, unknown>;
    const allowed = [
      "schemaVersion",
      "maxRequestChars",
      "allowedOrganizationIds",
      "allowedUserIds",
      "allowedBotIds",
    ];
    if (
      Object.keys(r).some((k) => !allowed.includes(k)) ||
      r.schemaVersion !== 1 ||
      typeof r.maxRequestChars !== "number" ||
      !Number.isInteger(r.maxRequestChars) ||
      r.maxRequestChars < 1 ||
      r.maxRequestChars > 1_000_000
    )
      return null;
    for (const key of allowed.slice(2))
      if (key in r) {
        const ids = r[key];
        if (
          !Array.isArray(ids) ||
          ids.length < 1 ||
          ids.length > 5000 ||
          ids.some((id) => typeof id !== "string" || id.length < 1 || id.length > 256)
        )
          return null;
      }
    return r as PrivateAdmissionPolicy;
  } catch {
    return null;
  }
}

/** Operator-only editor assignment, not a user-configurable integration. */
export async function readPrivateEditorAssignment(root = privateSkillsRoot()) {
  try {
    const v = JSON.parse(
      (await readBoundedPrivateFile(root, ".editor-execution.json", 4096)).toString("utf8"),
    );
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    for (const k of [
      "userId",
      "spaceId",
      "organizationId",
      "botId",
      "skillId",
      "sha256",
      "testEntry",
    ])
      if (typeof v[k] !== "string" || !v[k] || v[k].length > 256) return null;
    if (
      !PRIVATE_SKILL_NAME.test(v.skillId) ||
      !v.skillId.endsWith(".zip") ||
      !/^[a-f0-9]{64}$/.test(v.sha256) ||
      !/^[a-zA-Z0-9_-]+\/tests\/[a-zA-Z0-9_-]+\.py$/.test(v.testEntry)
    )
      return null;
    return v as {
      userId: string;
      spaceId: string;
      organizationId: string;
      botId: string;
      skillId: string;
      sha256: string;
      testEntry: string;
    };
  } catch {
    return null;
  }
}
