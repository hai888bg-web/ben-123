import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PRIVATE_HTG_STATUS_TOOL,
  PRIVATE_HTG_SUBMIT_TOOL,
  privateHtgRole,
  privateHtgStatus,
  privateHtgSubmit,
  privateHtgSubmitDefinition,
} from "./run-tools-private-htg.js";

let tempRoot: string | null = null;

afterEach(async () => {
  vi.unstubAllEnvs();
  if (tempRoot) {
    await rm(tempRoot, { recursive: true, force: true });
    tempRoot = null;
  }
});

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function makeCall(name: string, args: Record<string, unknown>) {
  return {
    name,
    args,
    finish: vi.fn(async (result: unknown) => result),
  };
}

function makeCtx(run: { userId: string; spaceId: string; botId: string; id?: string }) {
  return {
    run: { id: run.id ?? "run-1", ...run },
    tools: {
      offered: [{ name: PRIVATE_HTG_STATUS_TOOL }, { name: PRIVATE_HTG_SUBMIT_TOOL }],
    },
  };
}

async function setupBridge() {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "htg-tools-"));
  vi.stubEnv("HTG_BRIDGE_ROOT", tempRoot);
  for (const dir of ["scopes", "status", "requests", "receipts"]) {
    await mkdir(path.join(tempRoot, dir), { recursive: true, mode: 0o700 });
  }
  const userId = "user-a";
  const spaceId = "space-a";
  const scope = sha(`${userId}|${spaceId}`);
  await writeFile(
    path.join(tempRoot, "scopes", `${scope}.json`),
    JSON.stringify({
      version: 1,
      userId,
      spaceId,
      bots: {
        "bot-sy": "Sỹ",
        "bot-trang": "Trang",
        "bot-huy": "Huy",
        "bot-duy": "Duy",
      },
    }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(tempRoot, "status", `${scope}.json`),
    JSON.stringify({ worker_heartbeat: Date.now() / 1000, jobs: [] }),
    { mode: 0o600 },
  );
  return { tempRoot, userId, spaceId, scope };
}

