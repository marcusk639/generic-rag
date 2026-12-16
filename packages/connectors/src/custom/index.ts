import type { Readable } from "node:stream";
import type { Logger } from "pino";
import {
  type Connector,
  type ConnectorListOptions,
  type ConnectorListResult,
  ObjectNotFoundError,
  type ObjectStore,
  type SourceDocument,
  ValidationError,
} from "@rag/core";

/**
 * A file staged for ingestion via the browser upload path. Storage-agnostic:
 * the original bytes live in the object store under `storageKey`; this record
 * is the metadata the API persisted. `@rag/connectors` stays free of any
 * database dependency — the worker supplies an {@link UploadStagingStore}
 * implementation backed by `@rag/db`.
 */
export interface StagedUpload {
  /** Stable id; becomes the ingested document's `externalId`. */
  externalId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  /** Object-store key the original bytes were written under. */
  storageKey: string;
  /** ISO timestamp the file was uploaded (used as the document modifiedAt). */
  uploadedAt: string;
}

/**
 * Port the worker implements (backed by the `pending_uploads` table). Keeps the
 * connector decoupled from the database and trivially unit-testable with a fake.
 */
export interface UploadStagingStore {
  /**
   * Atomically claim up to `limit` pending uploads for the source (oldest
   * first), marking them consumed so a later sync does not re-ingest them.
   */
  claim(sourceId: string, limit: number): Promise<StagedUpload[]>;
  /** Fetch a single staged upload by external id (retry/reprocess). */
  get(sourceId: string, externalId: string): Promise<StagedUpload | null>;
  /**
   * Mark claimed uploads whose object is missing as "failed": terminal, a
   * re-upload is the remedy. Only rows this claim consumed are touched.
   */
  markFailed(sourceId: string, externalIds: string[]): Promise<void>;
  /**
   * Return claimed uploads to "pending" so the next sync claims them again.
   * Used when a page fails before any of its documents were handed on.
   */
  release(sourceId: string, externalIds: string[]): Promise<void>;
}

/** Default page size when the caller does not cap `maxItems`. */
const DEFAULT_PAGE_SIZE = 50;

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/**
 * Ingests browser-uploaded files staged by `POST /sources/:id/documents`.
 *
 * Unlike the external-system connectors (SharePoint, Drive, …), the "source"
 * here is our own staging area: a `custom` source's pending uploads. `list()`
 * claims a batch, reads each file's bytes from the object store, and yields
 * SourceDocuments for the normal parse → chunk → embed pipeline. There are no
 * deltas and no server cursor — claiming consumes rows, so successive calls
 * naturally drain the queue. `list()` still returns a progress token (one of the
 * uploads it just claimed) as `nextCursor` on a full page: the `nextCursor` contract
 * reserves `null` for "no more pages", and the worker aborts a run that ends
 * with done=false on an unchanged cursor. The token is never read back.
 *
 * Constructed directly by the worker (NOT via `createConnector`, which rejects
 * the `custom` kind) so it can be handed the staging store + object store.
 */
export class CustomConnector implements Connector {
  readonly kind = "custom";

  constructor(
    private readonly sourceId: string,
    private readonly store: UploadStagingStore,
    private readonly objectStore: ObjectStore | null,
    private readonly logger: Logger,
  ) {}

  async validate(): Promise<void> {
    // Uploaded originals are stored so cited documents can be downloaded; an
    // upload source cannot function without an object store. Fail loud on the
    // first job rather than silently dropping every uploaded file.
    if (!this.objectStore) {
      throw new ValidationError(
        "custom (upload) source requires an object store; none is configured",
      );
    }
  }

  async list(options?: ConnectorListOptions): Promise<ConnectorListResult> {
    const limit = options?.maxItems ?? DEFAULT_PAGE_SIZE;
    const claimed = await this.store.claim(this.sourceId, limit);
    const outcomes = await Promise.allSettled(
      claimed.map((upload) => this.toDocument(upload)),
    );
    const { documents, missing, failure } = partition(claimed, outcomes);
    await this.markMissingFailed(missing);
    if (failure) {
      await this.releaseUnprocessed(claimed, missing, failure.uploadId);
      throw failure.outcome.reason;
    }
    this.logger.info(
      {
        sourceId: this.sourceId,
        claimed: claimed.length,
        skipped: missing.length,
      },
      "custom connector claimed staged uploads",
    );
    // A short page means the queue is drained. Returning done=false on an exact
    // full page costs at most one extra empty list() call — harmless.
    // An empty claim is drained even if a caller passed maxItems <= 0.
    const done = claimed.length < limit || claimed.length === 0;
    const last = claimed[claimed.length - 1];
    const nextCursor =
      !done && last ? `${last.uploadedAt}#${last.externalId}` : null;
    return { documents, nextCursor, done };
  }

