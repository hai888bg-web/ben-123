import { describe, expect, it, vi } from "vitest";
import {
  narrationVoiceDefinition,
  narrationVoiceToolsForBot,
} from "../runs/tools/run-tools-narration-voice.js";
import {
  loadBotNarrationVoiceCredentials,
  readBotNarrationVoiceConfig,
  saveBotNarrationVoiceConfig,
} from "./bot-narration-voice.js";

function makeBotSecretDb() {
  let row: {
    id: string;
    userId: string;
    spaceId: string;
    botId: string;
    name: string;
    origin: string;
    auth: unknown;
    ciphertext: string;
    updatedAt: Date;
  } | null = null;

  const botSecret = {
    findFirst: vi.fn(async () => row),
    create: vi.fn(async ({ data }: { data: NonNullable<typeof row> }) => {
      row = { ...data, updatedAt: new Date("2026-12-03T10:00:00Z") };
      return row;
    }),
    update: vi.fn(
      async ({ data }: { where: { id: string }; data: Partial<NonNullable<typeof row>> }) => {
        if (!row) throw new Error("Missing row");
        row = {
          ...row,
          ...data,
          updatedAt: new Date("2026-12-03T10:05:00Z"),
        };
        return row;
      },
    ),
  };

  const prisma = {
    botSecret,
    $transaction: vi.fn(async (fn: (tx: { botSecret: typeof botSecret }) => Promise<unknown>) =>
      fn({ botSecret }),
    ),
  };

  return { prisma };
}

describe("bot narration voice config", () => {
  it("encrypts the API key in BotSecret, keeps it on partial updates, and never exposes it in metadata reads", async () => {
    const { prisma } = makeBotSecretDb();
    const secrets = {
      put: vi.fn(async (plaintext: string) => ({
        id: "sec-1",
        ciphertext: `sealed:${plaintext}`,
      })),
      load: vi.fn(async (ciphertext: string) => ciphertext.replace(/^sealed:/, "")),
    };
    const actor = { userId: "user-1", spaceId: "space-1" };

    const created = await saveBotNarrationVoiceConfig({
      prisma: prisma as never,
      secrets: secrets as never,
      actor,
      input: {
        botId: "bot-huy",
        provider: "ai33",
        apiKey: "sk-test-secret",
        voiceId: "edge_en-GB-RyanNeural",
        speed: 1.15,
      },
    });
    expect(created).toMatchObject({
      provider: "ai33",
      hasKey: true,
      voiceId: "edge_en-GB-RyanNeural",
      speed: 1.15,
    });
    expect(JSON.stringify(created)).not.toContain("sk-test-secret");

    // Update only voiceId & speed without re-entering API key -> preserves sealed key.
    const updated = await saveBotNarrationVoiceConfig({
      prisma: prisma as never,
      secrets: secrets as never,
      actor,
      input: {
        botId: "bot-huy",
        provider: "ai33",
        voiceId: "elevenlabs_abc123",
        speed: 1.3,
      },
    });
    expect(secrets.put).toHaveBeenCalledTimes(1);
    expect(updated).toMatchObject({
      provider: "ai33",
      hasKey: true,
      voiceId: "elevenlabs_abc123",
      speed: 1.3,
    });

    const view = await readBotNarrationVoiceConfig(prisma as never, {
      userId: actor.userId,
      spaceId: actor.spaceId,
      botId: "bot-huy",
    });
    expect(view.hasKey).toBe(true);
    expect(JSON.stringify(view)).not.toContain("sk-test-secret");

    const creds = await loadBotNarrationVoiceCredentials(prisma as never, secrets as never, {
      userId: actor.userId,
      spaceId: actor.spaceId,
      botId: "bot-huy",
    });
    expect(creds).toEqual({
      provider: "ai33",
      apiKey: "sk-test-secret",
      voiceId: "elevenlabs_abc123",
      speed: 1.3,
    });
  });

  it("offers generate_narration_voice only to Huy on owner runs", () => {
    const disabled = new Set<string>();
    expect(
      narrationVoiceToolsForBot({
        botName: "Huy",
        sameOwnerRun: true,
        disabledBuiltinTools: disabled,
      }),
    ).toEqual([narrationVoiceDefinition]);

    expect(
      narrationVoiceToolsForBot({
        botName: "Duy",
        sameOwnerRun: true,
        disabledBuiltinTools: disabled,
      }),
    ).toEqual([]);
  });
});
