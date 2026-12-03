import { VoiceAccountError } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceProviderRefusedError } from "../../../voice/voice-http.js";
import { Ai33VoiceProvider } from "./ai33-voice.js";

const context = {
  operationId: "voice",
  traceId: "voice",
  spaceId: "w",
  userId: "u",
  signal: new AbortController().signal,
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Ai33VoiceProvider", () => {
  it("verifies keys against /v1/credits and maps 401 rejections", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ success: true, credits: 1200 }))
      .mockResolvedValueOnce(
        Response.json(
          { success: false, message: "Unauthorized or not enough credits" },
          { status: 401 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const provider = new Ai33VoiceProvider();
    await expect(provider.verify("valid-key", context)).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://api.ai33.pro/v1/credits",
      expect.objectContaining({ headers: { "xi-api-key": "valid-key" } }),
    );

    const rejected = await provider.verify("bad-key", context);
    expect(rejected.ok).toBe(false);
    expect(rejected.code).toBe("VOICE_KEY_REJECTED");
  });

  it("lists sub-provider models and fetches scoped or default voices", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      );
      const sub = url.searchParams.get("provider");
      const page = url.searchParams.get("page");
      if (sub === "vbee" && page === "1") {
        return Response.json({
          success: true,
          data: [
            { voice_id: "vbee_1", name: "Ngoc Huyen", language: "Vietnamese", gender: "female" },
          ],
          pagination: { page: 1, page_size: 100, total: 2, has_more: true },
        });
      }
      if (sub === "vbee" && page === "2") {
        return Response.json({
          success: true,
          data: [{ voice_id: "vbee_2", name: "Minh Quan", language: "Vietnamese", gender: "male" }],
          pagination: { page: 2, page_size: 100, total: 2, has_more: false },
        });
      }
      return Response.json({
        success: true,
        data: sub === "clone" ? [{ voice_id: "clone_1", name: "My Clone" }] : [],
        pagination: { page: 1, page_size: 50, total: 0, has_more: false },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = new Ai33VoiceProvider();
    const models = await provider.listModels("k", context);
    expect(models.map((m) => m.id)).toContain("vbee");
    expect(models.map((m) => m.id)).toContain("custom");

    await expect(provider.listVoices("k", context, { model: "custom" })).resolves.toEqual([]);

    const vbeeVoices = await provider.listVoices("k", context, { model: "vbee" });
    expect(vbeeVoices.map((v) => v.id)).toEqual(["vbee_1", "vbee_2"]);

    const defaultVoices = await provider.listVoices("k", context);
    expect(defaultVoices.map((v) => v.id)).toEqual(["clone_1", "vbee_1"]);
  });

  it("surfaces 401 when listing default voices", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ success: false, message: "Unauthorized" }, { status: 401 }),
        ),
    );
    await expect(new Ai33VoiceProvider().listVoices("bad", context)).rejects.toBeInstanceOf(
      VoiceAccountError,
    );
  });

  it("posts FormData to /v3/text-to-speech, polls /v1/task, and downloads CDN audio without leaking the key", async () => {
    vi.useFakeTimers();
    const mp3Bytes = Uint8Array.from([0x49, 0x44, 0x33, 0x03]);
    let taskChecks = 0;
    const requests: Array<{ url: string; headers: Headers; form?: FormData }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(input, init);
        const url = req.url;
        const form = req.method === "POST" ? await req.formData() : undefined;
        requests.push({ url, headers: req.headers, form });

        if (url === "https://api.ai33.pro/v3/text-to-speech") {
          return Response.json({ success: true, task_id: "task-abc" });
        }
        if (url === "https://api.ai33.pro/v1/task/task-abc") {
          taskChecks += 1;
          if (taskChecks === 1) {
            return Response.json({ id: "task-abc", status: "doing", progress: 40 });
          }
          return Response.json({
            id: "task-abc",
            status: "done",
            metadata: {
              audio_url: "https://cdn.ai33.pro/v3/tts/task-abc.mp3",
            },
          });
        }
        if (url === "https://cdn.ai33.pro/v3/tts/task-abc.mp3") {
          return new Response(mp3Bytes, { headers: { "content-type": "audio/mpeg" } });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    const provider = new Ai33VoiceProvider();
    const pending = provider.synthesize(
      { apiKey: "secret-key", voiceId: "minimax_male-qn-qingse", text: "Xin chao." },
      context,
    );
    await vi.advanceTimersByTimeAsync(600);
    const clip = await pending;

    expect(clip).toEqual({
      bytes: mp3Bytes,
      mimeType: "audio/mpeg",
      providerRequestId: "task-abc",
    });

    const createReq = requests[0]!;
    expect(createReq.headers.get("xi-api-key")).toBe("secret-key");
    expect(createReq.form?.get("text")).toBe("Xin chao.");
    expect(createReq.form?.get("voice_id")).toBe("minimax_male-qn-qingse");
    expect(createReq.form?.get("speed")).toBe("1");
    expect(createReq.form?.get("with_transcript")).toBe("false");

    const downloadReq = requests.at(-1)!;
    expect(downloadReq.url).toBe("https://cdn.ai33.pro/v3/tts/task-abc.mp3");
    expect(downloadReq.headers.get("xi-api-key")).toBeNull();
  });

  it("forwards a clamped custom reading speed in the TTS FormData", async () => {
    vi.useFakeTimers();
    const forms: FormData[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.method === "POST") {
          forms.push(await req.formData());
          return Response.json({ success: true, task_id: "task-spd" });
        }
        if (req.url === "https://api.ai33.pro/v1/task/task-spd") {
          return Response.json({
            id: "task-spd",
            status: "done",
            metadata: { audio_url: "https://cdn.ai33.pro/v3/tts/task-spd.mp3" },
          });
        }
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": "audio/mpeg" },
        });
      }),
    );

    const pending = new Ai33VoiceProvider().synthesize(
      { apiKey: "secret-key", voiceId: "edge_en-GB-RyanNeural", text: "Hello.", speed: 1.25 },
      context,
    );
    await vi.advanceTimersByTimeAsync(600);
    await pending;

    expect(forms[0]?.get("speed")).toBe("1.25");
  });

  it("rejects immediately when the synthesis task fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ success: true, task_id: "task-fail" }))
        .mockResolvedValueOnce(
          Response.json({ id: "task-fail", status: "error", message: "Voice generation failed" }),
        ),
    );

    await expect(
      new Ai33VoiceProvider().synthesize(
        { apiKey: "secret-key", voiceId: "vbee_1", text: "Hello" },
        context,
      ),
    ).rejects.toBeInstanceOf(VoiceProviderRefusedError);
  });
});
