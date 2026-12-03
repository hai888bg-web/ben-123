import * as z from "zod";
import { Id } from "../ids.js";
import { EnterpriseRoleSchema, LicenseStatusSchema, PresenceStatusSchema } from "./enterprise.js";

/**
 * Hợp đồng dữ liệu (Zod Schemas) cho Giai đoạn 3:
 * - Quản trị Phòng ban & Cấp phát 3-4 Bots (`departments`, `department_bot_grants`).
 * - Quản trị Kênh YouTube/Facebook & Phân công (`content_channels`, `channel_assignments`).
 * - Telemetry & Báo cáo sản xuất Video (`video_production_logs`, `usage_records`).
 * - Đồng bộ Telemetry Offline chống trùng lặp (`clientEventId` -> `system_error_logs` & `video_production_logs`).
 */

export const DepartmentKindSchema = z.enum(["youtube", "facebook", "tiktok", "general"]);
export type DepartmentKind = z.infer<typeof DepartmentKindSchema>;

export const ChannelPlatformSchema = z.enum(["youtube", "facebook", "tiktok"]);
export type ChannelPlatform = z.infer<typeof ChannelPlatformSchema>;

export const VideoStatusSchema = z.enum([
  "in_progress",
  "waiting_review",
  "completed",
  "published",
  "failed",
]);
export type VideoStatus = z.infer<typeof VideoStatusSchema>;
export const VideoProductionStatusSchema = VideoStatusSchema;
export type VideoProductionStatus = VideoStatus;

export const ErrorSourceSchema = z.enum([
  "employee_client",
  "api_gateway",
  "mcp_server",
  "bot_worker",
  "video_pipeline",
]);
export type ErrorSource = z.infer<typeof ErrorSourceSchema>;

export const ErrorSeveritySchema = z.enum(["warn", "error", "critical"]);
export type ErrorSeverity = z.infer<typeof ErrorSeveritySchema>;

// =============================================================================
// 1. PHÒNG BAN & BOT GRANTS (ADMIN ONLY)
// =============================================================================

export const DepartmentBotGrantDtoSchema = z.object({
  id: Id,
  botId: Id,
  botName: z.string(),
  topicLabel: z.string(),
  hideSystemPrompt: z.boolean(),
  allowAutomation: z.boolean(),
  enabled: z.boolean(),
});
export type DepartmentBotGrantDto = z.infer<typeof DepartmentBotGrantDtoSchema>;

export const DepartmentDtoSchema = z.object({
  id: Id,
  spaceId: Id,
  name: z.string(),
  kind: DepartmentKindSchema,
  maxBots: z.number().int().positive(),
  monthlyBudgetMicros: z.number().int().nonnegative().nullable(),
  isActive: z.boolean(),
  memberCount: z.number().int().nonnegative(),
  channelCount: z.number().int().nonnegative(),
  botGrants: z.array(DepartmentBotGrantDtoSchema),
  createdAt: z.string(),
});
export type DepartmentDto = z.infer<typeof DepartmentDtoSchema>;

export const AdminCreateDepartmentInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  kind: DepartmentKindSchema.default("youtube"),
  /** Số lượng bot tối đa cho phòng ban (mặc định 4 bots theo chủ đề). */
  maxBots: z.number().int().min(1).max(20).default(4),
  monthlyBudgetMicros: z.number().int().min(1_000).nullable().optional(),
});
export type AdminCreateDepartmentInput = z.infer<typeof AdminCreateDepartmentInputSchema>;

export const AdminUpdateDepartmentInputSchema = z.object({
  departmentId: Id,
  name: z.string().trim().min(1).max(120).optional(),
  kind: DepartmentKindSchema.optional(),
  maxBots: z.number().int().min(1).max(20).optional(),
  monthlyBudgetMicros: z.number().int().min(1_000).nullable().optional(),
  isActive: z.boolean().optional(),
});
export type AdminUpdateDepartmentInput = z.infer<typeof AdminUpdateDepartmentInputSchema>;

export const AdminDeleteDepartmentInputSchema = z.object({
  departmentId: Id,
});
export type AdminDeleteDepartmentInput = z.infer<typeof AdminDeleteDepartmentInputSchema>;

