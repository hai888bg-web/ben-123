import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
} from "@rakazo/ui-web";
import { CheckCircle2, Globe, Loader2, XCircle } from "lucide-react";
import { useState } from "react";
import {
  checkServerHealth,
  getConfiguredServerUrl,
  normalizeServerUrl,
  saveServerUrl,
} from "../../../lib/enterprise/server-config";

/**
 * Màn hình cấu hình `SERVER_URL` cho bản Employee Client.
 * Cho phép nhân viên dán đường dẫn Cloudflare Tunnel / Tailscale trỏ về máy Local của Sếp,
 * bấm "Kiểm tra kết nối" (gọi `GET /health`), rồi lưu lại vào localStorage.
 */

export interface ServerSetupScreenProps {
  onConfigured: (serverUrl: string) => void;
  onCancel?: () => void;
}

export function ServerSetupScreen({ onConfigured, onCancel }: ServerSetupScreenProps) {
  const [urlInput, setUrlInput] = useState(
    () =>
      getConfiguredServerUrl() ??
      (typeof window !== "undefined" && /^https?:$/i.test(window.location.protocol)
        ? window.location.origin
        : ""),
  );
  const [testing, setTesting] = useState(false);
  const [checkResult, setCheckResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const handleTestConnection = async () => {
    const normalized = normalizeServerUrl(urlInput);
    if (!normalized) {
      setCheckResult({
        ok: false,
        message: "Địa chỉ không hợp lệ. Vui lòng nhập đầy đủ http:// hoặc https://",
      });
      return;
    }

    setTesting(true);
    setCheckResult(null);
    const result = await checkServerHealth(normalized);
    setTesting(false);

    if (result.healthy) {
      setCheckResult({
        ok: true,
        message: `Kết nối thành công tới ${normalized} (${result.latencyMs} ms).`,
      });
    } else {
      setCheckResult({
        ok: false,
        message: result.error ?? "Không thể kết nối đến Server.",
      });
    }
  };

  const handleSave = () => {
    const normalized = normalizeServerUrl(urlInput);
    if (!normalized) {
      setCheckResult({
        ok: false,
        message: "Vui lòng nhập địa chỉ Server hợp lệ trước khi lưu.",
      });
      return;
    }
    const saved = saveServerUrl(normalized);
    onConfigured(saved);
  };

  return (
    <div className="flex min-h-full items-center justify-center bg-background p-6">
      <Card className="w-full max-w-lg border-border/80 shadow-lg">
        <CardHeader className="space-y-3">
          <div className="flex items-center gap-3">
            <img
              src="/ht-group-logo.png"
              alt="HT-Group - hợp tác"
              width={48}
              height={48}
              className="size-12 rounded-xl object-cover shadow-md ring-1 ring-sky-400/30"
            />
            <div>
              <div className="text-xs font-semibold uppercase tracking-wider text-primary">
                HT-Group - hợp tác
              </div>
              <CardTitle className="text-xl">Kết nối đến máy chủ công ty</CardTitle>
            </div>
          </div>
          <CardDescription>
            Nhập đường dẫn Server (Cloudflare Tunnel hoặc Tailscale) do Quản trị viên cung cấp.
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="enterprise-server-url">Địa chỉ Server (SERVER_URL)</Label>
            <div className="relative">
              <Globe className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                id="enterprise-server-url"
                type="url"
                placeholder="https://ai.congtyban.com"
                value={urlInput}
                onChange={(event) => {
                  setUrlInput(event.target.value);
                  setCheckResult(null);
                }}
                className="pl-9"
              />
            </div>
          </div>

          {checkResult ? (
            <div
              className={`flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-sm ${
                checkResult.ok
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : "border-destructive/40 bg-destructive/10 text-destructive"
              }`}
            >
              {checkResult.ok ? (
                <CheckCircle2 className="mt-0.5 size-4 shrink-0" />
              ) : (
                <XCircle className="mt-0.5 size-4 shrink-0" />
              )}
              <span>{checkResult.message}</span>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => void handleTestConnection()}
              disabled={testing}
            >
              {testing ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
              Kiểm tra kết nối
            </Button>

            <div className="flex items-center gap-2">
              {onCancel ? (
                <Button type="button" variant="ghost" onClick={onCancel}>
                  Quay lại
                </Button>
              ) : null}
              <Button type="button" onClick={handleSave} disabled={!urlInput.trim()}>
                Lưu và kết nối
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
