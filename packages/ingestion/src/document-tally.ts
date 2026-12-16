import pLimit from "p-limit";
import type { Logger } from "pino";
import {
  invalidateDocumentContentHash,
  logIngestEvent,
  type Db,
} from "@rag/db";
import {
  auditLabelFields,
  type AuditLabel,
  type IngestOutcome,
} from "./ingest-gates.js";

/**
 * The per-document counts of one ingestion run.
 *
 * The page loop and the retry pass both count through `ingestAndTally`, into
 * one tally. They used to count separately and be merged by hand, and four
 * times a counter was missed on one side (retry outcomes discarded, then
 * `quarantined`, then `processed`/`failed`, then `chunksCreated`).
 */
export interface RunTally {
  /** Documents ingested without throwing, any outcome. */
  documentsProcessed: number;
  /** Documents whose ingest threw. */
  documentsFailed: number;
  /** Chunks written this run, retry pass included. */
  chunksCreated: number;
  /**
   * Documents a safety gate refused this run (redaction, Layer 1.5, or the
   * classification gate). Counted in `documentsProcessed` too, because they
   * were processed — this says how many of those produced no index content on
   * purpose, which `chunksCreated` alone cannot distinguish from a broken
   * embedder or an unreachable scanner.
   */
  documentsQuarantined: number;
  /**
   * The subset of `documentsQuarantined` the gate refused because it could not
   * run — scanner threw/unreachable, redaction threw, pack missing or empty.
   *
   * Always `<= documentsQuarantined`. This is the one that means something is
   * broken: a `policy` quarantine is the gate working, and a source whose
   * documents mostly get refused by the label gate is a sensitive source, not a fault.
   * A gate failure also has no retry path — the cursor advances past the
   * document and its `blocked` audit row resolves it — so it is silent data
   * loss unless a caller escalates it.
   */
  documentsQuarantinedGateFailure: number;
}

export function emptyTally(): RunTally {
  return {
    documentsProcessed: 0,
    documentsFailed: 0,
    chunksCreated: 0,
    documentsQuarantined: 0,
    documentsQuarantinedGateFailure: 0,
  };
}

/**
 * Ingest `items` (at most `concurrency` at once), then count every outcome
 * into `into` and record every failure. The one place an `IngestOutcome`
 * becomes a run count.
 *
 * `onFailure` is the caller's log line for a failed item; recording the
 * failure in `ingest_log` is not optional and happens here.
 */
export async function ingestAndTally<T extends { externalId: string }>(args: {
  items: readonly T[];
  concurrency: number;
  ingest: (item: T) => Promise<IngestOutcome>;
  onFailure: (externalId: string, err: unknown) => void;
  into: RunTally;
  db: Db;
  log: Logger;
  sourceId: string;
  /** The label recorded on a failure row (the source's starting label). */
  label: AuditLabel;
}): Promise<void> {
  const { items, ingest, onFailure, into, db, log, sourceId, label } = args;
  const limit = pLimit(args.concurrency);
  // Each result carries its own item, so a failure can never lose the id it
  // has to be recorded under.
  const settled = await Promise.all(
    items.map((item) =>
      limit(() => ingest(item)).then(
        (outcome) => ({ item, ok: true as const, outcome }),
        (err: unknown) => ({ item, ok: false as const, err }),
      ),
    ),
  );
  for (const r of settled) {
    if (r.ok) {
      countOutcome(into, r.outcome);
      continue;
    }
    into.documentsFailed++;
    onFailure(r.item.externalId, r.err);
    await recordIngestFailure(
      db,
      log,
      { sourceId, externalId: r.item.externalId, label },
      r.err,
    );
  }
}

function countOutcome(into: RunTally, outcome: IngestOutcome): void {
  into.documentsProcessed++;
  into.chunksCreated += outcome.chunksCreated;
  // Counted separately from both success and failure. A quarantine is
  // neither: the document was handled correctly and deliberately not indexed.
  // Folding it into documentsProcessed alone is what let a whole-source
  // scanner outage report a green sync that indexed nothing.
  if (outcome.outcome === "quarantined") {
    into.documentsQuarantined++;
    // Only a gate failure is evidence of a fault — see `QuarantineCause`.
    // Collapsing the two is what let a guard keyed on the total fail every
    // sync of a legitimately sensitive source.
    if (outcome.cause === "gate-failure") {
      into.documentsQuarantinedGateFailure++;
    }
  }
}

/**
 * Record a document that could not be ingested. The reason is the error's
 * name and code only — messages from parsers and SDKs can carry file content
 * or connection detail, and ingest_log is an audit table.
 *
 * A logging error never masks the original failure.
 */
export async function recordIngestFailure(
  db: Db,
  log: Logger,
  row: { sourceId: string; externalId: string; label: AuditLabel },
  err: unknown,
): Promise<void> {
  try {
    await invalidateDocumentContentHash(db, row.sourceId, row.externalId);
  } catch (hashErr) {
    log.error(
      {
        err: hashErr,
        externalId: row.externalId,
        marker: "ingest.hash_reset_failed",
      },
      "could not reset content hash after a failed ingest",
    );
  }
  const name = err instanceof Error ? err.name : typeof err;
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code: unknown }).code)
      : "";
  try {
    await logIngestEvent(db, {
      sourceId: row.sourceId,
      docId: null,
      externalId: row.externalId,
      ...auditLabelFields(row.label),
      action: "failed",
      rejectionReason: code ? `${name} (${code})` : name,
    });
  } catch (logErr) {
    log.error(
      {
        err: logErr,
        externalId: row.externalId,
        marker: "ingest.failure_log_failed",
      },
      "could not record ingest failure",
    );
  }
}
