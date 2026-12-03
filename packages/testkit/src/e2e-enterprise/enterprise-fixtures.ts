/**
 * Deterministic opaque-box fixtures and canary secrets for the Enterprise Multi-tenant E2E suites.
 * All fixture builders use synthetic placeholder data (zero real secrets or production domains).
 */

export const CANARY_SYS_PROMPT = "CANARY_SYS_PROMPT_991__DO_NOT_LEAK_SYSTEM_INSTRUCTIONS";
export const CANARY_SYS_PROMPT_HISTORY = "CANARY_SYS_PROMPT_HISTORY_990__OLD_REVISION";
export const CANARY_SKILL_MD = "CANARY_SKILL_MD_882__PROPRIETARY_YOUTUBE_SKILL";
export const CANARY_PLAYBOOK = "CANARY_PLAYBOOK_773__SECRET_RECORDED_PLAYBOOK";
export const CANARY_SECRET_KEY = "CANARY_SECRET_KEY_664__OPENAI_VENDOR_TOKEN";
export const CANARY_INTERNAL_MCP_URL = "http://mcp-server:3200/mcp";
export const CANARY_PRIVATE_MCP_TOKEN = "CANARY_PRIVATE_MCP_TOKEN_555__INTERNAL_ONLY";

export const CANARY_SECRETS = [
  CANARY_SYS_PROMPT,
  CANARY_SYS_PROMPT_HISTORY,
  CANARY_SKILL_MD,
  CANARY_PLAYBOOK,
  CANARY_SECRET_KEY,
  CANARY_INTERNAL_MCP_URL,
  CANARY_PRIVATE_MCP_TOKEN,
] as const;

export const DEFAULT_FIXTURE_NOW = new Date("2027-01-10T09:00:00.000Z");

export const ENTERPRISE_ENUMS = {
  systemRoles: ["super_admin", "dept_manager", "employee", "reviewer"] as const,
  departmentKinds: ["youtube", "facebook", "tiktok", "general"] as const,
  licenseStatuses: ["active", "suspended", "expired", "revoked"] as const,
  channelPlatforms: ["youtube", "facebook", "tiktok"] as const,
  videoStatuses: ["in_progress", "waiting_review", "completed", "published", "failed"] as const,
  errorSources: [
    "employee_client",
    "api_gateway",
    "mcp_server",
    "bot_worker",
    "video_pipeline",
  ] as const,
  errorSeverities: ["warn", "error", "critical"] as const,
} as const;

export const INVALID_ENUM_LITERALS = {
  systemRoles: ["owner_god", "admin", "ADMIN_ROOT", "UNKNOWN", ""] as const,
  departmentKinds: ["instagram", "YOUTUBE_PRO", "podcast", ""] as const,
  licenseStatuses: ["trial", "UNLIMITED", "disabled", ""] as const,
  channelPlatforms: ["vimeo", "VIMEO", "twitch", ""] as const,
  videoStatuses: ["archived", "deleted", "DONE", ""] as const,
  errorSources: ["browser", "desktop_unknown", "CLIENT", ""] as const,
  errorSeverities: ["fatal", "debug", "CRITICAL", ""] as const,
} as const;

export type SystemRoleLiteral = (typeof ENTERPRISE_ENUMS.systemRoles)[number];
export type DepartmentKindLiteral = (typeof ENTERPRISE_ENUMS.departmentKinds)[number];
export type LicenseStatusLiteral = (typeof ENTERPRISE_ENUMS.licenseStatuses)[number];
export type ChannelPlatformLiteral = (typeof ENTERPRISE_ENUMS.channelPlatforms)[number];
export type VideoStatusLiteral = (typeof ENTERPRISE_ENUMS.videoStatuses)[number];
export type ErrorSourceLiteral = (typeof ENTERPRISE_ENUMS.errorSources)[number];
export type ErrorSeverityLiteral = (typeof ENTERPRISE_ENUMS.errorSeverities)[number];

