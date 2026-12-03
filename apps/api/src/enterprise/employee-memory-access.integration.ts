// Isolated regression test: no production records or credentials.
import assert from "node:assert/strict";
import { memoryRoutes } from "../routes/memory.js";
import { redactOutputForEmployee } from "./dto-redaction.js";
import { employeeMemoryScope } from "./employee-memory-access.js";
import type { EnterpriseAccessContext } from "./license-gate.js";

const actor = { userId: "employee", spaceId: "own-space" };
const access: EnterpriseAccessContext = {
  role: "employee",
  isEmployee: true,
  isAdmin: false,
  licenseId: "license",
  organizationId: "org",
  licenseStatus: "active",
  expiresAt: null,
  maxDevices: 1,
};
const context = { actor, enterprise: access };
const date = new Date("2026-11-29T00:00:00Z");
const docs = [
  {
    id: "own-shared",
    spaceId: actor.spaceId,
    userId: actor.userId,
    scope: "user",
    botId: null,
    path: "MEMORY.md",
    content: "Employee preferences",
    revision: 1,
    updatedAt: date,
    bot: null,
  },
  {
    id: "own-bot",
    spaceId: actor.spaceId,
    userId: actor.userId,
    scope: "bot",
    botId: "own-bot-id",
    path: "notes.md",
    content: "Employee bot memory",
    revision: 1,
    updatedAt: date,
    bot: { userId: actor.userId, spaceId: actor.spaceId },
  },
  {
    id: "admin-shared",
    spaceId: actor.spaceId,
    userId: "admin",
    scope: "user",
    botId: null,
    path: "secret.md",
    content: "ADMIN_MEMORY_CANARY",
    revision: 1,
    updatedAt: date,
    bot: null,
  },
  {
    id: "admin-bot",
    spaceId: actor.spaceId,
    userId: actor.userId,
    scope: "bot",
    botId: "admin-bot-id",
    path: "protected.md",
    content: "ADMIN_BOT_CANARY",
    revision: 1,
    updatedAt: date,
    bot: { userId: "admin", spaceId: actor.spaceId },
  },
  {
    id: "other-space",
    spaceId: "other-space",
    userId: actor.userId,
    scope: "user",
    botId: null,
    path: "other.md",
    content: "OTHER_SPACE_CANARY",
    revision: 1,
    updatedAt: date,
    bot: null,
  },
];
type Where = Record<string, unknown>;
type DocRecord = Record<string, unknown> & { bot?: DocRecord | null };
function matches(doc: DocRecord, where: Where): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === "OR" && Array.isArray(value))
      return value.some((item) => matches(doc, item as Where));
    if (key === "AND" && Array.isArray(value))
      return value.every((item) => matches(doc, item as Where));
    if (key === "bot" && value && typeof value === "object" && "is" in value)
      return !!doc.bot && matches(doc.bot, (value as { is: Where }).is);
    return doc[key] === value;
  });
}
let writes = 0,
  removes = 0;
const memory = {
  commit: async (req: { path: string; content: string }) => {
    writes++;
    return { id: "own-bot", path: req.path, revision: 2, content: req.content };
  },
  remove: async () => {
    removes++;
    return { removed: true };
  },
  read: async (req: { scope: string; botId?: string }) => ({
    documents: docs
      .filter(
        (d) =>
          d.spaceId === actor.spaceId &&
          d.scope === req.scope &&
          (!req.botId || d.botId === req.botId),
      )
      .map((d) => ({ ...d, updatedAt: date.toISOString() })),
  }),
};
const prisma = {
  memoryDocument: {
    findMany: async ({ where }: { where: Where }) => docs.filter((d) => matches(d, where)),
    findFirst: async ({ where }: { where: Where }) => docs.find((d) => matches(d, where)) ?? null,
  },
  bot: {
    findFirst: async ({ where }: { where: Where }) =>
      where.id === "own-bot-id" ? { id: where.id } : null,
  },
};
const handler = { handler: (fn: unknown) => fn };
const namespace = new Proxy({}, { get: () => handler });
const authed = new Proxy({}, { get: () => namespace });
const routes = memoryRoutes({
  deps: { prisma, memory },
  repos: { getBot: async () => ({}) },
  authed,
} as never).memory as unknown as Record<
  string,
  (args: { context: typeof context; input: object }) => Promise<unknown>
>;
const call = (method: string, input: object) => routes[method]!({ context, input });
assert.deepEqual(employeeMemoryScope(actor, false), { spaceId: actor.spaceId });
const list = (await call("list", {})) as Array<{ id: string; content?: string }>;
assert.deepEqual(
  list.map((d) => d.id),
  ["own-shared", "own-bot"],
);
const visible = redactOutputForEmployee(access, ["memory", "list"], list) as Array<{
  content?: string;
}>;
assert.equal(visible[0]?.content, "Employee preferences");
assert.equal(visible[1]?.content, "Employee bot memory");
assert(!JSON.stringify(visible).includes("ADMIN"));
process.stdout.write("PASS 1: correct owner + space filter and intact required memory content\n");
const selected = await call("list", { botId: "admin-bot-id" });
assert.deepEqual(selected, []);
const output = redactOutputForEmployee(access, ["memory", "update"], {
  ...list[1],
  instructions: "SECRET",
  skills: [{ content: "SECRET_SKILL" }],
}) as { content?: string };
assert.equal(output.content, "Employee bot memory");
assert(!JSON.stringify(output).includes("SECRET"));
assert.equal(
  (
    redactOutputForEmployee(access, ["agentSkills", "get"], {
      content: "SECRET_SKILL",
    }) as { content?: string }
  ).content,
  undefined,
);
process.stdout.write(
  "PASS 2: protected admin bot still inaccessible; generic Skill redaction unchanged\n",
);
for (const documentId of ["admin-shared", "admin-bot", "other-space"]) {
  await assert.rejects(call("update", { documentId, content: "tamper", expectedRevision: 1 }));
  await assert.rejects(call("remove", { documentId }));
}
assert.equal(writes, 0);
assert.equal(removes, 0);
const updated = await call("update", {
  documentId: "own-bot",
  content: "New note",
  expectedRevision: 1,
});
assert.equal(
  (redactOutputForEmployee(access, ["memory", "update"], updated) as { content?: string }).content,
  "New note",
);
await call("remove", { documentId: "own-bot" });
assert.equal(writes, 1);
assert.equal(removes, 1);
process.stdout.write("PASS 3: own save/remove works; foreign IDs rejected without writes\n");
const exported = (await call("exportMarkdown", {})) as string;
assert(exported.includes("Employee preferences") && exported.includes("Employee bot memory"));
assert(!exported.includes("CANARY"));
process.stdout.write("PASS 4: memory export remains owner-scoped\n");
const budget = await call("budget", { botId: "own-bot-id" });
assert(!JSON.stringify(budget).includes("secret.md"));
await assert.rejects(call("budget", { botId: "admin-bot-id" }));
process.stdout.write("PASS 5: own bot memory budget; foreign bot denied\n");
