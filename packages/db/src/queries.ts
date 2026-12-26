import { and, desc, eq, gt, gte, inArray, sql } from "drizzle-orm";
import type { Db } from "./client.js";
import {
  answerFeedback,
  auditLogShipperState,
  chunks,
  docsGapDigestRuns,
  documents,
  ingestLog,
  pendingUploads,
  sources,
  type DocsGapDigestRun,
  type DocsGapDigestSourceGroup,
  type NewAnswerFeedback,
  type NewChunk,
  type NewDocsGapDigestRun,
  type NewIngestLog,
  type NewPendingUpload,
  type NewSource,
  type PendingUpload,
  type Source,
} from "./schema.js";

// ============================================================================
// Liveness
// ============================================================================

/**
 * Cheap connectivity check for readiness probes. Throws if the DB pool can't
 * round-trip a `SELECT 1`. Exists so apps don't need to import drizzle-orm
 * directly just to run a one-off ping.
 */
export async function pingDb(db: Db): Promise<void> {
  await db.execute(sql`SELECT 1`);
}

// ============================================================================
// Sources
// ============================================================================

export async function createSource(db: Db, row: NewSource) {
  const [created] = await db.insert(sources).values(row).returning();
  if (!created) throw new Error("createSource: insert returned no row");
  return created;
}

export async function getSource(db: Db, id: string) {
  const [row] = await db.select().from(sources).where(eq(sources.id, id));
  return row;
}

export async function listSources(db: Db) {
  return db.select().from(sources).orderBy(sources.createdAt);
}

/**
 * Id and name of every source, oldest first. For the edge apps (web admin),
 * whose database role may not read `sources.config` or `cursor`
 * (`EDGE_SOURCES_COLUMNS`): never `listSources`, whose `SELECT *` it denies.
 */
export async function listSourceSummaries(
  db: Db,
): Promise<{ id: string; name: string }[]> {
  return db
    .select({ id: sources.id, name: sources.name })
    .from(sources)
    .orderBy(sources.createdAt);
}

/**
 * Permanently delete a source and all associated rows (documents, chunks,
 * ingestion_jobs, pending_uploads). All child tables carry
 * `ON DELETE CASCADE → sources`, so a single statement handles everything.
 *
 * Returns `true` when a row was found and deleted, `false` when no source with
 * that id exists — the caller decides whether that warrants an error.
 */
export interface PurgeSourceResult {
  /** False when no source with that id existed. */
  deleted: boolean;
  /**
   * Logical object-store keys of the documents this purge removed, for the
   * caller to delete from the bucket.
   *
   * Returned rather than deleted here because @rag/db must not depend on
   * ObjectStore, and because only this function can see the rows: the cascade
   * removes them, so the keys are unrecoverable a moment later. That is exactly
   * how 1,747 objects (~499 MB) were orphaned in production — the DB rows went
   * and nothing remembered which files had belonged to them.
   */
  storageKeys: string[];
}

export async function purgeSource(
  db: Db,
  id: string,
): Promise<PurgeSourceResult> {
  // Read the keys BEFORE the delete: `documents` has ON DELETE CASCADE to
  // `sources`, so after the delete there is nothing left to ask.
  const rows = await db
    .select({ storageKey: documents.storageKey })
    .from(documents)
    .where(eq(documents.sourceId, id));

  const deleted = await db
    .delete(sources)
    .where(eq(sources.id, id))
    .returning({ id: sources.id });

  return {
    deleted: deleted.length > 0,
    // Null for documents ingested before storage was enabled, or whose upload
    // failed — those have nothing to clean up.
    storageKeys: rows
      .map((r) => r.storageKey)
      .filter((k): k is string => k !== null),
  };
}

/**
 * Persist the delta cursor for a source. CURSOR ONLY — this no longer stamps
 * `lastSyncedAt`. It runs after every page of an ingestion run (including
 * intermediate pages of a multi-page sync), so it must NOT advance the
 * user-visible "last synced" signal mid-sync. `lastSyncedAt` is stamped exactly
 * once, on completion, via `markSourceSynced` (called from the worker).
 */
