import { ORPCError } from "@orpc/server";
import {
  accountVaultSpaces,
  defaultVaultItemTitle,
  forgetBotSecret,
  importedLoginValue,
  isSecretAlreadySaved,
  LoginAlreadySavedError,
  listVaultItems,
  listVaultItemUses,
  newVaultItemName,
  normalizeSecretDestination,
  pageUrlOrigin,
  refreshProviderLogins,
  relabelVaultItem,
  revealBotSecret,
  SpaceVaultNotInUseError,
  storeBotSecret,
  VaultFullError,
  VaultItemRefusedError,
  VaultRetryError,
} from "@rakazo/adapters";
import type {
  Actor,
  BotSecretMetadata,
  SettingsScope,
  VaultImportInput,
  VaultImportReason,
  VaultImportResult,
  VaultPutInput,
} from "@rakazo/contracts";
import {
  BotAvatarSetSchema,
  BotSecretAuth,
  noneSkipped,
  VaultPolicy,
  vaultImportLogin,
  vaultImportOrigin,
} from "@rakazo/contracts";
import { retry } from "@rakazo/core";
import { recordSecurityEvent, runAsSystem, settingsTarget } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { requireIdentityConfirmation } from "../auth/identity-confirmation.js";
import type { RouterDeps } from "../router.js";
import { assertNotEmployee } from "../threads/thread-target.js";
import type { RouterContext } from "./context.js";

function vaultScope(actor: Actor, vault?: SettingsScope, everySpace?: boolean) {
  return {
    userId: actor.userId,
    spaceId: actor.spaceId,
    vault,
    ...(everySpace ? { everySpace } : {}),
  };
}

/**
 * Save a vault item. One without a name is new and gets a free name from its title. One already
 * saved under the name keeps its value when none is given, so its title or note can change alone.
 */
async function saveVaultCredential(
  deps: RouterDeps,
  scope: ReturnType<typeof vaultScope>,
  input: Pick<
    VaultPutInput,
    "destination" | "value" | "title" | "note" | "policy" | "allBots" | "botIds" | "alsoOn"
  >,
) {
  const { name } = input.destination;
  const bots = { allBots: input.allBots, botIds: input.botIds };
  if (input.value === undefined) {
    if (!name) throw new ORPCError("BAD_REQUEST", { message: "A new item needs its value" });
    const labels = {
      title: input.title,
      note: input.note,
      policy: input.policy,
      bots,
      alsoOn: input.alsoOn,
    };
    if (!(await relabelVaultItem(deps.prisma, scope, name, labels))) {
      throw new ORPCError("NOT_FOUND", { message: "Credential not found" });
    }
    return vaultItemDto(deps, scope, name);
  }
  const { value } = input;
  // A pasted page URL is saved under its site. One with a username or password is left
  // as typed, so the origin rule turns it down and the person can fix it.
  const site = pageUrlOrigin(input.destination.origin, { allowUserinfo: false, maxLength: 2048 });
  const store = (itemName: string, createOnly: boolean) =>
    storeBotSecret({
      prisma: deps.prisma,
      secretStore: deps.secrets,
      scope,
      destination: { ...input.destination, name: itemName, ...(site ? { origin: site } : {}) },
      plaintext: value,
      title: input.title,
      note: input.note,
      policy: input.policy,
      bots,
      alsoOn: input.alsoOn,
      createOnly,
    });
  if (name) {
    await store(name, false);
    return vaultItemDto(deps, scope, name);
  }
  const base = input.title || defaultVaultItemTitle(input.destination, value);
  const fresh = await createVaultItem(deps, scope, base, input.destination.auth.type, (item) =>
    store(item, true),
  );
  return vaultItemDto(deps, scope, fresh);
}

/**
 * A new item is named from its title. It is only ever created, so another save that took the
 * same name a moment earlier is never replaced; this one takes the next free name.
 */
async function createVaultItem(
  deps: RouterDeps,
  scope: ReturnType<typeof vaultScope>,
  base: string,
  type: string,
  store: (name: string) => Promise<unknown>,
): Promise<string> {
  return retry(
    async () => {
      const fresh = await newVaultItemName(deps.prisma, scope, base, type);
      await store(fresh);
      return fresh;
    },
    { attempts: 3, delayMs: 0, retryable: isSecretAlreadySaved },
  );
}

