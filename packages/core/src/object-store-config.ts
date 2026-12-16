import { z } from "zod";
import type { Config } from "./config-schema.js";
import { isLoopbackHost } from "./config-screen.js";
import { ValidationError } from "./errors.js";

/**
 * Original-document storage config (OBJECT_STORE_*), kept out of config.ts so
 * that file stays under the size cap. `loadConfig` calls `objectStoreFromEnv`
 * to fill the schema input, then `assertObjectStoreConfig` on the parsed
 * result. Messages name env vars and never echo a value: connection strings
 * and keys carry credentials.
 */

/** Default inline cap for MCP original-file delivery: 25 MiB, the upload limit. */
export const DEFAULT_MCP_MAX_ORIGINAL_BYTES = 26_214_400;

const TTL_MESSAGE =
  "OBJECT_STORE_SIGNED_URL_TTL_SECONDS must be a whole number of seconds from 30 to 3600";
const BUCKET_MESSAGE =
  "OBJECT_STORE_BUCKET is required when OBJECT_STORE_PROVIDER=s3";
const ACCOUNT_URL_MESSAGE =
  "OBJECT_STORE_AZURE_ACCOUNT_URL is required when OBJECT_STORE_PROVIDER=azure-blob " +
  "and must be an http(s) URL (https://<account>.blob.core.windows.net, or an Azurite URL)";
const CONTAINER_MESSAGE =
  "OBJECT_STORE_AZURE_CONTAINER is required when OBJECT_STORE_PROVIDER=azure-blob";

/**
 * Time-limited download links, shared by every provider. Off by default: a
 * signed link is a bearer credential, so an operator opts in.
 */
export const SignedUrlConfigSchema = z.object({
  enabled: z
    .boolean({ error: "OBJECT_STORE_SIGNED_URLS must be true or false" })
    .default(false),
  ttlSeconds: z
    .number({ error: TTL_MESSAGE })
    .int(TTL_MESSAGE)
    .min(30, TTL_MESSAGE)
    .max(3600, TTL_MESSAGE)
    .default(300),
});
export type SignedUrlConfig = z.infer<typeof SignedUrlConfigSchema>;

/**
 * Where original document bytes are persisted so cited documents can be
 * downloaded later. `none` (default) stores nothing and downloads return 404;
 * `s3` targets any S3-compatible store (AWS S3, MinIO, GCS S3-mode);
 * `azure-blob` targets Azure Blob Storage (or Azurite in local dev).
 */
export const ObjectStoreConfigSchema = z.discriminatedUnion(
  "provider",
  [
    z.object({
      provider: z.literal("none"),
      signedUrls: SignedUrlConfigSchema,
    }),
    z.object({
      provider: z.literal("s3"),
      bucket: z.string({ error: BUCKET_MESSAGE }).min(1, BUCKET_MESSAGE),
      endpoint: z
        .string()
        .url("OBJECT_STORE_ENDPOINT must be an absolute URL")
        .optional(),
      region: z.string().default("us-east-1"),
      accessKeyId: z.string().optional(),
      secretAccessKey: z.string().optional(),
      // Path-style addressing is required by most S3-compatible stores
      // (e.g. MinIO); virtual-hosted style is AWS-only.
      forcePathStyle: z.boolean().default(true),
      // Optional prefix applied to every object key (e.g. "originals/").
      keyPrefix: z.string().default(""),
      signedUrls: SignedUrlConfigSchema,
    }),
    z.object({
      provider: z.literal("azure-blob"),
      accountUrl: z.url({ protocol: /^https?$/, error: ACCOUNT_URL_MESSAGE }),
      container: z
        .string({ error: CONTAINER_MESSAGE })
        .min(1, CONTAINER_MESSAGE),
      auth: z
        .enum(["managed-identity", "connection-string"], {
          error:
            "OBJECT_STORE_AZURE_AUTH must be managed-identity or connection-string",
        })
        .default("managed-identity"),
      // User-assigned identity; unset = system-assigned or the default chain.
      managedIdentityClientId: z.string().optional(),
      // Only with auth=connection-string; meant for Azurite in dev and tests.
      connectionString: z.string().optional(),
      keyPrefix: z.string().default(""),
      signedUrls: SignedUrlConfigSchema,
    }),
  ],
  { error: "OBJECT_STORE_PROVIDER must be none, s3 or azure-blob" },
);
export type ObjectStoreConfig = z.infer<typeof ObjectStoreConfigSchema>;

