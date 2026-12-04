import type {
  AdapterContext,
  GeneratedMedia,
  MediaGenerationInput,
  MediaGenerationProvider,
  MediaVideoJob,
} from "@rakazo/adapter-kit";
import { MediaGenerationError } from "@rakazo/adapter-kit";
import { ATTACHMENT_MAX_BASE64_LENGTH, ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { deadlineSignal, ResponseTooLargeError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { detectImageMimeType } from "../../../media/image-mime-type.js";
import {
  aspectRatioToImageSize,
  checkMediaModelId,
  decodeBase64Image,
  isMediaModelId,
  mediaBaseUrl,
  mediaHttpError,
  requestImagesApiImage,
} from "../../../media/images-api.js";
import {
  mediaPromptSchema,
  UNKNOWN_MODEL_PRICES,
  validateGeneratedMedia,
} from "../../../media/media-generation-provider.js";
import { loopbackOnHost } from "../../../models/endpoints/openai-compatible-url.js";
import type { LocalAiGatewayTransport } from "../../../network/local-ai-gateway-fetch.js";
import { createLocalAiGatewayFetch } from "../../../network/local-ai-gateway-fetch.js";
import { dispatcherFetch } from "../../../network/undici-fetch.js";
import type { ResolveHostname } from "../../../web/web-ssrf.js";
import { fetchSafeWebBytes, readBodyCapped } from "../../../web/web-ssrf.js";

const IMAGE_DEADLINE_MS = 180_000;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 60_000;
const MODELS_PROBE_TIMEOUT_MS = 8_000;
const MAX_MODELS_PROBE_BYTES = 2 * 1024 * 1024;
const MAX_AUTO_MODEL_ATTEMPTS = 3;
const MAX_CHAT_IMAGE_RESPONSE_BYTES =
  Math.ceil(ATTACHMENT_MAX_BASE64_LENGTH * (1 + 4 / 64)) + 128 * 1024;
const ASPECT_RATIO_PATTERN = /^(?:\d{1,2}:\d{1,2}|\d{3,4}x\d{3,4}|square|landscape|portrait)$/i;
const DATA_URI_IMAGE_PATTERN = /data:image\/(?:png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)/i;
const transportFailures = new WeakSet<Error>();

export const COMPATIBLE_DEFAULT_IMAGE_MODELS = [
  { id: "gpt-image-2.5", label: "GPT Image 2.5" },
  { id: "gpt-image-2", label: "GPT Image 2" },
  { id: "gpt-image-1.5", label: "GPT Image 1.5" },
  { id: "gpt-image-1", label: "GPT Image 1" },
  { id: "gemini-2.5-flash-image", label: "Gemini 2.5 Flash Image" },
  { id: "gemini-3.1-flash-image", label: "Gemini 3.1 Flash Image" },
  { id: "gemini-3-pro-image-preview", label: "Gemini 3 Pro Image" },
  { id: "dall-e-3", label: "DALL-E 3" },
] as const;

export function looksLikeImageModelId(modelId: string): boolean {
  return /(?:image|imagen|flux|dall-e|sdxl|seedream|recraft|ideogram|midjourney)/i.test(modelId);
}

export function prefersChatImageProtocol(modelId: string): boolean {
  return /gemini/i.test(modelId);
}

function normalizeAspectRatio(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (!ASPECT_RATIO_PATTERN.test(trimmed)) throw new MediaGenerationError("invalid_input");
  return trimmed;
}

class UnsupportedImageEndpointError extends Error {}

function selectAvailableImageModels(body: unknown): string[] {
  if (!body || typeof body !== "object") return [];
  const record = body as { data?: unknown; models?: unknown };
  const entries = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : null;
  if (!entries) return [];

  const availableIds: string[] = [];
  const availableSet = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const rawId = (entry as { id?: unknown }).id;
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id || !isMediaModelId(id) || availableSet.has(id)) continue;
    availableSet.add(id);
    availableIds.push(id);
  }
  if (availableIds.length === 0) return [];

  const prioritized: string[] = [];
  const seen = new Set<string>();
  const push = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      prioritized.push(id);
    }
  };

  for (const { id } of COMPATIBLE_DEFAULT_IMAGE_MODELS) {
    if (availableSet.has(id)) push(id);
  }
  for (const { id } of COMPATIBLE_DEFAULT_IMAGE_MODELS) {
    const suffix = `/${id.toLowerCase()}`;
    const prefixed = availableIds.find((candidate) => candidate.toLowerCase().endsWith(suffix));
    if (prefixed) push(prefixed);
  }
  for (const id of availableIds) {
    if (looksLikeImageModelId(id)) push(id);
  }
  return prioritized;
}