export async function updateSourceCursor(
  db: Db,
  id: string,
  cursor: string | null,
) {
  await db.update(sources).set({ cursor }).where(eq(sources.id, id));
}

/**
 * Stamp `lastSyncedAt = now()` for a source. Call this ONCE, when a sync
 * reaches its terminal/completed state — never per page. Decoupled from
 * `updateSourceCursor` so the per-page cursor write doesn't make the
 * "is it finished?" signal (surfaced via the MCP `list_sources` tool) lie by
 * advancing mid-sync.
 */
export async function markSourceSynced(db: Db, id: string) {
  await db
    .update(sources)
    .set({ lastSyncedAt: new Date() })
    .where(eq(sources.id, id));
}

// ============================================================================
// Documents
// ============================================================================

export async function getDocument(db: Db, id: string) {
  const [row] = await db.select().from(documents).where(eq(documents.id, id));
  return row;
}

/** One row of the corpus walk. `markdown` is omitted unless asked for — the
 *  full text of ~858 documents does not belong in memory by default. */
export interface DocumentSummary {
  id: string;
  sourceId: string;
  externalId: string;
  title: string;
  mimeType: string;
  sourceModifiedAt: Date | null;
  sizeBytes: number | null;
  /** SHA-256 of the parsed markdown. Lets a caller detect corpus drift. */
  contentHash: string;
  metadata: Record<string, unknown>;
  /** Present only when `includeMarkdown` was set. */
  markdown?: string;
}

export interface ListDocumentsOptions {
  /** Restrict to one source. Omit to walk every source. */
  sourceId?: string;
  /** Page size. Default 100. */
  limit?: number;
  /**
   * Keyset cursor — pass the previous page's last `id`. Keyset rather than
   * OFFSET so a long walk stays O(1) per page and cannot skip or repeat rows
   * if the table changes underneath it.
   */
  afterId?: string;
  /** Include the parsed markdown. Off by default; see `DocumentSummary`. */
  includeMarkdown?: boolean;
}

/**
 * Walk the indexed corpus, one page at a time.
 *
 * Exists for corpus-level analysis — claim extraction for the corpus-grounded
 * eval tier, and the client-identifier screen that acts as the real content gate
 * (see `docs/evaluation/EVAL-CORPUS-GROUND-TRUTH.md`). Nothing else in the system needs to
 * enumerate documents; ingestion addresses them by `externalId` and retrieval
 * reaches them through `hybridSearch`.
 *
 * ⚠ **Callers walking production must use `createReadOnlyDb`.** This function is
 * read-only in itself, but the surrounding script is the risk: the only existing
 * real-embedder runner (`tests/e2e/src/eval/run-real-eval.ts`) calls
 * `truncateAll`, and it is the obvious template to copy. See C3 in
 * `docs/archive/reviews/ISSUES-AND-OPTIMIZATIONS.md`.
 *
 * Ordered by `id` so the keyset cursor is total and stable.
 */
export async function listDocuments(
  db: Db,
  opts: ListDocumentsOptions = {},
): Promise<DocumentSummary[]> {
  const limit = opts.limit ?? 100;

  const conditions = [];
  if (opts.sourceId) conditions.push(eq(documents.sourceId, opts.sourceId));
  if (opts.afterId) conditions.push(gt(documents.id, opts.afterId));

  const base = {
    id: documents.id,
    sourceId: documents.sourceId,
    externalId: documents.externalId,
    title: documents.title,
    mimeType: documents.mimeType,
    sourceModifiedAt: documents.sourceModifiedAt,
    sizeBytes: documents.sizeBytes,
    contentHash: documents.contentHash,
    metadata: documents.metadata,
  };

  const rows = await db
    .select(
      opts.includeMarkdown ? { ...base, markdown: documents.markdown } : base,
    )
    .from(documents)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(documents.id)
    .limit(limit);

  return rows as DocumentSummary[];
}

/**
 * Convenience wrapper over `listDocuments` that yields every document, paging
 * transparently. Prefer this for a full-corpus walk — it keeps at most one page
 * in memory rather than materializing the whole corpus.
 */
