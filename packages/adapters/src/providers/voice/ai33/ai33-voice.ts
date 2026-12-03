import type {
  AdapterContext,
  AdapterDescriptor,
  SpeechClip,
  VoiceCapabilities,
  VoiceInfo,
  VoiceModelInfo,
  VoiceProvider,
  VoiceSynthesizeRequest,
  VoiceVerifyResult,
} from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import { deadlineSignal, pollUntil } from "@rakazo/core";
import {
  readVoiceAudio,
  readVoiceJson,
  requireOk,
  VoiceProviderRefusedError,
  VoiceProviderUnavailableError,
  verifyVoiceHttpGet,
  voiceErrorDetail,
  voiceRequestError,
} from "../../../voice/voice-http.js";
import type { VoiceProviderDefinition } from "../../../voice/voice-provider-descriptor.js";

export const AI33_VOICE_PROVIDER_ID = "ai33";
const API = "https://api.ai33.pro";
const PROVIDER = "AI33.pro";
const LIST_DEADLINE_MS = 20_000;
const SPEAK_DEADLINE_MS = 60_000;
const POLL_TIMEOUT_MS = 55_000;
const PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 25;
const MAX_SUB_PROVIDER_PAGES = 2;

const VOICE_SUB_PROVIDERS = [
  { id: "vbee", label: "Vbee (Tieng Viet)" },
  { id: "minimax", label: "MiniMax" },
  { id: "elevenlabs", label: "ElevenLabs" },
  { id: "fishaudio", label: "Fish Audio" },
  { id: "edge", label: "Edge" },
  { id: "kokoro", label: "Kokoro" },
  { id: "clone", label: "Clone" },
] as const;

type SubProviderId = (typeof VOICE_SUB_PROVIDERS)[number]["id"];

const DEFAULT_SUB_PROVIDERS: readonly SubProviderId[] = ["clone", "vbee", "edge"];

const CUSTOM_VOICE_MODEL = { id: "custom", label: "Custom voice ID" } as const;

const SUB_PROVIDER_LABELS: Readonly<Record<string, string>> = Object.fromEntries(
  VOICE_SUB_PROVIDERS.map((entry) => [entry.id, entry.label]),
);

/**
 * Multi-engine text-to-speech via AI33.pro v3 (`POST /v3/text-to-speech` + task polling).
 */
export class Ai33VoiceProvider implements VoiceProvider {
  describe(): AdapterDescriptor<VoiceCapabilities> {
    return {
      id: AI33_VOICE_PROVIDER_ID,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { catalog: true, synthesize: true, transcribe: false },
    };
  }

  async verify(apiKey: string, context: AdapterContext): Promise<VoiceVerifyResult> {
    return verifyVoiceHttpGet({
      url: `${API}/v1/credits`,
      headers: ai33Headers(apiKey),
      signal: context.signal,
      provider: PROVIDER,
    });
  }

  async listModels(_apiKey: string, _context: AdapterContext): Promise<VoiceModelInfo[]> {
    return [...VOICE_SUB_PROVIDERS, CUSTOM_VOICE_MODEL];
  }

  async listVoices(
    apiKey: string,
    context: AdapterContext,
    options: { model?: string } = {},
  ): Promise<VoiceInfo[]> {
    const requested = options.model?.trim().toLowerCase() ?? "";
    if (requested === CUSTOM_VOICE_MODEL.id) return [];

    const signal = deadlineSignal(LIST_DEADLINE_MS, context.signal);
    if (isSubProvider(requested)) {
      return fetchSubProviderVoices(apiKey, requested, signal, MAX_SUB_PROVIDER_PAGES, PAGE_SIZE);
    }

    const settled = await Promise.allSettled(
      DEFAULT_SUB_PROVIDERS.map((sub) =>
        fetchSubProviderVoices(apiKey, sub, signal, 1, DEFAULT_PAGE_SIZE),
      ),
    );
    const voices: VoiceInfo[] = [];
    const seen = new Set<string>();
    let firstError: unknown;
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        if (outcome.reason instanceof VoiceAccountError) throw outcome.reason;
        firstError ??= outcome.reason;
        continue;
      }
      for (const voice of outcome.value) {
        if (seen.has(voice.id)) continue;
        seen.add(voice.id);
        voices.push(voice);
      }
    }
    if (voices.length === 0 && firstError) throw firstError;
    return voices;
  }

  async synthesize(request: VoiceSynthesizeRequest, context: AdapterContext): Promise<SpeechClip> {
    const signal = deadlineSignal(SPEAK_DEADLINE_MS, request.signal ?? context.signal);
    const voiceId = request.voiceId.trim();
    if (!voiceId) {
      throw new VoiceProviderRefusedError("Pick a voice in Voice settings.", 400);
    }

    const speed = normalizeSpeed(request.speed);
    const form = new FormData();
    form.set("text", request.text);
    form.set("voice_id", voiceId);
    form.set("speed", String(speed));
    form.set("with_transcript", "false");

    const createRes = await fetch(`${API}/v3/text-to-speech`, {
      method: "POST",
      headers: ai33Headers(request.apiKey),
      body: form,
      signal,
    });
    const created = await readVoiceJson(createRes, { requireValid: createRes.ok });
    if (!createRes.ok) {
      throw voiceRequestError(createRes.status, PROVIDER, "speaking", created);
    }
    const createdRecord = asRecord(created);
    const taskId = asText(createdRecord?.task_id);
    if (!taskId || createdRecord?.success === false) {
      const detail = voiceErrorDetail(created);
      throw new VoiceProviderRefusedError(
        detail ? `speaking failed: ${detail}` : "AI33.pro did not start the speech task.",
        createRes.status || 400,
      );
    }

    const audioUrl = await pollUntil(() => checkTaskAudioUrl(taskId, request.apiKey, signal), {
      intervalMs: (looks) => (looks <= 4 ? 500 : 1000),
      timeoutMs: POLL_TIMEOUT_MS,
      signal,
      waitingFor: "AI33.pro speech task",
    });

    const parsedUrl = parseSafeHttpsAudioUrl(audioUrl);
    const audioRes = await fetch(parsedUrl.toString(), { signal });
    await requireOk(audioRes, PROVIDER, "downloading speech");
    const bytes = await readVoiceAudio(audioRes, signal);
    return {
      bytes,
      mimeType: normalizeAudioMimeType(audioRes.headers?.get("content-type")),
      providerRequestId: taskId,
    };
  }
}