export const AdminAssignDepartmentBotsInputSchema = z.object({
  departmentId: Id,
  bots: z
    .array(
      z.object({
        botId: Id,
        topicLabel: z.string().trim().min(1).max(120),
        /** Mặc định luôn true để cắt bỏ system prompt với Employee Client. */
        hideSystemPrompt: z.boolean().default(true),
        allowAutomation: z.boolean().default(true),
        enabled: z.boolean().default(true),
      }),
    )
    .max(20),
});
export type AdminAssignDepartmentBotsInput = z.infer<typeof AdminAssignDepartmentBotsInputSchema>;

export const AdminAssignDepartmentMemberInputSchema = z.object({
  departmentId: Id,
  userId: Id,
  role: EnterpriseRoleSchema.default("employee"),
});
export type AdminAssignDepartmentMemberInput = z.infer<
  typeof AdminAssignDepartmentMemberInputSchema
>;

// =============================================================================
// 2. KÊNH YOUTUBE / FACEBOOK & PHÂN CÔNG NHÂN VIÊN (ADMIN ONLY)
// =============================================================================

export const ChannelAssignmentDtoSchema = z.object({
  userId: Id,
  name: z.string(),
  email: z.string(),
  canPublish: z.boolean(),
  assignedAt: z.string(),
});
export type ChannelAssignmentDto = z.infer<typeof ChannelAssignmentDtoSchema>;

export const ContentChannelDtoSchema = z.object({
  id: Id,
  departmentId: Id,
  departmentName: z.string(),
  platform: ChannelPlatformSchema,
  externalChannelId: z.string(),
  name: z.string(),
  handle: z.string().nullable(),
  niche: z.string(),
  isActive: z.boolean(),
  hasCredentials: z.boolean(),
  assignedEmployees: z.array(ChannelAssignmentDtoSchema),
  createdAt: z.string(),
});
export type ContentChannelDto = z.infer<typeof ContentChannelDtoSchema>;

export const AdminListChannelsInputSchema = z
  .object({
    departmentId: Id.optional(),
    platform: ChannelPlatformSchema.optional(),
    isActive: z.boolean().optional(),
  })
  .optional();
export type AdminListChannelsInput = z.infer<typeof AdminListChannelsInputSchema>;

export const AdminCreateChannelInputSchema = z.object({
  departmentId: Id,
  platform: ChannelPlatformSchema.default("youtube"),
  externalChannelId: z.string().trim().min(1).max(160),
  name: z.string().trim().min(1).max(160),
  handle: z.string().trim().max(100).nullable().optional(),
  niche: z.string().trim().min(1).max(120),
  /** ID bản ghi trong bảng `secrets` đã mã hóa (chỉ Admin quản lý). */
  credentialSecretId: Id.nullable().optional(),
});
export type AdminCreateChannelInput = z.infer<typeof AdminCreateChannelInputSchema>;

export const AdminUpdateChannelInputSchema = z.object({
  channelId: Id,
  departmentId: Id.optional(),
  name: z.string().trim().min(1).max(160).optional(),
  handle: z.string().trim().max(100).nullable().optional(),
  niche: z.string().trim().min(1).max(120).optional(),
  isActive: z.boolean().optional(),
  credentialSecretId: Id.nullable().optional(),
});
export type AdminUpdateChannelInput = z.infer<typeof AdminUpdateChannelInputSchema>;

export const AdminDeleteChannelInputSchema = z.object({
  channelId: Id,
});
export type AdminDeleteChannelInput = z.infer<typeof AdminDeleteChannelInputSchema>;

export const AdminAssignChannelEmployeesInputSchema = z.object({
  channelId: Id,
  assignments: z
    .array(
      z.object({
        userId: Id,
        canPublish: z.boolean().default(false),
      }),
    )
    .max(100),
});
export type AdminAssignChannelEmployeesInput = z.infer<
  typeof AdminAssignChannelEmployeesInputSchema
>;

/** DTO Kênh sạch dành cho Employee Client (không bao giờ lộ `credentialSecretId`). */
export const EmployeeAssignedChannelSchema = z.object({
  id: Id,
  departmentId: Id,
  platform: ChannelPlatformSchema,
  externalChannelId: z.string(),
  name: z.string(),
  handle: z.string().nullable(),
  niche: z.string(),
  canPublish: z.boolean(),
});
export type EmployeeAssignedChannel = z.infer<typeof EmployeeAssignedChannelSchema>;

// =============================================================================
// 3. TELEMETRY & BÁO CÁO SẢN XUẤT VIDEO
// =============================================================================