export async function* iterateDocuments(
  db: Db,
  opts: Omit<ListDocumentsOptions, "afterId"> = {},
): AsyncGenerator<DocumentSummary> {
  const limit = opts.limit ?? 100;
  let afterId: string | undefined;

  for (;;) {
    const page = await listDocuments(db, { ...opts, limit, afterId });
    if (page.length === 0) return;
    for (const row of page) yield row;
    if (page.length < limit) return;
    afterId = page[page.length - 1]!.id;
  }
}

/** Total document count, optionally scoped to one source. */
export async function countDocuments(
  db: Db,
  opts: { sourceId?: string } = {},
): Promise<number> {
  const result = await db
    .select({ n: sql<string>`count(*)` })
    .from(documents)
    .where(opts.sourceId ? eq(documents.sourceId, opts.sourceId) : undefined);
  return Number(result[0]?.n ?? 0);
}

export async function deleteDocumentsByExternalIds(
  db: Db,
  sourceId: string,
  externalIds: string[],
) {
  if (externalIds.length === 0) return 0;
  const result = await db
    .delete(documents)
    .where(
      and(
        eq(documents.sourceId, sourceId),
        inArray(documents.externalId, externalIds),
      ),
    );
  return result.rowCount ?? 0;
}

// ============================================================================
// Chunks
// ============================================================================

/**
 * Replace all chunks for a document. Atomic: deletes existing rows then
 * inserts the new set in a single transaction. Use this whenever a document's
 * content has changed; it guarantees no orphan/stale chunks survive.
 */
export async function replaceChunks(
  db: Db,
  documentId: string,
  newChunks: NewChunk[],
) {
  await db.transaction(async (tx) => {
    await tx.delete(chunks).where(eq(chunks.documentId, documentId));
    if (newChunks.length > 0) {
      // Insert in batches to avoid hitting the parameter limit on huge docs.
      const batchSize = 200;
      for (let i = 0; i < newChunks.length; i += batchSize) {
        await tx.insert(chunks).values(newChunks.slice(i, i + batchSize));
      }
    }
  });
}

/**
 * Whether a document currently has any chunk rows.
 *
 * Used by the ingestion pipeline to detect documents that were upserted
 * (recording their `content_hash`) but never produced chunks — e.g. a prior
 * run embedded-failed (429/credit exhaustion) AFTER the document row was
 * written. On the next sync the hash matches, so the pipeline would normally
 * short-circuit and skip embedding forever, leaving the document permanently
 * un-retrievable. Checking for chunk presence lets us re-embed those stragglers.
 */
export async function documentHasChunks(
  db: Db,
  documentId: string,
): Promise<boolean> {
  const result = await db.execute<{ exists: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${chunks} WHERE ${chunks.documentId} = ${documentId}
    ) AS exists
  `);
  return result.rows[0]?.exists ?? false;
}

/**
 * Whether a document currently has its original bytes recorded in object
 * storage.
 *
 * Used by the ingestion pipeline to detect documents whose `content_hash` is
 * up to date but whose `storage_key` never got set — e.g. a prior run's
 * object-store upload failed, or the process was killed between writing the
 * content hash and writing the storage columns (two separate statements, not
 * one transaction). Without this check, an unchanged-hash document would
 * short-circuit forever and never get a working download link, even after
 * the underlying issue is fixed — the only way out would be forcing every
 * document's hash to look "changed" (e.g. deleting and recreating the source).
 */
export async function documentHasStorage(
  db: Db,
  documentId: string,
): Promise<boolean> {
  const result = await db.execute<{ exists: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${documents}
      WHERE ${documents.id} = ${documentId} AND ${documents.storageKey} IS NOT NULL
    ) AS exists
  `);
  return result.rows[0]?.exists ?? false;
}

/**
 * Delete a document by its source-scoped external ID. The `chunks` FK is
 * `ON DELETE CASCADE`, so removing the document also removes its chunks — this
 * is how delta tombstones (a file deleted in the source) are reconciled so the
 * corpus stops returning stale content. Returns true when a row was removed.
 */
