import type { Prisma } from "@rakazo/db";

type MemoryActor = { userId: string; spaceId: string };

/**
 * Normal Rakazo memory belongs to its Space. The managed employee view is
 * narrower: let a person read/edit their own shared notes and memory of their
 * own bots, not a supervisor's bot or another employee's documents.
 * This is an API boundary, not a change to Worker memory storage or prompts.
 */
export function employeeMemoryScope(
  actor: MemoryActor,
  isEmployee: boolean,
): Prisma.MemoryDocumentWhereInput {
  return {
    spaceId: actor.spaceId,
    ...(isEmployee
      ? {
          userId: actor.userId,
          OR: [
            { scope: "user", botId: null },
            { scope: "bot", bot: { is: { userId: actor.userId, spaceId: actor.spaceId } } },
          ],
        }
      : {}),
  };
}
