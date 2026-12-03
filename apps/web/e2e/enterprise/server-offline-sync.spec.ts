import type { Request, Route } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { completeOnboarding, signup } from "../helpers/helpers";

const OFFLINE_BANNER_TEXT = "Server Offline / Đang bảo trì";

test.describe("Enterprise Server Offline UI & LocalStorage Sync (F11)", () => {
  test("[E2E-T1-F11-01][E2E-T1-F11-02][E2E-T1-F11-03][E2E-T1-F11-04][E2E-T1-F11-05][E2E-T2-F11-02][E2E-T4-03] handles mid-session 502/503 outage, disables AI chat, queues telemetry across reload, and auto-flushes syncOfflineBatch on recovery", async ({
    page,
  }) => {
    const stamp = Date.now();
    await signup(page, `offline-emp-${stamp}@rakazo.test`, "EnterprisePass123!", "Offline Emp");
    await completeOnboarding(page);
    await page.waitForURL(/\/app/);

    let serverOffline = true;
    const syncedPayloads: Array<{ videos?: unknown[]; errors?: unknown[] }> = [];

    // Intercept health, auth session, and enterprise RPCs to simulate Admin host shutdown.
    await page.route("**/health", async (route: Route) => {
      if (serverOffline) {
        await route.fulfill({ status: 503, json: { ok: false, error: "maintenance" } });
      } else {
        await route.continue();
      }
    });

    await page.route("**/rpc/notifications/subscribe**", async (route: Route) => {
      if (serverOffline) {
        await route.abort("connectionrefused");
      } else {
        await route.continue();
      }
    });

    await page.route("**/rpc/enterprise/telemetry/syncOfflineBatch", async (route: Route) => {
      if (serverOffline) {
        await route.fulfill({ status: 502, body: "Bad Gateway" });
        return;
      }
      const payload = route.request().postDataJSON() as {
        json?: { videos?: unknown[]; errors?: unknown[] };
      };
      if (payload.json) syncedPayloads.push(payload.json);
      await route.continue();
    });

    await page.route("**/rpc/enterprise/telemetry/reportVideo", async (route: Route) => {
      if (serverOffline) {
        await route.fulfill({ status: 503, json: { message: "Server offline" } });
      } else {
        await route.continue();
      }
    });

    // Trigger offline state detection via online/offline event + failed health/RPC check.
    await page.evaluate(() => {
      window.dispatchEvent(new Event("offline"));
    });

    // E2E-T1-F11-01: Graceful maintenance banner without AppFailed React error boundary crash.
    await expect(page.getByText(OFFLINE_BANNER_TEXT)).toBeVisible();
    await expect(page.locator('[data-rakazo-app-state="failed"]')).toHaveCount(0);

    // E2E-T1-F11-04: AI chat composer / send button disabled while server is offline.
    const sendButton = page.getByRole("button", { name: /^(Send|Gửi)$/i });
    await expect(sendButton).toBeVisible();
    await expect(sendButton).toBeDisabled();

    // E2E-T1-F11-02: Queue 2 Video Completion Reports while offline in window.localStorage.
    for (const videoTitle of [`Offline Video 1 ${stamp}`, `Offline Video 2 ${stamp}`]) {
      await page.getByRole("button", { name: /video report|báo cáo video/i }).click();
      await page.getByLabel(/video title|tên video/i).fill(videoTitle);
      await page.getByLabel(/category|thể loại/i).fill("Tech");
      await page.getByLabel(/video duration|thời lượng video/i).fill("420");
      await page.getByLabel(/work duration|thời gian làm/i).fill("1200");
      await page.getByRole("button", { name: /submit report|gửi báo cáo/i }).click();
    }

    const queuedBeforeReload = await page.evaluate(() => {
      const keys = Object.keys(window.localStorage).filter((key) =>
        /offline.*telemetry/i.test(key),
      );
      return keys.flatMap((key) => {
        const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? "[]");
        return Array.isArray(parsed) ? parsed : [];
      });
    });
    expect(queuedBeforeReload.length).toBeGreaterThanOrEqual(2);

    // E2E-T2-F11-02 & E2E-T4-03: Reload while server is still offline; queue and banner survive.
    await page.route("**/api/auth/get-session**", async (route: Route) => {
      if (serverOffline) {
        await route.fulfill({ status: 503, json: { message: "Admin host powered off" } });
      } else {
        await route.continue();
      }
    });

    await page.reload();
    await expect(page.getByText(OFFLINE_BANNER_TEXT)).toBeVisible();
    await expect(page.locator('[data-rakazo-app-state="failed"]')).toHaveCount(0);

    const queuedAfterReload = await page.evaluate(() => {
      const keys = Object.keys(window.localStorage).filter((key) =>
        /offline.*telemetry/i.test(key),
      );
      return keys.flatMap((key) => {
        const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? "[]");
        return Array.isArray(parsed) ? parsed : [];
      });
    });
    expect(queuedAfterReload.length).toBeGreaterThanOrEqual(2);

    // E2E-T1-F11-03 & E2E-T1-F11-05: Restore Admin server -> syncOfflineBatch auto-flushes once & banner clears.
    serverOffline = false;
    const batchRequestPromise = page.waitForRequest((req: Request) =>
      req.url().includes("/rpc/enterprise/telemetry/syncOfflineBatch"),
    );
    await page.evaluate(() => {
      window.dispatchEvent(new Event("online"));
    });

    await batchRequestPromise;
    await expect(page.getByText(OFFLINE_BANNER_TEXT)).toBeHidden();
    expect(syncedPayloads.length).toBe(1);
    expect(syncedPayloads[0]?.videos?.length ?? 0).toBeGreaterThanOrEqual(2);

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const keys = Object.keys(window.localStorage).filter((key) =>
            /offline.*telemetry/i.test(key),
          );
          return keys.reduce((total, key) => {
            const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? "[]");
            return total + (Array.isArray(parsed) ? parsed.length : 0);
          }, 0);
        }),
      )
      .toBe(0);
  });

  test("[E2E-T2-F11-06] registers zero periodic data-polling timers or idle RPC polling loops", async ({
    page,
  }) => {
    const stamp = Date.now();
    await page.addInitScript(() => {
      const intervalRegistrations: Array<{ delayMs: number; stack: string }> = [];
      const originalSetInterval = window.setInterval.bind(window);
      Object.assign(window, { __enterpriseIntervalSpy: intervalRegistrations });
      window.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        intervalRegistrations.push({
          delayMs: Number(timeout ?? 0),
          stack: new Error().stack ?? "",
        });
        return originalSetInterval(handler, timeout, ...args);
      }) as typeof window.setInterval;
    });

    await signup(page, `nopoll-${stamp}@rakazo.test`, "EnterprisePass123!", "NoPoll Emp");
    await completeOnboarding(page);
    await page.waitForURL(/\/app/);

    const polledDataRequests: string[] = [];
    page.on("request", (request: Request) => {
      const url = request.url();
      if (
        url.includes("/rpc/enterprise/telemetry/summary") ||
        url.includes("/rpc/enterprise/telemetry/listVideos") ||
        url.includes("/rpc/bots/list")
      ) {
        polledDataRequests.push(url);
      }
    });

    // Wait for initial render and one animation frame cycle; confirm no data-polling intervals exist.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );

    const suspiciousIntervals = await page.evaluate(() => {
      const records =
        (
          window as typeof window & {
            __enterpriseIntervalSpy?: Array<{ delayMs: number; stack: string }>;
          }
        ).__enterpriseIntervalSpy ?? [];
      return records.filter((entry) =>
        /telemetry|summary|listVideos|bots\/list|syncOfflineBatch/i.test(entry.stack),
      );
    });
    expect(suspiciousIntervals).toEqual([]);
    expect(polledDataRequests).toEqual([]);
  });
});
