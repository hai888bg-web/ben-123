import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@rakazo/ui-web";
import { AlertTriangle, Lock, LogOut, RefreshCw, ShieldAlert } from "lucide-react";
import type { EmployeeLockState } from "../../../lib/enterprise/enterprise-client-errors";

/**
 * Màn hình khóa (Lock Screen) khi `useHeartbeat` hoặc yêu cầu AI nhận mã lỗi:
 * - `403_LICENSE_EXPIRED`: Hết hạn License.
 * - `403_LICENSE_SUSPENDED`: Tài khoản bị Admin tạm khóa hoặc thu hồi.
 * - `403_DEVICE_LIMIT_EXCEEDED`: Vượt số thiết bị cho phép (Device Binding).
 * - `429_QUOTA_EXCEEDED`: Đã sử dụng hết hạn mức Token/Ngân sách trong ngày.
 */

export interface EmployeeLockScreenProps {
  lock: EmployeeLockState;
  onRetry: () => void;
  onSignOut: () => void;
}

const LOCK_TITLE: Record<EmployeeLockState["reason"], string> = {
  license_expired: "Giấy phép sử dụng đã hết hạn",
  license_suspended: "Tài khoản đang bị tạm khóa",
  device_limit: "Vượt quá giới hạn thiết bị đăng nhập",
  quota_exceeded: "Đã đạt hạn mức Token AI hôm nay",
};

export function EmployeeLockScreen({ lock, onRetry, onSignOut }: EmployeeLockScreenProps) {
  const isQuota = lock.reason === "quota_exceeded";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-background/95 p-6 backdrop-blur-sm"
      role="alertdialog"
      aria-modal="true"
    >
      <Card className="w-full max-w-md border-destructive/40 shadow-xl">
        <CardHeader className="items-center text-center">
          <div
            className={`mb-2 flex size-12 items-center justify-center rounded-full ${
              isQuota
                ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
                : "bg-destructive/15 text-destructive"
            }`}
          >
            {isQuota ? (
              <AlertTriangle className="size-6" />
            ) : lock.reason === "device_limit" ? (
              <ShieldAlert className="size-6" />
            ) : (
              <Lock className="size-6" />
            )}
          </div>
          <Badge variant="outline" className="mb-1 font-mono text-xs">
            {lock.code}
          </Badge>
          <CardTitle className="text-lg">{LOCK_TITLE[lock.reason]}</CardTitle>
          <CardDescription className="pt-1">{lock.message}</CardDescription>
        </CardHeader>

        <CardContent className="flex flex-wrap items-center justify-center gap-2">
          <Button type="button" onClick={onRetry}>
            <RefreshCw className="mr-2 size-4" />
            Kiểm tra lại
          </Button>
          <Button type="button" variant="outline" onClick={onSignOut}>
            <LogOut className="mr-2 size-4" />
            Đăng xuất
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
