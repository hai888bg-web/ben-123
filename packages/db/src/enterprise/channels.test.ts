import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import {
  assignEmployeeToChannel,
  createContentChannel,
  listAssignedChannelsForUser,
  updateContentChannel,
} from "./channels.js";
import {
  ChannelExternalIdConflictError,
  ChannelNotFoundError,
  DepartmentNotFoundError,
} from "./errors.js";

function uniqueConstraintError() {
  return Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
}

describe("enterprise channels repository", () => {
  it("verifies department belongs to org and maps duplicate externalChannelId to conflict error", async () => {
    const dbMissingDept = {
      department: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;

    await expect(
      createContentChannel(dbMissingDept, {
        organizationId: "org-1",
        departmentId: "dept-foreign",
        name: "Channel A",
      }),
    ).rejects.toThrow(DepartmentNotFoundError);

    const dbConflict = {
      contentChannel: {
        create: vi.fn().mockRejectedValue(uniqueConstraintError()),
      },
    } as unknown as PrismaClient;

    await expect(
      createContentChannel(dbConflict, {
        organizationId: "org-1",
        platform: "YOUTUBE",
        name: "Channel A",
        externalChannelId: "UC123",
      }),
    ).rejects.toThrow(ChannelExternalIdConflictError);
  });

  it("throws ChannelNotFoundError on missing channel in updateContentChannel and assignEmployeeToChannel", async () => {
    const db = {
      contentChannel: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    } as unknown as PrismaClient;

    await expect(
      updateContentChannel(db, { id: "ch-1", organizationId: "org-1", name: "Renamed" }),
    ).rejects.toThrow(ChannelNotFoundError);

    await expect(
      assignEmployeeToChannel(db, {
        organizationId: "org-1",
        channelId: "ch-1",
        userId: "user-1",
      }),
    ).rejects.toThrow(ChannelNotFoundError);
  });

  it("rejects foreign secret in createContentChannel and non-member in assignEmployeeToChannel", async () => {
    const dbSecret = {
      secret: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient;

    await expect(
      createContentChannel(dbSecret, {
        organizationId: "org-1",
        credentialSecretId: "foreign-secret",
        name: "Channel A",
      }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND", code: "SECRET_NOT_FOUND" });

    const upsert = vi.fn();
    const dbMember = {
      contentChannel: { findFirst: vi.fn().mockResolvedValue({ id: "ch-1" }) },
      member: { findFirst: vi.fn().mockResolvedValue(null) },
      channelAssignment: { upsert },
    } as unknown as PrismaClient;

    await expect(
      assignEmployeeToChannel(dbMember, {
        organizationId: "org-1",
        channelId: "ch-1",
        userId: "non-member",
      }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND", code: "ORGANIZATION_MEMBER_NOT_FOUND" });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("lists active assigned channels for a user", async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: "ch-1", name: "Main YT" }]);
    const db = { contentChannel: { findMany } } as unknown as PrismaClient;

    const result = await listAssignedChannelsForUser(db, {
      organizationId: "org-1",
      userId: "user-1",
    });
    expect(result).toEqual([{ id: "ch-1", name: "Main YT" }]);
    expect(findMany.mock.calls[0]![0].where).toEqual({
      organizationId: "org-1",
      isActive: true,
      assignments: { some: { userId: "user-1" } },
    });
  });
});
