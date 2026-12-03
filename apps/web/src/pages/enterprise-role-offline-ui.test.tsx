// @vitest-environment jsdom
import { ENTERPRISE_ERROR_CODES } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as RpcModule from "../lib/query/rpc";

interface MockSessionState {
  isPending: boolean;
  data: {
    user: { id: string; email: string; name: string; createdAt?: string };
    session?: { createdAt: string };
  } | null;
  error: { status?: number } | null;
}

const CANARY_PROMPT = "CANARY_SYS_PROMPT_991";
const CANARY_SKILL = "CANARY_SKILL_MD_882";
const CANARY_PLAYBOOK = "CANARY_PLAYBOOK_773";
const CANARY_MCP_URL = "http://mcp-server:3200/mcp";

const state = vi.hoisted(() => ({
  session: {
    isPending: false,
    data: {
      user: { id: "user-admin-1", email: "admin@studio.test", name: "Studio Boss" },
      session: { createdAt: "2026-11-28T00:00:00.000Z" },
    },
    error: null,
  } as MockSessionState,
  me: {
    userId: "user-admin-1",
    email: "admin@studio.test",
    name: "Studio Boss",
    spaceId: "space-yt-1",
    isDeploymentOwner: false,
    isAdmin: true,
    labsAvailable: [],
    systemRole: "super_admin",
    license: { status: "active", expiresAt: null, valid: true },
  } as Record<string, unknown>,
  rawBotSecrets: [
    {
      id: "bot-1",
      name: "Bot Kịch Bản Tech",
      topicLabel: "Script",
      instructions: "CANARY_SYS_PROMPT_991",
      instructionHistory: [{ instructions: "CANARY_SYS_PROMPT_991" }],
    },
  ],
  secretSkills: [{ id: "sk-1", name: "yt-secret", content: "CANARY_SKILL_MD_882" }],
  secretPlaybooks: [{ id: "pb-1", name: "Secret Playbook", playbook: "CANARY_PLAYBOOK_773" }],
  secretMcpServers: [{ id: "mcp-1", name: "Private MCP", endpoint: "http://mcp-server:3200/mcp" }],
  departments: [
    {
      id: "dept-yt-1",
      name: "Phòng YouTube",
      kind: "youtube",
      maxBots: 4,
      bots: [
        {
          id: "bot-1",
          name: "Bot Kịch Bản Tech",
          title: "Script",
          description: "Script helper",
          topicLabel: "Script",
          color: "#2563eb",
        },
        {
          id: "bot-2",
          name: "Bot SEO Tiêu Đề",
          title: "SEO",
          description: "SEO helper",
          topicLabel: "SEO",
          color: "#059669",
        },
        {
          id: "bot-3",
          name: "Bot Thumbnail",
          title: "Thumbnail",
          description: "Thumbnail helper",
          topicLabel: "Thumbnail",
          color: "#d97706",
        },
        {
          id: "bot-4",
          name: "Bot Shorts",
          title: "Shorts",
          description: "Shorts helper",
          topicLabel: "Shorts",
          color: "#dc2626",
        },
      ],
      members: [{ userId: "user-emp-1", name: "Nguyễn Văn A", role: "employee" }],
    },
    {
      id: "dept-fb-1",
      name: "Phòng Facebook",
      kind: "facebook",
      maxBots: 4,
      bots: [],
      members: [],
    },
  ],
  licenses: [
    {
      userId: "user-emp-1",
      licenseId: "lic-emp-1",
      name: "Nguyễn Văn A",
      email: "emp1@studio.test",
      role: "employee",
      licenseStatus: "active",
      expiresAt: "2026-12-28T00:00:00.000Z",
      maxDevices: 1,
      presence: "online",
      lastHeartbeatAt: "2026-11-28T16:45:00.000Z",
      dailyTokenLimit: 50000,
    },
    {
      userId: "user-emp-2",
      licenseId: "lic-emp-2",
      name: "Trần Thị B",
      email: "emp2@studio.test",
      role: "employee",
      licenseStatus: "active",
      expiresAt: "2026-12-28T00:00:00.000Z",
      maxDevices: 1,
      presence: "offline",
      lastHeartbeatAt: null,
      dailyTokenLimit: 50000,
    },
  ],
  channels: [
    {
      id: "ch-yt-1",
      platform: "youtube",
      name: "Tech Daily",
      externalChannelId: "UC123",
      niche: "Tech",
      isActive: true,
      assignments: [{ userId: "user-emp-1", name: "Nguyễn Văn A", canPublish: true }],
    },
  ],
  telemetrySummary: {
    videosToday: 3,
    byGenre: [{ genre: "Tech", count: 3 }],
    byChannel: [{ channelId: "ch-yt-1", channelName: "Tech Daily", count: 3 }],
    avgDurationSeconds: 1800,
    tokensUsed: 25000,
    estimatedCostUsd: 0.09,
    onlineEmployees: 1,
    offlineEmployees: 1,
  },
  errors: [
    {
      id: "err-1",
      source: "employee_client",
      severity: "error",
      code: "NET_TIMEOUT",
      message: "Connection timed out",
      contextJson: {},
      resolvedAt: null,
    },
  ],
  signOutFn: vi.fn(async () => ({ data: { success: true }, error: null })),
  organizationsListFn: vi.fn(async () => ({
    organizations: [{ id: "org-1", spaceIds: ["space-yt-1"] }],
  })),
  reportVideoFn: vi.fn(async (input: Record<string, unknown>) => ({
    id: "v-new-1",
    ...input,
  })),
  createDeptFn: vi.fn(async (input: Record<string, unknown>) => ({ id: "dept-new", ...input })),
  grantBotFn: vi.fn(async (input: Record<string, unknown>) => ({ ok: true, ...input })),
  toggleLicenseFn: vi.fn(async (input: Record<string, unknown>) => ({
    userId: input.userId,
    licenseId: "lic-emp-1",
    status: input.status,
    expiresAt: null,
    revokedSessionCount: 1,
  })),
  createChannelFn: vi.fn(async (input: Record<string, unknown>) => ({ id: "ch-new", ...input })),
  resolveErrorFn: vi.fn(async (input: Record<string, unknown>) => ({
    ...input,
    resolvedAt: "2026-11-28T16:46:00.000Z",
  })),
}));

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    i18n: { locale: "en" },
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((acc, part, idx) => acc + part + (values[idx] ?? ""), ""),
  }),
}));

