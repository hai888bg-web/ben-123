import type { Bot, Routine, ThreadSnapshot } from "@rakazo/contracts";
import { isActive } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useQuery } from "@tanstack/react-query";
import type { ComponentProps, RefObject } from "react";
import { useRef } from "react";
import { IS_ADMIN_EDITION, IS_EMPLOYEE_EDITION } from "../../lib/enterprise/edition";
import type { SpaceQueries } from "../../lib/query/query";
import { queryClient, useSave } from "../../lib/query/query";
import type { createSpaceRpc } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { routineNeedsOneShotArm } from "../../lib/routines/routine-draft";
import type { RoutineList } from "../routines/RoutineList";
import type { ThreadState } from "./chat/use-thread-state";

/** The open bot's routine list: what it shows while the bot's routines load, and its switches. */
export function useRoutineList({
  rpc,
  queries,
  thread,
  active,
  inGroup,
  activeBotId,
  refreshThread,
  startRoutine,
  stopRun,
  setSendError,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  queries: SpaceQueries;
  thread: ThreadState;
  active: Bot | undefined;
  inGroup: boolean;
  activeBotId: RefObject<string | undefined>;
  refreshThread: (botId: string) => Promise<ThreadSnapshot>;
  startRoutine: (routine?: Routine) => void;
  stopRun: () => Promise<unknown>;
  setSendError: (error: string | null) => void;
}): Omit<ComponentProps<typeof RoutineList>, "preview"> {
  // Until this visit's read lands, a bot shows the routines and skills it had last time.
  const cachedRoutines =
    inGroup || !active || thread.routinesBotId === active.id
      ? undefined
      : queryClient.getQueryData(queries.routines.list.queryKey({ input: { botId: active.id } }));
  // The on/off choice still to send for each routine whose switch was just pressed.
  const routineToggles = useRef(new Map<string, boolean>());
  const { snapshot } = thread;
  const routines =
    inGroup || !active
      ? []
      : thread.routinesBotId === active.id
        ? thread.routines
        : (cachedRoutines ?? []);
  const adminDaily =
    (IS_ADMIN_EDITION || IS_EMPLOYEE_EDITION) && active?.name === "Sỹ"
      ? routines.find(
          (routine) =>
            routine.name === "HT-GROUP — QUY TRÌNH HẰNG NGÀY" ||
            routine.name.startsWith("HT-GROUP — QUÉT YOUTUBE "),
        )
      : undefined;
  // Poll the daily card on both Admin and Employee editions. TanStack keys include user and space.
  const dailyStatus = useQuery(
    queries.routines.dailyStatus.queryOptions({
      input: { routineId: adminDaily?.id ?? "" },
      enabled: (IS_ADMIN_EDITION || IS_EMPLOYEE_EDITION) && Boolean(adminDaily),
      staleTime: 0,
      refetchInterval: 10_000,
      refetchOnWindowFocus: true,
      retry: false,
    }),
  );
  const dailyStart = useSave<{ routineId: string; botId: string }>({
    save: ({ routineId }) =>
      rpc.routines.testRun({
        routineId,
        clientNonce: `htg-daily:${crypto.randomUUID()}`,
      }),
    stale: ({ routineId, botId }) => [
      queries.routines.dailyStatus.queryKey({ input: { routineId } }),
      queries.routines.list.queryKey({ input: { botId } }),
    ],
    onSaved: async (_saved, { botId }) => {
      if (activeBotId.current === botId) {
        await bestEffort("refresh thread after daily start", refreshThread(botId));
      }
      await bestEffort("refresh daily status after daily start", dailyStatus.refetch());
    },
    onFailed: (error) => {
      setSendError(errorText(error));
    },
  });
  const status = dailyStatus.isError || !dailyStatus.data ? undefined : dailyStatus.data;
  const ratio = status?.total ? ` ${status.completed}/${status.total}` : "";
  const waiting = dailyStart.pending || dailyStatus.isPending;
  const label = waiting
    ? "Đang xác minh…"
    : status?.state === "READY"
      ? "Bắt đầu ngay"
      : status?.state === "RETRY"
        ? "Thử lại phần còn thiếu"
        : status?.state === "STARTING"
          ? "Đang khởi động…"
          : status?.state === "RUNNING"
            ? `Đang chạy${ratio}`
            : status?.state === "COMPLETE"
              ? `Hoàn thành${ratio}`
              : status?.state === "BLOCKED"
                ? `Chưa thể chạy${ratio}`
                : "Chưa xác minh được";
  const canStart = !waiting && (status?.state === "READY" || status?.state === "RETRY");
  return {
    routines,
    adminDaily: adminDaily
      ? {
          routineId: adminDaily.id,
          employeeStartOnly: IS_EMPLOYEE_EDITION,
          notice: status?.reason ?? "Đang đọc trạng thái thật từ máy chủ.",
          dailyControl: { label, disabled: !canStart },
          onStart: () => {
            if (
              dailyStart.pending ||
              !canStart ||
              (IS_EMPLOYEE_EDITION && snapshot?.run && isActive(snapshot.run.status))
            ) {
              return;
            }
            dailyStart.run({ routineId: adminDaily.id, botId: adminDaily.botId });
          },
        }
      : undefined,
    // A bot opened for the first time has no routines to show yet, which is not the same as none.
    loaded:
      !active || inGroup || thread.routinesBotId === active.id || cachedRoutines !== undefined,
    runningRoutineId:
      IS_EMPLOYEE_EDITION &&
      adminDaily &&
      (dailyStart.pending || (snapshot?.run && isActive(snapshot.run.status)))
        ? adminDaily.id
        : snapshot?.run && isActive(snapshot.run.status)
          ? (snapshot.run.routineId ?? undefined)
          : undefined,
    onCreate: () => startRoutine(),
    onEdit: startRoutine,
    onStop: () => void stopRun(),
    onToggle: (routine, on) => {
      // A one-shot that never ran needs a run time, which only its editor can take.
      if (on && routineNeedsOneShotArm(routine, routine.crons)) {
        startRoutine(routine);
        return;
      }
      thread.setRoutines((current) =>
        current.map((item) => (item.id === routine.id ? { ...item, active: on } : item)),
      );
      // One update per routine at a time, so quick presses cannot race; the last one wins.
      const queued = routineToggles.current.get(routine.id);
      routineToggles.current.set(routine.id, on);
      if (queued !== undefined) return;
      void (async () => {
        let sent: boolean | undefined;
        try {
          while (routineToggles.current.get(routine.id) !== sent) {
            sent = routineToggles.current.get(routine.id);
            await rpc.routines.update({ routineId: routine.id, active: sent });
          }
        } catch (error) {
          setSendError(errorText(error));
        } finally {
          routineToggles.current.delete(routine.id);
          // Another bot opened since must not have its own refresh superseded.
          if (activeBotId.current === routine.botId)
            void bestEffort("refresh thread after routine toggle", refreshThread(routine.botId));
        }
      })();
    },
  };
}
