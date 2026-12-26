import type { Readable } from "node:stream";
import {
  DefaultAzureCredential,
  ManagedIdentityCredential,
} from "@azure/identity";
import {
  BlobSASPermissions,
  BlobServiceClient,
  type BlobSASSignatureValues,
  type ContainerClient,
  SASProtocol,
  StorageSharedKeyCredential,
  type UserDelegationKey,
  generateBlobSASQueryParameters,
} from "@azure/storage-blob";
import type {
  EgressPolicy,
  ObjectStore,
  ObjectStoreGetResult,
  SignedReadUrl,
  SignedReadUrlOptions,
} from "@rag/core";
import {
  ObjectNotFoundError,
  ObjectStoreError,
  ValidationError,
  azureEndpoints,
  isLoopbackHost,
} from "@rag/core";
import { attachmentDisposition, storeFailure } from "./provider-shared.js";

/** Back-dates every SAS start so a client with a slow clock can use it. */
const CLOCK_SKEW_MS = 5 * 60_000;
/**
 * How long a requested user-delegation key is valid: well past the longest
 * link TTL (3600 s) plus the skew margin, so a link at that TTL never forces a
 * refresh, and a link that shares a key requested a moment earlier still fits
 * inside it. The key never leaves the process, and each link is still bounded
 * by its own `se`, so a longer key grants nothing more.
 */
const DELEGATION_KEY_LIFETIME_MS = 2 * 60 * 60_000;
const EGRESS_POLICY_NAME = "ragEgressPolicy";

export interface AzureBlobObjectStoreOptions {
  /** `https://<account>.blob.core.windows.net`; unused with a connection string. */
  accountUrl: string;
  container: string;
  auth: "managed-identity" | "connection-string";
  /** User-assigned identity; unset = system-assigned or the default chain. */
  managedIdentityClientId?: string;
  /**
   * Entra token scope for managed identity (`azureEndpoints(AZURE_CLOUD)
   * .storageScope`). Unset = the public cloud's.
   */
  storageScope?: string;
  /** Only with `auth: "connection-string"` (Azurite in dev and tests). */
  connectionString?: string;
  /** Prepended to every logical key. */
  keyPrefix: string;
  /** The process's one allow-list; every storage request's host must be on it. */
  egressPolicy: EgressPolicy;
  /** Test seam: the clock signed links are dated from. */
  now?: () => Date;
  /** Test seam: a prebuilt client (the egress policy is still attached to it). */
  serviceClient?: BlobServiceClient;
}

/**
 * An {@link ObjectStore} on Azure Blob Storage (or Azurite in local dev).
 * Keys are LOGICAL: `keyPrefix` is applied here, as in `S3ObjectStore`. The
 * container must already exist; the app never creates it.
 *
 * Auth: managed identity (`ManagedIdentityCredential` for a configured client
 * id, else `DefaultAzureCredential`), or, for dev, a connection string.
 *
 * Egress: the host the client will dial (`accountUrl`, or in connection-string
 * mode the endpoint the SDK read from the string) is checked at construction,
 * and every request, including any redirect the SDK follows, is checked again
 * by a pipeline policy just before it is sent. Identity token requests go
 * through `@azure/identity`'s own client and are not storage requests.
 *
 * Signed links: a user-delegation SAS (managed identity) or an account-key SAS
 * (connection string), read-only and scoped to one blob. A link never outlives
 * the delegation key that signed it.
 *
 * Provider errors never escape: a missing blob is `ObjectNotFoundError`, any
 * other failure `ObjectStoreError` (the SDK error kept only as `cause`).
 */
export class AzureBlobObjectStore implements ObjectStore {
  readonly location: string;
  private readonly client: BlobServiceClient;
  private readonly containerClient: ContainerClient;
  private readonly container: string;
  private readonly keyPrefix: string;
  private readonly auth: AzureBlobObjectStoreOptions["auth"];
  private readonly egressPolicy: EgressPolicy;
  private readonly now: () => Date;
  /** Loopback (Azurite) only: there is no TLS, so links allow http too. */
  private readonly allowHttp: boolean;
  private delegationKey: UserDelegationKey | undefined;
  private pendingDelegationKey: Promise<UserDelegationKey> | undefined;