vi.mock("@lingui/core/macro", () => ({
  t: (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((acc, part, idx) => acc + part + (values[idx] ?? ""), ""),
}));

vi.mock("../lib/bootstrap", () => ({
  getLabs: () => [],
  subscribeLabs: () => () => {},
  getMaxUploadSizeBytes: () => 10_000_000,
  setLabs: vi.fn(),
  applyAccountCapabilities: vi.fn(),
  peekInitialBootstrap: () => undefined,
  peekBootstrapSeed: () => undefined,
  primeSpaceBootstrap: vi.fn(),
  discardPrimedBootstrap: vi.fn(),
  takeInitialBootstrap: vi.fn(async () => ({
    me: state.me,
    bots: state.departments[0]?.bots ?? [],
    groups: [],
    botSections: [],
    archivedBots: [],
    archivedGroups: [],
    thread: null,
    routines: [],
    spaces: [
      {
        id: "space-yt-1",
        name: "Phòng YouTube",
        bots: state.departments[0]?.bots ?? [],
        groups: [],
      },
    ],
  })),
}));

vi.mock("../lib/auth/auth", () => ({
  authClient: {
    useSession: () => ({
      ...state.session,
      refetch: vi.fn(async () => undefined),
    }),
    signOut: state.signOutFn,
    passkey: { listUserPasskeys: vi.fn(async () => ({ data: [] })) },
    $store: { notify: vi.fn() },
  },
}));

vi.mock("../lib/calls/call-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/calls/call-session")>();
  return {
    ...actual,
    syncCallIdentity: vi.fn(),
    endCallBeforeSignOut: vi.fn(async () => undefined),
    forgetSignedInUser: vi.fn(),
    sessionChangedUnderPage: vi.fn(() => false),
    useCallSession: () => null,
    startCall: vi.fn(),
    setCallMinimized: vi.fn(),
  };
});

vi.mock("../lib/auth/sso-auto-start", () => ({
  releaseSsoAutoStart: vi.fn(),
  holdSsoAutoStart: vi.fn(),
}));

vi.mock("../lib/auth/returning-user", () => ({
  hasSignedInBefore: () => true,
  rememberSignedIn: vi.fn(),
}));

vi.mock("../lib/composer/composer-draft", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/composer/composer-draft")>();
  return {
    ...actual,
    clearComposerDrafts: vi.fn(),
  };
});

vi.mock("../lib/preferences/remote-images-preference", () => ({
  remoteImagesPreference: { use: () => false },
}));

vi.mock("../lib/platform/performance", () => ({
  markOnce: vi.fn(),
  markAfterPaint: vi.fn(),
}));

vi.mock("../lib/platform/monitoring", () => ({
  identifyMonitoringUser: vi.fn(async () => undefined),
  reportClientError: vi.fn(),
}));

vi.mock("../components/billing/SubscriptionGate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/billing/SubscriptionGate")>();
  return {
    ...actual,
    SubscriptionGate: ({ children }: { children: ReactNode }) => children,
  };
});

