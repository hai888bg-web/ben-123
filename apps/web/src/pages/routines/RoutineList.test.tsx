// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import type { Routine } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryUserProvider } from "../../lib/query/query";
import { useRoutineList } from "../shell/use-routine-list";
import { RoutineList, routineTriggerSummary } from "./RoutineList";

const editionState = vi.hoisted(() => ({ employee: false }));
vi.mock("../../lib/enterprise/edition", () => ({
  get APP_EDITION() {
    return editionState.employee ? "employee" : "admin";
  },
  get IS_EMPLOYEE_EDITION() {
    return editionState.employee;
  },
  get IS_ADMIN_EDITION() {
    return !editionState.employee;
  },
}));

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    i18n: { locale: "en" },
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => `${text}${values[index - 1] ?? ""}${part}`),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

function routine(index: number): Routine {
  return {
    id: `routine-${index}`,
    botId: "bot-1",
    name: `Routine ${index}`,
    prompt: "",
    crons: ["0 9 * * *"],
    timezone: "UTC",
    active: true,
    notify: true,
    inChat: false,
    webhookEnabled: false,
    githubEnabled: false,
    messageProvider: null,
    emailSenders: null,
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    watch: null,
    watchState: null,
    lastRunAt: null,
    nextRunAt: null,
    endsAt: null,
    createdAt: "2026-10-01T00:00:00.000Z",
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(props: Partial<ComponentProps<typeof RoutineList>>) {
  const handlers = { onCreate: vi.fn(), onEdit: vi.fn(), onStop: vi.fn(), onToggle: vi.fn() };
  await act(async () => {
    root.render(<RoutineList routines={[]} loaded {...handlers} {...props} />);
  });
  return handlers;
}

it("turns a routine off from its row's switch", async () => {
  const first = routine(1);
  const { onToggle, onEdit } = await render({ routines: [first] });
  const toggle = container.querySelector<HTMLElement>('[aria-label="Turn Routine 1 on or off"]');
  expect(toggle?.getAttribute("role")).toBe("switch");
  await act(async () => toggle?.click());
  expect(onToggle).toHaveBeenCalledExactlyOnceWith(first, false);
  expect(onEdit).not.toHaveBeenCalled();
});

it("previews only the first three routines", async () => {
  await render({ routines: [1, 2, 3, 4].map(routine), preview: true });
  expect([...container.querySelectorAll('[role="switch"]')]).toHaveLength(3);
  expect(container.textContent).not.toContain("Routine 4");
});

it("previews a New routine row once a bot has none", async () => {
  const { onCreate } = await render({ preview: true });
  const create = container.querySelector<HTMLButtonElement>(
    '[data-testid="routine-create-button"]',
  );
  expect(create?.textContent).toBe("New routine");
  await act(async () => create?.click());
  expect(onCreate).toHaveBeenCalledOnce();
});

it("still offers New routine when a bot's routines have not loaded", async () => {
  await render({ preview: true, loaded: false });
  expect(container.querySelector('[data-testid="routine-create-button"]')).not.toBeNull();
});

it("previews the soonest scheduled routines first", async () => {
  const later = { ...routine(1), nextRunAt: "2026-11-20T09:00:00.000Z" };
  const paused = { ...routine(2), active: false };
  const soon = { ...routine(3), nextRunAt: "2026-11-17T09:00:00.000Z" };
  const soonest = { ...routine(4), nextRunAt: "2026-11-16T09:00:00.000Z" };
  await render({ routines: [later, paused, soon, soonest], preview: true });
  expect(
    [...container.querySelectorAll('[role="switch"]')].map((node) =>
      node.getAttribute("aria-label"),
    ),
  ).toEqual(["Turn Routine 4 on or off", "Turn Routine 3 on or off", "Turn Routine 1 on or off"]);
});

it("offers no switch to restart a one-shot that already ran", async () => {
  const done = {
    ...routine(1),
    active: false,
    crons: ["@once"],
    lastRunAt: "2026-11-16T09:00:00.000Z",
  };
  await render({ routines: [done] });
  const toggle = container.querySelector('[aria-label="Turn Routine 1 on or off"]');
  expect(toggle?.hasAttribute("data-disabled")).toBe(true);
});

it("names a routine's owner only when it is another member's", async () => {
  await render({
    routines: [
      { ...routine(1), runsAs: { name: "Dana", isViewer: false } },
      { ...routine(2), runsAs: { name: "Riley", isViewer: true } },
      routine(3),
      { ...routine(4), runsAs: null },
    ],
  });
  expect(
    [...container.querySelectorAll('[data-testid="routine-owner"]')].map(
      (node) => node.textContent,
    ),
  ).toEqual(["Dana"]);
});

it("says until when a routine ends", () => {
  const year = new Date().getUTCFullYear();
  expect(routineTriggerSummary({ ...routine(1), endsAt: `${year}-11-30T23:59:59.999Z` })).toBe(
    "Every day at 9:00 AM, until Nov 30",
  );
});

it("shows the existing admin daily card and its owner controls", async () => {
  const daily = {
    ...routine(1),
    name: "HT-GROUP — QUÉT YOUTUBE 06:00 (CHƯA BẬT)",
    crons: ["0 7 * * *"],
    timezone: "Asia/Ho_Chi_Minh",
    active: false,
  };
  const previewRoutine = { ...routine(2), name: "HT-GROUP — KIỂM THỬ 09:00" };
  const onStart = vi.fn();
  const { onEdit, onToggle } = await render({
    preview: true,
    routines: [previewRoutine, daily],
    adminDaily: { routineId: daily.id, notice: "Máy chủ kiểm tra khi chạy.", onStart },
  });
  const card = container.querySelector<HTMLElement>('[data-testid="admin-daily-workflow"]');
  expect(card?.textContent).toContain("Quy trình hằng ngày");
  expect(card?.textContent).toContain("7:00 AM");
  expect(card?.textContent).toContain("Asia/Ho_Chi_Minh");
  expect(
    card?.querySelector<HTMLButtonElement>('[data-testid="admin-daily-start"]')?.disabled,
  ).toBe(false);
  expect(card?.querySelector('[role="switch"]')).not.toBeNull();
  await act(async () =>
    card?.querySelector<HTMLButtonElement>('[data-testid="admin-daily-start"]')?.click(),
  );
  expect(onStart).toHaveBeenCalledOnce();
  expect(container.textContent).toContain(previewRoutine.name);
  await act(async () =>
    [...(card?.querySelectorAll("button") ?? [])]
      .find((button) => button.textContent === "Sửa lịch")
      ?.click(),
  );
  expect(onEdit).toHaveBeenCalledExactlyOnceWith(daily);
  expect(onToggle).not.toHaveBeenCalled();
});

it("keeps the usual routine list when no admin daily configuration is provided", async () => {
  const daily = { ...routine(1), name: "HT-GROUP — QUÉT YOUTUBE 06:00 (CHƯA BẬT)", active: false };
  await render({ routines: [daily], preview: true });
  expect(container.querySelector('[data-testid="admin-daily-workflow"]')).toBeNull();
  expect(container.querySelector('[data-testid="admin-daily-start"]')).toBeNull();
  expect(container.textContent).toContain(daily.name);
});

it("lets the employee run the assigned daily workflow without edit or schedule controls", async () => {
  const daily = { ...routine(1), name: "HT-GROUP — QUY TRÌNH HẰNG NGÀY", active: false };
  const onStart = vi.fn();
  const handlers = await render({
    preview: true,
    routines: [daily],
    adminDaily: {
      routineId: daily.id,
      notice: "Máy chủ kiểm tra khi chạy.",
      onStart,
      employeeStartOnly: true,
    },
  });
  const card = container.querySelector<HTMLElement>('[data-testid="admin-daily-workflow"]');
  const start = card?.querySelector<HTMLButtonElement>('[data-testid="admin-daily-start"]');
  expect(start?.disabled).toBe(false);
  expect(card?.textContent).not.toContain("Sửa lịch");
  expect(card?.querySelector('[role="switch"]')).toBeNull();
  await act(async () => start?.click());
  expect(onStart).toHaveBeenCalledOnce();
  expect(handlers.onEdit).not.toHaveBeenCalled();
  expect(handlers.onToggle).not.toHaveBeenCalled();
});

it("disables employee start while a routine is already running", async () => {
  const daily = routine(1);
  const onStart = vi.fn();
  await render({
    routines: [daily],
    runningRoutineId: "another-routine",
    adminDaily: { routineId: daily.id, notice: "Đang kiểm tra.", onStart, employeeStartOnly: true },
  });
  const start = container.querySelector<HTMLButtonElement>('[data-testid="admin-daily-start"]');
  expect(start?.disabled).toBe(true);
  await act(async () => start?.click());
  expect(onStart).not.toHaveBeenCalled();
});

it("queries dailyStatus, sends htg-daily nonce, and refreshes thread on employee edition", async () => {
  editionState.employee = true;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const testRun = vi.fn(async () => ({ runId: "run-1", groupId: null }));
  const dailyStatusQueryFn = vi.fn(async () => ({
    state: "READY",
    total: 2,
    completed: 0,
    active: 0,
    blocked: 0,
    reason: "Sẵn sàng chạy 2 video",
  }));
  const queries = {
    routines: {
      list: { queryKey: ({ input }: { input: { botId: string } }) => ["routines", input.botId] },
      dailyStatus: {
        queryKey: ({ input }: { input: { routineId: string } }) => ["dailyStatus", input.routineId],
        queryOptions: ({ input, enabled }: { input: { routineId: string }; enabled: boolean }) => ({
          queryKey: ["dailyStatus", input.routineId],
          queryFn: dailyStatusQueryFn,
          enabled,
        }),
      },
    },
  };
  const daily = {
    ...routine(1),
    id: "daily-emp-1",
    botId: "bot-sy",
    name: "HT-GROUP — QUÉT YOUTUBE 06:00 (CHƯA BẬT)",
    active: false,
  };
  const refreshThread = vi.fn(async () => ({}) as never);
  let latestProps: ComponentProps<typeof RoutineList> | undefined;
  function Harness() {
    const props = useRoutineList({
      rpc: { routines: { testRun, update: vi.fn() } } as never,
      queries: queries as never,
      thread: {
        snapshot: null,
        routinesBotId: "bot-sy",
        routines: [daily],
        setRoutines: vi.fn(),
      } as never,
      active: { id: "bot-sy", name: "Sỹ" } as never,
      inGroup: false,
      activeBotId: { current: "bot-sy" },
      refreshThread,
      startRoutine: vi.fn(),
      stopRun: vi.fn(async () => undefined),
      setSendError: vi.fn(),
    });
    latestProps = { ...props, preview: true };
    return <RoutineList {...latestProps} />;
  }
  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <QueryUserProvider value="emp-1">
            <Harness />
          </QueryUserProvider>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(dailyStatusQueryFn).toHaveBeenCalled();
      expect(latestProps?.adminDaily?.dailyControl?.disabled).toBe(false);
    });
    expect(latestProps?.adminDaily?.employeeStartOnly).toBe(true);
    expect(latestProps?.adminDaily?.notice).toBe("Sẵn sàng chạy 2 video");
    await act(async () => {
      latestProps?.adminDaily?.onStart();
    });
    await vi.waitFor(() => {
      expect(testRun).toHaveBeenCalledWith({
        routineId: "daily-emp-1",
        clientNonce: expect.stringMatching(/^htg-daily:/),
      });
      expect(refreshThread).toHaveBeenCalledWith("bot-sy");
    });
  } finally {
    editionState.employee = false;
    queryClient.clear();
  }
});

