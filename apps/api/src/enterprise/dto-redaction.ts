import type { EmployeeRedactedBot } from "@rakazo/contracts";
import type { EnterpriseAccessContext } from "./license-gate.js";

/**
 * DTO REDACTION LAYER — Tầng cắt bỏ 100% dữ liệu nhạy cảm cho Employee Client.
 *
 * Mục tiêu bảo mật:
 * - Chặn đứng nguy cơ nhân viên mở DevTools (F12 -> Network) đọc trộm System Prompt,
 *   lịch sử sửa prompt, mã nguồn Skill, URL/Secret của MCP Server hay API Key AI.
 * - Hoạt động ở 2 tầng độc lập:
 *   1. `redactBotForEmployee(...)`: Serializer chuyên biệt chỉ trả đúng 5 trường an toàn
 *      (`id`, `name`, `avatar`, `topicLabel`, `description`) cho endpoint `employee.bots.list`.
 *   2. `redactOutputForEmployee(payload, path)`: Output Transformer gắn trực tiếp vào
 *      middleware `authed` của oRPC, tự động quét và lọc sạch mọi response gửi về Employee.
 */

/** Danh sách khóa tuyệt đối bị xóa bỏ khỏi mọi object trả về cho Employee. */
const STRIPPED_OBJECT_KEYS = new Set<string>([
  "skills",
  "taughtSkills",
  "agentSkills",
  "mcpServers",
  "modelCredentials",
  "vaultCredentials",
  "botSecrets",
  "agentSecrets",
  "webhookSecretId",
  "secretId",
  "ciphertext",
  "sessionCipher",
  "oauthCiphertext",
  "credentialSecretId",
  "playbook",
  "recording",
  "content",
  "endpoint",
  "command",
  "args",
  "envKeys",
  "fileKeys",
  "headerKeys",
]);

/** Các khóa prototype nguy hiểm cần bỏ qua để chống prototype pollution / đổi prototype chain. */
const DANGEROUS_OBJECT_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

/**
 * Các trường thuộc schema cũ của Rakazo (VD: `bots/list`, `bots/get`, `bootstrap`) vốn có kiểu
 * bắt buộc trong Zod contract (`instructions: string`, `instructionHistory: array`).
 * Thay vì gây lỗi schema trên giao diện sẵn có, ta ghi đè bằng giá trị rỗng hoàn toàn.
 */
const ZEROED_STRING_KEYS = new Set<string>(["instructions", "teamChatRules", "prompt"]);
const ZEROED_ARRAY_KEYS = new Set<string>(["instructionHistory"]);

/** Các route legacy cần giữ cấu trúc trường bắt buộc (`instructions`, `prompt`, ...) dưới dạng giá trị rỗng. */
const COMPAT_ZERO_ROUTES = new Set<string>([
  "bots/list",
  "bots/listArchived",
  "bots/get",
  "spaces/list",
  "bootstrap",
  "routines/list",
  "routines/listForMentions",
]);

export interface RawBotRecord {
  id: string;
  name: string;
  description?: string | null;
  avatarSet?: string | null;
  color?: string | null;
}

/**
 * Serializer chuẩn cho Employee Client (`employee.bots.list`).
 * CHỈ giữ lại đúng 5 trường an toàn: `id`, `name`, `avatar`, `topicLabel`, `description`.
 * Không bao giờ đọc hay trả `instructions`, `instructionHistory`, `skills`, `mcpServers`,
 * `modelCredentials`, `vaultCredentials`.
 */
export function redactBotForEmployee(
  bot: RawBotRecord,
  topicLabel?: string | null,
): EmployeeRedactedBot {
  return {
    id: bot.id,
    name: bot.name,
    avatar: bot.avatarSet || bot.color || "organic",
    topicLabel: topicLabel?.trim() || bot.name,
    description: bot.description ?? "",
  };
}

/**
 * Đệ quy làm sạch payload bất kỳ trước khi gửi ra khỏi server tới Employee Client.
 * - Giữ nguyên các kiểu nguyên thủy, Date, Array, AsyncIterable (SSE stream không bị biến dạng).
 * - Xóa vĩnh viễn mọi key trong `STRIPPED_OBJECT_KEYS`.
 * - Ghi đè rỗng `instructions`, `instructionHistory`, `teamChatRules`, `prompt`.
 */
