import { createHash } from "node:crypto";
import type { Logger } from "pino";
import {
  EmbeddingError,
  type Chunker,
  type Connector,
  type DocumentMetadata,
  type EmbeddingProvider,
  type LoadedPack,
  type ObjectStore,
  type Parser,
  type SensitivePatternSetName,
  type SourceDocument,
} from "@rag/core";
import { classifyDocument } from "./classify-document.js";
import {
  auditLabelOf,
  declaredAuditLabel,
  resolveStartingLabels,
  type LabelGateLoader,
  type SourceLabelConfig,
} from "./label-gate.js";
import { DeletionReconciliationError } from "./errors.js";
import { emptyTally, ingestAndTally, type RunTally } from "./document-tally.js";
import { retryFailedDocuments } from "./failed-documents.js";
import {
  isExcludedPath,
  type ContentScreen,
  type ContentScanner,
} from "@rag/core";
import {
  type IngestOutcome,
  auditLabelFields,
  flagSensitiveContent,
  runRedactionGate,
  runSemanticScan,
  runContentScreen,
  quarantineForPolicy,
} from "./ingest-gates.js";
// Re-exported: it is `ingestOne`'s return type, so it belongs to this
// module's public surface regardless of which file declares it.
export type { IngestOutcome, QuarantineCause } from "./ingest-gates.js";
import {
  type Db,
  clearDocumentStorage,
  deleteDocumentByExternalId,
  documentHasChunksForModel,
  documentHasStorage,
  logIngestEvent,
  replaceChunks,
  setDocumentStorage,
  updateSourceCursor,
  upsertDocument,
} from "@rag/db";
import { documentStorageKey } from "@rag/rag";

/**
 * The full ingestion pipeline for a single source.
 *
 *   connector.list() → (for each doc) parser.parse() → chunker.chunk()
 *                    → embedder.embedBatch() → db upsert + replaceChunks()
 *
 * Guarantees:
 *   - Idempotent: re-running with the same source state is a no-op for unchanged docs.
 *   - Resumable: cursor is persisted after each page, so crashes resume cleanly.
 *   - Bounded concurrency: documents are processed in parallel up to `concurrency`,
 *     embedding is batched.
 *   - At-least-once: handlers must be safe to call twice (they are — upsert by hash).
 */
export interface PipelineOptions {
  /** Max documents processed in parallel within a single page */
  concurrency: number;
  /** Max documents to enumerate per list() call (lets us bound memory) */
  pageSize: number;
  /**
   * Max number of connector pages this single `runIngestion` call will process
   * before returning (with `done` reflecting whether the feed is exhausted).
   * Bounds a single job's wall-clock so a huge source can be drained as a chain
   * of smaller continuation jobs (see worker self-re-enqueue) instead of one
   * long-running job.
   *
   * Defaults to unbounded (drain every page in one call) — the historical
   * behavior — so existing callers are unaffected. The worker passes a small
   * value (e.g. 1) to opt into per-page continuation.
   */
  maxPagesPerRun?: number;
  /**
   * Before listing pages, re-fetch and re-ingest documents whose earlier
   * attempts failed (see failed-documents.ts). The worker enables this for the
   * first job of a sync only, not for its continuations.
   */
  retryFailed?: boolean;
}

