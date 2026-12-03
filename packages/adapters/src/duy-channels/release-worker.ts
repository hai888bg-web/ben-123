import { abortableDelay } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { processAllUsersDueReleases } from "./publisher.js";
import { DuyChannelStore } from "./store.js";
import { YoutubeApiClient } from "./youtube-api.js";

const SWEEP_INTERVAL_MS = 30_000;
const logger = getLogger();

/** Starts a 30s background sweep transitioning due unlisted videos to public on schedule. */
export function startDuyReleaseWorker(dataDir: string, signal: AbortSignal): () => Promise<void> {
  const store = new DuyChannelStore(dataDir);
  const ytApi = new YoutubeApiClient();

  const loop = (async () => {
    while (!signal.aborted) {
      try {
        await processAllUsersDueReleases(store, ytApi, { signal });
      } catch (error) {
        if (signal.aborted) break;
        logger.warn("duy release sweep failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        await abortableDelay(SWEEP_INTERVAL_MS, signal);
      } catch {
        break;
      }
    }
  })();

  return async () => {
    await loop;
  };
}
