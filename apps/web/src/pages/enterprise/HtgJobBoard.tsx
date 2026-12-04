import { Button, Card, CardContent, CardHeader, CardTitle } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";

export function HtgJobBoard({ admin = false, enabled = true }: { admin?: boolean; enabled?: boolean }) {
  const queries = useSpaceQueries();
  const route = admin ? queries.admin.htgJobs : queries.employee.htgJobs;
  const list = useQuery({ ...route.list.queryOptions(), enabled });
  const [notice, setNotice] = useState("");
  const cancel = useSave<{ jobId: string; expectedRevision: number }, { status: string; requestId: string }>({
    save: (input, client) => (admin ? client.admin.htgJobs.cancel(input) : client.employee.htgJobs.cancel(input)),
    stale: [route.list.queryKey()],
    onSaved: (result) => setNotice(result.status === "CANCELLED" ? "Đã hủy job." : result.status === "REQUESTED" ? "Đã gửi yêu cầu hủy. Làm mới để kiểm tra kết quả." : "Chưa hủy: " + result.status),
  });
  return (
    <Card className="min-w-0">
      <CardHeader className="flex flex-row items-center justify-between gap-2 py-3">
        <CardTitle className="text-base">Quản lý Job</CardTitle>
        <Button size="sm" variant="outline" disabled={!enabled || list.isFetching} onClick={() => void list.refetch()}>Làm mới</Button>
      </CardHeader>
      <CardContent className="max-h-72 space-y-2 overflow-y-auto">
        {list.isError || !list.data?.available ? <p className="text-sm text-muted-foreground">Chưa kết nối trạng thái job.</p> : null}
        {notice && <p role="status" className="text-sm">{notice}</p>}
        {cancel.error && <p role="alert" className="text-sm text-destructive">{cancel.error.message}</p>}
        {list.data?.jobs.map((job) => (
          <div key={job.id} className="flex flex-wrap items-center justify-between gap-2 rounded border p-2 text-sm">
            <div className="min-w-0">
              <p className="break-all font-mono text-xs">{job.id}</p>
              <p>{job.state} / {job.slot}</p>
              {job.reason && <p className="break-words text-xs text-muted-foreground">{job.reason}</p>}
              {job.cancel_blocker === "PUBLISH_RECONCILIATION_REQUIRED" && <p className="text-xs text-muted-foreground">Cần xác minh xuất bản trước khi hủy.</p>}
            </div>
            {job.cancel_allowed && <Button size="sm" variant="destructive" disabled={!list.data?.workerOnline || cancel.pending} onClick={() => {
              setNotice("");
              if (window.confirm("Hủy job này? Giữ nguyên video, biên nhận và lịch sử.")) cancel.run({ jobId: job.id, expectedRevision: job.job_revision });
            }}>Hủy Job</Button>}
          </div>
        ))}
        <details className="text-sm">
          <summary className="cursor-pointer">Lịch sử lỗi / lưu trữ ({list.data?.history.length ?? 0})</summary>
          {list.data?.history.map((item) => <div key={item.event_seq} className="border-b py-2 break-words">{item.job_id} / {item.state} / {item.reason} / {new Date(item.recorded_at * 1000).toLocaleString("vi-VN")}</div>)}
        </details>
      </CardContent>
    </Card>
  );
}