export interface DepartmentFixture {
  name: string;
  kind: DepartmentKindLiteral;
  maxBots: number;
  monthlyBudgetMicros: bigint | null;
  isActive: boolean;
}

export function buildDepartmentPayload(
  kind: DepartmentKindLiteral,
  overrides: Partial<DepartmentFixture> = {},
): DepartmentFixture {
  const names: Record<DepartmentKindLiteral, string> = {
    youtube: "Phong YouTube Studio",
    facebook: "Phong Facebook Reels",
    tiktok: "Phong TikTok Short",
    general: "Phong Tong Hop",
  };
  const defaultMaxBots = kind === "youtube" ? 4 : 3;
  return {
    name: names[kind],
    kind,
    maxBots: defaultMaxBots,
    monthlyBudgetMicros: BigInt(50_000_000),
    isActive: true,
    ...overrides,
  };
}

export function buildInvalidDepartmentPayloads() {
  return {
    blankName: { name: "   ", kind: "youtube" as const, maxBots: 4 },
    invalidKind: { name: "Invalid Dept", kind: "instagram", maxBots: 4 },
    zeroMaxBots: { name: "Zero Bots Dept", kind: "youtube" as const, maxBots: 0 },
    negativeMaxBots: { name: "Negative Bots Dept", kind: "youtube" as const, maxBots: -3 },
  };
}

export interface TopicBotFixture {
  name: string;
  title: string;
  description: string;
  topicLabel: string;
  instructions: string;
  instructionHistory: Array<{
    instructions: string;
    savedAt: string;
    savedByUserId: string;
  }>;
}

export function buildTopicBotsFixture(
  kind: DepartmentKindLiteral,
  count: 3 | 4 = 4,
  savedByUserId = "admin-seed-user",
): TopicBotFixture[] {
  const templates: Record<DepartmentKindLiteral, Array<{ name: string; topicLabel: string }>> = {
    youtube: [
      { name: "YouTube Script Bot", topicLabel: "Script" },
      { name: "YouTube SEO Bot", topicLabel: "SEO" },
      { name: "YouTube Thumbnail Bot", topicLabel: "Thumbnail" },
      { name: "YouTube Shorts Bot", topicLabel: "Shorts" },
    ],
    facebook: [
      { name: "Facebook Reels Bot", topicLabel: "Reels" },
      { name: "Facebook Caption Bot", topicLabel: "Caption" },
      { name: "Facebook Community Bot", topicLabel: "Community" },
      { name: "Facebook Ad Copy Bot", topicLabel: "AdCopy" },
    ],
    tiktok: [
      { name: "TikTok Hook Bot", topicLabel: "Hook" },
      { name: "TikTok Trend Bot", topicLabel: "Trend" },
      { name: "TikTok Script Bot", topicLabel: "Script" },
      { name: "TikTok Hashtag Bot", topicLabel: "Hashtag" },
    ],
    general: [
      { name: "General Research Bot", topicLabel: "Research" },
      { name: "General Outline Bot", topicLabel: "Outline" },
      { name: "General Review Bot", topicLabel: "Review" },
      { name: "General Summary Bot", topicLabel: "Summary" },
    ],
  };

  return templates[kind].slice(0, count).map((entry, idx) => ({
    name: entry.name,
    title: entry.topicLabel,
    description: `Dedicated ${kind} assistant for ${entry.topicLabel}`,
    topicLabel: entry.topicLabel,
    instructions: `${CANARY_SYS_PROMPT} [bot=${idx + 1}:${entry.topicLabel}]`,
    instructionHistory: [
      {
        instructions: `${CANARY_SYS_PROMPT_HISTORY} [v1:${entry.topicLabel}]`,
        savedAt: new Date(DEFAULT_FIXTURE_NOW.getTime() - 86_400_000).toISOString(),
        savedByUserId,
      },
      {
        instructions: `${CANARY_SYS_PROMPT} [v2:${entry.topicLabel}]`,
        savedAt: DEFAULT_FIXTURE_NOW.toISOString(),
        savedByUserId,
      },
    ],
  }));
}