vi.mock("../components/messages/markdown-link-prompt", () => ({
  MarkdownLinkPrompt: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("../components/call/AiDataConsentPrompt", () => ({
  AiDataConsentPrompt: () => null,
}));

vi.mock("../lib/query/rpc", async () => {
  const actual = await vi.importActual<typeof RpcModule>("../lib/query/rpc");
  const mockRpc = {
    me: vi.fn(async () => state.me),
    bootstrap: vi.fn(async () => ({
      me: state.me,
      bots: state.departments[0]?.bots ?? [],
      groups: [],
      botSections: [],
      archivedBots: [],
      archivedGroups: [],
      thread: null,
      routines: [],
      spaces: [
        {
          id: "space-yt-1",
          name: "Phòng YouTube",
          bots: state.departments[0]?.bots ?? [],
          groups: [],
        },
      ],
    })),
    analytics: { screen: vi.fn(async () => ({ ok: true })) },
    links: { favicon: vi.fn(async () => null) },
    organizations: { list: state.organizationsListFn },
    account: { me: vi.fn(async () => state.me) },
    agentSkills: {
      list: vi.fn(async () => (state.me.systemRole === "super_admin" ? state.secretSkills : [])),
    },
    skills: {
      list: vi.fn(async () => (state.me.systemRole === "super_admin" ? state.secretPlaybooks : [])),
    },
    mcp: {
      servers: {
        list: vi.fn(async () =>
          state.me.systemRole === "super_admin" ? state.secretMcpServers : [],
        ),
      },
    },
    messaging: { status: vi.fn(async () => ({ enabled: false, providers: [] })) },
    memory: { providerConfig: vi.fn(async () => null) },
    voice: {
      status: vi.fn(async () => null),
      voices: vi.fn(async () => []),
    },
    bots: {
      list: vi.fn(async () =>
        state.me.systemRole === "super_admin"
          ? state.rawBotSecrets
          : (state.departments[0]?.bots ?? []),
      ),
      get: vi.fn(async () =>
        state.me.systemRole === "super_admin" ? (state.rawBotSecrets[0] ?? null) : null,
      ),
      listArchived: vi.fn(async () => []),
      removePreview: vi.fn(async () => ({ ok: true })),
    },
    groups: { listArchived: vi.fn(async () => []) },
    spaces: {
      list: vi.fn(async () => ({
        current: {
          bots: state.departments[0]?.bots ?? [],
          botSections: [],
          groups: [],
        },
        spaces: [
          {
            id: "space-yt-1",
            name: "Phòng YouTube",
            bots: state.departments[0]?.bots ?? [],
            groups: [],
          },
        ],
        firstBotDue: false,
      })),
    },
    threads: {
      get: vi.fn(async () => ({ messages: [], threadId: "t-1", cursor: 0 })),
      head: vi.fn(async () => ({ threadId: "t-1", cursor: 0 })),
      send: vi.fn(async () => ({ taskId: "task-1", runId: "run-1" })),
    },
    routines: {
      list: vi.fn(async () => []),
      history: vi.fn(async () => []),
    },
    connections: {
      catalog: vi.fn(async () => []),
      list: vi.fn(async () => []),
    },
    models: {
      credentials: vi.fn(async () => []),
      list: vi.fn(async () => []),
    },
    pages: { list: vi.fn(async () => []) },
    usage: {
      breakdown: vi.fn(async () => ({})),
      limits: vi.fn(async () => []),
    },
    artifacts: { listSpace: vi.fn(async () => []) },
    meetings: {
      list: vi.fn(async () => []),
      transcript: vi.fn(async () => null),
    },
    meetingCalendar: {
      upcoming: vi.fn(async () => []),
      status: vi.fn(async () => ({ connected: false })),
    },
    preferences: { update: vi.fn(async () => ({ ok: true })) },
    notifications: { subscribe: vi.fn(async function* () {}) },
    presence: {
      heartbeat: vi.fn(async () => ({
        ok: true,
        status: "online",
        serverTime: "2026-11-28T16:45:30.000Z",
        lastHeartbeatAt: "2026-11-28T16:45:30.000Z",
        licenseStatus: "active",
        expiresAt: null,
        quota: {
          tokensUsedToday: 0,
          costMicrosToday: 0,
          dailyTokenLimit: 50000,
          dailyBudgetMicros: null,
        },
      })),
    },
    enterprise: {
      departments: {
        list: vi.fn(async () => state.departments),
        create: state.createDeptFn,
        grantBot: state.grantBotFn,
      },
      licenses: {
        list: vi.fn(async () => state.licenses),
        setStatus: state.toggleLicenseFn,
        upsert: vi.fn(async (input: Record<string, unknown>) => input),
      },
      channels: {
        list: vi.fn(async () => state.channels),
        create: state.createChannelFn,
        assignEmployee: vi.fn(async (input: Record<string, unknown>) => input),
      },
      telemetry: {
        summary: vi.fn(async () => state.telemetrySummary),
        listVideos: vi.fn(async () => []),
        listErrors: vi.fn(async () => state.errors),
        resolveError: state.resolveErrorFn,
        reportVideo: state.reportVideoFn,
      },
    },
    admin: {
      employees: {
        list: vi.fn(async () => ({
          serverTime: "2026-11-28T16:45:30.000Z",
          onlineThresholdSeconds: 60,
          employees: state.licenses,
        })),
      },
      licenses: {
        toggle: state.toggleLicenseFn,
      },
      telemetry: {
        overview: vi.fn(async () => state.telemetrySummary),
      },
    },
    employee: {
      license: {
        me: vi.fn(async () => ({
          userId: "user-emp-1",
          role: "employee",
          licenseStatus: (state.me.license as { status: string }).status,
          expiresAt: "2026-12-28T00:00:00.000Z",
          maxDevices: 1,
          presence: "online",
          lastHeartbeatAt: "2026-11-28T16:45:00.000Z",
          quota: {
            tokensUsedToday: 1200,
            costMicrosToday: 5000,
            dailyTokenLimit: 50000,
            dailyBudgetMicros: null,
          },
        })),
      },
      bots: {
        list: vi.fn(async () =>
          (state.departments[0]?.bots ?? []).map((bot) => ({
            id: bot.id,
            name: bot.name,
            avatar: "default",
            topicLabel: bot.topicLabel,
            description: "Topic helper",
          })),
        ),
      },
      channels: {
        list: vi.fn(async () => state.channels),
      },
      videos: {
        start: vi.fn(async (input: Record<string, unknown>) => ({
          id: "v-start-1",
          startedAt: "2026-11-28T16:45:00.000Z",
          ...input,
        })),
        complete: state.reportVideoFn,
      },
      telemetry: {
        syncOffline: vi.fn(async () => ({ ok: true, acceptedIds: [], duplicateIds: [] })),
      },
    },
  };
  return {
    ...actual,
    rpc: mockRpc,
    rpcForSpace: () => mockRpc,
    createSpaceRpc: () => mockRpc,
  };
});

import { App } from "../App";
import { signOut } from "../lib/auth/sign-out";
import {
  leaveUnavailableSpace,
  ORGANIZATION_SPACES_STORAGE_KEY,
  selectedSpaceId,
  selectSpace,
} from "../lib/query/rpc";

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;
const originalLocation = window.location;

function setControlledInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function resetFixtureState() {
  state.departments = [
    {
      id: "dept-yt-1",
      name: "Phòng YouTube",
      kind: "youtube",
      maxBots: 4,
      bots: [
        {
          id: "bot-1",
          name: "Bot Kịch Bản Tech",
          title: "Script",
          description: "Script helper",
          topicLabel: "Script",
          color: "#2563eb",
        },
        {
          id: "bot-2",
          name: "Bot SEO Tiêu Đề",
          title: "SEO",
          description: "SEO helper",
          topicLabel: "SEO",
          color: "#059669",
        },
        {
          id: "bot-3",
          name: "Bot Thumbnail",
          title: "Thumbnail",
          description: "Thumbnail helper",
          topicLabel: "Thumbnail",
          color: "#d97706",
        },
        {
          id: "bot-4",
          name: "Bot Shorts",
          title: "Shorts",
          description: "Shorts helper",
          topicLabel: "Shorts",
          color: "#dc2626",
        },
      ],
      members: [{ userId: "user-emp-1", name: "Nguyễn Văn A", role: "employee" }],
    },
    {
      id: "dept-fb-1",
      name: "Phòng Facebook",
      kind: "facebook",
      maxBots: 4,
      bots: [],
      members: [],
    },
  ];
  state.licenses = [
    {
      userId: "user-emp-1",
      licenseId: "lic-emp-1",
      name: "Nguyễn Văn A",
      email: "emp1@studio.test",
      role: "employee",
      licenseStatus: "active",
      expiresAt: "2026-12-28T00:00:00.000Z",
      maxDevices: 1,
      presence: "online",
      lastHeartbeatAt: "2026-11-28T16:45:00.000Z",
      dailyTokenLimit: 50000,
    },
    {
      userId: "user-emp-2",
      licenseId: "lic-emp-2",
      name: "Trần Thị B",
      email: "emp2@studio.test",
      role: "employee",
      licenseStatus: "active",
      expiresAt: "2026-12-28T00:00:00.000Z",
      maxDevices: 1,
      presence: "offline",
      lastHeartbeatAt: null,
      dailyTokenLimit: 50000,
    },
  ];
  state.channels = [
    {
      id: "ch-yt-1",
      platform: "youtube",
      name: "Tech Daily",
      externalChannelId: "UC123",
      niche: "Tech",
      isActive: true,
      assignments: [{ userId: "user-emp-1", name: "Nguyễn Văn A", canPublish: true }],
    },
  ];
  state.telemetrySummary = {
    videosToday: 3,
    byGenre: [{ genre: "Tech", count: 3 }],
    byChannel: [{ channelId: "ch-yt-1", channelName: "Tech Daily", count: 3 }],
    avgDurationSeconds: 1800,
    tokensUsed: 25000,
    estimatedCostUsd: 0.09,
    onlineEmployees: 1,
    offlineEmployees: 1,
  };
  state.errors = [
    {
      id: "err-1",
      source: "employee_client",
      severity: "error",
      code: "NET_TIMEOUT",
      message: "Connection timed out",
      contextJson: {},
      resolvedAt: null,
    },
  ];
}

async function renderRoute(initialEntry: string) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <App />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await flush();
  });
}

