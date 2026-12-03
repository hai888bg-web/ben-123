import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import { findDefaultVoiceCredential, findVoicePreference } from "@rakazo/db";
import { resolveBotWorkspacePath } from "../../computers/screens/computer-support.js";
import {
  loadBotNarrationVoiceCredentials,
  normalizeNarrationSpeed,
} from "../../voice/bot-narration-voice.js";
import { createVoiceProvider, MAX_SPEAK_CHARS } from "../../voice/voice-factory.js";
import { PRIVATE_NARRATION_VOICE_TOOL } from "./private-workflow-tool-names.js";
import type { ToolHandler } from "./run-tool-gate.js";
import { duyChannelToolsForBot } from "./run-tools-duy-channels.js";

export { PRIVATE_NARRATION_VOICE_TOOL } from "./private-workflow-tool-names.js";

const ALLOWED_BOT_NAMES = new Set(["Huy"]);

export const narrationVoiceDefinition: ConnectorTool = {
  name: PRIVATE_NARRATION_VOICE_TOOL,
  description:
    "Generate video narration audio using this bot's saved Voice settings (configured by the owner in Voice settings) and save the resulting audio file plus provenance sidecar onto the bot's computer. Never asks for or exposes the API key.",
  inputSchema: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "Narration text to synthesize into speech (keep concise, clear English).",
      },
      output_path: {
        type: "string",
        description:
          "Optional relative path inside the workspace/home where the audio file should be saved (e.g. narration/clip-1.mp3).",
      },
      voice_id: {
        type: "string",
        description: "Optional full voice ID override; omit to use the saved voice ID.",
      },
      speed: {
        type: "number",
        description: "Optional reading speed multiplier (0.5 to 2.0); omit to use the saved speed.",
      },
    },
    required: ["text"],
    additionalProperties: false,
  },
  readOnly: false,
};

export function narrationVoiceToolsForBot(params: {
  botName: string;
  sameOwnerRun: boolean;
  disabledBuiltinTools: ReadonlySet<string>;
}): ConnectorTool[] {
  if (
    !params.sameOwnerRun ||
    !ALLOWED_BOT_NAMES.has(params.botName.trim()) ||
    params.disabledBuiltinTools.has(PRIVATE_NARRATION_VOICE_TOOL)
  ) {
    return [];
  }
  return [narrationVoiceDefinition];
}

export function roleSpecificBuiltinToolsForBot(params: {
  botName: string;
  ownerComputerRoutine: boolean;
  nonOwnerChatRun: boolean;
  groupId: string | null;
  sameOwner: boolean;
  disabledBuiltinTools: ReadonlySet<string>;
}): ConnectorTool[] {
  return [
    ...duyChannelToolsForBot(params),
    ...narrationVoiceToolsForBot({
      botName: params.botName,
      sameOwnerRun:
        !params.ownerComputerRoutine &&
        !params.nonOwnerChatRun &&
        !params.groupId &&
        params.sameOwner,
      disabledBuiltinTools: params.disabledBuiltinTools,
    }),
  ];
}

function extensionForMime(mimeType: string): string {
  if (mimeType === "audio/wav") return ".wav";
  if (mimeType === "audio/ogg") return ".ogg";
  return ".mp3";
}

function safeRelativeOutputPath(raw: unknown, fallbackExt: string): string {
  const defaultPath = `narration/narration-${randomUUID().slice(0, 8)}${fallbackExt}`;
  if (typeof raw !== "string" || !raw.trim()) return defaultPath;
  const cleaned = path.posix.normalize(raw.trim().replaceAll("\\", "/")).replace(/^\/+/, "");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith("../")) {
    return defaultPath;
  }
  if (!/\.(mp3|wav|ogg)$/i.test(cleaned)) return `${cleaned}${fallbackExt}`;
  return cleaned;
}

