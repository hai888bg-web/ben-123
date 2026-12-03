-- =============================================================================
-- Migration: 20270106000000_enterprise_youtube_workspace
-- Additive, zero-downtime migration adding multi-tenant enterprise workspace
-- enums, tables, indexes, and PostgreSQL Row-Level Security (RLS) policies:
--   1. Enums: SystemRole, DepartmentKind, LicenseStatus, ChannelPlatform,
--             VideoStatus, ErrorSource, ErrorSeverity
--   2. departments & department_members: Org departments & member role assignments.
--   3. department_bot_grants: Topic bot grants (3-4 bots/dept), keeping prompts server-side.
--   4. employee_licenses: Per-org employee licenses, quotas, expiry, and heartbeat state.
--   5. content_channels & channel_assignments: Managed channels & employee assignments.
--   6. video_production_logs: Telemetry logs + idempotent offline sync via clientEventId.
--   7. system_error_logs: Centralized error logs + idempotent offline sync via clientEventId.
-- All 8 tables enable RLS with app_rls_bypass() and tenant/org isolation policies.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. ENUMS
-- -----------------------------------------------------------------------------
CREATE TYPE "SystemRole" AS ENUM ('SUPER_ADMIN', 'DEPT_MANAGER', 'EMPLOYEE', 'REVIEWER');
CREATE TYPE "DepartmentKind" AS ENUM ('YOUTUBE', 'FACEBOOK', 'TIKTOK', 'GENERAL');
CREATE TYPE "LicenseStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'EXPIRED', 'REVOKED');
CREATE TYPE "ChannelPlatform" AS ENUM ('YOUTUBE', 'FACEBOOK', 'TIKTOK');
CREATE TYPE "VideoStatus" AS ENUM ('IN_PROGRESS', 'WAITING_REVIEW', 'COMPLETED', 'PUBLISHED', 'FAILED');
CREATE TYPE "ErrorSource" AS ENUM ('EMPLOYEE_CLIENT', 'API_GATEWAY', 'MCP_SERVER', 'BOT_WORKER', 'VIDEO_PIPELINE');
CREATE TYPE "ErrorSeverity" AS ENUM ('WARN', 'ERROR', 'CRITICAL');

-- -----------------------------------------------------------------------------
-- 2. DEPARTMENTS
-- -----------------------------------------------------------------------------
CREATE TABLE "departments" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "spaceId" TEXT,
  "name" TEXT NOT NULL,
  "kind" "DepartmentKind" NOT NULL DEFAULT 'YOUTUBE',
  "description" TEXT,
  "maxBots" INTEGER NOT NULL DEFAULT 4,
  "monthlyBudgetMicros" BIGINT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "departments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "departments_maxBots_check" CHECK ("maxBots" > 0),
  CONSTRAINT "departments_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "departments_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "departments_spaceId_key" ON "departments"("spaceId");
CREATE INDEX "departments_organizationId_kind_idx" ON "departments"("organizationId", "kind");
CREATE INDEX "departments_organizationId_isActive_idx" ON "departments"("organizationId", "isActive");

ALTER TABLE "departments" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "departments_system" ON "departments"
  USING ((SELECT app_rls_bypass()));
CREATE POLICY "departments_organization_read" ON "departments" FOR SELECT
  USING (app_organization_item("organizationId"));
CREATE POLICY "departments_organization_manage" ON "departments"
  USING (app_manage_organization_item("organizationId"));

-- -----------------------------------------------------------------------------
-- 3. DEPARTMENT MEMBERS
-- -----------------------------------------------------------------------------
CREATE TABLE "department_members" (
  "id" TEXT NOT NULL,
  "departmentId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "role" "SystemRole" NOT NULL DEFAULT 'EMPLOYEE',
  "assignedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "department_members_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "department_members_departmentId_fkey"
    FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "department_members_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "department_members_departmentId_userId_key"
  ON "department_members"("departmentId", "userId");
CREATE INDEX "department_members_userId_idx" ON "department_members"("userId");

ALTER TABLE "department_members" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "department_members_system" ON "department_members"
  USING ((SELECT app_rls_bypass()));
CREATE POLICY "department_members_organization_read" ON "department_members" FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM "departments" d
      WHERE d."id" = "departmentId" AND app_organization_item(d."organizationId")
    )
  );
CREATE POLICY "department_members_organization_manage" ON "department_members"
  USING (
    EXISTS (
      SELECT 1 FROM "departments" d
      WHERE d."id" = "departmentId" AND app_manage_organization_item(d."organizationId")
    )
  );

