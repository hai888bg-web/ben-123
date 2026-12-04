import type { ConnectorTool } from "@rakazo/adapter-kit";
import {
  enqueueAndUploadVideo,
  processDueReleasesForUser,
  testChannelConnection,
} from "../../duy-channels/publisher.js";
import { DuyChannelStore } from "../../duy-channels/store.js";
import { YoutubeApiClient } from "../../duy-channels/youtube-api.js";
import { PRIVATE_DUY_CHANNELS_TOOL } from "./private-workflow-tool-names.js";
import type { ToolHandler } from "./run-tool-gate.js";

export { PRIVATE_DUY_CHANNELS_TOOL } from "./private-workflow-tool-names.js";

const ALLOWED_BOT_NAMES = new Set(["Duy", "Sỹ"]);

export const duyChannelConsoleDefinition: ConnectorTool = {
  name: PRIVATE_DUY_CHANNELS_TOOL,
  description:
    "Inspect YouTube channels configured in Quản lý kênh, read today's Vietnam-time production plan and release queue, test channel OAuth connections, upload a ready video as unlisted into a scheduled slot, or process due unlisted-to-public releases. Never exposes tokens or client secrets.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [
          "list_channels",
          "production_plan",
          "list_queue",
          "test_connection",
          "upload_unlisted",
          "process_releases",
        ],
      },
      channel_id: {
        type: "string",
        description: "Channel profile ID (yt-...) for test_connection or upload_unlisted",
      },
      scheduled_at: {
        type: "string",
        description: "Optional ISO +07:00 target release timestamp; omit to pick next open slot",
      },
      slot_id: { type: "string", description: "Optional explicit slot ID from production_plan" },
      idempotency_key: { type: "string", description: "Optional deduplication key" },
      video_path: { type: "string", description: "Local MP4 path for upload_unlisted" },
      thumbnail_path: { type: "string", description: "Optional local thumbnail PNG/JPG path" },
      video_sha256: { type: "string", description: "Optional expected SHA-256 of the MP4 file" },
      thumbnail_sha256: {
        type: "string",
        description: "Optional expected SHA-256 of the thumbnail",
      },
      title: { type: "string", description: "Video title (max 100 chars) for upload_unlisted" },
      description: { type: "string", description: "Video description for upload_unlisted" },
      tags: {
        type: "array",
        items: { type: "string" },
        description: "Optional video tags for upload_unlisted",
      },
      category_id: { type: "string", description: "Optional YouTube category ID override" },
      config_revision: {
        type: "number",
        description: "Optional channel configRevision check before upload",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
  readOnly: false,
};

export function duyChannelToolsForBot(params: {
  botName: string;
  ownerComputerRoutine: boolean;
  nonOwnerChatRun: boolean;
  groupId: string | null;
  sameOwner: boolean;
  disabledBuiltinTools: ReadonlySet<string>;
}): ConnectorTool[] {
  if (
    params.ownerComputerRoutine ||
    params.nonOwnerChatRun ||
    params.groupId ||
    !params.sameOwner ||
    !ALLOWED_BOT_NAMES.has(params.botName.trim()) ||
    params.disabledBuiltinTools.has(PRIVATE_DUY_CHANNELS_TOOL)
  ) {
    return [];
  }
  return [duyChannelConsoleDefinition];
}

function resolveDuyDataDir(): string {
  return process.env.DATA_DIR?.trim() || "./data";
}