describe("run-tools-private-htg", () => {
  it("exposes historical job errors only in an explicit human-triggered lookup", async () => {
    const { tempRoot: root, userId, spaceId, scope } = await setupBridge();
    const jobId = "htg-" + "a".repeat(32);
    const history = [{ job_id: jobId, state: "BLOCKED_QC" }];
    await writeFile(path.join(root, "status", scope + ".json"), JSON.stringify({
      worker_heartbeat: Date.now() / 1000, jobs: [], job_history: history,
      archived_jobs: [{ id: jobId }],
    }), { mode: 0o600 });
    for (const botId of ["bot-sy", "bot-trang", "bot-huy", "bot-duy"]) {
      const ctx = makeCtx({ userId, spaceId, botId });
      const defaultResult = await privateHtgStatus(ctx as never, makeCall(PRIVATE_HTG_STATUS_TOOL, {}) as never);
      expect(defaultResult).not.toHaveProperty("job_history");
      expect(defaultResult).not.toHaveProperty("archived_jobs");
      expect(await privateHtgStatus(
        { ...ctx, run: { ...ctx.run, trigger: "routine" } } as never,
        makeCall(PRIVATE_HTG_STATUS_TOOL, { history_job_id: jobId }) as never,
      )).toEqual({ status: "DENIED" });
      expect(await privateHtgStatus(
        { ...ctx, run: { ...ctx.run, trigger: "user" } } as never,
        makeCall(PRIVATE_HTG_STATUS_TOOL, { history_job_id: jobId }) as never,
      )).toEqual({ status: "VERIFIED_JOB_HISTORY", job_id: jobId, history });
    }
  });

  it("allows only Trang to reach the scoped thumbnail action", async () => {
    const { userId, spaceId } = await setupBridge();
    const args = { action: "thumbnail", job_id: "htg-" + "a".repeat(32) };
    for (const botId of ["bot-sy", "bot-huy", "bot-duy"]) {
      expect(
        await privateHtgSubmit(
          makeCtx({ userId, spaceId, botId }) as never,
          makeCall(PRIVATE_HTG_SUBMIT_TOOL, args) as never,
        ),
      ).toEqual({ status: "INVALID_INPUT" });
    }
    expect(
      await privateHtgSubmit(
        makeCtx({ userId, spaceId, botId: "bot-trang" }) as never,
        makeCall(PRIVATE_HTG_SUBMIT_TOOL, args) as never,
      ),
    ).toEqual({ status: "THUMBNAIL_NOT_WAITING" });
  });

  it("documents commentary and multi-video start fields in tool definition", () => {
    expect(privateHtgSubmitDefinition.description).toContain('"commentary"');
    expect(privateHtgSubmitDefinition.description).not.toContain('"narration"');
    const props = privateHtgSubmitDefinition.inputSchema.properties as Record<
      string,
      { description?: string; enum?: string[] }
    >;
    expect(props.action?.enum).toContain("warehouse");
    expect(props.payload_json?.description).toContain("video_key");
    expect(props.payload_json?.description).toContain("case_id");
    expect(props.payload_json?.description).toContain("slot");
    expect(props.payload_json?.description).toContain("count");
  });

  it("resolves the shared bridge under DATA_DIR when no explicit bridge root is configured", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "htg-data-dir-"));
    const dataDir = tempRoot;
    const bridge = path.join(dataDir, "htg-bridge");
    await mkdir(path.join(bridge, "scopes"), { recursive: true, mode: 0o700 });
    const userId = "user-data-dir";
    const spaceId = "space-data-dir";
    const scope = sha(`${userId}|${spaceId}`);
    await writeFile(
      path.join(bridge, "scopes", `${scope}.json`),
      JSON.stringify({
        version: 1,
        userId,
        spaceId,
        bots: {
          "bot-sy": "Sỹ",
          "bot-trang": "Trang",
          "bot-huy": "Huy",
          "bot-duy": "Duy",
        },
      }),
      { mode: 0o600 },
    );
    vi.stubEnv("HTG_BRIDGE_ROOT", "");
    vi.stubEnv("DATA_DIR", dataDir);

    await expect(privateHtgRole({ userId, spaceId, botId: "bot-huy" })).resolves.toBe("Huy");
  });

  it("reads status payloads over 200 KB up to 512 KB", async () => {
    const { tempRoot: root, userId, spaceId, scope } = await setupBridge();
    const big = JSON.stringify({
      worker_heartbeat: Date.now() / 1000,
      jobs: [{ id: "htg-" + "a".repeat(32), reason: "r".repeat(250_000) }],
    });
    expect(Buffer.byteLength(big)).toBeGreaterThan(200_000);
    await writeFile(path.join(root, "status", `${scope}.json`), big, { mode: 0o600 });

    const call = makeCall(PRIVATE_HTG_STATUS_TOOL, {});
    const res = await privateHtgStatus(
      makeCtx({ userId, spaceId, botId: "bot-sy" }) as never,
      call as never,
    );
    expect(res).toMatchObject({ status: "VERIFIED_STATUS", role: "Sỹ" });
  });

  it("keeps explicit warehouse status for Sỹ and Trang but omits its duplicate from specialist and receipt responses", async () => {
    const { tempRoot: root, userId, spaceId, scope } = await setupBridge();
    const jobs = [{ id: "htg-" + "a".repeat(32), state: "WAITING_EDIT_PLAN" }];
    const source_catalog = [{ id: "source-1" }];
    const request_id = "11111111-1111-4111-8111-111111111111";
    const result = { status: "ANALYSIS_READY" };
    await writeFile(
      path.join(root, "status", `${scope}.json`),
      JSON.stringify({
        worker_heartbeat: Date.now() / 1000,
        jobs,
        source_catalog,
      }),
      { mode: 0o600 },
    );
    await writeFile(
      path.join(root, "requests", `${request_id}.json`),
      JSON.stringify({
        request_id,
        userId,
        spaceId,
        botId: "bot-huy",
        action: "analysis",
      }),
      { mode: 0o600 },
    );
    await writeFile(
      path.join(root, "receipts", `${request_id}.json`),
      JSON.stringify({
        request_id,
        result,
      }),
      { mode: 0o600 },
    );
    for (const botId of ["bot-sy", "bot-trang", "bot-huy", "bot-duy"]) {
      const response = await privateHtgStatus(
        makeCtx({ userId, spaceId, botId }) as never,
        makeCall(PRIVATE_HTG_STATUS_TOOL, {}) as never,
      );
      expect(response).toMatchObject({ jobs });
      if (botId === "bot-sy" || botId === "bot-trang") {
        expect(response).toMatchObject({ source_catalog });
      } else {
        expect(response).not.toHaveProperty("source_catalog");
      }
    }
    for (const botId of ["bot-sy", "bot-huy"]) {
      const response = await privateHtgStatus(
        makeCtx({ userId, spaceId, botId }) as never,
        makeCall(PRIVATE_HTG_STATUS_TOOL, { request_id }) as never,
      );
      expect(response).toMatchObject({ jobs, receipt: { request_id, result } });
      expect(response).not.toHaveProperty("source_catalog");
    }
  });

  it("enforces strict userId/spaceId isolation while permitting scoped Sỹ<->Huy and Sỹ->Trang reads", async () => {
    const { tempRoot: root, userId, spaceId } = await setupBridge();
    const reqAnalysisHuy = "11111111-1111-4111-8111-111111111111";
    const reqPackageTrang = "22222222-2222-4222-8222-222222222222";
    const reqAnalysisSy = "33333333-3333-4333-8333-333333333333";
    const reqUnregistered = "44444444-4444-4444-8444-444444444444";

    for (const [rid, botId, action] of [
      [reqAnalysisHuy, "bot-huy", "analysis"],
      [reqPackageTrang, "bot-trang", "package"],
      [reqAnalysisSy, "bot-sy", "analysis"],
      [reqUnregistered, "bot-rogue", "analysis"],
    ] as const) {
      await writeFile(
        path.join(root, "requests", `${rid}.json`),
        JSON.stringify({ request_id: rid, action, botId, spaceId, userId, runId: "r1" }),
        { mode: 0o600 },
      );
      await writeFile(
        path.join(root, "receipts", `${rid}.json`),
        JSON.stringify({ request_id: rid, result: { status: "OK", action } }),
        { mode: 0o600 },
      );
    }

    // Sỹ reads Huy's analysis and Trang's package in same Space -> ALLOWED
    expect(
      await privateHtgStatus(
        makeCtx({ userId, spaceId, botId: "bot-sy" }) as never,
        makeCall(PRIVATE_HTG_STATUS_TOOL, { request_id: reqAnalysisHuy }) as never,
      ),
    ).toMatchObject({ status: "VERIFIED_RECEIPT", role: "Sỹ" });

    expect(
      await privateHtgStatus(
        makeCtx({ userId, spaceId, botId: "bot-sy" }) as never,
        makeCall(PRIVATE_HTG_STATUS_TOOL, { request_id: reqPackageTrang }) as never,
      ),
    ).toMatchObject({ status: "VERIFIED_RECEIPT", role: "Sỹ" });

    // Huy reads Sỹ's analysis -> ALLOWED, but Huy reads Trang's package -> DENIED
    expect(
      await privateHtgStatus(
        makeCtx({ userId, spaceId, botId: "bot-huy" }) as never,
        makeCall(PRIVATE_HTG_STATUS_TOOL, { request_id: reqAnalysisSy }) as never,
      ),
    ).toMatchObject({ status: "VERIFIED_RECEIPT", role: "Huy" });

    expect(
      await privateHtgStatus(
        makeCtx({ userId, spaceId, botId: "bot-huy" }) as never,
        makeCall(PRIVATE_HTG_STATUS_TOOL, { request_id: reqPackageTrang }) as never,
      ),
    ).toMatchObject({ status: "DENIED" });

    // Unregistered botId in same userId/spaceId -> DENIED even for Sỹ
    expect(
      await privateHtgStatus(
        makeCtx({ userId, spaceId, botId: "bot-sy" }) as never,
        makeCall(PRIVATE_HTG_STATUS_TOOL, { request_id: reqUnregistered }) as never,
      ),
    ).toMatchObject({ status: "DENIED" });

    // Cross-user / cross-space -> ALWAYS DENIED
    const scopeB = sha("user-b|space-b");
    await writeFile(
      path.join(root, "scopes", `${scopeB}.json`),
      JSON.stringify({
        version: 1,
        userId: "user-b",
        spaceId: "space-b",
        bots: { "bot-sy-b": "Sỹ" },
      }),
      { mode: 0o600 },
    );
    await writeFile(
      path.join(root, "status", `${scopeB}.json`),
      JSON.stringify({ worker_heartbeat: Date.now() / 1000, jobs: [] }),
      { mode: 0o600 },
    );
    expect(
      await privateHtgStatus(
        makeCtx({ userId: "user-b", spaceId: "space-b", botId: "bot-sy-b" }) as never,
        makeCall(PRIVATE_HTG_STATUS_TOOL, { request_id: reqAnalysisSy }) as never,
      ),
    ).toMatchObject({ status: "DENIED" });
  });

  it("allows Trang to submit warehouse action with or without job_id and blocks Sỹ from warehouse", async () => {
    const { tempRoot: root, userId, spaceId } = await setupBridge();
    const trangRes = await privateHtgSubmit(
      makeCtx({ userId, spaceId, botId: "bot-trang" }) as never,
      makeCall(PRIVATE_HTG_SUBMIT_TOOL, {
        action: "warehouse",
        payload_json: JSON.stringify({ op: "list_warehouse" }),
      }) as never,
    );
    expect(trangRes).toMatchObject({ status: "RECEIVED_PENDING_VERIFICATION" });
    const reqFile = path.join(
      root,
      "requests",
      `${(trangRes as { request_id: string }).request_id}.json`,
    );
    const written = JSON.parse(await readFile(reqFile, "utf8"));
    expect(written).toMatchObject({ action: "warehouse", payload: { op: "list_warehouse" } });

    const syRes = await privateHtgSubmit(
      makeCtx({ userId, spaceId, botId: "bot-sy" }) as never,
      makeCall(PRIVATE_HTG_SUBMIT_TOOL, {
        action: "warehouse",
        payload_json: JSON.stringify({ op: "list_warehouse" }),
      }) as never,
    );
    expect(syRes).toMatchObject({ status: "INVALID_INPUT" });
  });

  it("allows only coordinator to submit a revision-bound reject request", async () => {
    const { tempRoot: root, userId, spaceId } = await setupBridge();
    const jobId = "htg-" + "d".repeat(32);
    const props = privateHtgSubmitDefinition.inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(props.action?.enum).toContain("reject");
    const args = { action: "reject", job_id: jobId, payload_json: JSON.stringify({ expected_job_revision: 431, reason_code: "REVISION_MISMATCH" }) };
    const result = await privateHtgSubmit(makeCtx({ userId, spaceId, botId: "bot-sy" }) as never, makeCall(PRIVATE_HTG_SUBMIT_TOOL, args) as never);
    expect(result).toMatchObject({ status: "RECEIVED_PENDING_VERIFICATION" });
    const req = JSON.parse(await readFile(path.join(root, "requests", (result as { request_id: string }).request_id + ".json"), "utf8"));
    expect(req).toMatchObject({ action: "reject", job_id: jobId, payload: { expected_job_revision: 431, reason_code: "REVISION_MISMATCH" } });
    for (const botId of ["bot-trang", "bot-huy", "bot-duy"]) {
      await expect(privateHtgSubmit(makeCtx({ userId, spaceId, botId }) as never, makeCall(PRIVATE_HTG_SUBMIT_TOOL, args) as never)).resolves.toMatchObject({ status: "INVALID_INPUT" });
    }
    await expect(privateHtgSubmit(makeCtx({ userId, spaceId, botId: "bot-sy" }) as never, makeCall(PRIVATE_HTG_SUBMIT_TOOL, { action: "reject", job_id: jobId }) as never)).resolves.toMatchObject({ status: "INVALID_PAYLOAD" });
  });

  it("allows Sỹ same-job retry via action=retry or action=start with job_id and retry=true", async () => {
    const { tempRoot: root, userId, spaceId } = await setupBridge();
    const jobId = `htg-${"c".repeat(32)}`;
    const props = privateHtgSubmitDefinition.inputSchema.properties as Record<
      string,
      { enum?: string[] }
    >;
    expect(props.action?.enum).toContain("retry");

    const directRetry = await privateHtgSubmit(
      makeCtx({ userId, spaceId, botId: "bot-sy" }) as never,
      makeCall(PRIVATE_HTG_SUBMIT_TOOL, { action: "retry", job_id: jobId }) as never,
    );
    expect(directRetry).toMatchObject({ status: "RECEIVED_PENDING_VERIFICATION" });
    const directReq = JSON.parse(
      await readFile(
        path.join(root, "requests", `${(directRetry as { request_id: string }).request_id}.json`),
        "utf8",
      ),
    );
    expect(directReq).toMatchObject({ action: "retry", job_id: jobId });

    // Trang cannot invoke retry
    await expect(
      privateHtgSubmit(
        makeCtx({ userId, spaceId, botId: "bot-trang" }) as never,
        makeCall(PRIVATE_HTG_SUBMIT_TOOL, { action: "retry", job_id: jobId }) as never,
      ),
    ).resolves.toMatchObject({ status: "INVALID_INPUT" });

    // Missing or malformed job_id on retry fails cleanly
    await expect(
      privateHtgSubmit(
        makeCtx({ userId, spaceId, botId: "bot-sy" }) as never,
        makeCall(PRIVATE_HTG_SUBMIT_TOOL, { action: "retry" }) as never,
      ),
    ).resolves.toMatchObject({ status: "INVALID_JOB" });

    // start + job_id requires payload.retry === true
    await expect(
      privateHtgSubmit(
        makeCtx({ userId, spaceId, botId: "bot-sy" }) as never,
        makeCall(PRIVATE_HTG_SUBMIT_TOOL, {
          action: "start",
          job_id: jobId,
          payload_json: JSON.stringify({ mode: "production" }),
        }) as never,
      ),
    ).resolves.toMatchObject({ status: "INVALID_INPUT" });

    const startRetry = await privateHtgSubmit(
      makeCtx({ userId, spaceId, botId: "bot-sy" }) as never,
      makeCall(PRIVATE_HTG_SUBMIT_TOOL, {
        action: "start",
        job_id: jobId,
        payload_json: JSON.stringify({ retry: true }),
      }) as never,
    );
    expect(startRetry).toMatchObject({ status: "RECEIVED_PENDING_VERIFICATION" });
    const startRetryReq = JSON.parse(
      await readFile(
        path.join(root, "requests", `${(startRetry as { request_id: string }).request_id}.json`),
        "utf8",
      ),
    );
    expect(startRetryReq).toMatchObject({
      action: "start",
      job_id: jobId,
      payload: { retry: true },
    });

    // daily+retry without job_id also works cleanly
    const dailyRetry = await privateHtgSubmit(
      makeCtx({ userId, spaceId, botId: "bot-sy" }) as never,
      makeCall(PRIVATE_HTG_SUBMIT_TOOL, {
        action: "start",
        payload_json: JSON.stringify({ mode: "production", daily: true, retry: true }),
      }) as never,
    );
    expect(dailyRetry).toMatchObject({ status: "RECEIVED_PENDING_VERIFICATION" });
  });

  it("allows Huy windowed analysis payload_json and places worker_online before snap fields", async () => {
    const { tempRoot: root, userId, spaceId } = await setupBridge();
    const jobId = `htg-${"d".repeat(32)}`;
    const res = await privateHtgSubmit(
      makeCtx({ userId, spaceId, botId: "bot-huy" }) as never,
      makeCall(PRIVATE_HTG_SUBMIT_TOOL, {
        action: "analysis",
        job_id: jobId,
        payload_json: JSON.stringify({ source_id: "fixture-source-1", start: 10, end: 100 }),
      }) as never,
    );
    expect(res).toMatchObject({ status: "RECEIVED_PENDING_VERIFICATION" });
    const reqFile = path.join(
      root,
      "requests",
      `${(res as { request_id: string }).request_id}.json`,
    );
    expect(JSON.parse(await readFile(reqFile, "utf8"))).toMatchObject({
      action: "analysis",
      job_id: jobId,
      payload: { source_id: "fixture-source-1", start: 10, end: 100 },
    });

    const status = (await privateHtgStatus(
      makeCtx({ userId, spaceId, botId: "bot-huy" }) as never,
      makeCall(PRIVATE_HTG_STATUS_TOOL, {}) as never,
    )) as Record<string, unknown>;
    expect(status.worker_online).toBe(true);
    expect(Object.keys(status).slice(0, 4)).toEqual([
      "status",
      "role",
      "worker_online",
      "heartbeat_age_seconds",
    ]);
  });
});