/** Save each login read from an export as a new item, one at a time under the vault lock. */
async function importVaultLogins(
  deps: RouterDeps,
  actor: Actor,
  input: VaultImportInput,
): Promise<VaultImportResult> {
  // Resolved here, so each event names the vault the logins went to.
  const vault = await settingsTarget(deps.prisma, actor, "credentials", input.scope);
  const scope = vaultScope(actor, vault);
  const skipped = noneSkipped();
  let added = 0;
  const usernames = new Map<string, string>();
  // Once a login doesn't fit, nor does any after it, so they are counted without asking again.
  let full = false;
  const notSaved: VaultImportResult["notSaved"] = [];
  const skip = (index: number, reason: VaultImportReason) => {
    skipped[reason]++;
    notSaved.push({ index, reason });
  };
  for (const [index, row] of input.rows.entries()) {
    // Read as a site the way the app reads an export, so the same site is found already saved.
    const origin = vaultImportOrigin(row.origin);
    if (!origin) skip(index, "notHttps");
    else if (!row.password) skip(index, "noPassword");
    else if (full) skip(index, "limit");
    else {
      const destination = { origin, auth: { type: "login" as const } };
      try {
        const plaintext = importedLoginValue(vaultImportLogin(row));
        const base = row.title || defaultVaultItemTitle(destination, plaintext);
        await createVaultItem(deps, scope, base, "login", (item) =>
          storeBotSecret({
            prisma: deps.prisma,
            secretStore: deps.secrets,
            scope,
            destination: { ...destination, name: item },
            plaintext,
            title: row.title,
            createOnly: true,
            newLoginOnly: usernames,
            expectedDefaultVault: input.scope === undefined ? vault : undefined,
          }),
        );
        added++;
        await recordSecurityEvent({
          type: "credential.created",
          userId: actor.userId,
          spaceId: actor.spaceId,
          metadata: { procedure: "vault.import", kind: "vault_credential", scope: vault },
        });
      } catch (error) {
        if (error instanceof LoginAlreadySavedError) skip(index, "duplicate");
        else if (error instanceof VaultFullError) {
          full = true;
          skip(index, "limit");
        }
        // No login can be saved here, or a saved one may be this one and can't be read for now:
        // stop, as a retry is safe.
        else if (error instanceof SpaceVaultNotInUseError || error instanceof VaultRetryError)
          throw error;
        else if (error instanceof VaultItemRefusedError) skip(index, "invalid");
        else throw error;
      }
    }
  }
  return { added, skipped, notSaved };
}

async function vaultItemDto(
  deps: RouterDeps,
  scope: ReturnType<typeof vaultScope>,
  name: string,
): Promise<BotSecretMetadata> {
  const [row] = await listVaultItems(deps.prisma, deps.secrets, scope, name);
  if (!row) throw new ORPCError("CONFLICT", { message: "Credential was not saved" });
  return botSecretMetadataDto(row);
}