export function extractImageFromChatCompletion(
  body: unknown,
): { b64?: string; url?: string } | undefined {
  if (!body || typeof body !== "object") return undefined;
  const choices = (body as { choices?: unknown }).choices;
  const firstChoice = Array.isArray(choices) ? choices[0] : undefined;
  const message =
    firstChoice && typeof firstChoice === "object"
      ? (firstChoice as { message?: unknown }).message
      : undefined;
  if (!message || typeof message !== "object") return undefined;
  const msg = message as { images?: unknown; content?: unknown };

  const fromDataUri = (value: string): { b64?: string; url?: string } | undefined => {
    const match = DATA_URI_IMAGE_PATTERN.exec(value);
    if (match?.[1]) return { b64: match[1] };
    if (/^https?:\/\//i.test(value.trim())) return { url: value.trim() };
    return undefined;
  };

  const fromBase64Field = (value: string): { b64?: string; url?: string } | undefined => {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return fromDataUri(trimmed) ?? { b64: trimmed };
  };

  if (Array.isArray(msg.images)) {
    for (const entry of msg.images) {
      if (typeof entry === "string") {
        const parsed = fromDataUri(entry);
        if (parsed) return parsed;
        continue;
      }
      if (!entry || typeof entry !== "object") continue;
      const item = entry as {
        b64_json?: unknown;
        data?: unknown;
        url?: unknown;
        image_url?: unknown;
        inline_data?: { data?: unknown };
      };
      if (typeof item.b64_json === "string") {
        const parsed = fromBase64Field(item.b64_json);
        if (parsed) return parsed;
      }
      if (typeof item.data === "string") {
        const parsed = fromBase64Field(item.data);
        if (parsed) return parsed;
      }
      if (typeof item.inline_data?.data === "string") {
        const parsed = fromBase64Field(item.inline_data.data);
        if (parsed) return parsed;
      }
      const imageUrlValue =
        typeof item.image_url === "string"
          ? item.image_url
          : item.image_url && typeof item.image_url === "object"
            ? (item.image_url as { url?: unknown }).url
            : undefined;
      const rawUrl =
        typeof imageUrlValue === "string"
          ? imageUrlValue
          : typeof item.url === "string"
            ? item.url
            : undefined;
      if (rawUrl) {
        const parsed = fromDataUri(rawUrl);
        if (parsed) return parsed;
      }
    }
  }

  if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue;
      const item = part as {
        type?: unknown;
        data?: unknown;
        b64_json?: unknown;
        text?: unknown;
        image_url?: unknown;
        inline_data?: { data?: unknown };
      };
      if (typeof item.inline_data?.data === "string") {
        const parsed = fromBase64Field(item.inline_data.data);
        if (parsed) return parsed;
      }
      if (typeof item.b64_json === "string") {
        const parsed = fromBase64Field(item.b64_json);
        if (parsed) return parsed;
      }
      if (item.type === "image" && typeof item.data === "string") {
        const parsed = fromBase64Field(item.data);
        if (parsed) return parsed;
      }
      const partImageUrl =
        typeof item.image_url === "string"
          ? item.image_url
          : item.image_url && typeof item.image_url === "object"
            ? (item.image_url as { url?: unknown }).url
            : undefined;
      if (typeof partImageUrl === "string") {
        const parsed = fromDataUri(partImageUrl);
        if (parsed) return parsed;
      }
      if (typeof item.text === "string") {
        const parsed = fromDataUri(item.text);
        if (parsed) return parsed;
      }
    }
  }

  if (typeof msg.content === "string") {
    return fromDataUri(msg.content);
  }
  return undefined;
}

/**
 * Image generation through an OpenAI-compatible AI Gateway (`/images/generations` and multimodal
 * `/chat/completions` gateways such as CLIProxyAPI, LiteLLM, or NewAPI). Loopback URLs resolve to
 * `RAKAZO_LOOPBACK_HOST` when running inside a container.
 */
export class OpenAICompatibleMediaGenerationProvider implements MediaGenerationProvider {
  readonly id = "openai-compatible";
  readonly capabilities = { images: true, video: false, offline: false };
  readonly prices = { imageMicros: UNKNOWN_MODEL_PRICES.imageMicros, videoMicros: 0 };
  private readonly baseUrl: string;

