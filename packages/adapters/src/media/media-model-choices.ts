import type { SecretStore } from "@rakazo/adapter-kit";
import type {
  MediaModelChoice,
  MediaModelRole,
  MediaModelRoleView,
  MediaModelsView,
} from "@rakazo/contracts";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { ModelRoleTarget, PrismaClient } from "@rakazo/db";
import { getModelRole, updateModelRole } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { parseModelSecret } from "../models/model-secret.js";
import { looksLikeImageModelId } from "../providers/media/openai-compatible/openai-compatible-media.js";
import { isMediaModelId } from "./images-api.js";
import type { MediaModelOption } from "./media-models.js";
import type { MediaConnection } from "./media-sources.js";
import {
  mediaChoice,
  mediaConnections,
  pickCompatibleDefaultImageModel,
  ROLE_KIND,
} from "./media-sources.js";

type ChoiceClient = Pick<
  PrismaClient,
  "userModelCredential" | "userModelRoleChoice" | "spaceModelRoleChoice"
> &
  Partial<Pick<PrismaClient, "secret">>;

/** A media model that is not one the connection offers for that media. */
export class MediaModelUnavailableError extends ClientError {
  constructor() {
    super(
      "BAD_REQUEST",
      "This model is not available on that connection.",
      "media_model_unavailable",
    );
    this.name = "MediaModelUnavailableError";
  }
}

async function compatibleConnectionImageModels(
  prisma: ChoiceClient,
  userId: string,
  connection: MediaConnection,
  secretStore: Pick<SecretStore, "load"> | undefined,
): Promise<{ models: MediaModelOption[]; preferredDefault?: string }> {
  let enabledIds: string[] = [];
  if (secretStore && connection.secretId && prisma.secret?.findFirst) {
    const row = await bestEffort(
      "read compatible media secret",
      prisma.secret.findFirst({
        where: { id: connection.secretId, userId, spaceId: null },
      }),
    );
    if (row) {
      const plaintext = await bestEffort(
        "decrypt compatible media secret",
        secretStore.load(row.ciphertext, row.id),
      );
      if (plaintext) {
        try {
          const parsed = parseModelSecret(plaintext);
          if (parsed.kind === "openai_compatible") {
            enabledIds = parsed.enabledModelIds ?? [];
          }
        } catch {
          // Unreadable secret falls back to static defaults.
        }
      }
    }
  }
  const uniqueIds = [
    ...new Set(enabledIds.map((id) => id.trim()).filter((id) => isMediaModelId(id))),
  ];
  const sortedIds = [
    ...uniqueIds.filter((id) => looksLikeImageModelId(id)),
    ...uniqueIds.filter((id) => !looksLikeImageModelId(id)),
  ];
  return {
    models: sortedIds.map((id) => ({ id, label: id })),
    preferredDefault: pickCompatibleDefaultImageModel(enabledIds),
  };
}

/**
 * The connection's models for the media, its default first when the list leaves it out.
 * `listed` is false when the catalog could not be read, leaving only the default.
 */
async function offeredModels(
  role: MediaModelRole,
  connection: MediaConnection,
  extra?: { prisma: ChoiceClient; userId: string; secretStore?: Pick<SecretStore, "load"> },
): Promise<{ models: MediaModelOption[]; listed: boolean; preferredDefault?: string }> {
  const list = connection.media[ROLE_KIND[role]];
  if (!list) return { models: [], listed: true };
  const read = await bestEffort(`read the ${role} model catalog`, list.models());
  const baseModels = read ?? [];
  const defaults = baseModels.some((model) => model.id === list.defaultModel.id)
    ? baseModels
    : [list.defaultModel, ...baseModels];
  if (role !== "image" || connection.provider !== OPENAI_COMPATIBLE_PROVIDER_ID || !extra) {
    return { models: defaults, listed: read !== undefined };
  }
  const dynamic = await compatibleConnectionImageModels(
    extra.prisma,
    extra.userId,
    connection,
    extra.secretStore,
  );
  const seen = new Set(dynamic.models.map((item) => item.id));
  return {
    models: [...dynamic.models, ...defaults.filter((item) => !seen.has(item.id))],
    listed: true,
    preferredDefault: dynamic.preferredDefault,
  };
}