-- -----------------------------------------------------------------------------
-- 4. DEPARTMENT BOT GRANTS
-- -----------------------------------------------------------------------------
CREATE TABLE "department_bot_grants" (
  "id" TEXT NOT NULL,
  "departmentId" TEXT NOT NULL,
  "botId" TEXT NOT NULL,
  "topicLabel" TEXT,
  "hideSystemPrompt" BOOLEAN NOT NULL DEFAULT true,
  "allowAutomation" BOOLEAN NOT NULL DEFAULT true,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "grantedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "department_bot_grants_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "department_bot_grants_departmentId_fkey"
    FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "department_bot_grants_botId_fkey"
    FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "department_bot_grants_departmentId_botId_key"
  ON "department_bot_grants"("departmentId", "botId");
CREATE INDEX "department_bot_grants_botId_idx" ON "department_bot_grants"("botId");

ALTER TABLE "department_bot_grants" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "department_bot_grants_system" ON "department_bot_grants"
  USING ((SELECT app_rls_bypass()));
CREATE POLICY "department_bot_grants_organization_read" ON "department_bot_grants" FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM "departments" d
      WHERE d."id" = "departmentId" AND app_organization_item(d."organizationId")
    )
  );
CREATE POLICY "department_bot_grants_organization_manage" ON "department_bot_grants"
  USING (
    EXISTS (
      SELECT 1 FROM "departments" d
      WHERE d."id" = "departmentId" AND app_manage_organization_item(d."organizationId")
    )
  );

-- -----------------------------------------------------------------------------
-- 5. EMPLOYEE LICENSES
-- -----------------------------------------------------------------------------
CREATE TABLE "employee_licenses" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "systemRole" "SystemRole" NOT NULL DEFAULT 'EMPLOYEE',
  "status" "LicenseStatus" NOT NULL DEFAULT 'ACTIVE',
  "startsAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3),
  "maxDevices" INTEGER NOT NULL DEFAULT 2,
  "dailyTokenLimit" INTEGER,
  "monthlyTokenLimit" INTEGER,
  "dailyBudgetMicros" BIGINT,
  "lastHeartbeatAt" TIMESTAMP(3),
  "lastActiveIp" TEXT,
  "clientVersion" TEXT,
  "note" TEXT,
  "issuedByUserId" TEXT,
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "employee_licenses_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "employee_licenses_maxDevices_check" CHECK ("maxDevices" > 0),
  CONSTRAINT "employee_licenses_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "employee_licenses_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "employee_licenses_organizationId_userId_key"
  ON "employee_licenses"("organizationId", "userId");
CREATE INDEX "employee_licenses_userId_idx" ON "employee_licenses"("userId");
CREATE INDEX "employee_licenses_organizationId_status_expiresAt_idx"
  ON "employee_licenses"("organizationId", "status", "expiresAt");
CREATE INDEX "employee_licenses_lastHeartbeatAt_idx" ON "employee_licenses"("lastHeartbeatAt");

ALTER TABLE "employee_licenses" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "employee_licenses_system" ON "employee_licenses"
  USING ((SELECT app_rls_bypass()));
-- Employees can read only their own license within an organization they belong to.
-- Writes stay restricted to organization admins or audited runAsSystem helpers so
-- an employee cannot escalate systemRole, status, or expiresAt via SQL.
CREATE POLICY "employee_licenses_self_read" ON "employee_licenses" FOR SELECT
  USING (
    "userId" = NULLIF(current_setting('app.user_id', true), '')
    AND app_organization_item("organizationId")
  );
CREATE POLICY "employee_licenses_organization_manage" ON "employee_licenses"
  USING (app_manage_organization_item("organizationId"));

-- -----------------------------------------------------------------------------
-- 6. CONTENT CHANNELS & ASSIGNMENTS
-- -----------------------------------------------------------------------------
CREATE TABLE "content_channels" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "departmentId" TEXT,
  "platform" "ChannelPlatform" NOT NULL DEFAULT 'YOUTUBE',
  "name" TEXT NOT NULL,
  "externalChannelId" TEXT,
  "handle" TEXT,
  "niche" TEXT NOT NULL DEFAULT '',
  "credentialSecretId" TEXT,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "content_channels_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "content_channels_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "content_channels_departmentId_fkey"
    FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "content_channels_credentialSecretId_fkey"
    FOREIGN KEY ("credentialSecretId") REFERENCES "secrets"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- Partial unique index prevents null externalChannelId collisions while enforcing uniqueness when set.