async function resolveEnterpriseModule(candidates: string[], description: string) {
  for (const specifier of candidates) {
    try {
      return (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
    } catch {
      // Try next candidate path.
    }
  }
  throw new Error(
    `M4/M5 UI module not implemented yet (${description}). Checked: ${candidates.join(", ")}`,
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  if (typeof window.matchMedia !== "function") {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  }
  if (typeof Element.prototype.scrollTo !== "function") {
    Element.prototype.scrollTo = () => {};
  }
  if (typeof globalThis.ResizeObserver !== "function") {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  }
  window.localStorage.clear();
  resetFixtureState();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  state.session = {
    isPending: false,
    data: {
      user: { id: "user-admin-1", email: "admin@studio.test", name: "Studio Boss" },
      session: { createdAt: "2026-11-28T00:00:00.000Z" },
    },
    error: null,
  };
  state.me = {
    userId: "user-admin-1",
    email: "admin@studio.test",
    name: "Studio Boss",
    spaceId: "space-yt-1",
    isDeploymentOwner: false,
    isAdmin: true,
    labsAvailable: [],
    systemRole: "super_admin",
    license: { status: "active", expiresAt: null, valid: true },
  };
  vi.clearAllMocks();
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  queryClient.clear();
  if (typeof Element.prototype.scrollTo !== "function") {
    Element.prototype.scrollTo = () => {};
  }
  if (typeof globalThis.ResizeObserver !== "function") {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  }
  window.localStorage.clear();
  if (window.location !== originalLocation) {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: originalLocation,
    });
  }
  vi.unstubAllGlobals();
});

