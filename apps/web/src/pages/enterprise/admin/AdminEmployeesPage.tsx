import type {
  AdminCreateEmployeeInput,
  AdminEmployeeItem,
  AdminProvisionHtGroupOutput,
  AdminUpdateEmployeeInput,
} from "@rakazo/contracts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Switch,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import {
  Check,
  ChevronRight,
  Copy,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Workflow,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useSave, useSpaceQueries } from "../../../lib/query/query";

/**
 * Trang Quản lý Nhân viên & License (`admin.employees.list`, `admin.employees.create`, `admin.licenses.toggle`).
 * - Hiển thị trạng thái Online/Offline bằng chấm xanh lá / đỏ theo Heartbeat 60s.
 * - Nút Switch Bật/Tắt License trực tiếp trên từng dòng (khóa sẽ lập tức đá toàn bộ session của nhân viên).
 * - Dialog tạo tài khoản nhân viên mới kèm thời hạn License (+N ngày) và hạn mức Token/ngày.
 * - Click vào từng nhân viên để xem trang chi tiết Telemetry (`/admin/employees/:userId`).
 */

function formatExpiry(iso: string | null): string {
  if (!iso) return "Không giới hạn";
  const date = new Date(iso);
  return date.toLocaleDateString("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

const LICENSE_BADGE_LABEL: Record<AdminEmployeeItem["licenseStatus"], string> = {
  active: "Đang hoạt động",
  suspended: "Đang khóa",
  expired: "Hết hạn",
  revoked: "Đã thu hồi",
};

export function AdminEmployeesPage() {
  const queries = useSpaceQueries();
  const [presenceFilter, setPresenceFilter] = useState<"all" | "online" | "offline">("all");
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<AdminEmployeeItem | null>(null);
  const [editTarget, setEditTarget] = useState<AdminEmployeeItem | null>(null);
  const [editName, setEditName] = useState("");
  const [editMaxDevices, setEditMaxDevices] = useState("1");
  const [editDailyTokenLimit, setEditDailyTokenLimit] = useState("");
  const [editMonthlyTokenLimit, setEditMonthlyTokenLimit] = useState("");
  const [editDailyBudgetMicros, setEditDailyBudgetMicros] = useState("");
  const [editExtendDays, setEditExtendDays] = useState("");
  const [provisionTarget, setProvisionTarget] = useState<AdminEmployeeItem | null>(null);
  const [provisionResult, setProvisionResult] = useState<AdminProvisionHtGroupOutput | null>(null);
  const [createdCredentials, setCreatedCredentials] = useState<{
    name: string;
    email: string;
    password: string;
  } | null>(null);
  const [copiedCredentials, setCopiedCredentials] = useState(false);

  // Draft form tạo nhân viên mới.
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [licenseDays, setLicenseDays] = useState("30");
  const [maxDevices, setMaxDevices] = useState("1");
  const [dailyTokenLimit, setDailyTokenLimit] = useState("500000");
  const [monthlyTokenLimit, setMonthlyTokenLimit] = useState("");
  const [dailyBudgetMicros, setDailyBudgetMicros] = useState("");
  const [selectedDepartmentId, setSelectedDepartmentId] = useState<string>("");

  const listInput = presenceFilter === "all" ? undefined : { presence: presenceFilter };
  const employeesQuery = useQuery({
    ...queries.admin.employees.list.queryOptions({ input: listInput }),
    staleTime: 10_000,
  });

  const departmentsQuery = useQuery({
    ...queries.admin.departments.list.queryOptions(),
    staleTime: 60_000,
  });

  // Dùng `useSave` (chuẩn của Rakazo web) cho thao tác bật/tắt License.
  const toggleLicenseSave = useSave<{ userId: string; nextActive: boolean }>({
    save: ({ userId, nextActive }, client) =>
      client.admin.licenses.toggle({
        userId,
        status: nextActive ? "active" : "suspended",
        reason: nextActive ? undefined : "Tạm khóa bởi Quản trị viên",
      }),
    stale: [
      queries.admin.employees.list.queryKey({ input: listInput }),
      queries.admin.employees.list.queryKey({ input: undefined }),
      queries.admin.telemetry.overview.queryKey(),
    ],
  });

  const deleteEmployeeSave = useSave<{ userId: string }>({
    save: (payload, client) => client.admin.employees.delete(payload),
    stale: [
      queries.admin.employees.list.queryKey({ input: undefined }),
      queries.admin.employees.list.queryKey({ input: { presence: "online" } }),
      queries.admin.employees.list.queryKey({ input: { presence: "offline" } }),
      queries.admin.telemetry.overview.queryKey(),
      queries.admin.departments.list.queryKey(),
    ],
    onSaved: () => setDeleteTarget(null),
  });

  // Dùng `useSave` cho thao tác tạo nhân viên mới.
  const createEmployeeSave = useSave<AdminCreateEmployeeInput>({
    save: (payload, client) => client.admin.employees.create(payload),
    stale: [
      queries.admin.employees.list.queryKey({ input: listInput }),
      queries.admin.employees.list.queryKey({ input: undefined }),
      queries.admin.telemetry.overview.queryKey(),
    ],
    onSaved: (_saved, payload) => {
      setCreateOpen(false);
      setCreatedCredentials({
        name: payload.name,
        email: payload.email,
        password: payload.password,
      });
      setCopiedCredentials(false);
      setName("");
      setEmail("");
      setPassword("");
      setLicenseDays("30");
      setMaxDevices("1");
      setDailyTokenLimit("500000");
      setMonthlyTokenLimit("");
      setDailyBudgetMicros("");
      setSelectedDepartmentId("");
    },
  });

  // Dùng `useSave` cho thao tác sửa thông tin + gia hạn License nhân viên.
  const updateEmployeeSave = useSave<AdminUpdateEmployeeInput>({
    save: (payload, client) => client.admin.employees.update(payload),
    stale: [
      queries.admin.employees.list.queryKey({ input: listInput }),
      queries.admin.employees.list.queryKey({ input: undefined }),
      queries.admin.telemetry.overview.queryKey(),
    ],
    onSaved: () => setEditTarget(null),
  });

  const openEdit = (emp: AdminEmployeeItem) => {
    setEditTarget(emp);
    setEditName(emp.name);
    setEditMaxDevices(String(emp.maxDevices));
    setEditDailyTokenLimit(emp.quota.dailyTokenLimit ? String(emp.quota.dailyTokenLimit) : "");
    setEditMonthlyTokenLimit("");
    setEditDailyBudgetMicros(
      emp.quota.dailyBudgetMicros ? String(emp.quota.dailyBudgetMicros) : "",
    );
    setEditExtendDays("");
  };

  const handleSubmitUpdate = () => {
    if (!editTarget) return;
    updateEmployeeSave.run({
      userId: editTarget.userId,
      name: editName.trim() || undefined,
      maxDevices: editMaxDevices.trim()
        ? Math.max(1, Math.min(10, Number.parseInt(editMaxDevices, 10) || 1))
        : undefined,
      dailyTokenLimit: editDailyTokenLimit.trim()
        ? Math.max(1_000, Number.parseInt(editDailyTokenLimit, 10) || 0)
        : undefined,
      monthlyTokenLimit: editMonthlyTokenLimit.trim()
        ? Math.max(1_000, Number.parseInt(editMonthlyTokenLimit, 10) || 0)
        : undefined,
      dailyBudgetMicros: editDailyBudgetMicros.trim()
        ? Math.max(1_000, Number.parseInt(editDailyBudgetMicros, 10) || 0)
        : undefined,
      extendDays: editExtendDays.trim()
        ? Math.max(1, Number.parseInt(editExtendDays, 10) || 0)
        : undefined,
    });
  };

  // Dùng `useSave` cho thao tác cấp quy trình HT-GROUP (idempotent).
  const provisionSave = useSave<{ userId: string }, AdminProvisionHtGroupOutput>({
    save: (payload, client) => client.admin.workflows.provisionHtGroup(payload),
    stale: [queries.admin.employees.list.queryKey({ input: undefined })],
    onSaved: (saved) => {
      setProvisionResult(saved);
      setProvisionTarget(null);
    },
  });

  const handleProvision = (emp: AdminEmployeeItem) => {
    setProvisionResult(null);
    setProvisionTarget(emp);
    provisionSave.run({ userId: emp.userId });
  };

  const handleSubmitCreate = () => {
    const parsedDays = licenseDays.trim() ? Number.parseInt(licenseDays, 10) : null;
    const parsedDevices = Number.parseInt(maxDevices, 10) || 1;
    const parsedTokenLimit = dailyTokenLimit.trim()
      ? Number.parseInt(dailyTokenLimit, 10)
      : undefined;
    const parsedMonthlyLimit = monthlyTokenLimit.trim()
      ? Number.parseInt(monthlyTokenLimit, 10)
      : undefined;
    const parsedBudget = dailyBudgetMicros.trim()
      ? Number.parseInt(dailyBudgetMicros, 10)
      : undefined;

    createEmployeeSave.run({
      name: name.trim(),
      email: email.trim(),
      password,
      role: "employee",
      departmentId: selectedDepartmentId || undefined,
      licenseDays: parsedDays && parsedDays > 0 ? parsedDays : null,
      maxDevices: Math.max(1, Math.min(10, parsedDevices)),
      dailyTokenLimit: parsedTokenLimit && parsedTokenLimit >= 1_000 ? parsedTokenLimit : null,
      monthlyTokenLimit:
        parsedMonthlyLimit && parsedMonthlyLimit >= 1_000 ? parsedMonthlyLimit : null,
      dailyBudgetMicros: parsedBudget && parsedBudget >= 1_000 ? parsedBudget : null,
    });
  };

  const employees = employeesQuery.data?.employees ?? [];
  const departments = departmentsQuery.data ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Nhân viên &amp; License</h1>
          <p className="text-sm text-muted-foreground">
            Cấp tài khoản, bật tắt quyền truy cập tức thì và theo dõi trạng thái Online/Offline.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void employeesQuery.refetch()}
            disabled={employeesQuery.isFetching}
          >
            <RefreshCw
              className={`mr-1.5 size-4 ${employeesQuery.isFetching ? "animate-spin" : ""}`}
            />
            Làm mới
          </Button>
          <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
            <Plus className="mr-1.5 size-4" />
            Tạo nhân viên mới
          </Button>
        </div>
      </div>

      {/* Bộ lọc Online / Offline */}
      <div className="flex flex-wrap items-center gap-2">
        {(
          [
            { id: "all", label: "Tất cả" },
            { id: "online", label: "Đang Online" },
            { id: "offline", label: "Offline" },
          ] as const
        ).map((tab) => (
          <Button
            key={tab.id}
            type="button"
            size="sm"
            variant={presenceFilter === tab.id ? "default" : "outline"}
            onClick={() => setPresenceFilter(tab.id)}
          >
            {tab.label}
          </Button>
        ))}
      </div>

      {toggleLicenseSave.error ? (
        <p className="text-sm text-destructive">{toggleLicenseSave.error.message}</p>
      ) : null}

      {provisionSave.error ? (
        <p className="text-sm text-destructive">{provisionSave.error.message}</p>
      ) : null}

      {/* Bảng danh sách nhân viên */}
      <Card>
        <CardContent className="p-0">
          {employeesQuery.isPending ? (
            <p className="py-10 text-center text-sm text-muted-foreground">
              Đang tải danh sách nhân viên...
            </p>
          ) : employees.length === 0 ? (
            <p className="py-10 text-center text-sm text-muted-foreground">
              Chưa có nhân viên nào phù hợp với bộ lọc hiện tại.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-border text-xs uppercase text-muted-foreground">
                    <th className="px-4 py-3 font-medium">Nhân viên</th>
                    <th className="px-4 py-3 font-medium">Trạng thái</th>
                    <th className="px-4 py-3 font-medium">Phòng ban</th>
                    <th className="px-4 py-3 font-medium">License &amp; Hạn dùng</th>
                    <th className="px-4 py-3 text-right font-medium">Video hôm nay</th>
                    <th className="px-4 py-3 text-right font-medium">Token hôm nay</th>
                    <th className="px-4 py-3 text-center font-medium">Bật / Tắt</th>
                    <th className="px-4 py-3 text-right font-medium">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60">
                  {employees.map((emp) => {
                    const isActive = emp.licenseStatus === "active";
                    const isOnline = emp.presence === "online";
                    const togglingThis =
                      toggleLicenseSave.pending && toggleLicenseSave.input?.userId === emp.userId;

                    return (
                      <tr key={emp.userId} className="hover:bg-muted/30">
                        <td className="px-4 py-3">
                          <Link
                            to={`/admin/employees/${emp.userId}`}
                            className="font-medium hover:text-primary hover:underline"
                          >
                            {emp.name}
                          </Link>
                          <div className="text-xs text-muted-foreground">{emp.email}</div>
                        </td>

                        {/* Chấm xanh (Online) / Chấm đỏ (Offline) */}
                        <td className="px-4 py-3">
                          <span className="inline-flex items-center gap-2 text-xs font-medium">
                            <span
                              className={`size-2.5 rounded-full ${
                                isOnline ? "bg-emerald-500" : "bg-rose-500"
                              }`}
                            />
                            {isOnline ? "Online" : "Offline"}
                          </span>
                        </td>

                        <td className="px-4 py-3">
                          <div className="flex flex-wrap gap-1">
                            {emp.departments.length === 0 ? (
                              <span className="text-xs text-muted-foreground">Chưa gán</span>
                            ) : (
                              emp.departments.map((dept) => (
                                <Badge key={dept.id} variant="secondary" className="text-xs">
                                  {dept.name}
                                </Badge>
                              ))
                            )}
                          </div>
                        </td>

                        <td className="px-4 py-3">
                          <Badge variant={isActive ? "default" : "destructive"} className="text-xs">
                            {LICENSE_BADGE_LABEL[emp.licenseStatus]}
                          </Badge>
                          <div className="mt-0.5 text-xs text-muted-foreground">
                            Hết hạn: {formatExpiry(emp.expiresAt)}
                          </div>
                        </td>

                        <td className="px-4 py-3 text-right font-medium">
                          {emp.videosCompletedToday}
                        </td>

                        <td className="px-4 py-3 text-right font-mono text-xs">
                          <div>{emp.quota.tokensUsedToday.toLocaleString("en-US")}</div>
                          {emp.quota.dailyTokenLimit ? (
                            <div className="text-muted-foreground">
                              / {emp.quota.dailyTokenLimit.toLocaleString("en-US")}
                            </div>
                          ) : null}
                        </td>

                        <td className="px-4 py-3 text-center">
                          <Switch
                            checked={isActive}
                            disabled={togglingThis}
                            aria-label={`Bật hoặc tắt quyền truy cập cho ${emp.name}`}
                            onCheckedChange={(checked) =>
                              toggleLicenseSave.run({
                                userId: emp.userId,
                                nextActive: checked,
                              })
                            }
                          />
                        </td>

                        <td className="px-4 py-3 text-right">
                          <Button
                            variant="ghost"
                            size="sm"
                            render={<Link to={`/admin/employees/${emp.userId}`} />}
                          >
                            Xem
                            <ChevronRight className="ml-1 size-4" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Sửa nhân viên ${emp.name}`}
                            title="Sửa nhân viên"
                            disabled={updateEmployeeSave.pending || togglingThis}
                            onClick={() => openEdit(emp)}
                          >
                            <Pencil className="size-4" />
                          </Button>
                          {emp.role !== "super_admin" ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`Cấp quy trình HT-GROUP cho ${emp.name}`}
                              title="Cấp quy trình HT-GROUP"
                              disabled={provisionSave.pending || togglingThis}
                              onClick={() => handleProvision(emp)}
                            >
                              <Workflow className="size-4" />
                            </Button>
                          ) : null}
                          {emp.role !== "super_admin" ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`Xóa nhân viên ${emp.name}`}
                              title="Xóa nhân viên"
                              disabled={deleteEmployeeSave.pending || togglingThis}
                              onClick={() => setDeleteTarget(emp)}
                            >
                              <Trash2 className="size-4" />
                            </Button>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleteEmployeeSave.pending) setDeleteTarget(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Xóa nhân viên?</DialogTitle>
            <DialogDescription>
              Xóa {deleteTarget?.name} ({deleteTarget?.email}) khỏi danh sách và thu hồi quyền đăng
              nhập. Bộ nhớ và lịch sử công việc được lưu lại. Email này không thể dùng để tạo tài
              khoản mới.
            </DialogDescription>
          </DialogHeader>
          {deleteEmployeeSave.error && deleteEmployeeSave.input?.userId === deleteTarget?.userId ? (
            <p className="text-sm text-destructive">{deleteEmployeeSave.error.message}</p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={deleteEmployeeSave.pending}
              onClick={() => setDeleteTarget(null)}
            >
              Hủy
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleteEmployeeSave.pending || !deleteTarget}
              onClick={() => {
                if (deleteTarget) deleteEmployeeSave.run({ userId: deleteTarget.userId });
              }}
            >
              {deleteEmployeeSave.pending ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
              Xóa nhân viên
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog Sửa nhân viên */}
      <Dialog
        open={editTarget !== null}
        onOpenChange={(open) => {
          if (!open && !updateEmployeeSave.pending) setEditTarget(null);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Sửa nhân viên</DialogTitle>
            <DialogDescription>
              Cập nhật tên, hạn mức và gia hạn License cho {editTarget?.email}. Để trống để giữ
              nguyên giá trị hiện tại.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div className="space-y-1.5">
              <Label htmlFor="edit-emp-name">Họ và tên</Label>
              <Input
                id="edit-emp-name"
                value={editName}
                onChange={(event) => setEditName(event.target.value)}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="edit-emp-devices">Số thiết bị</Label>
                <Input
                  id="edit-emp-devices"
                  type="number"
                  min={1}
                  max={10}
                  value={editMaxDevices}
                  onChange={(event) => setEditMaxDevices(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="edit-emp-extend">Gia hạn thêm (ngày)</Label>
                <Input
                  id="edit-emp-extend"
                  type="number"
                  min={1}
                  placeholder="Không gia hạn"
                  value={editExtendDays}
                  onChange={(event) => setEditExtendDays(event.target.value)}
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="edit-emp-tokens">Token / ngày</Label>
                <Input
                  id="edit-emp-tokens"
                  type="number"
                  min={1000}
                  value={editDailyTokenLimit}
                  onChange={(event) => setEditDailyTokenLimit(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="edit-emp-tokens-m">Token / tháng</Label>
                <Input
                  id="edit-emp-tokens-m"
                  type="number"
                  min={1000}
                  placeholder="Không giới hạn"
                  value={editMonthlyTokenLimit}
                  onChange={(event) => setEditMonthlyTokenLimit(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="edit-emp-budget">Ngân sách / ngày (micros)</Label>
                <Input
                  id="edit-emp-budget"
                  type="number"
                  min={1000}
                  placeholder="Không giới hạn"
                  value={editDailyBudgetMicros}
                  onChange={(event) => setEditDailyBudgetMicros(event.target.value)}
                />
              </div>
            </div>

            {updateEmployeeSave.error ? (
              <p className="text-xs text-destructive">{updateEmployeeSave.error.message}</p>
            ) : null}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={updateEmployeeSave.pending}
              onClick={() => setEditTarget(null)}
            >
              Hủy
            </Button>
            <Button
              type="button"
              disabled={updateEmployeeSave.pending || !editTarget}
              onClick={handleSubmitUpdate}
            >
              {updateEmployeeSave.pending ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
              Lưu thay đổi
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog kết quả cấp quy trình HT-GROUP */}
      <Dialog
        open={provisionResult !== null}
        onOpenChange={(open) => {
          if (!open) setProvisionResult(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Cấp quy trình HT-GROUP thành công</DialogTitle>
            <DialogDescription>
              Đã chuẩn bị đủ 4 bot, 20 skill kèm tệp phụ thuộc, quyền đọc skill theo bot, 2 routine
              và bộ nhớ cho nhân viên. Chạy lại sẽ không tạo trùng.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5 text-sm">
            <p>Catalog phiên bản: {provisionResult?.catalogVersion}</p>
            <p className="flex flex-wrap gap-x-2">
              <span>Bot: tạo {provisionResult?.bots.created}</span>
              <span className="text-muted-foreground">có sẵn {provisionResult?.bots.existed}</span>
            </p>
            <p className="flex flex-wrap gap-x-2">
              <span>Skill: tạo {provisionResult?.skills.created}</span>
              <span className="text-muted-foreground">
                có sẵn {provisionResult?.skills.existed}
              </span>
            </p>
            <p className="flex flex-wrap gap-x-2">
              <span>Tệp skill: thêm {provisionResult?.skillFiles.added}</span>
              <span>Quyền bot: tạo {provisionResult?.skillGrants.created}</span>
              <span className="text-muted-foreground">
                có sẵn {provisionResult?.skillGrants.existed}
              </span>
            </p>
            <p className="flex flex-wrap gap-x-2">
              <span>Routine: tạo {provisionResult?.routines.created}</span>
              <span className="text-muted-foreground">
                có sẵn {provisionResult?.routines.existed}
              </span>
            </p>
            <p className="flex flex-wrap gap-x-2">
              <span>Bộ nhớ: tạo {provisionResult?.memory.created}</span>
              <span className="text-muted-foreground">
                có sẵn {provisionResult?.memory.existed}
              </span>
            </p>
            <p className="break-all text-xs text-muted-foreground">
              Scope: <code>{provisionResult?.scopeKey}</code>
            </p>
          </div>
          <DialogFooter>
            <Button type="button" onClick={() => setProvisionResult(null)}>
              Đóng
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog Tạo nhân viên mới */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Tạo tài khoản nhân viên mới</DialogTitle>
            <DialogDescription>
              Tài khoản được cấp vai trò Employee và tự động tạo License với thời hạn bạn chọn.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="new-emp-name">Họ và tên</Label>
                <Input
                  id="new-emp-name"
                  placeholder="Nguyễn Văn A"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-emp-email">Email đăng nhập</Label>
                <Input
                  id="new-emp-email"
                  type="email"
                  placeholder="nhanvien@congty.com"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="new-emp-password">Mật khẩu ban đầu (tối thiểu 8 ký tự)</Label>
              <Input
                id="new-emp-password"
                type="password"
                placeholder="••••••••"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="new-emp-days">Thời hạn (ngày)</Label>
                <Input
                  id="new-emp-days"
                  type="number"
                  min={1}
                  value={licenseDays}
                  onChange={(event) => setLicenseDays(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-emp-devices">Số thiết bị</Label>
                <Input
                  id="new-emp-devices"
                  type="number"
                  min={1}
                  max={10}
                  value={maxDevices}
                  onChange={(event) => setMaxDevices(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-emp-tokens">Token tối đa / ngày</Label>
                <Input
                  id="new-emp-tokens"
                  type="number"
                  min={1000}
                  value={dailyTokenLimit}
                  onChange={(event) => setDailyTokenLimit(event.target.value)}
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="new-emp-tokens-m">Token tối đa / tháng</Label>
                <Input
                  id="new-emp-tokens-m"
                  type="number"
                  min={1000}
                  placeholder="Không giới hạn"
                  value={monthlyTokenLimit}
                  onChange={(event) => setMonthlyTokenLimit(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="new-emp-budget">Ngân sách / ngày (micros)</Label>
                <Input
                  id="new-emp-budget"
                  type="number"
                  min={1000}
                  placeholder="Không giới hạn"
                  value={dailyBudgetMicros}
                  onChange={(event) => setDailyBudgetMicros(event.target.value)}
                />
              </div>
            </div>

            {departments.length > 0 ? (
              <div className="space-y-1.5">
                <Label>Gán vào phòng ban (tùy chọn)</Label>
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={selectedDepartmentId === "" ? "default" : "outline"}
                    onClick={() => setSelectedDepartmentId("")}
                  >
                    Chưa gán
                  </Button>
                  {departments.map((dept) => (
                    <Button
                      key={dept.id}
                      type="button"
                      size="sm"
                      variant={selectedDepartmentId === dept.id ? "default" : "outline"}
                      onClick={() => setSelectedDepartmentId(dept.id)}
                    >
                      {dept.name}
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}

            {createEmployeeSave.error ? (
              <p className="text-xs text-destructive">{createEmployeeSave.error.message}</p>
            ) : null}
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
              Hủy
            </Button>
            <Button
              type="button"
              onClick={handleSubmitCreate}
              disabled={
                createEmployeeSave.pending || !name.trim() || !email.trim() || password.length < 8
              }
            >
              {createEmployeeSave.pending ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
              Tạo tài khoản
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog hiển thị 1 lần thông tin đăng nhập nhân viên vừa tạo */}
      <Dialog
        open={createdCredentials !== null}
        onOpenChange={(open) => !open && setCreatedCredentials(null)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Đã tạo tài khoản nhân viên</DialogTitle>
            <DialogDescription>
              Đã cấp đủ quy trình làm việc (không gồm khóa API quản trị). Sao chép thông tin bên
              dưới để gửi cho nhân viên đăng nhập.
            </DialogDescription>
          </DialogHeader>
          {createdCredentials ? (
            <div className="space-y-2 rounded-lg border border-border/70 bg-muted/40 p-3.5 text-sm">
              <p>
                <span className="text-muted-foreground">Họ tên: </span>
                <span className="font-medium">{createdCredentials.name}</span>
              </p>
              <p>
                <span className="text-muted-foreground">Email đăng nhập: </span>
                <code className="font-mono text-foreground">{createdCredentials.email}</code>
              </p>
              <p>
                <span className="text-muted-foreground">Mật khẩu: </span>
                <code className="font-mono text-foreground">{createdCredentials.password}</code>
              </p>
            </div>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                if (!createdCredentials || typeof navigator === "undefined") return;
                const text = [
                  `Tài khoản HT-Group (${createdCredentials.name})`,
                  `Email đăng nhập: ${createdCredentials.email}`,
                  `Mật khẩu: ${createdCredentials.password}`,
                ].join("\n");
                void navigator.clipboard?.writeText(text).then(() => setCopiedCredentials(true));
              }}
            >
              {copiedCredentials ? (
                <Check className="mr-2 size-4 text-emerald-600" />
              ) : (
                <Copy className="mr-2 size-4" />
              )}
              {copiedCredentials ? "Đã sao chép" : "Sao chép tài khoản"}
            </Button>
            <Button type="button" onClick={() => setCreatedCredentials(null)}>
              Xong
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
