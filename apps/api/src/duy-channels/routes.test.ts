import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { YoutubeApiClient } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mountDuyYoutubeRoutes } from "./routes.js";

describe("duy-youtube HTTP routes", () => {
  let dataDir = "";
  let actor: Actor | null = {
    userId: "user-1",
    spaceId: "space-1",
    email: "owner@example.test",
    isDeploymentOwner: false,
  };

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "duy-routes-test-"));
  });

  afterEach(async () => {
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  function buildApp(fakeFetch?: typeof fetch) {
    const app = new Hono();
    mountDuyYoutubeRoutes(app, {
      dataDir,
      webOrigin: "http://127.0.0.1:45173",
      sessionActor: async () => actor,
      trustedOrigin: (origin) => origin === "http://127.0.0.1:45173",
      youtubeApi: new YoutubeApiClient(fakeFetch),
    });
    return app;
  }

  it("refuses anonymous callers and exposes privacy page publicly", async () => {
    actor = null;
    const app = buildApp();

    const privacyRes = await app.request("/duy-youtube/privacy");
    expect(privacyRes.status).toBe(200);

    const htmlRes = await app.request("/duy-youtube/");
    expect(htmlRes.status).toBe(303);
    expect(htmlRes.headers.get("location")).toBe("http://127.0.0.1:45173");

    const jsRes = await app.request("/duy-youtube/app.js");
    expect(jsRes.status).toBe(401);

    const stateRes = await app.request("/duy-youtube/api/state");
    expect(stateRes.status).toBe(401);

    const postRes = await app.request("/duy-youtube/api/channels/create", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1:45173" },
      body: "{}",
    });
    expect(postRes.status).toBe(401);
  });

  it("completes Google OAuth desktop JSON setup, PKCE callback, settings, enable, and test", async () => {
    actor = {
      userId: "user-1",
      spaceId: "space-1",
      email: "owner@example.test",
      isDeploymentOwner: false,
    };
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(
          JSON.stringify({
            access_token: "access-tok",
            refresh_token: "refresh-tok",
            expires_in: 3600,
            scope:
              "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly",
            token_type: "Bearer",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/youtube/v3/channels")) {
        return new Response(
          JSON.stringify({ items: [{ id: "UC-999", snippet: { title: "HT Test Channel" } }] }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const app = buildApp(fakeFetch);
    const headers = {
      "content-type": "application/json",
      origin: "http://127.0.0.1:45173",
    };

    const saveOAuth = await app.request("/duy-youtube/api/oauth-client", {
      method: "POST",
      headers,
      body: JSON.stringify({
        rawJson: JSON.stringify({
          installed: {
            client_id: "desktop-cid.apps.googleusercontent.com",
            client_secret: "desktop-secret",
            redirect_uris: ["http://localhost"],
          },
        }),
      }),
    });
    expect(saveOAuth.status).toBe(200);

    const created = await app.request("/duy-youtube/api/channels/create", {
      method: "POST",
      headers,
      body: JSON.stringify({ alias: "Test Slot" }),
    });
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as { channel: { id: string } };

    const connect = await app.request("/duy-youtube/api/channels/connect", {
      method: "POST",
      headers,
      body: JSON.stringify({ channelId: createdBody.channel.id }),
    });
    expect(connect.status).toBe(200);
    const connectBody = (await connect.json()) as { state: string; redirectUri: string };
    expect(connectBody.redirectUri).toBe("http://127.0.0.1:45173/duy-youtube/oauth/callback");

    // Simulate external browser callback (even with actor=null cookie absent!)
    actor = null;
    const cbRes = await app.request(
      `/duy-youtube/oauth/callback?state=${encodeURIComponent(connectBody.state)}&code=auth-code-1`,
    );
    expect(cbRes.status).toBe(200);

    // Replaying the consumed state fails
    const replayRes = await app.request(
      `/duy-youtube/oauth/callback?state=${encodeURIComponent(connectBody.state)}&code=auth-code-1`,
    );
    expect(replayRes.status).toBe(400);

    actor = {
      userId: "user-1",
      spaceId: "space-1",
      email: "owner@example.test",
      isDeploymentOwner: false,
    };
    const flowStatus = await app.request(
      `/duy-youtube/api/oauth/flow?state=${encodeURIComponent(connectBody.state)}`,
    );
    expect(flowStatus.status).toBe(200);
    expect(await flowStatus.json()).toMatchObject({
      status: "completed",
      youtubeChannelId: "UC-999",
      youtubeChannelTitle: "HT Test Channel",
    });

    const updateRes = await app.request("/duy-youtube/api/channels/update", {
      method: "POST",
      headers,
      body: JSON.stringify({
        channelId: createdBody.channel.id,
        dailyLimit: 2,
        releaseTimes: "10:00, 19:00",
        madeForKids: false,
        audienceConfirmed: true,
      }),
    });
    expect(updateRes.status).toBe(200);

    const enableRes = await app.request("/duy-youtube/api/channels/enable", {
      method: "POST",
      headers,
      body: JSON.stringify({ channelId: createdBody.channel.id, enabled: true }),
    });
    expect(enableRes.status).toBe(200);
    expect((await enableRes.json()) as { channel: { enabled: boolean } }).toMatchObject({
      channel: { enabled: true },
    });
  });
});