  async fetch(externalId: string): Promise<SourceDocument> {
    const upload = await this.store.get(this.sourceId, externalId);
    if (!upload) {
      throw new ValidationError(
        `no staged upload ${externalId} for source ${this.sourceId}`,
      );
    }
    return this.toDocument(upload);
  }

  /**
   * `claim` has already consumed the whole batch, so one upload whose object
   * is missing is skipped rather than failing the page and dropping its
   * siblings, and is marked "failed" so its row no longer says "ingested". If
   * that write fails the page still proceeds: the rows stay "ingested", as
   * before. Logs only the source and upload ids: filenames can be sensitive,
   * and the write error itself is not logged because a driver error can echo
   * row values.
   */
  private async markMissingFailed(missing: string[]): Promise<void> {
    if (missing.length === 0) return;
    const fields = { sourceId: this.sourceId, uploadIds: missing };
    this.logger.warn(fields, "staged upload objects missing; marked failed");
    await this.store.markFailed(this.sourceId, missing).catch(() => {
      this.logger.error(fields, "could not mark skipped uploads failed");
    });
  }

  /**
   * A non-not-found read failure (provider outage, network) fails the page, so
   * none of its documents reach the pipeline. Release every claimed row that
   * was not marked failed back to "pending" so the next sync retries it
   * instead of losing it. A failed release is logged (ids only) and the
   * page's own error is still the one thrown.
   */
  private async releaseUnprocessed(
    claimed: StagedUpload[],
    missing: string[],
    failedUploadId: string,
  ): Promise<void> {
    const skip = new Set(missing);
    const ids = claimed.map((u) => u.externalId).filter((id) => !skip.has(id));
    // Name the upload that failed the page (id only: filenames can be
    // sensitive, and the provider error text is never logged), so an object
    // that can never be read is findable rather than silently retried.
    this.logger.error(
      {
        sourceId: this.sourceId,
        uploadId: failedUploadId,
        released: ids.length,
      },
      "staged upload could not be read; page released back to pending",
    );
    if (ids.length === 0) return;
    await this.store.release(this.sourceId, ids).catch(() => {
      this.logger.error(
        { sourceId: this.sourceId, uploadIds: ids },
        "could not release claimed uploads after a failed page",
      );
    });
  }

  private async toDocument(upload: StagedUpload): Promise<SourceDocument> {
    if (!this.objectStore) {
      // Unreachable: `validate()` runs first and throws. Keeps the type checker
      // honest without a non-null assertion.
      throw new ValidationError("object store not configured");
    }
    const object = await this.objectStore.get(upload.storageKey);
    const content = await streamToBuffer(object.body);
    return {
      externalId: upload.externalId,
      title: upload.filename,
      modifiedAt: upload.uploadedAt,
      mimeType: upload.mimeType,
      content,
      metadata: {
        title: upload.filename,
        mimeType: upload.mimeType,
        sizeBytes: upload.sizeBytes,
      },
    };
  }
}

/**
 * Split a claimed batch's read outcomes: documents read, ids whose object is
 * missing (`ObjectNotFoundError`), and the first other failure, if any.
 */
function partition(
  claimed: StagedUpload[],
  outcomes: PromiseSettledResult<SourceDocument>[],
): {
  documents: SourceDocument[];
  missing: string[];
  failure: { outcome: PromiseRejectedResult; uploadId: string } | undefined;
} {
  const documents: SourceDocument[] = [];
  const missing: string[] = [];
  let failure: { outcome: PromiseRejectedResult; uploadId: string } | undefined;
  for (const [i, outcome] of outcomes.entries()) {
    if (outcome.status === "fulfilled") {
      documents.push(outcome.value);
    } else if (outcome.reason instanceof ObjectNotFoundError) {
      missing.push(claimed[i]!.externalId);
    } else {
      failure ??= { outcome, uploadId: claimed[i]!.externalId };
    }
  }
  return { documents, missing, failure };
}
