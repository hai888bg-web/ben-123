import { useTimeout } from "@rakazo/chat-ui/hooks";
import type {
  DesktopAiGatewayLoginState,
  DesktopAiGatewayOAuthProvider,
  DesktopAiGatewayStatus,
} from "@rakazo/contracts";
import { Button, Input } from "@rakazo/ui-web";
import { useEffect, useRef, useState } from "react";
import { desktopBridge } from "../../lib/platform/desktop";

type GatewayScope = "all" | "gemini" | "codex" | "claude";

const GATEWAY_SCOPES: ReadonlyArray<{ id: GatewayScope; label: string; suffix: string }> = [
  { id: "gemini", label: "Gemini (Antigravity)", suffix: "/gemini/v1" },
  { id: "codex", label: "ChatGPT / Codex", suffix: "/codex/v1" },
  { id: "claude", label: "Claude", suffix: "/claude/v1" },
  { id: "all", label: "Tất cả", suffix: "/v1" },
];

function gatewayScopeUrl(baseUrl: string, scope: GatewayScope): string {
  const origin = baseUrl.trim().replace(/\/(?:gemini|codex|claude)?\/?v\d+[a-z]*\/?$/i, "");
  const suffix = GATEWAY_SCOPES.find((item) => item.id === scope)?.suffix ?? "/v1";
  return `${origin}${suffix}`;
}

function activeGatewayScope(currentUrl: string, embeddedBaseUrl: string): GatewayScope | null {
  const normalized = currentUrl.trim().replace(/\/+$/, "");
  for (const item of GATEWAY_SCOPES) {
    if (normalized === gatewayScopeUrl(embeddedBaseUrl, item.id)) return item.id;
  }
  return null;
}

function modelMatchesScope(modelId: string, scope: GatewayScope): boolean {
  const lower = modelId.trim().toLowerCase();
  if (!lower) return true;
  if (scope === "gemini") return lower.startsWith("gemini-");
  if (scope === "claude") return lower.startsWith("claude-");
  if (scope === "codex") return /^(?:gpt-|codex-|o\d)/i.test(lower);
  return true;
}

function providerScope(provider: DesktopAiGatewayOAuthProvider): GatewayScope {
  if (provider === "antigravity" || provider === "geminicli") return "gemini";
  if (provider === "codex") return "codex";
  if (provider === "claude") return "claude";
  return "all";
}

const LOGIN_PROVIDERS: ReadonlyArray<{ id: DesktopAiGatewayOAuthProvider; label: string }> = [
  { id: "antigravity", label: "Gemini (Antigravity)" },
  { id: "codex", label: "ChatGPT / Codex" },
  { id: "claude", label: "Claude" },
];

const LOGIN_STATUS_LABELS: Record<DesktopAiGatewayLoginState["status"], string> = {
  starting: "Đang mở phiên đăng nhập...",
  waiting_callback: "Đang chờ xác thực trên trình duyệt...",
  needs_input: "Cần nhập thông tin từ trình duyệt",
  ok: "Đăng nhập thành công",
  error: "Đăng nhập thất bại",
  canceled: "Đã huỷ đăng nhập",
};

