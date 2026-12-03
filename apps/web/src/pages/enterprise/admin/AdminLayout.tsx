import { Badge, Button, Separator } from "@rakazo/ui-web";
import { ArrowLeft, BarChart3, FileCode2, Users } from "lucide-react";
import { Link, NavLink, Outlet } from "react-router-dom";

/**
 * Khung điều hướng dành riêng cho Admin Dashboard (`VITE_APP_EDITION=admin`).
 * Chỉ biên dịch và gắn route trong phiên bản Admin; bị loại bỏ hoàn toàn khỏi bản Employee.
 */

const NAV_ITEMS = [
  { to: "/admin", label: "Tổng quan", icon: BarChart3, end: true },
  { to: "/admin/employees", label: "Nhân viên & License", icon: Users, end: false },
  { to: "/admin/skills", label: "Kho Skills", icon: FileCode2, end: false },
] as const;

export function AdminLayout() {
  return (
    <div className="flex h-full bg-background text-foreground">
      <aside className="flex w-64 shrink-0 flex-col border-r border-border bg-muted/20 p-4">
        <div className="flex items-center gap-2.5 px-2 py-1">
          <img
            src="/ht-group-logo.png"
            alt="HT-Group - hợp tác"
            width={32}
            height={32}
            className="size-8 rounded-lg object-cover ring-1 ring-sky-400/30"
          />
          <span className="font-semibold leading-tight">HT-Group - hợp tác</span>
        </div>
        <div className="mt-1 px-2">
          <Badge variant="secondary" className="text-[11px]">
            Admin Dashboard
          </Badge>
        </div>

        <Separator className="my-4" />

        <nav className="flex-1 space-y-1" aria-label="Điều hướng quản trị">
          {NAV_ITEMS.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              className={({ isActive }) =>
                `flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  isActive
                    ? "bg-primary/10 text-primary"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                }`
              }
            >
              <Icon className="size-4" />
              <span>{label}</span>
            </NavLink>
          ))}
        </nav>

        <Separator className="my-4" />

        <Button
          variant="outline"
          size="sm"
          className="w-full justify-start"
          render={<Link to="/app" />}
        >
          <ArrowLeft className="mr-2 size-4" />
          Quay lại Workspace Bot
        </Button>
      </aside>

      <main className="min-w-0 flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-6xl">
          <Outlet />
        </div>
      </main>
    </div>
  );
}
