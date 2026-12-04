import type { EmployeeAssignedChannel, EmployeeRedactedBot } from "@rakazo/contracts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Input,
  Label,
  ScrollArea,
  Separator,
  Textarea,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  CheckCircle2,
  CloudUpload,
  HardDrive,
  Loader2,
  LogOut,
  Play,
  Send,
  Settings2,
  Tv,
  Video,
} from "lucide-react";
import { useMemo, useState } from "react";
import { authClient } from "../../../lib/auth/auth";
import {
  isServerUnreachableError,
  parseEnterpriseLockError,
} from "../../../lib/enterprise/enterprise-client-errors";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { rpc } from "../../../lib/query/rpc";
import { useEmployeeRuntime } from "./EmployeeRuntimeContext";
import { HtgJobBoard } from "../HtgJobBoard";

/**
 * GIAO DIỆN LÀM VIỆC CỦA NHÂN VIÊN (EMPLOYEE CLIENT WORKSPACE).
 *
 * Bảo mật & Thiết kế:
 * - CHỈ hiển thị danh sách Bot đã Redact từ `employee.bots.list` (id, name, avatar, topicLabel, description).
 *   Tuyệt đối không hiển thị nút Settings, Prompt, Skills, MCP hay API Key.
 * - Hiển thị danh sách kênh YouTube/Facebook được Admin phân công (`employee.channels.list`).
 * - Hỗ trợ giao việc chat trực tiếp với Bot (`threads.get` / `threads.send`) và báo cáo tiến độ video
 *   (`employee.videos.start` / `employee.videos.complete`), tự động lưu vào `LocalStorage` qua
 *   `useOfflineQueue` nếu máy chủ Local của Sếp tạm tắt giữa chừng.
 */

interface ActiveVideoSession {
  id: string;
  title: string;
  category: string;
  channelId: string | null;
  startedAt: string;
  clientEventId: string;
  offlineOnly: boolean;
}

function extractTextFromBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map((block) => {
      if (block && typeof block === "object" && "text" in block && typeof block.text === "string") {
        return block.text;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function createNonce(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `emp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function EmployeeWorkspacePage() {
  const runtime = useEmployeeRuntime();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();

  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(null);
  const [promptText, setPromptText] = useState("");
  const [sendingChat, setSendingChat] = useState(false);
  const [chatFeedback, setChatFeedback] = useState<string | null>(null);

  // Trạng thái theo dõi phiên làm video hiện tại để bấm Start / Complete.
  const [videoTitle, setVideoTitle] = useState("");
  const [videoCategory, setVideoCategory] = useState("");
  const [videoUrl, setVideoUrl] = useState("");
  const [activeVideo, setActiveVideo] = useState<ActiveVideoSession | null>(null);
  const [videoNotice, setVideoNotice] = useState<string | null>(null);

  // 1. Lấy danh sách Bot đã Redact (chỉ 5 trường an toàn, không có instructions/skills).
  const botsQuery = useQuery({
    ...queries.employee.bots.list.queryOptions(),
    enabled: runtime.serverHealthy,
  });

  // 2. Lấy danh sách Kênh YouTube/Facebook được Admin phân công.
  const channelsQuery = useQuery({
    ...queries.employee.channels.list.queryOptions(),
    enabled: runtime.serverHealthy,
  });

  const bots: EmployeeRedactedBot[] = botsQuery.data ?? [];
  const channels: EmployeeAssignedChannel[] = channelsQuery.data ?? [];

  const activeBot = useMemo(
    () => bots.find((bot) => bot.id === selectedBotId) ?? bots[0] ?? null,
    [bots, selectedBotId],
  );
  const activeChannel = useMemo(
    () => channels.find((ch) => ch.id === selectedChannelId) ?? channels[0] ?? null,
    [channels, selectedChannelId],
  );

  // 3. Lấy lịch sử chat với Bot đang chọn.
  const threadQuery = useQuery({
    ...queries.threads.get.queryOptions({
      input: { botId: activeBot?.id ?? "" },
    }),
    enabled: runtime.serverHealthy && Boolean(activeBot?.id),
  });

  const handleApiError = (error: unknown, errorCode: string) => {
    const locked = parseEnterpriseLockError(error);
    if (locked) {
      runtime.reportLockState(locked);
      return;
    }
    if (isServerUnreachableError(error)) {
      runtime.enqueueErrorLog({
        errorCode,
        severity: "warn",
        botId: activeBot?.id ?? null,
        message: "Mất kết nối đến máy chủ Local trong quá trình thao tác.",
      });
      runtime.markServerUnreachable();
      return;
    }
    const message = error instanceof Error ? error.message : "Đã xảy ra lỗi không xác định.";
    setChatFeedback(message);
  };

  /** Gửi yêu cầu giao việc cho Bot qua oRPC (`threads.send`). */
  const handleSendChat = async () => {
    const trimmed = promptText.trim();
    if (!trimmed || !activeBot || sendingChat) return;

    setSendingChat(true);
    setChatFeedback(null);
    try {
      const channelPrefix = activeChannel
        ? `[Kênh: ${activeChannel.name} (${activeChannel.platform}) - Thể loại: ${activeChannel.niche}]\n`
        : "";
      await rpc.threads.send({
        botId: activeBot.id,
        text: `${channelPrefix}${trimmed}`,
        clientNonce: createNonce(),
      });
      setPromptText("");
      await queryClient.invalidateQueries({
        queryKey: queries.threads.get.queryKey({ input: { botId: activeBot.id } }),
      });
    } catch (error) {
      handleApiError(error, "CHAT_SEND_FAILED");
    } finally {
      setSendingChat(false);
    }
  };

  type StartVideoInput = {
    title: string;
    category: string;
    channelId?: string;
    botId?: string;
    clientEventId: string;
    startedAt: string;
  };
  const startVideoSave = useSave<
    StartVideoInput,
    Awaited<ReturnType<typeof rpc.employee.videos.start>>
  >({
    save: (input, client) =>
      client.employee.videos.start({
        channelId: input.channelId,
        botId: input.botId,
        title: input.title,
        category: input.category,
        clientEventId: input.clientEventId,
      }),
    onSaved: (created, input) => {
      setActiveVideo({
        id: created.id,
        title: created.title,
        category: created.category,
        channelId: created.channelId,
        startedAt: created.startedAt,
        clientEventId: input.clientEventId,
        offlineOnly: false,
      });
      setVideoNotice(`Đang theo dõi tiến độ video "${created.title}".`);
    },
    onFailed: (error, input) => {
      if (isServerUnreachableError(error)) {
        // Máy Admin vừa tắt: lưu tạm trạng thái làm việc để khi hoàn thành đồng bộ qua syncOffline.
        setActiveVideo({
          id: input.clientEventId,
          title: input.title,
          category: input.category,
          channelId: input.channelId ?? null,
          startedAt: input.startedAt,
          clientEventId: input.clientEventId,
          offlineOnly: true,
        });
        setVideoNotice("Server đang offline. Đã lưu tạm phiên video vào máy để đồng bộ sau.");
        runtime.markServerUnreachable();
      } else {
        handleApiError(error, "VIDEO_START_FAILED");
      }
    },
  });

  type CompleteVideoInput = {
    video: ActiveVideoSession;
    botId: string | null;
    completedAt: string;
    externalVideoUrl: string | null;
  };
  const completeVideoSave = useSave<
    CompleteVideoInput,
    { offline: true } | { offline: false; title: string; totalTokens: number }
  >({
    save: async (input, client) => {
      if (input.video.offlineOnly || !runtime.serverHealthy) {
        runtime.enqueueVideoLog({
          clientEventId: input.video.clientEventId,
          channelId: input.video.channelId,
          botId: input.botId,
          title: input.video.title,
          category: input.video.category,
          status: "completed",
          startedAt: input.video.startedAt,
          completedAt: input.completedAt,
          externalVideoUrl: input.externalVideoUrl,
        });
        return { offline: true };
      }
      const done = await client.employee.videos.complete({
        videoLogId: input.video.id,
        status: "completed",
        externalVideoUrl: input.externalVideoUrl ?? undefined,
      });
      return { offline: false, title: done.title, totalTokens: done.totalTokens };
    },
    onSaved: (result) => {
      if (result.offline) {
        setVideoNotice(
          "Đã lưu báo cáo hoàn thành video vào LocalStorage (sẽ tự đồng bộ khi Server bật).",
        );
      } else {
        setVideoNotice(
          `Đã báo cáo hoàn thành "${result.title}" (${result.totalTokens.toLocaleString("en-US")} tokens).`,
        );
      }
      setActiveVideo(null);
      setVideoTitle("");
      setVideoCategory("");
      setVideoUrl("");
    },
    onFailed: (error, input) => {
      if (isServerUnreachableError(error)) {
        runtime.enqueueVideoLog({
          clientEventId: input.video.clientEventId,
          channelId: input.video.channelId,
          botId: input.botId,
          title: input.video.title,
          category: input.video.category,
          status: "completed",
          startedAt: input.video.startedAt,
          completedAt: input.completedAt,
          externalVideoUrl: input.externalVideoUrl,
        });
        setActiveVideo(null);
        setVideoTitle("");
        setVideoCategory("");
        setVideoUrl("");
        setVideoNotice(
          "Server tạm ngắt kết nối. Báo cáo video đã được lưu tạm an toàn vào LocalStorage.",
        );
        runtime.markServerUnreachable();
      } else {
        handleApiError(error, "VIDEO_COMPLETE_FAILED");
      }
    },
  });

  const videoBusy = startVideoSave.pending || completeVideoSave.pending;

  /** Bắt đầu sản xuất 1 video (`employee.videos.start`, có fallback lưu LocalStorage nếu rớt mạng). */
  const handleStartVideo = () => {
    const title = videoTitle.trim();
    const category = (videoCategory.trim() || activeChannel?.niche || "YouTube").trim();
    if (!title || videoBusy) return;

    setVideoNotice(null);
    startVideoSave.run({
      title,
      category,
      channelId: activeChannel?.id,
      botId: activeBot?.id,
      clientEventId: createNonce(),
      startedAt: new Date().toISOString(),
    });
  };

  /** Hoàn thành video (`employee.videos.complete`, tự fallback sang `useOfflineQueue` nếu mất kết nối). */
  const handleCompleteVideo = () => {
    if (!activeVideo || videoBusy) return;
    setVideoNotice(null);
    completeVideoSave.run({
      video: activeVideo,
      botId: activeBot?.id ?? null,
      completedAt: new Date().toISOString(),
      externalVideoUrl: videoUrl.trim() || null,
    });
  };

  const handleSignOut = async () => {
    await authClient.signOut();
    window.location.href = "/sign-in";
  };

  const tokenLimitLabel = useMemo(() => {
    const quota = runtime.quota;
    if (!quota) return null;
    if (quota.dailyTokenLimit) {
      return `${quota.tokensUsedToday.toLocaleString("en-US")} / ${quota.dailyTokenLimit.toLocaleString("en-US")} tokens`;
    }
    return `${quota.tokensUsedToday.toLocaleString("en-US")} tokens hôm nay`;
  }, [runtime.quota]);

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      {/* Thanh trạng thái trên cùng */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-2.5">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2.5 font-semibold">
            <img
              src="/ht-group-logo.png"
              alt="HT-Group - hợp tác"
              width={28}
              height={28}
              className="size-7 rounded-lg object-cover ring-1 ring-sky-400/30"
            />
            <span>HT-Group - hợp tác</span>
          </div>
          <Badge variant="outline" className="gap-1.5 text-xs">
            <span
              className={`size-2 rounded-full ${
                runtime.presenceStatus === "online" ? "bg-emerald-500" : "bg-amber-500"
              }`}
            />
            {runtime.presenceStatus === "online" ? "Online" : "Đang kết nối"}
          </Badge>
          {tokenLimitLabel ? (
            <Badge variant="secondary" className="text-xs font-normal">
              {tokenLimitLabel}
            </Badge>
          ) : null}
          {runtime.pendingOfflineCount > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void runtime.flushOfflineQueue()}
              disabled={runtime.isSyncingOffline}
            >
              {runtime.isSyncingOffline ? (
                <Loader2 className="mr-1.5 size-3.5 animate-spin" />
              ) : (
                <CloudUpload className="mr-1.5 size-3.5" />
              )}
              Đồng bộ {runtime.pendingOfflineCount} log offline
            </Button>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={runtime.openServerSetup}>
            <Settings2 className="mr-1.5 size-4" />
            Server
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => void handleSignOut()}>
            <LogOut className="mr-1.5 size-4" />
            Đăng xuất
          </Button>
        </div>
      </header>

      {/* Bố cục chính: Cột trái (Bots + Kênh được giao) & Cột phải (Giao việc + Báo cáo Video) */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside className="flex w-72 shrink-0 flex-col border-r border-border bg-muted/20">
          <ScrollArea className="flex-1 p-3">
            <div className="space-y-5">
              {/* Danh sách Bot được cấp (đã Redact 100% prompt/skills) */}
              <section className="space-y-2">
                <div className="flex items-center justify-between px-1">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Bot được cấp ({bots.length})
                  </h2>
                </div>
                {botsQuery.isPending ? (
                  <p className="px-2 py-3 text-xs text-muted-foreground">
                    Đang tải danh sách Bot...
                  </p>
                ) : bots.length === 0 ? (
                  <p className="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground">
                    Chưa có Bot nào được cấp cho phòng ban của bạn. Vui lòng liên hệ Quản trị viên.
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {bots.map((bot) => {
                      const selected = activeBot?.id === bot.id;
                      return (
                        <button
                          key={bot.id}
                          type="button"
                          onClick={() => setSelectedBotId(bot.id)}
                          className={`w-full rounded-lg border px-3 py-2.5 text-left transition-colors ${
                            selected
                              ? "border-primary bg-primary/10 text-foreground"
                              : "border-transparent bg-card/60 hover:bg-muted/70"
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <Bot className="size-4 shrink-0 text-primary" />
                            <span className="truncate text-sm font-medium">{bot.name}</span>
                          </div>
                          <p className="mt-1 truncate text-xs text-muted-foreground">
                            {bot.topicLabel}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>

              <Separator />

              {/* Danh sách Kênh YouTube / Facebook được phân công */}
              <section className="space-y-2">
                <h2 className="px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Kênh phụ trách ({channels.length})
                </h2>
                {channelsQuery.isPending ? (
                  <p className="px-2 py-3 text-xs text-muted-foreground">
                    Đang tải danh sách kênh...
                  </p>
                ) : channels.length === 0 ? (
                  <p className="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground">
                    Chưa có kênh YouTube/Facebook nào được phân công cho bạn.
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {channels.map((channel) => {
                      const selected = activeChannel?.id === channel.id;
                      return (
                        <button
                          key={channel.id}
                          type="button"
                          onClick={() => setSelectedChannelId(channel.id)}
                          className={`w-full rounded-lg border px-3 py-2 text-left transition-colors ${
                            selected
                              ? "border-primary bg-primary/10"
                              : "border-transparent bg-card/60 hover:bg-muted/70"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="flex items-center gap-1.5 truncate text-sm font-medium">
                              <Tv className="size-3.5 shrink-0 text-muted-foreground" />
                              <span className="truncate">{channel.name}</span>
                            </span>
                            <Badge variant="outline" className="text-[10px] uppercase">
                              {channel.platform}
                            </Badge>
                          </div>
                          <p className="mt-0.5 truncate text-xs text-muted-foreground">
                            {channel.niche}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          </ScrollArea>
        </aside>

        {/* Khu vực làm việc & Chat chính */}
        <main className="flex min-w-0 flex-1 flex-col">
          <HtgJobBoard enabled={runtime.serverHealthy} />
          {/* Thanh báo cáo sản xuất Video nhanh */}
          <div className="border-b border-border bg-muted/15 px-4 py-3">
            <Card className="border-border/70">
              <CardContent className="flex flex-wrap items-end gap-3 p-3">
                {activeVideo ? (
                  <>
                    <div className="min-w-48 flex-1 space-y-1">
                      <div className="flex items-center gap-2 text-xs text-emerald-600 dark:text-emerald-400">
                        <HardDrive className="size-3.5" />
                        <span>Đang sản xuất video: {activeVideo.title}</span>
                      </div>
                      <Input
                        placeholder="Dán link YouTube đã đăng (tùy chọn)"
                        value={videoUrl}
                        onChange={(event) => setVideoUrl(event.target.value)}
                      />
                    </div>
                    <Button
                      type="button"
                      onClick={() => void handleCompleteVideo()}
                      disabled={videoBusy}
                    >
                      {videoBusy ? (
                        <Loader2 className="mr-1.5 size-4 animate-spin" />
                      ) : (
                        <CheckCircle2 className="mr-1.5 size-4" />
                      )}
                      Báo cáo hoàn thành video
                    </Button>
                  </>
                ) : (
                  <>
                    <div className="min-w-48 flex-1 space-y-1">
                      <Label htmlFor="employee-video-title" className="text-xs">
                        Tên video đang sản xuất
                      </Label>
                      <Input
                        id="employee-video-title"
                        placeholder="Nhập tiêu đề video..."
                        value={videoTitle}
                        onChange={(event) => setVideoTitle(event.target.value)}
                      />
                    </div>
                    <div className="w-44 space-y-1">
                      <Label htmlFor="employee-video-category" className="text-xs">
                        Thể loại
                      </Label>
                      <Input
                        id="employee-video-category"
                        placeholder={activeChannel?.niche ?? "VD: Tin tức"}
                        value={videoCategory}
                        onChange={(event) => setVideoCategory(event.target.value)}
                      />
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => void handleStartVideo()}
                      disabled={videoBusy || !videoTitle.trim()}
                    >
                      {videoBusy ? (
                        <Loader2 className="mr-1.5 size-4 animate-spin" />
                      ) : (
                        <Play className="mr-1.5 size-4" />
                      )}
                      Bắt đầu video
                    </Button>
                  </>
                )}
              </CardContent>
            </Card>
            {videoNotice ? (
              <p className="mt-1.5 text-xs text-muted-foreground">{videoNotice}</p>
            ) : null}
          </div>

          {/* Nội dung hội thoại với Bot */}
          <ScrollArea className="flex-1 p-4">
            {!activeBot ? (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                Chọn một Bot ở cột bên trái để bắt đầu giao việc.
              </div>
            ) : (
              <div className="mx-auto max-w-3xl space-y-4">
                <div className="rounded-lg border border-border/70 bg-muted/30 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold">{activeBot.name}</h3>
                    <Badge variant="secondary">{activeBot.topicLabel}</Badge>
                  </div>
                  {activeBot.description ? (
                    <p className="mt-1 text-xs text-muted-foreground">{activeBot.description}</p>
                  ) : null}
                </div>

                {threadQuery.isPending ? (
                  <p className="text-center text-xs text-muted-foreground">
                    Đang tải lịch sử hội thoại...
                  </p>
                ) : (threadQuery.data?.messages ?? []).length === 0 ? (
                  <p className="py-12 text-center text-sm text-muted-foreground">
                    Nhập yêu cầu bên dưới để giao việc cho {activeBot.name}.
                  </p>
                ) : (
                  (threadQuery.data?.messages ?? []).map((message) => {
                    const isUser = message.role === "user";
                    const text = extractTextFromBlocks(message.blocks);
                    return (
                      <div
                        key={message.id}
                        className={`flex ${isUser ? "justify-end" : "justify-start"}`}
                      >
                        <div
                          className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-4 py-2.5 text-sm ${
                            isUser
                              ? "bg-primary text-primary-foreground"
                              : "border border-border bg-card text-card-foreground"
                          }`}
                        >
                          {text || "..."}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </ScrollArea>

          {/* Khung nhập yêu cầu giao việc */}
          <div className="border-t border-border p-4">
            <div className="mx-auto max-w-3xl space-y-2">
              {chatFeedback ? <p className="text-xs text-destructive">{chatFeedback}</p> : null}
              <div className="flex items-end gap-2">
                <Textarea
                  rows={2}
                  placeholder={
                    activeBot
                      ? `Giao việc cho ${activeBot.name}...`
                      : "Chọn một Bot trước khi gửi yêu cầu"
                  }
                  value={promptText}
                  onChange={(event) => setPromptText(event.target.value)}
                  disabled={!activeBot || sendingChat}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      void handleSendChat();
                    }
                  }}
                />
                <Button
                  type="button"
                  onClick={() => void handleSendChat()}
                  disabled={!activeBot || !promptText.trim() || sendingChat}
                >
                  {sendingChat ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Send className="size-4" />
                  )}
                  <span className="ml-1.5">Gửi</span>
                </Button>
              </div>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
