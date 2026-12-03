import {
  isVoiceProviderId,
  listVoiceCatalog,
  loadBotNarrationVoiceCredentials,
  MAX_SPEAK_CHARS,
  NoVoiceConfigured,
  normalizeNarrationSpeed,
  readBotNarrationVoiceConfig,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { ClientError, deadlineSignal } from "@rakazo/core";
import { runAsTenant } from "@rakazo/db";
import type { Context, Hono } from "hono";
import { readBoundedBody } from "../http/http-body.js";
import { voiceHttpError } from "../voice/http-errors.js";
import type { VoiceDeps } from "./voice.js";
import { loadVoiceCredential, voiceProviderFor, withVoiceConnection } from "./voice.js";

const MAX_TEST_BODY_BYTES = 16 * 1024;
const VOICE_TEST_TIMEOUT_MS = 65_000;

export async function synthesizeBotNarrationTest(
  deps: VoiceDeps,
  actor: Actor,
  input: {
    botId: string;
    provider?: string;
    apiKey?: string;
    voiceId: string;
    speed?: number;
    text?: string;
    signal?: AbortSignal;
  },
) {
  input.signal?.throwIfAborted();
  const bot = await deps.prisma.bot.findFirst({
    where: {
      id: input.botId,
      userId: actor.userId,
      spaceId: actor.spaceId,
      archivedAt: null,
    },
    select: { id: true },
  });
  if (!bot) throw new ClientError("NOT_FOUND", "Bot not found.");

  const voiceId = input.voiceId.trim();
  if (!voiceId) throw new NoVoiceConfigured("voice");

  const savedConfig = await readBotNarrationVoiceConfig(deps.prisma, {
    userId: actor.userId,
    spaceId: actor.spaceId,
    botId: bot.id,
  });
  const catalog = listVoiceCatalog();
  const providerId =
    input.provider?.trim() ||
    savedConfig.provider ||
    catalog.find((entry) => entry.narrationSpeed)?.id ||
    "";
  if (!isVoiceProviderId(providerId)) {
    throw new ClientError("BAD_REQUEST", `Unknown voice provider: ${providerId}`);
  }

  let apiKey = input.apiKey?.trim() ?? "";
  let linked = false;
  if (!apiKey) {
    const savedCreds = await loadBotNarrationVoiceCredentials(deps.prisma, deps.secrets, {
      userId: actor.userId,
      spaceId: actor.spaceId,
      botId: bot.id,
    });
    if (savedCreds && savedCreds.provider === providerId) {
      apiKey = savedCreds.apiKey;
    } else {
      const accountCred = await loadVoiceCredential(
        deps,
        actor,
        providerId,
        undefined,
        input.signal,
      );
      if (accountCred) {
        apiKey = accountCred.apiKey;
        linked = Boolean(accountCred.linked);
      }
    }
  }
  if (!apiKey) throw new NoVoiceConfigured("key");

  const speed = normalizeNarrationSpeed(input.speed ?? savedConfig.speed);
  const text = (
    input.text?.trim() || "Hello, this is a preview of the English narration voice for your video."
  ).slice(0, MAX_SPEAK_CHARS);
  const provider = await voiceProviderFor(deps, providerId);
  const context = {
    operationId: "bot-narration-voice.test",
    traceId: "bot-narration-voice.test",
    userId: actor.userId,
    spaceId: actor.spaceId,
    signal: input.signal ?? new AbortController().signal,
  };
  const clip = await withVoiceConnection(providerId, linked, () =>
    provider.synthesize({ text, voiceId, apiKey, speed, signal: input.signal }, context),
  );
  return { ...clip, voiceId };
}

export function registerBotNarrationVoiceRoutes(
  app: Hono,
  deps: VoiceDeps,
  authenticate: (c: Context) => Promise<Actor | null>,
) {
  app.post("/api/voice/bot-narration-test", async (c) => {
    const actor = await authenticate(c);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    const raw = await readBoundedBody(c.req.raw, MAX_TEST_BODY_BYTES);
    if (raw === null) return c.json({ error: "Request body is too large." }, 413);
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = {};
    }
    const botId = typeof body.botId === "string" ? body.botId.trim() : "";
    if (!botId) return c.json({ error: "botId is required." }, 400);
    const rawSpeed = body.speed;
    const speed =
      typeof rawSpeed === "number"
        ? rawSpeed
        : typeof rawSpeed === "string" && rawSpeed.trim()
          ? Number(rawSpeed)
          : undefined;
    try {
      const clip = await runAsTenant(actor, () =>
        synthesizeBotNarrationTest(deps, actor, {
          botId,
          provider: typeof body.provider === "string" ? body.provider.trim() : undefined,
          apiKey: typeof body.apiKey === "string" ? body.apiKey.trim() : undefined,
          voiceId: typeof body.voiceId === "string" ? body.voiceId.trim() : "",
          speed,
          text: typeof body.text === "string" ? body.text.trim() : undefined,
          signal: deadlineSignal(VOICE_TEST_TIMEOUT_MS, c.req.raw.signal),
        }),
      );
      return new Response(new Uint8Array(clip.bytes), {
        headers: {
          "content-type": clip.mimeType,
          "cache-control": "no-store",
          "x-voice-id": clip.voiceId,
        },
      });
    } catch (error) {
      return voiceHttpError(c, error);
    }
  });
}
