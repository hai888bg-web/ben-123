import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import { FORBIDDEN_LOCAL_AI_PORTS } from "../computers/host/host-computer-protocol.js";
import type { LocalAiGatewayRequest } from "./local-ai-gateway-fetch.js";
import {
  createLocalAiGatewayFetch,
  isBlockedNonLoopbackGatewayUrl,
  LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES,
  resolveLocalAiGatewayTargetUrl,
  validateLocalAiGatewayUrl,
} from "./local-ai-gateway-fetch.js";

describe("resolveLocalAiGatewayTargetUrl", () => {
  const env = { RAKAZO_LOOPBACK_HOST: "host.docker.internal" };

  it("normalizes loopback and configured host.docker.internal http URLs to 127.0.0.1 or [::1]", () => {
    expect(resolveLocalAiGatewayTargetUrl("http://127.0.0.1:8317/v1/models", env)?.href).toBe(
      "http://127.0.0.1:8317/v1/models",
    );
    expect(
      resolveLocalAiGatewayTargetUrl("http://localhost:8317/v1/chat/completions#frag", env)?.href,
    ).toBe("http://127.0.0.1:8317/v1/chat/completions");
    expect(
      resolveLocalAiGatewayTargetUrl("http://host.docker.internal:8317/v1/responses", env)?.href,
    ).toBe("http://127.0.0.1:8317/v1/responses");
    expect(resolveLocalAiGatewayTargetUrl("http://[::1]:8317/v1/models", env)?.href).toBe(
      "http://[::1]:8317/v1/models",
    );
  });

  it("returns null for https, credentials, invalid URLs, or non-loopback hosts", () => {
    expect(resolveLocalAiGatewayTargetUrl("https://127.0.0.1:8317/v1/models", env)).toBeNull();
    expect(
      resolveLocalAiGatewayTargetUrl("http://user:pass@127.0.0.1:8317/v1/models", env),
    ).toBeNull();
    expect(resolveLocalAiGatewayTargetUrl("not-a-url", env)).toBeNull();
    expect(
      resolveLocalAiGatewayTargetUrl("https://api.example.com/v1/chat/completions", env),
    ).toBeNull();
    expect(
      resolveLocalAiGatewayTargetUrl("http://host.docker.internal:8317/v1/models", {
        RAKAZO_LOOPBACK_HOST: "",
      }),
    ).toBeNull();
  });
});

describe("validateLocalAiGatewayUrl", () => {
  it("accepts allowed ports, prefixes, methods, and messages?beta=true", () => {
    const validCases: Array<[string, string]> = [
      ["http://127.0.0.1:8317/models", "GET"],
      ["http://127.0.0.1:8317/v1/models", "GET"],
      ["http://127.0.0.1:11434/api/v1/models", "GET"],
      ["http://127.0.0.1:8317/v1/openai/models", "GET"],
      ["http://127.0.0.1:8317/openai/v1/models", "GET"],
      ["http://127.0.0.1:8317/v1beta/openai/models", "GET"],
      ["http://127.0.0.1:8317/v1/chat/completions", "POST"],
      ["http://127.0.0.1:8317/v1/responses", "POST"],
      ["http://127.0.0.1:8317/v1/messages", "POST"],
      ["http://127.0.0.1:8317/v1/messages?beta=true", "POST"],
      ["http://127.0.0.1:8317/messages?beta=true", "POST"],
      ["http://127.0.0.1:8317/v1/images/generations", "POST"],
      ["http://127.0.0.1:8317/v1/images/edits", "POST"],
    ];
    for (const [href, method] of validCases) {
      expect(() => validateLocalAiGatewayUrl(new URL(href), method)).not.toThrow();
    }
  });

  it("rejects missing ports, privileged ports, and forbidden internal ports", () => {
    expect(() => validateLocalAiGatewayUrl(new URL("http://127.0.0.1/v1/models"), "GET")).toThrow(
      new TypeError("Blocked disallowed local AI gateway port or path."),
    );
    expect(() =>
      validateLocalAiGatewayUrl(new URL("http://127.0.0.1:1023/v1/models"), "GET"),
    ).toThrow(TypeError);

    for (const port of FORBIDDEN_LOCAL_AI_PORTS) {
      expect(() =>
        validateLocalAiGatewayUrl(new URL(`http://127.0.0.1:${port}/v1/models`), "GET"),
      ).toThrow("Blocked disallowed local AI gateway port or path.");
    }
  });

  it("rejects disallowed paths, method mismatches, encoded characters, and extra query strings", () => {
    const invalidCases: Array<[string, string]> = [
      ["http://127.0.0.1:8317/admin", "GET"],
      ["http://127.0.0.1:8317/v1/files", "GET"],
      ["http://127.0.0.1:8317/v1/%6dodels", "GET"],
      ["http://127.0.0.1:8317/v1/@models", "GET"],
      ["http://127.0.0.1:8317/v1/models", "POST"],
      ["http://127.0.0.1:8317/v1/chat/completions", "GET"],
      ["http://127.0.0.1:8317/v1/images/edits", "GET"],
      ["http://127.0.0.1:8317/v1/images/edits?beta=true", "POST"],
      ["http://127.0.0.1:8317/v1/chat/completions", "DELETE"],
      ["http://127.0.0.1:8317/v1/models?beta=true", "GET"],
      ["http://127.0.0.1:8317/v1/messages?foo=1", "POST"],
    ];
    for (const [href, method] of invalidCases) {
      expect(() => validateLocalAiGatewayUrl(new URL(href), method)).toThrow(
        "Blocked disallowed local AI gateway port or path.",
      );
    }
  });
});

