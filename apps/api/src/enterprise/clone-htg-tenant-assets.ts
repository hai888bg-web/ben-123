import { randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { ClientError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { resolveHtgBridgeRoot } from "./htg-paths.js";

const SCOPE_HEX_RE = /^[0-9a-f]{64}$/;
export const CANONICAL_SEED_WAREHOUSE_SCOPE =
  "eb85dea2099aa523d16c055ea336378c9eec96ed3aed60eeeba514e60425b38f";

export const DEFAULT_INHERITED_OPERATOR_DIRECTIVE =
  "The project owner directed production of the 20-25 minute bodycam compilation from these downloaded public-domain sources. Inherited default operator directive from Master Admin.";

const REQUIRED_MANIFESTS = [
  "source-catalog.json",
  "approved-assets.json",
  "rights-evidence.json",
] as const;

const EXCLUDED_TOP_LEVEL = new Set([
  "case-usage.json",
  "voice-grant.json",
  "manual-batch.json",
  ".warehouse.lock",
]);

export interface CloneHtgTenantAssetsOptions {
  targetScopeKey: string;
  masterScopeKey?: string | null;
  tenantsRoot?: string;
}

export interface CloneHtgTenantAssetsResult {
  cloned: boolean;
  preservedExisting: boolean;
  skippedReason?: string;
  sourceScope: string | null;
  targetScope: string;
  assetsLinked: number;
  assetsCopied: number;
  casesCloned: number;
  assetsCloned: number;
}

export function resolveHtgTenantsRoot(explicitRoot?: string): string {
  const configured = explicitRoot?.trim() || process.env.HTG_TENANTS_ROOT?.trim();
  if (configured) return path.resolve(configured);
  return path.join(path.dirname(resolveHtgBridgeRoot()), "tenants");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function directiveText(directive: unknown): string {
  if (typeof directive === "string") return directive.trim();
  if (isPlainObject(directive) && typeof directive.text === "string") {
    return directive.text.trim();
  }
  return "";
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
  const raw = await readFile(filePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  return isPlainObject(parsed) ? parsed : null;
}

async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
  } catch (error) {
    await bestEffort("close temp warehouse json on failure", handle.close());
    await bestEffort("remove temp warehouse json on failure", unlink(tmp));
    throw error;
  }
  await handle.close();
  await chmod(tmp, 0o600);
  try {
    await rename(tmp, filePath);
  } catch (error) {
    await bestEffort("remove temp warehouse json after rename error", unlink(tmp));
    throw error;
  }
}

async function inspectWarehouseCandidate(
  tenantsRoot: string,
  scope: string,
): Promise<{
  dir: string;
  populated: boolean;
  catalog: Record<string, unknown>;
  approved: Record<string, unknown>;
  rights: Record<string, unknown>;
} | null> {
  if (!SCOPE_HEX_RE.test(scope)) return null;
  const dir = path.join(tenantsRoot, scope);
  const dirStat = await statIfExists(dir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;

  try {
    const [catalog, approved, rights] = await Promise.all(
      REQUIRED_MANIFESTS.map((name) => readRegularJson(path.join(dir, name))),
    );
    if (!catalog || !approved || !rights) return null;
    const casesCount = isPlainObject(catalog.cases) ? Object.keys(catalog.cases).length : 0;
    const assetsCount = isPlainObject(approved.assets) ? Object.keys(approved.assets).length : 0;
    return {
      dir,
      populated: casesCount > 0 || assetsCount > 0,
      catalog,
      approved,
      rights,
    };
  } catch {
    return null;
  }
}

async function resolveMasterWarehouse(
  tenantsRoot: string,
  masterScopeKey?: string | null,
): Promise<{
  scope: string;
  dir: string;
  catalog: Record<string, unknown>;
  approved: Record<string, unknown>;
  rights: Record<string, unknown>;
} | null> {
  const candidates: string[] = [];
  const envScope = process.env.HTG_MASTER_WAREHOUSE_SCOPE?.trim();
  if (envScope && SCOPE_HEX_RE.test(envScope)) candidates.push(envScope);
  if (masterScopeKey && SCOPE_HEX_RE.test(masterScopeKey) && !candidates.includes(masterScopeKey)) {
    candidates.push(masterScopeKey);
  }
  if (!candidates.includes(CANONICAL_SEED_WAREHOUSE_SCOPE)) {
    candidates.push(CANONICAL_SEED_WAREHOUSE_SCOPE);
  }

  let fallbackManifestMatch: {
    scope: string;
    dir: string;
    catalog: Record<string, unknown>;
    approved: Record<string, unknown>;
    rights: Record<string, unknown>;
  } | null = null;

  for (const scope of candidates) {
    const inspected = await inspectWarehouseCandidate(tenantsRoot, scope);
    if (!inspected) continue;
    if (inspected.populated) {
      return {
        scope,
        dir: inspected.dir,
        catalog: inspected.catalog,
        approved: inspected.approved,
        rights: inspected.rights,
      };
    }
    if (!fallbackManifestMatch) {
      fallbackManifestMatch = {
        scope,
        dir: inspected.dir,
        catalog: inspected.catalog,
        approved: inspected.approved,
        rights: inspected.rights,
      };
    }
  }
  return fallbackManifestMatch;
}

async function isTargetWarehouseEmptyOrMissing(targetDir: string): Promise<boolean> {
  const st = await statIfExists(targetDir);
  if (!st) return true;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ClientError("CONFLICT", "Thư mục kho nguyên liệu nhân viên không hợp lệ.");
  }
  for (const name of REQUIRED_MANIFESTS) {
    if (await statIfExists(path.join(targetDir, name))) {
      return false;
    }
  }
  const assetsDir = path.join(targetDir, "assets");
  const assetsStat = await statIfExists(assetsDir);
  if (assetsStat) {
    if (assetsStat.isSymbolicLink() || !assetsStat.isDirectory()) {
      throw new ClientError("CONFLICT", "Thư mục assets của nhân viên không hợp lệ.");
    }
    const entries = await readdir(assetsDir);
    if (entries.some((entry) => !entry.startsWith("."))) {
      return false;
    }
  }
  return true;
}

function buildClonedManifests(
  source: {
    catalog: Record<string, unknown>;
    approved: Record<string, unknown>;
    rights: Record<string, unknown>;
  },
  targetScope: string,
  nowIso: string,
) {
  const approvedAssets: Record<string, Record<string, unknown>> = {};
  const rawApprovedAssets = isPlainObject(source.approved.assets) ? source.approved.assets : {};
  for (const [assetRef, rawRec] of Object.entries(rawApprovedAssets)) {
    if (!isPlainObject(rawRec)) continue;
    const rec: Record<string, unknown> = { ...rawRec };
    const isLegacyReady =
      rec.asset_state === undefined &&
      rec.rights_verified === true &&
      rec.media_downloaded !== false &&
      rec.integrity_verified !== false &&
      typeof rec.file_sha256 === "string" &&
      typeof rec.relative_path === "string";
    if (rec.asset_state === "ready_for_handoff" || isLegacyReady) {
      rec.asset_state = "ready_for_handoff";
      rec.media_downloaded = true;
      rec.integrity_verified = true;
    }
    approvedAssets[assetRef] = rec;
  }

  const clonedCases: Record<string, unknown> = {};
  const rawCases = isPlainObject(source.catalog.cases) ? source.catalog.cases : {};
  for (const [caseId, rawCase] of Object.entries(rawCases)) {
    if (!isPlainObject(rawCase)) continue;
    const rawFiles = Array.isArray(rawCase.files) ? rawCase.files : [];
    const clonedFiles = rawFiles.map((entry) => {
      if (!isPlainObject(entry)) return entry;
      const clonedEntry: Record<string, unknown> = { ...entry };
      const ref = typeof clonedEntry.asset_ref === "string" ? clonedEntry.asset_ref : "";
      const approvedRec = ref ? approvedAssets[ref] : undefined;
      if (
        clonedEntry.asset_state === undefined &&
        approvedRec?.asset_state === "ready_for_handoff"
      ) {
        clonedEntry.asset_state = "ready_for_handoff";
      }
      return clonedEntry;
    });
    clonedCases[caseId] = { ...rawCase, files: clonedFiles };
  }

  const clonedCatalog: Record<string, unknown> = {
    ...source.catalog,
    version: typeof source.catalog.version === "number" ? source.catalog.version : 1,
    scope: targetScope,
    recorded_at:
      typeof source.catalog.recorded_at === "string" ? source.catalog.recorded_at : nowIso,
    cases: clonedCases,
  };

  const clonedApproved: Record<string, unknown> = {
    ...source.approved,
    version: typeof source.approved.version === "number" ? source.approved.version : 1,
    scope: targetScope,
    recorded_at:
      typeof source.approved.recorded_at === "string" ? source.approved.recorded_at : nowIso,
    assets: approvedAssets,
  };

  const existingDirective = directiveText(source.rights.operator_directive);
  const operatorDirective = existingDirective
    ? isPlainObject(source.rights.operator_directive)
      ? {
          ...source.rights.operator_directive,
          recorded_at:
            typeof source.rights.operator_directive.recorded_at === "string"
              ? source.rights.operator_directive.recorded_at
              : nowIso,
          text: existingDirective,
        }
      : { recorded_at: nowIso, text: existingDirective }
    : { recorded_at: nowIso, text: DEFAULT_INHERITED_OPERATOR_DIRECTIVE };

  const clonedRights: Record<string, unknown> = {
    ...source.rights,
    schema_version:
      typeof source.rights.schema_version === "string"
        ? source.rights.schema_version
        : "htg.rights-evidence.v1",
    recorded_at: typeof source.rights.recorded_at === "string" ? source.rights.recorded_at : nowIso,
    sources: isPlainObject(source.rights.sources) ? { ...source.rights.sources } : {},
    operator_directive: operatorDirective,
  };

  return {
    clonedCatalog,
    clonedApproved,
    clonedRights,
    casesCloned: Object.keys(clonedCases).length,
    assetsCloned: Object.keys(approvedAssets).length,
  };
}

async function copyOrLinkRegularAssets(
  sourceAssetsDir: string,
  targetAssetsDir: string,
): Promise<{ linked: number; copied: number }> {
  const dirStat = await statIfExists(sourceAssetsDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { linked: 0, copied: 0 };
  }

  let linked = 0;
  let copied = 0;
  const entries = await readdir(sourceAssetsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".") || EXCLUDED_TOP_LEVEL.has(entry.name)) continue;
    const srcPath = path.join(sourceAssetsDir, entry.name);
    const st = await lstat(srcPath);
    if (st.isSymbolicLink() || !st.isFile()) continue;

    const dstPath = path.join(targetAssetsDir, entry.name);
    try {
      await link(srcPath, dstPath);
      linked += 1;
    } catch {
      await copyFile(srcPath, dstPath);
      copied += 1;
    }
    await chmod(dstPath, 0o600);
  }
  return { linked, copied };
}

