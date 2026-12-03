import { DuyChannelError, VN_UTC_OFFSET_MS } from "./types.js";

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Returns YYYY-MM-DD in Asia/Ho_Chi_Minh (fixed UTC+7, no DST). */
export function vnDateString(nowMs = Date.now()): string {
  return new Date(nowMs + VN_UTC_OFFSET_MS).toISOString().slice(0, 10);
}

/** Returns HH:MM in Asia/Ho_Chi_Minh. */
export function vnTimeString(nowMs = Date.now()): string {
  return new Date(nowMs + VN_UTC_OFFSET_MS).toISOString().slice(11, 16);
}

/** Returns +07:00 ISO timestamp string for the given VN date (YYYY-MM-DD) and time (HH:MM). */
export function vnIsoForSlot(dateVn: string, timeVn: string): { iso: string; ms: number } {
  const match = TIME_PATTERN.exec(timeVn.trim());
  if (!match || !/^\d{4}-\d{2}-\d{2}$/.test(dateVn)) {
    throw new DuyChannelError(
      "BAD_REQUEST",
      "INVALID_SLOT_TIME",
      `Khung giờ hoặc ngày không hợp lệ (${dateVn} ${timeVn}).`,
    );
  }
  const iso = `${dateVn}T${match[1]}:${match[2]}:00+07:00`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new DuyChannelError(
      "BAD_REQUEST",
      "INVALID_SLOT_TIME",
      `Không đọc được thời điểm xuất bản ${iso}.`,
    );
  }
  return { iso, ms };
}

/** Extracts YYYY-MM-DD in Asia/Ho_Chi_Minh from any valid ISO datetime string. */
export function vnDateOfIso(iso: string): string | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return vnDateString(ms);
}

export function normalizeReleaseTimes(raw: unknown): string[] {
  const parts = Array.isArray(raw)
    ? raw.map((item) => String(item ?? ""))
    : typeof raw === "string"
      ? raw.split(/[\s,;]+/)
      : [];
  const unique = new Set<string>();
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const shortMatch = /^(\d):([0-5]\d)$/.exec(trimmed);
    const normalized = shortMatch ? `0${shortMatch[1]}:${shortMatch[2]}` : trimmed;
    if (!TIME_PATTERN.test(normalized)) {
      throw new DuyChannelError(
        "BAD_REQUEST",
        "INVALID_RELEASE_TIME",
        `Khung giờ "${trimmed}" không đúng định dạng HH:MM (ví dụ 09:00, 18:30).`,
      );
    }
    unique.add(normalized);
  }
  const sorted = [...unique].sort();
  if (sorted.length === 0) {
    throw new DuyChannelError(
      "BAD_REQUEST",
      "MISSING_RELEASE_TIMES",
      "Cần cấu hình ít nhất một khung giờ đăng (theo giờ Việt Nam, ví dụ 18:00).",
    );
  }
  if (sorted.length > 24) {
    throw new DuyChannelError(
      "BAD_REQUEST",
      "TOO_MANY_RELEASE_TIMES",
      "Mỗi kênh chỉ hỗ trợ tối đa 24 khung giờ mỗi ngày.",
    );
  }
  return sorted;
}

export function normalizeDailyLimit(raw: unknown): number {
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) {
    throw new DuyChannelError(
      "BAD_REQUEST",
      "INVALID_DAILY_LIMIT",
      "Số video mỗi ngày phải là số nguyên từ 0 đến 100.",
    );
  }
  return parsed;
}

export function normalizeLeadMinutes(raw: unknown, fallback = 300): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(parsed) || parsed < 15 || parsed > 720) {
    throw new DuyChannelError(
      "BAD_REQUEST",
      "INVALID_LEAD_MINUTES",
      "Thời gian tải trước giờ hẹn phải từ 15 đến 720 phút.",
    );
  }
  return parsed;
}
