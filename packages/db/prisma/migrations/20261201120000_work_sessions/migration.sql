-- =============================================================================
-- Migration: 20261201120000_work_sessions
-- Additive, zero-downtime migration adding real work sessions per bot (LỆNH 07.1 mục 2):
--   Mỗi bot có một phiên làm việc thật trong database thay vì một thread duy nhất giữ
--   mãi. Phiên đóng lại khi hết ngữ cảnh hoặc xong việc, phiên mới chỉ mang bản ghi
--   chuyển phiên đã cô đặc (`carryOver`), không mang lịch sử tin nhắn.
-- RLS: system bypass cho migration, tenant policy theo Space sở hữu.
-- Ràng buộc: mỗi bot chỉ có một phiên đang mở (unique index từng phần, Prisma không diễn tả được).
-- Không sửa đổi bảng cột sẵn có nên bản phát hành trước vẫn chạy bình thường.
-- =============================================================================

CREATE TABLE "work_sessions" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "taskId" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'main',
    "state" TEXT NOT NULL DEFAULT 'open',
    "contextRatio" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "checkpoint" JSONB,
    "carryOver" JSONB,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "closedReason" TEXT,

    CONSTRAINT "work_sessions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "work_sessions_botId_state_idx" ON "work_sessions"("botId", "state");
CREATE INDEX "work_sessions_botId_openedAt_idx" ON "work_sessions"("botId", "openedAt");
CREATE INDEX "work_sessions_threadId_idx" ON "work_sessions"("threadId");
CREATE INDEX "work_sessions_spaceId_botId_idx" ON "work_sessions"("spaceId", "botId");
CREATE INDEX "work_sessions_taskId_idx" ON "work_sessions"("taskId");

-- Mỗi bot chỉ một phiên đang mở: mở phiên mới phải đóng phiên cũ trong cùng transaction.
CREATE UNIQUE INDEX "work_sessions_one_open_per_bot_idx" ON "work_sessions"("botId")
  WHERE "state" IN ('open', 'checkpointing');

ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "threads"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "work_sessions" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "work_sessions_system" ON "work_sessions"
  USING ((SELECT app_rls_bypass()));

CREATE POLICY "work_sessions_tenant" ON "work_sessions"
  USING ("spaceId" = NULLIF(current_setting('app.space_id'::text, true), ''::text))
  WITH CHECK ("spaceId" = NULLIF(current_setting('app.space_id'::text, true), ''::text));
