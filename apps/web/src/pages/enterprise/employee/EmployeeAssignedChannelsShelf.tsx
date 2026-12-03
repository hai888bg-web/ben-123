import type { EmployeeAssignedChannel } from "@rakazo/contracts";
import { Badge } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Tv } from "lucide-react";
import { useState } from "react";
import { useSpaceQueries } from "../../../lib/query/query";

/**
 * Mục "Kênh phụ trách" gọn nhẹ gắn trực tiếp trên thanh menu trái của giao diện gốc (bản Employee).
 * Hiển thị danh sách kênh YouTube/Facebook mà Admin đã phân công cho nhân viên đang đăng nhập.
 */
export function EmployeeAssignedChannelsShelf() {
  const queries = useSpaceQueries();
  const [expanded, setExpanded] = useState(false);
  const channelsQuery = useQuery({
    ...queries.employee.channels.list.queryOptions(),
  });

  const channels: EmployeeAssignedChannel[] = channelsQuery.data ?? [];

  return (
    <section
      aria-label="Kênh phụ trách"
      className="mx-2.5 mb-2 rounded-xl border border-border/70 bg-card"
    >
      <button
        type="button"
        onClick={() => setExpanded((open) => !open)}
        aria-expanded={expanded}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        <span className="flex min-w-0 items-center gap-2">
          <Tv className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span className="truncate">Kênh phụ trách</span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
            {channels.length}
          </Badge>
          {expanded ? (
            <ChevronDown className="size-3.5" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3.5" aria-hidden="true" />
          )}
        </span>
      </button>

      {expanded ? (
        <div className="max-h-44 space-y-1 overflow-y-auto px-2 pb-2">
          {channelsQuery.isPending ? (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">Đang tải danh sách kênh...</p>
          ) : channels.length === 0 ? (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">Chưa có kênh được gán.</p>
          ) : (
            channels.map((channel) => (
              <div
                key={channel.id}
                className="rounded-lg border border-border/50 bg-background/60 px-2.5 py-2 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium text-foreground">{channel.name}</span>
                  <Badge variant="outline" className="shrink-0 text-[10px] uppercase">
                    {channel.platform}
                  </Badge>
                </div>
                <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span className="truncate">{channel.niche || "Nội dung chung"}</span>
                </div>
              </div>
            ))
          )}
        </div>
      ) : null}
    </section>
  );
}
