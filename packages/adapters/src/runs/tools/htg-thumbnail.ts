import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, unlink } from "node:fs/promises";
import path from "node:path";
import { withLease } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import * as z from "zod";
import {
  htgBridgeRoot,
  htgRead,
  htgRemoteBridgeEnabled,
  htgRemoteWrite,
  htgScopeKey,
} from "../../routines/htg-native-scope.js";
import type { RunContext } from "../assembly/run-context.js";

const hex = z.string().regex(/^[0-9a-f]{64}$/);
const inputSchema = z.object({
  job_id: z.string(),
  scope: hex,
  original_sha256: hex,
  artifact_sha256: hex,
  package_sha256: hex,
  image_base64: z.string().max(270_000),
});
const statusSchema = z.object({ jobs: z.array(z.object({ id: z.string(), state: z.string() })) });
const hash = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
const prompt =
  "Làm nét ảnh này, giữ nguyên nhân vật nhưng biến đổi biểu cảm khuôn mặt trở nên căng thẳng, kịch tính hơn để kích thích người xem tò mò click vào xem. Không thêm người, vật, thương tích hoặc sự kiện không có trong nguồn. Đây là thumbnail minh họa đã chỉnh sửa AI, không phải bằng chứng nguyên gốc.";

async function writeOnce(dir: string, name: string, value: unknown) {
  if (htgRemoteBridgeEnabled()) return htgRemoteWrite(dir, name, value);
  const folder = path.join(htgBridgeRoot(), dir);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const temp = path.join(folder, "." + name + "." + process.pid + ".tmp");
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally {
      await file.close();
    }
    await link(temp, path.join(folder, name));
  } finally {
    await bestEffort("remove thumbnail temporary request", unlink(temp));
  }
}

export async function createHtgThumbnail(ctx: RunContext, jobId: string) {
  const scope = htgScopeKey(ctx.run.userId, ctx.run.spaceId);
  const key = hash(scope + "|" + jobId);
  const snapshot = statusSchema.parse(await htgRead("status", scope + ".json", 512_000));
  if (!snapshot.jobs.some((j) => j.id === jobId && j.state === "WAITING_THUMBNAIL"))
    return { status: "THUMBNAIL_NOT_WAITING" };
  const input = inputSchema.parse(await htgRead("thumbnail-inputs", key + ".json", 300_000));
  if (input.job_id !== jobId || input.scope !== scope) return { status: "DENIED" };
  const bytes = Buffer.from(input.image_base64, "base64");
  if (bytes.byteLength > 200_000 || hash(bytes) !== input.original_sha256)
    return { status: "THUMBNAIL_INVALID_INPUT" };
  const identity = hash(key + "|" + input.artifact_sha256 + "|" + input.original_sha256);
  const requestId =
    identity.slice(0, 8) +
    "-" +
    identity.slice(8, 12) +
    "-" +
    identity.slice(12, 16) +
    "-" +
    identity.slice(16, 20) +
    "-" +
    identity.slice(20, 32);
  return withLease(
    ctx.deps.prisma,
    "htg-thumbnail:" + identity,
    { ttlMs: 240_000, signal: ctx.context.signal },
    async (lease) => {
      // Claim persisted before external effect. On uncertain interruption, do not spend twice.
      try {
        await writeOnce("thumbnail-claims", identity + ".json", {
          key: identity,
          nonce: randomUUID(),
          job_id: jobId,
          scope,
          artifact_sha256: input.artifact_sha256,
        });
      } catch {
        return { status: "THUMBNAIL_ALREADY_REQUESTED_OR_UNCERTAIN", request_id: requestId };
      }
      const binding = {
        artifact_sha256: input.artifact_sha256,
        original_sha256: input.original_sha256,
        package_sha256: input.package_sha256,
      };
      let payload: Record<string, unknown>;
      try {
        const source = await ctx.providers.media.image?.();
        // The configured user's connection is allowed; do not bypass hosted-media charging.
        if (!source || source.record.kind !== "connection" || !source.provider.editImage)
          throw Error("IMAGE_EDIT_PROVIDER_REQUIRED");
        const result = await source.provider.editImage(
          { prompt, reference: bytes, aspectRatio: "16:9", model: source.record.model },
          { ...ctx.context, signal: lease.signal },
        );
        const sharp = (await import("sharp")).default;
        let output: Buffer | undefined;
        for (const quality of [88, 76, 64, 52, 40]) {
          const data = await sharp(result.bytes, { limitInputPixels: 16_000_000 })
            .resize(1280, 720, { fit: "cover" })
            .jpeg({ quality })
            .toBuffer();
          if (data.length <= 200_000) {
            output = data;
            break;
          }
        }
        if (!output) throw Error("IMAGE_OUTPUT_TOO_LARGE");
        payload = { ...binding, image_base64: output.toString("base64") };
      } catch (error) {
        const message =
          error instanceof Error &&
          ["IMAGE_EDIT_PROVIDER_REQUIRED", "IMAGE_OUTPUT_TOO_LARGE"].includes(error.message)
            ? error.message
            : "IMAGE_EDIT_FAILED";
        payload = { ...binding, error: message };
      }
      lease.signal.throwIfAborted();
      await writeOnce("requests", requestId + ".json", {
        request_id: requestId,
        action: "thumbnail_result",
        operator: true,
        job_id: jobId,
        userId: ctx.run.userId,
        spaceId: ctx.run.spaceId,
        botId: ctx.run.botId,
        runId: ctx.run.id,
        requested_at: Date.now() / 1000,
        payload,
      });
      return { status: "RECEIVED_PENDING_VERIFICATION", request_id: requestId };
    },
  );
}