export const duyChannelConsoleHandler: ToolHandler = async (ctx, call) => {
  if (!ctx.tools.offered.some((tool) => tool.name === PRIVATE_DUY_CHANNELS_TOOL)) {
    return call.finish({
      status: "DENIED",
      error: "Công cụ Quản lý kênh chưa được bật cho trợ lý này.",
    });
  }
  const action = call.args.action;
  if (typeof action !== "string") {
    return call.finish({ status: "INVALID_INPUT", error: "Thiếu tham số action." });
  }
  const store = new DuyChannelStore(resolveDuyDataDir());
  const ytApi = new YoutubeApiClient();

  try {
    if (action === "list_channels") {
      const [oauth, channels] = await Promise.all([
        store.getOAuthClientStatus(ctx.run.userId),
        store.listChannels(ctx.run.userId),
      ]);
      return call.finish({
        status: "OK",
        oauthConfigured: oauth.configured,
        oauthClientType: oauth.clientType,
        channels,
      });
    }
    if (action === "production_plan") {
      const [plan, channels] = await Promise.all([
        store.getProductionPlan(ctx.run.userId),
        store.listChannels(ctx.run.userId),
      ]);
      const configuredChannels = channels
        .filter((channel) => channel.enabled && channel.dailyLimit > 0)
        .map((channel) => ({
          channelId: channel.id,
          label: channel.alias,
          videos: channel.releaseTimes.slice(0, channel.dailyLimit).length,
        }));
      return call.finish({
        status: "OK",
        plan,
        configuredQuota: {
          date: plan.date,
          totalVideos: configuredChannels.reduce((sum, channel) => sum + channel.videos, 0),
          channels: configuredChannels,
        },
      });
    }
    if (action === "list_queue") {
      const [queue, jobs] = await Promise.all([
        store.readReleaseQueue(ctx.run.userId),
        store.readJobs(ctx.run.userId),
      ]);
      return call.finish({ status: "OK", queue, jobs });
    }
    if (action === "test_connection") {
      const channelId = typeof call.args.channel_id === "string" ? call.args.channel_id : "";
      if (!channelId) {
        return call.finish({ status: "INVALID_INPUT", error: "Cần truyền channel_id." });
      }
      const result = await testChannelConnection(store, ytApi, ctx.run.userId, channelId);
      return call.finish({ status: result.ok ? "OK" : "BLOCKED", ...result });
    }
    if (action === "upload_unlisted") {
      const channelId = typeof call.args.channel_id === "string" ? call.args.channel_id : "";
      const videoPath = typeof call.args.video_path === "string" ? call.args.video_path : "";
      const title = typeof call.args.title === "string" ? call.args.title.trim() : "";
      if (!channelId || !videoPath || !title) {
        return call.finish({
          status: "INVALID_INPUT",
          error: "Cần truyền đủ channel_id, video_path và title.",
        });
      }
      const receipt = await enqueueAndUploadVideo(store, ytApi, ctx.run.userId, {
        channelId,
        scheduledAt:
          typeof call.args.scheduled_at === "string" ? call.args.scheduled_at : undefined,
        slotId: typeof call.args.slot_id === "string" ? call.args.slot_id : undefined,
        idempotencyKey:
          typeof call.args.idempotency_key === "string" ? call.args.idempotency_key : undefined,
        videoPath,
        thumbnailPath:
          typeof call.args.thumbnail_path === "string" ? call.args.thumbnail_path : undefined,
        videoSha256:
          typeof call.args.video_sha256 === "string" ? call.args.video_sha256 : undefined,
        thumbnailSha256:
          typeof call.args.thumbnail_sha256 === "string" ? call.args.thumbnail_sha256 : undefined,
        title,
        description: typeof call.args.description === "string" ? call.args.description : "",
        tags: Array.isArray(call.args.tags) ? call.args.tags.map((item) => String(item)) : [],
        categoryId: typeof call.args.category_id === "string" ? call.args.category_id : undefined,
        configRevision:
          typeof call.args.config_revision === "number" ? call.args.config_revision : undefined,
      });
      return call.finish({ status: receipt.duyStage, receipt });
    }
    if (action === "process_releases") {
      const summary = await processDueReleasesForUser(store, ytApi, ctx.run.userId);
      return call.finish({ status: "OK", ...summary });
    }
    return call.finish({ status: "INVALID_INPUT", error: `Action "${action}" không được hỗ trợ.` });
  } catch (error) {
    return call.finish({
      status: "BLOCKED",
      error: error instanceof Error ? error.message : "Thao tác Quản lý kênh thất bại.",
    });
  }
};