  constructor(opts: AzureBlobObjectStoreOptions) {
    this.container = opts.container;
    this.keyPrefix = opts.keyPrefix;
    this.auth = opts.auth;
    this.egressPolicy = opts.egressPolicy;
    this.now = opts.now ?? (() => new Date());
    const client = opts.serviceClient ?? buildServiceClient(opts);
    // `client.url` is the endpoint the SDK will dial; in connection-string
    // mode that is the string's BlobEndpoint (or what the SDK derives), not
    // `accountUrl`. Never echo it: in SAS mode it carries the token.
    this.egressPolicy.assertAllowed(client.url);
    attachEgressPolicy(client, this.egressPolicy);
    this.client = client;
    this.containerClient = client.getContainerClient(opts.container);
    this.location = `azure-blob://${client.accountName}/${opts.container}`;
    this.allowHttp = isLoopbackHost(new URL(client.url).hostname);
  }

  private fullKey(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  async put(key: string, body: Buffer, contentType?: string): Promise<void> {
    try {
      await this.containerClient
        .getBlockBlobClient(this.fullKey(key))
        .uploadData(body, {
          blobHTTPHeaders: { blobContentType: contentType },
        });
    } catch (err) {
      throw storeFailure(err);
    }
  }

  async get(key: string): Promise<ObjectStoreGetResult> {
    let res;
    try {
      res = await this.containerClient
        .getBlobClient(this.fullKey(key))
        .download();
    } catch (err) {
      throw isBlobNotFound(err) ? new ObjectNotFoundError() : storeFailure(err);
    }
    if (!res.readableStreamBody) {
      throw new ObjectStoreError(new Error("Azure download returned no body"));
    }
    // In Node the SDK's body is a Readable (its retriable download stream).
    return {
      body: res.readableStreamBody as Readable,
      contentType: res.contentType,
      contentLength: res.contentLength,
    };
  }

  async delete(key: string): Promise<void> {
    try {
      await this.containerClient
        .getBlobClient(this.fullKey(key))
        .deleteIfExists();
    } catch (err) {
      throw storeFailure(err);
    }
  }

  /**
   * A read-only SAS link to one blob. `expiresAt` is the link's `se`
   * exactly: the instant is taken once, in whole seconds (a SAS carries no
   * milliseconds), and used for both.
   */
  async createSignedReadUrl(
    key: string,
    opts: SignedReadUrlOptions,
  ): Promise<SignedReadUrl> {
    const ttl = opts.expiresInSeconds;
    if (!Number.isInteger(ttl) || ttl <= 0) {
      throw new ValidationError("expiresInSeconds must be a positive integer");
    }
    const nowMs = Math.floor(this.now().getTime() / 1000) * 1000;
    const expiresOn = new Date(nowMs + ttl * 1000);
    const blobName = this.fullKey(key);
    const values = {
      containerName: this.container,
      blobName,
      permissions: BlobSASPermissions.parse("r"),
      protocol: this.allowHttp ? SASProtocol.HttpsAndHttp : SASProtocol.Https,
      startsOn: new Date(nowMs - CLOCK_SKEW_MS),
      expiresOn,
      contentDisposition:
        opts.downloadFilename === undefined
          ? undefined
          : attachmentDisposition(opts.downloadFilename),
      contentType: opts.contentType,
    } satisfies BlobSASSignatureValues;
    try {
      const sas =
        this.auth === "managed-identity"
          ? await this.userDelegationSas(values, nowMs)
          : this.accountKeySas(values);
      const url = `${this.containerClient.getBlobClient(blobName).url}?${sas}`;
      // Signing skips the request pipeline; the caller will dial this URL.
      this.egressPolicy.assertAllowed(url);
      return { url, expiresAt: expiresOn };
    } catch (err) {
      throw storeFailure(err);
    }
  }

  private async userDelegationSas(
    values: BlobSASSignatureValues & { expiresOn: Date },
    nowMs: number,
  ): Promise<string> {
    const key = await this.delegationKeyFor(nowMs, values.expiresOn);
    // Never hand out a link that outlives the key that signed it.
    if (values.expiresOn.getTime() > key.signedExpiresOn.getTime()) {
      throw new ObjectStoreError(
        new Error("signed link would outlive its delegation key"),
      );
    }
    return generateBlobSASQueryParameters(
      values,
      key,
      this.client.accountName,
    ).toString();
  }

  /**
   * The cached delegation key, refreshed first when less than the link's TTL
   * plus the clock-skew margin of it remains. Concurrent callers share one
   * in-flight request; a failed request is not cached. A caller that joined
   * someone else's request re-checks the key against its own link end (the
   * service may grant less than asked) and requests its own key if needed.
   */
  private async delegationKeyFor(
    nowMs: number,
    linkExpiresOn: Date,
  ): Promise<UserDelegationKey> {
    const cached = this.delegationKey;
    // Equivalent to: key life left >= TTL + 5 minutes.
    if (
      cached &&
      cached.signedExpiresOn.getTime() >=
        linkExpiresOn.getTime() + CLOCK_SKEW_MS
    ) {
      return cached;
    }
    const shared = this.pendingDelegationKey;
    const key = await (shared ?? this.requestDelegationKey(nowMs));
    if (
      shared === undefined ||
      key.signedExpiresOn.getTime() >= linkExpiresOn.getTime()
    ) {
      return key;
    }
    return this.requestDelegationKey(nowMs);
  }

  /** Start (or join) the one in-flight key request. */
  private requestDelegationKey(nowMs: number): Promise<UserDelegationKey> {
    this.pendingDelegationKey ??= this.client
      .getUserDelegationKey(
        new Date(nowMs - CLOCK_SKEW_MS),
        new Date(nowMs + DELEGATION_KEY_LIFETIME_MS),
      )
      .then((key) => {
        this.delegationKey = key;
        return key;
      })
      .finally(() => {
        this.pendingDelegationKey = undefined;
      });
    return this.pendingDelegationKey;
  }

  private accountKeySas(values: BlobSASSignatureValues): string {
    const credential = this.client.credential;
    if (!(credential instanceof StorageSharedKeyCredential)) {
      // A SAS-token connection string has no key to sign with.
      throw new ObjectStoreError(
        new Error("connection string carries no account key"),
      );
    }
    return generateBlobSASQueryParameters(values, credential).toString();
  }
}

function buildServiceClient(
  opts: AzureBlobObjectStoreOptions,
): BlobServiceClient {
  if (opts.auth === "connection-string") {
    if (!opts.connectionString) {
      throw new ValidationError(
        "OBJECT_STORE_AZURE_AUTH=connection-string requires " +
          "OBJECT_STORE_AZURE_CONNECTION_STRING.",
      );
    }
    try {
      return BlobServiceClient.fromConnectionString(opts.connectionString);
    } catch {
      // The SDK's message can quote the string; never pass it on.
      throw new ValidationError(
        "OBJECT_STORE_AZURE_CONNECTION_STRING could not be read by the Azure SDK.",
      );
    }
  }
  const credential = opts.managedIdentityClientId
    ? new ManagedIdentityCredential({ clientId: opts.managedIdentityClientId })
    : new DefaultAzureCredential();
  // The SDK defaults the token audience to the public cloud's storage scope.
  return new BlobServiceClient(opts.accountUrl, credential, {
    audience: opts.storageScope ?? azureEndpoints("public").storageScope,
  });
}

/** The slice of the SDK's core request pipeline the egress policy needs. */
interface CorePipeline {
  addPolicy(
    policy: {
      name: string;
      sendRequest(
        request: { url: string },
        next: (request: { url: string }) => Promise<unknown>,
      ): Promise<unknown>;
    },
    options: { afterPhase: "Sign" },
  ): void;
}

/**
 * Check every outgoing request's host. The SDK exposes no public hook for a
 * per-request policy, so this reaches the core pipeline the client (and every
 * container/blob client derived from it) shares. It runs after signing and
 * after the redirect policy, so it sees each hop on the wire. If an SDK
 * upgrade moves the pipeline, construction fails rather than run unchecked.
 */
function attachEgressPolicy(
  client: BlobServiceClient,
  egressPolicy: EgressPolicy,
): void {
  const pipeline = (
    client as unknown as {
      storageClientContext?: { pipeline?: Partial<CorePipeline> };
    }
  ).storageClientContext?.pipeline;
  if (typeof pipeline?.addPolicy !== "function") {
    throw new Error(
      "Azure Blob client exposes no request pipeline for the egress check",
    );
  }
  pipeline.addPolicy(
    {
      name: EGRESS_POLICY_NAME,
      sendRequest(request, next) {
        egressPolicy.assertAllowed(request.url);
        return next(request);
      },
    },
    { afterPhase: "Sign" },
  );
}

/**
 * A missing blob, and only that: Azure Storage names it with the error code
 * `BlobNotFound` (the `x-ms-error-code` header, which the SDK puts in
 * `details.errorCode`, and the XML body's `<Code>`, which it puts in `code`;
 * a bodiless reply fills only the former). Any other 404 (a missing
 * container, a wrong endpoint path, a proxy's 404 with no code) is not proof
 * the object is gone, and callers treat not-found as terminal, so it is a
 * store failure.
 */
function isBlobNotFound(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: unknown; details?: { errorCode?: unknown } };
  return (e.details?.errorCode ?? e.code) === "BlobNotFound";
}
