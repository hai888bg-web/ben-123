-- =============================================================================
-- Migration: 20270106120000_bot_skill_grants
-- Additive, zero-downtime migration adding per-bot skill grants:
--   A bot may read one skill (SKILL.md and its reference files) only when a grant
--   row exists for that bot in that Space. Grants are space-scoped metadata and hold
--   no skill content, so they stay readable by the API without exposing the store.
-- RLS: system bypass for migrations, tenant policy for the owning Space.
-- =============================================================================

CREATE TABLE "bot_skill_grants" (
  "id" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "botId" TEXT NOT NULL,
  "skillId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "bot_skill_grants_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "bot_skill_grants_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "bot_skill_grants_botId_fkey"
    FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "bot_skill_grants_skillId_fkey"
    FOREIGN KEY ("skillId") REFERENCES "agent_skills"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "bot_skill_grants_botId_skillId_key" ON "bot_skill_grants"("botId", "skillId");
CREATE INDEX "bot_skill_grants_skillId_idx" ON "bot_skill_grants"("skillId");
CREATE INDEX "bot_skill_grants_spaceId_botId_idx" ON "bot_skill_grants"("spaceId", "botId");

ALTER TABLE "bot_skill_grants" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "bot_skill_grants_system" ON "bot_skill_grants"
  USING ((SELECT app_rls_bypass()));

CREATE POLICY "bot_skill_grants_tenant" ON "bot_skill_grants"
  USING ("spaceId" = NULLIF(current_setting('app.space_id'::text, true), ''::text))
  WITH CHECK ("spaceId" = NULLIF(current_setting('app.space_id'::text, true), ''::text));