describe("Enterprise Server Offline & Maintenance UI (F11)", () => {
  it("[E2E-T1-F11-01] renders Server Offline / Đang bảo trì cleanly on 503 outage without AppFailed crash", async () => {
    state.session = { isPending: false, data: null, error: { status: 503 } };

    await renderRoute("/app");

    expect(container.querySelector('[data-rakazo-app-state="failed"]')).toBeNull();
    expect(container.textContent).toContain("Server Offline / Đang bảo trì");
  });

  it("[E2E-T1-F11-04] disables AI chat and automation run actions while Server Offline / Đang bảo trì is active", async () => {
    state.session = {
      isPending: false,
      data: {
        user: {
          id: "user-emp-1",
          email: "emp1@studio.test",
          name: "Nguyễn Văn A",
          createdAt: "2026-11-28T00:00:00.000Z",
        },
        session: { createdAt: "2026-11-28T00:00:00.000Z" },
      },
      error: { status: 502 },
    };
    state.me.systemRole = "employee";
    state.me.isAdmin = false;

    const offlineUi = await resolveEnterpriseModule(
      [
        "./enterprise/employee/ServerOfflineOverlay",
        "./enterprise/employee/EmployeeWorkspacePage",
        "../components/offline/ServerOfflineBanner",
        "./employee/EmployeeWorkspace",
      ],
      "Offline AI Chat disable gate",
    );
    expect(offlineUi).toBeTruthy();

    await renderRoute("/app");
    const sendBtn = container.querySelector(
      'button[aria-label="Send"], button[data-testid="chat-send"]',
    ) as HTMLButtonElement | null;
    expect(container.textContent).toContain("Server Offline / Đang bảo trì");
    expect(sendBtn?.disabled).toBe(true);
  });

  it("[E2E-T1-F11-05] clears Server Offline / Đang bảo trì automatically when server health recovers", async () => {
    state.session = { isPending: false, data: null, error: { status: 503 } };
    await renderRoute("/app");
    expect(container.textContent).toContain("Server Offline / Đang bảo trì");

    state.session = {
      isPending: false,
      data: {
        user: { id: "user-admin-1", email: "admin@studio.test", name: "Studio Boss" },
      },
      error: null,
    };
    await renderRoute("/app");

    await vi.waitFor(() => {
      expect(container.textContent).not.toContain("Server Offline / Đang bảo trì");
    });
  });
});

