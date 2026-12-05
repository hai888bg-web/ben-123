import { Trans, useLingui } from "@lingui/react/macro";
import { useListSearch } from "@rakazo/chat-ui/hooks";
import type {
  ActionApprovalRule,
  ActionAutoReviewSettings,
  ApprovalMode,
  SettingsScope,
} from "@rakazo/contracts";
import type { ApprovalRuleChoice } from "@rakazo/core";
import {
  APPROVAL_RULE_EFFECTS,
  approvalRuleApplies,
  approvalRuleChoices,
  approvalRuleEffectChoices,
  approvalRuleLabel,
} from "@rakazo/core";
import { writeSaved } from "@rakazo/core/query";
import {
  Button,
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
  ListSearchInput,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SectionHeading,
  ToggleGroup,
  ToggleGroupItem,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { SpendingLimitSettings } from "../billing/SpendingLimitSettings";
import { SettingsGroup, SettingsRow } from "./SettingsRows";

const TOOL_VI_DESCRIPTIONS: Record<string, string> = {
  add_mcp_server: "Thêm máy chủ MCP",
  archive_bot: "Lưu trữ bot",
  ask_user: "Hỏi người dùng",
  attach_file: "Đính kèm tệp",
  board_tickets: "Xem thẻ công việc trên bảng",
  browser_act: "Thao tác trên trình duyệt",
  browser_navigate: "Điều hướng trình duyệt",
  browser_snapshot: "Chụp ảnh/trạng thái trình duyệt",
  call_user: "Gọi cho người dùng",
  claim_email_address: "Đăng ký địa chỉ email",
  cloud_agent_cancel: "Hủy tác vụ cloud agent",
  cloud_agent_launch: "Khởi chạy cloud agent",
  cloud_agent_reply: "Phản hồi cloud agent",
  cloud_agent_status: "Xem trạng thái cloud agent",
  complete_reminder: "Hoàn thành lời nhắc",
  computer_act: "Thao tác điều khiển máy tính",
  computer_observe: "Quan sát màn hình máy tính",
  connect_agent: "Kết nối với agent khác",
  connect_app: "Kết nối ứng dụng",
  create_calendar_event: "Tạo sự kiện lịch",
  create_child_routine: "Tạo lịch chạy cho bot con",
  create_group: "Tạo nhóm bot",
  create_reminder: "Tạo lời nhắc",
  create_space: "Tạo không gian làm việc",
  delete_email: "Xóa email",
  delete_shared_memory: "Xóa bộ nhớ dùng chung",
  end_call: "Kết thúc cuộc gọi",
  feedback: "Gửi phản hồi / báo lỗi",
  forget_memory: "Quên/xóa ký ức",
  forget_secret: "Xóa bí mật/khóa đã lưu",
  generate_image: "Tạo hình ảnh",
  generate_secret: "Tạo chuỗi bí mật/mật khẩu",
  generate_video: "Tạo video",
  handoff_to_bot: "Bàn giao việc cho bot khác",
  launch_app: "Mở ứng dụng",
  list_calendar_events: "Xem danh sách sự kiện lịch",
  list_calendars: "Xem danh sách lịch",
  list_files: "Liệt kê tệp/thư mục",
  list_fleet: "Xem danh sách đội bot",
  list_reminders: "Xem danh sách lời nhắc",
  list_secrets: "Xem danh sách bí mật/khóa",
  message_agent: "Nhắn tin cho agent",
  message_bot: "Nhắn tin cho bot",
  message_user: "Nhắn tin cho người dùng",
  open_path: "Mở đường dẫn/tệp",
  organize_bot: "Sắp xếp/phân nhóm bot",
  paid_request: "Yêu cầu trả phí",
  post_to_group: "Đăng tin lên nhóm",
  purchase_status: "Xem trạng thái mua hàng",
  read_email: "Đọc email",
  read_file: "Đọc nội dung tệp",
  read_history: "Đọc lịch sử trò chuyện",
  read_meeting_transcript: "Đọc bản chép lời cuộc họp",
  recall_memory: "Truy xuất ký ức",
  reflect_memory: "Tổng hợp/suy ngẫm ký ức",
  remember: "Ghi nhớ thông tin dùng chung",
  remove_mcp_server: "Xóa máy chủ MCP",
  render_plot: "Vẽ biểu đồ/đồ thị",
  request_purchase: "Yêu cầu mua hàng/thanh toán",
  request_secret: "Yêu cầu người dùng cung cấp bí mật",
  request_takeover: "Yêu cầu người dùng tiếp quản",
  respond_agent_connection: "Phản hồi kết nối agent",
  run_subagent: "Chạy subagent (tác nhân phụ)",
  save_memory: "Lưu ký ức",
  save_page: "Lưu trang web",
  schedule_cancel: "Hủy lịch hẹn/tác vụ định kỳ",
  schedule_create: "Tạo lịch hẹn/tác vụ định kỳ",
  schedule_list: "Xem danh sách lịch hẹn",
  schedule_update: "Cập nhật lịch hẹn",
  scratchpad_add: "Thêm ghi chú nháp",
  scratchpad_complete: "Đánh dấu xong ghi chú nháp",
  scratchpad_list: "Xem danh sách ghi chú nháp",
  scratchpad_remove: "Xóa ghi chú nháp",
  scratchpad_update: "Cập nhật ghi chú nháp",
  search_history: "Tìm kiếm lịch sử trò chuyện",
  secret_request: "Yêu cầu cấp bí mật/khóa",
  send_email: "Gửi email",
  service_call: "Gọi dịch vụ/API ngoài",
  set_child_bot_model: "Đặt mô hình AI cho bot con",
  set_child_instructions: "Đặt hướng dẫn cho bot con",
  shell: "Chạy lệnh terminal/shell",
  skill_create: "Tạo kỹ năng mới",
  skill_delete: "Xóa kỹ năng",
  skill_read: "Đọc kỹ năng",
  skill_update: "Cập nhật kỹ năng",
  spawn_bot: "Tạo bot mới",
  task_catalog: "Xem danh mục tác vụ",
  ticket_comment: "Bình luận vào thẻ công việc",
  ticket_create: "Tạo thẻ công việc",
  ticket_get: "Xem chi tiết thẻ công việc",
  ticket_update: "Cập nhật thẻ công việc",
  update_bot: "Cập nhật thông tin bot",
  update_group: "Cập nhật nhóm bot",
  update_preferences: "Cập nhật tùy chọn cá nhân",
  user_computer_act: "Thao tác trên máy tính người dùng",
  user_computer_list: "Liệt kê máy tính người dùng",
  user_computer_observe: "Quan sát máy tính người dùng",
  user_computer_shell: "Chạy lệnh trên máy tính người dùng",
  web_fetch: "Tải nội dung trang web",
  web_search: "Tìm kiếm trên web",
  write_file: "Ghi/tạo tệp",
};

function formatToolLabel(matchValue: string, baseLabel: string, locale: string): string {
  if (!locale.startsWith("vi")) return baseLabel;
  const vi = TOOL_VI_DESCRIPTIONS[matchValue.toLowerCase()];
  return vi ? `${baseLabel} (${vi})` : baseLabel;
}

type Change =
  | { kind: "mode"; mode: ApprovalMode }
  | { kind: "rule"; rule: Pick<ActionApprovalRule, "effect" | "matchKind" | "matchValue"> }
  | { kind: "remove"; rule: ActionApprovalRule };

/** Approvals for the account, or for the bound Space when it customizes them. */
export function ApprovalRulesSettings({ scope }: { scope: SettingsScope }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const input = { scope };
  const rulesQuery = useQuery(queries.approvalRules.list.queryOptions({ input }));
  const autoReviewQuery = useQuery(queries.autoReview.get.queryOptions({ input }));
  const rules = rulesQuery.data ?? [];
  const autoReview = autoReviewQuery.data ?? null;
  const loading = rulesQuery.isPending || autoReviewQuery.isPending;
  const loadFailed = rulesQuery.error ?? autoReviewQuery.error;
  const change = useSave({
    save: async (next: Change, rpc) => {
      if (next.kind === "mode") {
        return setAutoReview(await rpc.autoReview.set({ scope, mode: next.mode }));
      }
      if (next.kind === "rule") return putRule(next.rule, rpc);
      await rpc.approvalRules.remove({ scope, id: next.rule.id });
      await setRules((current) => current.filter((other) => other.id !== next.rule.id));
    },
  });
  const saving = change.pending;
  const failures: Record<Change["kind"], string> = {
    mode: t`Could not save Auto Review`,
    rule: t`Could not save rule`,
    remove: t`Could not remove rule`,
  };
  const actionError =
    change.error && change.input ? errorText(change.error, failures[change.input.kind]) : null;
  const error =
    actionError ?? (loadFailed ? errorText(loadFailed, t`Could not load approval rules`) : null);
  const modes: Array<{ mode: ApprovalMode; label: string }> = [
    { mode: "never", label: t`Never ask` },
    // Auto needs an approval model; it stays listed while chosen so the choice is visible.
    ...(autoReview?.checkerAvailable || autoReview?.mode === "auto"
      ? [{ mode: "auto" as const, label: t`Auto` }]
      : []),
    { mode: "ask", label: t`Ask` },
  ];

  function setRules(update: (current: ActionApprovalRule[]) => ActionApprovalRule[]) {
    return writeSaved(queryClient, queries.approvalRules.list.queryKey({ input }), (current) =>
      update(current ?? []),
    );
  }

  function setAutoReview(next: ActionAutoReviewSettings) {
    return writeSaved(queryClient, queries.autoReview.get.queryKey({ input }), () => next);
  }

  async function putRule(
    rule: Pick<ActionApprovalRule, "effect" | "matchKind" | "matchValue">,
    rpc: RpcClient,
  ) {
    if (rule.matchKind === "category") return;
    const saved = await rpc.approvalRules.set({
      scope,
      effect: rule.effect,
      matchKind: rule.matchKind,
      matchValue: rule.matchValue,
    });
    // Saving replaces any other effect on the same match.
    await setRules((current) => [
      ...current.filter(
        (other) =>
          other.matchKind !== saved.matchKind ||
          other.matchValue.toLowerCase() !== saved.matchValue.toLowerCase(),
      ),
      saved,
    ]);
  }

  const modeDetail =
    autoReview?.mode === "auto" && !autoReview.checkerAvailable
      ? t`Add a model in Settings to use this.`
      : autoReview?.mode === "auto"
        ? t`A model approves routine actions and asks you about the rest.`
        : autoReview?.mode === "never"
          ? t`Asks only before purchases and the first use of your computer. Only Block rules apply.`
          : autoReview?.mode === "ask"
            ? t`Asks before sending, spending or changing anything in your apps.`
            : null;
  const groupTitles: Record<ActionApprovalRule["effect"], string> = {
    always_allow: t`Always allow`,
    require_approval: t`Always ask`,
    deny: t`Blocked`,
  };
  const groups = APPROVAL_RULE_EFFECTS.map((effect) => ({ effect, title: groupTitles[effect] }));

  return (
    <div data-testid="approval-settings" className="space-y-8">
      <SettingsGroup>
        <SettingsRow
          label={<Trans>Mode</Trans>}
          control={
            <ToggleGroup
              aria-label={t`Mode`}
              data-testid="approval-mode"
              value={autoReview ? [autoReview.mode] : []}
              onValueChange={([next]) => {
                if (next && next !== autoReview?.mode)
                  change.run({ kind: "mode", mode: next as ApprovalMode });
              }}
              disabled={loading || saving || !autoReview}
              spacing={1}
              variant="segmented"
              size="sm"
            >
              {modes.map(({ mode, label }) => (
                <ToggleGroupItem key={mode} value={mode}>
                  {label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          }
        >
          {modeDetail ? (
            <p className="mt-1 text-body-sm text-muted-foreground">{modeDetail}</p>
          ) : null}
        </SettingsRow>
      </SettingsGroup>
      {/* Spending is the person's own across every Space, so it is set with the account's approvals. */}
      {scope === "account" ? <SpendingLimitSettings /> : null}
      <section className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <SectionHeading variant="heading">
            <Trans>Rules</Trans>
          </SectionHeading>
          <AddRulePicker
            choices={approvalRuleChoices(rules)}
            disabled={loading || Boolean(loadFailed) || saving}
            // An app or tool that already has a rule is not offered, so a pick always adds one.
            onPick={({ matchKind, matchValue }) =>
              change.run({
                kind: "rule",
                rule: { effect: "require_approval", matchKind, matchValue },
              })
            }
          />
        </div>
        <div className="space-y-6">
          {groups.map(({ effect, title }) => {
            const matching = rules.filter((rule) => rule.effect === effect);
            if (matching.length === 0) return null;
            // Never ask runs everything a block does not stop, so these rules wait for another mode.
            const unused = !approvalRuleApplies(autoReview?.mode, effect);
            return (
              <div
                key={effect}
                data-unused={unused || undefined}
                className={unused ? "opacity-50" : undefined}
              >
                <SettingsGroup title={title} data-testid={`approval-rules-${effect}`}>
                  {matching.map((rule) => (
                    <SettingsRow
                      key={rule.id}
                      label={approvalRuleLabel(rule)}
                      control={
                        <RuleControls
                          rule={rule}
                          disabled={saving}
                          onEffect={(effect) =>
                            change.run({ kind: "rule", rule: { ...rule, effect } })
                          }
                          onRemove={() => change.run({ kind: "remove", rule })}
                        />
                      }
                    />
                  ))}
                </SettingsGroup>
              </div>
            );
          })}
        </div>
      </section>
      {error ? (
        <p role="alert" className="text-body-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** A searchable list of the tools a rule can name, so nobody types a tool's name. */
function AddRulePicker({
  choices,
  disabled,
  onPick,
}: {
  choices: ApprovalRuleChoice[];
  disabled: boolean;
  onPick: (choice: ApprovalRuleChoice) => void;
}) {
  const { t, i18n } = useLingui();
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const localizedChoices = choices.map((choice) => ({
    ...choice,
    label: formatToolLabel(choice.matchValue, choice.label, i18n.locale),
  }));
  const { query, setQuery, visible } = useListSearch(localizedChoices, {
    text: (choice) => [choice.label, choice.matchValue],
  });
  const item = (choice: ApprovalRuleChoice) => (
    <CommandItem
      key={`${choice.matchKind}:${choice.matchValue}`}
      value={`${choice.matchKind}:${choice.matchValue}`}
      onSelect={() => {
        setOpen(false);
        setQuery("");
        onPick(choice);
      }}
    >
      {choice.label}
    </CommandItem>
  );
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger
        render={<Button variant="secondary" disabled={disabled} />}
        data-testid="approval-rule-add"
      >
        <Plus aria-hidden data-icon="inline-start" />
        <Trans>Add rule</Trans>
      </PopoverTrigger>
      <PopoverContent initialFocus={searchRef} className="w-96 gap-0 p-0" align="end">
        <Command label={t`Search tools`} shouldFilter={false}>
          <ListSearchInput
            command
            inputRef={searchRef}
            query={query}
            setQuery={setQuery}
            label={t`Search tools`}
            placeholder={t`Search`}
          />
          <CommandList label={t`Tools`}>
            {visible.length === 0 ? (
              <p className="py-6 text-center text-body-sm text-muted-foreground">
                <Trans>No matches</Trans>
              </p>
            ) : null}
            <CommandGroup>{visible.map(item)}</CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/** The effects a rule can take, side by side, then remove. */
function RuleControls({
  rule,
  disabled,
  onEffect,
  onRemove,
}: {
  rule: ActionApprovalRule;
  disabled: boolean;
  onEffect: (effect: ActionApprovalRule["effect"]) => void;
  onRemove: () => void;
}) {
  const { t, i18n } = useLingui();
  const baseLabel = approvalRuleLabel(rule);
  const label =
    rule.matchKind === "tool" ? formatToolLabel(rule.matchValue, baseLabel, i18n.locale) : baseLabel;
  const effects = approvalRuleEffectChoices(rule);
  const options: Record<ActionApprovalRule["effect"], string> = {
    always_allow: t`Allow`,
    require_approval: t`Ask`,
    deny: t`Block`,
  };
  return (
    <>
      {effects.length === 0 ? null : (
        <ToggleGroup
          aria-label={label}
          value={[rule.effect]}
          onValueChange={([next]) => {
            const effect = effects.find((option) => option === next);
            if (effect && effect !== rule.effect) onEffect(effect);
          }}
          disabled={disabled}
          spacing={1}
          variant="segmented"
          size="sm"
        >
          {effects.map((effect) => (
            <ToggleGroupItem key={effect} value={effect}>
              {options[effect]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}
      <Button
        variant="ghost"
        size="icon"
        aria-label={t`Remove ${label}`}
        className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive active:bg-destructive/20 dark:hover:bg-destructive/20 dark:active:bg-destructive/30"
        disabled={disabled}
        onClick={onRemove}
      >
        <Trash2 />
      </Button>
    </>
  );
}