it("recognizes Điều phối sản xuất hằng ngày 06:00 as the daily workflow on admin edition", async () => {
  editionState.employee = false;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const dailyStatusQueryFn = vi.fn(async () => ({
    state: "READY",
    total: 1,
    completed: 0,
    active: 0,
    blocked: 0,
    reason: "Sẵn sàng chạy 1 video",
  }));
  const queries = {
    routines: {
      list: { queryKey: ({ input }: { input: { botId: string } }) => ["routines", input.botId] },
      dailyStatus: {
        queryKey: ({ input }: { input: { routineId: string } }) => ["dailyStatus", input.routineId],
        queryOptions: ({ input, enabled }: { input: { routineId: string }; enabled: boolean }) => ({
          queryKey: ["dailyStatus", input.routineId],
          queryFn: dailyStatusQueryFn,
          enabled,
        }),
      },
    },
  };
  const daily = {
    ...routine(1),
    id: "daily-admin-1",
    botId: "bot-sy",
    name: "HT-GROUP — Điều phối sản xuất hằng ngày 06:00",
    active: false,
  };
  let latestProps: ComponentProps<typeof RoutineList> | undefined;
  function Harness() {
    const props = useRoutineList({
      rpc: { routines: { testRun: vi.fn(), update: vi.fn() } } as never,
      queries: queries as never,
      thread: {
        snapshot: null,
        routinesBotId: "bot-sy",
        routines: [daily],
        setRoutines: vi.fn(),
      } as never,
      active: { id: "bot-sy", name: "Sỹ" } as never,
      inGroup: false,
      activeBotId: { current: "bot-sy" },
      refreshThread: vi.fn(async () => ({}) as never),
      startRoutine: vi.fn(),
      stopRun: vi.fn(async () => undefined),
      setSendError: vi.fn(),
    });
    latestProps = { ...props, preview: true };
    return <RoutineList {...latestProps} />;
  }
  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <QueryUserProvider value="admin-1">
            <Harness />
          </QueryUserProvider>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(dailyStatusQueryFn).toHaveBeenCalled();
      expect(latestProps?.adminDaily?.routineId).toBe("daily-admin-1");
      expect(latestProps?.adminDaily?.dailyControl?.disabled).toBe(false);
    });
    expect(latestProps?.adminDaily?.employeeStartOnly).toBe(false);
  } finally {
    queryClient.clear();
  }
});
