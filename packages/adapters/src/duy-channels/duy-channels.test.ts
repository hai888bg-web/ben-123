import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DuyChannelError,
  DuyChannelStore,
  enqueueAndUploadVideo,
  parseGoogleOAuthClientJson,
  processDueReleasesForUser,
  YoutubeApiClient,
} from "./index.js";

describe("duy-channels", () => {
  let dataDir = "";
  let videoPath = "";
  let thumbPath = "";

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "duy-channels-test-"));
    videoPath = path.join(dataDir, "sample.mp4");
    thumbPath = path.join(dataDir, "thumb.png");
    await writeFile(videoPath, Buffer.from("fake-mp4-content-123456"));
    await writeFile(thumbPath, Buffer.from("fake-png-content-123456"));
  });

  afterEach(async () => {
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it("parses both installed Desktop and web Google OAuth JSON payloads", () => {
    const installed = parseGoogleOAuthClientJson(
      JSON.stringify({
        installed: {
          client_id: "123.apps.googleusercontent.com",
          client_secret: "secret-desktop",
          redirect_uris: ["http://localhost"],
        },
      }),
    );
    expect(installed.clientType).toBe("installed");
    expect(installed.clientId).toBe("123.apps.googleusercontent.com");

    const web = parseGoogleOAuthClientJson({
      web: {
        client_id: "456.apps.googleusercontent.com",
        client_secret: "secret-web",
        redirect_uris: ["http://127.0.0.1:45173/duy-youtube/oauth/callback"],
      },
    });
    expect(web.clientType).toBe("web");
    expect(web.redirectUris).toEqual(["http://127.0.0.1:45173/duy-youtube/oauth/callback"]);

    expect(() => parseGoogleOAuthClientJson("{}")).toThrow(DuyChannelError);
  });

  it("isolates channels per user, rejects duplicates, and builds VN-time production plans", async () => {
    const store = new DuyChannelStore(dataDir);
    const ch1 = await store.startSnapshot("user-a", {
      alias: "Channel A",
      dailyLimit: 2,
      releaseTimes: "18:00, 09:00",
    });
    expect(ch1.releaseTimes).toEqual(["09:00", "18:00"]);
    expect(ch1.privacy).toBe("unlisted");

    // Cannot enable before connecting & confirming audience
    await expect(store.updateChannel("user-a", ch1.id, { enabled: true })).rejects.toMatchObject({
      code: "CHANNEL_NOT_CONNECTED",
    });

    await store.bindConnectedChannel("user-a", ch1.id, {
      youtubeChannelId: "UC-SAME-01",
      youtubeChannelTitle: "YT Channel One",
      token: {
        channelId: ch1.id,
        accessToken: "tok-1",
        refreshToken: "ref-1",
        expiryDate: Date.now() + 3600_000,
        scope:
          "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly",
        tokenType: "Bearer",
        oauthFingerprint: "fp1",
        updatedAt: new Date().toISOString(),
      },
    });

    const ch2 = await store.startSnapshot("user-a", { alias: "Duplicate Candidate" });
    await expect(
      store.bindConnectedChannel("user-a", ch2.id, {
        youtubeChannelId: "UC-SAME-01",
        youtubeChannelTitle: "YT Channel One",
        token: {
          channelId: ch2.id,
          accessToken: "tok-2",
          refreshToken: "ref-2",
          expiryDate: Date.now() + 3600_000,
          scope:
            "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly",
          tokenType: "Bearer",
          oauthFingerprint: "fp1",
          updatedAt: new Date().toISOString(),
        },
      }),
    ).rejects.toMatchObject({ code: "DUPLICATE_YOUTUBE_CHANNEL" });

    // Other user has completely separate isolated channel list
    expect(await store.listChannels("user-b")).toEqual([]);

    const enabled = await store.updateChannel("user-a", ch1.id, {
      audienceConfirmed: true,
      enabled: true,
    });
    expect(enabled.enabled).toBe(true);

    // Morning 08:00 VN on 2026-12-03 => 08:00+07:00
    const morningMs = Date.parse("2026-12-03T08:00:00+07:00");
    const plan = await store.getProductionPlan("user-a", morningMs);
    expect(plan.date).toBe("2026-12-03");
    expect(plan.totalVideosPerDay).toBe(2);
    expect(plan.slots.map((s) => s.slotTimeVn)).toEqual(["09:00", "18:00"]);
  });

  it("uploads unlisted with retries, blocks duplicates/removal while waiting, releases on time, and marks missed past grace", async () => {
    const store = new DuyChannelStore(dataDir);
    await store.saveOAuthClient("user-1", {
      installed: { client_id: "cid", client_secret: "csec", redirect_uris: ["http://localhost"] },
    });
    const ch = await store.startSnapshot("user-1", {
      alias: "Crime Docs",
      dailyLimit: 2,
      releaseTimes: ["18:00", "20:00"],
      madeForKids: false,
      audienceConfirmed: true,
    });
    const bound = await store.bindConnectedChannel("user-1", ch.id, {
      youtubeChannelId: "UC-CRIME-01",
      youtubeChannelTitle: "Crime Docs YT",
      token: {
        channelId: ch.id,
        accessToken: "acc-valid",
        refreshToken: "ref-valid",
        expiryDate: Date.parse("2026-12-04T00:00:00+07:00"),
        scope:
          "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly",
        tokenType: "Bearer",
        oauthFingerprint: (await store.getOAuthClient("user-1"))!.fingerprint,
        updatedAt: new Date().toISOString(),
      },
    });
    await store.updateChannel("user-1", bound.id, { enabled: true });

    let initCalls = 0;
    let videoPrivacy = "unlisted";
    let uploadedPrivacyPayload: string | null = null;
    let thumbUploaded = false;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/upload/youtube/v3/videos")) {
        if ((init?.method ?? "GET") === "POST") {
          initCalls += 1;
          if (initCalls === 1) {
            return new Response(JSON.stringify({ error: { message: "temp 503" } }), {
              status: 503,
            });
          }
          const parsedBody = JSON.parse(String(init?.body ?? "{}"));
          uploadedPrivacyPayload = parsedBody.status?.privacyStatus ?? null;
          expect(parsedBody.status?.publishAt).toBeUndefined();
          return new Response("", {
            status: 200,
            headers: { location: "https://upload.example.test/session-1" },
          });
        }
      }
      if (url === "https://upload.example.test/session-1") {
        return new Response(JSON.stringify({ id: "vid-123" }), { status: 200 });
      }
      if (url.includes("/upload/youtube/v3/thumbnails/set")) {
        thumbUploaded = true;
        return new Response(JSON.stringify({ items: [{ default: { url: "https://img" } }] }), {
          status: 200,
        });
      }
      if (url.includes("/youtube/v3/videos") && (init?.method ?? "GET") === "GET") {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: "vid-123",
                snippet: { channelId: "UC-CRIME-01", title: "Case 01" },
                status: { privacyStatus: videoPrivacy, uploadStatus: "processed" },
                processingDetails: { processingStatus: "succeeded" },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/youtube/v3/videos") && init?.method === "PUT") {
        const parsed = JSON.parse(String(init?.body ?? "{}"));
        videoPrivacy = parsed.status?.privacyStatus ?? videoPrivacy;
        return new Response(
          JSON.stringify({ id: "vid-123", status: { privacyStatus: videoPrivacy } }),
          {
            status: 200,
          },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const ytApi = new YoutubeApiClient(fakeFetch);
    const beforeSlotMs = Date.parse("2026-12-03T16:00:00+07:00");
    const receipt = await enqueueAndUploadVideo(
      store,
      ytApi,
      "user-1",
      {
        channelId: ch.id,
        scheduledAt: "2026-12-03T18:00:00+07:00",
        idempotencyKey: "key-slot-1",
        videoPath,
        thumbnailPath: thumbPath,
        title: "Case 01 Documentary",
        description: "Desc",
        tags: ["doc"],
      },
      { nowMs: beforeSlotMs, retryDelayMs: 1 },
    );

    expect(initCalls).toBe(2);
    expect(uploadedPrivacyPayload).toBe("unlisted");
    expect(thumbUploaded).toBe(true);
    expect(receipt.duyStage).toBe("UPLOADED_UNLISTED");
    expect(receipt.releaseStatus).toBe("WAITING");
    expect(receipt.duyUpload.videoId).toBe("vid-123");

    // Duplicate idempotencyKey stops cleanly without double upload
    const dup = await enqueueAndUploadVideo(
      store,
      ytApi,
      "user-1",
      {
        channelId: ch.id,
        scheduledAt: "2026-12-03T18:00:00+07:00",
        idempotencyKey: "key-slot-1",
        videoPath,
        title: "Case 01 Documentary",
      },
      { nowMs: beforeSlotMs, retryDelayMs: 1 },
    );
    expect(dup.duyStage).toBe("DUPLICATE_VIDEO_STOP");

    // Channel cannot be deleted/disconnected while WAITING item exists
    await expect(store.deleteChannel("user-1", ch.id)).rejects.toMatchObject({
      code: "CHANNEL_IN_USE",
    });

    // Too early (17:55 VN) -> stays WAITING
    const early = await processDueReleasesForUser(store, ytApi, "user-1", {
      nowMs: Date.parse("2026-12-03T17:55:00+07:00"),
      retryDelayMs: 1,
    });
    expect(early.waiting).toBe(1);
    expect(early.published).toBe(0);
    expect(videoPrivacy).toBe("unlisted");

    // On time (18:02 VN) -> publishes to public!
    const due = await processDueReleasesForUser(store, ytApi, "user-1", {
      nowMs: Date.parse("2026-12-03T18:02:00+07:00"),
      retryDelayMs: 1,
    });
    expect(due.published).toBe(1);
    expect(videoPrivacy).toBe("public");

    // Slot 2 uploaded then checked past 15-minute grace -> marks MISSED (never reschedules)
    const lateReceipt = await enqueueAndUploadVideo(
      store,
      ytApi,
      "user-1",
      {
        channelId: ch.id,
        scheduledAt: "2026-12-03T20:00:00+07:00",
        idempotencyKey: "key-slot-2",
        videoPath,
        title: "Case 02 Documentary",
      },
      { nowMs: Date.parse("2026-12-03T19:00:00+07:00"), retryDelayMs: 1 },
    );
    expect(lateReceipt.releaseStatus).toBe("WAITING");

    const missed = await processDueReleasesForUser(store, ytApi, "user-1", {
      nowMs: Date.parse("2026-12-03T20:20:00+07:00"),
      retryDelayMs: 1,
    });
    expect(missed.missed).toBe(1);
    const queueAfter = await store.readReleaseQueue("user-1");
    expect(queueAfter.find((q) => q.idempotencyKey === "key-slot-2")?.reason).toBe(
      "MISSED_PUBLISH_WINDOW",
    );
  });
});
