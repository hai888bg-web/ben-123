import type { BotVoiceConfig } from "@rakazo/contracts";
import {
  DEFAULT_NARRATION_VOICE_SPEED,
  MAX_NARRATION_VOICE_SPEED,
  MIN_NARRATION_VOICE_SPEED,
} from "@rakazo/contracts";
import { readVoiceAudio, readVoiceError, requestDeadline, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  OptionSelect,
  Spinner,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff, Volume2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Notice } from "../../../components/Notice";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { selectedSpaceId, withSpaceHeaders } from "../../../lib/query/rpc";
import { errorText, voiceAccountErrorText } from "../../../lib/query/user-error";

const VOICE_TEST_TIMEOUT_MS = 65_000;

function clampSpeed(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_NARRATION_VOICE_SPEED;
  return (
    Math.round(
      Math.min(MAX_NARRATION_VOICE_SPEED, Math.max(MIN_NARRATION_VOICE_SPEED, parsed)) * 100,
    ) / 100
  );
}

export function BotNarrationVoiceDialog({
  botId,
  open,
  onOpenChange,
}: {
  botId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const providerIdField = useId();
  const apiKeyField = useId();
  const voiceIdField = useId();
  const speedField = useId();

  const configQuery = useQuery({
    ...queries.bots.voiceConfig.get.queryOptions({ input: { botId } }),
    enabled: open,
  });
  const catalogQuery = useQuery({
    ...queries.voice.catalog.queryOptions(),
    enabled: open,
  });

  const providerChoices = (catalogQuery.data ?? []).filter(
    (entry) => entry.narrationSpeed || entry.freeformVoice,
  );
  const preferredProvider =
    providerChoices.find((entry) => entry.narrationSpeed)?.id ?? providerChoices[0]?.id ?? "";

  const [provider, setProvider] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [voiceId, setVoiceId] = useState("");
  const [speedText, setSpeedText] = useState(String(DEFAULT_NARRATION_VOICE_SPEED));
  const [notice, setNotice] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);

  function stopPlayback() {
    testAbortRef.current?.abort();
    testAbortRef.current = null;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.onended = null;
      audioRef.current.onerror = null;
      audioRef.current = null;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
  }

  useEffect(() => {
    if (!open) {
      stopPlayback();
      setNotice(null);
      setTestError(null);
      setShowKey(false);
      setApiKey("");
    }
  }, [open]);

  useEffect(() => stopPlayback, []);

  useEffect(() => {
    if (!open || !configQuery.data) return;
    setProvider(configQuery.data.provider || preferredProvider);
    setVoiceId(configQuery.data.voiceId);
    setSpeedText(String(configQuery.data.speed || DEFAULT_NARRATION_VOICE_SPEED));
  }, [open, configQuery.data, preferredProvider]);

  const savedConfigKey = queries.bots.voiceConfig.get.queryKey({ input: { botId } });
  const saveConfig = useSave<
    { provider: string; apiKey: string; voiceId: string; speed: number },
    BotVoiceConfig
  >({
    save: (input, rpc) =>
      rpc.bots.voiceConfig.save({
        botId,
        provider: input.provider,
        apiKey: input.apiKey || undefined,
        voiceId: input.voiceId,
        speed: input.speed,
      }),
    stale: [savedConfigKey],
    onSaved: (saved) => {
      queryClient.setQueryData(savedConfigKey, saved);
      setApiKey("");
      setShowKey(false);
      setTestError(null);
      setNotice("Đã lưu cấu hình giọng đọc.");
    },
  });

  const activeProvider = provider || configQuery.data?.provider || preferredProvider;
  const hasKey = Boolean(configQuery.data?.hasKey);
  const canSave =
    Boolean(activeProvider) &&
    Boolean(voiceId.trim()) &&
    (hasKey || Boolean(apiKey.trim())) &&
    !saveConfig.pending &&
    !testing;
  const canTest = Boolean(voiceId.trim()) && !saveConfig.pending && !testing;

  function handleSave() {
    setNotice(null);
    setTestError(null);
    saveConfig.run({
      provider: activeProvider,
      apiKey: apiKey.trim(),
      voiceId: voiceId.trim(),
      speed: clampSpeed(speedText),
    });
  }

  async function handleTestVoice() {
    const trimmedVoice = voiceId.trim();
    if (!trimmedVoice) return;
    stopPlayback();
    setNotice(null);
    setTestError(null);
    setTesting(true);
    const controller = new AbortController();
    testAbortRef.current = controller;
    const deadline = requestDeadline(
      VOICE_TEST_TIMEOUT_MS,
      "Tạo giọng thử bị quá thời gian.",
      controller.signal,
    );
    try {
      const spaceId = selectedSpaceId();
      const res = await withAbort(
        fetch("/api/voice/bot-narration-test", {
          method: "POST",
          headers: withSpaceHeaders({ "content-type": "application/json" }, spaceId),
          credentials: "include",
          body: JSON.stringify({
            botId,
            provider: activeProvider || undefined,
            apiKey: apiKey.trim() || undefined,
            voiceId: trimmedVoice,
            speed: clampSpeed(speedText),
          }),
          signal: deadline.signal,
        }),
        deadline.signal,
      );
      if (!res.ok) {
        const body = await readVoiceError(res, deadline.signal);
        throw new Error(voiceAccountErrorText(body) ?? body.error ?? "Không tạo được giọng thử.");
      }
      const bytes = await readVoiceAudio(res, deadline.signal);
      const blob = new Blob([new Uint8Array(bytes)], {
        type: res.headers.get("content-type") ?? "audio/mpeg",
      });
      const url = URL.createObjectURL(blob);
      audioUrlRef.current = url;
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = () => {
        if (audioUrlRef.current === url) {
          URL.revokeObjectURL(url);
          audioUrlRef.current = null;
        }
        if (audioRef.current === audio) audioRef.current = null;
      };
      audio.onerror = () => {
        setTestError("Không phát được đoạn âm thanh vừa tạo.");
      };
      await audio.play();
      const usedVoice = res.headers.get("x-voice-id") || trimmedVoice;
      setNotice(`Đang phát thử bằng mã giọng: ${usedVoice}`);
    } catch (error) {
      if (!controller.signal.aborted) {
        setTestError(errorText(error, "Không tạo được giọng thử."));
      }
    } finally {
      deadline.dispose();
      if (testAbortRef.current === controller) testAbortRef.current = null;
      setTesting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Giọng đọc video</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          {configQuery.isLoading && !configQuery.data ? (
            <div className="grid place-items-center py-6">
              <Spinner className="size-5 text-muted-foreground" aria-label="Đang tải cấu hình…" />
            </div>
          ) : (
            <>
              {saveConfig.error ? (
                <Notice tone="error">
                  {errorText(saveConfig.error, "Không lưu được cấu hình.")}
                </Notice>
              ) : null}
              {testError ? <Notice tone="error">{testError}</Notice> : null}
              {notice ? <Notice tone="success">{notice}</Notice> : null}

              <Field>
                <FieldLabel htmlFor={providerIdField}>Nhà cung cấp</FieldLabel>
                {providerChoices.length > 0 ? (
                  <OptionSelect
                    id={providerIdField}
                    value={activeProvider}
                    disabled={saveConfig.pending || testing}
                    options={providerChoices.map((entry) => ({
                      value: entry.id,
                      label: entry.name,
                    }))}
                    onValueChange={setProvider}
                  />
                ) : (
                  <Input id={providerIdField} value={activeProvider} readOnly />
                )}
              </Field>

              <Field>
                <FieldLabel htmlFor={apiKeyField}>Khoá API</FieldLabel>
                <div className="flex items-center gap-2">
                  <Input
                    id={apiKeyField}
                    type={showKey ? "text" : "password"}
                    autoComplete="off"
                    value={apiKey}
                    disabled={saveConfig.pending || testing}
                    placeholder={
                      hasKey ? "Đã lưu khoá mã hoá (để trống nếu giữ nguyên)" : "Dán khoá API"
                    }
                    onChange={(event) => {
                      setApiKey(event.target.value);
                      setNotice(null);
                    }}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={showKey ? "Ẩn khoá API" : "Hiện khoá API"}
                    onClick={() => setShowKey((visible) => !visible)}
                  >
                    {showKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </Button>
                </div>
              </Field>

              <Field>
                <FieldLabel htmlFor={voiceIdField}>Mã giọng đầy đủ</FieldLabel>
                <Input
                  id={voiceIdField}
                  type="text"
                  autoComplete="off"
                  value={voiceId}
                  disabled={saveConfig.pending || testing}
                  placeholder="Dán mã giọng đầy đủ"
                  onChange={(event) => {
                    setVoiceId(event.target.value);
                    setNotice(null);
                  }}
                />
              </Field>

              <Field>
                <FieldLabel htmlFor={speedField}>Tốc độ đọc</FieldLabel>
                <Input
                  id={speedField}
                  type="number"
                  min={MIN_NARRATION_VOICE_SPEED}
                  max={MAX_NARRATION_VOICE_SPEED}
                  step={0.05}
                  value={speedText}
                  disabled={saveConfig.pending || testing}
                  onChange={(event) => {
                    setSpeedText(event.target.value);
                    setNotice(null);
                  }}
                  onBlur={() => setSpeedText(String(clampSpeed(speedText)))}
                />
              </Field>

              <div className="flex items-center justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={!canTest}
                  onClick={() => void bestEffort("test bot narration voice", handleTestVoice())}
                >
                  {testing ? (
                    <Spinner className="mr-1.5 size-4" />
                  ) : (
                    <Volume2 className="mr-1.5 size-4" />
                  )}
                  {testing ? "Đang tạo…" : "Tạo giọng thử"}
                </Button>
                <Button type="button" disabled={!canSave} onClick={handleSave}>
                  {saveConfig.pending ? <Spinner className="mr-1.5 size-4" /> : null}
                  {saveConfig.pending ? "Đang lưu…" : "Lưu"}
                </Button>
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
