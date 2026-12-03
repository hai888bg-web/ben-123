import { randomUUID } from "node:crypto";
import type { AdapterContext, SecretStore } from "@rakazo/adapter-kit";
import type { Actor, BotVoiceConfig, SaveBotVoiceConfigInput } from "@rakazo/contracts";
import {
  DEFAULT_NARRATION_VOICE_SPEED,
  MAX_NARRATION_VOICE_SPEED,
  MIN_NARRATION_VOICE_SPEED,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { readJsonColumn, withTransactionRetry } from "@rakazo/db";
import * as z from "zod";
import { isVoiceProviderId, listVoiceCatalog } from "./voice-factory.js";

export const BOT_NARRATION_VOICE_SECRET_NAME = "narration-voice";
export const BOT_NARRATION_VOICE_ORIGIN = "voice://narration";

const BotNarrationAuthSchema = z.object({
  type: z.literal("narration_voice"),
  provider: z.string(),
  voiceId: z.string(),
  speed: z.number(),
});

function defaultNarrationProviderId(): string {
  const catalog = listVoiceCatalog();
  return (
    catalog.find((entry) => entry.narrationSpeed)?.id ??
    catalog.find((entry) => entry.freeformVoice)?.id ??
    catalog[0]?.id ??
    ""
  );
}

export function normalizeNarrationSpeed(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_NARRATION_VOICE_SPEED;
  return (
    Math.round(
      Math.min(MAX_NARRATION_VOICE_SPEED, Math.max(MIN_NARRATION_VOICE_SPEED, value)) * 100,
    ) / 100
  );
}

function readStoredConfig(row: {
  id: string;
  auth: unknown;
  ciphertext: string;
  updatedAt: Date;
}): BotVoiceConfig {
  const parsed = readJsonColumn(
    BotNarrationAuthSchema,
    row.auth,
    { table: "bot_secrets", column: "auth", id: row.id },
    {
      fallback: {
        type: "narration_voice" as const,
        provider: defaultNarrationProviderId(),
        voiceId: "",
        speed: DEFAULT_NARRATION_VOICE_SPEED,
      },
    },
  );
  return {
    provider: parsed.provider || defaultNarrationProviderId(),
    hasKey: Boolean(row.ciphertext),
    voiceId: parsed.voiceId,
    speed: normalizeNarrationSpeed(parsed.speed),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function readBotNarrationVoiceConfig(
  prisma: PrismaClient,
  target: { userId: string; spaceId: string; botId: string },
): Promise<BotVoiceConfig> {
  const row = await prisma.botSecret.findFirst({
    where: {
      userId: target.userId,
      spaceId: target.spaceId,
      botId: target.botId,
      name: BOT_NARRATION_VOICE_SECRET_NAME,
    },
    select: { id: true, auth: true, ciphertext: true, updatedAt: true },
  });
  if (!row) {
    return {
      provider: defaultNarrationProviderId(),
      hasKey: false,
      voiceId: "",
      speed: DEFAULT_NARRATION_VOICE_SPEED,
    };
  }
  return readStoredConfig(row);
}

export async function loadBotNarrationVoiceCredentials(
  prisma: PrismaClient,
  secretStore: Pick<SecretStore, "load">,
  target: { userId: string; spaceId: string; botId: string },
): Promise<{
  provider: string;
  apiKey: string;
  voiceId: string;
  speed: number;
} | null> {
  const row = await prisma.botSecret.findFirst({
    where: {
      userId: target.userId,
      spaceId: target.spaceId,
      botId: target.botId,
      name: BOT_NARRATION_VOICE_SECRET_NAME,
    },
    select: { id: true, auth: true, ciphertext: true, updatedAt: true },
  });
  if (!row?.ciphertext) return null;
  const config = readStoredConfig(row);
  const apiKey = (await secretStore.load(row.ciphertext, row.id)).trim();
  if (!apiKey) return null;
  return {
    provider: config.provider,
    apiKey,
    voiceId: config.voiceId.trim(),
    speed: config.speed,
  };
}

export async function saveBotNarrationVoiceConfig(deps: {
  prisma: PrismaClient;
  secrets: Pick<SecretStore, "put">;
  actor: Pick<Actor, "userId" | "spaceId">;
  input: SaveBotVoiceConfigInput;
  signal?: AbortSignal;
}): Promise<BotVoiceConfig> {
  const provider = deps.input.provider.trim();
  if (!isVoiceProviderId(provider)) {
    throw new ClientError("BAD_REQUEST", `Unknown voice provider: ${provider}`);
  }
  const voiceId = deps.input.voiceId.trim();
  if (!voiceId) {
    throw new ClientError("BAD_REQUEST", "Voice ID is required.");
  }
  const speed = normalizeNarrationSpeed(deps.input.speed);
  const nextApiKey = deps.input.apiKey?.trim() ?? "";

  const existing = await deps.prisma.botSecret.findFirst({
    where: {
      userId: deps.actor.userId,
      spaceId: deps.actor.spaceId,
      botId: deps.input.botId,
      name: BOT_NARRATION_VOICE_SECRET_NAME,
    },
    select: { id: true, ciphertext: true },
  });
  if (!nextApiKey && !existing?.ciphertext) {
    throw new ClientError("BAD_REQUEST", "API key is required.");
  }

  const context: AdapterContext = {
    operationId: "bot-narration-voice.save",
    traceId: randomUUID(),
    userId: deps.actor.userId,
    spaceId: deps.actor.spaceId,
    signal: deps.signal ?? new AbortController().signal,
  };
  const stored = nextApiKey ? await deps.secrets.put(nextApiKey, context) : null;
  const auth = {
    type: "narration_voice" as const,
    provider,
    voiceId,
    speed,
  };

  const saved = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      if (existing) {
        return tx.botSecret.update({
          where: { id: existing.id },
          data: {
            origin: BOT_NARRATION_VOICE_ORIGIN,
            auth,
            ...(stored ? { ciphertext: stored.ciphertext } : {}),
          },
          select: { id: true, auth: true, ciphertext: true, updatedAt: true },
        });
      }
      if (!stored) {
        throw new ClientError("BAD_REQUEST", "API key is required.");
      }
      return tx.botSecret.create({
        data: {
          id: stored.id,
          userId: deps.actor.userId,
          spaceId: deps.actor.spaceId,
          botId: deps.input.botId,
          name: BOT_NARRATION_VOICE_SECRET_NAME,
          origin: BOT_NARRATION_VOICE_ORIGIN,
          auth,
          ciphertext: stored.ciphertext,
        },
        select: { id: true, auth: true, ciphertext: true, updatedAt: true },
      });
    }),
  );

  return readStoredConfig(saved);
}