async function roleView(
  role: MediaModelRole,
  connections: MediaConnection[],
  chosen: { credentialId?: string; modelId: string } | null,
  extra: { prisma: ChoiceClient; userId: string; secretStore?: Pick<SecretStore, "load"> },
): Promise<MediaModelRoleView> {
  const offering = connections.filter((connection) => connection.media[ROLE_KIND[role]]);
  const lists = await Promise.all(
    offering.map(async (connection) => {
      const offered = await offeredModels(role, connection, extra);
      return {
        connection,
        models: offered.models,
        preferredDefault: offered.preferredDefault,
      };
    }),
  );
  const options = lists.flatMap(({ connection, models }) =>
    models.map((model) => ({
      credentialId: connection.id,
      modelId: model.id,
      label: model.label,
      provider: connection.provider,
      connectionLabel: connection.label,
    })),
  );
  const choice = mediaChoice(role, connections, chosen);
  if (!choice) return { options, selected: null };
  const explicitMatch = Boolean(
    chosen && offering.some((connection) => connection.id === chosen.credentialId),
  );
  const dynamicDefault = !explicitMatch
    ? lists.find((item) => item.connection.id === choice.connection.id)?.preferredDefault
    : undefined;
  const selected = {
    credentialId: choice.connection.id,
    modelId: dynamicDefault ?? choice.model,
  };
  // A chosen model a catalog no longer lists stays visible as what bots still use.
  if (
    !options.some(
      (option) =>
        option.credentialId === selected.credentialId && option.modelId === selected.modelId,
    )
  )
    options.unshift({
      ...selected,
      label: selected.modelId,
      provider: choice.connection.provider,
      connectionLabel: choice.connection.label,
    });
  return { options, selected };
}

/** The image and video models the member's own connections offer, and the ones bots use. */
export async function mediaModelsView(
  prisma: ChoiceClient,
  target: ModelRoleTarget,
  secretStore?: Pick<SecretStore, "load">,
): Promise<MediaModelsView> {
  const [connections, image, video] = await Promise.all([
    mediaConnections(prisma, target.userId),
    getModelRole(prisma, target, "image"),
    getModelRole(prisma, target, "video"),
  ]);
  const extra = { prisma, userId: target.userId, secretStore };
  const [imageView, videoView] = await Promise.all([
    roleView("image", connections, image.primary, extra),
    roleView("video", connections, video.primary, extra),
  ]);
  return { image: imageView, video: videoView };
}

/** Saves the member's model for one kind of media, which must be one its connection offers. */
export async function setMediaModel(
  prisma: PrismaClient,
  target: { userId: string; spaceId: string; scope?: ModelRoleTarget["scope"] },
  role: MediaModelRole,
  choice: MediaModelChoice,
  secretStore?: Pick<SecretStore, "load">,
): Promise<void> {
  const connection = (await mediaConnections(prisma, target.userId)).find(
    (item) => item.id === choice.credentialId,
  );
  if (!connection?.media[ROLE_KIND[role]]) throw new MediaModelUnavailableError();
  if (connection.provider === OPENAI_COMPATIBLE_PROVIDER_ID) {
    if (!isMediaModelId(choice.modelId)) throw new MediaModelUnavailableError();
  } else {
    const { models, listed } = await offeredModels(role, connection, {
      prisma,
      userId: target.userId,
      secretStore,
    });
    // While the catalog is unreadable, a pick from an earlier list is kept rather than refused.
    if (
      listed
        ? !models.some((model) => model.id === choice.modelId)
        : !isMediaModelId(choice.modelId)
    )
      throw new MediaModelUnavailableError();
  }
  await updateModelRole(prisma, target, role, {
    primary: {
      provider: connection.provider,
      modelId: choice.modelId,
      credentialId: connection.id,
    },
    backups: [],
  });
}
