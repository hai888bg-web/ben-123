import * as z from "zod";
import { Id } from "../ids.js";

/**
 * Mã lỗi ổn định cho hệ thống Enterprise Multi-tenant.
 * Employee Client dựa vào các mã này để hiển thị màn hình khóa License, cảnh báo Quota,
 * hoặc tự động chuyển sang chế độ bảo trì.
 */
export const ENTERPRISE_ERROR_CODES = {
  LICENSE_INVALID: "LICENSE_INVALID",
  LICENSE_EXPIRED: "LICENSE_EXPIRED",
  LICENSE_SUSPENDED: "LICENSE_SUSPENDED",
  LICENSE_REVOKED: "LICENSE_REVOKED",
  ROLE_FORBIDDEN: "ROLE_FORBIDDEN",
  ADMIN_REQUIRED: "ROLE_FORBIDDEN",
  RESTRICTED_FOR_EMPLOYEE: "ROLE_FORBIDDEN",
  DEVICE_LIMIT_EXCEEDED: "DEVICE_LIMIT_EXCEEDED",
  QUOTA_EXCEEDED: "429_QUOTA_EXCEEDED",
} as const;

export const EnterpriseRoleSchema = z.enum(["super_admin", "dept_manager", "employee", "reviewer"]);
export type EnterpriseRole = z.infer<typeof EnterpriseRoleSchema>;
export const SystemRoleSchema = EnterpriseRoleSchema;
export type SystemRole = EnterpriseRole;

export const LicenseStatusSchema = z.enum(["active", "suspended", "expired", "revoked"]);
export type LicenseStatus = z.infer<typeof LicenseStatusSchema>;

export const PresenceStatusSchema = z.enum(["online", "offline"]);
export type PresenceStatus = z.infer<typeof PresenceStatusSchema>;

/**
 * Ngưỡng thời gian (ms) để xác định nhân viên đang Online dựa trên `employee_licenses.lastHeartbeatAt`.
 * Nếu quá 60 giây không nhận được heartbeat -> coi như OFFLINE.
 */
export const PRESENCE_ONLINE_THRESHOLD_MS = 60_000;

/**
 * DTO Bot đã được làm sạch tuyệt đối dành cho Employee Client.
 * TUYỆT ĐỐI không chứa `instructions`, `instructionHistory`, `skills`, `mcpServers`,
 * `modelCredentials` hoặc `vaultCredentials`.
 */
export const EmployeeRedactedBotSchema = z.object({
  id: Id,
  name: z.string(),
  avatar: z.string(),
  topicLabel: z.string(),
  description: z.string(),
});
export type EmployeeRedactedBot = z.infer<typeof EmployeeRedactedBotSchema>;

/** Thông tin sử dụng Token & ngân sách AI trong ngày hiện tại (tính từ bảng `usage_records`). */
export const DailyQuotaUsageSchema = z.object({
  tokensUsedToday: z.number().int().nonnegative(),
  costMicrosToday: z.number().int().nonnegative(),
  dailyTokenLimit: z.number().int().positive().nullable(),
  dailyBudgetMicros: z.number().int().positive().nullable(),
});
export type DailyQuotaUsage = z.infer<typeof DailyQuotaUsageSchema>;

/** Input cho API `presence.heartbeat` do Employee Client gửi định kỳ (mỗi 30s). */
export const PresenceHeartbeatInputSchema = z.object({
  deviceId: z.string().trim().min(1).max(128),
  appVersion: z.string().trim().min(1).max(64),
});
export type PresenceHeartbeatInput = z.infer<typeof PresenceHeartbeatInputSchema>;

/** Output cho API `presence.heartbeat`. */
export const PresenceHeartbeatOutputSchema = z.object({
  ok: z.literal(true),
  status: PresenceStatusSchema,
  serverTime: z.string(),
  lastHeartbeatAt: z.string(),
  licenseStatus: LicenseStatusSchema,
  expiresAt: z.string().nullable(),
  quota: DailyQuotaUsageSchema,
});
export type PresenceHeartbeatOutput = z.infer<typeof PresenceHeartbeatOutputSchema>;