/** "true"/"false" to a boolean; blank is unset; anything else is left for the schema to reject. */
function envBoolean(raw: string | undefined): boolean | string | undefined {
  if (!raw) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  return raw;
}

/**
 * The raw `objectStore` schema input, from OBJECT_STORE_* env vars. Blank
 * values count as unset (Compose passes `${VAR:-}` as an empty string),
 * except OBJECT_STORE_FORCE_PATH_STYLE, where blank still parses as false
 * (preserved pre-azure behaviour; compose.prod.yml defaults it to `true`).
 * Only the selected provider's fields are read.
 */
export function objectStoreFromEnv(env: NodeJS.ProcessEnv): unknown {
  const provider = env.OBJECT_STORE_PROVIDER || "none";
  const signedUrls = {
    enabled: envBoolean(env.OBJECT_STORE_SIGNED_URLS),
    ttlSeconds: env.OBJECT_STORE_SIGNED_URL_TTL_SECONDS
      ? Number(env.OBJECT_STORE_SIGNED_URL_TTL_SECONDS)
      : undefined,
  };
  const keyPrefix = env.OBJECT_STORE_KEY_PREFIX || undefined;
  if (provider === "s3") {
    return {
      provider,
      bucket: env.OBJECT_STORE_BUCKET || undefined,
      endpoint: env.OBJECT_STORE_ENDPOINT || undefined,
      region: env.OBJECT_STORE_REGION || undefined,
      accessKeyId: env.OBJECT_STORE_ACCESS_KEY_ID || undefined,
      secretAccessKey: env.OBJECT_STORE_SECRET_ACCESS_KEY || undefined,
      forcePathStyle:
        env.OBJECT_STORE_FORCE_PATH_STYLE !== undefined
          ? env.OBJECT_STORE_FORCE_PATH_STYLE === "true"
          : undefined,
      keyPrefix,
      signedUrls,
    };
  }
  if (provider === "azure-blob") {
    return {
      provider,
      accountUrl: env.OBJECT_STORE_AZURE_ACCOUNT_URL || undefined,
      container: env.OBJECT_STORE_AZURE_CONTAINER || undefined,
      auth: env.OBJECT_STORE_AZURE_AUTH || undefined,
      managedIdentityClientId: env.OBJECT_STORE_AZURE_CLIENT_ID || undefined,
      connectionString: env.OBJECT_STORE_AZURE_CONNECTION_STRING || undefined,
      keyPrefix,
      signedUrls,
    };
  }
  return { provider, signedUrls };
}

const BLOB_ENDPOINT_PREFIX = "BlobEndpoint=";

/**
 * True when `s` holds a C0 control character, DEL, or U+2028/U+2029. The SDK
 * reads a value with `.*` (no `s` flag), which stops at a line terminator,
 * while `new URL` strips tab/LF/CR; refusing these characters up front keeps
 * the two from reading different hosts out of the same text.
 */
