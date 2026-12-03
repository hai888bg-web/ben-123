import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  Clock,
  DollarSign,
  ExternalLink,
  Monitor,
  RefreshCw,
  Tv,
  Video,
} from "lucide-react";
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useSave, useSpaceQueries } from "../../../lib/query/query";

/**
 * Trang Chi tiết Nhân viên (`admin.telemetry.employeeDetail`).
 * Khi Sếp click vào 1 nhân viên trong danh sách:
 * - Hiển thị trạng thái Online/Offline, License, chọn ngày UTC xem lịch sử.
 * - Biểu đồ thanh ngang trực quan cho phân bổ video theo Thể loại (`byCategory`) và theo Kênh (`byChannel`).
 * - Bảng chi tiết từng video hôm nay (tên video, kênh, thể loại, thời gian hoàn thành, Token & USD).
 */

function formatDuration(seconds: number | null): string {
  if (seconds === null) return "Chưa xong";
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins === 0) return `${secs}s`;
  return `${mins}p ${secs}s`;
}

function formatUsd(value: number | null): string {
  if (value === null) return "$0.0000";
  return `$${value.toFixed(4)}`;
}

export function AdminEmployeeDetailPage() {
  const { userId = "" } = useParams();
  const queries = useSpaceQueries();
  const [dateUtc, setDateUtc] = useState(() => new Date().toISOString().slice(0, 10));

  const detailQuery = useQuery({
    ...queries.admin.telemetry.employeeDetail.queryOptions({
      input: { userId, dateUtc },
    }),
    enabled: Boolean(userId),
    staleTime: 10_000,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });

  const [workerPairCode, setWorkerPairCode] = useState("");
  const workerSave = useSave<string, { code?: string }>({
    save: async (action) => {
      const response = await fetch(
        `/api/v1/htg-worker/admin/${encodeURIComponent(userId)}${action}`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        },
      );
      const result = (await response.json()) as { code?: string; error?: string };
      if (!response.ok) throw new Error(result.error || "Không thực hiện được");
      return result;
    },
    stale: [queries.admin.telemetry.employeeDetail.queryKey({ input: { userId, dateUtc } })],
    onSaved: (result) => {
      if (typeof result.code === "string") setWorkerPairCode(result.code);
    },
  });

  const data = detailQuery.data;
  const maxCategoryCount = Math.max(1, ...(data?.byCategory.map((item) => item.count) ?? [1]));
  const maxChannelCount = Math.max(1, ...(data?.byChannel.map((item) => item.count) ?? [1]));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <Button
            variant="ghost"
            size="sm"
            className="-ml-2"
            render={<Link to="/admin/employees" />}
          >
            <ArrowLeft className="mr-1.5 size-4" />
            Danh sách nhân viên
          </Button>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-semibold tracking-tight">
              {data?.name ?? "Chi tiết nhân viên"}
            </h1>
            {data ? (
              <Badge variant="outline" className="gap-1.5">
                <span
                  className={`size-2 rounded-full ${
                    data.presence === "online" ? "bg-emerald-500" : "bg-rose-500"
                  }`}
                />
                {data.presence === "online" ? "Online" : "Offline"}
              </Badge>
            ) : null}
          </div>
          {data ? <p className="text-sm text-muted-foreground">{data.email}</p> : null}
        </div>

        <div className="flex items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor="detail-date-utc" className="text-xs">
              Ngày thống kê (UTC)
            </Label>
            <Input
              id="detail-date-utc"
              type="date"
              value={dateUtc}
              onChange={(event) => setDateUtc(event.target.value)}
            />
          </div>
          <Button
            type="button"
            variant="outline"
            onClick={() => void detailQuery.refetch()}
            disabled={detailQuery.isFetching}
          >
            <RefreshCw
              className={`mr-1.5 size-4 ${detailQuery.isFetching ? "animate-spin" : ""}`}
            />
            Làm mới
          </Button>
        </div>
      </div>

      {detailQuery.isError ? (
        <Card className="border-destructive/40 bg-destructive/5">
          <CardContent className="p-4 text-sm text-destructive">
            Không thể tải dữ liệu nhân viên:{" "}
            {detailQuery.error instanceof Error ? detailQuery.error.message : "Lỗi không xác định."}
          </CardContent>
        </Card>
      ) : null}

      {/* Thiết bị là kết nối máy tính thật, độc lập với phiên đăng nhập web. */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Monitor className="size-4" />
            Máy tính nhân viên
          </CardTitle>
          <CardDescription>Trạng thái kết nối máy tính, không phải đăng nhập web.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {detailQuery.isError ? (
            <p className="text-sm text-muted-foreground">Không thể xác minh kết nối thiết bị.</p>
          ) : !data ? (
            <p className="text-sm text-muted-foreground">Đang kiểm tra thiết bị...</p>
          ) : !data.devices ? (
            <p className="text-sm text-muted-foreground">
              Máy chủ chưa cung cấp thông tin thiết bị.
            </p>
          ) : data.devices.length === 0 ? (
            <p className="text-sm text-muted-foreground">Chưa có máy tính ghép nối.</p>
          ) : (
            data.devices.map((device) => (
              <div
                key={device.deviceId}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3"
              >
                <div className="min-w-0 space-y-1">
                  <p className="break-words text-sm font-medium">{device.name}</p>
                  <p className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                    <span>
                      {device.platform === "win32"
                        ? "Windows"
                        : device.platform === "darwin"
                          ? "macOS"
                          : device.platform}
                    </span>
                    <span>
                      {device.lastSeenAt
                        ? `Tín hiệu cuối: ${new Date(device.lastSeenAt).toLocaleString("vi-VN", {
                            timeZone: "Asia/Ho_Chi_Minh",
                          })}`
                        : "Chưa có tín hiệu"}
                    </span>
                  </p>
                </div>
                <Badge variant="outline" className="gap-1.5">
                  <span
                    className={
                      "size-2 rounded-full " + (device.connected ? "bg-emerald-500" : "bg-rose-500")
                    }
                  />
                  {device.connected ? "Online" : "Offline"}
                </Badge>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">HT-GROUP Worker</CardTitle>
          <CardDescription>
            Máy xử lý video của nhân viên. Không cấp mã cho máy Admin.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={workerSave.pending || !data || data.licenseStatus !== "active"}
              onClick={() => workerSave.run("/pair")}
            >
              Tạo mã ghép nối
            </Button>
            <Button
              size="sm"
              variant="outline"
              render={<a href="/api/v1/htg-worker/admin/release" />}
            >
              Tải bộ cài Windows / Mac
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void navigator.clipboard.writeText(
                  "https://nv.vuatudong.com/api/v1/htg-worker/release",
                )
              }
            >
              Sao chép link tải cho nhân viên
            </Button>
          </div>
          {workerPairCode ? (
            <div className="space-y-2 rounded-lg border p-3">
              <p className="text-sm">
                Mã dùng một lần, hết hạn sau 15 phút. Chỉ gửi cho đúng nhân viên.
              </p>
              <Input readOnly value={workerPairCode} />
              <Button
                size="sm"
                variant="outline"
                onClick={() => void navigator.clipboard.writeText(workerPairCode)}
              >
                Sao chép mã
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setWorkerPairCode("")}>
                Ẩn mã
              </Button>
            </div>
          ) : null}
          {workerSave.error ? (
            <p className="text-sm text-destructive">{workerSave.error.message}</p>
          ) : null}
          {data?.workerReleaseRevision ? (
            <p className="text-xs text-muted-foreground">
              Bản mới nhất: {data.workerReleaseRevision.slice(0, 12)}
            </p>
          ) : null}
          {!data?.workers?.length ? (
            <p className="text-sm text-muted-foreground">Chưa có Worker kết nối.</p>
          ) : (
            data.workers.map((w) => (
              <div
                key={w.deviceId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3"
              >
                <div>
                  <p className="flex flex-wrap gap-x-2 text-sm font-medium">
                    <span>{w.name}</span>
                    <span className="text-muted-foreground">
                      {w.platform === "win32"
                        ? "Windows"
                        : w.platform === "darwin"
                          ? "macOS"
                          : w.platform}
                    </span>
                  </p>
                  <p className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                    <span>
                      {w.connected
                        ? w.ready
                          ? "Online: Runtime sẵn sàng"
                          : "Online: Runtime lỗi"
                        : "Offline"}
                    </span>
                    <span>{w.revision.slice(0, 12) || "Chưa có phiên bản"}</span>
                  </p>
                  {data.workerReleaseRevision && w.revision !== data.workerReleaseRevision ? (
                    <p className="text-xs text-destructive">Cần cập nhật bộ cài</p>
                  ) : null}
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={workerSave.pending}
                  onClick={() => {
                    if (window.confirm("Thu hồi quyền của Worker này?"))
                      workerSave.run(`/revoke/${encodeURIComponent(w.deviceId)}`);
                  }}
                >
                  Thu hồi
                </Button>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      {/* Thẻ tóm tắt KPI của nhân viên */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Video trong ngày
            </CardTitle>
            <Video className="size-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">{data?.summary.totalVideosToday ?? 0}</div>
            <p className="mt-1 text-xs text-muted-foreground">
              Hoàn thành: {data?.summary.completedVideosToday ?? 0}, Đang làm:{" "}
              {data?.summary.inProgressVideosToday ?? 0}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Thời gian TB / video
            </CardTitle>
            <Clock className="size-4 text-blue-500" />
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">
              {formatDuration(data?.summary.avgWorkDurationSeconds ?? null)}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Tính từ lúc bấm Bắt đầu đến Hoàn thành
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Token tiêu thụ
            </CardTitle>
            <Tv className="size-4 text-emerald-500" />
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">
              {(data?.summary.totalTokensToday ?? 0).toLocaleString("en-US")}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">Tổng hợp thực tế từ usage_records</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Chi phí AI (USD)
            </CardTitle>
            <DollarSign className="size-4 text-amber-500" />
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">
              {formatUsd(data?.summary.totalCostUsdToday ?? 0)}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Trung bình:{" "}
              {data?.summary.costPerVideoUsd !== null && data?.summary.costPerVideoUsd !== undefined
                ? `${formatUsd(data.summary.costPerVideoUsd)} / video`
                : "Chưa có video hoàn thành"}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Biểu đồ thanh ngang: Phân bổ theo Thể loại & Kênh */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Phân bổ theo thể loại</CardTitle>
            <CardDescription>Số lượng video theo từng chủ đề trong ngày {dateUtc}.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {(data?.byCategory ?? []).length === 0 ? (
              <p className="py-4 text-sm text-muted-foreground">Chưa có dữ liệu thể loại.</p>
            ) : (
              (data?.byCategory ?? []).map((item) => (
                <div key={item.category} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium">{item.category}</span>
                    <span className="text-muted-foreground">{item.count} video</span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-primary transition-all"
                      style={{ width: `${Math.round((item.count / maxCategoryCount) * 100)}%` }}
                    />
                  </div>
                </div>
              ))
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Phân bổ theo kênh YouTube / Facebook</CardTitle>
            <CardDescription>Sản lượng video theo từng kênh nhân viên phụ trách.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {(data?.byChannel ?? []).length === 0 ? (
              <p className="py-4 text-sm text-muted-foreground">Chưa có dữ liệu kênh.</p>
            ) : (
              (data?.byChannel ?? []).map((item) => (
                <div key={item.channelId ?? item.channelName} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="flex items-center gap-1.5 font-medium">
                      <span>{item.channelName}</span>
                      {item.platform ? (
                        <Badge variant="outline" className="text-[10px] uppercase">
                          {item.platform}
                        </Badge>
                      ) : null}
                    </span>
                    <span className="text-muted-foreground">{item.count} video</span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-emerald-500 transition-all"
                      style={{ width: `${Math.round((item.count / maxChannelCount) * 100)}%` }}
                    />
                  </div>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>

      {/* Bảng chi tiết từng video */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Danh sách video ngày {dateUtc}</CardTitle>
        </CardHeader>
        <CardContent>
          {detailQuery.isPending ? (
            <p className="py-6 text-center text-sm text-muted-foreground">Đang tải danh sách...</p>
          ) : (data?.videos ?? []).length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              Nhân viên chưa ghi nhận video nào trong ngày này.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-border text-xs uppercase text-muted-foreground">
                    <th className="py-2.5 pr-4 font-medium">Tiêu đề video</th>
                    <th className="px-3 py-2.5 font-medium">Kênh</th>
                    <th className="px-3 py-2.5 font-medium">Thể loại</th>
                    <th className="px-3 py-2.5 font-medium">Trạng thái</th>
                    <th className="px-3 py-2.5 text-right font-medium">Thời gian làm</th>
                    <th className="px-3 py-2.5 text-right font-medium">Token</th>
                    <th className="py-2.5 pl-3 text-right font-medium">Chi phí</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60">
                  {(data?.videos ?? []).map((video) => (
                    <tr key={video.id} className="hover:bg-muted/30">
                      <td className="py-3 pr-4">
                        <div className="flex items-center gap-2 font-medium">
                          <span>{video.title}</span>
                          {video.syncedFromOffline ? (
                            <Badge variant="outline" className="text-[10px]">
                              Offline Sync
                            </Badge>
                          ) : null}
                          {video.externalVideoUrl ? (
                            <a
                              href={video.externalVideoUrl}
                              target="_blank"
                              rel="noreferrer"
                              aria-label="Mở liên kết video"
                              className="text-primary hover:underline"
                            >
                              <ExternalLink className="size-3.5" />
                            </a>
                          ) : null}
                        </div>
                      </td>
                      <td className="px-3 py-3 text-xs text-muted-foreground">
                        {video.channelName ?? "Chưa gắn kênh"}
                      </td>
                      <td className="px-3 py-3 text-xs">{video.category}</td>
                      <td className="px-3 py-3">
                        <Badge
                          variant={
                            video.status === "completed" || video.status === "published"
                              ? "default"
                              : video.status === "failed"
                                ? "destructive"
                                : "secondary"
                          }
                          className="text-xs"
                        >
                          {video.status}
                        </Badge>
                      </td>
                      <td className="px-3 py-3 text-right text-xs">
                        {formatDuration(video.workDurationSeconds)}
                      </td>
                      <td className="px-3 py-3 text-right font-mono text-xs">
                        {video.totalTokens.toLocaleString("en-US")}
                      </td>
                      <td className="py-3 pl-3 text-right font-mono text-xs">
                        {formatUsd(video.costUsd)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