export async function deleteDocumentByExternalId(
  db: Db,
  sourceId: string,
  externalId: string,
): Promise<{ deleted: boolean; storageKey: string | null }> {
  const result = await db.execute<{
    id: string;
    storage_key: string | null;
  }>(sql`
    DELETE FROM ${documents}
    WHERE ${documents.sourceId} = ${sourceId}
      AND ${documents.externalId} = ${externalId}
    RETURNING ${documents.id} AS id, ${documents.storageKey} AS storage_key
  `);
  const row = result.rows[0];
  return {
    deleted: result.rows.length > 0,
    storageKey: row?.storage_key ?? null,
  };
}

/**
 * Record where a document's original bytes were stored. Called after a
 * successful object-store upload so the download route can serve the original.
 * Kept separate from `upsertDocument` so a storage failure never blocks the
 * text-ingestion path (the row is upserted first; storage columns are filled
 * in afterwards, or left null).
 */
export async function setDocumentStorage(
  db: Db,
  documentId: string,
  storage: {
    storageKey: string;
    storageBucket: string;
    originalSizeBytes: number;
  },
): Promise<void> {
  await db
    .update(documents)
    .set({
      storageKey: storage.storageKey,
      storageBucket: storage.storageBucket,
      originalSizeBytes: storage.originalSizeBytes,
    })
    .where(eq(documents.id, documentId));
}

// ============================================================================
// Hybrid retrieval — extracted to ./hybrid-search.ts (file-size cap).
// Re-exported here so existing importers of "./queries.js" are unaffected.
// ============================================================================

export { hybridSearch, type HybridSearchOptions } from "./hybrid-search.js";

// ============================================================================
// Ingestion jobs — extracted to ./ingestion-jobs.ts (file-size cap).
// Re-exported here so existing importers of "./queries.js" are unaffected.
// ============================================================================

export {
  createIngestionJob,
  updateIngestionJob,
  incrementIngestionJobCounters,
  deleteIngestionJob,
  listGateFailureQuarantines,
  type IngestionJobCounters,
  type GateFailureQuarantine,
} from "./ingestion-jobs.js";

// ============================================================================
// Public projections
// ============================================================================

/**
 * Strip the raw `config` blob before a source is returned over the wire. The
 * config carries connector-specific values (site/folder ids, queries, OAuth
 * impersonation subjects) and operator-supplied credential-like values that
 * must never be echoed to a read-token holder.
 *
 * Single-sourced here so every transport (HTTP routes, MCP `list_sources`)
 * sanitizes identically and the projection can't drift.
 */
export function toPublicSource(row: Source): Omit<Source, "config"> {
  const { config: _config, ...safe } = row;
  return safe;
}

// ============================================================================
// Ingestion audit log
// ============================================================================

export interface IngestEventRow {
  sourceId: string;
  /** Null when the document was refused before a DB row existed. */
  docId: string | null;
  /** Connector-assigned stable document id. */
  externalId: string;
  /**
   * Sensitivity-label NAME at ingest time, stored in the legacy `doc_class`
   * column ("unlabelled" when none was resolved; pre-0026 rows hold A-D).
   */
  label: string;
  /** Label id at ingest time, when one was resolved. */
  labelId?: string | null;
  /**
   * "ingested" | "blocked" (a gate refused it) | "tri-flagged" (sensitive-data
   * patterns; still indexed) | "failed" (fetch/parse/embed error; retried) |
   * "client-screen-flagged" (report-mode protected-term hit; still indexed) |
   * "quarantined" (withdrawn after indexing by the label-policy sweep; the
   * row is written by `quarantineUnservableDocuments`).
   * "tri-flagged" and "client-screen-flagged" keep their legacy spellings:
   * they are persisted and history queries match on them.
   */
  action:
    | "ingested"
    | "blocked"
    | "tri-flagged"
    | "client-screen-flagged"
    | "failed"
    | "quarantined";
  /** Why: refusal reason, pattern list, or error name/code. */
  rejectionReason?: string | null;
}