export const VideoProductionLogDtoSchema = z.object({
  id: Id,
  departmentId: Id,
  userId: Id,
  channelId: Id.nullable(),
  channelName: z.string().nullable(),
  channelPlatform: ChannelPlatformSchema.nullable(),
  botId: Id.nullable(),
  runId: Id.nullable(),
  clientEventId: z.string().nullable(),
  title: z.string(),
  category: z.string(),
  videoDurationSeconds: z.number().int().nonnegative().nullable(),
  status: VideoProductionStatusSchema,
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  workDurationSeconds: z.number().int().nonnegative().nullable(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  externalVideoUrl: z.string().nullable(),
  syncedFromOffline: z.boolean(),
  createdAt: z.string(),
});
export type VideoProductionLogDto = z.infer<typeof VideoProductionLogDtoSchema>;

export const AdminTelemetryOverviewOutputSchema = z.object({
  serverTime: z.string(),
  dateUtc: z.string(),
  totalEmployees: z.number().int().nonnegative(),
  onlineEmployees: z.number().int().nonnegative(),
  offlineEmployees: z.number().int().nonnegative(),
  totalVideosToday: z.number().int().nonnegative(),
  completedVideosToday: z.number().int().nonnegative(),
  inProgressVideosToday: z.number().int().nonnegative(),
  failedVideosToday: z.number().int().nonnegative(),
  totalTokensToday: z.number().int().nonnegative(),
  totalCostUsdToday: z.number().nonnegative(),
  unresolvedErrorsToday: z.number().int().nonnegative(),
  byDepartment: z.array(
    z.object({
      departmentId: Id,
      departmentName: z.string(),
      kind: z.string(),
      videosToday: z.number().int().nonnegative(),
      completedVideosToday: z.number().int().nonnegative(),
      costUsdToday: z.number().nonnegative(),
    }),
  ),
});
export type AdminTelemetryOverviewOutput = z.infer<typeof AdminTelemetryOverviewOutputSchema>;

export const AdminTelemetryEmployeeDetailInputSchema = z.object({
  userId: Id,
  /** Ngày UTC dạng `YYYY-MM-DD`; bỏ trống mặc định lấy ngày hôm nay. */
  dateUtc: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "dateUtc phải theo định dạng YYYY-MM-DD")
    .optional(),
});
export type AdminTelemetryEmployeeDetailInput = z.infer<
  typeof AdminTelemetryEmployeeDetailInputSchema
>;

export const AdminTelemetryEmployeeDetailOutputSchema = z.object({
  userId: Id,
  name: z.string(),
  email: z.string(),
  presence: PresenceStatusSchema,
  lastHeartbeatAt: z.string().nullable(),
  licenseStatus: LicenseStatusSchema,
  expiresAt: z.string().nullable(),
  dateUtc: z.string(),
  workerReleaseRevision: z.string().nullable().optional(),
  workers: z
    .array(
      z.object({
        deviceId: Id,
        name: z.string(),
        platform: z.string(),
        connected: z.boolean(),
        lastSeenAt: z.string().nullable(),
        revision: z.string(),
        ready: z.boolean(),
        voiceReady: z.boolean(),
      }),
    )
    .optional(),
  devices: z.array(
    z.object({
      deviceId: Id,
      name: z.string(),
      platform: z.string(),
      connected: z.boolean(),
      lastSeenAt: z.string().nullable(),
    }),
  ),
  summary: z.object({
    totalVideosToday: z.number().int().nonnegative(),
    completedVideosToday: z.number().int().nonnegative(),
    inProgressVideosToday: z.number().int().nonnegative(),
    avgWorkDurationSeconds: z.number().int().nonnegative().nullable(),
    totalTokensToday: z.number().int().nonnegative(),
    totalCostUsdToday: z.number().nonnegative(),
    costPerVideoUsd: z.number().nonnegative().nullable(),
  }),
  byCategory: z.array(
    z.object({
      category: z.string(),
      count: z.number().int().nonnegative(),
    }),
  ),
  byChannel: z.array(
    z.object({
      channelId: Id.nullable(),
      channelName: z.string(),
      platform: ChannelPlatformSchema.nullable(),
      count: z.number().int().nonnegative(),
    }),
  ),
  videos: z.array(VideoProductionLogDtoSchema),
});
export type AdminTelemetryEmployeeDetailOutput = z.infer<
  typeof AdminTelemetryEmployeeDetailOutputSchema
>;

