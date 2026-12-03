-- Dedicated, scoped HT-GROUP worker credentials and leases. No media or secrets.
CREATE TABLE "htg_worker_pairings" (
 "codeHash" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "organizationId" TEXT NOT NULL,
 "expiresAt" TIMESTAMP(3) NOT NULL, "usedAt" TIMESTAMP(3)
);
CREATE INDEX "htg_worker_pairings_userId_idx" ON "htg_worker_pairings"("userId");
CREATE TABLE "htg_worker_devices" (
 "id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "organizationId" TEXT NOT NULL,
 "name" TEXT NOT NULL, "platform" TEXT NOT NULL, "tokenHash" TEXT NOT NULL UNIQUE,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "lastSeenAt" TIMESTAMP(3),
 "revokedAt" TIMESTAMP(3), "revision" TEXT NOT NULL DEFAULT '', "ready" BOOLEAN NOT NULL DEFAULT FALSE,
 "voiceReady" BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX "htg_worker_devices_organizationId_userId_revokedAt_idx" ON "htg_worker_devices"("organizationId","userId","revokedAt");
CREATE TABLE "htg_worker_leases" (
 "taskId" TEXT PRIMARY KEY, "workerId" TEXT NOT NULL, "leaseId" TEXT NOT NULL,
 "leaseUntil" TIMESTAMP(3) NOT NULL, "status" TEXT NOT NULL
);
CREATE INDEX "htg_worker_leases_workerId_status_leaseUntil_idx" ON "htg_worker_leases"("workerId","status","leaseUntil");
ALTER TABLE "htg_worker_pairings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "htg_worker_devices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "htg_worker_leases" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "htg_worker_pairings_system" ON "htg_worker_pairings" USING ((SELECT app_rls_bypass()));
CREATE POLICY "htg_worker_devices_system" ON "htg_worker_devices" USING ((SELECT app_rls_bypass()));
CREATE POLICY "htg_worker_leases_system" ON "htg_worker_leases" USING ((SELECT app_rls_bypass()));

