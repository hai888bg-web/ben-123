import { IS_EMPLOYEE_EDITION } from "./edition";

/**
 * Quản lý cấu hình `SERVER_URL` (trỏ qua Cloudflare Tunnel / Tailscale về máy Local Admin),
 * mã định danh thiết bị (`x-rakazo-device-id` cho Device Binding) và kiểm tra `GET /health`.
 */

const SERVER_URL_STORAGE_KEY = "rakazo:enterprise:server-url";
const DEVICE_ID_STORAGE_KEY = "rakazo:enterprise:device-id";
export const SERVER_URL_CHANGED_EVENT = "rakazo:enterprise:server-url-changed";

const BUILD_TIME_SERVER_URL = normalizeServerUrl(
  (import.meta.env.VITE_SERVER_URL as string | undefined) ?? "",
);

/** Chuẩn hóa địa chỉ server (chỉ chấp nhận http/https, bỏ dấu `/` cuối). */
export function normalizeServerUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** Đọc `SERVER_URL` đã lưu trong localStorage (ưu tiên ghi đè khi nhân viên đổi tunnel). */
export function readStoredServerUrl(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return normalizeServerUrl(window.localStorage.getItem(SERVER_URL_STORAGE_KEY) ?? "");
  } catch {
    return null;
  }
}

/** Trả về `SERVER_URL` được cấu hình rõ ràng (từ localStorage hoặc `VITE_SERVER_URL`). */
export function getConfiguredServerUrl(): string | null {
  return readStoredServerUrl() ?? BUILD_TIME_SERVER_URL;
}

/**
 * Địa chỉ gốc thực tế mà oRPC Client và Better Auth Client sẽ gọi tới.
 * - Nếu đã cấu hình `SERVER_URL` (localStorage hoặc `VITE_SERVER_URL`): dùng địa chỉ đó.
 * - Ngược lại: dùng `window.location.origin` hiện tại.
 */
export function getEffectiveServerOrigin(): string {
  const configured = getConfiguredServerUrl();
  if (configured) return configured;
  if (typeof window === "undefined") return "http://127.0.0.1:5173";
  return window.location.origin;
}

/**
 * Bản Employee cần hiện màn hình nhập `SERVER_URL` khi chưa được cấu hình lúc build
 * và nhân viên chưa lưu địa chỉ server vào localStorage.
 */
export function needsServerSetup(): boolean {
  return IS_EMPLOYEE_EDITION && getConfiguredServerUrl() === null;
}

export function saveServerUrl(raw: string): string {
  const normalized = normalizeServerUrl(raw);
  if (!normalized) {
    throw new Error("Địa chỉ Server không hợp lệ. Vui lòng nhập dạng https://ai.congtyban.com");
  }
  if (typeof window !== "undefined") {
    window.localStorage.setItem(SERVER_URL_STORAGE_KEY, normalized);
    window.dispatchEvent(new Event(SERVER_URL_CHANGED_EVENT));
  }
  return normalized;
}

export function clearServerUrl(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(SERVER_URL_STORAGE_KEY);
    window.dispatchEvent(new Event(SERVER_URL_CHANGED_EVENT));
  } catch {
    // Bỏ qua nếu trình duyệt chặn truy cập storage.
  }
}

/**
 * Sinh và lưu bền vững `deviceId` của trình duyệt/máy nhân viên.
 * Gửi lên Backend qua header `x-rakazo-device-id` để thực thi Device Binding (`maxDevices`).
 */
export function getOrCreateDeviceId(): string {
  if (typeof window === "undefined") return "server-ssr";
  try {
    const existing = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY)?.trim();
    if (existing) return existing;
    const generated =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? `dev-${crypto.randomUUID()}`
        : `dev-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return "dev-ephemeral";
  }
}

export interface ServerHealthResult {
  healthy: boolean;
  latencyMs: number;
  error?: string;
}

/**
 * Gọi `GET ${serverOrigin}/health` để kiểm tra máy chủ Local của Sếp có đang bật hay không.
 * Timeout ngắn (5 giây) để màn hình Offline/Bảo trì phản hồi mượt mà, không bị treo.
 */
export async function checkServerHealth(
  serverOrigin: string = getEffectiveServerOrigin(),
  signal?: AbortSignal,
): Promise<ServerHealthResult> {
  const normalized = normalizeServerUrl(serverOrigin);
  if (!normalized) {
    return { healthy: false, latencyMs: 0, error: "Địa chỉ Server không hợp lệ." };
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = globalThis.setTimeout(() => controller.abort(), 5_000);

  try {
    const response = await fetch(`${normalized}/health`, {
      method: "GET",
      cache: "no-store",
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;
    if (!response.ok) {
      return {
        healthy: false,
        latencyMs,
        error: `Server phản hồi mã lỗi HTTP ${response.status}.`,
      };
    }
    const body = (await response.json()) as { ok?: boolean; status?: string };
    const healthy = body?.ok === true && (body.status === undefined || body.status === "healthy");
    return healthy
      ? { healthy: true, latencyMs }
      : { healthy: false, latencyMs, error: "Server chưa sẵn sàng hoạt động." };
  } catch {
    return {
      healthy: false,
      latencyMs: Date.now() - startedAt,
      error: "Không thể kết nối đến Server. Máy chủ có thể đang tắt hoặc bảo trì.",
    };
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }
}
