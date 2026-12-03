import { t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { Routine } from "@rakazo/contracts";
import type { CronLabels } from "@rakazo/core";
import {
  ENGLISH_CRON_LABELS,
  formatCron,
  formatRoutineEnd,
  isOneShotRoutineCrons,
} from "@rakazo/core";
import { cronLabels } from "@rakazo/i18n/cron";
import { Button, Empty, EmptyHeader, EmptyMedia, EmptyTitle, Switch } from "@rakazo/ui-web";
import type { LucideIcon } from "lucide-react";
import {
  Clock,
  Eye,
  GitBranch,
  Globe,
  Mail,
  MessageSquare,
  Play,
  Plus,
  Repeat,
} from "lucide-react";
import { OwnerLabel } from "./routine-editor/access-note";

export function routineTriggerSummary(
  routine: Routine,
  labels: CronLabels = ENGLISH_CRON_LABELS,
  locale = "en",
): string {
  if (!routine.active) return t`Paused`;
  // Schedules first: they say when it runs, so they matter most when the line is cut off.
  const parts: string[] = routine.crons.map((cron) => formatCron(cron, labels));
  if (routine.watch) parts.push(t`When something changes`);
  if (routine.endsAt) {
    const end = formatRoutineEnd(routine.endsAt, routine.timezone, locale);
    parts.push(t`until ${end}`);
  }
  if (routine.messageProvider === "slack") parts.push(t`Slack message`);
  else if (routine.messageProvider === "teams") parts.push(t`Teams message`);
  else if (routine.messageProvider) parts.push(t`Message event`);
  if (routine.emailSenders) parts.push(t({ message: "Email", context: "routine trigger" }));
  if (routine.webhookEnabled) parts.push(t`When a webhook fires`);
  if (routine.githubEnabled) parts.push(t`Git event`);
  return parts.length > 0 ? parts.join(", ") : t`No trigger`;
}

/** The icon of the trigger the summary leads with. */
function routineTriggerIcon(routine: Routine): LucideIcon {
  if (routine.crons.length > 0) return Clock;
  if (routine.watch) return Eye;
  if (routine.messageProvider) return MessageSquare;
  if (routine.emailSenders) return Mail;
  if (routine.webhookEnabled) return Globe;
  if (routine.githubEnabled) return GitBranch;
  return Clock;
}

/** How many routines a preview shows before it leaves the rest to the whole list. */
export const ROUTINE_PREVIEW_COUNT = 3;

/** On routines first, soonest next run first; the rest keep their order. */
function upcomingRoutines(routines: Routine[]): Routine[] {
  const next = (routine: Routine) =>
    routine.active && routine.nextRunAt ? Date.parse(routine.nextRunAt) : Number.POSITIVE_INFINITY;
  return [...routines].sort((a, b) => next(a) - next(b));
}

/** A one-shot that already ran cannot run again, so it has no switch to turn back on. */
function finishedOneShot(routine: Routine): boolean {
  return (
    !routine.active &&
    isOneShotRoutineCrons(routine.crons) &&
    !routine.nextRunAt &&
    Boolean(routine.lastRunAt)
  );
}

export function RoutineList({
  routines,
  loaded,
  runningRoutineId,
  onCreate,
  onEdit,
  onStop,
  onToggle,
  preview = false,
  adminDaily,
}: {
  /** The first few routines only, for a panel that links to the whole list. */
  preview?: boolean;
  /** The owner-managed daily workflow. The employee edition permits starting, not editing. */
  adminDaily?: {
    routineId: string;
    notice: string;
    onStart: () => void;
    employeeStartOnly?: boolean;
    dailyControl?: { label: string; disabled: boolean };
  };
  routines: Routine[];
  /** False while a bot's routines are still loading for the first time. */
  loaded: boolean;
  runningRoutineId?: string;
  onCreate: () => void;
  onEdit: (routine: Routine) => void;
  onStop: () => void;
  /** Turns a routine on or off from its row. */
  onToggle: (routine: Routine, active: boolean) => void;
}) {
  const daily = adminDaily && routines.find((routine) => routine.id === adminDaily.routineId);
  const otherRoutines = daily ? routines.filter((routine) => routine.id !== daily.id) : routines;
  const dailyCard =
    daily && adminDaily ? (
      <AdminDailyCard
        routine={daily}
        notice={adminDaily.notice}
        running={
          adminDaily.employeeStartOnly ? Boolean(runningRoutineId) : runningRoutineId === daily.id
        }
        employeeStartOnly={adminDaily.employeeStartOnly}
        dailyControl={adminDaily.dailyControl}
        onEdit={() => onEdit(daily)}
        onToggle={(active) => onToggle(daily, active)}
        onStart={adminDaily.onStart}
      />
    ) : null;
  // An empty list is only "no routines" once the bot's routines have loaded. Until then, or
  // when that read fails, the plain list still offers Create routine.
  if (preview) {
    if (routines.length === 0) {
      // Offered even when the list could not load, so a routine can still be made.
      return (
        <button
          type="button"
          data-testid="routine-create-button"
          onClick={onCreate}
          className="flex min-h-12 w-full items-center justify-between gap-3 rounded-xl bg-muted/50 px-4 text-start text-body text-foreground hover:bg-muted"
        >
          <Trans>New routine</Trans>
          <Plus size={16} strokeWidth={1.6} aria-hidden className="text-muted-foreground" />
        </button>
      );
    }
    return (
      <div>
        {dailyCard}
        {upcomingRoutines(otherRoutines)
          .slice(0, ROUTINE_PREVIEW_COUNT - (daily ? 1 : 0))
          .map((routine) => (
            <RoutineListRow
              key={routine.id}
              routine={routine}
              running={runningRoutineId === routine.id}
              onOpen={() => onEdit(routine)}
              onStop={onStop}
              onToggle={(active) => onToggle(routine, active)}
            />
          ))}
      </div>
    );
  }
  if (routines.length === 0 && loaded) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Repeat />
          </EmptyMedia>
          <EmptyTitle>
            <Trans>No routines yet</Trans>
          </EmptyTitle>
        </EmptyHeader>
        <Button variant="outline" data-testid="routine-create-button" onClick={onCreate}>
          <Plus />
          <Trans>Create routine</Trans>
        </Button>
      </Empty>
    );
  }
  return (
    <div>
      {dailyCard}
      {otherRoutines.map((routine) => (
        <RoutineListRow
          key={routine.id}
          routine={routine}
          running={runningRoutineId === routine.id}
          onOpen={() => onEdit(routine)}
          onStop={onStop}
          onToggle={(active) => onToggle(routine, active)}
        />
      ))}
      <button
        type="button"
        data-testid="routine-create-button"
        onClick={onCreate}
        className="flex w-full items-center gap-3 rounded-xl px-2.5 py-2.5 text-start text-body-lg text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <span className="grid h-5 w-5 place-items-center">
          <Plus size={16} strokeWidth={1.6} aria-hidden />
        </span>
        <Trans>Create routine</Trans>
      </button>
    </div>
  );
}

