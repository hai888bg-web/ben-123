import { ClientError } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import {
  createDepartment,
  deleteDepartment,
  grantBotToDepartment,
  listGrantedBotIdsForUser,
  listOrganizationDepartments,
  setDepartmentMember,
  updateDepartment,
} from "./departments.js";
import {
  DepartmentBotLimitError,
  DepartmentNotFoundError,
  DepartmentSpaceConflictError,
} from "./errors.js";

function uniqueConstraintError() {
  return Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
}

describe("enterprise departments repository", () => {
  it("validates maxBots, space ownership, and maps spaceId unique conflict on createDepartment", async () => {
    const db = {
      space: {
        findFirst: vi.fn().mockResolvedValueOnce({ id: "space-1" }).mockResolvedValueOnce(null),
      },
      department: {
        create: vi.fn().mockRejectedValue(uniqueConstraintError()),
      },
    } as unknown as PrismaClient;

    await expect(
      createDepartment(db, { organizationId: "org-1", name: "YouTube", maxBots: 0 }),
    ).rejects.toThrow(ClientError);

    await expect(
      createDepartment(db, {
        organizationId: "org-1",
        spaceId: "space-1",
        name: "YouTube",
      }),
    ).rejects.toThrow(DepartmentSpaceConflictError);

    await expect(
      createDepartment(db, {
        organizationId: "org-1",
        spaceId: "foreign-space",
        name: "YouTube",
      }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND", code: "SPACE_NOT_FOUND" });
  });

  it("throws DepartmentNotFoundError or DepartmentSpaceConflictError on updateDepartment", async () => {
    const findFirst = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "dept-1" });
    const update = vi.fn().mockRejectedValue(uniqueConstraintError());
    const db = {
      space: { findFirst: vi.fn().mockResolvedValue({ id: "space-taken" }) },
      department: { findFirst, update },
    } as unknown as PrismaClient;

    await expect(
      updateDepartment(db, { id: "missing", organizationId: "org-1", name: "X" }),
    ).rejects.toThrow(DepartmentNotFoundError);

    await expect(
      updateDepartment(db, { id: "dept-1", organizationId: "org-1", spaceId: "space-taken" }),
    ).rejects.toThrow(DepartmentSpaceConflictError);
  });

  it("requires active org membership in setDepartmentMember", async () => {
    const upsert = vi.fn();
    const db = {
      department: { findFirst: vi.fn().mockResolvedValue({ id: "dept-1" }) },
      member: { findFirst: vi.fn().mockResolvedValue(null) },
      departmentMember: { upsert },
    } as unknown as PrismaClient;

    await expect(
      setDepartmentMember(db, {
        organizationId: "org-1",
        departmentId: "dept-1",
        userId: "non-member",
      }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND", code: "ORGANIZATION_MEMBER_NOT_FOUND" });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("throws DepartmentNotFoundError when deleteDepartment deletes zero rows", async () => {
    const db = {
      department: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    } as unknown as PrismaClient;

    await expect(deleteDepartment(db, { id: "dept-1", organizationId: "org-1" })).rejects.toThrow(
      DepartmentNotFoundError,
    );
  });

  it("enforces maxBots limit inside interactive transaction when granting a new bot", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ lock: "1" }]),
      department: {
        findFirst: vi.fn().mockResolvedValue({ id: "dept-1", maxBots: 3 }),
      },
      bot: {
        findFirst: vi.fn().mockResolvedValue({ id: "bot-4" }),
      },
      departmentBotGrant: {
        findUnique: vi.fn().mockResolvedValue(null),
        count: vi.fn().mockResolvedValue(3),
        create: vi.fn(),
        update: vi.fn(),
      },
    };
    const db = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaClient;

    await expect(
      grantBotToDepartment(db, {
        organizationId: "org-1",
        departmentId: "dept-1",
        botId: "bot-4",
        topicLabel: "Shorts",
      }),
    ).rejects.toThrow(DepartmentBotLimitError);
    expect(tx.departmentBotGrant.create).not.toHaveBeenCalled();
  });

  it("allows updating an existing bot grant even when department is at maxBots", async () => {
    const updatedGrant = {
      id: "grant-1",
      departmentId: "dept-1",
      botId: "bot-1",
      topicLabel: "Updated Topic",
      hideSystemPrompt: true,
      allowAutomation: false,
      enabled: true,
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ lock: "1" }]),
      department: {
        findFirst: vi.fn().mockResolvedValue({ id: "dept-1", maxBots: 3 }),
      },
      bot: {
        findFirst: vi.fn().mockResolvedValue({ id: "bot-1" }),
      },
      departmentBotGrant: {
        findUnique: vi.fn().mockResolvedValue({ id: "grant-1", enabled: true }),
        count: vi.fn(),
        create: vi.fn(),
        update: vi.fn().mockResolvedValue(updatedGrant),
      },
    };
    const db = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaClient;

    const result = await grantBotToDepartment(db, {
      organizationId: "org-1",
      departmentId: "dept-1",
      botId: "bot-1",
      topicLabel: "Updated Topic",
      allowAutomation: false,
    });
    expect(result).toEqual(updatedGrant);
    expect(tx.departmentBotGrant.count).not.toHaveBeenCalled();
  });

  it("rejects granting a bot that does not belong to the organization", async () => {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ lock: "1" }]),
      department: {
        findFirst: vi.fn().mockResolvedValue({ id: "dept-1", maxBots: 4 }),
      },
      bot: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };
    const db = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaClient;

    await expect(
      grantBotToDepartment(db, {
        organizationId: "org-1",
        departmentId: "dept-1",
        botId: "foreign-bot",
      }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND", code: "BOT_NOT_FOUND" });
  });

  it("never selects bot instructions in listOrganizationDepartments and deduplicates granted bot IDs", async () => {
    const deptFindMany = vi.fn().mockResolvedValue([]);
    const grantFindMany = vi.fn().mockResolvedValue([
      {
        id: "g-1",
        departmentId: "d-1",
        botId: "bot-1",
        topicLabel: "Script",
        hideSystemPrompt: true,
        allowAutomation: true,
        enabled: true,
      },
      {
        id: "g-2",
        departmentId: "d-2",
        botId: "bot-1",
        topicLabel: "Script",
        hideSystemPrompt: true,
        allowAutomation: true,
        enabled: true,
      },
      {
        id: "g-3",
        departmentId: "d-2",
        botId: "bot-2",
        topicLabel: "Thumbnail",
        hideSystemPrompt: true,
        allowAutomation: true,
        enabled: true,
      },
    ]);
    const db = {
      department: { findMany: deptFindMany },
      departmentBotGrant: { findMany: grantFindMany },
    } as unknown as PrismaClient;

    await listOrganizationDepartments(db, { organizationId: "org-1" });
    const botSelect = deptFindMany.mock.calls[0]![0].include.botGrants.include.bot.select;
    expect(botSelect).not.toHaveProperty("instructions");
    expect(botSelect).not.toHaveProperty("instructionHistory");

    await expect(
      listGrantedBotIdsForUser(db, { organizationId: "org-1", userId: "user-1" }),
    ).resolves.toEqual(["bot-1", "bot-2"]);
  });
});
