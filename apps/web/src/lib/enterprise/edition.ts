/**
 * Cấu hình Dual Build (`VITE_APP_EDITION=admin` | `VITE_APP_EDITION=employee`).
 *
 * Vite thay thế tĩnh `import.meta.env.VITE_APP_EDITION` lúc build nên khi đóng gói
 * phiên bản `employee`, bundler có thể tree-shake loại bỏ hoàn toàn các trang quản trị.
 */

export type AppEdition = "admin" | "employee";

const RAW_EDITION = (import.meta.env.VITE_APP_EDITION ?? "admin").toString().trim().toLowerCase();

export const APP_EDITION: AppEdition = RAW_EDITION === "employee" ? "employee" : "admin";
export const IS_EMPLOYEE_EDITION = APP_EDITION === "employee";
export const IS_ADMIN_EDITION = APP_EDITION === "admin";

/** Phiên bản client gửi kèm trong Heartbeat (`presence.heartbeat`) lên Admin Dashboard. */
export const CLIENT_APP_VERSION =
  (import.meta.env.RAKAZO_BUILD as string | undefined)?.trim() || `web-${APP_EDITION}-0.1.0`;

/**
 * Các tiền tố đường dẫn bị CHẶN TUYỆT ĐỐI trong bản Employee Client.
 * Kết hợp với tầng Backend RBAC (`assertEmployeeRouteAllowed`) để đảm bảo bảo vệ 2 lớp.
 */
const EMPLOYEE_BLOCKED_PATH_PREFIXES = [
  "/admin",
  "/settings/skills",
  "/settings/integrations",
  "/settings/models",
  "/settings/vault",
  "/integrations",
  "/sign-up",
] as const;

export function isPathBlockedForEmployee(pathname: string): boolean {
  if (!IS_EMPLOYEE_EDITION) return false;
  const normalized = pathname.toLowerCase();
  return EMPLOYEE_BLOCKED_PATH_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}