describe("Enterprise Admin Dashboard UI (F8)", () => {
  it("[E2E-T1-F8-01] renders Department management with 3-4 topic bots per department", async () => {
    await resolveEnterpriseModule(
      [
        "./enterprise/admin/AdminDepartmentsPage",
        "./admin/AdminDashboardPage",
        "./admin/DepartmentsPage",
        "./admin/index",
      ],
      "Admin Departments view",
    );
    await renderRoute("/admin/departments");

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Phòng YouTube");
    });
    expect(container.textContent).toContain("Script");
    expect(container.textContent).toContain("SEO");
    expect(container.textContent).toContain("Thumbnail");
    expect(container.textContent).toContain("Shorts");
  });

  it("[E2E-T1-F8-02] allows toggling Employee License status and configuring expiry/limits", async () => {
    await resolveEnterpriseModule(
      [
        "./enterprise/admin/AdminLicensesPage",
        "./enterprise/admin/AdminEmployeesPage",
        "./admin/AdminDashboardPage",
        "./admin/LicensesPage",
        "./admin/index",
      ],
      "Admin Licenses view",
    );
    await renderRoute("/admin/licenses");

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Nguyễn Văn A");
    });
    const suspendButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      /suspend|tạm ngưng/i.test(btn.textContent ?? ""),
    );
    expect(suspendButton).toBeTruthy();
    await act(async () => {
      suspendButton?.click();
      await flush();
    });
    expect(state.toggleLicenseFn).toHaveBeenCalled();
  });

  it("[E2E-T1-F8-03] renders Content Channels and assigned employee staff", async () => {
    await resolveEnterpriseModule(
      [
        "./enterprise/admin/AdminChannelsPage",
        "./admin/AdminDashboardPage",
        "./admin/ChannelsPage",
        "./admin/index",
      ],
      "Admin Channels view",
    );
    await renderRoute("/admin/channels");

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Tech Daily");
    });
    expect(container.textContent).toContain("Tech");
    expect(container.textContent).toContain("Nguyễn Văn A");
  });

  it("[E2E-T1-F8-04] renders Telemetry summary (videos today, genre, channel, duration, AI tokens/cost) without raw IDs", async () => {
    await resolveEnterpriseModule(
      [
        "./enterprise/admin/AdminTelemetryPage",
        "./enterprise/admin/AdminOverviewPage",
        "./admin/AdminDashboardPage",
        "./admin/TelemetryPage",
        "./admin/index",
      ],
      "Admin Telemetry view",
    );
    await renderRoute("/admin/telemetry");

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Tech Daily");
    });
    expect(container.textContent).toContain("25,000");
    expect(container.textContent).not.toContain("ch-yt-1");
  });

  it("[E2E-T1-F8-05] displays Online and Offline Heartbeat presence badges for employees", async () => {
    await resolveEnterpriseModule(
      [
        "./enterprise/admin/AdminLicensesPage",
        "./enterprise/admin/AdminEmployeesPage",
        "./admin/AdminDashboardPage",
        "./admin/TelemetryPage",
        "./admin/LicensesPage",
      ],
      "Admin Heartbeat presence view",
    );
    await renderRoute("/admin/licenses");

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Nguyễn Văn A");
      expect(container.textContent).toContain("Trần Thị B");
    });
    expect(container.textContent).toMatch(/online/i);
    expect(container.textContent).toMatch(/offline/i);
  });

  it("[E2E-T1-F8-06] renders System Error Logs and lets Admin resolve an entry", async () => {
    await resolveEnterpriseModule(
      [
        "./enterprise/admin/AdminErrorLogsPage",
        "./admin/AdminDashboardPage",
        "./admin/ErrorLogsPage",
        "./admin/index",
      ],
      "Admin Error Logs view",
    );
    await renderRoute("/admin/errors");

    await vi.waitFor(() => {
      expect(container.textContent).toContain("NET_TIMEOUT");
    });
    const resolveButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      /resolve|đã xử lý/i.test(btn.textContent ?? ""),
    );
    expect(resolveButton).toBeTruthy();
    await act(async () => {
      resolveButton?.click();
      await flush();
    });
    expect(state.resolveErrorFn).toHaveBeenCalled();
  });

  it("[E2E-T2-F8-01] blocks EMPLOYEE from rendering /admin/* routes or fetching admin telemetry", async () => {
    state.session = {
      isPending: false,
      data: {
        user: {
          id: "user-emp-1",
          email: "emp1@studio.test",
          name: "Nguyễn Văn A",
          createdAt: "2026-11-28T00:00:00.000Z",
        },
        session: { createdAt: "2026-11-28T00:00:00.000Z" },
      },
      error: null,
    };
    state.me = {
      ...state.me,
      userId: "user-emp-1",
      email: "emp1@studio.test",
      name: "Nguyễn Văn A",
      isAdmin: false,
      systemRole: "employee",
    };

    for (const path of ["/admin", "/admin/departments", "/admin/licenses", "/admin/telemetry"]) {
      await renderRoute(path);
      expect(container.textContent).not.toContain("25,000");
      expect(container.textContent).toMatch(/access denied|không có quyền|employee|sign in/i);
    }
  });

  it("[E2E-T2-F8-02] scopes DEPT_MANAGER UI to own department and hides global license revocation", async () => {
    state.session = {
      isPending: false,
      data: { user: { id: "user-mgr-1", email: "mgr@studio.test", name: "Manager YT" } },
      error: null,
    };
    state.me = {
      ...state.me,
      userId: "user-mgr-1",
      isAdmin: false,
      systemRole: "dept_manager",
    };
    await resolveEnterpriseModule(
      [
        "./enterprise/admin/AdminDepartmentsPage",
        "./admin/AdminDashboardPage",
        "./admin/DepartmentsPage",
      ],
      "Dept Manager scoped view",
    );

    await renderRoute("/admin/departments");
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Phòng YouTube");
    });
    expect(container.textContent).not.toContain("Phòng Facebook");
    expect(container.textContent).not.toMatch(/revoke license|thu hồi giấy phép/i);
  });

  it("[E2E-T2-F8-03] handles zero-data empty states cleanly without NaN or Infinity", async () => {
    state.departments = [];
    state.licenses = [];
    state.channels = [];
    state.errors = [];
    state.telemetrySummary = {
      videosToday: 0,
      byGenre: [],
      byChannel: [],
      avgDurationSeconds: 0,
      tokensUsed: 0,
      estimatedCostUsd: 0,
      onlineEmployees: 0,
      offlineEmployees: 0,
    };

    await resolveEnterpriseModule(
      [
        "./enterprise/admin/AdminTelemetryPage",
        "./admin/AdminDashboardPage",
        "./admin/TelemetryPage",
      ],
      "Admin zero-data Telemetry view",
    );
    await renderRoute("/admin/telemetry");

    await vi.waitFor(() => {
      expect(container.querySelector('[data-rakazo-app-state="failed"]')).toBeNull();
      expect(container.textContent).not.toContain("Something went wrong");
      expect(container.textContent).not.toContain("NaN");
      expect(container.textContent).not.toContain("Infinity");
    });
  });

  it("[E2E-T2-F8-04] surfaces inline form validation errors on invalid department/bot-cap input", async () => {
    await resolveEnterpriseModule(
      [
        "./enterprise/admin/AdminDepartmentsPage",
        "./admin/AdminDashboardPage",
        "./admin/DepartmentsPage",
      ],
      "Admin Department validation form",
    );
    await renderRoute("/admin/departments");

    const submitButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      /create|tạo phòng ban/i.test(btn.textContent ?? ""),
    );
    expect(submitButton).toBeTruthy();
    await act(async () => {
      submitButton?.click();
      await flush();
    });
    expect(state.createDeptFn).not.toHaveBeenCalled();
  });

  it("[E2E-T2-F8-05] enforces UI copy hygiene: zero raw IDs and zero em-dash clause joins", async () => {
    await resolveEnterpriseModule(
      [
        "./enterprise/admin/AdminTelemetryPage",
        "./admin/AdminDashboardPage",
        "./admin/TelemetryPage",
      ],
      "Admin copy hygiene check",
    );
    await renderRoute("/admin/telemetry");

    const renderedText = container.textContent ?? "";
    expect(container.querySelector('[data-rakazo-app-state="failed"]')).toBeNull();
    expect(renderedText).not.toContain("Something went wrong");
    expect(renderedText).not.toMatch(/\S\s*—\s*\S/);
    expect(renderedText).not.toContain("lic-emp-1");
    expect(renderedText).not.toContain("dept-yt-1");
  });
});