export const narrationVoiceHandler: ToolHandler = async (ctx, call) => {
  if (
    !ctx.tools.offered.some((tool) => tool.name === PRIVATE_NARRATION_VOICE_TOOL) ||
    !ALLOWED_BOT_NAMES.has(ctx.bot.name.trim())
  ) {
    return call.finish({
      status: "DENIED",
      error: "Công cụ tạo giọng đọc video chỉ dành riêng cho trợ lý Huy.",
    });
  }

  const rawText = typeof call.args.text === "string" ? call.args.text.trim() : "";
  if (!rawText) {
    return call.finish({ status: "INVALID_INPUT", error: "Thiếu nội dung lời bình cần đọc." });
  }
  if (rawText.length > MAX_SPEAK_CHARS) {
    return call.finish({
      status: "INVALID_INPUT",
      error: `Nội dung lời bình vượt quá giới hạn ${MAX_SPEAK_CHARS} ký tự mỗi lượt.`,
    });
  }

  let saved = await loadBotNarrationVoiceCredentials(ctx.deps.prisma, ctx.deps.secretStore, {
    userId: ctx.run.userId,
    spaceId: ctx.run.spaceId,
    botId: ctx.bot.id,
  });

  if (!saved) {
    const accountCred = await findDefaultVoiceCredential(ctx.deps.prisma, {
      userId: ctx.run.userId,
      spaceId: ctx.run.spaceId,
    });
    if (accountCred) {
      const secret = await ctx.deps.prisma.secret.findFirst({
        where: { id: accountCred.secretId, userId: ctx.run.userId, spaceId: null },
        select: { id: true, ciphertext: true },
      });
      if (secret) {
        const apiKey = (await ctx.deps.secretStore.load(secret.ciphertext, secret.id)).trim();
        const pref = await findVoicePreference(
          ctx.deps.prisma,
          { scope: "space", spaceId: ctx.run.spaceId, userId: ctx.run.userId },
          accountCred.id,
        );
        if (apiKey) {
          saved = {
            provider: accountCred.provider,
            apiKey,
            voiceId: pref?.voiceId ?? "",
            speed: 1,
          };
        }
      }
    }
  }

  if (!saved) {
    return call.finish({
      status: "BLOCKED_VOICE_CONFIG",
      error:
        "Chưa có khoá API giọng đọc. Mở nút Voice trong Cài đặt của Huy để nhập khoá API và mã giọng rồi lưu.",
    });
  }

  const voiceId =
    typeof call.args.voice_id === "string" && call.args.voice_id.trim()
      ? call.args.voice_id.trim()
      : saved.voiceId;
  if (!voiceId) {
    return call.finish({
      status: "BLOCKED_VOICE_CONFIG",
      error:
        "Chưa có mã giọng đầy đủ. Mở nút Voice trong Cài đặt của Huy để nhập mã giọng rồi lưu.",
    });
  }

  const speed =
    typeof call.args.speed === "number" && Number.isFinite(call.args.speed)
      ? normalizeNarrationSpeed(call.args.speed)
      : saved.speed;

  const provider = createVoiceProvider(saved.provider);
  const clip = await provider.synthesize(
    {
      text: rawText,
      voiceId,
      apiKey: saved.apiKey,
      speed,
      signal: ctx.context.signal,
    },
    ctx.context,
  );

  const sha256 = createHash("sha256").update(clip.bytes).digest("hex");
  const relPath = safeRelativeOutputPath(call.args.output_path, extensionForMime(clip.mimeType));
  const computerPath = resolveBotWorkspacePath(ctx.computer.mode, ctx.bot.id, relPath);
  const sidecarPath = `${computerPath}.json`;
  const provenance = {
    provider: "external",
    engine: saved.provider,
    voice_id: voiceId,
    profile_id: voiceId,
    speed,
    task_id: clip.providerRequestId ?? null,
    mime_type: clip.mimeType,
    audio_sha256: sha256,
    samples_sha256: sha256,
    created_at: new Date().toISOString(),
  };

  try {
    const computer = await ctx.computer.get("tool", call.name);
    await ctx.deps.sandbox.writeFile(
      computer,
      { path: computerPath, content: clip.bytes },
      ctx.context,
    );
    await ctx.deps.sandbox.writeFile(
      computer,
      { path: sidecarPath, content: Buffer.from(JSON.stringify(provenance, null, 2), "utf8") },
      ctx.context,
    );
    ctx.computer.checkpoint.markDirty();
  } catch (error) {
    return call.finish({
      status: "BLOCKED_COMPUTER",
      error:
        error instanceof Error && error.message
          ? error.message
          : "Không ghi được tệp âm thanh sang máy trạm dựng của Huy.",
    });
  }

  return call.finish({
    status: "OK",
    audio_path: computerPath,
    sidecar_path: sidecarPath,
    provider: saved.provider,
    voice_id: voiceId,
    speed,
    mime_type: clip.mimeType,
    bytes: clip.bytes.byteLength,
    sha256,
    ...(clip.providerRequestId ? { task_id: clip.providerRequestId } : {}),
  });
};