  constructor(
    private readonly options: {
      baseUrl: string;
      apiKey?: string;
      headers?: Record<string, string>;
      imageModel?: string;
      defaultImageModel?: boolean;
      fetch?: typeof fetch;
      localAiGateway?: LocalAiGatewayTransport;
      resolveHostname?: ResolveHostname;
    },
  ) {
    this.baseUrl = mediaBaseUrl(options.baseUrl);
    if (options.imageModel !== undefined && options.imageModel.trim() !== "") {
      checkMediaModelId(options.imageModel);
    }
  }

  private resolvedBaseUrl(): string {
    return loopbackOnHost(new URL(this.baseUrl)).href.replace(/\/$/, "");
  }

  private gatewayFetch(context: AdapterContext): typeof fetch {
    if (this.options.fetch) return this.options.fetch;
    if (this.options.localAiGateway && context.userId) {
      return createLocalAiGatewayFetch({
        transport: this.options.localAiGateway,
        userId: context.userId,
        baseFetch: dispatcherFetch,
      });
    }
    return dispatcherFetch;
  }

  private async discoverGatewayImageModels(
    baseUrl: string,
    context: AdapterContext,
  ): Promise<string[]> {
    context.signal.throwIfAborted();
    const signal = deadlineSignal(MODELS_PROBE_TIMEOUT_MS, context.signal);
    const trimmedKey = this.options.apiKey?.trim();
    let response: Response;
    try {
      response = await this.gatewayFetch(context)(`${baseUrl}/models`, {
        method: "GET",
        headers: {
          Accept: "application/json",
          ...this.options.headers,
          ...(trimmedKey ? { Authorization: `Bearer ${trimmedKey}` } : {}),
        },
        signal,
        redirect: "error",
      });
    } catch {
      context.signal.throwIfAborted();
      return [];
    }
    if (!response.ok) {
      void bestEffort("cancel failed gateway models probe", response.body?.cancel());
      return [];
    }
    let body: unknown;
    try {
      body = JSON.parse(
        new TextDecoder().decode(await readBodyCapped(response, MAX_MODELS_PROBE_BYTES, signal)),
      );
    } catch {
      context.signal.throwIfAborted();
      return [];
    }
    return selectAvailableImageModels(body);
  }

  async generateImage(
    input: MediaGenerationInput,
    context: AdapterContext,
  ): Promise<GeneratedMedia> {
    const parsedPrompt = mediaPromptSchema.safeParse({ prompt: input.prompt });
    if (!parsedPrompt.success) throw new MediaGenerationError("invalid_input");
    const requestedModel = input.model?.trim();
    if (requestedModel !== undefined && requestedModel !== "" && !isMediaModelId(requestedModel)) {
      throw new MediaGenerationError("invalid_input");
    }
    const explicitModel = requestedModel && requestedModel !== "" ? requestedModel : undefined;
    const configuredModel = this.options.imageModel?.trim() || undefined;
    const aspectRatio = normalizeAspectRatio(input.aspectRatio);
    const baseUrl = this.resolvedBaseUrl();

    if (explicitModel) {
      return this.generateWithModel(
        baseUrl,
        explicitModel,
        parsedPrompt.data.prompt,
        aspectRatio,
        context,
      );
    }

    if (
      configuredModel &&
      !this.options.defaultImageModel &&
      looksLikeImageModelId(configuredModel)
    ) {
      return this.generateWithModel(
        baseUrl,
        configuredModel,
        parsedPrompt.data.prompt,
        aspectRatio,
        context,
      );
    }

    const discovered = await this.discoverGatewayImageModels(baseUrl, context);
    const candidates =
      discovered.length > 0
        ? discovered.slice(0, MAX_AUTO_MODEL_ATTEMPTS)
        : COMPATIBLE_DEFAULT_IMAGE_MODELS.slice(0, MAX_AUTO_MODEL_ATTEMPTS).map(
            (entry) => entry.id,
          );

    let lastError: unknown;
    for (const candidate of candidates) {
      try {
        return await this.generateWithModel(
          baseUrl,
          candidate,
          parsedPrompt.data.prompt,
          aspectRatio,
          context,
        );
      } catch (error) {
        context.signal.throwIfAborted();
        lastError = error;
        if (
          !(error instanceof MediaGenerationError) ||
          error.code !== "provider_failure" ||
          transportFailures.has(error)
        ) {
          throw error;
        }
      }
    }
    throw lastError instanceof Error ? lastError : new MediaGenerationError("provider_failure");
  }

