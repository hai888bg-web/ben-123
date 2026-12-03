import { ClientError } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { LicenseInvalidError, LicenseNotFoundError } from "./errors.js";
import {
  recordLicenseHeartbeat,
  resolveAndEnforceLicense,
  setEmployeeLicenseStatus,
  upsertEmployeeLicense,
} from "./licenses.js";

describe("enterprise licenses repository", () => {
  it("validates maxDevices and requires active org membership on upsertEmployeeLicense", async () => {
    const upsert = vi.fn();
    const db = {
      member: { findFirst: vi.fn().mockResolvedValue(null) },
      employeeLicense: { upsert },
    } as unknown as PrismaClient;
    await expect(
      upsertEmployeeLicense(db, {
        organizationId: "org-1",
        userId: "user-1",
        maxDevices: 0,
      }),
    ).rejects.toThrow(ClientError);

    await expect(
      upsertEmployeeLicense(db, {
        organizationId: "org-1",
        userId: "outsider",
      }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND", code: "ORGANIZATION_MEMBER_NOT_FOUND" });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("preserves revokedAt when partial-updating a REVOKED license without status", async () => {
    const upsert = vi.fn().mockResolvedValue({ id: "lic-1", status: "REVOKED" });
    const db = {
      member: { findFirst: vi.fn().mockResolvedValue({ id: "mem-1" }) },
      employeeLicense: { upsert },
    } as unknown as PrismaClient;

    await upsertEmployeeLicense(db, {
      organizationId: "org-1",
      userId: "user-1",
      note: "Adjusted quota note",
      dailyTokenLimit: 50_000,
    });

    const args = upsert.mock.calls[0]![0];
    expect(args.create.status).toBe("ACTIVE");
    expect(args.create.revokedAt).toBeNull();
    expect(args.update).not.toHaveProperty("status");
    expect(args.update).not.toHaveProperty("revokedAt");
    expect(args.update).toEqual({
      dailyTokenLimit: 50_000,
      note: "Adjusted quota note",
    });

    await upsertEmployeeLicense(db, {
      organizationId: "org-1",
      userId: "user-1",
      status: "ACTIVE",
    });
    expect(upsert.mock.calls[1]![0].update).toEqual({
      status: "ACTIVE",
      revokedAt: null,
    });
  });

  it("throws LicenseNotFoundError when updating status of missing license", async () => {
    const db = {
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    } as unknown as PrismaClient;

    await expect(
      setEmployeeLicenseStatus(db, {
        organizationId: "org-1",
        userId: "user-1",
        status: "SUSPENDED",
      }),
    ).rejects.toThrow(LicenseNotFoundError);
  });

  it("rejects missing, revoked, suspended, expired, and not-yet-started licenses", async () => {
    const now = new Date("2026-11-28T12:00:00.000Z");
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "l-1", status: "REVOKED", startsAt: null, expiresAt: null })
      .mockResolvedValueOnce({ id: "l-2", status: "SUSPENDED", startsAt: null, expiresAt: null })
      .mockResolvedValueOnce({ id: "l-3", status: "EXPIRED", startsAt: null, expiresAt: null })
      .mockResolvedValueOnce({
        id: "l-4",
        status: "ACTIVE",
        startsAt: new Date("2026-12-01T00:00:00.000Z"),
        expiresAt: null,
      });

    const db = { employeeLicense: { findFirst } } as unknown as PrismaClient;

    await expect(
      resolveAndEnforceLicense(db, { organizationId: "org-1", userId: "u-1", now }),
    ).rejects.toMatchObject({ code: "LICENSE_INVALID" });
    await expect(
      resolveAndEnforceLicense(db, { organizationId: "org-1", userId: "u-1", now }),
    ).rejects.toMatchObject({ code: "LICENSE_REVOKED" });
    await expect(
      resolveAndEnforceLicense(db, { organizationId: "org-1", userId: "u-1", now }),
    ).rejects.toMatchObject({ code: "LICENSE_SUSPENDED" });
    await expect(
      resolveAndEnforceLicense(db, { organizationId: "org-1", userId: "u-1", now }),
    ).rejects.toMatchObject({ code: "LICENSE_EXPIRED" });
    await expect(
      resolveAndEnforceLicense(db, { organizationId: "org-1", userId: "u-1", now }),
    ).rejects.toThrow(LicenseInvalidError);
  });

  it("auto-transitions ACTIVE license to EXPIRED when expiresAt <= now", async () => {
    const now = new Date("2026-11-28T12:00:00.000Z");
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const db = {
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          id: "lic-exp",
          organizationId: "org-1",
          userId: "user-1",
          status: "ACTIVE",
          startsAt: null,
          expiresAt: new Date("2026-11-28T12:00:00.000Z"),
        }),
        updateMany,
      },
    } as unknown as PrismaClient;

    await expect(
      resolveAndEnforceLicense(db, { organizationId: "org-1", userId: "user-1", now }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN", code: "LICENSE_EXPIRED" });

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "lic-exp", status: "ACTIVE", expiresAt: { lte: now } },
      data: { status: "EXPIRED" },
    });
  });

  it("updates heartbeat fields only after verifying org membership and active license", async () => {
    const now = new Date("2026-11-28T12:00:00.000Z");
    const memberFindFirst = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "mem-1" });
    const licenseUpdate = vi.fn().mockResolvedValue({
      id: "lic-1",
      lastHeartbeatAt: now,
      clientVersion: "1.2.3",
      lastActiveIp: "203.0.113.10",
    });
    const db = {
      member: { findFirst: memberFindFirst },
      employeeLicense: {
        findFirst: vi.fn().mockResolvedValue({
          id: "lic-1",
          organizationId: "org-1",
          userId: "user-1",
          status: "ACTIVE",
          startsAt: null,
          expiresAt: new Date("2026-12-31T00:00:00.000Z"),
        }),
        update: licenseUpdate,
      },
    } as unknown as PrismaClient;

    await expect(
      recordLicenseHeartbeat(db, {
        organizationId: "org-1",
        userId: "user-1",
        clientVersion: "1.2.3",
        now,
      }),
    ).rejects.toMatchObject({ code: "LICENSE_INVALID" });

    const updated = await recordLicenseHeartbeat(db, {
      organizationId: "org-1",
      userId: "user-1",
      clientVersion: "1.2.3",
      lastActiveIp: "203.0.113.10",
      now,
    });
    expect(updated.lastHeartbeatAt).toEqual(now);
    const updateData = licenseUpdate.mock.calls[0]![0].data;
    expect(updateData).toEqual({
      lastHeartbeatAt: now,
      clientVersion: "1.2.3",
      lastActiveIp: "203.0.113.10",
    });
  });
});