export interface EmployeeLicenseFixture {
  systemRole: SystemRoleLiteral;
  status: LicenseStatusLiteral;
  startsAt: Date;
  expiresAt: Date | null;
  maxDevices: number;
  dailyTokenLimit: number | null;
  monthlyTokenLimit: number | null;
  dailyBudgetMicros: bigint | null;
  lastHeartbeatAt: Date | null;
  clientVersion: string | null;
  note: string | null;
}

export function buildEmployeeLicensePayload(
  status: LicenseStatusLiteral,
  overrides: Partial<EmployeeLicenseFixture> & { now?: Date } = {},
): EmployeeLicenseFixture {
  const { now = DEFAULT_FIXTURE_NOW, ...rest } = overrides;
  const dayMs = 86_400_000;
  const expiresByStatus: Record<LicenseStatusLiteral, Date> = {
    active: new Date(now.getTime() + 30 * dayMs),
    suspended: new Date(now.getTime() + 30 * dayMs),
    expired: new Date(now.getTime() - 60_000),
    revoked: new Date(now.getTime() + 30 * dayMs),
  };
  const noteByStatus: Record<LicenseStatusLiteral, string | null> = {
    active: null,
    suspended: "Tam khoa kiem tra thiet bi",
    expired: null,
    revoked: "Nghi viec / thu hoi quyen truy cap",
  };
  return {
    systemRole: "employee",
    status,
    startsAt: new Date(now.getTime() - dayMs),
    expiresAt: expiresByStatus[status],
    maxDevices: 1,
    dailyTokenLimit: 100_000,
    monthlyTokenLimit: 2_000_000,
    dailyBudgetMicros: BigInt(5_000_000),
    lastHeartbeatAt: status === "active" ? now : null,
    clientVersion: "1.0.0",
    note: noteByStatus[status],
    ...rest,
  };
}

export function buildInvalidEmployeeLicensePayloads() {
  return {
    zeroMaxDevices: { status: "active" as const, maxDevices: 0 },
    negativeMaxDevices: { status: "active" as const, maxDevices: -1 },
    invalidStatus: { status: "trial", maxDevices: 1 },
    invalidRole: { systemRole: "owner_god", status: "active", maxDevices: 1 },
  };
}

export interface ContentChannelFixture {
  platform: ChannelPlatformLiteral;
  externalChannelId: string;
  name: string;
  handle: string;
  niche: string;
  isActive: boolean;
}

export function buildContentChannelPayload(
  platform: ChannelPlatformLiteral,
  overrides: Partial<ContentChannelFixture> = {},
): ContentChannelFixture {
  const defaults: Record<ChannelPlatformLiteral, ContentChannelFixture> = {
    youtube: {
      platform: "youtube",
      externalChannelId: "UC_TEST_TECH_DAILY_001",
      name: "Tech Daily VN",
      handle: "@techdailyvn",
      niche: "Tech Review",
      isActive: true,
    },
    facebook: {
      platform: "facebook",
      externalChannelId: "FB_PAGE_AI_STUDIO_001",
      name: "AI Studio Fanpage",
      handle: "@aistudiovn",
      niche: "AI Productivity",
      isActive: true,
    },
    tiktok: {
      platform: "tiktok",
      externalChannelId: "TT_CREATOR_SHORTS_001",
      name: "Shorts News",
      handle: "@shortsnews",
      niche: "Tech Shorts",
      isActive: true,
    },
  };
  return {
    ...defaults[platform],
    ...overrides,
  };
}

export interface VideoProductionLogFixture {
  clientEventId: string;
  title: string;
  genre: string;
  durationSeconds: number;
  status: VideoStatusLiteral;
  tokensUsed: number;
  estimatedCostUsd: number;
  metadata: Record<string, unknown>;
}