  async editImage(
    input: MediaGenerationInput & { reference: Uint8Array },
    context: AdapterContext,
  ): Promise<GeneratedMedia> {
    const model = input.model?.trim() || this.options.imageModel?.trim();
    if (!model || !isMediaModelId(model)) throw new MediaGenerationError("invalid_input");
    return requestImagesApiImage(
      {
        endpoint: `${this.resolvedBaseUrl()}/images/edits`,
        apiKey: this.options.apiKey,
        headers: this.options.headers,
        model,
        prompt: input.prompt,
        reference: input.reference,
        extraBody: { size: aspectRatioToImageSize(input.aspectRatio) ?? "1536x1024" },
        fetch: this.gatewayFetch(context),
        resolveHostname: this.options.resolveHostname,
      },
      context,
    );
  }

  private async generateWithModel(
    baseUrl: string,
    model: string,
    prompt: string,
    aspectRatio: string | undefined,
    context: AdapterContext,
  ): Promise<GeneratedMedia> {
    if (prefersChatImageProtocol(model)) {
      try {
        return await this.requestChatCompletionsImage(baseUrl, model, prompt, aspectRatio, context);
      } catch (error) {
        if (!(error instanceof UnsupportedImageEndpointError)) throw error;
        return this.requestStandardImagesEndpoint(baseUrl, model, prompt, aspectRatio, context);
      }
    }

    const status = await this.probeImagesOrGenerate(baseUrl, model, prompt, aspectRatio, context);
    if (status) return status;
    return this.requestChatCompletionsImage(baseUrl, model, prompt, aspectRatio, context);
  }

  private async requestStandardImagesEndpoint(
    baseUrl: string,
    model: string,
    prompt: string,
    aspectRatio: string | undefined,
    context: AdapterContext,
  ): Promise<GeneratedMedia> {
    const size = aspectRatioToImageSize(aspectRatio);
    return requestImagesApiImage(
      {
        endpoint: `${baseUrl}/images/generations`,
        apiKey: this.options.apiKey,
        headers: this.options.headers,
        model,
        prompt,
        extraBody: {
          ...(size ? { size } : {}),
          ...(aspectRatio && !/^\d+x\d+$/i.test(aspectRatio) ? { aspect_ratio: aspectRatio } : {}),
        },
        fetch: this.gatewayFetch(context),
        resolveHostname: this.options.resolveHostname,
      },
      context,
    );
  }

