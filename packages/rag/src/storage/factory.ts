import { createHash } from "node:crypto";
import type {
  AzureCloud,
  EgressPolicy,
  ObjectStore,
  ObjectStoreConfig,
} from "@rag/core";
import { ValidationError, azureEndpoints } from "@rag/core";
import { AzureBlobObjectStore } from "./azure-blob-object-store.js";
import { S3ObjectStore } from "./s3-object-store.js";

/** What every object-store provider is built with. */
export interface ObjectStoreFactoryDeps {
  /** The process's one `EGRESS_ALLOWED_HOSTS` policy, checked on every request. */
  egressPolicy: EgressPolicy;
  logger?: { warn(o: object, m: string): void };
  /** AZURE_CLOUD (`config.cloud.azure`): the Blob token scope. Default public. */
  azureCloud?: AzureCloud;
}

/**
 * Build the configured object store, or `null` when storage is disabled
 * (`provider: "none"`). A `null` store means originals are not persisted — the
 * ingestion pipeline skips the upload and the download route returns 404.
 * A store whose host is not on the egress allow-list throws `EgressError`
 * here, so it stops startup rather than failing every upload later.
 *
 * Adding a new backend:
 *   1. Implement `ObjectStore` in a new file under storage/
 *   2. Add a case here
 *   3. Add its variant to ObjectStoreConfigSchema in @rag/core
 *      (packages/core/src/object-store-config.ts)
 */
export function createObjectStore(
  cfg: ObjectStoreConfig,
  deps: ObjectStoreFactoryDeps,
): ObjectStore | null {
  switch (cfg.provider) {
    case "none":
      return null;
    case "s3":
      return new S3ObjectStore({
        bucket: cfg.bucket,
        region: cfg.region,
        endpoint: cfg.endpoint,
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
        forcePathStyle: cfg.forcePathStyle,
        keyPrefix: cfg.keyPrefix,
        egressPolicy: deps.egressPolicy,
      });
    case "azure-blob":
      return new AzureBlobObjectStore({
        accountUrl: cfg.accountUrl,
        container: cfg.container,
        auth: cfg.auth,
        managedIdentityClientId: cfg.managedIdentityClientId,
        connectionString: cfg.connectionString,
        keyPrefix: cfg.keyPrefix,
        egressPolicy: deps.egressPolicy,
        storageScope: azureEndpoints(deps.azureCloud ?? "public").storageScope,
      });
    default: {
      // Exhaustiveness check — adding a provider to the schema surfaces here.
      const _exhaustive: never = cfg;
      throw new ValidationError(
        `unknown OBJECT_STORE_PROVIDER: ${String((_exhaustive as { provider: unknown }).provider)}`,
      );
    }
  }
}

/**
 * Deterministic LOGICAL storage key for a document's original bytes. Keyed by
 * `(sourceId, externalId)` so re-ingesting the same file overwrites the same
 * object (idempotent). The externalId is hashed because it can contain
 * characters that are awkward in object keys (e.g. the SharePoint `drive:item`
 * separator).
 */
export function documentStorageKey(
  sourceId: string,
  externalId: string,
): string {
  const hash = createHash("sha256").update(externalId).digest("hex");
  return `sources/${sourceId}/${hash}`;
}