async function checkTaskAudioUrl(
  taskId: string,
  apiKey: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const res = await fetch(`${API}/v1/task/${encodeURIComponent(taskId)}`, {
    headers: ai33Headers(apiKey),
    signal,
  });
  const body = await readVoiceJson(res, { requireValid: res.ok });
  if (!res.ok) {
    throw voiceRequestError(res.status, PROVIDER, "checking speech task", body);
  }
  const record = asRecord(body);
  const metadata = asRecord(record?.metadata);
  const status = asText(record?.status).toLowerCase();
  if (status === "done" || status === "completed" || status === "success") {
    const audioUrl =
      asText(metadata?.audio_url) ||
      asText(metadata?.output_uri) ||
      asText(record?.audio_url) ||
      asText(record?.output_uri);
    if (!audioUrl) {
      throw new VoiceProviderUnavailableError("AI33.pro finished without an audio link.");
    }
    return audioUrl;
  }
  if (status === "error" || status === "failed" || status === "cancelled") {
    const detail =
      voiceErrorDetail(body) || asText(record?.error_message) || asText(metadata?.error);
    throw new VoiceProviderRefusedError(
      detail ? `speaking failed: ${detail}` : "AI33.pro could not synthesize that voice.",
      422,
    );
  }
  return undefined;
}

async function fetchSubProviderVoices(
  apiKey: string,
  subProvider: SubProviderId,
  signal: AbortSignal,
  maxPages: number,
  pageSize: number,
): Promise<VoiceInfo[]> {
  const voices: VoiceInfo[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= maxPages; page++) {
    const params = new URLSearchParams({
      provider: subProvider,
      page: String(page),
      page_size: String(pageSize),
    });
    const res = await fetch(`${API}/v3/voices?${params}`, {
      headers: ai33Headers(apiKey),
      signal,
    });
    const body = await readVoiceJson(res, { requireValid: res.ok });
    if (!res.ok) {
      throw voiceRequestError(res.status, PROVIDER, "listing voices", body);
    }
    const record = asRecord(body);
    const items = Array.isArray(record?.data) ? record.data : [];
    for (const item of items) {
      const voice = toVoiceInfo(item, subProvider);
      if (!voice || seen.has(voice.id)) continue;
      seen.add(voice.id);
      voices.push(voice);
    }
    const pagination = asRecord(record?.pagination);
    if (pagination?.has_more !== true || items.length === 0) break;
  }
  return voices;
}

function toVoiceInfo(item: unknown, subProvider: SubProviderId): VoiceInfo | null {
  const record = asRecord(item);
  if (!record) return null;
  const id = asText(record.voice_id);
  if (!id) return null;
  const label = asText(record.name) || id;
  const details = [
    asText(record.language),
    asText(record.gender),
    SUB_PROVIDER_LABELS[subProvider] ?? subProvider,
  ].filter(Boolean);
  return {
    id,
    label,
    ...(details.length > 0 ? { description: details.join(", ") } : {}),
  };
}

function parseSafeHttpsAudioUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new VoiceProviderUnavailableError("AI33.pro returned an invalid audio link.");
  }
  if (url.protocol !== "https:") {
    throw new VoiceProviderUnavailableError("AI33.pro returned an unsupported audio link.");
  }
  return url;
}

function normalizeAudioMimeType(contentType: string | null | undefined): SpeechClip["mimeType"] {
  const base = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "audio/wav" || base === "audio/wave" || base === "audio/x-wav") return "audio/wav";
  if (base === "audio/ogg" || base === "audio/opus") return "audio/ogg";
  return "audio/mpeg";
}

function ai33Headers(apiKey: string): Record<string, string> {
  return { "xi-api-key": apiKey };
}

function isSubProvider(value: string): value is SubProviderId {
  return VOICE_SUB_PROVIDERS.some((entry) => entry.id === value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeSpeed(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1;
  return Math.min(2, Math.max(0.5, Math.round(value * 100) / 100));
}

export const ai33Voice: VoiceProviderDefinition = {
  catalog: {
    name: "AI33.pro",
    description:
      "Multi-engine speech via AI33.pro (Vbee, MiniMax, ElevenLabs, Fish Audio, Edge, Kokoro, Clone).",
    transcribe: false,
    freeformVoice: true,
    narrationSpeed: true,
  },
  create: () => new Ai33VoiceProvider(),
};