export function buildVideoProductionLogPayload(
  overrides: Partial<VideoProductionLogFixture> = {},
): VideoProductionLogFixture {
  return {
    clientEventId: "evt-video-0001",
    title: "Top 10 AI Tools 2027",
    genre: "Tech Review",
    durationSeconds: 620,
    status: "completed",
    tokensUsed: 12_500,
    estimatedCostUsd: 0.045,
    metadata: { resolution: "1080p", locale: "vi-VN", workDurationSeconds: 1800 },
    ...overrides,
  };
}

export function buildInvalidVideoProductionLogPayloads() {
  return {
    blankTitle: buildVideoProductionLogPayload({ title: "   " }),
    zeroDuration: buildVideoProductionLogPayload({ durationSeconds: 0 }),
    negativeDuration: buildVideoProductionLogPayload({ durationSeconds: -60 }),
    negativeTokens: buildVideoProductionLogPayload({ tokensUsed: -1 }),
    extremeTokens: buildVideoProductionLogPayload({ tokensUsed: 1e15 }),
    negativeCost: buildVideoProductionLogPayload({ estimatedCostUsd: -0.01 }),
    invalidStatus: {
      ...buildVideoProductionLogPayload(),
      status: "archived",
    },
  };
}

export interface SystemErrorLogFixture {
  clientEventId: string;
  source: ErrorSourceLiteral;
  severity: ErrorSeverityLiteral;
  code: string;
  message: string;
  contextJson: Record<string, unknown>;
}

export function buildSystemErrorLogPayload(
  overrides: Partial<SystemErrorLogFixture> = {},
): SystemErrorLogFixture {
  return {
    clientEventId: "evt-error-0001",
    source: "employee_client",
    severity: "error",
    code: "NET_TIMEOUT",
    message: "Admin local host unreachable while submitting report",
    contextJson: { endpoint: "/rpc/enterprise/telemetry/reportVideo", retryable: true },
    ...overrides,
  };
}

export function buildInvalidSystemErrorLogPayloads() {
  return {
    invalidSource: { ...buildSystemErrorLogPayload(), source: "browser" },
    invalidSeverity: { ...buildSystemErrorLogPayload(), severity: "fatal" },
    oversizedMessage: buildSystemErrorLogPayload({ message: "E".repeat(20_000) }),
    secretBearingContext: buildSystemErrorLogPayload({
      contextJson: {
        rawHeader: `Authorization: Bearer ${CANARY_SECRET_KEY}`,
        nestedPrompt: CANARY_SYS_PROMPT,
      },
    }),
  };
}

export interface SyncOfflineBatchFixture {
  videos: VideoProductionLogFixture[];
  errors: SystemErrorLogFixture[];
}

export function buildSyncOfflineBatchPayload(
  options: { videoCount?: number; errorCount?: number; prefix?: string } = {},
): SyncOfflineBatchFixture {
  const { videoCount = 2, errorCount = 1, prefix = "offline-batch" } = options;
  const videos = Array.from({ length: videoCount }, (_, index) =>
    buildVideoProductionLogPayload({
      clientEventId: `${prefix}-video-${index + 1}`,
      title: `Offline Video ${index + 1}`,
    }),
  );
  const errors = Array.from({ length: errorCount }, (_, index) =>
    buildSystemErrorLogPayload({
      clientEventId: `${prefix}-error-${index + 1}`,
      message: `Offline buffered error ${index + 1}`,
    }),
  );
  return { videos, errors };
}

export function buildInvalidSyncOfflineBatchPayloads() {
  return {
    missingClientEventId: {
      videos: [{ ...buildVideoProductionLogPayload(), clientEventId: "" }],
      errors: [],
    },
    invalidErrorSource: {
      videos: [],
      errors: [{ ...buildSystemErrorLogPayload(), source: "browser" }],
    },
    oversizedBatch: buildSyncOfflineBatchPayload({ videoCount: 150, errorCount: 10 }),
  };
}
