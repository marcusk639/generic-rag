import { ManagedIdentityCredential } from "@azure/identity";
import { MemoryStorageV2 } from "@microsoft/agents-hosting";
import type { StorageV2 } from "@microsoft/agents-hosting";
import { BlobsStorageV2 } from "@microsoft/agents-hosting-storage-blob";
import type { BotStateSettings } from "./config.js";
import type { Logger } from "./logger.js";

/**
 * The one storage the bot keeps all state in: the SDK's sign-in state (the
 * activity awaiting `signin/tokenExchange`), conversation history and the
 * token-exchange claims (Task E2).
 *
 * With settings: `BlobsStorageV2` on the container URL (agents-hosting-storage-blob
 * 1.10.2 `blobsStorage.ts`: the container name is used only with a connection
 * string; with a URL and a credential it builds a `ContainerClient(url, ...)`,
 * so the URL must be the container's). The credential is the managed identity
 * and the token audience is the cloud profile's storage scope (D-40); the
 * SDK's pinned @azure/storage-blob 12.31 accepts `audience` in its pipeline
 * options. Every replica shares it, and its ETag versions back the
 * expected-version writes in `history.ts` and the SDK's own sign-in writes.
 *
 * Without settings (local dev, `BOT_STATE_CONTAINER_URL` unset): in-process
 * `MemoryStorageV2`, which a restart loses and a second replica cannot see.
 */
export function createBotStorage(
  settings: BotStateSettings | null,
  logger: Logger,
): StorageV2 {
  if (!settings) {
    logger.warn(
      "Teams bot: BOT_STATE_CONTAINER_URL is unset; state is in-process, so run one replica only",
    );
    return new MemoryStorageV2();
  }
  const credential = new ManagedIdentityCredential({
    clientId: settings.managedIdentityClientId,
  });
  logger.info(
    { container: settings.containerName },
    "Teams bot: state in Blob storage",
  );
  return new BlobsStorageV2(
    settings.containerName,
    undefined,
    { storagePipelineOptions: { audience: settings.storageScope } },
    settings.containerUrl,
    credential,
  );
}
