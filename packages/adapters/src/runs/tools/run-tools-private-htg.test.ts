import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PRIVATE_HTG_STATUS_TOOL,
  PRIVATE_HTG_SUBMIT_TOOL,
  privateHtgStatus,
  privateHtgSubmit,
  privateHtgSubmitDefinition,
  privateHtgRole,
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
});
