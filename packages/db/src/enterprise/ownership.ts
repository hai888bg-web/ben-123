import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";

/**
 * Verifies a user holds an active non-guest membership in the organization before
 * assigning licenses, department seats, or content channels.
 */
export async function assertActiveOrgMember(
  db: PrismaClient,
  organizationId: string,
  userId: string,
): Promise<void> {
  const membership = await db.member.findFirst({
    where: {
      organizationId,
      userId,
      role: { not: "guest" },
    },
    select: { id: true },
  });
  if (!membership) {
    throw new ClientError(
      "NOT_FOUND",
      "User is not an active member of this organization.",
      "ORGANIZATION_MEMBER_NOT_FOUND",
    );
  }
}

export async function assertSpaceInOrg(
  db: PrismaClient,
  organizationId: string,
  spaceId: string,
): Promise<void> {
  const space = await db.space.findFirst({
    where: { id: spaceId, organizationId },
    select: { id: true },
  });
  if (!space) {
    throw new ClientError("NOT_FOUND", "Space not found in organization.", "SPACE_NOT_FOUND");
  }
}