export interface PipelineDeps {
  db: Db;
  parser: Parser;
  chunker: Chunker;
  embedder: EmbeddingProvider;
  logger: Logger;
  /**
   * The source's label configuration (`sources.label_id` / `label_source`):
   * where each document's starting label comes from. A source with no usable
   * label refuses every document (see label-gate.ts and classify-document.ts).
   */
  sourceLabel: SourceLabelConfig;
  /**
   * Loads the label catalogue, the CURRENT policy and the LABELS_NEVER_ALLOW
   * ceiling. Called per document, so a policy change applies to the next
   * document. Production: `createDbLabelGate(db, config.labels.neverAllow)`.
   */
  labelGate: LabelGateLoader;
  /**
   * `aclReadMarker(db)` from @rag/db. Taken before each `connector.list` (and
   * before the retry pass), i.e. before the connector reads any permission it
   * hands back, and passed to `upsertDocument` so an older reading never
   * overwrites a newer scheduled refresh. Omitted: the reading always writes.
   */
  aclReadMarker?: () => Promise<string>;
  /**
   * Where original document bytes are persisted so cited documents can be
   * downloaded later. Null/undefined disables storage (the document is still
   * ingested and searchable; it just won't be downloadable).
   */
  objectStore?: ObjectStore | null;
  /**
   * The loaded identifier-scanner pack `redactParsedDocument` runs before anything
   * downstream (see 1b below). Every caller supplies one: the worker loads it
   * at startup from `config.worker.scannerPackDir` (default `packs/default`) and
   * hands it down through `WorkerDeps.pack`.
   *
   * Still typed optional so the omission is a *runtime* failure rather than a
   * compile-time one — the guards below are what protect JavaScript callers
   * and the `as any` deps objects tests build, neither of which the type
   * checker sees. `runIngestion` fails CLOSED, loudly, at the top of the run
   * when this is missing; `ingestOne` also fails CLOSED per-document as
   * defence-in-depth for direct callers.
   */
  pack?: LoadedPack;
  /**
   * Layer 1.5 semantic content scanner — detects client-identifying context
   * (a name in prose) that `pack`'s pattern redaction cannot see.
   *
   * ⚠ NOT the same contract as `pack`. `undefined` means Layer 1.5 is OFF
   * (`CONTENT_SCAN_PROVIDER=none`, the default) and ingestion behaves exactly
   * as it did before this layer existed. Fail-closed applies to a scanner
   * that is present and THROWS, which quarantines the document. The states
   * that must never be confused with "off" are rejected upstream instead: a
   * provider set but unbuildable throws in `createContentScanner` at
   * startup, and `loadConfig` refuses `none` under
   * `COMPLIANCE_MODE=strict`.
   *
   * MUST be self-hosted — see the egress note on `scanForClientContextOrThrow`.
   */
  scanner?: ContentScanner;
  /** `config.sensitivePatternSets` for the ingest audit scan; omitted → identifiers only. */
  sensitivePatternSets?: readonly SensitivePatternSetName[];
  /** Deterministic content screen; `undefined` = off. See `runContentScreen`. */
  contentScreen?: ContentScreen;
  /** SCREEN_INGEST_MODE; default `enforce`. */
  contentScreenMode?: "enforce" | "report";
}

/** The run's counts (see `RunTally`), plus what only the page loop knows. */
export interface PipelineRunResult extends RunTally {
  /** Documents removed this run because the source reported them deleted (tombstones). */
  documentsDeleted: number;
  /** Items the connector skipped for exceeding its size cap (observability only). */
  documentsSkippedOversize: number;
  /** Retried documents that did not throw, any outcome (`documentsProcessed` of the retry pass). */
  documentsRetried: number;
  /**
   * The connector's authoritative end-of-feed flag for the LAST page processed.
   * `true` => the source is fully enumerated (nothing left to re-enqueue).
   * `false` => more pages remain (the page budget was hit first); the caller
   * should re-enqueue a continuation that resumes from the persisted cursor.
   */
  done: boolean;
  /**
   * The cursor persisted after the last processed page (also written to
   * `sources.cursor`). Continuations normally read it from `sources.cursor`, but
   * it's surfaced here too for callers/tests that want it directly.
   */
  nextCursor: string | null;
}