export function sanitizePayloadForEmployee<T>(
  value: T,
  options: { preserveCompatZeros?: boolean } = {},
  seen = new WeakMap<object, unknown>(),
): T {
  if (typeof value === "function") {
    return undefined as unknown as T;
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date || value instanceof Uint8Array || value instanceof ArrayBuffer) {
    return value;
  }
  // Không chạm vào AsyncIterable (SSE stream) — từng event sẽ được lọc riêng nếu cần.
  if (Symbol.asyncIterator in value) {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value) as T;
  }

  if (Array.isArray(value)) {
    const cleanedArray: unknown[] = [];
    seen.set(value, cleanedArray);
    for (const item of value) {
      cleanedArray.push(sanitizePayloadForEmployee(item, options, seen));
    }
    return cleanedArray as unknown as T;
  }

  const record = value as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  seen.set(value, cleaned);

  for (const [key, entry] of Object.entries(record)) {
    // 1. Tuyệt đối loại bỏ các khóa nhạy cảm, khóa prototype nguy hiểm và thuộc tính dạng hàm (vd: `toJSON`).
    if (
      STRIPPED_OBJECT_KEYS.has(key) ||
      DANGEROUS_OBJECT_KEYS.has(key) ||
      typeof entry === "function"
    ) {
      continue;
    }

    // 2. Xóa hoàn toàn nội dung System Prompt (`instructions`, `instructionHistory`).
    // Nếu là route legacy cần giữ tương thích Zod contract (`bots/list`, `bots/get`, `routines/list`), gán chuỗi/mảng rỗng.
    if (ZEROED_STRING_KEYS.has(key)) {
      if (options.preserveCompatZeros) {
        Object.defineProperty(cleaned, key, {
          value: "",
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      continue;
    }
    if (ZEROED_ARRAY_KEYS.has(key)) {
      if (options.preserveCompatZeros) {
        Object.defineProperty(cleaned, key, {
          value: [],
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      continue;
    }

    Object.defineProperty(cleaned, key, {
      value: sanitizePayloadForEmployee(entry, options, seen),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  return cleaned as T;
}

/** Preserve the required string only for an authorized memory DTO. */
function employeeMemoryDto(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const doc = value as Record<string, unknown>;
  return {
    id: doc.id,
    scope: doc.scope,
    botId: doc.botId,
    path: doc.path,
    // A malformed backend response still must not crash the native panel.
    // The normal route always returns the stored string, never a redacted placeholder.
    content: typeof doc.content === "string" ? doc.content : "",
    revision: doc.revision,
    updatedAt: doc.updatedAt,
  };
}

/** Preserve only the authorized workspace file DTO for computer/readFile. */
function employeeComputerReadFileDto(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const doc = value as Record<string, unknown>;
  return {
    path: typeof doc.path === "string" ? doc.path : "",
    content: typeof doc.content === "string" ? doc.content : "",
  };
}

/** Preserve only the authorized ComputerCommand DTO fields for computer/commands. */
function employeeComputerCommandDto(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const doc = value as Record<string, unknown>;
  return {
    executionId: typeof doc.executionId === "string" ? doc.executionId : "",
    kind: typeof doc.kind === "string" ? doc.kind : "shell",
    command: typeof doc.command === "string" ? doc.command : "",
    cwd: typeof doc.cwd === "string" ? doc.cwd : "",
    status: doc.status === "running" || doc.status === "done" ? doc.status : "done",
    exitCode: typeof doc.exitCode === "number" ? doc.exitCode : null,
    output: typeof doc.output === "string" ? doc.output : "",
    ...(typeof doc.bytes === "number" ? { bytes: doc.bytes } : {}),
    createdAt:
      doc.createdAt instanceof Date || typeof doc.createdAt === "string" ? doc.createdAt : "",
  };
}

/**
 * Output Transformer dùng trong oRPC middleware (`apps/api/src/routes/context.ts`).
 * - Admin (`super_admin`) và tài khoản không phải `employee` nhận nguyên vẹn dữ liệu.
 * - Nhân viên (`employee` / `reviewer`) đi qua bộ lọc `sanitizePayloadForEmployee` trước khi trả về.
 */
export function redactOutputForEmployee<T>(
  access: EnterpriseAccessContext,
  path: readonly string[],
  output: T,
): T {
  if (!access.isEmployee) return output;
  const fullPath = path.join("/");
  // These handlers have already constrained the documents to employee ownership.
  // Only the exact MemoryDocument DTO is allowed. Do not exempt arbitrary
  // nested "content" fields (e.g. protected Skill payloads).
  if (fullPath === "memory/list" && Array.isArray(output)) {
    return output.map(employeeMemoryDto) as T;
  }
  if (fullPath === "memory/update") return employeeMemoryDto(output) as T;
  if (fullPath === "computer/readFile") return employeeComputerReadFileDto(output) as T;
  if (fullPath === "computer/commands" && Array.isArray(output)) {
    return output.map(employeeComputerCommandDto) as T;
  }
  // Endpoint `employee/bots/list` đã sử dụng `redactBotForEmployee` thuần khiết (không giữ key thừa).
  const preserveCompatZeros = COMPAT_ZERO_ROUTES.has(fullPath);
  return sanitizePayloadForEmployee(output, { preserveCompatZeros });
}
