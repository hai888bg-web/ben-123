import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import {
  createVideoProductionLog,
  getVideoTelemetrySummary,
  listVideoProductionLogs,
  syncOfflineVideoLogsBatch,
} from "./video-logs.js";

function uniqueConstraintError() {
  return Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
}

describe("enterprise video logs repository", () => {
  it("deduplicates duplicate clientEventId in createVideoProductionLog", async () => {
    const existingRow = {
      id: "v-1",
      organizationId: "org-1",
      userId: "user-1",
      clientEventId: "evt-1",
      title: "Video 1",
      genre: "Finance",
      metadata: { offline: true },
    };
    const db = {
      videoProductionLog: {
        create: vi.fn().mockRejectedValue(uniqueConstraintError()),
        findFirst: vi.fn().mockResolvedValue(existingRow),
      },
    } as unknown as PrismaClient;

    const result = await createVideoProductionLog(db, {
      organizationId: "org-1",
      userId: "user-1",
      clientEventId: "evt-1",
      title: "Video 1",
      genre: "Finance",
    });

    expect(result.deduplicated).toBe(true);
    expect(result.log.id).toBe("v-1");
    expect(result.log.metadata).toEqual({ offline: true });
  });

  it("handles empty batch and deduplicates in-batch + existing clientEventId via skipDuplicates", async () => {
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    const db = { videoProductionLog: { createMany } } as unknown as PrismaClient;

    await expect(
      syncOfflineVideoLogsBatch(db, { organizationId: "org-1", userId: "user-1", items: [] }),
    ).resolves.toEqual({ submitted: 0, inserted: 0, deduplicated: 0 });
    expect(createMany).not.toHaveBeenCalled();

    const batchResult = await syncOfflineVideoLogsBatch(db, {
      organizationId: "org-1",
      userId: "user-1",
      items: [
        { clientEventId: "evt-1", title: "V1", genre: "Tech", durationSeconds: 120 },
        { clientEventId: "evt-1", title: "V1 dup", genre: "Tech", durationSeconds: 120 },
        { clientEventId: "evt-2", title: "V2", genre: "News", durationSeconds: 90 },
      ],
    });

    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0]![0].skipDuplicates).toBe(true);
    expect(createMany.mock.calls[0]![0].data).toHaveLength(2);
    expect(batchResult).toEqual({ submitted: 3, inserted: 1, deduplicated: 2 });
  });

  it("reads metadata via readJsonColumn with fallback on malformed JSON shape", async () => {
    const db = {
      videoProductionLog: {
        findMany: vi.fn().mockResolvedValue([
          { id: "v-good", title: "Good", metadata: { step: "render" } },
          { id: "v-bad-array", title: "Bad 1", metadata: ["unexpected"] },
          { id: "v-bad-str", title: "Bad 2", metadata: "not-an-object" },
        ]),
      },
    } as unknown as PrismaClient;

    const rows = await listVideoProductionLogs(db, { organizationId: "org-1" });
    expect(rows.map((r) => r.metadata)).toEqual([{ step: "render" }, {}, {}]);
  });

  it("computes UTC today, genre/channel breakdown, avg duration, tokens/cost, and online count", async () => {
    const now = new Date("2026-11-28T15:30:00.000Z");
    const count = vi
      .fn()
      .mockResolvedValueOnce(3) // totalVideosToday
      .mockResolvedValueOnce(2); // completedVideosToday
    const groupBy = vi
      .fn()
      .mockResolvedValueOnce([
        {
          genre: "Finance",
          _count: { _all: 4 },
          _sum: { tokensUsed: 12000, estimatedCostUsd: 0.48 },
        },
      ])
      .mockResolvedValueOnce([
        {
          channelId: "ch-1",
          _count: { _all: 3 },
          _sum: { tokensUsed: 9000, estimatedCostUsd: 0.36 },
        },
        {
          channelId: null,
          _count: { _all: 1 },
          _sum: { tokensUsed: 3000, estimatedCostUsd: 0.12 },
        },
      ])
      .mockResolvedValueOnce([
        { status: "COMPLETED", _count: { _all: 3 } },
        { status: "IN_PROGRESS", _count: { _all: 1 } },
      ]);

    const db = {
      videoProductionLog: {
        aggregate: vi.fn().mockResolvedValue({
          _count: { _all: 4 },
          _avg: { durationSeconds: 215 },
          _sum: { tokensUsed: 12000, estimatedCostUsd: 0.48 },
        }),
        count,
        groupBy,
      },
      employeeLicense: {
        count: vi.fn().mockResolvedValue(5),
      },
      contentChannel: {
        findMany: vi.fn().mockResolvedValue([{ id: "ch-1", name: "Finance Daily" }]),
      },
    } as unknown as PrismaClient;

    const summary = await getVideoTelemetrySummary(db, {
      organizationId: "org-1",
      now,
      onlineWindowMinutes: 5,
    });

    expect(summary).toEqual({
      totalVideos: 4,
      totalVideosToday: 3,
      completedVideosToday: 2,
      avgDurationSeconds: 215,
      totalTokensUsed: 12000,
      totalEstimatedCostUsd: 0.48,
      onlineEmployeesCount: 5,
      byGenre: [{ genre: "Finance", count: 4, tokensUsed: 12000, estimatedCostUsd: 0.48 }],
      byChannel: [
        {
          channelId: "ch-1",
          channelName: "Finance Daily",
          count: 3,
          tokensUsed: 9000,
          estimatedCostUsd: 0.36,
        },
        {
          channelId: null,
          channelName: null,
          count: 1,
          tokensUsed: 3000,
          estimatedCostUsd: 0.12,
        },
      ],
      byStatus: [
        { status: "COMPLETED", count: 3 },
        { status: "IN_PROGRESS", count: 1 },
      ],
    });

    expect(count.mock.calls[0]![0].where.completedAt).toEqual({
      gte: new Date("2026-11-28T00:00:00.000Z"),
      lt: new Date("2026-11-29T00:00:00.000Z"),
    });
    expect(db.employeeLicense.count).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        status: "ACTIVE",
        lastHeartbeatAt: { gte: new Date("2026-11-28T15:25:00.000Z") },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
    });
  });

  it("normalizes empty clientEventId to null and rejects cross-org optional FKs", async () => {
    const create = vi.fn().mockResolvedValue({
      id: "v-empty",
      organizationId: "org-1",
      userId: "user-1",
      clientEventId: null,
      metadata: {},
    });
    const createMany = vi.fn().mockResolvedValue({ count: 2 });
    const dbEmpty = {
      videoProductionLog: { create, createMany },
    } as unknown as PrismaClient;

    await createVideoProductionLog(dbEmpty, {
      organizationId: "org-1",
      userId: "user-1",
      clientEventId: "   ",
      title: "Empty event id",
      genre: "Tech",
    });
    expect(create.mock.calls[0]![0].data.clientEventId).toBeNull();

    const batchRes = await syncOfflineVideoLogsBatch(dbEmpty, {
      organizationId: "org-1",
      userId: "user-1",
      items: [
        { clientEventId: "", title: "A", genre: "Tech" },
        { clientEventId: "  ", title: "B", genre: "Tech" },
      ],
    });
    expect(
      createMany.mock.calls[0]![0].data.map(
        (r: { clientEventId: string | null }) => r.clientEventId,
      ),
    ).toEqual([null, null]);
    expect(batchRes).toEqual({ submitted: 2, inserted: 2, deduplicated: 0 });

    const dbForeignChannel = {
      contentChannel: { findMany: vi.fn().mockResolvedValue([]) },
      videoProductionLog: { create: vi.fn(), createMany: vi.fn() },
    } as unknown as PrismaClient;

    await expect(
      createVideoProductionLog(dbForeignChannel, {
        organizationId: "org-1",
        userId: "user-1",
        channelId: "ch-org-b",
        title: "Cross-org",
        genre: "Tech",
      }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND", code: "CHANNEL_NOT_FOUND" });

    const dbForeignUsage = {
      usageRecord: {
        findMany: vi.fn().mockResolvedValue([{ id: "ur-1", spaceId: "space-org-b" }]),
      },
      space: { findMany: vi.fn().mockResolvedValue([]) },
      videoProductionLog: { createMany: vi.fn() },
    } as unknown as PrismaClient;

    await expect(
      syncOfflineVideoLogsBatch(dbForeignUsage, {
        organizationId: "org-1",
        userId: "user-1",
        items: [{ usageRecordId: "ur-1", title: "Cross-org usage", genre: "Tech" }],
      }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND", code: "USAGE_RECORD_NOT_FOUND" });
  });
});