/**
 * Write one row to `ingest_log`. Logging errors are NOT swallowed — a failed
 * write is surfaced so audit integrity issues don't pass silently.
 */
export async function logIngestEvent(
  db: Db,
  row: IngestEventRow,
): Promise<void> {
  const values: NewIngestLog = {
    sourceId: row.sourceId,
    docId: row.docId ?? null,
    externalId: row.externalId,
    docClass: row.label,
    labelId: row.labelId ?? null,
    action: row.action,
    rejectionReason: row.rejectionReason ?? null,
  };
  await db.insert(ingestLog).values(values);
}

// ============================================================================
// Answer feedback — Helpful / Not Helpful votes on a given answer.
// ============================================================================

/**
 * Record one Helpful/Not-Helpful vote for `row.answerId`. Upserts on
 * `(answer_id, principal_subject)` (matching `afb_answer_subject_unique`,
 * which is `NULLS NOT DISTINCT` so repeated admin/no-subject votes on the
 * same answer collapse to one row too) — a second vote from the same asker
 * on the same answer overwrites the first (last-write-wins), it never
 * accumulates a second row.
 */
export async function submitAnswerFeedback(
  db: Db,
  row: {
    answerId: string;
    principalSubject: string | null;
    rating: "helpful" | "not_helpful";
    comment: string | null;
    channel: "web" | "teams";
  },
): Promise<void> {
  const values: NewAnswerFeedback = {
    answerId: row.answerId,
    principalSubject: row.principalSubject,
    rating: row.rating,
    comment: row.comment,
    channel: row.channel,
  };
  await db
    .insert(answerFeedback)
    .values(values)
    .onConflictDoUpdate({
      target: [answerFeedback.answerId, answerFeedback.principalSubject],
      set: {
        rating: row.rating,
        comment: row.comment,
        createdAt: sql`now()`,
      },
    });
}

export interface FeedbackStats {
  helpful: number;
  notHelpful: number;
  recentNotHelpful: Array<{
    answerId: string;
    comment: string | null;
    createdAt: Date;
  }>;
}

/**
 * Aggregate Helpful/Not-Helpful vote counts, plus the 20 most recent
 * Not-Helpful votes (with their comment, if any) for triage. `opts.since`
 * restricts to votes cast at or after that time; omitted scans the whole
 * table.
 */
export async function getFeedbackStats(
  db: Db,
  opts: { since?: Date } = {},
): Promise<FeedbackStats> {
  const rows = await db
    .select()
    .from(answerFeedback)
    .where(opts.since ? gte(answerFeedback.createdAt, opts.since) : undefined);
  return {
    helpful: rows.filter((r) => r.rating === "helpful").length,
    notHelpful: rows.filter((r) => r.rating === "not_helpful").length,
    recentNotHelpful: rows
      .filter((r) => r.rating === "not_helpful")
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, 20)
      .map((r) => ({
        answerId: r.answerId,
        comment: r.comment,
        createdAt: r.createdAt,
      })),
  };
}

export interface DocsGapDigestRunRow {
  windowSince: Date;
  windowUntil: Date;
  totalWeakEvents: number;
  byEndpoint: Record<string, number>;
  bySourceGroup: DocsGapDigestSourceGroup[];
}

/**
 * Persists one row of the already-computed `DocsGapDigestSummary` aggregate
 * (see `aggregateWeakResultEvents` in `docs-gap-digest.ts`) unchanged --
 * Tier 1 only. Never pass question text, a hash, or any other reversible
 * derivative here; `byEndpoint`/`bySourceGroup` are the same small,
 * display-only count aggregates the digest job already logs.
 */
export async function insertDocsGapDigestRun(
  db: Db,
  row: DocsGapDigestRunRow,
): Promise<void> {
  const values: NewDocsGapDigestRun = {
    windowSince: row.windowSince,
    windowUntil: row.windowUntil,
    totalWeakEvents: row.totalWeakEvents,
    byEndpoint: row.byEndpoint,
    bySourceGroup: row.bySourceGroup,
  };
  await db.insert(docsGapDigestRuns).values(values);
}