export function DesktopAiGatewayPanel({
  baseUrl,
  apiKey,
  modelId = "",
  busy,
  hasSavedCredential,
  updateBaseUrl,
  updateApiKey,
  setModelId,
  discoverModels,
}: {
  baseUrl: string;
  apiKey: string;
  modelId?: string;
  busy: boolean;
  hasSavedCredential: boolean;
  updateBaseUrl: (next: string) => void;
  updateApiKey: (next: string) => void;
  setModelId?: (next: string) => void;
  discoverModels: () => void;
}) {
  const aiGateway = desktopBridge()?.aiGateway;
  const [status, setStatus] = useState<DesktopAiGatewayStatus | null>(null);
  const [login, setLogin] = useState<DesktopAiGatewayLoginState | null>(null);
  const [inputText, setInputText] = useState("");
  const [activeAction, setActiveAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pollTick, setPollTick] = useState(0);
  const [statusTick, setStatusTick] = useState(0);
  const autoAppliedRef = useRef(false);

  async function refreshStatus(autoFill = false) {
    if (!aiGateway) return;
    try {
      const next = await aiGateway.status();
      setStatus(next);
      setActionError(null);
      if (
        autoFill &&
        !autoAppliedRef.current &&
        next.available &&
        next.apiKey &&
        !hasSavedCredential &&
        !baseUrl.trim()
      ) {
        autoAppliedRef.current = true;
        updateBaseUrl(next.baseUrl);
        updateApiKey(next.apiKey);
      }
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : "Không đọc được trạng thái tổng đài.",
      );
    }
  }

  useEffect(() => {
    autoAppliedRef.current = false;
    void refreshStatus(true);
  }, [aiGateway]);

  const waitingForEngine = Boolean(
    aiGateway && status?.available && !status.running && status.binaryFound,
  );
  useTimeout(
    () => {
      void refreshStatus(false).finally(() => setStatusTick((count) => count + 1));
    },
    waitingForEngine && statusTick < 15 ? 1000 : null,
    statusTick,
  );

  const loginActive = Boolean(
    login &&
      (login.status === "starting" ||
        login.status === "waiting_callback" ||
        login.status === "needs_input"),
  );

  useTimeout(
    () => {
      if (!aiGateway || !login) return;
      void aiGateway
        .loginStatus(login.sessionId)
        .then(async (next) => {
          if (!next) return;
          setLogin(next);
          if (next.status === "ok") {
            const refreshed = await aiGateway.status();
            setStatus(refreshed);
            const scope = providerScope(next.provider);
            if (!hasSavedCredential && refreshed.apiKey) {
              selectGatewayScope(refreshed, scope);
            } else {
              discoverModels();
            }
          }
        })
        .catch((error: unknown) => {
          setActionError(error instanceof Error ? error.message : "Không kiểm tra được đăng nhập.");
        })
        .finally(() => setPollTick((count) => count + 1));
    },
    loginActive ? 900 : null,
    pollTick,
  );

  if (!aiGateway || !status?.available) return null;

  const currentScope = activeGatewayScope(baseUrl, status.baseUrl);
  const pointsToEmbedded =
    currentScope !== null && (!status.apiKey || !apiKey || apiKey === status.apiKey);

  function selectGatewayScope(targetStatus: DesktopAiGatewayStatus, scope: GatewayScope) {
    const targetUrl = gatewayScopeUrl(targetStatus.baseUrl, scope);
    if (baseUrl.trim().replace(/\/+$/, "") !== targetUrl) {
      updateBaseUrl(targetUrl);
    }
    if (targetStatus.apiKey) updateApiKey(targetStatus.apiKey);
    if (!modelMatchesScope(modelId, scope)) {
      setModelId?.("");
    }
    discoverModels();
  }

  function connectEmbeddedGateway() {
    if (!status) return;
    selectGatewayScope(status, currentScope ?? "all");
  }

  async function handleStartLogin(provider: DesktopAiGatewayOAuthProvider) {
    if (!aiGateway) return;
    setActiveAction("login");
    setActionError(null);
    setInputText("");
    try {
      const next = await aiGateway.startLogin(provider);
      setLogin(next);
      setPollTick((count) => count + 1);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Không khởi động được đăng nhập.");
    } finally {
      setActiveAction(null);
    }
  }

  async function handleSendInput() {
    if (!aiGateway || !login || !inputText.trim()) return;
    setActiveAction("input");
    setActionError(null);
    try {
      const next = await aiGateway.sendLoginInput(login.sessionId, inputText.trim());
      if (next) setLogin(next);
      setInputText("");
      setPollTick((count) => count + 1);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Không gửi được dữ liệu.");
    } finally {
      setActiveAction(null);
    }
  }

  async function handleCancelLogin() {
    if (!aiGateway || !login) return;
    setActiveAction("cancel");
    try {
      await aiGateway.cancelLogin(login.sessionId);
      setLogin(null);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Không huỷ được phiên đăng nhập.");
    } finally {
      setActiveAction(null);
    }
  }

  async function handleToggleAccount(fileName: string, disabled: boolean) {
    if (!aiGateway) return;
    setActiveAction("account");
    setActionError(null);
    try {
      const next = await aiGateway.toggleAccount(fileName, disabled);
      setStatus(next);
      discoverModels();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Không cập nhật được tài khoản.");
    } finally {
      setActiveAction(null);
    }
  }

  async function handleRemoveAccount(fileName: string) {
    if (!aiGateway) return;
    setActiveAction("account");
    setActionError(null);
    try {
      const next = await aiGateway.removeAccount(fileName);
      setStatus(next);
      discoverModels();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Không xoá được tài khoản.");
    } finally {
      setActiveAction(null);
    }
  }

  async function handleRestart() {
    if (!aiGateway) return;
    setActiveAction("restart");
    setActionError(null);
    try {
      const next = await aiGateway.restart();
      setStatus(next);
      setStatusTick(0);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Không khởi động lại được tổng đài.");
    } finally {
      setActiveAction(null);
    }
  }

  const runningAction = activeAction !== null;

  return (
    <div
      className="mb-4 rounded-xl border border-border bg-muted/30 p-3.5 text-body-sm text-foreground"
      data-testid="desktop-ai-gateway-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-medium">Tổng đài nội bộ OpenAI-HT-Group</p>
          <p className="text-muted-foreground">
            {status.running
              ? `Đang chạy tự động tại cổng ${status.port}`
              : status.binaryFound
                ? "Đang khởi động cổng nội bộ..."
                : "Chưa tìm thấy cliproxyapi trên máy."}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!pointsToEmbedded && status.apiKey ? (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={busy || runningAction}
              onClick={connectEmbeddedGateway}
            >
              Dùng cổng {status.port}
            </Button>
          ) : null}
          {!status.running ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={busy || runningAction}
              onClick={() => void handleRestart()}
            >
              Khởi động lại
            </Button>
          ) : null}
        </div>
      </div>

      {status.error ? (
        <p className="mt-2 text-destructive" role="status">
          {status.error}
        </p>
      ) : null}
      {actionError ? (
        <p className="mt-2 text-destructive" role="status">
          {actionError}
        </p>
      ) : null}

      <div className="mt-3 border-t border-border pt-3">
        <p className="mb-2 font-medium text-foreground">Lọc nhóm model trên cổng {status.port}</p>
        <div className="mb-3 flex flex-wrap gap-1.5">
          {GATEWAY_SCOPES.map((scope) => {
            const active = pointsToEmbedded && currentScope === scope.id;
            return (
              <Button
                key={scope.id}
                type="button"
                variant={active ? "secondary" : "outline"}
                size="xs"
                disabled={busy || runningAction || !status.apiKey}
                onClick={() => selectGatewayScope(status, scope.id)}
              >
                {scope.label}
              </Button>
            );
          })}
        </div>
        <p className="mb-2 font-medium text-foreground">Tài khoản đăng nhập trên app</p>
        {status.accounts.length > 0 ? (
          <ul className="mb-3 divide-y divide-border rounded-lg border border-border bg-background">
            {status.accounts.map((account) => (
              <li
                key={account.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
              >
                <div className="min-w-0">
                  <p className="truncate font-medium">{account.email ?? account.fileName}</p>
                  <p className="text-muted-foreground">
                    {account.provider} {account.disabled ? "(đang tạm tắt)" : "(đang hoạt động)"}
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={busy || runningAction}
                    onClick={() => void handleToggleAccount(account.fileName, !account.disabled)}
                  >
                    {account.disabled ? "Bật" : "Tắt"}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={busy || runningAction}
                    onClick={() => void handleRemoveAccount(account.fileName)}
                  >
                    Xoá
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mb-3 text-muted-foreground">
            Chưa có tài khoản nào. Bấm một nhà cung cấp bên dưới để đăng nhập trực tiếp.
          </p>
        )}

        <div className="flex flex-wrap gap-2">
          {LOGIN_PROVIDERS.map((provider) => (
            <Button
              key={provider.id}
              type="button"
              variant="outline"
              size="xs"
              disabled={busy || runningAction || loginActive || !status.binaryFound}
              onClick={() => void handleStartLogin(provider.id)}
            >
              Đăng nhập {provider.label}
            </Button>
          ))}
        </div>

        {login ? (
          <div className="mt-3 rounded-lg border border-border bg-background p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">{LOGIN_STATUS_LABELS[login.status]}</span>
              {loginActive ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={runningAction}
                  onClick={() => void handleCancelLogin()}
                >
                  Huỷ
                </Button>
              ) : null}
            </div>
            {login.authUrl ? (
              <p className="mt-1.5 break-all text-muted-foreground">
                Liên kết xác thực:{" "}
                <a
                  href={login.authUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-foreground underline"
                >
                  {login.authUrl}
                </a>
              </p>
            ) : null}
            {login.error ? (
              <p className="mt-1.5 text-destructive" role="status">
                {login.error}
              </p>
            ) : null}
            {login.status === "needs_input" ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Input
                  value={inputText}
                  onChange={(event) => setInputText(event.target.value)}
                  placeholder={login.inputPrompt ?? "Dán URL callback hoặc nhập lựa chọn"}
                  size="lg"
                  className="min-w-0 flex-1 text-foreground"
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={runningAction || !inputText.trim()}
                  onClick={() => void handleSendInput()}
                >
                  Gửi
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