function botSecretMetadataDto(
  row: Awaited<ReturnType<typeof listVaultItems>>[number],
): BotSecretMetadata {
  const policy = VaultPolicy.catch("allow").parse(row.policy);
  // Unreadable or no-longer-storable destinations become auth:null so the owner UI stays remove-only.
  const parsed = BotSecretAuth.safeParse(row.auth);
  let auth: BotSecretMetadata["auth"] = null;
  if (parsed.success) {
    try {
      normalizeSecretDestination({ name: row.name, origin: row.origin, auth: parsed.data });
      auth = parsed.data;
    } catch {
      auth = null;
    }
  }
  return {
    name: row.name,
    origin: row.origin,
    auth,
    title: row.title,
    note: row.note,
    ...(row.preview ? { preview: row.preview } : {}),
    policy,
    allBots: row.allBots,
    botIds: row.botIds,
    ...(auth?.type === "login" ? { alsoOn: row.alsoOn ?? [] } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function botVaultRoutes(ctx: RouterContext) {
  const { deps, repos, authed } = ctx;
  return {
    vault: {
      list: authed.vault.list.handler(async ({ context, input }) => {
        assertNotEmployee(context.enterprise);
        const scope = vaultScope(context.actor, input?.scope, input?.everySpace);
        // The providers' items are mirrored as logins before the vault is shown.
        await bestEffort(
          "refresh provider logins",
          refreshProviderLogins(
            { prisma: deps.prisma, secretStore: deps.secrets, events: deps.events },
            scope,
          ),
        );
        const rows = await listVaultItems(deps.prisma, deps.secrets, scope);
        return rows.map(botSecretMetadataDto);
      }),
      bots: authed.vault.bots.handler(async ({ context }) => {
        assertNotEmployee(context.enterprise);
        // Limited to the Spaces the caller belongs to that use their account vault.
        const spaces = await runAsSystem("the bots an account vault item can be limited to", () =>
          accountVaultSpaces(deps.prisma, context.actor.userId),
        );
        return spaces.flatMap((space) =>
          space.bots.map((bot) => ({
            ...bot,
            avatarSet: BotAvatarSetSchema.safeParse(bot.avatarSet).data,
            spaceName: space.name,
          })),
        );
      }),
      put: authed.vault.put.handler(({ context, input }) => {
        assertNotEmployee(context.enterprise);
        return saveVaultCredential(
          deps,
          vaultScope(context.actor, input.scope, input.everySpace),
          input,
        );
      }),
      reveal: authed.vault.reveal.handler(async ({ context, input }) => {
        assertNotEmployee(context.enterprise);
        await requireIdentityConfirmation(deps.auth, context);
        // Resolved here, so the event names the vault that was read even when scope is omitted.
        const scope = await settingsTarget(deps.prisma, context.actor, "credentials", input.scope);
        const revealed = await revealBotSecret({
          prisma: deps.prisma,
          secretStore: deps.secrets,
          scope: vaultScope(context.actor, scope),
          name: input.name,
        });
        if (!revealed) throw new ORPCError("NOT_FOUND", { message: "Credential not found" });
        await recordSecurityEvent({
          type: "credential.revealed",
          userId: context.actor.userId,
          spaceId: context.actor.spaceId,
          metadata: {
            procedure: "vault.reveal",
            kind: "vault_credential",
            scope,
            name: input.name,
          },
        });
        return revealed;
      }),
      import: authed.vault.import.handler(({ context, input }) => {
        assertNotEmployee(context.enterprise);
        return importVaultLogins(deps, context.actor, input);
      }),
      activity: authed.vault.activity.handler(async ({ context, input }) => {
        assertNotEmployee(context.enterprise);
        const uses = await listVaultItemUses(
          deps.prisma,
          vaultScope(context.actor, input.scope),
          input.name,
        );
        if (!uses) throw new ORPCError("NOT_FOUND", { message: "Credential not found" });
        return uses;
      }),
      remove: authed.vault.remove.handler(async ({ context, input }) => {
        assertNotEmployee(context.enterprise);
        const { removed } = await forgetBotSecret(
          deps.prisma,
          vaultScope(context.actor, input.scope),
          input.name,
        );
        return { ok: true as const, removed };
      }),
    },
    botSecrets: {
      list: authed.botSecrets.list.handler(async ({ context, input }) => {
        assertNotEmployee(context.enterprise);
        await repos.getBot(context.actor, input.botId);
        const rows = await listVaultItems(deps.prisma, deps.secrets, vaultScope(context.actor));
        return rows.map(botSecretMetadataDto);
      }),
      put: authed.botSecrets.put.handler(async ({ context, input }) => {
        assertNotEmployee(context.enterprise);
        await repos.getBot(context.actor, input.botId);
        return saveVaultCredential(deps, vaultScope(context.actor), input);
      }),
      remove: authed.botSecrets.remove.handler(async ({ context, input }) => {
        assertNotEmployee(context.enterprise);
        await repos.getBot(context.actor, input.botId);
        const { removed } = await forgetBotSecret(
          deps.prisma,
          vaultScope(context.actor),
          input.name,
        );
        return { ok: true as const, removed };
      }),
    },
  };
}