/** Input tạo tài khoản nhân viên mới từ Admin Dashboard (`admin.employees.create`). */
export const AdminCreateEmployeeInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
  role: EnterpriseRoleSchema.default("employee"),
  /** Gán ngay vào phòng ban (bảng `departments`) nếu đã tạo sẵn. */
  departmentId: Id.optional(),
  /** Số ngày cấp phép sử dụng ban đầu (VD: 30 ngày). Null = không giới hạn. */
  licenseDays: z.number().int().min(1).max(3650).nullable().default(30),
  maxDevices: z.number().int().min(1).max(10).default(1),
  dailyTokenLimit: z.number().int().min(1_000).nullable().optional(),
  monthlyTokenLimit: z.number().int().min(1_000).nullable().optional(),
  dailyBudgetMicros: z.number().int().min(1_000).nullable().optional(),
});
export type AdminCreateEmployeeInput = z.infer<typeof AdminCreateEmployeeInputSchema>;

/** Xóa an toàn tài khoản nhân viên khỏi danh sách quản lý. */
export const AdminDeleteEmployeeInputSchema = z.object({ userId: Id });
export type AdminDeleteEmployeeInput = z.infer<typeof AdminDeleteEmployeeInputSchema>;
export const AdminDeleteEmployeeOutputSchema = z.object({ ok: z.literal(true), userId: Id });
export type AdminDeleteEmployeeOutput = z.infer<typeof AdminDeleteEmployeeOutputSchema>;

/**
 * Input sửa thông tin tài khoản nhân viên + License (`admin.employees.update`).
 * Mọi trường đều tùy chọn; chỉ cập nhật trường được gửi. `expiresAt` đặt mốc hết hạn
 * tuyệt đối (null = không giới hạn), `extendDays` gia hạn tương đối từ max(now, hạn cũ).
 */
export const AdminUpdateEmployeeInputSchema = z.object({
  userId: Id,
  name: z.string().trim().min(1).max(120).optional(),
  maxDevices: z.number().int().min(1).max(10).optional(),
  dailyTokenLimit: z.number().int().min(1_000).nullable().optional(),
  monthlyTokenLimit: z.number().int().min(1_000).nullable().optional(),
  dailyBudgetMicros: z.number().int().min(1_000).nullable().optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  extendDays: z.number().int().min(1).max(3650).optional(),
});
export type AdminUpdateEmployeeInput = z.infer<typeof AdminUpdateEmployeeInputSchema>;

export const AdminUpdateEmployeeOutputSchema = z.object({ ok: z.literal(true), userId: Id });
export type AdminUpdateEmployeeOutput = z.infer<typeof AdminUpdateEmployeeOutputSchema>;

/** Input cấp quy trình HT-GROUP cho một nhân viên (`admin.workflows.provisionHtGroup`). */
export const AdminProvisionHtGroupInputSchema = z.object({
  userId: Id,
  spaceId: Id.optional(),
});
export type AdminProvisionHtGroupInput = z.infer<typeof AdminProvisionHtGroupInputSchema>;

export const AdminProvisionHtGroupCountSchema = z.object({
  created: z.number().int().nonnegative(),
  existed: z.number().int().nonnegative(),
});

export const AdminProvisionHtGroupOutputSchema = z.object({
  ok: z.literal(true),
  catalogVersion: z.number().int().positive(),
  bots: AdminProvisionHtGroupCountSchema,
  skills: AdminProvisionHtGroupCountSchema,
  /** Số tệp phụ thuộc (scripts, references, tests, examples) đã ghi kèm SKILL.md. */
  skillFiles: z.object({ added: z.number().int().nonnegative() }),
  /** Quyền đọc skill theo bot: mới tạo / đã có. */
  skillGrants: AdminProvisionHtGroupCountSchema,
  routines: AdminProvisionHtGroupCountSchema,
  memory: AdminProvisionHtGroupCountSchema,
  scopeKey: z.string(),
});
export type AdminProvisionHtGroupOutput = z.infer<typeof AdminProvisionHtGroupOutputSchema>;