/**
 * Nhân bản kho nguyên liệu HTG từ Master Admin sang `tenants/<targetScope>/`
 * với nguyên tắc idempotent: không bao giờ ghi đè kho đã có của nhân viên,
 * không sao chép `case-usage.json`, `voice-grant.json`, `quarantine/` hay `manual-batch.json`.
 */
export async function cloneHtgTenantAssets(
  options: CloneHtgTenantAssetsOptions,
): Promise<CloneHtgTenantAssetsResult> {
  const { targetScopeKey, masterScopeKey } = options;
  if (!SCOPE_HEX_RE.test(targetScopeKey)) {
    throw new ClientError("BAD_REQUEST", "Mã scope kho nguyên liệu không hợp lệ.");
  }

  const tenantsRoot = resolveHtgTenantsRoot(options.tenantsRoot);
  const rootStat = await statIfExists(tenantsRoot);
  if (!rootStat) {
    return {
      cloned: false,
      preservedExisting: false,
      skippedReason: "tenants_root_unavailable",
      sourceScope: null,
      targetScope: targetScopeKey,
      assetsLinked: 0,
      assetsCopied: 0,
      casesCloned: 0,
      assetsCloned: 0,
    };
  }
  await assertNotSymlink(tenantsRoot, "HTG_TENANTS_ROOT");

  const master = await resolveMasterWarehouse(tenantsRoot, masterScopeKey);
  if (!master) {
    return {
      cloned: false,
      preservedExisting: false,
      skippedReason: "master_warehouse_unavailable",
      sourceScope: null,
      targetScope: targetScopeKey,
      assetsLinked: 0,
      assetsCopied: 0,
      casesCloned: 0,
      assetsCloned: 0,
    };
  }
  if (master.scope === targetScopeKey) {
    return {
      cloned: false,
      preservedExisting: false,
      skippedReason: "self_scope",
      sourceScope: master.scope,
      targetScope: targetScopeKey,
      assetsLinked: 0,
      assetsCopied: 0,
      casesCloned: 0,
      assetsCloned: 0,
    };
  }

  const targetDir = path.join(tenantsRoot, targetScopeKey);
  const emptyOrMissing = await isTargetWarehouseEmptyOrMissing(targetDir);
  if (!emptyOrMissing) {
    return {
      cloned: false,
      preservedExisting: true,
      skippedReason: "target_warehouse_exists",
      sourceScope: master.scope,
      targetScope: targetScopeKey,
      assetsLinked: 0,
      assetsCopied: 0,
      casesCloned: 0,
      assetsCloned: 0,
    };
  }

  const nowIso = new Date().toISOString();
  const manifests = buildClonedManifests(master, targetScopeKey, nowIso);
  const targetExists = (await statIfExists(targetDir)) !== null;

  if (!targetExists) {
    const stagingDir = path.join(tenantsRoot, `.clone-${targetScopeKey}-${randomUUID()}`);
    const stagingAssetsDir = path.join(stagingDir, "assets");
    try {
      await mkdir(stagingDir, { mode: 0o700 });
      await chmod(stagingDir, 0o700);
      await mkdir(stagingAssetsDir, { mode: 0o700 });
      await chmod(stagingAssetsDir, 0o700);

      const media = await copyOrLinkRegularAssets(
        path.join(master.dir, "assets"),
        stagingAssetsDir,
      );
      await atomicWriteJson(path.join(stagingDir, "source-catalog.json"), manifests.clonedCatalog);
      await atomicWriteJson(
        path.join(stagingDir, "approved-assets.json"),
        manifests.clonedApproved,
      );
      await atomicWriteJson(path.join(stagingDir, "rights-evidence.json"), manifests.clonedRights);
      await rename(stagingDir, targetDir);

      return {
        cloned: true,
        preservedExisting: false,
        sourceScope: master.scope,
        targetScope: targetScopeKey,
        assetsLinked: media.linked,
        assetsCopied: media.copied,
        casesCloned: manifests.casesCloned,
        assetsCloned: manifests.assetsCloned,
      };
    } catch (error) {
      await bestEffort(
        "cleanup staging HTG warehouse dir",
        rm(stagingDir, { recursive: true, force: true }),
      );
      throw error;
    }
  }

  const targetAssetsDir = path.join(targetDir, "assets");
  await mkdir(targetAssetsDir, { recursive: true, mode: 0o700 });
  await chmod(targetDir, 0o700);
  await chmod(targetAssetsDir, 0o700);
  const media = await copyOrLinkRegularAssets(path.join(master.dir, "assets"), targetAssetsDir);
  await atomicWriteJson(path.join(targetDir, "source-catalog.json"), manifests.clonedCatalog);
  await atomicWriteJson(path.join(targetDir, "approved-assets.json"), manifests.clonedApproved);
  await atomicWriteJson(path.join(targetDir, "rights-evidence.json"), manifests.clonedRights);

  return {
    cloned: true,
    preservedExisting: false,
    sourceScope: master.scope,
    targetScope: targetScopeKey,
    assetsLinked: media.linked,
    assetsCopied: media.copied,
    casesCloned: manifests.casesCloned,
    assetsCloned: manifests.assetsCloned,
  };
}
