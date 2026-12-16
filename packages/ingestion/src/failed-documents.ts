import type { Connector, SourceDocument } from "@rag/core";
import { listRetryableIngestFailures, type Db } from "@rag/db";
import type { Logger } from "pino";
import { emptyTally, ingestAndTally, type RunTally } from "./document-tally.js";
import type { AuditLabel, IngestOutcome } from "./ingest-gates.js";

/** Give up on a document after this many consecutive failed attempts. */
export const MAX_INGEST_ATTEMPTS = 5;
/** Failures retried per sync run, so a large outage backlog stays bounded. */
export const MAX_RETRIES_PER_RUN = 50;

/**
 * Re-fetch and re-ingest documents whose earlier attempts failed, counted by
 * the same `ingestAndTally` as the page loop. Each failure is recorded again,
 * so a permanently broken document stops being retried after
 * MAX_INGEST_ATTEMPTS. A success needs no bookkeeping here: `ingestOne`'s own
 * `ingested`/`blocked` row is what resolves the failure.
 *
 * One document at a time: each of these has already failed against this
 * source once.
 *
 * Returns this pass's tally; the caller starts the run's tally from it.
 */
export async function retryFailedDocuments(
  args: {
    db: Db;
    log: Logger;
    sourceId: string;
    connector: Connector;
    label: AuditLabel;
  },
  ingest: (doc: SourceDocument) => Promise<IngestOutcome>,
): Promise<RunTally> {
  const { db, log, sourceId, connector, label } = args;
  const externalIds = await listRetryableIngestFailures(db, sourceId, {
    maxAttempts: MAX_INGEST_ATTEMPTS,
    limit: MAX_RETRIES_PER_RUN,
  });
  const tally = emptyTally();
  await ingestAndTally({
    items: externalIds.map((externalId) => ({ externalId })),
    concurrency: 1,
    ingest: async ({ externalId }) => ingest(await connector.fetch(externalId)),
    onFailure: (externalId, err) =>
      log.warn(
        { err, externalId, marker: "ingest.retry_failed" },
        "retry of a previously failed document failed again",
      ),
    into: tally,
    db,
    log,
    sourceId,
    label,
  });
  if (externalIds.length > 0) {
    log.info(
      { attempted: externalIds.length, ...tally, marker: "ingest.retry_pass" },
      "retried previously failed documents",
    );
  }
  return tally;
}