describe("isBlockedNonLoopbackGatewayUrl & SSRF protection", () => {
  const env = { RAKAZO_LOOPBACK_HOST: "host.docker.internal" };

  it("blocks private IPv4/IPv6 ranges, .local/.internal domains, and single-label Docker hosts", () => {
    const blockedUrls = [
      "http://0.0.0.0:8317/v1/models",
      "http://10.0.0.5:8000/v1/models",
      "http://172.16.0.1:8000/v1/models",
      "http://172.31.255.254:8000/v1/models",
      "http://192.168.1.15:8000/v1/models",
      "http://169.254.169.254/latest/meta-data",
      "http://192.0.0.1:8000/v1/models",
      "http://100.64.10.2:8000/v1/models",
      "http://[::]:8000/v1/models",
      "http://[fc00::1]:8000/v1/models",
      "http://[fd12:3456::1]:8000/v1/models",
      "http://[fe80::1]:8000/v1/models",
      "http://[::ffff:10.0.0.5]:8000/v1/models",
      "http://postgres:5432/v1/models",
      "http://mcp-server:8080/v1/models",
      "http://trang-research:8080/v1/models",
      "http://duy-channel-console:3000/v1/models",
      "http://api:3100/v1/models",
      "http://redis:6379/v1/models",
      "http://service.local:8080/v1/models",
      "http://metadata.internal/v1/models",
      "https://127.0.0.1:8317/v1/models",
      "http://127.0.0.2:8317/v1/models",
    ];
    for (const url of blockedUrls) {
      expect(isBlockedNonLoopbackGatewayUrl(url, env), url).toBe(true);
    }

    expect(isBlockedNonLoopbackGatewayUrl("http://127.0.0.1:8317/v1/models", env)).toBe(false);
    expect(isBlockedNonLoopbackGatewayUrl("http://host.docker.internal:8317/v1/models", env)).toBe(
      false,
    );
    expect(isBlockedNonLoopbackGatewayUrl("https://api.example.com/v1/chat/completions", env)).toBe(
      false,
    );
    expect(isBlockedNonLoopbackGatewayUrl("https://172.15.0.1/v1/models", env)).toBe(false);
    expect(isBlockedNonLoopbackGatewayUrl("https://172.32.0.1/v1/models", env)).toBe(false);
  });

  it("throws TypeError immediately on private VPS targets without calling transport or baseFetch", async () => {
    const transport = vi.fn();
    const baseFetch = vi.fn();
    const safeFetch = createLocalAiGatewayFetch({
      transport,
      userId: "user-1",
      baseFetch,
      env,
    });

    await expect(safeFetch("http://trang-research:8000/v1/models")).rejects.toThrow(
      new TypeError("Private network addresses are not allowed for AI Gateway connections."),
    );
    await expect(safeFetch("http://10.20.30.40:8317/v1/models")).rejects.toThrow(
      new TypeError("Private network addresses are not allowed for AI Gateway connections."),
    );
    expect(transport).not.toHaveBeenCalled();
    expect(baseFetch).not.toHaveBeenCalled();
  });

  it("requires userId and rejects raw path traversal before calling transport", async () => {
    const transport = vi.fn();
    const baseFetch = vi.fn();
    const unauthedFetch = createLocalAiGatewayFetch({ transport, baseFetch, env });

    await expect(unauthedFetch("http://127.0.0.1:8317/v1/models")).rejects.toThrow(
      new TypeError("Local AI gateway requires an authenticated user."),
    );

    const authedFetch = createLocalAiGatewayFetch({
      transport,
      userId: "user-1",
      baseFetch,
      env,
    });
    await expect(authedFetch("http://127.0.0.1:8317/admin/../v1/models")).rejects.toThrow(
      new TypeError("Blocked disallowed local AI gateway port or path."),
    );
    await expect(authedFetch("http://127.0.0.1:5432/v1/models")).rejects.toThrow(
      new TypeError("Blocked disallowed local AI gateway port or path."),
    );
    expect(transport).not.toHaveBeenCalled();
    expect(baseFetch).not.toHaveBeenCalled();
  });

  it("passes public https URLs straight through to baseFetch", async () => {
    const transport = vi.fn();
    const baseFetch = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    const safeFetch = createLocalAiGatewayFetch({
      transport,
      userId: "user-1",
      baseFetch,
      env,
    });

    const response = await safeFetch("https://api.example.com/v1/chat/completions", {
      method: "POST",
      body: '{"model":"x"}',
    });
    expect(response.status).toBe(200);
    expect(transport).not.toHaveBeenCalled();
    expect(baseFetch).toHaveBeenCalledTimes(1);
  });
});