  private async probeImagesOrGenerate(
    baseUrl: string,
    model: string,
    prompt: string,
    aspectRatio: string | undefined,
    context: AdapterContext,
  ): Promise<GeneratedMedia | null> {
    context.signal.throwIfAborted();
    const signal = deadlineSignal(IMAGE_DEADLINE_MS, context.signal);
    const size = aspectRatioToImageSize(aspectRatio);
    const trimmedKey = this.options.apiKey?.trim();
    let response: Response;
    try {
      response = await this.gatewayFetch(context)(`${baseUrl}/images/generations`, {
        method: "POST",
        headers: {
          ...this.options.headers,
          ...(trimmedKey ? { Authorization: `Bearer ${trimmedKey}` } : {}),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          prompt,
          n: 1,
          ...(size ? { size } : {}),
          ...(aspectRatio && !/^\d+x\d+$/i.test(aspectRatio) ? { aspect_ratio: aspectRatio } : {}),
        }),
        signal,
        redirect: "error",
      });
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof ResponseTooLargeError) {
        throw new MediaGenerationError("output_limit");
      }
      const failure = new MediaGenerationError("provider_failure");
      transportFailures.add(failure);
      throw failure;
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      void bestEffort("cancel unsupported images response", response.body?.cancel());
      return null;
    }
    if (!response.ok) {
      void bestEffort("cancel failed images response", response.body?.cancel());
      throw mediaHttpError(response.status);
    }
    return requestImagesApiImage(
      {
        endpoint: `${baseUrl}/images/generations`,
        apiKey: this.options.apiKey,
        headers: this.options.headers,
        model,
        prompt,
        fetch: async () => response,
        resolveHostname: this.options.resolveHostname,
      },
      context,
    );
  }

  private async requestChatCompletionsImage(
    baseUrl: string,
    model: string,
    prompt: string,
    aspectRatio: string | undefined,
    context: AdapterContext,
  ): Promise<GeneratedMedia> {
    context.signal.throwIfAborted();
    const signal = deadlineSignal(IMAGE_DEADLINE_MS, context.signal);
    const trimmedKey = this.options.apiKey?.trim();
    const endpoint = `${baseUrl}/chat/completions`;
    const send = (payload: Record<string, unknown>) =>
      this.gatewayFetch(context)(endpoint, {
        method: "POST",
        headers: {
          ...this.options.headers,
          ...(trimmedKey ? { Authorization: `Bearer ${trimmedKey}` } : {}),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal,
        redirect: "error",
      });

    let response: Response;
    let body: unknown;
    let headerRequestId: string | undefined;
    try {
      const richPayload: Record<string, unknown> = {
        model,
        messages: [{ role: "user", content: prompt }],
        modalities: ["text", "image"],
        ...(aspectRatio ? { image_config: { aspect_ratio: aspectRatio } } : {}),
      };
      response = await send(richPayload);
      if (response.status === 400) {
        void bestEffort("cancel rejected rich chat image payload", response.body?.cancel());
        response = await send({
          model,
          messages: [
            {
              role: "user",
              content: aspectRatio ? `${prompt}\nAspect ratio: ${aspectRatio}` : prompt,
            },
          ],
        });
      }
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        void bestEffort("cancel unsupported chat image endpoint", response.body?.cancel());
        throw new UnsupportedImageEndpointError();
      }
      if (!response.ok) {
        void bestEffort("cancel failed chat image response", response.body?.cancel());
        throw mediaHttpError(response.status);
      }
      headerRequestId = response.headers.get("x-request-id")?.trim() || undefined;
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof UnsupportedImageEndpointError || error instanceof MediaGenerationError) {
        throw error;
      }
      if (error instanceof ResponseTooLargeError) {
        throw new MediaGenerationError("output_limit");
      }
      const failure = new MediaGenerationError("provider_failure");
      transportFailures.add(failure);
      throw failure;
    }

    try {
      body = JSON.parse(
        new TextDecoder().decode(
          await readBodyCapped(response, MAX_CHAT_IMAGE_RESPONSE_BYTES, signal),
        ),
      );
    } catch (error) {
      context.signal.throwIfAborted();
      throw new MediaGenerationError(
        error instanceof ResponseTooLargeError ? "output_limit" : "provider_failure",
      );
    }

    const extracted = extractImageFromChatCompletion(body);
    if (!extracted) throw new MediaGenerationError("provider_failure");
    let bytes: Uint8Array;
    if (extracted.b64) {
      bytes = decodeBase64Image(extracted.b64);
    } else if (extracted.url) {
      try {
        const downloaded = await fetchSafeWebBytes(extracted.url, {
          fetch: this.options.fetch,
          resolveHostname: this.options.resolveHostname,
          signal,
          maxBytes: ATTACHMENT_MAX_BYTES,
          maxRedirects: 0,
          timeoutMs: IMAGE_DOWNLOAD_TIMEOUT_MS,
        });
        bytes = downloaded.body;
      } catch (error) {
        context.signal.throwIfAborted();
        throw new MediaGenerationError(
          error instanceof ResponseTooLargeError ? "output_limit" : "provider_failure",
        );
      }
    } else {
      throw new MediaGenerationError("provider_failure");
    }

    const detectedMime = detectImageMimeType(bytes);
    if (
      detectedMime !== "image/png" &&
      detectedMime !== "image/jpeg" &&
      detectedMime !== "image/webp"
    ) {
      throw new MediaGenerationError("provider_failure");
    }
    const bodyObj = body as { id?: unknown; request_id?: unknown };
    const rawRequestId =
      (typeof bodyObj.request_id === "string" && bodyObj.request_id.trim()) ||
      (typeof bodyObj.id === "string" && bodyObj.id.trim()) ||
      headerRequestId;
    const output: GeneratedMedia = {
      bytes,
      mimeType: detectedMime,
      ...(rawRequestId ? { requestId: rawRequestId } : {}),
    };
    validateGeneratedMedia(output, "image");
    return output;
  }

  async generateVideo(): Promise<MediaVideoJob> {
    throw new MediaGenerationError("unsupported");
  }

  async pollVideo(): Promise<MediaVideoJob> {
    throw new MediaGenerationError("unsupported");
  }
}