/** Input bật/tắt License nhân viên (`admin.licenses.toggle`). */
export const AdminToggleLicenseInputSchema = z.object({
  userId: Id,
  status: z.enum(["active", "suspended", "revoked"]),
  /** Lý do khóa/tạm ngưng (lưu vào `employee_licenses.suspendedReason` & Audit Log). */
  reason: z.string().trim().max(500).optional(),
  /** Tùy chọn gia hạn thêm số ngày khi kích hoạt lại. */
  extendDays: z.number().int().min(1).max(3650).optional(),
});
export type AdminToggleLicenseInput = z.infer<typeof AdminToggleLicenseInputSchema>;

export const AdminToggleLicenseOutputSchema = z.object({
  userId: Id,
  licenseId: Id,
  status: LicenseStatusSchema,
  expiresAt: z.string().nullable(),
  revokedSessionCount: z.number().int().nonnegative(),
});
export type AdminToggleLicenseOutput = z.infer<typeof AdminToggleLicenseOutputSchema>;

/** Thông tin nhân viên trả về cho Admin Dashboard (`admin.employees.list`). */
export const AdminEmployeeItemSchema = z.object({
  userId: Id,
  licenseId: Id,
  name: z.string(),
  email: z.string(),
  role: EnterpriseRoleSchema,
  licenseStatus: LicenseStatusSchema,
  expiresAt: z.string().nullable(),
  maxDevices: z.number().int().positive(),
  presence: PresenceStatusSchema,
  lastHeartbeatAt: z.string().nullable(),
  lastActiveIp: z.string().nullable(),
  lastClientVersion: z.string().nullable(),
  suspendedReason: z.string().nullable(),
  departments: z.array(
    z.object({
      id: Id,
      name: z.string(),
      kind: z.string(),
      role: EnterpriseRoleSchema,
    }),
  ),
  quota: DailyQuotaUsageSchema,
  videosCompletedToday: z.number().int().nonnegative(),
  createdAt: z.string(),
});
export type AdminEmployeeItem = z.infer<typeof AdminEmployeeItemSchema>;

export const AdminListEmployeesInputSchema = z
  .object({
    departmentId: Id.optional(),
    status: LicenseStatusSchema.optional(),
    presence: PresenceStatusSchema.optional(),
  })
  .optional();
export type AdminListEmployeesInput = z.infer<typeof AdminListEmployeesInputSchema>;

export const AdminListEmployeesOutputSchema = z.object({
  serverTime: z.string(),
  onlineThresholdSeconds: z.number().int().positive(),
  employees: z.array(AdminEmployeeItemSchema),
});
export type AdminListEmployeesOutput = z.infer<typeof AdminListEmployeesOutputSchema>;

export const EmployeeLicenseMeOutputSchema = z.object({
  userId: Id,
  role: EnterpriseRoleSchema,
  licenseStatus: LicenseStatusSchema,
  expiresAt: z.string().nullable(),
  maxDevices: z.number().int().positive(),
  presence: PresenceStatusSchema,
  lastHeartbeatAt: z.string().nullable(),
  quota: DailyQuotaUsageSchema,
});
export type EmployeeLicenseMeOutput = z.infer<typeof EmployeeLicenseMeOutputSchema>;