CREATE UNIQUE INDEX "content_channels_org_platform_external_id_key"
  ON "content_channels"("organizationId", "platform", "externalChannelId")
  WHERE "externalChannelId" IS NOT NULL;
CREATE INDEX "content_channels_organizationId_platform_idx"
  ON "content_channels"("organizationId", "platform");
CREATE INDEX "content_channels_departmentId_idx" ON "content_channels"("departmentId");
CREATE INDEX "content_channels_credentialSecretId_idx" ON "content_channels"("credentialSecretId");

ALTER TABLE "content_channels" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "content_channels_system" ON "content_channels"
  USING ((SELECT app_rls_bypass()));
CREATE POLICY "content_channels_organization_read" ON "content_channels" FOR SELECT
  USING (app_organization_item("organizationId"));
CREATE POLICY "content_channels_organization_manage" ON "content_channels"
  USING (app_manage_organization_item("organizationId"));

CREATE TABLE "channel_assignments" (
  "id" TEXT NOT NULL,
  "channelId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "canPublish" BOOLEAN NOT NULL DEFAULT false,
  "assignedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "channel_assignments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "channel_assignments_channelId_fkey"
    FOREIGN KEY ("channelId") REFERENCES "content_channels"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "channel_assignments_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "channel_assignments_channelId_userId_key"
  ON "channel_assignments"("channelId", "userId");
CREATE INDEX "channel_assignments_userId_idx" ON "channel_assignments"("userId");

ALTER TABLE "channel_assignments" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "channel_assignments_system" ON "channel_assignments"
  USING ((SELECT app_rls_bypass()));
CREATE POLICY "channel_assignments_organization_read" ON "channel_assignments" FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM "content_channels" c
      WHERE c."id" = "channelId" AND app_organization_item(c."organizationId")
    )
  );
CREATE POLICY "channel_assignments_organization_manage" ON "channel_assignments"
  USING (
    EXISTS (
      SELECT 1 FROM "content_channels" c
      WHERE c."id" = "channelId" AND app_manage_organization_item(c."organizationId")
    )
  );

-- -----------------------------------------------------------------------------
-- 7. VIDEO PRODUCTION LOGS (TELEMETRY + IDEMPOTENT OFFLINE SYNC)
-- -----------------------------------------------------------------------------
CREATE TABLE "video_production_logs" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "spaceId" TEXT,
  "departmentId" TEXT,
  "channelId" TEXT,
  "userId" TEXT NOT NULL,
  "botId" TEXT,
  "runId" TEXT,
  "usageRecordId" TEXT,
  "clientEventId" TEXT,
  "title" TEXT NOT NULL,
  "genre" TEXT NOT NULL,
  "durationSeconds" INTEGER NOT NULL DEFAULT 0,
  "status" "VideoStatus" NOT NULL DEFAULT 'IN_PROGRESS',
  "tokensUsed" INTEGER NOT NULL DEFAULT 0,
  "estimatedCostUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "metadata" JSONB NOT NULL DEFAULT '{}',
  "startedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "video_production_logs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "video_production_logs_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "video_production_logs_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "video_production_logs_departmentId_fkey"
    FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "video_production_logs_channelId_fkey"
    FOREIGN KEY ("channelId") REFERENCES "content_channels"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "video_production_logs_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "video_production_logs_botId_fkey"
    FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "video_production_logs_runId_fkey"
    FOREIGN KEY ("runId") REFERENCES "runs"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "video_production_logs_usageRecordId_fkey"
    FOREIGN KEY ("usageRecordId") REFERENCES "usage_records"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- Standard unique index matches Prisma @@unique; PostgreSQL treats NULLs as distinct.
CREATE UNIQUE INDEX "video_production_logs_organizationId_userId_clientEventId_key"
  ON "video_production_logs"("organizationId", "userId", "clientEventId");
CREATE INDEX "video_production_logs_organizationId_completedAt_idx"
  ON "video_production_logs"("organizationId", "completedAt");
CREATE INDEX "video_production_logs_organizationId_userId_createdAt_idx"
  ON "video_production_logs"("organizationId", "userId", "createdAt");
CREATE INDEX "video_production_logs_organizationId_channelId_createdAt_idx"
  ON "video_production_logs"("organizationId", "channelId", "createdAt");
CREATE INDEX "video_production_logs_departmentId_status_createdAt_idx"
  ON "video_production_logs"("departmentId", "status", "createdAt");
