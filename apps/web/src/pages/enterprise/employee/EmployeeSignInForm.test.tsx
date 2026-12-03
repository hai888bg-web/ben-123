// @vitest-environment jsdom
import { ENTERPRISE_ERROR_CODES } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authClient } from "../../../lib/auth/auth";
import { EmployeeRuntimeProvider } from "./EmployeeRuntimeContext";
import { EmployeeSignInForm } from "./EmployeeSignInForm";

vi.mock("@rakazo/ui-web", () => ({
  Button: ({ children, ...props }: React.ComponentProps<"button">) => (
    <button {...props}>{children}</button>
  ),
  Input: (props: React.ComponentProps<"input">) => <input {...props} />,
  Label: ({ children, htmlFor, ...props }: React.ComponentProps<"label">) => (
    <label htmlFor={htmlFor} {...props}>
      {children}
    </label>
  ),
}));

vi.mock("../../../lib/auth/auth", () => ({
  authClient: {
    signIn: {
      email: vi.fn(),
    },
  },
}));

vi.mock("../../../lib/query/rpc", () => ({
  clearSpaceSelection: vi.fn(),
}));

const Frame = ({
  title,
  onSubmit,
  children,
}: {
  title: ReactNode;
  onSubmit: (event: React.FormEvent) => void;
  children: ReactNode;
}) => (
  <form onSubmit={onSubmit}>
    <h1>{title}</h1>
    {children}
  </form>
);

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function setInput(selector: string, value: string) {
  const el = host.querySelector<HTMLInputElement>(selector);
  expect(el).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el!.dispatchEvent(new Event("input", { bubbles: true }));
    el!.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("EmployeeSignInForm", () => {
  it("renders direct Vietnamese email/password login without sign-up or external OAuth links", async () => {
    const openServerSetup = vi.fn();
    await act(async () =>
      root.render(
        <EmployeeRuntimeProvider
          value={{
            serverUrl: "https://nv.vuatudong.com",
            serverHealthy: true,
            presenceStatus: "online",
            licenseStatus: null,
            expiresAt: null,
            quota: null,
            pendingOfflineCount: 0,
            isSyncingOffline: false,
            enqueueVideoLog: vi.fn(),
            enqueueErrorLog: vi.fn(),
            flushOfflineQueue: vi.fn(),
            reportLockState: vi.fn(),
            markServerUnreachable: vi.fn(),
            openServerSetup,
          }}
        >
          <EmployeeSignInForm Frame={Frame} />
        </EmployeeRuntimeProvider>,
      ),
    );

    expect(host.textContent).toContain("Đăng nhập Nhân viên");
    expect(host.textContent).toContain("https://nv.vuatudong.com");
    expect(host.textContent).not.toContain("Sign up");
    expect(host.textContent).not.toContain("Google");

    const passInput = host.querySelector<HTMLInputElement>("#employee-password");
    expect(passInput?.type).toBe("password");
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Hiện mật khẩu"]')?.click();
    });
    expect(passInput?.type).toBe("text");

    await act(async () => {
      const changeBtn = [...host.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("Đổi máy chủ"),
      );
      changeBtn?.click();
    });
    expect(openServerSetup).toHaveBeenCalledTimes(1);
  });

  it("submits credentials directly and shows Vietnamese errors for invalid login or suspended license", async () => {
    vi.mocked(authClient.signIn.email)
      .mockResolvedValueOnce({
        error: { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" },
      } as never)
      .mockResolvedValueOnce({
        error: {
          code: ENTERPRISE_ERROR_CODES.LICENSE_SUSPENDED,
          message: "Tài khoản đang bị tạm khóa.",
        },
      } as never);

    await act(async () => root.render(<EmployeeSignInForm Frame={Frame} />));
    await setInput("#employee-email", "  nv1@htgroup.vn  ");
    await setInput("#employee-password", "MatKhau123!");

    await act(async () => {
      host
        .querySelector("form")
        ?.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    });
    expect(authClient.signIn.email).toHaveBeenCalledWith({
      email: "nv1@htgroup.vn",
      password: "MatKhau123!",
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Email hoặc mật khẩu không đúng.",
    );

    await act(async () => {
      host
        .querySelector("form")
        ?.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Tài khoản đang bị tạm khóa.");
  });
});