export const EnterpriseLicenseDtoSchema = z.object({
  id: Id,
  organizationId: Id,
  userId: Id,
  userName: z.string().optional(),
  userEmail: z.string().optional(),
  systemRole: EnterpriseRoleSchema,
  status: LicenseStatusSchema,
  startsAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  maxDevices: z.number().int().positive(),
  dailyTokenLimit: z.number().int().nonnegative().nullable(),
  monthlyTokenLimit: z.number().int().nonnegative().nullable(),
  dailyBudgetMicros: z.number().int().nonnegative().nullable(),
  lastHeartbeatAt: z.string().nullable(),
  clientVersion: z.string().nullable(),
  note: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type EnterpriseLicenseDto = z.infer<typeof EnterpriseLicenseDtoSchema>;

export const EnterpriseListLicensesInputSchema = z
  .object({
    status: LicenseStatusSchema.optional(),
    systemRole: EnterpriseRoleSchema.optional(),
  })
  .optional();
export type EnterpriseListLicensesInput = z.infer<typeof EnterpriseListLicensesInputSchema>;

export const EnterpriseUpsertLicenseInputSchema = z.object({
  userId: Id,
  systemRole: EnterpriseRoleSchema.default("employee"),
  status: LicenseStatusSchema.default("active"),
  startsAt: z.iso.datetime({ offset: true }).nullable().optional(),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  maxDevices: z.number().int().min(1).max(100).default(2),
  dailyTokenLimit: z.number().int().nonnegative().nullable().optional(),
  monthlyTokenLimit: z.number().int().nonnegative().nullable().optional(),
  dailyBudgetMicros: z.number().int().nonnegative().nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
});
export type EnterpriseUpsertLicenseInput = z.infer<typeof EnterpriseUpsertLicenseInputSchema>;

export const EnterpriseSetLicenseStatusInputSchema = z.object({
  userId: Id,
  status: LicenseStatusSchema,
  reason: z.string().trim().max(500).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
  extendDays: z.number().int().min(1).max(3650).optional(),
});
export type EnterpriseSetLicenseStatusInput = z.infer<typeof EnterpriseSetLicenseStatusInputSchema>;

export const EnterpriseLicenseHeartbeatInputSchema = z
  .object({
    clientVersion: z.string().trim().min(1).max(64).optional(),
    appVersion: z.string().trim().min(1).max(64).optional(),
    deviceId: z.string().trim().min(1).max(128).optional(),
  })
  .optional();
export type EnterpriseLicenseHeartbeatInput = z.infer<typeof EnterpriseLicenseHeartbeatInputSchema>;

export const EnterpriseLicenseHeartbeatOutputSchema = z.object({
  valid: z.boolean(),
  status: LicenseStatusSchema,
  lastHeartbeatAt: z.string(),
  expiresAt: z.string().nullable().optional(),
});
export type EnterpriseLicenseHeartbeatOutput = z.infer<
  typeof EnterpriseLicenseHeartbeatOutputSchema
>;

export const SKILL_FILE_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.(?:md|zip)$/i;
export const ADMIN_SKILL_ZIP_MAX_BYTES = 8 * 1024 * 1024;
export const ADMIN_SKILL_MD_MAX_BYTES = 512 * 1024;

export const AdminSkillFileItemSchema = z.object({
  name: z.string().regex(SKILL_FILE_NAME_REGEX),
  sizeBytes: z.number().int().nonnegative(),
  updatedAt: z.string(),
  content: z.string(),
  format: z.enum(["md", "zip"]),
  entrypoint: z.string(),
  entryPaths: z.array(z.string()),
  expandedBytes: z.number().int().nonnegative(),
  admissionCompatible: z.boolean(),
  selected: z.boolean(),
});
export type AdminSkillFileItem = z.infer<typeof AdminSkillFileItemSchema>;
export const AdminListSkillsOutputSchema = z.object({
  files: z.array(AdminSkillFileItemSchema),
  selectedSkillName: z.string().nullable(),
  gateEnabled: z.boolean(),
});
export type AdminListSkillsOutput = z.infer<typeof AdminListSkillsOutputSchema>;
export const AdminUploadSkillInputSchema = z.object({
  name: z.string().trim().regex(SKILL_FILE_NAME_REGEX, "Tên file .md hoặc .zip không hợp lệ."),
  content: z
    .string()
    .min(1)
    .max(Math.ceil(ADMIN_SKILL_ZIP_MAX_BYTES / 3) * 4),
  encoding: z.enum(["utf8", "base64"]).optional(),
});
export type AdminUploadSkillInput = z.infer<typeof AdminUploadSkillInputSchema>;
export const AdminDeleteSkillInputSchema = z.object({
  name: z.string().trim().regex(SKILL_FILE_NAME_REGEX, "Tên file .md hoặc .zip không hợp lệ."),
});
export type AdminDeleteSkillInput = z.infer<typeof AdminDeleteSkillInputSchema>;
export const AdminDeleteSkillOutputSchema = z.object({ ok: z.literal(true), name: z.string() });
export type AdminDeleteSkillOutput = z.infer<typeof AdminDeleteSkillOutputSchema>;
export const AdminSelectAdmissionSkillInputSchema = z.object({
  name: z.string().regex(SKILL_FILE_NAME_REGEX).nullable(),
});
export const AdminSelectAdmissionSkillOutputSchema = z.object({
  ok: z.literal(true),
  name: z.string().nullable(),
});
export const AdminDownloadSkillOutputSchema = z.object({ name: z.string(), content: z.string() });