function hasControlCharacter(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

/**
 * Keys that switch the SDK to development storage: it then ignores the
 * string's BlobEndpoint and can route through DevelopmentStorageProxyUri.
 * Matched as a case-insensitive prefix of the trimmed element, like
 * `blobEndpointOf`, so no spelling slips past.
 */
const DEV_STORAGE_KEYS = [
  "usedevelopmentstorage",
  "developmentstorageproxyuri",
];

function usesDevelopmentStorage(connectionString: string): boolean {
  return connectionString
    .split(";")
    .map((element) => element.trim().toLowerCase())
    .some((element) => DEV_STORAGE_KEYS.some((k) => element.startsWith(k)));
}

/**
 * The connection string's single `BlobEndpoint` value, or an error. The Azure
 * SDK (`getValueInConnString` in @azure/storage-blob) splits on `;`, takes
 * the FIRST trimmed element that starts with `BlobEndpoint` (a case-sensitive
 * prefix match on the whole element, so `BlobEndpointX=…` qualifies), and
 * reads its value with an unanchored `BlobEndpoint=(.*)`. Here every element
 * whose trimmed, lower-cased text starts with `blobendpoint` counts, there
 * must be exactly one, and it must start exactly with `BlobEndpoint=` (which
 * also refuses a segment with no `=`), so both sides pick the same element.
 * They read the same value from it only because the caller has already
 * refused control characters and U+2028/U+2029 (`hasControlCharacter`); this
 * function assumes that. Never echoes the string.
 */
export function blobEndpointOf(
  connectionString: string,
): { endpoint: string | undefined } | { error: string } {
  const elements = connectionString
    .split(";")
    .map((element) => element.trim())
    .filter((element) => element.toLowerCase().startsWith("blobendpoint"));
  if (elements.length > 1) {
    return { error: "sets BlobEndpoint more than once" };
  }
  const [element] = elements;
  if (element === undefined) return { endpoint: undefined };
  if (!element.startsWith(BLOB_ENDPOINT_PREFIX)) {
    return { error: "must set the endpoint as exactly `BlobEndpoint=<url>`" };
  }
  return { endpoint: element.slice(BLOB_ENDPOINT_PREFIX.length) };
}

/** True for a URL whose host is loopback; false for anything unparseable. */
function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Cross-field rules. Every half-configured or contradictory combination
 * throws: signed links with nothing to sign, a connection string beside
 * managed identity (which would silently go unused), an ambiguous
 * BlobEndpoint or a connection string with control characters, or, in
 * production, a plain-http account URL, development-storage keys or account
 * keys (production authenticates with identity over https; only a loopback
 * Azurite BlobEndpoint is exempt).
 */
export function assertObjectStoreConfig(
  cfg: ObjectStoreConfig,
  environment: Config["environment"],
): void {
  if (cfg.provider === "none" && cfg.signedUrls.enabled) {
    throw new ValidationError(
      "OBJECT_STORE_SIGNED_URLS=true requires an object store: set " +
        "OBJECT_STORE_PROVIDER=s3 or azure-blob, or unset OBJECT_STORE_SIGNED_URLS.",
    );
  }
  if (cfg.provider !== "azure-blob") return;
  const production = environment === "production";
  if (
    production &&
    new URL(cfg.accountUrl).protocol !== "https:" &&
    !isLoopbackUrl(cfg.accountUrl)
  ) {
    throw new ValidationError(
      "OBJECT_STORE_AZURE_ACCOUNT_URL must be https:// in production " +
        "(plain http is accepted only for a loopback Azurite host).",
    );
  }
  if (cfg.auth === "managed-identity") {
    if (cfg.connectionString) {
      throw new ValidationError(
        "OBJECT_STORE_AZURE_CONNECTION_STRING is set but " +
          "OBJECT_STORE_AZURE_AUTH=managed-identity: set " +
          "OBJECT_STORE_AZURE_AUTH=connection-string to use it, or unset it.",
      );
    }
    return;
  }
  if (!cfg.connectionString) {
    throw new ValidationError(
      "OBJECT_STORE_AZURE_AUTH=connection-string requires " +
        "OBJECT_STORE_AZURE_CONNECTION_STRING.",
    );
  }
  if (hasControlCharacter(cfg.connectionString)) {
    throw new ValidationError(
      "OBJECT_STORE_AZURE_CONNECTION_STRING must not contain line breaks or " +
        "other control characters.",
    );
  }
  const blob = blobEndpointOf(cfg.connectionString);
  if ("error" in blob) {
    throw new ValidationError(
      `OBJECT_STORE_AZURE_CONNECTION_STRING ${blob.error}.`,
    );
  }
  if (production && usesDevelopmentStorage(cfg.connectionString)) {
    throw new ValidationError(
      "OBJECT_STORE_AZURE_CONNECTION_STRING must not set UseDevelopmentStorage " +
        "or DevelopmentStorageProxyUri in production (the SDK then ignores " +
        "BlobEndpoint and may route through the proxy). Set BlobEndpoint to " +
        "the loopback Azurite URL instead.",
    );
  }
  if (production && !isLoopbackUrl(blob.endpoint)) {
    throw new ValidationError(
      "OBJECT_STORE_AZURE_AUTH=connection-string is refused in production " +
        "unless the connection string's BlobEndpoint is a loopback host " +
        "(Azurite). Use OBJECT_STORE_AZURE_AUTH=managed-identity: production " +
        "authenticates with an identity, never account keys.",
    );
  }
}