/**
 * Most recent digest runs, newest first, for the admin UI (Step 8). No
 * filtering by inner jsonb keys -- these are small, whole-row reads.
 */
export async function listDocsGapDigestRuns(
  db: Db,
  limit = 20,
): Promise<DocsGapDigestRun[]> {
  return db
    .select()
    .from(docsGapDigestRuns)
    .orderBy(desc(docsGapDigestRuns.runAt))
    .limit(limit);
}

// ============================================================================
// Audit-log shipping (off-host sink) — cursor-based scheduled job, see
// apps/worker/src/handlers/ship-audit-log.ts. `audit_log_shipper_state` is a
// dedicated single-row watermark table (not overloading `sources.cursor`).
// ============================================================================

/** The current shipping watermark, or `null` if the job has never run. */
export async function getAuditLogShipperWatermark(
  db: Db,
): Promise<Date | null> {
  const [row] = await db.select().from(auditLogShipperState).limit(1);
  return row?.lastShippedAt ?? null;
}

/**
 * Advance the shipping watermark to `lastShippedAt`. Callers MUST only call
 * this after a successful `ship()` — never on a thrown egress-rejection or
 * network error — so a failed batch is retried on the next tick.
 */
export async function advanceAuditLogShipperWatermark(
  db: Db,
  lastShippedAt: Date,
): Promise<void> {
  await db
    .insert(auditLogShipperState)
    .values({ id: true, lastShippedAt })
    .onConflictDoUpdate({
      target: auditLogShipperState.id,
      set: { lastShippedAt },
    });
}

// Identity → scope mapping (resolvers, direct grants) lives in
// access-scope.ts; access groups (catalogue, memberships, group grants) in
// access-groups.ts.

// ============================================================================
// Pending uploads — staging rows for browser-uploaded files (custom sources).
// ============================================================================

/**
 * Record a staged upload. The original bytes are already in the object store
 * under `storageKey`; this row is what the `custom` connector later claims and
 * turns into a SourceDocument for ingestion.
 */
export async function createPendingUpload(
  db: Db,
  row: NewPendingUpload,
): Promise<PendingUpload> {
  const [created] = await db.insert(pendingUploads).values(row).returning();
  if (!created) throw new Error("createPendingUpload: insert returned no row");
  return created;
}

/**
 * Atomically claim up to `limit` pending uploads for a source: select the
 * oldest pending rows (FOR UPDATE SKIP LOCKED so concurrent workers never grab
 * the same row) and flip them to "ingested" in the same transaction, returning
 * the claimed rows. The connector then marks a missing object "failed" and
 * releases a failed page back to "pending" (`settleClaimedUploads`,
 * `pending-uploads.ts`); a downstream ingest failure still leaves the upload
 * "ingested" but un-chunked, and the remedy is a re-upload.
 */
export async function claimPendingUploads(
  db: Db,
  sourceId: string,
  limit: number,
): Promise<PendingUpload[]> {
  return db.transaction(async (tx) => {
    const claimable = await tx
      .select({ id: pendingUploads.id })
      .from(pendingUploads)
      .where(
        and(
          eq(pendingUploads.sourceId, sourceId),
          eq(pendingUploads.status, "pending"),
        ),
      )
      .orderBy(pendingUploads.createdAt)
      .limit(limit)
      .for("update", { skipLocked: true });

    if (claimable.length === 0) return [];

    return tx
      .update(pendingUploads)
      .set({ status: "ingested" })
      .where(
        inArray(
          pendingUploads.id,
          claimable.map((r) => r.id),
        ),
      )
      .returning();
  });
}

/** Look up a single staged upload by its (sourceId, externalId). */
export async function getPendingUploadByExternalId(
  db: Db,
  sourceId: string,
  externalId: string,
): Promise<PendingUpload | null> {
  const [row] = await db
    .select()
    .from(pendingUploads)
    .where(
      and(
        eq(pendingUploads.sourceId, sourceId),
        eq(pendingUploads.externalId, externalId),
      ),
    )
    .limit(1);
  return row ?? null;
}
