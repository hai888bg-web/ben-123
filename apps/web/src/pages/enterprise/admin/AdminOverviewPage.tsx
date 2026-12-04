import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { AlertCircle, DollarSign, RefreshCw, Users, Video } from "lucide-react";
import { Link } from "react-router-dom";
import { useSpaceQueries } from "../../../lib/query/query";
import { HtgJobBoard } from "../HtgJobBoard";

/**
 * Trang Tổng quan Admin Dashboard (`admin.telemetry.overview`).
 * Hiển thị 4 thẻ thống kê cốt lõi hôm nay:
 * 1. Tổng số video hôm nay (hoàn thành / đang làm / lỗi)
 * 2. Số nhân viên Online (chấm xanh) / Tổng nhân sự
 * 3. Tổng chi phí AI hôm nay (USD) & tổng Token
 * 4. Số lỗi hệ thống chưa xử lý
 * Kèm bảng phân bổ theo từng Phòng ban (`byDepartment`).
 */

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

export function AdminOverviewPage() {
  const queries = useSpaceQueries();
  const overviewQuery = useQuery({
    ...queries.admin.telemetry.overview.queryOptions(),
    staleTime: 15_000,
  });

  const data = overviewQuery.data;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Tổng quan vận hành</h1>
          <p className="text-sm text-muted-foreground">
            Số liệu sản xuất nội dung và chi phí AI ngày {data?.dateUtc ?? "hôm nay"} (UTC).
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void overviewQuery.refetch()}
            disabled={overviewQuery.isFetching}
          >
            <RefreshCw
              className={`mr-1.5 size-4 ${overviewQuery.isFetching ? "animate-spin" : ""}`}
            />
            Làm mới
          </Button>
          <Button size="sm" render={<Link to="/admin/employees" />}>
            Quản lý nhân viên
          </Button>
        </div>
      </div>

      {overviewQuery.isError ? (
        <Card className="border-destructive/40 bg-destructive/5">
          <CardContent className="p-4 text-sm text-destructive">
            Không thể tải dữ liệu tổng quan:{" "}
            {overviewQuery.error instanceof Error
              ? overviewQuery.error.message
              : "Kiểm tra quyền SUPER_ADMIN."}
          </CardContent>
        </Card>
      ) : null}

      <HtgJobBoard admin />

      {/* 4 Thẻ thống kê KPI */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Tổng video hôm nay
            </CardTitle>
            <Video className="size-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">{data?.totalVideosToday ?? 0}</div>
            <p className="mt-1 text-xs text-muted-foreground">
              Hoàn thành: {data?.completedVideosToday ?? 0}, Đang làm:{" "}
              {data?.inProgressVideosToday ?? 0}, Lỗi: {data?.failedVideosToday ?? 0}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Nhân viên Online
            </CardTitle>
            <Users className="size-4 text-emerald-500" />
          </CardHeader>
          <CardContent>
            <div className="flex items-baseline gap-2">
              <span className="text-3xl font-bold">{data?.onlineEmployees ?? 0}</span>
              <span className="text-sm text-muted-foreground">
                / {data?.totalEmployees ?? 0} nhân sự
              </span>
            </div>
            <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="size-2 rounded-full bg-emerald-500" />
              Cập nhật theo Heartbeat trong 60 giây gần nhất
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Chi phí AI hôm nay
            </CardTitle>
            <DollarSign className="size-4 text-amber-500" />
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">{formatUsd(data?.totalCostUsdToday ?? 0)}</div>
            <p className="mt-1 text-xs text-muted-foreground">
              {(data?.totalTokensToday ?? 0).toLocaleString("en-US")} tokens đã tiêu thụ
            </p>
          </CardContent>
        </Card>

        <Card
          className={(data?.unresolvedErrorsToday ?? 0) > 0 ? "border-destructive/50" : undefined}
        >
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              Lỗi chưa xử lý
            </CardTitle>
            <AlertCircle
              className={`size-4 ${
                (data?.unresolvedErrorsToday ?? 0) > 0
                  ? "text-destructive"
                  : "text-muted-foreground"
              }`}
            />
          </CardHeader>
          <CardContent>
            <div className="text-3xl font-bold">{data?.unresolvedErrorsToday ?? 0}</div>
            <p className="mt-1 text-xs text-muted-foreground">
              Bao gồm lỗi mạng Client, MCP và Quota hôm nay
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Bảng phân bổ sản lượng & chi phí theo phòng ban */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Hiệu suất theo phòng ban hôm nay</CardTitle>
          <CardDescription>
            Thống kê số lượng video và chi phí AI theo từng phòng ban nội dung.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {overviewQuery.isPending ? (
            <p className="py-6 text-center text-sm text-muted-foreground">Đang tải số liệu...</p>
          ) : (data?.byDepartment ?? []).length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">
              Chưa có phòng ban nào được tạo.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-border text-xs uppercase text-muted-foreground">
                    <th className="py-2.5 pr-4 font-medium">Phòng ban</th>
                    <th className="px-4 py-2.5 font-medium">Nền tảng</th>
                    <th className="px-4 py-2.5 text-right font-medium">Tổng video</th>
                    <th className="px-4 py-2.5 text-right font-medium">Hoàn thành</th>
                    <th className="py-2.5 pl-4 text-right font-medium">Chi phí AI (USD)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60">
                  {(data?.byDepartment ?? []).map((dept) => (
                    <tr key={dept.departmentId} className="hover:bg-muted/30">
                      <td className="py-3 pr-4 font-medium">{dept.departmentName}</td>
                      <td className="px-4 py-3">
                        <Badge variant="outline" className="uppercase">
                          {dept.kind}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 text-right">{dept.videosToday}</td>
                      <td className="px-4 py-3 text-right text-emerald-600 dark:text-emerald-400">
                        {dept.completedVideosToday}
                      </td>
                      <td className="py-3 pl-4 text-right font-mono">
                        {formatUsd(dept.costUsdToday)}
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
