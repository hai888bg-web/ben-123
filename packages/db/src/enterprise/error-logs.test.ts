import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import {
  createSystemErrorLog,
  listSystemErrorLogs,
  resolveSystemErrorLog,
  syncOfflineErrorLogsBatch,
} from "./error-logs.js";
import { SystemErrorLogNotFoundError } from "./errors.js";

function uniqueConstraintError() {
  return Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
}

describe("enterprise error logs repository", () => {
  it("deduplicates duplicate clientEventId in createSystemErrorLog", async () => {
    const existingRow = {
      id: "err-1",
      organizationId: null,
      userId: "user-1",
      clientEventId: "err-evt-1",
      source: "EMPLOYEE_CLIENT",
      severity: "ERROR",
      code: "OFFLINE",
      message: "Server unreachable",
      contextJson: { attemptCount: 2 },
    };
    const db = {
      systemErrorLog: {
        create: vi.fn().mockRejectedValue(uniqueConstraintError()),
        findFirst: vi.fn().mockResolvedValue(existingRow),
      },
    } as unknown as PrismaClient;

    const result = await createSystemErrorLog(db, {
      userId: "user-1",
      clientEventId: "err-evt-1",
      source: "EMPLOYEE_CLIENT",
      message: "Server unreachable",
    });

    expect(result.deduplicated).toBe(true);
    expect(result.log.id).toBe("err-1");
    expect(result.log.contextJson).toEqual({ attemptCount: 2 });
  });

  it("supports mixed org-scoped and org-less batch sync with skipDuplicates", async () => {
    const createMany = vi.fn().mockResolvedValue({ count: 2 });
    const db = { systemErrorLog: { createMany } } as unknown as PrismaClient;

    await expect(
      syncOfflineErrorLogsBatch(db, { organizationId: "org-1", userId: "user-1", items: [] }),
    ).resolves.toEqual({ submitted: 0, inserted: 0, deduplicated: 0 });

    const result = await syncOfflineErrorLogsBatch(db, {
      organizationId: "org-1",
      userId: "user-1",
      items: [
        { clientEventId: "e-1", source: "EMPLOYEE_CLIENT", message: "M1" },
        { clientEventId: "e-1", source: "EMPLOYEE_CLIENT", message: "M1 dup" },
        { organizationId: null, clientEventId: "e-1", source: "EMPLOYEE_CLIENT", message: "M2" },
      ],
    });

    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0]![0].skipDuplicates).toBe(true);
    expect(createMany.mock.calls[0]![0].data).toHaveLength(2);
    expect(result).toEqual({ submitted: 3, inserted: 2, deduplicated: 1 });
  });

  it("validates contextJson via readJsonColumn with fallback on malformed values", async () => {
    const db = {
      systemErrorLog: {
        findMany: vi.fn().mockResolvedValue([
          { id: "e-1", message: "ok", contextJson: { route: "/rpc" } },
          { id: "e-2", message: "bad", contextJson: null },
        ]),
      },
    } as unknown as PrismaClient;

    const rows = await listSystemErrorLogs(db, { organizationId: "org-1" });
    expect(rows.map((r) => r.contextJson)).toEqual([{ route: "/rpc" }, {}]);
  });

  it("throws SystemErrorLogNotFoundError when resolving missing log", async () => {
    const db = {
      systemErrorLog: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    } as unknown as PrismaClient;

    await expect(
      resolveSystemErrorLog(db, { id: "missing", organizationId: "org-1" }),
    ).rejects.toThrow(SystemErrorLogNotFoundError);
  });

  it("normalizes empty/whitespace clientEventId to null in create and batch sync", async () => {
    const create = vi.fn().mockResolvedValue({
      id: "e-empty",
      clientEventId: null,
      contextJson: {},
    });
    const createMany = vi.fn().mockResolvedValue({ count: 3 });
    const db = {
      systemErrorLog: { create, createMany },
    } as unknown as PrismaClient;

    await createSystemErrorLog(db, {
      clientEventId: "",
      source: "EMPLOYEE_CLIENT",
      message: "Empty id",
    });
    expect(create.mock.calls[0]![0].data.clientEventId).toBeNull();

    const result = await syncOfflineErrorLogsBatch(db, {
      organizationId: null,
      userId: null,
      items: [
        { clientEventId: "", source: "API_GATEWAY", message: "M1" },
        { clientEventId: "   ", source: "API_GATEWAY", message: "M2" },
        { clientEventId: " sys-1 ", source: "API_GATEWAY", message: "M3" },
        { clientEventId: "sys-1", source: "API_GATEWAY", message: "M3 dup" },
      ],
    });

    expect(
      createMany.mock.calls[0]![0].data.map(
        (r: { clientEventId: string | null }) => r.clientEventId,
      ),
    ).toEqual([null, null, "sys-1"]);
    expect(result).toEqual({ submitted: 4, inserted: 3, deduplicated: 1 });
  });
});
