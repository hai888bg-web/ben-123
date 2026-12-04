import type { AdapterContext } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalAiGatewayRequest } from "../../../network/local-ai-gateway-fetch.js";
import {
  COMPATIBLE_DEFAULT_IMAGE_MODELS,
  extractImageFromChatCompletion,
  OpenAICompatibleMediaGenerationProvider,
} from "./openai-compatible-media.js";

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0u8AAAAASUVORK5CYII=";

const context: AdapterContext = {
  operationId: "op",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};

const savedLoopbackHost = process.env.RAKAZO_LOOPBACK_HOST;
afterEach(() => {
  if (savedLoopbackHost === undefined) delete process.env.RAKAZO_LOOPBACK_HOST;
  else process.env.RAKAZO_LOOPBACK_HOST = savedLoopbackHost;
});

describe("OpenAICompatibleMediaGenerationProvider", () => {
  it("calls /images/generations with model override, aspect ratio size, and returns requestId", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      expect(body).toMatchObject({
        model: "custom-image-v2",
        prompt: "mountain sunrise",
        size: "1536x1024",
        aspect_ratio: "16:9",
      });
      return new Response(
        JSON.stringify({
          id: "req-img-01",
          data: [{ b64_json: PNG_1X1 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const provider = new OpenAICompatibleMediaGenerationProvider({
      baseUrl: "https://gateway.example.test/v1",
      apiKey: "sk-test-fake-key",
      imageModel: "gpt-image-1",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const out = await provider.generateImage(
      { prompt: "mountain sunrise", aspectRatio: "16:9", model: "custom-image-v2" },
      context,
    );
    expect(out.mimeType).toBe("image/png");
    expect(out.bytes.byteLength).toBeGreaterThan(0);
    expect(out.requestId).toBe("req-img-01");
  });

  it("extracts base64 images and requestId from multimodal /chat/completions gateways and rewrites loopback host", async () => {
    process.env.RAKAZO_LOOPBACK_HOST = "host.docker.internal";
    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(
        JSON.stringify({
          id: "chatcmpl-gateway-99",
          choices: [
            {
              message: {
                role: "assistant",
                content: `![generated](data:image/png;base64,${PNG_1X1})`,
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const provider = new OpenAICompatibleMediaGenerationProvider({
      baseUrl: "http://127.0.0.1:9000/v1",
      apiKey: "sk-test-fake-key",
      imageModel: "gemini-2.5-flash-image",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const out = await provider.generateImage(
      { prompt: "studio portrait", aspectRatio: "9:16" },
      context,
    );
    expect(urls).toEqual(["http://host.docker.internal:9000/v1/chat/completions"]);
    expect(out.mimeType).toBe("image/png");
    expect(out.requestId).toBe("chatcmpl-gateway-99");
  });

  it("falls back to /chat/completions when /images/generations returns 404", async () => {
    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/images/generations")) {
        return new Response("not found", { status: 404 });
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-fallback-1",
          choices: [
            {
              message: {
                images: [{ image_url: { url: `data:image/png;base64,${PNG_1X1}` } }],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const provider = new OpenAICompatibleMediaGenerationProvider({
      baseUrl: "https://gateway.example.test/v1",
      apiKey: "sk-test-fake-key",
      imageModel: "custom-image-model",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const out = await provider.generateImage({ prompt: "fallback image" }, context);
    expect(urls).toEqual([
      "https://gateway.example.test/v1/images/generations",
      "https://gateway.example.test/v1/chat/completions",
    ]);
    expect(out.requestId).toBe("chatcmpl-fallback-1");
  });

  it("routes loopback gateway requests through localAiGateway with context.userId", async () => {
    process.env.RAKAZO_LOOPBACK_HOST = "host.docker.internal";
    const captured: LocalAiGatewayRequest[] = [];
    const localAiGateway = vi.fn(async (request: LocalAiGatewayRequest) => {
      captured.push(request);
      return new Response(
        JSON.stringify({
          id: "req-tunnel-01",
          data: [{ b64_json: PNG_1X1 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const provider = new OpenAICompatibleMediaGenerationProvider({
      baseUrl: "http://127.0.0.1:8317/v1",
      apiKey: "sk-local-gateway",
      imageModel: "gpt-image-2.5",
      localAiGateway,
    });

    const ownerContext: AdapterContext = {
      ...context,
      userId: "user-trang-owner",
    };
    const out = await provider.generateImage(
      { prompt: "bot Trang banner", aspectRatio: "16:9" },
      ownerContext,
    );

    expect(out.mimeType).toBe("image/png");
    expect(out.requestId).toBe("req-tunnel-01");
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      userId: "user-trang-owner",
      url: "http://127.0.0.1:8317/v1/images/generations",
      method: "POST",
    });
    expect(captured[0]?.headers.authorization).toBe("Bearer sk-local-gateway");
    const payload = JSON.parse(new TextDecoder().decode(captured[0]?.body));
    expect(payload).toMatchObject({
      model: "gpt-image-2.5",
      prompt: "bot Trang banner",
      size: "1536x1024",
    });
  });

  it("edits through the same configured local image gateway, preserving reference bytes", async () => {
    const reference = new Uint8Array([255, 216, 10, 20, 255, 217]);
    const localAiGateway = vi.fn(async (request: LocalAiGatewayRequest) => {
      expect(request.url).toBe("http://127.0.0.1:8317/v1/images/edits");
      expect(request.userId).toBe("user-trang-owner");
      expect(request.method).toBe("POST");
      expect(request.headers.authorization).toBe("Bearer sk-local-gateway");
      const parsed = await new Response(request.body ? new Uint8Array(request.body) : undefined, {
        headers: { "Content-Type": request.headers["content-type"]! },
      }).formData();
      expect(parsed.get("model")).toBe("gpt-image-2.5");
      const image = parsed.get("image");
      expect(image).toBeInstanceOf(Blob);
      expect(new Uint8Array(await (image as Blob).arrayBuffer())).toEqual(reference);
      return new Response(JSON.stringify({ id: "req-edit-01", data: [{ b64_json: PNG_1X1 }] }));
    });
    const provider = new OpenAICompatibleMediaGenerationProvider({
      baseUrl: "http://127.0.0.1:8317/v1",
      apiKey: "sk-local-gateway",
      imageModel: "gpt-image-2.5",
      localAiGateway,
    });
    const result = await provider.editImage(
      { prompt: "Edit the reference frame", reference, aspectRatio: "16:9" },
      { ...context, userId: "user-trang-owner" },
    );
    expect(result.requestId).toBe("req-edit-01");
    expect(localAiGateway).toHaveBeenCalledTimes(1);
  });

  it("auto-discovers gpt-image-2.5 from /models when only a chat model or no image model is configured", async () => {
    expect(COMPATIBLE_DEFAULT_IMAGE_MODELS.map((entry) => entry.id)).toEqual([
      "gpt-image-2.5",
      "gpt-image-2",
      "gpt-image-1.5",
      "gpt-image-1",
      "gemini-2.5-flash-image",
      "gemini-3.1-flash-image",
      "gemini-3-pro-image-preview",
      "dall-e-3",
    ]);

    const calls: Array<{ url: string; method: string; model?: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/models")) {
        calls.push({ url, method });
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              { id: "gpt-6-sol" },
              { id: "gemini-3-flash" },
              { id: "gemini-3.1-flash-image" },
              { id: "gpt-image-2.5" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      calls.push({ url, method, model: body.model });
      return new Response(
        JSON.stringify({
          id: "req-discovered-25",
          data: [{ b64_json: PNG_1X1 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const providerWithChatModel = new OpenAICompatibleMediaGenerationProvider({
      baseUrl: "http://127.0.0.1:8317/v1",
      apiKey: "sk-test-fake-key",
      imageModel: "gpt-6-sol",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const first = await providerWithChatModel.generateImage({ prompt: "product poster" }, context);
    expect(first.mimeType).toBe("image/png");
    expect(first.requestId).toBe("req-discovered-25");

    const providerWithoutImageModel = new OpenAICompatibleMediaGenerationProvider({
      baseUrl: "http://127.0.0.1:8317/v1",
      apiKey: "sk-test-fake-key",
      fetch: fetchMock as unknown as typeof fetch,
    });
    const second = await providerWithoutImageModel.generateImage(
      { prompt: "second poster" },
      context,
    );
    expect(second.mimeType).toBe("image/png");

    expect(calls).toEqual([
      { url: "http://127.0.0.1:8317/v1/models", method: "GET" },
      {
        url: "http://127.0.0.1:8317/v1/images/generations",
        method: "POST",
        model: "gpt-image-2.5",
      },
      { url: "http://127.0.0.1:8317/v1/models", method: "GET" },
      {
        url: "http://127.0.0.1:8317/v1/images/generations",
        method: "POST",
        model: "gpt-image-2.5",
      },
    ]);
  });

  it("reads images from choices[0].message.images for gemini-3.1-flash-image and message.images variants", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      expect(body).toMatchObject({
        model: "gemini-3.1-flash-image",
        modalities: ["text", "image"],
      });
      return new Response(
        JSON.stringify({
          id: "chatcmpl-gemini-31",
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                images: [
                  {
                    type: "image_url",
                    image_url: { url: `data:image/png;base64,${PNG_1X1}` },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const provider = new OpenAICompatibleMediaGenerationProvider({
      baseUrl: "http://127.0.0.1:8317/v1",
      apiKey: "sk-test-fake-key",
      imageModel: "gemini-3.1-flash-image",
      fetch: fetchMock as unknown as typeof fetch,
    });

    const out = await provider.generateImage({ prompt: "minimal icon" }, context);
    expect(out.mimeType).toBe("image/png");
    expect(out.requestId).toBe("chatcmpl-gemini-31");

    expect(
      extractImageFromChatCompletion({
        choices: [{ message: { images: [{ url: `data:image/png;base64,${PNG_1X1}` }] } }],
      }),
    ).toEqual({ b64: PNG_1X1 });
    expect(
      extractImageFromChatCompletion({
        choices: [{ message: { images: [{ b64_json: PNG_1X1 }] } }],
      }),
    ).toEqual({ b64: PNG_1X1 });
  });
});
