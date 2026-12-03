import { credentialIssue, MAX_PASSWORD_LENGTH } from "@rakazo/core";
import { Button, Input, Label } from "@rakazo/ui-web";
import { Eye, EyeOff, Globe } from "lucide-react";
import { useState } from "react";
import { authClient } from "../../../lib/auth/auth";
import {
  isServerUnreachableError,
  parseEnterpriseLockError,
} from "../../../lib/enterprise/enterprise-client-errors";
import { getEffectiveServerOrigin } from "../../../lib/enterprise/server-config";
import { desktopBridge } from "../../../lib/platform/desktop";
import { clearSpaceSelection } from "../../../lib/query/rpc";
import { authErrorText, credentialIssueText } from "../../../lib/query/user-error";
import { useOptionalEmployeeRuntime } from "./EmployeeRuntimeContext";

export interface EmployeeSignInFormProps {
  initialError?: string | null;
  Frame: React.ComponentType<{
    title: React.ReactNode;
    surface?: boolean;
    hideDesktopServerAction?: boolean;
    onSubmit: (event: React.FormEvent) => void;
    children: React.ReactNode;
  }>;
}

function formatEmployeeAuthError(error: unknown): string {
  const lock = parseEnterpriseLockError(error);
  if (lock) return lock.message;
  if (isServerUnreachableError(error)) {
    return "Không thể kết nối tới máy chủ. Vui lòng kiểm tra lại kết nối hoặc địa chỉ máy chủ.";
  }
  const code =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code.toUpperCase()
      : "";
  if (code === "INVALID_EMAIL_OR_PASSWORD") {
    return "Email hoặc mật khẩu không đúng.";
  }
  return authErrorText(
    error && typeof error === "object" ? (error as { code?: string; message?: string }) : undefined,
    "Không thể đăng nhập. Vui lòng kiểm tra lại tài khoản.",
  );
}

/**
 * Màn đăng nhập riêng cho bản Nhân viên: vào thẳng Email và Mật khẩu bằng tiếng Việt,
 * ẩn nút đăng ký mới, ẩn đăng nhập Google/Passkey và hiển thị địa chỉ máy chủ đang kết nối.
 */
export function EmployeeSignInForm({ initialError = null, Frame }: EmployeeSignInFormProps) {
  const runtime = useOptionalEmployeeRuntime();
  const desktop = desktopBridge();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  const connectedServer = runtime?.serverUrl || getEffectiveServerOrigin();
  const canChangeServer = Boolean(runtime?.openServerSetup || desktop?.server);

  const handleChangeServer = () => {
    if (runtime?.openServerSetup) {
      runtime.openServerSetup();
      return;
    }
    void desktop?.server?.change();
  };

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const issue = credentialIssue({ email, password });
    if (issue) {
      setError(credentialIssueText(issue));
      return;
    }

    setPending(true);
    setError(null);
    let entered = false;
    try {
      const result = await authClient.signIn.email({ email: email.trim(), password });
      if (result.error) {
        setError(formatEmployeeAuthError(result.error));
        return;
      }
      clearSpaceSelection();
      entered = true;
    } catch (caught) {
      setError(formatEmployeeAuthError(caught));
    } finally {
      if (!entered) setPending(false);
    }
  }

  return (
    <Frame title="Đăng nhập Nhân viên" surface hideDesktopServerAction onSubmit={submit}>
      <p className="mb-6 text-center text-body-sm text-muted-foreground">
        Dùng tài khoản do Quản trị viên cấp để vào làm việc.
      </p>

      <div className="w-full">
        <Label htmlFor="employee-email" className="text-muted-foreground">
          Email đăng nhập
        </Label>
        <Input
          id="employee-email"
          name="email"
          type="email"
          autoComplete="username"
          autoFocus
          required
          placeholder="nhanvien@congty.com"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          size="xl"
          className="mt-2"
        />
      </div>

      <div className="mt-4 w-full">
        <Label htmlFor="employee-password" className="text-muted-foreground">
          Mật khẩu
        </Label>
        <div className="relative mt-2">
          <Input
            id="employee-password"
            name="password"
            type={showPassword ? "text" : "password"}
            autoComplete="current-password"
            required
            maxLength={MAX_PASSWORD_LENGTH}
            placeholder="Nhập mật khẩu"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            size="xl"
            className="pr-11"
          />
          <button
            type="button"
            aria-label={showPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
            onClick={() => setShowPassword((prev) => !prev)}
            className="absolute right-3 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
          </button>
        </div>
      </div>

      {error ? (
        <p role="alert" className="mt-3 w-full text-body text-destructive">
          {error}
        </p>
      ) : null}

      <Button type="submit" size="xl" disabled={pending} className="mt-5 w-full">
        {pending ? "Đang đăng nhập…" : "Đăng nhập"}
      </Button>

      <div className="mt-6 flex w-full flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-4 text-xs text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
          <Globe className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate font-mono text-foreground/80">{connectedServer}</span>
        </span>
        {canChangeServer ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-auto px-2 py-1 text-xs"
            onClick={handleChangeServer}
          >
            Đổi máy chủ
          </Button>
        ) : null}
      </div>
    </Frame>
  );
}
