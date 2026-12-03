import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@rakazo/ui-web";
import { CloudOff, HardDrive, Loader2, RefreshCw, Settings2 } from "lucide-react";
import { useState } from "react";

/**
 * Màn hình mờ (Backdrop Blur Overlay) hiển thị khi `GET /health` thất bại (máy Local Admin tắt).
 * - Thông báo rõ ràng: "Server đang bảo trì, vui lòng chờ Sếp bật máy".
 * - Tự động thăm dò mỗi 10 giây (qua hook `useServerHealth`) và tự đóng mượt mà khi Sếp bật máy.
 * - Hiển thị số lượng bản ghi Telemetry đang được bảo vệ an toàn trong LocalStorage chờ đồng bộ.
 */

export interface ServerOfflineOverlayProps {
  serverUrl: string;
  lastError: string | null;
  pendingOfflineCount: number;
  onRetryNow: () => Promise<boolean>;
  onChangeServerUrl: () => void;
}

export function ServerOfflineOverlay({
  serverUrl,
  lastError,
  pendingOfflineCount,
  onRetryNow,
  onChangeServerUrl,
}: ServerOfflineOverlayProps) {
  const [checking, setChecking] = useState(false);

  const handleRetry = async () => {
    setChecking(true);
    try {
      await onRetryNow();
    } finally {
      setChecking(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/85 p-6 backdrop-blur-md"
      role="status"
      aria-live="polite"
    >
      <Card className="w-full max-w-md border-border/80 shadow-xl">
        <CardHeader className="items-center text-center">
          <div className="mb-2 flex size-12 items-center justify-center rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400">
            <CloudOff className="size-6" />
          </div>
          <CardTitle className="text-lg">Server đang bảo trì, vui lòng chờ Sếp bật máy</CardTitle>
          <CardDescription>
            Hệ thống đang tự động kiểm tra kết nối lại mỗi 10 giây. Ứng dụng sẽ tự mở khóa ngay khi
            máy chủ hoạt động trở lại.
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-4">
          <div className="rounded-lg border border-border/70 bg-muted/40 p-3 text-xs text-muted-foreground space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span>Địa chỉ Server:</span>
              <span className="truncate font-mono text-foreground">{serverUrl}</span>
            </div>
            {lastError ? <p className="text-destructive/90">{lastError}</p> : null}
          </div>

          {pendingOfflineCount > 0 ? (
            <div className="flex items-center justify-between rounded-lg border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-xs text-blue-700 dark:text-blue-300">
              <span className="flex items-center gap-2">
                <HardDrive className="size-4 shrink-0" />
                Log công việc lưu tạm trong LocalStorage
              </span>
              <Badge variant="secondary">{pendingOfflineCount} bản ghi chờ đồng bộ</Badge>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            <Button type="button" onClick={() => void handleRetry()} disabled={checking}>
              {checking ? (
                <Loader2 className="mr-2 size-4 animate-spin" />
              ) : (
                <RefreshCw className="mr-2 size-4" />
              )}
              Thử kết nối lại ngay
            </Button>
            <Button type="button" variant="outline" onClick={onChangeServerUrl}>
              <Settings2 className="mr-2 size-4" />
              Đổi địa chỉ Server
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
