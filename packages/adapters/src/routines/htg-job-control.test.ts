import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelHtgJob, listHtgJobs } from "./htg-job-control.js";

let root: string | undefined;
afterEach(async () => { vi.unstubAllEnvs(); if (root) await rm(root, { recursive: true, force: true }); root = undefined; });
describe("job board scope", () => {
  it("lists only authenticated scope and rejects stale cancellation before creating a request", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "htg-control-"));
    vi.stubEnv("HTG_BRIDGE_ROOT", root);
    vi.stubEnv("HTG_BRIDGE_REMOTE_URL", "");
    const actor = { userId: "fixture-user", spaceId: "fixture-space" };
    const scope = createHash("sha256").update(actor.userId + "|" + actor.spaceId).digest("hex");
    for (const dir of ["scopes", "status"]) await mkdir(path.join(root, dir), { mode: 0o700 });
    await writeFile(path.join(root, "scopes", scope + ".json"), JSON.stringify({ version: 1, ...actor, bots: { a: "Sỹ", b: "Trang", c: "Huy", d: "Duy" } }), { mode: 0o600 });
    const jobId = "htg-" + "a".repeat(32);
    await writeFile(path.join(root, "status", scope + ".json"), JSON.stringify({ worker_heartbeat: Date.now()/1000, jobs: [{ id: jobId, state: "BLOCKED_TIMEOUT", slot: "fixture", job_revision: 5, updated: Date.now()/1000, cancel_allowed: true }], job_history: [] }), { mode: 0o600 });
    expect((await listHtgJobs(actor)).jobs).toHaveLength(1);
    expect((await listHtgJobs({ ...actor, spaceId: "foreign" })).jobs).toEqual([]);
    await expect(cancelHtgJob(actor, { jobId, expectedRevision: 4 })).rejects.toThrow("Job changed");
    await expect(cancelHtgJob({ ...actor, spaceId: "foreign" }, { jobId, expectedRevision: 5 })).rejects.toThrow("Job scope not enrolled");
  });
});
