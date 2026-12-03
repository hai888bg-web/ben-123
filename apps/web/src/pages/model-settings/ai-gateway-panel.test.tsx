// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { DesktopAiGatewayStatus, RakazoDesktop } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopAiGatewayPanel } from "./ai-gateway-panel";

i18n.load("en", {});
i18n.activate("en");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeStatus(overrides: Partial<DesktopAiGatewayStatus> = {}): DesktopAiGatewayStatus {
  return {
    available: true,
    running: true,
    baseUrl: "http://127.0.0.1:18331/v1",
    apiKey: "tdapp_test_secret_1234567890",
    port: 18331,
    enginePort: 18317,
    binaryFound: true,
    error: null,
    accounts: [],
    ...overrides,
  };
}

describe("DesktopAiGatewayPanel", () => {
  afterEach(() => {
    delete (window as { rakazoDesktop?: RakazoDesktop }).rakazoDesktop;
    document.body.innerHTML = "";
  });

  it("auto-fills the embedded desktop port & key and triggers in-app login", async () => {
    const statusMock = vi.fn(async () => makeStatus());
    const startLoginMock = vi.fn(async () => ({
      sessionId: "sess1",
      provider: "antigravity" as const,
      status: "waiting_callback" as const,
      authUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=xyz",
      inputPrompt: null,
      output: "",
      error: null,
    }));
    const loginStatusMock = vi.fn(async () => ({
      sessionId: "sess1",
      provider: "antigravity" as const,
      status: "ok" as const,
      authUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=xyz",
      inputPrompt: null,
      output: "ok",
      error: null,
    }));
    (window as { rakazoDesktop?: RakazoDesktop }).rakazoDesktop = {
      aiGateway: {
        status: statusMock,
        restart: statusMock,
        startLogin: startLoginMock,
        loginStatus: loginStatusMock,
        sendLoginInput: vi.fn(async () => null),
        cancelLogin: vi.fn(async () => undefined),
        removeAccount: statusMock,
        toggleAccount: statusMock,
      },
    } as unknown as RakazoDesktop;

    const updateBaseUrl = vi.fn();
    const updateApiKey = vi.fn();
    const setModelId = vi.fn();
    const discoverModels = vi.fn();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <I18nProvider i18n={i18n}>
          <DesktopAiGatewayPanel
            baseUrl=""
            apiKey=""
            modelId="gpt-image-2.5"
            busy={false}
            hasSavedCredential={false}
            updateBaseUrl={updateBaseUrl}
            updateApiKey={updateApiKey}
            setModelId={setModelId}
            discoverModels={discoverModels}
          />
        </I18nProvider>,
      );
    });

    await vi.waitFor(() => {
      expect(updateBaseUrl).toHaveBeenCalledWith("http://127.0.0.1:18331/v1");
      expect(updateApiKey).toHaveBeenCalledWith("tdapp_test_secret_1234567890");
    });

    const geminiScopeBtn = [...container.querySelectorAll("button")].find(
      (btn) => btn.textContent?.trim() === "Gemini (Antigravity)",
    );
    expect(geminiScopeBtn).toBeDefined();
    await act(async () => {
      geminiScopeBtn!.click();
    });
    expect(updateBaseUrl).toHaveBeenCalledWith("http://127.0.0.1:18331/gemini/v1");
    expect(setModelId).toHaveBeenCalledWith("");

    const loginBtn = [...container.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("Đăng nhập Gemini (Antigravity)"),
    );
    expect(loginBtn).toBeDefined();
    expect(container.textContent).not.toContain("Gemini CLI");
    await act(async () => {
      loginBtn!.click();
    });
    expect(startLoginMock).toHaveBeenCalledWith("antigravity");

    await act(async () => {
      root.unmount();
    });
  });
});