export async function runIngestion(
  sourceId: string,
  connector: Connector,
  startCursor: string | null,
  opts: PipelineOptions,
  deps: PipelineDeps,
): Promise<PipelineRunResult> {
  // A missing pack is a CONFIGURATION gap, not a property of any document —
  // it must be detected once, here, at the top of the run, not per-document
  // inside `ingestOne`. Checking it per-document meant a whole source
  // (e.g. 858 documents) would each be individually quarantined and counted
  // as `documentsProcessed++` with `chunksCreated: 0` — the job completed
  // GREEN reporting `documentsFailed: 0` while indexing nothing, and wrote
  // one misleading `ingest_log` "blocked" row per document, which a
  // compliance query would misread as "the pipeline saw sensitive content in
  // every one of these documents" rather than "nobody wired a pack in".
  // Fail loudly, exactly once, with no per-document audit rows at all.
  //
  // A pack with `scanners: []` is treated identically to a missing pack: it
  // is an exported, structurally-constructible `LoadedPack`, `loadPack`'s
  // `scanners.min(1)` zod check only guards the loader path, and nothing
  // downstream re-checked it — an empty-scanner pack passed `!deps.pack`,
  // made `scanText` loop zero times, and let raw identifiers reach the
  // embedding provider on a run every guard reported as healthy.
  if (!deps.pack || deps.pack.scanners.length === 0) {
    throw new Error(
      "PipelineDeps.pack is not configured — no identifier-scanner pack " +
        "was wired into WorkerDeps (or it declares no scanners, which is " +
        "just as unusable), so redaction cannot run. Ingestion cannot " +
        "proceed until a LoadedPack with at least one scanner (see " +
        "@rag/core loadPack) is supplied to PipelineDeps.pack.",
    );
  }

  const log = deps.logger.child({ sourceId, connector: connector.kind });
  const maxPages = opts.maxPagesPerRun ?? Number.POSITIVE_INFINITY;
  log.info({ startCursor, maxPages }, "starting ingestion run");

  let cursor = startCursor;
  let documentsDeleted = 0;
  let documentsSkippedOversize = 0;
  let pageDone = false;
  let pagesProcessed = 0;
  // What a FAILED document's audit row records: the source's declared label.
  const failureLabel = declaredAuditLabel(
    deps.sourceLabel,
    await deps.labelGate.load(),
  );

  // The retry pass's tally is the run's starting tally, so there is one count
  // and nothing to merge. It runs `ingestOne` too, so it can hit a broken gate
  // just as the page loop can.
  const retryMarker = opts.retryFailed
    ? await deps.aclReadMarker?.()
    : undefined;
  const tally = opts.retryFailed
    ? await retryFailedDocuments(
        { db: deps.db, log, sourceId, connector, label: failureLabel },
        (doc) => ingestOne(sourceId, doc, deps, retryMarker),
      )
    : emptyTally();
  const documentsRetried = tally.documentsProcessed;

  // Process up to `maxPages` connector pages, persisting the cursor after each
  // so a crash/retry resumes mid-source. We stop when EITHER the connector
  // signals end-of-feed (`page.done`) OR the page budget is exhausted. When we
  // stop on the budget with the feed not yet drained, `done` stays `false` and
  // the caller (the worker) re-enqueues a continuation that resumes from the
  // persisted cursor. With the default unbounded budget this drains the whole
  // source in one call (the historical behavior).
  do {
    // Before the connector reads this page's permissions (see `aclReadMarker`).
    const aclReadStartedAt = await deps.aclReadMarker?.();
    const page = await connector.list({ cursor, maxItems: opts.pageSize });
    pageDone = page.done;
    pagesProcessed++;
    log.info(
      {
        count: page.documents.length,
        deletions: page.deletions?.length ?? 0,
        skippedOversize: page.skippedOversize ?? 0,
        nextCursor: page.nextCursor,
        pagesProcessed,
      },
      "fetched page",
    );

    await ingestAndTally({
      items: page.documents,
      concurrency: opts.concurrency,
      ingest: (doc) => ingestOne(sourceId, doc, deps, aclReadStartedAt),
      onFailure: (_externalId, err) => log.error({ err }, "document failed"),
      into: tally,
      db: deps.db,
      log,
      sourceId,
      label: failureLabel,
    });

    // Reconcile deletions (delta tombstones): remove the document AND its
    // chunks (FK cascade) so files deleted in the source stop surfacing in
    // search. Every tombstone is attempted; any failure fails the page AFTER
    // the loop and BEFORE the cursor is saved (see DeletionReconciliationError).
    const failedDeletions: string[] = [];
    for (const externalId of page.deletions ?? []) {
      try {
        const del = await deleteDocumentByExternalId(
          deps.db,
          sourceId,
          externalId,
        );
        if (del.deleted) {
          documentsDeleted++;
          // Best-effort: also remove the stored original so deleted files don't
          // leave orphaned blobs. A failure here is logged, not fatal.
          if (del.storageKey && deps.objectStore) {
            try {
              await deps.objectStore.delete(del.storageKey);
            } catch (err) {
              log.error(
                { err, externalId, marker: "ingest.store.delete_failed" },
                "failed to delete stored original for tombstone",
              );
            }
          }
        }
      } catch (err) {
        failedDeletions.push(externalId);
        log.error(
          { err, externalId, marker: "ingest.delete_failed" },
          "failed to reconcile deleted document; cursor will not advance",
        );
      }
    }
    if (failedDeletions.length > 0) {
      throw new DeletionReconciliationError(sourceId, failedDeletions);
    }
    documentsSkippedOversize += page.skippedOversize ?? 0;

    // Persist cursor (CURSOR ONLY — `lastSyncedAt` is stamped once on
    // completion by the worker) so we don't re-process this page on retry.
    cursor = page.nextCursor;
    await updateSourceCursor(deps.db, sourceId, cursor);

    // Loop continuation is driven by `pageDone` (the connector's `done` flag),
    // NOT by `page.documents.length === 0`. A page that yielded zero documents
    // (e.g. all drafts/removals filtered out) is NOT end-of-feed; breaking on
    // empty documents would silently stall the sync. End-of-feed is `done:true`.
  } while (!pageDone && pagesProcessed < maxPages);

  log.info(
    {
      marker: "ingest.run.summary",
      documentsProcessed: tally.documentsProcessed,
      documentsFailed: tally.documentsFailed,
      documentsDeleted,
      documentsSkippedOversize,
      documentsQuarantined: tally.documentsQuarantined,
      documentsQuarantinedGateFailure: tally.documentsQuarantinedGateFailure,
      chunksCreated: tally.chunksCreated,
      done: pageDone,
      pagesProcessed,
    },
    "ingestion run complete",
  );
  // ONE operator rule per marker. These two used to be the same line, which
  // claimed an all-quarantined run was "the signature of a broken safety gate
  // ... not of a corpus that is entirely sensitive". That is false: the label
  // gate escalates on any single identifier finding, so a source whose
  // documents are all refused indexes nothing and is working correctly.
  if (tally.documentsQuarantinedGateFailure > 0) {
    // The authoritative fault signal, and what the worker's guard keys on.
    log.error(
      {
        marker: "ingest.gate_failure_quarantine",
        documentsQuarantinedGateFailure: tally.documentsQuarantinedGateFailure,
        documentsQuarantined: tally.documentsQuarantined,
        documentsProcessed: tally.documentsProcessed,
      },
      "a content-safety gate could not reach a verdict and documents were " +
        "neither indexed nor recorded as failures; check scanner " +
        "reachability, the egress allow-list, and the identifier-scanner pack",
    );
  } else if (tally.documentsQuarantined > 0 && tally.chunksCreated === 0) {
    // Marker kept (external alerting may key on it) but no longer an error:
    // with zero gate failures this is a legitimate all-policy run, and the
    // caller no longer fails it. Logging it at error level would train an
    // operator to ignore the level that means a gate is actually down.
    log.warn(
      {
        marker: "ingest.all_quarantined",
        documentsQuarantined: tally.documentsQuarantined,
        documentsProcessed: tally.documentsProcessed,
      },
      "every document this run was quarantined by policy and nothing was " +
        "indexed; expected for a wholly sensitive source, but worth " +
        "confirming the source's label and the label policy are right",
    );
  }
  // `done: pageDone` tells the caller whether the source is fully enumerated.
  // `false` here means the page budget was hit before the feed ended → the
  // caller should re-enqueue a continuation resuming from `cursor`.
  return {
    ...tally,
    documentsDeleted,
    documentsSkippedOversize,
    documentsRetried,
    done: pageDone,
    nextCursor: cursor,
  };
}