export const EmployeeVideoStartInputSchema = z.object({
  departmentId: Id.optional(),
  channelId: Id.optional(),
  botId: Id.optional(),
  runId: Id.optional(),
  title: z.string().trim().min(1).max(240),
  category: z.string().trim().min(1).max(120),
  /** Khóa chống trùng lặp tùy chọn nếu Client retry request khi mạng chập chờn. */
  clientEventId: z.string().trim().min(1).max(128).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type EmployeeVideoStartInput = z.infer<typeof EmployeeVideoStartInputSchema>;

export const EmployeeVideoCompleteInputSchema = z.object({
  videoLogId: Id,
  status: z.enum(["completed", "waiting_review", "published", "failed"]).default("completed"),
  title: z.string().trim().min(1).max(240).optional(),
  channelId: Id.nullable().optional(),
  /** Nếu cung cấp `runId`, backend ưu tiên gom chính xác token từ `usage_records` của run đó. */
  runId: Id.optional(),
  videoDurationSeconds: z.number().int().nonnegative().max(86_400).optional(),
  externalVideoUrl: z.string().trim().url().max(500).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type EmployeeVideoCompleteInput = z.infer<typeof EmployeeVideoCompleteInputSchema>;

// =============================================================================
// 4. ĐỒNG BỘ TELEMETRY OFFLINE TỪ LOCALSTORAGE (`employee.telemetry.syncOffline`)
// =============================================================================

export const OfflineVideoLogEventSchema = z.object({
  kind: z.literal("video_log"),
  /** Bắt buộc có `clientEventId` (UUID từ LocalStorage) để DB chống trùng bằng UNIQUE(userId, clientEventId). */
  clientEventId: z.string().trim().min(1).max(128),
  departmentId: Id.optional(),
  channelId: Id.nullable().optional(),
  botId: Id.nullable().optional(),
  runId: Id.nullable().optional(),
  title: z.string().trim().min(1).max(240),
  category: z.string().trim().min(1).max(120),
  status: VideoProductionStatusSchema.default("completed"),
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime().nullable().optional(),
  videoDurationSeconds: z.number().int().nonnegative().max(86_400).nullable().optional(),
  workDurationSeconds: z.number().int().nonnegative().max(604_800).nullable().optional(),
  externalVideoUrl: z.string().trim().url().max(500).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type OfflineVideoLogEvent = z.infer<typeof OfflineVideoLogEventSchema>;

export const OfflineErrorLogEventSchema = z.object({
  kind: z.literal("error_log"),
  /** Bắt buộc có `clientEventId` để chống trùng khi đẩy lại log lỗi mạng/crash từ LocalStorage. */
  clientEventId: z.string().trim().min(1).max(128),
  departmentId: Id.nullable().optional(),
  botId: Id.nullable().optional(),
  runId: Id.nullable().optional(),
  severity: ErrorSeveritySchema.default("error"),
  errorCode: z.string().trim().min(1).max(100),
  message: z.string().trim().min(1).max(1000),
  details: z.record(z.string(), z.unknown()).optional(),
  occurredAt: z.string().datetime().optional(),
});
export type OfflineErrorLogEvent = z.infer<typeof OfflineErrorLogEventSchema>;

export const EmployeeSyncOfflineInputSchema = z.object({
  events: z
    .array(z.discriminatedUnion("kind", [OfflineVideoLogEventSchema, OfflineErrorLogEventSchema]))
    .min(1)
    .max(200),
});
export type EmployeeSyncOfflineInput = z.infer<typeof EmployeeSyncOfflineInputSchema>;

export const EmployeeSyncOfflineOutputSchema = z.object({
  ok: z.literal(true),
  received: z.number().int().nonnegative(),
  insertedVideoLogs: z.number().int().nonnegative(),
  skippedDuplicateVideoLogs: z.number().int().nonnegative(),
  insertedErrorLogs: z.number().int().nonnegative(),
  skippedDuplicateErrorLogs: z.number().int().nonnegative(),
  serverTime: z.string(),
});
export type EmployeeSyncOfflineOutput = z.infer<typeof EmployeeSyncOfflineOutputSchema>;

// =============================================================================
// 5. RECONCILED ENTERPRISE WORKSPACE CONTRACTS (`enterprise.*`)
// =============================================================================

export const EnterpriseDepartmentBotGrantDtoSchema = z.object({
  id: Id,
  departmentId: Id.optional(),
  botId: Id,
  botName: z.string().optional(),
  topicLabel: z.string().nullable(),
  hideSystemPrompt: z.boolean(),
  allowAutomation: z.boolean(),
  enabled: z.boolean(),
});
export type EnterpriseDepartmentBotGrantDto = z.infer<typeof EnterpriseDepartmentBotGrantDtoSchema>;

export const EnterpriseDepartmentDtoSchema = z.object({
  id: Id,
  organizationId: Id,
  spaceId: Id.nullable(),
  name: z.string(),
  kind: DepartmentKindSchema,
  description: z.string().nullable(),
  maxBots: z.number().int().positive(),
  monthlyBudgetMicros: z.number().int().nonnegative().nullable(),
  isActive: z.boolean(),
  memberCount: z.number().int().nonnegative(),
  channelCount: z.number().int().nonnegative(),
  botGrants: z.array(EnterpriseDepartmentBotGrantDtoSchema),
  createdAt: z.string(),
});
export type EnterpriseDepartmentDto = z.infer<typeof EnterpriseDepartmentDtoSchema>;

export const EnterpriseListDepartmentsInputSchema = z
  .object({
    includeInactive: z.boolean().optional(),
  })
  .optional();
export type EnterpriseListDepartmentsInput = z.infer<typeof EnterpriseListDepartmentsInputSchema>;

export const EnterpriseCreateDepartmentInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  kind: DepartmentKindSchema.default("youtube"),
  description: z.string().trim().max(500).nullable().optional(),
  spaceId: Id.nullable().optional(),
  maxBots: z.number().int().min(1).max(20).default(4),
  monthlyBudgetMicros: z.number().int().nonnegative().nullable().optional(),
  isActive: z.boolean().optional(),
});
export type EnterpriseCreateDepartmentInput = z.infer<typeof EnterpriseCreateDepartmentInputSchema>;

export const EnterpriseUpdateDepartmentInputSchema = z.object({
  departmentId: Id,
  name: z.string().trim().min(1).max(120).optional(),
  kind: DepartmentKindSchema.optional(),
  description: z.string().trim().max(500).nullable().optional(),
  spaceId: Id.nullable().optional(),
  maxBots: z.number().int().min(1).max(20).optional(),
  monthlyBudgetMicros: z.number().int().nonnegative().nullable().optional(),
  isActive: z.boolean().optional(),
});
export type EnterpriseUpdateDepartmentInput = z.infer<typeof EnterpriseUpdateDepartmentInputSchema>;

export const EnterpriseRemoveDepartmentInputSchema = z.object({
  departmentId: Id,
});
export type EnterpriseRemoveDepartmentInput = z.infer<typeof EnterpriseRemoveDepartmentInputSchema>;

export const EnterpriseRemoveDepartmentOutputSchema = z.object({
  ok: z.literal(true),
  departmentId: Id,
});
export type EnterpriseRemoveDepartmentOutput = z.infer<
  typeof EnterpriseRemoveDepartmentOutputSchema
>;

export const EnterpriseSetDepartmentMemberInputSchema = z.object({
  departmentId: Id,
  userId: Id,
  role: EnterpriseRoleSchema.default("employee"),
});
export type EnterpriseSetDepartmentMemberInput = z.infer<
  typeof EnterpriseSetDepartmentMemberInputSchema
>;

export const EnterpriseSetDepartmentMemberOutputSchema = z.object({
  ok: z.literal(true),
  departmentId: Id,
  userId: Id,
  role: EnterpriseRoleSchema,
});
export type EnterpriseSetDepartmentMemberOutput = z.infer<
  typeof EnterpriseSetDepartmentMemberOutputSchema
>;

export const EnterpriseRemoveDepartmentMemberInputSchema = z.object({
  departmentId: Id,
  userId: Id,
});
export type EnterpriseRemoveDepartmentMemberInput = z.infer<
  typeof EnterpriseRemoveDepartmentMemberInputSchema
>;

export const EnterpriseRemoveDepartmentMemberOutputSchema = z.object({
  ok: z.literal(true),
  removed: z.boolean(),
});
export type EnterpriseRemoveDepartmentMemberOutput = z.infer<
  typeof EnterpriseRemoveDepartmentMemberOutputSchema
>;

export const EnterpriseGrantDepartmentBotInputSchema = z.object({
  departmentId: Id,
  botId: Id,
  topicLabel: z.string().trim().min(1).max(120).nullable().optional(),
  hideSystemPrompt: z.boolean().default(true),
  allowAutomation: z.boolean().default(true),
  enabled: z.boolean().default(true),
});
export type EnterpriseGrantDepartmentBotInput = z.infer<
  typeof EnterpriseGrantDepartmentBotInputSchema
>;

export const EnterpriseRevokeDepartmentBotInputSchema = z.object({
  departmentId: Id,
  botId: Id,
});
export type EnterpriseRevokeDepartmentBotInput = z.infer<
  typeof EnterpriseRevokeDepartmentBotInputSchema
>;

export const EnterpriseRevokeDepartmentBotOutputSchema = z.object({
  ok: z.literal(true),
  revoked: z.boolean(),
});
export type EnterpriseRevokeDepartmentBotOutput = z.infer<
  typeof EnterpriseRevokeDepartmentBotOutputSchema
>;

export const EnterpriseChannelAssignmentDtoSchema = z.object({
  id: Id.optional(),
  userId: Id,
  name: z.string().optional(),
  email: z.string().optional(),
  canPublish: z.boolean(),
  assignedAt: z.string(),
});
export type EnterpriseChannelAssignmentDto = z.infer<typeof EnterpriseChannelAssignmentDtoSchema>;

export const EnterpriseChannelDtoSchema = z.object({
  id: Id,
  organizationId: Id,
  departmentId: Id.nullable(),
  departmentName: z.string().optional(),
  platform: ChannelPlatformSchema,
  externalChannelId: z.string().nullable(),
  name: z.string(),
  handle: z.string().nullable(),
  niche: z.string().default(""),
  isActive: z.boolean(),
  hasCredentials: z.boolean().optional(),
  canPublish: z.boolean().optional(),
  assignments: z.array(EnterpriseChannelAssignmentDtoSchema),
  createdAt: z.string(),
});
export type EnterpriseChannelDto = z.infer<typeof EnterpriseChannelDtoSchema>;

export const EnterpriseListChannelsInputSchema = z
  .object({
    departmentId: Id.optional(),
    platform: ChannelPlatformSchema.optional(),
    isActive: z.boolean().optional(),
    includeInactive: z.boolean().optional(),
  })
  .optional();
export type EnterpriseListChannelsInput = z.infer<typeof EnterpriseListChannelsInputSchema>;

export const EnterpriseCreateChannelInputSchema = z.object({
  departmentId: Id.nullable().optional(),
  platform: ChannelPlatformSchema.default("youtube"),
  name: z.string().trim().min(1).max(160),
  externalChannelId: z.string().trim().min(1).max(160).nullable().optional(),
  handle: z.string().trim().max(100).nullable().optional(),
  niche: z.string().trim().max(120).optional(),
  credentialSecretId: Id.nullable().optional(),
  isActive: z.boolean().optional(),
});
export type EnterpriseCreateChannelInput = z.infer<typeof EnterpriseCreateChannelInputSchema>;

export const EnterpriseUpdateChannelInputSchema = z.object({
  channelId: Id,
  departmentId: Id.nullable().optional(),
  platform: ChannelPlatformSchema.optional(),
  name: z.string().trim().min(1).max(160).optional(),
  externalChannelId: z.string().trim().min(1).max(160).nullable().optional(),
  handle: z.string().trim().max(100).nullable().optional(),
  niche: z.string().trim().max(120).optional(),
  isActive: z.boolean().optional(),
  credentialSecretId: Id.nullable().optional(),
});
export type EnterpriseUpdateChannelInput = z.infer<typeof EnterpriseUpdateChannelInputSchema>;

export const EnterpriseAssignChannelEmployeeInputSchema = z.object({
  channelId: Id,
  userId: Id,
  canPublish: z.boolean().default(false),
});
export type EnterpriseAssignChannelEmployeeInput = z.infer<
  typeof EnterpriseAssignChannelEmployeeInputSchema
>;

export const EnterpriseAssignChannelEmployeeOutputSchema = z.object({
  ok: z.literal(true),
  channelId: Id,
  userId: Id,
  canPublish: z.boolean(),
});
export type EnterpriseAssignChannelEmployeeOutput = z.infer<
  typeof EnterpriseAssignChannelEmployeeOutputSchema
>;

export const EnterpriseUnassignChannelEmployeeInputSchema = z.object({
  channelId: Id,
  userId: Id,
});
export type EnterpriseUnassignChannelEmployeeInput = z.infer<
  typeof EnterpriseUnassignChannelEmployeeInputSchema
>;

export const EnterpriseUnassignChannelEmployeeOutputSchema = z.object({
  ok: z.literal(true),
  unassigned: z.boolean(),
});
export type EnterpriseUnassignChannelEmployeeOutput = z.infer<
  typeof EnterpriseUnassignChannelEmployeeOutputSchema
>;

export const EnterpriseVideoLogDtoSchema = z.object({
  id: Id,
  organizationId: Id,
  spaceId: Id.nullable(),
  departmentId: Id.nullable(),
  channelId: Id.nullable(),
  userId: Id,
  botId: Id.nullable(),
  runId: Id.nullable(),
  usageRecordId: Id.nullable(),
  clientEventId: z.string().nullable(),
  title: z.string(),
  genre: z.string(),
  durationSeconds: z.number().int().nonnegative(),
  status: VideoStatusSchema,
  tokensUsed: z.number().int().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
  metadata: z.record(z.string(), z.unknown()),
  startedAt: z.string().nullable(),
  completedAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type EnterpriseVideoLogDto = z.infer<typeof EnterpriseVideoLogDtoSchema>;

export const EnterpriseReportVideoInputSchema = z.object({
  spaceId: Id.nullable().optional(),
  departmentId: Id.nullable().optional(),
  channelId: Id.nullable().optional(),
  botId: Id.nullable().optional(),
  runId: Id.nullable().optional(),
  usageRecordId: Id.nullable().optional(),
  clientEventId: z.string().trim().min(1).max(128).nullable().optional(),
  title: z.string().trim().min(1).max(240),
  genre: z.string().trim().min(1).max(120),
  durationSeconds: z.number().int().min(1).max(86_400),
  status: VideoStatusSchema.default("completed"),
  tokensUsed: z.number().int().nonnegative().max(1_000_000_000).optional(),
  estimatedCostUsd: z.number().nonnegative().max(1_000_000).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  startedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  completedAt: z.iso.datetime({ offset: true }).optional(),
});
export type EnterpriseReportVideoInput = z.infer<typeof EnterpriseReportVideoInputSchema>;

export const EnterpriseUpdateVideoStatusInputSchema = z.object({
  videoLogId: Id,
  status: VideoStatusSchema,
});
export type EnterpriseUpdateVideoStatusInput = z.infer<
  typeof EnterpriseUpdateVideoStatusInputSchema
>;

export const BatchVideoSyncItemSchema = z.object({
  spaceId: Id.nullable().optional(),
  departmentId: Id.nullable().optional(),
  channelId: Id.nullable().optional(),
  botId: Id.nullable().optional(),
  runId: Id.nullable().optional(),
  usageRecordId: Id.nullable().optional(),
  clientEventId: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(240),
  genre: z.string().trim().min(1).max(120),
  durationSeconds: z.number().int().min(1).max(86_400),
  status: VideoStatusSchema.default("completed"),
  tokensUsed: z.number().int().nonnegative().max(1_000_000_000).optional(),
  estimatedCostUsd: z.number().nonnegative().max(1_000_000).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  startedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  completedAt: z.iso.datetime({ offset: true }).optional(),
});
export type BatchVideoSyncItem = z.infer<typeof BatchVideoSyncItemSchema>;

export const BatchErrorSyncItemSchema = z.object({
  clientEventId: z.string().trim().min(1).max(128),
  source: ErrorSourceSchema,
  severity: ErrorSeveritySchema.default("error"),
  code: z.string().trim().max(100).nullable().optional(),
  message: z.string().trim().min(1).max(4_000),
  contextJson: z.record(z.string(), z.unknown()).optional(),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
});
export type BatchErrorSyncItem = z.infer<typeof BatchErrorSyncItemSchema>;

export const EnterpriseSyncOfflineBatchInputSchema = z
  .object({
    departmentId: Id.nullable().optional(),
    channelId: Id.nullable().optional(),
    videos: z.array(BatchVideoSyncItemSchema).max(100).default([]),
    errors: z.array(BatchErrorSyncItemSchema).max(100).default([]),
  })
  .refine(
    (v) => v.videos.length + v.errors.length >= 1 && v.videos.length + v.errors.length <= 150,
    "Offline sync batch must contain between 1 and 150 total items.",
  );
export type EnterpriseSyncOfflineBatchInput = z.infer<typeof EnterpriseSyncOfflineBatchInputSchema>;

export const EnterpriseSyncOfflineBatchOutputSchema = z.object({
  ok: z.literal(true),
  acceptedIds: z.array(z.string()),
  duplicateIds: z.array(z.string()),
  insertedVideoLogs: z.number().int().nonnegative(),
  skippedDuplicateVideoLogs: z.number().int().nonnegative(),
  insertedErrorLogs: z.number().int().nonnegative(),
  skippedDuplicateErrorLogs: z.number().int().nonnegative(),
  serverTime: z.string(),
});
export type EnterpriseSyncOfflineBatchOutput = z.infer<
  typeof EnterpriseSyncOfflineBatchOutputSchema
>;

export const EnterpriseTelemetrySummaryInputSchema = z
  .object({
    dateUtc: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "dateUtc must be YYYY-MM-DD")
      .optional(),
  })
  .optional();
export type EnterpriseTelemetrySummaryInput = z.infer<typeof EnterpriseTelemetrySummaryInputSchema>;

export const EnterpriseTelemetrySummaryOutputSchema = z.object({
  serverTime: z.string(),
  dateUtc: z.string(),
  totalVideos: z.number().int().nonnegative(),
  videosToday: z.number().int().nonnegative(),
  totalVideosToday: z.number().int().nonnegative(),
  completedVideosToday: z.number().int().nonnegative(),
  avgDurationSeconds: z.number().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  totalTokensToday: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  totalCostUsdToday: z.number().nonnegative(),
  onlineEmployees: z.number().int().nonnegative(),
  offlineEmployees: z.number().int().nonnegative(),
  unresolvedErrorsToday: z.number().int().nonnegative(),
  byGenre: z.array(
    z.object({
      genre: z.string(),
      count: z.number().int().nonnegative(),
      tokensUsed: z.number().int().nonnegative(),
      estimatedCostUsd: z.number().nonnegative(),
    }),
  ),
  byChannel: z.array(
    z.object({
      channelId: Id.nullable(),
      channelName: z.string().nullable(),
      count: z.number().int().nonnegative(),
      tokensUsed: z.number().int().nonnegative(),
      estimatedCostUsd: z.number().nonnegative(),
    }),
  ),
  byStatus: z.array(
    z.object({
      status: VideoStatusSchema,
      count: z.number().int().nonnegative(),
    }),
  ),
});
export type EnterpriseTelemetrySummaryOutput = z.infer<
  typeof EnterpriseTelemetrySummaryOutputSchema
>;

export const EnterpriseListVideosInputSchema = z
  .object({
    userId: Id.optional(),
    departmentId: Id.optional(),
    channelId: Id.optional(),
    status: VideoStatusSchema.optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    limit: z.number().int().min(1).max(500).optional(),
    offset: z.number().int().min(0).optional(),
  })
  .optional();
export type EnterpriseListVideosInput = z.infer<typeof EnterpriseListVideosInputSchema>;

export const SystemErrorLogDtoSchema = z.object({
  id: Id,
  organizationId: Id.nullable(),
  userId: Id.nullable(),
  clientEventId: z.string().nullable(),
  source: ErrorSourceSchema,
  severity: ErrorSeveritySchema,
  code: z.string().nullable(),
  message: z.string(),
  contextJson: z.record(z.string(), z.unknown()),
  occurredAt: z.string(),
  resolvedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type SystemErrorLogDto = z.infer<typeof SystemErrorLogDtoSchema>;

export const EnterpriseListErrorsInputSchema = z
  .object({
    userId: Id.optional(),
    source: ErrorSourceSchema.optional(),
    severity: ErrorSeveritySchema.optional(),
    unresolvedOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(500).optional(),
    offset: z.number().int().min(0).optional(),
  })
  .optional();
export type EnterpriseListErrorsInput = z.infer<typeof EnterpriseListErrorsInputSchema>;

export const EnterpriseReportErrorInputSchema = z.object({
  clientEventId: z.string().trim().min(1).max(128).nullable().optional(),
  source: ErrorSourceSchema,
  severity: ErrorSeveritySchema.default("error"),
  code: z.string().trim().max(100).nullable().optional(),
  message: z.string().trim().min(1).max(4_000),
  contextJson: z.record(z.string(), z.unknown()).optional(),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
});
export type EnterpriseReportErrorInput = z.infer<typeof EnterpriseReportErrorInputSchema>;
