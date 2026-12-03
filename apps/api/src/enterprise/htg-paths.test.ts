import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resolveHtGroupCatalogDir,
  resolveHtgBridgeRoot,
  resolveWritablePrivateSkillsDir,
} from "./htg-paths.js";

const REPO_PRIVATE_SKILLS_DIR = path.resolve(import.meta.dirname, "../../../../private-skills");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("htg-paths", () => {
  it("prioritizes explicit root and HTG_BRIDGE_ROOT for resolveHtgBridgeRoot", () => {
    vi.stubEnv("HTG_BRIDGE_ROOT", "  /tmp/env-htg-bridge  ");
    vi.stubEnv("DATA_DIR", "/tmp/rakazo-data");

    expect(resolveHtgBridgeRoot("  ./explicit-bridge  ")).toBe(path.resolve("./explicit-bridge"));
    expect(resolveHtgBridgeRoot("   ")).toBe(path.resolve("/tmp/env-htg-bridge"));
  });

  it("falls back to DATA_DIR/htg-bridge when HTG_BRIDGE_ROOT is unset and /data/htg-bridge is absent", () => {
    vi.stubEnv("HTG_BRIDGE_ROOT", "");
    vi.stubEnv("DATA_DIR", "  ./tmp-data-dir  ");

    if (existsSync("/data/htg-bridge")) {
      expect(resolveHtgBridgeRoot()).toBe("/data/htg-bridge");
    } else {
      expect(resolveHtgBridgeRoot()).toBe(path.join(path.resolve("./tmp-data-dir"), "htg-bridge"));
    }
  });

  it("uses PRIVATE_SKILLS_DIR override for resolveHtGroupCatalogDir and resolveWritablePrivateSkillsDir", () => {
    vi.stubEnv("PRIVATE_SKILLS_DIR", "  ./custom-private-skills  ");
    vi.stubEnv("DATA_DIR", "/tmp/rakazo-data");

    const resolvedSkills = path.resolve("./custom-private-skills");
    expect(resolveHtGroupCatalogDir()).toBe(path.join(resolvedSkills, "htgroup-catalog"));
    expect(resolveWritablePrivateSkillsDir()).toBe(resolvedSkills);
  });

  it("finds the repo private-skills/htgroup-catalog when PRIVATE_SKILLS_DIR is unset", () => {
    vi.stubEnv("PRIVATE_SKILLS_DIR", "");
    vi.stubEnv("DATA_DIR", "/tmp/unused-data-dir");

    const catalogDir = resolveHtGroupCatalogDir();
    expect(existsSync(path.join(catalogDir, "manifest.json"))).toBe(true);
    expect(existsSync(path.join(catalogDir, "catalog-v2.json"))).toBe(true);
    if (!existsSync("/data/private-skills/htgroup-catalog/manifest.json")) {
      expect(catalogDir).toBe(path.join(REPO_PRIVATE_SKILLS_DIR, "htgroup-catalog"));
    }
  });

  it("falls back to DATA_DIR/private-skills then repo private-skills for resolveWritablePrivateSkillsDir", () => {
    vi.stubEnv("PRIVATE_SKILLS_DIR", "");
    vi.stubEnv("DATA_DIR", "  ./tmp-data-dir  ");

    if (existsSync("/data/private-skills")) {
      expect(resolveWritablePrivateSkillsDir()).toBe("/data/private-skills");
    } else {
      expect(resolveWritablePrivateSkillsDir()).toBe(
        path.join(path.resolve("./tmp-data-dir"), "private-skills"),
      );

      vi.stubEnv("DATA_DIR", "");
      expect(resolveWritablePrivateSkillsDir()).toBe(REPO_PRIVATE_SKILLS_DIR);
    }
  });
});
