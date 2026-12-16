import type { Readable } from "node:stream";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type {
  EgressPolicy,
  ObjectStore,
  ObjectStoreGetResult,
  SignedReadUrl,
  SignedReadUrlOptions,
} from "@rag/core";
import { ObjectNotFoundError, ObjectStoreError } from "@rag/core";
import { attachmentDisposition, storeFailure } from "./provider-shared.js";

export interface S3ObjectStoreOptions {
  bucket: string;
  region: string;
  /** Custom endpoint for S3-compatible stores (MinIO, GCS S3-mode). */
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  /** Path-style addressing — required by most non-AWS S3-compatible stores. */
  forcePathStyle?: boolean;
  /** Optional prefix prepended to every object key. */
  keyPrefix?: string;
  /** The process's one allow-list; every storage request's host must be on it. */
  egressPolicy: EgressPolicy;
}

/**
 * An {@link ObjectStore} backed by any S3-compatible service. Used to persist
 * original document bytes so cited documents can be downloaded later.
 *
 * Keys are LOGICAL: the configured `keyPrefix` is applied transparently inside
 * this class, so callers pass and read back the same logical key regardless of
 * prefix changes.
 *
 * Egress: the host the client will dial is checked at construction (so a host
 * missing from `EGRESS_ALLOWED_HOSTS` stops startup), and again on every
 * request by a client middleware, after the endpoint is resolved and before
 * anything is sent. Credential lookups (instance metadata, STS) are not storage
 * requests and do not pass through it.
 *
 * Provider errors never escape: a missing object is `ObjectNotFoundError`, any
 * other failure `ObjectStoreError` (the SDK error kept only as `cause`).
 */
export class S3ObjectStore implements ObjectStore {
  readonly location: string;
  private readonly bucket: string;
  private readonly client: S3Client;
  private readonly keyPrefix: string;
  private readonly egressPolicy: EgressPolicy;

  constructor(opts: S3ObjectStoreOptions) {
    this.bucket = opts.bucket;
    this.location = `s3://${opts.bucket}`;
    this.keyPrefix = opts.keyPrefix ?? "";
    this.egressPolicy = opts.egressPolicy;
    const forcePathStyle = opts.forcePathStyle ?? true;
    this.egressPolicy.assertAllowed(
      `https://${s3Host(opts.bucket, opts.region, opts.endpoint, forcePathStyle)}`,
    );
    this.client = new S3Client({
      region: opts.region,
      endpoint: opts.endpoint,
      forcePathStyle,
      // When explicit static credentials are absent, fall back to the SDK's
      // default credential chain (env, instance profile, etc.).
      credentials:
        opts.accessKeyId && opts.secretAccessKey
          ? {
              accessKeyId: opts.accessKeyId,
              secretAccessKey: opts.secretAccessKey,
            }
          : undefined,
    });
    // `low` priority: after retry and signing, so every attempt is checked
    // against the hostname it is actually about to be sent to.
    this.client.middlewareStack.add(
      (next) => async (args) => {
        const req = args.request as { protocol?: string; hostname?: string };
        // A request without a hostname yields an unparseable URL: refused.
        this.egressPolicy.assertAllowed(
          `${req.protocol ?? "https:"}//${req.hostname ?? ""}`,
        );
        return next(args);
      },
      { step: "finalizeRequest", priority: "low", name: "ragEgressPolicy" },
    );
  }

  private fullKey(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  async put(key: string, body: Buffer, contentType?: string): Promise<void> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: this.fullKey(key),
          Body: body,
          ContentType: contentType,
        }),
      );
    } catch (err) {
      throw storeFailure(err);
    }
  }

  async get(key: string): Promise<ObjectStoreGetResult> {
    let res;
    try {
      res = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: this.fullKey(key) }),
      );
    } catch (err) {
      throw isNotFound(err) ? new ObjectNotFoundError() : storeFailure(err);
    }
    if (!res.Body) {
      throw new ObjectStoreError(new Error("S3 GetObject returned no body"));
    }
    // In the Node runtime the SDK's streaming body is a Node Readable.
    return {
      body: res.Body as unknown as Readable,
      contentType: res.ContentType,
      contentLength: res.ContentLength,
    };
  }

  async delete(key: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: this.fullKey(key),
        }),
      );
    } catch (err) {
      throw storeFailure(err);
    }
  }

  /**
   * Presign a GET locally (no request is made). A URL signed with temporary
   * credentials (instance role, default chain) stops working when those
   * credentials expire, even before `expiresAt`.
   */
  async createSignedReadUrl(
    key: string,
    opts: SignedReadUrlOptions,
  ): Promise<SignedReadUrl> {
    // SigV4 dates carry whole seconds. Sign at one whole-second instant and
    // report expiry from that same instant, so `expiresAt` is exactly when
    // the link stops working (X-Amz-Date + X-Amz-Expires).
    const signingDate = new Date(Math.floor(Date.now() / 1000) * 1000);
    const expiresAt = new Date(
      signingDate.getTime() + opts.expiresInSeconds * 1000,
    );
    try {
      const url = await getSignedUrl(
        this.client,
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: this.fullKey(key),
          ResponseContentDisposition:
            opts.downloadFilename === undefined
              ? undefined
              : attachmentDisposition(opts.downloadFilename),
          ResponseContentType: opts.contentType,
        }),
        { expiresIn: opts.expiresInSeconds, signingDate },
      );
      // Presigning skips the request middleware; the caller will dial this URL.
      this.egressPolicy.assertAllowed(url);
      return { url, expiresAt };
    } catch (err) {
      throw storeFailure(err);
    }
  }
}

/**
 * The host the client will dial, per the SDK's addressing rules: the custom
 * endpoint's host or the regional AWS host, prefixed with the bucket when
 * virtual-hosted style applies. A bucket that is not a plain DNS label (dots,
 * under 3 characters) makes the SDK fall back to path style. If this ever
 * disagrees with the SDK, the per-request middleware still refuses the real
 * host, so the error is a refusal, never an unchecked request.
 */
function s3Host(
  bucket: string,
  region: string,
  endpoint: string | undefined,
  forcePathStyle: boolean,
): string {
  let base = `s3.${region}.amazonaws.com`;
  if (endpoint !== undefined) {
    // An unparseable endpoint leaves an empty host, which `assertAllowed`
    // refuses without echoing the configured value.
    base = URL.canParse(endpoint) ? new URL(endpoint).hostname : "";
  }
  const virtualHosted =
    !forcePathStyle && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket);
  return virtualHosted ? `${bucket}.${base}` : base;
}

function isNotFound(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  // A missing bucket is also a 404, but it is misconfiguration or an outage,
  // never "this object is gone" (callers treat not-found as terminal).
  if (e.name === "NoSuchBucket") return false;
  return e.name === "NoSuchKey" || e.$metadata?.httpStatusCode === 404;
}