function AdminDailyCard({
  routine,
  notice,
  running,
  employeeStartOnly = false,
  dailyControl,
  onEdit,
  onToggle,
  onStart,
}: {
  routine: Routine;
  notice: string;
  running: boolean;
  employeeStartOnly?: boolean;
  dailyControl?: { label: string; disabled: boolean };
  onEdit: () => void;
  onToggle: (active: boolean) => void;
  onStart: () => void;
}) {
  const { i18n } = useLingui();
  const schedule = routine.crons
    .map((cron) => formatCron(cron, cronLabels(i18n.locale)))
    .join(", ");
  return (
    <section
      data-testid="admin-daily-workflow"
      className="mb-3 space-y-3 rounded-xl border border-border bg-muted/30 p-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-body-lg font-semibold text-foreground">Quy trình hằng ngày</div>
          <div className="mt-1 text-body-sm text-muted-foreground">
            Sỹ → Trang → Huy → Sỹ kiểm định → Duy
          </div>
        </div>
        <span className="shrink-0 text-body-sm text-muted-foreground">
          {dailyControl?.label ?? (running ? "Đang chạy" : "Kiểm tra khi chạy")}
        </span>
      </div>
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 text-body-sm">
          <div className="flex items-center gap-1.5 text-foreground">
            <Clock size={14} aria-hidden />
            {schedule || "Chưa đặt lịch"}
          </div>
          <div className="text-muted-foreground">{routine.timezone}</div>
        </div>
        {!employeeStartOnly && (
          <Button variant="outline" size="xs" onClick={onEdit}>
            Sửa lịch
          </Button>
        )}
      </div>
      <div className="flex items-center justify-between gap-2 text-body-sm">
        <span className="flex items-center gap-2">
          <span>Lịch tự động</span>
          <span className="text-muted-foreground">
            {routine.active ? "Đang bật" : "Đã tạm dừng"}
          </span>
        </span>
        {!employeeStartOnly && (
          <Switch
            checked={routine.active}
            onCheckedChange={onToggle}
            aria-label="Bật lịch hằng ngày"
          />
        )}
      </div>
      <Button
        className="w-full"
        disabled={dailyControl ? dailyControl.disabled || running : running}
        onClick={onStart}
        data-testid="admin-daily-start"
      >
        <Play size={15} aria-hidden /> {dailyControl?.label ?? "Bắt đầu ngay"}
      </Button>
      <p role="status" className="text-body-sm text-muted-foreground">
        {notice}
      </p>
    </section>
  );
}

function RoutineListRow({
  routine,
  running,
  onOpen,
  onStop,
  onToggle,
}: {
  routine: Routine;
  running: boolean;
  onOpen: () => void;
  onStop: () => void;
  onToggle: (active: boolean) => void;
}) {
  const { t, i18n } = useLingui();
  const scheduleLabels = cronLabels(i18n.locale);
  const TriggerIcon = routineTriggerIcon(routine);
  return (
    <div className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2.5 hover:bg-accent">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-3 text-start"
      >
        <span className="grid h-5 w-5 place-items-center">
          <TriggerIcon size={16} strokeWidth={1.6} className="text-muted-foreground" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body-lg font-medium text-foreground" dir="auto">
            {routine.name}
          </span>
          <span className="flex min-w-0 flex-wrap gap-x-2 text-body-sm text-muted-foreground/80">
            <span className="truncate">
              {routineTriggerSummary(routine, scheduleLabels, i18n.locale)}
            </span>
            <OwnerLabel routine={routine} />
            {routine.modelProvider && routine.modelId ? (
              <span className="truncate">{routine.modelId}</span>
            ) : null}
          </span>
        </span>
      </button>
      {running ? (
        <>
          <span className="shrink-0 text-body-sm text-warning">
            <Trans>Running</Trans>
          </span>
          <Button
            size="xs"
            onClick={onStop}
            className="shrink-0 bg-warning/15 text-warning hover:bg-warning/25"
          >
            <Trans>Stop</Trans>
          </Button>
        </>
      ) : null}
      <Switch
        checked={routine.active}
        disabled={finishedOneShot(routine)}
        aria-label={t`Turn ${routine.name} on or off`}
        onCheckedChange={onToggle}
      />
    </div>
  );
}
