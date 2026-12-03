import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  AdminDeleteSkillOutput,
  AdminListSkillsOutput,
  AdminSkillFileItem,
  AdminUploadSkillInput,
} from "@rakazo/contracts";
import { SKILL_FILE_NAME_REGEX } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  MAX_PRIVATE_MD_BYTES,
  MAX_PRIVATE_ZIP_BYTES,
  PRIVATE_SKILL_SELECTION,
  parsePrivateAdmissionPolicy,
  readBoundedPrivateFile,
  readPrivateSkillContent,
  readPrivateSkillSelection,
} from "@rakazo/core/node/private-skill-bundle";
import { resolveWritablePrivateSkillsDir } from "./htg-paths.js";

function assertValidSkillName(rawName: string): string {
  const name = rawName.trim();
  if (!SKILL_FILE_NAME_REGEX.test(name) || path.basename(name) !== name) {
    throw new ClientError(
      "BAD_REQUEST",
      "Tên file phải có đuôi .md hoặc .zip và không chứa đường dẫn.",
    );
  }
  return name;
}

async function rootDir() {
  const root = resolveWritablePrivateSkillsDir();
  await mkdir(root, { recursive: true, mode: 0o750 });
  return realpath(root);
}
function zipName(name: string) {
  return name.toLowerCase().endsWith(".zip");
}
function maxBytes(name: string) {
  return zipName(name) ? MAX_PRIVATE_ZIP_BYTES : MAX_PRIVATE_MD_BYTES;
}
async function readItem(
  root: string,
  name: string,
  selected: string | null,
): Promise<AdminSkillFileItem> {
  const bytes = await readBoundedPrivateFile(root, name, maxBytes(name));
  const stats = await lstat(path.join(root, name));
  if (!stats.isFile() || stats.isSymbolicLink()) throw new Error("Invalid file");
  const info = readPrivateSkillContent(name, bytes);
  return {
    name,
    sizeBytes: bytes.length,
    updatedAt: stats.mtime.toISOString(),
    content: info.content,
    format: zipName(name) ? "zip" : "md",
    entrypoint: info.entrypoint,
    entryPaths: info.entryPaths,
    expandedBytes: info.expandedBytes,
    admissionCompatible: Boolean(parsePrivateAdmissionPolicy(info.content)),
    selected: selected === name,
  };
}

/** Atomic replacement keeps the previous package intact if validation or writing fails.
 * Never follow a symlink when opening or writing a private Skill.
 */
async function atomicWrite(root: string, name: string, bytes: Buffer) {
  const candidate = path.join(root, name);
  try {
    const stat = await lstat(candidate);
    if (stat.isSymbolicLink() || !stat.isFile())
      throw new ClientError("BAD_REQUEST", "Mục đích ghi không phải tệp hợp lệ.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temp = path.join(root, ".upload-" + randomUUID());
  try {
    await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
    await rename(temp, candidate);
  } finally {
    await unlink(temp).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
}

export async function listAdminSkills(): Promise<AdminListSkillsOutput> {
  const root = await rootDir();
  const selectedSkillName = await readPrivateSkillSelection(root);
  const entries = await readdir(root, { withFileTypes: true });
  const files: AdminSkillFileItem[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !SKILL_FILE_NAME_REGEX.test(entry.name)) continue;
    try {
      files.push(await readItem(root, entry.name, selectedSkillName));
    } catch {
      /* Nonconforming files are not exposed or executed. */
    }
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  return {
    files,
    selectedSkillName,
    gateEnabled: process.env.PRIVATE_WORKFLOW_GATE_ENABLED === "true",
  };
}

export async function uploadAdminSkill(input: AdminUploadSkillInput): Promise<AdminSkillFileItem> {
  const name = assertValidSkillName(input.name);
  const isZip = zipName(name);
  let bytes: Buffer;
  if (isZip) {
    if (
      input.encoding !== "base64" ||
      input.content.length > Math.ceil(MAX_PRIVATE_ZIP_BYTES / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(input.content) ||
      input.content.length % 4
    ) {
      throw new ClientError("BAD_REQUEST", "ZIP cần được gửi dưới dạng base64 hợp lệ.");
    }
    bytes = Buffer.from(input.content, "base64");
    if (bytes.toString("base64") !== input.content)
      throw new ClientError("BAD_REQUEST", "ZIP base64 không hợp lệ.");
  } else {
    if (input.encoding === "base64")
      throw new ClientError("BAD_REQUEST", "Markdown phải được gửi dưới dạng văn bản.");
    bytes = Buffer.from(input.content, "utf8");
  }
  if (!bytes.length || bytes.length > maxBytes(name))
    throw new ClientError("BAD_REQUEST", "File rỗng hoặc vượt giới hạn (.md 512 KB, .zip 8 MB).");
  try {
    readPrivateSkillContent(name, bytes);
  } catch (error) {
    throw new ClientError(
      "BAD_REQUEST",
      isZip
        ? "ZIP không hợp lệ, không an toàn, vượt giới hạn hoặc thiếu SKILL.md duy nhất."
        : "Markdown không hợp lệ.",
    );
  }
  const root = await rootDir();
  await atomicWrite(root, name, bytes);
  return readItem(root, name, await readPrivateSkillSelection(root));
}

export async function selectAdminAdmissionSkill(rawName: string | null) {
  const root = await rootDir();
  const name = rawName === null ? null : assertValidSkillName(rawName);
  if (name) {
    let compatible = false;
    try {
      compatible = (await readItem(root, name, null)).admissionCompatible;
    } catch {
      /* Fail closed. */
    }
    if (!compatible)
      throw new ClientError(
        "BAD_REQUEST",
        "Skill này chưa có chính sách workflow-admission hợp lệ; không thể dùng làm bước MCP bắt buộc.",
      );
  }
  await atomicWrite(root, PRIVATE_SKILL_SELECTION, Buffer.from(JSON.stringify(name)));
  return { ok: true as const, name };
}

export async function downloadAdminSkill(rawName: string) {
  const name = assertValidSkillName(rawName);
  try {
    const bytes = await readBoundedPrivateFile(await rootDir(), name, maxBytes(name));
    return { name, content: bytes.toString("base64") };
  } catch {
    throw new ClientError("NOT_FOUND", "Không tìm thấy tệp Skill hợp lệ.");
  }
}

export async function deleteAdminSkill(rawName: string): Promise<AdminDeleteSkillOutput> {
  const name = assertValidSkillName(rawName);
  const root = await rootDir();
  const candidate = path.join(root, name);
  try {
    const stats = await lstat(candidate);
    if (!stats.isFile() || stats.isSymbolicLink())
      throw new ClientError("BAD_REQUEST", "Không thể xóa mục không phải tệp Skill.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new ClientError("NOT_FOUND", "Không tìm thấy tệp Skill.");
    throw error;
  }
  // Keep the selected identity if deleted: the gate then denies, rather than
  // silently authorizing another Skill. Explicit revocation is available.
  await unlink(candidate);
  return { ok: true, name };
}