describe("createLocalAiGatewayFetch streaming & request handling", () => {
  const env = { RAKAZO_LOOPBACK_HOST: "host.docker.internal" };

  it("routes host.docker.internal to canonical 127.0.0.1, preserves auth headers, and streams SSE chunks", async () => {
    let captured: LocalAiGatewayRequest | undefined;
    const gate = deferred<void>();

    const safeFetch = createLocalAiGatewayFetch({
      userId: "user-42",
      env,
      transport: async (request) => {
        captured = request;
        return {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            connection: "keep-alive",
          },
          body: (async function* () {
            yield new TextEncoder().encode("data: first\n\n");
            await gate.promise;
            yield new TextEncoder().encode("data: [DONE]\n\n");
          })(),
        };
      },
    });

    const response = await safeFetch(
      new URL("http://host.docker.internal:8317/v1/chat/completions"),
      {
        method: "POST",
        headers: new Headers({
          Authorization: "Bearer sk-user-local",
          "X-Api-Key": "custom-key",
          "Content-Type": "application/json",
          Connection: "keep-alive",
        }),
        body: JSON.stringify({ model: "local-m", stream: true }),
      },
    );

    expect(captured).toBeDefined();
    expect(captured?.userId).toBe("user-42");
    expect(captured?.url).toBe("http://127.0.0.1:8317/v1/chat/completions");
    expect(captured?.headers).toEqual({
      authorization: "Bearer sk-user-local",
      "x-api-key": "custom-key",
      "content-type": "application/json",
    });
    expect(new TextDecoder().decode(captured?.body)).toBe('{"model":"local-m","stream":true}');
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("connection")).toBeNull();

    const reader = response.body!.getReader();
    const firstChunk = await reader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toBe("data: first\n\n");
    gate.resolve();
    const secondChunk = await reader.read();
    expect(new TextDecoder().decode(secondChunk.value)).toBe("data: [DONE]\n\n");
    expect((await reader.read()).done).toBe(true);
  });

  it("propagates stream cancel to upstream transport signal and enforces max body bytes", async () => {
    let upstreamSignal: AbortSignal | undefined;
    const hold = deferred<void>();

    const safeFetch = createLocalAiGatewayFetch({
      userId: "user-1",
      env,
      transport: async (request) => {
        upstreamSignal = request.signal;
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: new ReadableStream<Uint8Array>({
            async pull(controller) {
              controller.enqueue(new TextEncoder().encode("data: chunk\n\n"));
              await hold.promise;
            },
          }),
        };
      },
    });

    const response = await safeFetch("http://127.0.0.1:8317/v1/responses", {
      method: "POST",
      body: "{}",
    });
    await response.body!.cancel("consumer stopped");
    expect(upstreamSignal?.aborted).toBe(true);
    hold.resolve();

    const oversized = new Uint8Array(LOCAL_AI_GATEWAY_MAX_REQUEST_BYTES + 1);
    await expect(
      safeFetch("http://127.0.0.1:8317/v1/images/generations", {
        method: "POST",
        body: oversized,
      }),
    ).rejects.toThrow(TypeError);
  });
});
