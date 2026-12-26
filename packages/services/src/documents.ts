import type { Readable } from "node:stream";
import {
  enforcedAclPrincipals,
  isSourceAllowed,
  NotFoundError,
  ObjectNotFoundError,
  OriginalTooLargeError,
  sanitizeMetadata,
  SignedUrlUnavailableError,
  ValidationError,
  type AuthorizationScope,
  type DocumentMetadata,
  type ObjectStore,
} from "@rag/core";
import {
  getDocument,
  getDocumentLabel,
  isDocumentReadableBy,
  isDocumentServable,
} from "@rag/db";
import { assertAuditCallerArgument, type AuditCaller } from "./audit.js";
import type { ServiceDeps } from "./deps.js";
import {
  recordDownloadAudit,
  recordIssuedLinkAudit,
  type DownloadAuditEvent,
} from "./download-audit.js";

/**
 * Fetch a full document row by id. Transport-agnostic core of
 * GET /documents/:id and the `get_document` MCP tool.
 *
 * Confidentiality boundary (P1b): a scoped caller must not be able to read — or
 * even confirm the existence of — a document outside its enforced source set.
 * A forbidden source is treated EXACTLY like a missing id (same `NotFoundError`)
 * so the two cases are indistinguishable to the caller.
 *
 * PII boundary (P2): the stored `metadata` jsonb carries email author/from/to/
 * subject and connector `extra`. The allowlist is applied before the row leaves
 * the service.
 */
export async function getDocumentById(
  deps: ServiceDeps,
  id: string,
  scope: AuthorizationScope,
) {
  const row = await readableDocument(deps, id, scope);
  const label = await getDocumentLabel(deps.db, id);
  // The label's and the ACL's internal columns stay internal; only the
  // label's NAME is returned.
  const {
    labelId: _labelId,
    gateLabelIds: _gateLabelIds,
    quarantinedAt: _quarantinedAt,
    quarantineReason: _quarantineReason,
    aclMode: _aclMode,
    aclSyncedAt: _aclSyncedAt,
    ...rest
  } = row;
  return {
    ...rest,
    metadata: sanitizeMetadata(row.metadata as DocumentMetadata, label),
    ...(label ? { sensitivityLabel: label.name } : {}),
  };
}

/**
 * The row, if `scope` may read it (its source AND, for a `document`-mode row,
 * its per-document ACL) AND the current label policy serves it. Out of
 * scope, not granted, unservable (label refused, retired, never-allow, or
 * quarantined) and missing are the same `NotFoundError`, so a caller cannot
 * tell a withheld document from a missing one. Source scope is checked first,
 * so an out-of-scope id costs no further query.
 */
async function readableDocument(
  deps: ServiceDeps,
  id: string,
  scope: AuthorizationScope,
) {
  const row = await getDocument(deps.db, id);
  if (
    !row ||
    !isSourceAllowed(scope, row.sourceId) ||
    !(await isDocumentReadableBy(deps.db, id, enforcedAclPrincipals(scope))) ||
    !(await isDocumentServable(deps.db, id, deps.neverAllowLabels))
  ) {
    throw new NotFoundError(`Document ${id} not found`);
  }
  return row;
}

/** The original bytes + headers needed to serve a document download. */
export interface DocumentDownload {
  body: Readable;
  contentType: string;
  filename: string;
  contentLength?: number;
}

/** A time-limited link to a document's original, fetched straight from storage. */
export interface DocumentDownloadLink {
  /** A bearer credential: never logged and never written to `audit_log`. */
  url: string;
  expiresAt: Date;
  filename: string;
  contentType: string;
  sizeBytes: number | null;
}

/**
 * Resolve a document's ORIGINAL file bytes for download, enforcing the SAME
 * confidentiality boundary as `getDocumentById` (see `resolveStoredOriginal`).
 * When `maxBytes` is given, a known size over it (`original_size_bytes`, else
 * the store's `contentLength`) is `OriginalTooLargeError`; an unknown size is
 * left to the caller to guard while reading. A store's `ObjectNotFoundError`
 * is the same 404 as a never-stored original; `ObjectStoreError` propagates.
 *
 * Every attempt writes one `download` row to `audit_log`, refusals included.
 * Transport-agnostic core of GET /documents/:id/download.
 */
export async function getDocumentDownload(
  deps: ServiceDeps,
  id: string,
  scope: AuthorizationScope,
  caller: AuditCaller,
  opts: { maxBytes?: number } = {},
): Promise<DocumentDownload> {
  return auditedFetch(
    deps,
    id,
    scope,
    caller,
    "download",
    async ({ row, store }) => {
      const { maxBytes } = opts;
      if (exceeds(row.originalSizeBytes, maxBytes)) {
        throw new OriginalTooLargeError(maxBytes!);
      }
      const obj = await store.get(row.storageKey).catch((err: unknown) => {
        if (err instanceof ObjectNotFoundError) {
          throw new NotFoundError(notStoredMessage(id));
        }
        throw err;
      });
      if (
        row.originalSizeBytes == null &&
        exceeds(obj.contentLength, maxBytes)
      ) {
        obj.body.destroy();
        throw new OriginalTooLargeError(maxBytes!);
      }
      return {
        body: obj.body,
        contentType:
          row.mimeType || obj.contentType || "application/octet-stream",
        filename: sanitizeDownloadFilename(row.title),
        contentLength: obj.contentLength ?? row.originalSizeBytes ?? undefined,
      };
    },
  );
}

/**
 * Longest signed-URL lifetime for a document under per-document ACL
 * (`acl_mode = 'document'`). A SAS cannot be revoked per user, so the link
 * outlives a revoked grant by up to its lifetime; this bounds that window.
 */
export const DOCUMENT_ACL_LINK_MAX_SECONDS = 300;

