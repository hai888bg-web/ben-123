import { existsSync } from "node:fs";
import path from "node:path";

const DOCKER_HTG_BRIDGE_ROOT = "/data/htg-bridge";
const DOCKER_PRIVATE_SKILLS_DIR = "/data/private-skills";
const HTGROUP_CATALOG_DIR = "htgroup-catalog";

/**
 * Resolves the HT-Group bridge root directory.
 * Preserves Docker paths when explicitly configured or present on disk,
 * falling back to `$DATA_DIR/htg-bridge` for standalone/desktop Node mode.
 */
export function resolveHtgBridgeRoot(explicitRoot?: string): string {
  const explicit = explicitRoot?.trim();
  if (explicit) return path.resolve(explicit);

  const envRoot = process.env.HTG_BRIDGE_ROOT?.trim();
  if (envRoot) return path.resolve(envRoot);

  if (existsSync(DOCKER_HTG_BRIDGE_ROOT)) return DOCKER_HTG_BRIDGE_ROOT;

  const dataDir = process.env.DATA_DIR?.trim();
  if (dataDir) return path.join(path.resolve(dataDir), "htg-bridge");

  return DOCKER_HTG_BRIDGE_ROOT;
}

/**
 * Resolves the `htgroup-catalog` directory containing `manifest.json` and `catalog-v2.json`.
 */
export function resolveHtGroupCatalogDir(): string {
  const configured = process.env.PRIVATE_SKILLS_DIR?.trim();
  if (configured) return path.join(path.resolve(configured), HTGROUP_CATALOG_DIR);

  const candidates = [
    DOCKER_PRIVATE_SKILLS_DIR,
    path.join(process.cwd(), "private-skills"),
    path.resolve(import.meta.dirname, "../../../private-skills"),
    path.resolve(import.meta.dirname, "../../../../private-skills"),
  ];

  for (const candidate of candidates) {
    const catalogDir = path.join(candidate, HTGROUP_CATALOG_DIR);
    if (existsSync(path.join(catalogDir, "manifest.json"))) {
      return catalogDir;
    }
  }

  return path.join(DOCKER_PRIVATE_SKILLS_DIR, HTGROUP_CATALOG_DIR);
}

/**
 * Resolves the writable private skills directory for admin skill uploads and management.
 */
export function resolveWritablePrivateSkillsDir(): string {
  const configured = process.env.PRIVATE_SKILLS_DIR?.trim();
  if (configured) return path.resolve(configured);

  if (existsSync(DOCKER_PRIVATE_SKILLS_DIR)) return DOCKER_PRIVATE_SKILLS_DIR;

  const dataDir = process.env.DATA_DIR?.trim();
  if (dataDir) return path.join(path.resolve(dataDir), "private-skills");

  const bundled = path.resolve(import.meta.dirname, "../../../private-skills");
  if (existsSync(bundled)) return bundled;

  return path.resolve(import.meta.dirname, "../../../../private-skills");
}
