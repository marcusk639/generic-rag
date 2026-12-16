import type { Logger } from "pino";
import {
  getCurrentPolicy,
  quarantineUnservableDocuments,
  type Db,
} from "@rag/db";

/**
 * The label-policy sweep: quarantine every indexed document the CURRENT
 * policy no longer serves (label not allowed, retired, under
 * LABELS_NEVER_ALLOW, or unlabelled), each with an `ingest_log`
 * "quarantined" row written in the same statement.
 *
 * Search and ask already exclude such documents at query time, so the sweep
 * is not what makes a tightening take effect; it makes it DURABLE: a later
 * loosening does not bring a quarantined document back until a sync
 * re-ingests it through the gate.
 *
 * Errors propagate so the job's retry policy applies.
 */
export async function sweepUnservableDocuments(args: {
  db: Db;
  neverAllow: readonly string[];
  reason: string;
  log: Pick<Logger, "info" | "warn">;
}): Promise<{ quarantined: number; policyVersion: number | null }> {
  const { db, neverAllow, log } = args;
  const policy = await getCurrentPolicy(db);
  const version = policy?.version ?? null;
  const reason = `label sweep (${
    version === null ? "no policy" : `policy v${version}`
  }): ${args.reason}`;
  const marked = await quarantineUnservableDocuments(db, neverAllow, reason);
  if (marked.length > 0) {
    // Label names are catalogue data; ids and titles stay in ingest_log.
    log.warn(
      {
        marker: "labels.sweep.quarantined",
        quarantined: marked.length,
        labels: [...new Set(marked.map((m) => m.labelName ?? "unlabelled"))],
        policyVersion: version,
      },
      "label sweep quarantined documents the current policy no longer serves",
    );
  } else {
    log.info(
      { marker: "labels.sweep.clean", policyVersion: version },
      "label sweep found nothing to quarantine",
    );
  }
  return { quarantined: marked.length, policyVersion: version };
}
