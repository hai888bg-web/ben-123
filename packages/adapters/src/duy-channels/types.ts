import { ClientError } from "@rakazo/core";

export const DUY_TIMEZONE = "Asia/Ho_Chi_Minh";
export const VN_UTC_OFFSET_MS = 7 * 3600_000;
export const DEFAULT_MINIMUM_LEAD_MINUTES = 300;
export const RELEASE_GRACE_MS = 15 * 60_000;
export const MAX_TRANSIENT_RETRIES = 5;
export const TRANSIENT_RETRY_DELAY_MS = 30_000;

export const YOUTUBE_CATEGORIES: ReadonlyArray<{ id: string; label: string }> = [
  { id: "22", label: "Mọi người & Blog (22)" },
  { id: "24", label: "Giải trí (24)" },
  { id: "25", label: "Tin tức & Chính trị (25)" },
  { id: "27", label: "Giáo dục (27)" },
  { id: "28", label: "Khoa học & Công nghệ (28)" },
  { id: "1", label: "Phim & Hoạt hình (1)" },
  { id: "20", label: "Trò chơi (20)" },
  { id: "10", label: "Âm nhạc (10)" },
];

export const YOUTUBE_REQUIRED_UPLOAD_SCOPE = "https://www.googleapis.com/auth/youtube.upload";
export const YOUTUBE_READ_SCOPES: readonly string[] = [
  "https://www.googleapis.com/auth/youtube.readonly",
  "https://www.googleapis.com/auth/youtube.force-ssl",
];
export const YOUTUBE_ALL_SCOPES: readonly string[] = [
  YOUTUBE_REQUIRED_UPLOAD_SCOPE,
  "https://www.googleapis.com/auth/youtube.readonly",
  "https://www.googleapis.com/auth/youtube.force-ssl",
];

export type OAuthClientType = "web" | "installed";

export type OAuthClientConfig = {
  clientType: OAuthClientType;
  clientId: string;
  clientSecret: string;
  authUri: string;
  tokenUri: string;
  redirectUris: string[];
  fingerprint: string;
  updatedAt: string;
};

export type PublicOAuthClientStatus = {
  configured: boolean;
  clientType: OAuthClientType | null;
  clientIdPreview: string | null;
  redirectUris: string[];
  updatedAt: string | null;
};

export type ChannelConnectionStatus = "pending" | "connected";

export type ChannelProfile = {
  id: string;
  alias: string;
  status: ChannelConnectionStatus;
  enabled: boolean;
  privacy: "unlisted";
  dailyLimit: number;
  releaseTimes: string[];
  timezone: typeof DUY_TIMEZONE;
  madeForKids: boolean;
  audienceConfirmed: boolean;
  categoryId: string;
  minimumLeadMinutes: number;
  configRevision: number;
  youtubeChannelId: string | null;
  youtubeChannelTitle: string | null;
  verifiedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ChannelTokenRecord = {
  channelId: string;
  accessToken: string;
  refreshToken: string | null;
  expiryDate: number | null;
  scope: string;
  tokenType: string;
  oauthFingerprint: string;
  updatedAt: string;
};

export type OAuthPendingFlow = {
  state: string;
  userId: string;
  channelId: string;
  redirectUri: string;
  codeVerifier: string;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "completed" | "failed";
  error?: string;
  youtubeChannelId?: string;
  youtubeChannelTitle?: string;
};

export type ReleaseStatus = "WAITING" | "PUBLISHED" | "MISSED" | "BLOCKED";

export type ReleaseQueueItem = {
  id: string;
  handoffId: string;
  idempotencyKey: string;
  channelId: string;
  youtubeChannelId: string;
  videoId: string;
  videoUrl: string;
  title: string;
  description: string;
  tags: string[];
  categoryId: string;
  madeForKids: boolean;
  videoPath: string;
  thumbnailPath: string | null;
  slotId: string;
  slotDateVn: string;
  slotTimeVn: string;
  slotAt: string;
  status: ReleaseStatus;
  attemptCount: number;
  nextRetryAt: string | null;
  uploadedAt: string;
  publishedAt: string | null;
  actualAt: string | null;
  reason: string | null;
  detail: string | null;
  configRevision: number;
  updatedAt: string;
};

export type UploadJobStatus =
  | "READY_FOR_PUBLISH"
  | "UPLOADING"
  | "RETRY_WAIT"
  | "UPLOADED_UNLISTED"
  | "BLOCKED"
  | "AMBIGUOUS_UPLOAD_STOP"
  | "DUPLICATE_VIDEO_STOP"
  | "MISSED";

export type UploadJobRecord = {
  handoffId: string;
  idempotencyKey: string;
  channelId: string;
  slotId: string;
  slotAt: string;
  title: string;
  videoPath: string;
  thumbnailPath: string | null;
  status: UploadJobStatus;
  attemptCount: number;
  nextRetryAt: string | null;
  videoId: string | null;
  videoUrl: string | null;
  reason: string | null;
  detail: string | null;
  updatedAt: string;
};

export type ProductionPlanSlot = {
  slotId: string;
  channelId: string;
  alias: string;
  youtubeChannelId: string;
  youtubeChannelTitle: string | null;
  slotDateVn: string;
  slotTimeVn: string;
  scheduledAt: string;
  uploadCompleteBy: string;
  eligible: boolean;
  status: "OPEN" | "UPLOADED_UNLISTED" | "PUBLISHED" | "MISSED" | "BLOCKED" | "TOO_LATE";
  videoId: string | null;
  videoUrl: string | null;
  reason: string | null;
};

export type ProductionPlan = {
  date: string;
  timezone: typeof DUY_TIMEZONE;
  generatedAt: string;
  totalChannels: number;
  enabledChannels: number;
  totalVideosPerDay: number;
  slots: ProductionPlanSlot[];
};

export type RemovalBlocker = {
  blocked: boolean;
  reasons: string[];
  waitingCount: number;
  uploadingCount: number;
};

export class DuyChannelError extends ClientError {
  constructor(
    kind: "BAD_REQUEST" | "NOT_FOUND" | "CONFLICT" | "FORBIDDEN" | "TOO_MANY_REQUESTS",
    code: string,
    message: string,
  ) {
    super(kind, message, code);
    this.name = "DuyChannelError";
  }
}