/**
 * Issue a signed, read-only link to a document's original, under the SAME
 * access decision as `getDocumentDownload` (`resolveStoredOriginal`), so the
 * two can never disagree about who may have a file. The link lives for the
 * configured `signedUrlTtlSeconds` (at most DOCUMENT_ACL_LINK_MAX_SECONDS under
 * a per-document ACL); `expiresInSeconds` may only shorten it.
 * Links disabled, or a store that cannot sign, is `SignedUrlUnavailableError`.
 *
 * Every attempt writes one `download_link` row; the URL is never stored.
 * Fetches made with the link go straight to storage and are not audited here.
 */
export async function getDocumentDownloadLink(
  deps: ServiceDeps,
  id: string,
  scope: AuthorizationScope,
  caller: AuditCaller,
  opts: { expiresInSeconds?: number } = {},
): Promise<DocumentDownloadLink> {
  return auditedFetch(
    deps,
    id,
    scope,
    caller,
    "download_link",
    async ({ row, store }) => {
      const configured = deps.signedUrlTtlSeconds;
      if (configured == null || !store.createSignedReadUrl) {
        throw new SignedUrlUnavailableError();
      }
      const filename = sanitizeDownloadFilename(row.title);
      const contentType = row.mimeType || "application/octet-stream";
      // Under a per-document ACL a revoked reader keeps a link until it
      // expires, so cap it; the caller may still ask for less.
      const ceiling =
        row.aclMode === "document"
          ? Math.min(configured, DOCUMENT_ACL_LINK_MAX_SECONDS)
          : configured;
      const signed = await store.createSignedReadUrl(row.storageKey, {
        expiresInSeconds: linkLifetime(ceiling, opts.expiresInSeconds),
        downloadFilename: filename,
        contentType,
      });
      return {
        url: signed.url,
        expiresAt: signed.expiresAt,
        filename,
        contentType,
        sizeBytes: row.originalSizeBytes ?? null,
      };
    },
  );
}

/** The configured lifetime, or a shorter one the caller asked for. */
function linkLifetime(configured: number, requested: number | undefined) {
  if (requested === undefined) return configured;
  if (!Number.isInteger(requested) || requested <= 0) {
    throw new ValidationError("expiresInSeconds must be a positive integer");
  }
  return Math.min(requested, configured);
}

function exceeds(size: number | null | undefined, maxBytes?: number) {
  return maxBytes !== undefined && size != null && size > maxBytes;
}

function notStoredMessage(id: string) {
  return `Original file for document ${id} is not available for download`;
}

type StoredOriginal = {
  row: Awaited<ReturnType<typeof readableDocument>> & { storageKey: string };
  store: ObjectStore;
};

/**
 * The one access decision for an original, shared by inline and link
 * delivery. Out of scope, unservable and missing are `readableDocument`'s
 * `NotFoundError`; a redacted original, one never stored (pre-storage ingest,
 * a failed upload) and storage now disabled are the not-stored
 * `NotFoundError`. Both are 404s, so a scoped caller cannot probe.
 */
async function resolveStoredOriginal(
  deps: ServiceDeps,
  id: string,
  scope: AuthorizationScope,
): Promise<StoredOriginal> {
  const row = await readableDocument(deps, id, scope);
  // A document whose identifiers were redacted at ingest must never be served
  // as its raw original — ingestion also clears its storage, this is the
  // second, independent check.
  const redactedCount = (row.metadata as Record<string, unknown> | undefined)
    ?.redactedIdentifierCount;
  const { storageKey } = row;
  if (
    !storageKey ||
    !deps.objectStore ||
    (typeof redactedCount === "number" && redactedCount > 0)
  ) {
    throw new NotFoundError(notStoredMessage(id));
  }
  return { row: { ...row, storageKey }, store: deps.objectStore };
}

/**
 * Run one original-file fetch under the shared access decision and write its
 * audit row: `ok` once `deliver` returns, else `error` with the thrown code.
 * The source is recorded only once the document was admitted.
 */
async function auditedFetch<T>(
  deps: ServiceDeps,
  id: string,
  scope: AuthorizationScope,
  caller: AuditCaller,
  endpoint: DownloadAuditEvent["endpoint"],
  deliver: (original: StoredOriginal) => Promise<T>,
): Promise<T> {
  assertAuditCallerArgument(caller);
  const event = { caller, endpoint, documentId: id };
  let sourceId: string | null = null;
  let result: T;
  try {
    const original = await resolveStoredOriginal(deps, id, scope);
    sourceId = original.row.sourceId;
    result = await deliver(original);
  } catch (error) {
    recordDownloadAudit(deps, { ...event, sourceId, outcome: "error", error });
    throw error;
  }
  if (endpoint === "download_link") {
    // A link is a bearer credential whose fetches are never audited: its row
    // is written before the URL leaves, or the URL does not leave.
    await recordIssuedLinkAudit(deps, {
      ...event,
      endpoint,
      sourceId,
      outcome: "ok",
    });
  } else {
    recordDownloadAudit(deps, { ...event, sourceId, outcome: "ok" });
  }
  return result;
}

/**
 * Make a document title safe for a `Content-Disposition: attachment; filename`
 * header: strip CR/LF (header-injection), quotes, and path separators; collapse
 * to a bounded fallback when empty.
 */
function sanitizeDownloadFilename(title: string): string {
  const cleaned = title
    .replace(/[\r\n"]/g, "")
    .replace(/[/\\]/g, "_")
    .trim();
  // Cut by code point, not UTF-16 unit: slicing through a surrogate pair
  // leaves half an emoji, which no header encoder can percent-encode.
  const cut = Array.from(cleaned).slice(0, 200).join("");
  return cut.length > 0 ? cut : "document";
}