describe("Restricted Employee Client UI (F9)", () => {
  beforeEach(() => {
    state.session = {
      isPending: false,
      data: {
        user: {
          id: "user-emp-1",
          email: "emp1@studio.test",
          name: "Nguyễn Văn A",
          createdAt: "2026-11-28T00:00:00.000Z",
        },
        session: { createdAt: "2026-11-28T00:00:00.000Z" },
      },
      error: null,
    };
    state.me = {
      userId: "user-emp-1",
      email: "emp1@studio.test",
      name: "Nguyễn Văn A",
      spaceId: "space-yt-1",
      isDeploymentOwner: false,
      isAdmin: false,
      labsAvailable: [],
      systemRole: "employee",
      license: { status: "active", expiresAt: "2026-12-28T00:00:00.000Z", valid: true },
    };
  });

  it("[E2E-T1-F9-01] renders Projects, Chat, Automations, Assigned Channels, and Video Report without Admin links", async () => {
    await resolveEnterpriseModule(
      [
        "./enterprise/employee/EmployeeWorkspacePage",
        "./employee/EmployeeWorkspace",
        "./employee/VideoReportForm",
      ],
      "Employee restricted workspace",
    );
    await renderRoute("/app");

    const text = container.textContent ?? "";
    expect(text).toContain("Projects");
    expect(text).toContain("Chat");
    expect(text).toContain("Automations");
    expect(text).toContain("Tech Daily");
    expect(text).not.toContain("Admin Dashboard");
  });

  it("[E2E-T1-F9-02] executes bot chat without exposing Edit Instructions, Instruction History, Skills, or MCP Servers", async () => {
    await resolveEnterpriseModule(
      ["./enterprise/employee/EmployeeWorkspacePage", "./employee/EmployeeWorkspace"],
      "Employee bot chat view",
    );
    await renderRoute("/app/bot-1");

    const text = container.textContent ?? "";
    expect(text).toContain("Bot Kịch Bản Tech");
    expect(text).toContain("Tech Daily");
    expect(text).not.toContain("Edit Instructions");
    expect(text).not.toContain("Instruction History");
    expect(text).not.toContain("MCP Servers");
    expect(text).not.toContain(CANARY_PROMPT);
  });

  it("[E2E-T1-F9-03] submits Video Completion Report form from Employee UI", async () => {
    await resolveEnterpriseModule(
      [
        "./enterprise/employee/EmployeeWorkspacePage",
        "./employee/VideoReportForm",
        "./employee/EmployeeWorkspace",
      ],
      "Employee Video Completion Report form",
    );
    await renderRoute("/app");

    const titleInput = container.querySelector('input[name="title"]') as HTMLInputElement | null;
    expect(titleInput).toBeTruthy();
    await act(async () => {
      if (titleInput) setControlledInputValue(titleInput, "Review iPhone 18");
      const form = titleInput?.closest("form");
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flush();
    });
    expect(state.reportVideoFn).toHaveBeenCalled();
  });

  it("[E2E-T1-F9-04] omits Knowledge/Skills, Bot Instructions, API Keys, MCP Configs, and Admin Settings from DOM", async () => {
    await resolveEnterpriseModule(
      ["./enterprise/employee/EmployeeWorkspacePage", "./employee/EmployeeWorkspace"],
      "Employee secret hiding check",
    );
    await renderRoute("/app");

    expect(container.querySelector('[data-rakazo-app-state="failed"]')).toBeNull();
    expect(container.textContent).not.toContain("Something went wrong");
    expect(container.textContent).toContain("Bot Kịch Bản Tech");
    expect(container.textContent).toContain("Tech Daily");

    const html = container.innerHTML;
    expect(html).not.toContain(CANARY_PROMPT);
    expect(html).not.toContain(CANARY_SKILL);
    expect(html).not.toContain(CANARY_PLAYBOOK);
    expect(html).not.toContain(CANARY_MCP_URL);
    expect(html).not.toContain("API Keys");
    expect(html).not.toContain("Edit Instructions");
    expect(html).not.toContain("MCP Servers");
  });

  it("[E2E-T1-F9-05] renders License Lock screen instead of workspace when Employee license is suspended/expired", async () => {
    state.me.license = { status: "suspended", expiresAt: null, valid: false };
    await resolveEnterpriseModule(
      [
        "./enterprise/employee/EmployeeLockScreen",
        "./enterprise/employee/EmployeeGuardShell",
        "./employee/LicenseGate",
        "./employee/LicenseLockScreen",
        "./employee/EmployeeWorkspace",
      ],
      "Employee License Lock screen",
    );
    await renderRoute("/app");

    expect(container.textContent).toMatch(/suspended|tạm ngưng|license/i);
    expect(container.textContent).not.toContain("Bot Kịch Bản Tech");
  });

  it("[E2E-T2-F9-01] prevents Employee from unlocking Instructions, Skills, or MCP tabs via URL params", async () => {
    await resolveEnterpriseModule(
      ["./enterprise/employee/EmployeeWorkspacePage", "./employee/EmployeeWorkspace"],
      "Employee URL param guard",
    );
    for (const query of ["?tab=instructions", "?tab=skills", "?tab=mcp"]) {
      await renderRoute(`/app/bot-1${query}`);
      expect(container.querySelector('[data-rakazo-app-state="failed"]')).toBeNull();
      expect(container.textContent).not.toContain("Something went wrong");
      expect(container.textContent).toContain("Bot Kịch Bản Tech");
      expect(container.textContent).toContain("Tech Daily");
      expect(container.innerHTML).not.toContain(CANARY_PROMPT);
      expect(container.innerHTML).not.toContain(CANARY_SKILL);
      expect(container.innerHTML).not.toContain(CANARY_MCP_URL);
      expect(container.innerHTML).not.toContain("Edit Instructions");
      expect(container.innerHTML).not.toContain("MCP Servers");
    }
  });

  it("[E2E-T2-F9-02] renders clear empty states when Employee has 0 assigned channels and 0 granted bots", async () => {
    state.departments[0]!.bots = [];
    state.channels = [];
    await resolveEnterpriseModule(
      [
        "./enterprise/employee/EmployeeWorkspacePage",
        "./employee/EmployeeWorkspace",
        "./employee/VideoReportForm",
      ],
      "Employee zero-bot empty state",
    );
    await renderRoute("/app");

    expect(container.textContent).toContain("No bots assigned to your department yet");
  });

  it("[E2E-T2-F9-03] validates blank title and negative duration client-side before calling reportVideo", async () => {
    await resolveEnterpriseModule(
      [
        "./enterprise/employee/EmployeeWorkspacePage",
        "./employee/VideoReportForm",
        "./employee/EmployeeWorkspace",
      ],
      "Employee Video Report validation",
    );
    await renderRoute("/app");

    const titleInput = container.querySelector('input[name="title"]') as HTMLInputElement | null;
    expect(titleInput).toBeTruthy();
    await act(async () => {
      if (titleInput) setControlledInputValue(titleInput, "   ");
      titleInput
        ?.closest("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await flush();
    });
    expect(state.reportVideoFn).not.toHaveBeenCalled();
  });

  it("[E2E-T2-F9-04] clears tampered rakazo:space-id from localStorage via leaveUnavailableSpace", async () => {
    selectSpace("space-fb-unauthorized");
    expect(selectedSpaceId()).toBe("space-fb-unauthorized");

    const reloadSpy = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        origin: originalLocation.origin || "http://localhost",
        href: originalLocation.href,
        pathname: originalLocation.pathname,
        reload: reloadSpy,
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ json: await state.organizationsListFn() })),
    );

    await leaveUnavailableSpace("space-fb-unauthorized");

    expect(state.organizationsListFn).toHaveBeenCalledOnce();
    expect(window.localStorage.getItem("rakazo:space-id")).toBeNull();
    expect(reloadSpy).toHaveBeenCalledOnce();
  });

  it("[E2E-T2-F9-05] clears user session, rakazo:space-id, and rakazo:org-spaces on signOut", async () => {
    selectSpace("space-yt-1");
    window.localStorage.setItem(ORGANIZATION_SPACES_STORAGE_KEY, JSON.stringify(["space-yt-1"]));

    const assignSpy = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        origin: originalLocation.origin || "http://localhost",
        href: originalLocation.href,
        pathname: originalLocation.pathname,
        assign: assignSpy,
      },
    });

    await signOut("/sign-in");

    expect(state.signOutFn).toHaveBeenCalledOnce();
    expect(window.localStorage.getItem("rakazo:space-id")).toBeNull();
    expect(window.localStorage.getItem(ORGANIZATION_SPACES_STORAGE_KEY)).toBeNull();
    expect(assignSpy).toHaveBeenCalledWith("/sign-in");
    const codes = ENTERPRISE_ERROR_CODES as Record<string, string>;
    expect(codes.LICENSE_SUSPENDED).toBe("LICENSE_SUSPENDED");
    expect(codes.ROLE_FORBIDDEN).toBe("ROLE_FORBIDDEN");
  });
});