/**
 * Version of everything between the parsed markdown and the stored chunks
 * (redaction scope, chunking, chunk text shape). It is folded into the
 * document content hash, so bumping it makes the next sync re-chunk and
 * re-embed every document even though its source bytes did not change.
 *
 * Bump it whenever that processing changes the chunks produced from the same
 * markdown. History:
 *   1 — implicit: hash of the markdown alone.
 *   2 — document title prefixed to every chunk; tables and titles redacted.
 */
export const CONTENT_PROCESSING_VERSION = 2;

/**
 * Process a single source document: parse, chunk, embed, store.
 *
 * @internal Exported so its missing-pack defence-in-depth guard (see the
 * `!deps.pack` check below) stays directly unit-testable and reachable even
 * though `runIngestion` now checks for a missing pack once at the top of the
 * run. Not part of `@rag/ingestion`'s intended public API — callers should go
 * through `runIngestion`.
 */
export async function ingestOne(
  sourceId: string,
  source: SourceDocument,
  deps: PipelineDeps,
  /** `deps.aclReadMarker()` taken before `source`'s permissions were read. */
  aclReadStartedAt?: string,
): Promise<IngestOutcome> {
  const { db, parser, chunker, embedder, objectStore, logger } = deps;
  // ⚠ `externalId` ONLY: the title is the raw, unredacted filename, which in
  // this corpus is routinely the client's name. Child bindings are stamped on
  // every later record -- including the Layer 1.5 warning that this document
  // names a client -- so binding it makes that warning disclose WHO.
  const log = logger.child({ externalId: source.externalId });

  // 0'. The label gate, first pass: the starting label alone. A document whose
  //     source has no usable label, whose file label cannot be read or mapped,
  //     or whose starting label the current policy refuses is quarantined
  //     before it is parsed. A missing `sourceLabel` (an untyped caller) is
  //     treated as a source with no label: refuse, never default.
  const gate = await deps.labelGate.load();
  const start = resolveStartingLabels(
    deps.sourceLabel ?? { labelSource: "declared", declaredLabelId: null },
    source.fileLabel,
    gate.externalIds,
  );
  const admission = classifyDocument({
    startingLabelIds: start.labelIds,
    startingFrom: start.from,
    startingRefusal: start.refusal,
    ctx: gate.ctx,
  });
  if (admission.quarantine) {
    return quarantineForPolicy({
      classification: admission,
      semanticFindings: [],
      screenCategories: [],
      fileLabelDetail: start.detail,
      db,
      sourceId,
      externalId: source.externalId,
      log,
    });
  }
  // What gate-failure rows below record: the starting (highest-ranked) label.
  const startLabel = auditLabelOf(admission.label);

  // 0. Layer 2 — structural exclusion. Cheapest and most reliable guard:
  //    a document that is never parsed cannot be chunked, embedded, or stored.
  //    The 2026-08-03 screen's strongest signal was LOCATION, not content —
  //    per-client billing files sat under client-named folders.
  //    Layer 2 reads `metadata.path`, which ONLY the SharePoint connector
  //    populates today. On every other connector the check evaluates undefined
  //    and returns not-excluded — a result indistinguishable in the logs from a
  //    document that was genuinely checked and cleared. A guard that cannot run
  //    has to say so, or its silence reads as protection it never provided.
  if (source.metadata?.path === undefined) {
    log.warn(
      { marker: "ingest.path_unavailable", connectorKind: source.mimeType },
      "structural exclusion (Layer 2) could not evaluate: this connector " +
        "supplies no metadata.path, so location-based client-content " +
        "filtering is NOT in effect for this document",
    );
  }
  const exclusion = isExcludedPath(source.metadata?.path);
  if (exclusion.excluded) {
    log.warn(
      { reason: exclusion.reason, marker: "ingest.excluded_path" },
      "skipping document: path is on the client-content denylist",
    );
    return { outcome: "skipped", chunksCreated: 0 };
  }

  // 1. Parse to clean markdown.
  const parsed = await parser.parse({
    content: source.content,
    mimeType: source.mimeType,
    filename: source.title,
  });

  // 1b. Layer 1 — redact structured identifiers BEFORE anything downstream.
  //     This must precede embedding, not merely storage: embeddings go to a
  //     third party, so redacting on the way into Postgres while embedding raw
  //     text protects the database and discloses the document. That ordering
  //     mistake is what put client data in front of an external provider on
  //     2026-08-01. Hashing the redacted text also means a document whose only
  //     change is a redaction does not silently reuse a stale embedding.
  const redactionStage = await runRedactionGate({
    parsed,
    pack: deps.pack,
    db: deps.db,
    sourceId,
    externalId: source.externalId,
    label: startLabel,
    log,
  });
  if (!redactionStage.ok) return redactionStage.outcome;
  const redacted = redactionStage.redacted;
  if (redacted.totalRedacted > 0) {
    log.warn(
      { findings: redacted.findings, marker: "ingest.redacted" },
      "redacted identifiers before indexing",
    );
  }
  parsed.markdown = redacted.markdown;
  parsed.tables = redacted.tables;
  parsed.title = redacted.title;

  // 1d. Layer 1.5 -- semantic scan for client-identifying context (a name in
  //     prose) that Layer 1 pattern redaction cannot see. Runs on the
  //     REDACTED text and covers the title and tables too, not markdown
  //     alone. See ./ingest-gates.ts for the scope and the off-vs-broken
  //     contract.
  const scanStage = await runSemanticScan({
    parsed,
    scanner: deps.scanner,
    db: deps.db,
    sourceId,
    externalId: source.externalId,
    label: startLabel,
    log,
  });
  if (!scanStage.ok) return scanStage.outcome;
  const semanticScan = scanStage.scan;

  // 1d'. Deterministic content screen (names + missed identifiers) on the same
  //      redacted text; its categories are Layer 3 evidence.
  const screenStage = await runContentScreen({
    parsed,
    contentScreen: deps.contentScreen,
    mode: deps.contentScreenMode ?? "enforce",
    db: deps.db,
    sourceId,
    externalId: source.externalId,
    label: startLabel,
    log,
  });
  if (!screenStage.ok) return screenStage.outcome;

  // 1e. Layer 3 — the label gate, second pass, with this document's evidence.
  //     The starting label is a CEILING on trust, not a verdict: evidence can
  //     only make the outcome stricter. A document containing an SSN does not
  //     keep its source's label, which is precisely the failure that once put
  //     858 documents into a public index.
  const classification = classifyDocument({
    startingLabelIds: start.labelIds,
    startingFrom: start.from,
    startingRefusal: start.refusal,
    ctx: gate.ctx,
    redactionFindings: redacted.findings,
    semanticContextDetected: semanticScan.flagged,
    contentScreenCategories: screenStage.categories,
  });
  if (classification.quarantine || !classification.label) {
    return quarantineForPolicy({
      classification,
      semanticFindings: semanticScan.findings,
      screenCategories: screenStage.categories,
      db: deps.db,
      sourceId,
      externalId: source.externalId,
      log,
    });
  }

  // 2. Compute content hash on parsed markdown so unchanged-but-touched
  //    documents (source updated metadata only) skip embedding work.
  const contentHash = sha256(
    `v${CONTENT_PROCESSING_VERSION}\n${parsed.markdown}`,
  );

  // 3. Upsert document row; if hash unchanged, we can short-circuit.
  const {
    id: documentId,
    contentChanged,
    quarantined: quarantinedAtWrite,
  } = await upsertDocument(
    db,
    {
      sourceId,
      externalId: source.externalId,
      title: parsed.title,
      mimeType: source.mimeType,
      sourceModifiedAt: new Date(source.modifiedAt),
      contentHash,
      sizeBytes: source.content.byteLength,
      // The connector's typed DocumentMetadata plus the parser's free-form bag
      // (validated to a plain object at the parser-client boundary). Typed as the
      // union so the stored shape is honest about both halves.
      metadata: {
        ...source.metadata,
        ...parsed.metadata,
        // Internal only (not in the exposable-metadata allowlist): lets the
        // download path refuse a redacted document even if a stale original
        // somehow survived.
        redactedIdentifierCount: redacted.totalRedacted,
      } as DocumentMetadata & Record<string, unknown>,
      markdown: parsed.markdown,
      // Served only while every one of these stays allowed (label-enforcement).
      labelId: classification.label.id,
      gateLabelIds: classification.gateLabelIds,
      // D-39: applied only while the source enforces permissions (write time).
      acl: source.acl,
      ...(aclReadStartedAt ? { aclReadStartedAt } : {}),
    },
    // The write re-checks the CURRENT policy (and this ceiling): if it was
    // tightened since the gate read it, the row is written quarantined.
    { neverAllowLabels: [...gate.ctx.neverAllow] },
  );
  const finalLabel = auditLabelOf(classification.label);
  if (quarantinedAtWrite) {
    // Not chunked, embedded or stored: the policy no longer serves it. Only a
    // later sync that passes the gate again lifts the quarantine.
    await logIngestEvent(db, {
      sourceId,
      docId: documentId,
      externalId: source.externalId,
      ...auditLabelFields(finalLabel),
      action: "quarantined",
      rejectionReason:
        "label policy changed during ingest: not servable at write time",
    });
    log.warn(
      { label: finalLabel.name, marker: "ingest.quarantined_at_write" },
      "label policy changed during ingest; document written quarantined",
    );
    return { outcome: "quarantined", cause: "policy", chunksCreated: 0 };
  }

  // Audit: record a successful ingest event for compliance tracking.
  await logIngestEvent(db, {
    sourceId,
    docId: documentId,
    externalId: source.externalId,
    ...auditLabelFields(finalLabel),
    action: "ingested",
  });

  // Compliance: flag sensitive-data patterns. Ingestion is NOT blocked.
  await flagSensitiveContent(parsed.markdown, deps.sensitivePatternSets, {
    db,
    log,
    event: {
      sourceId,
      docId: documentId,
      externalId: source.externalId,
      ...auditLabelFields(finalLabel),
    },
  });

  // Persist the ORIGINAL bytes so the cited document can be downloaded as-is.
  // Runs on content change, OR when the hash is unchanged but storage was
  // never recorded (a prior run's upload failed, or was interrupted between
  // writing the hash and writing the storage columns) — otherwise such a
  // document would never get a working download link again without forcing
  // its hash to look "changed". A storage failure must NOT fail text
  // ingestion: the document stays searchable; it just isn't downloadable
  // until the next successful sync.
  if (objectStore && redacted.totalRedacted > 0) {
    // The stored original is the RAW file. Serving it would undo redaction,
    // so a redacted document keeps no original — and any original stored by
    // an earlier run (before the identifier was recognised) is removed.
    const { storageKey } = await clearDocumentStorage(db, documentId);
    if (storageKey) {
      try {
        await objectStore.delete(storageKey);
      } catch (err) {
        log.error(
          { err, marker: "ingest.store.delete_failed" },
          "failed to delete stored original of a redacted document",
        );
      }
    }
  } else if (
    objectStore &&
    (contentChanged || !(await documentHasStorage(db, documentId)))
  ) {
    const storageKey = documentStorageKey(sourceId, source.externalId);
    try {
      await objectStore.put(storageKey, source.content, source.mimeType);
      await setDocumentStorage(db, documentId, {
        storageKey,
        storageBucket: objectStore.location,
        originalSizeBytes: source.content.byteLength,
      });
    } catch (err) {
      log.error(
        { err, marker: "ingest.store.put_failed" },
        "failed to store original document bytes",
      );
    }
  }

  if (!contentChanged) {
    // Normally an unchanged hash means the document is already fully ingested,
    // so we skip the expensive chunk/embed work. But a document can have its
    // hash recorded while having NO chunks: a prior run that upserted the row
    // and then embed-failed (e.g. Gemini 429 / credit exhaustion) leaves the
    // hash set but the chunks table empty. Skipping such a document forever
    // would make it permanently un-retrievable, so we re-embed when chunks are
    // absent despite a matching hash.
    const embedded = await documentHasChunksForModel(
      db,
      documentId,
      embedder.name,
      embedder.model,
    );
    if (embedded) {
      log.debug("content unchanged, skipping chunk/embed");
      return { outcome: "unchanged", chunksCreated: 0 };
    }
    log.warn("content hash unchanged but document has no chunks; re-embedding");
  }

  // 4. Chunk the markdown.
  const chunks = await chunker.chunk(parsed);
  if (chunks.length === 0) {
    log.warn("parsed document produced zero chunks");
    return { outcome: "indexed", chunksCreated: 0 };
  }

  // 5. Embed all chunks in one batched call.
  const embeddings = await embedder.embedBatch(chunks.map((c) => c.text));

  // Defensive: a provider that returns the wrong number of embeddings would
  // silently corrupt the chunks table (chunk N gets embedding M's vector, or
  // an undefined vector violates the NOT NULL column). Fail loud instead.
  if (embeddings.length !== chunks.length) {
    throw new EmbeddingError(
      `embedder.embedBatch returned ${embeddings.length} embeddings for ${chunks.length} chunks`,
    );
  }

  // 6. Replace existing chunks atomically.
  await replaceChunks(
    db,
    documentId,
    chunks.map((c, i) => {
      const embedding = embeddings[i];
      if (!embedding) {
        // Unreachable given the length check above, but keeps the type
        // checker happy without a non-null assertion.
        throw new EmbeddingError(
          `missing embedding for chunk ordinal ${c.ordinal}`,
        );
      }
      return {
        documentId,
        ordinal: c.ordinal,
        hash: c.hash,
        text: c.text,
        tokenCount: c.tokenCount,
        headingPath: c.headingPath,
        page: c.page ?? null,
        embedding: embedding.vector,
        embeddingProvider: embedder.name,
        embeddingModel: embedder.model,
      };
    }),
  );

  log.info({ chunkCount: chunks.length }, "document ingested");
  return { outcome: "indexed", chunksCreated: chunks.length };
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}