CREATE INDEX "video_production_logs_runId_idx" ON "video_production_logs"("runId");

ALTER TABLE "video_production_logs" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "video_production_logs_system" ON "video_production_logs"
  USING ((SELECT app_rls_bypass()));
CREATE POLICY "video_production_logs_self_read" ON "video_production_logs" FOR SELECT
  USING (
    "userId" = NULLIF(current_setting('app.user_id', true), '')
    AND app_organization_item("organizationId")
  );
CREATE POLICY "video_production_logs_self_insert" ON "video_production_logs" FOR INSERT
  WITH CHECK (
    "userId" = NULLIF(current_setting('app.user_id', true), '')
    AND app_organization_item("organizationId")
  );
CREATE POLICY "video_production_logs_self_update" ON "video_production_logs" FOR UPDATE
  USING (
    "userId" = NULLIF(current_setting('app.user_id', true), '')
    AND app_organization_item("organizationId")
  )
  WITH CHECK (
    "userId" = NULLIF(current_setting('app.user_id', true), '')
    AND app_organization_item("organizationId")
  );
CREATE POLICY "video_production_logs_organization_manage" ON "video_production_logs"
  USING (app_manage_organization_item("organizationId"));

-- -----------------------------------------------------------------------------
-- 8. SYSTEM ERROR LOGS (CENTRALIZED ERROR TELEMETRY + OFFLINE SYNC)
-- -----------------------------------------------------------------------------
CREATE TABLE "system_error_logs" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT,
  "userId" TEXT,
  "clientEventId" TEXT,
  "source" "ErrorSource" NOT NULL,
  "severity" "ErrorSeverity" NOT NULL DEFAULT 'ERROR',
  "code" TEXT,
  "message" TEXT NOT NULL,
  "contextJson" JSONB NOT NULL DEFAULT '{}',
  "resolvedAt" TIMESTAMP(3),
  "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "system_error_logs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "system_error_logs_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "system_error_logs_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- Partial unique indexes enforce idempotency for org-scoped, org-less, and system-level offline sync events.
CREATE UNIQUE INDEX "system_error_logs_org_user_clientEventId_key"
  ON "system_error_logs"("organizationId", "userId", "clientEventId")
  WHERE "organizationId" IS NOT NULL AND "userId" IS NOT NULL AND "clientEventId" IS NOT NULL;
CREATE UNIQUE INDEX "system_error_logs_orgless_user_clientEventId_key"
  ON "system_error_logs"("userId", "clientEventId")
  WHERE "organizationId" IS NULL AND "userId" IS NOT NULL AND "clientEventId" IS NOT NULL;
CREATE UNIQUE INDEX "system_error_logs_org_clientEventId_nouser_key"
  ON "system_error_logs"("organizationId", "clientEventId")
  WHERE "organizationId" IS NOT NULL AND "userId" IS NULL AND "clientEventId" IS NOT NULL;
CREATE UNIQUE INDEX "system_error_logs_system_clientEventId_key"
  ON "system_error_logs"("clientEventId")
  WHERE "organizationId" IS NULL AND "userId" IS NULL AND "clientEventId" IS NOT NULL;
CREATE INDEX "system_error_logs_organizationId_occurredAt_idx"
  ON "system_error_logs"("organizationId", "occurredAt");
CREATE INDEX "system_error_logs_organizationId_createdAt_idx"
  ON "system_error_logs"("organizationId", "createdAt");
CREATE INDEX "system_error_logs_userId_createdAt_idx" ON "system_error_logs"("userId", "createdAt");
CREATE INDEX "system_error_logs_source_severity_resolvedAt_idx"
  ON "system_error_logs"("source", "severity", "resolvedAt");

ALTER TABLE "system_error_logs" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "system_error_logs_system" ON "system_error_logs"
  USING ((SELECT app_rls_bypass()));
CREATE POLICY "system_error_logs_self_read" ON "system_error_logs" FOR SELECT
  USING (
    "userId" = NULLIF(current_setting('app.user_id', true), '')
    AND ("organizationId" IS NULL OR app_organization_item("organizationId"))
  );
CREATE POLICY "system_error_logs_self_insert" ON "system_error_logs" FOR INSERT
  WITH CHECK (
    "userId" = NULLIF(current_setting('app.user_id', true), '')
    AND ("organizationId" IS NULL OR app_organization_item("organizationId"))
  );
CREATE POLICY "system_error_logs_organization_manage" ON "system_error_logs"
  USING ("organizationId" IS NOT NULL AND app_manage_organization_item("organizationId"));
