import {
  sweepUnservableDocuments,
  type LabelSweepPayload,
} from "@rag/ingestion";
import type { JobWithMetadata } from "pg-boss";
import type { WorkerDeps } from "../deps.js";

/**
 * The label-policy sweep job (`JOB_NAMES.labelSweep`): quarantine indexed
 * documents the current policy no longer serves. The ceiling is THIS worker's
 * `LABELS_NEVER_ALLOW`, which is why a sweep also runs at every worker start.
 * Errors propagate so pg-boss retries; the sweep is idempotent.
 */
export async function handleLabelSweep(
  job: JobWithMetadata<LabelSweepPayload | null>,
  deps: WorkerDeps,
): Promise<void> {
  const reason =
    typeof job.data?.reason === "string" && job.data.reason.trim() !== ""
      ? job.data.reason.slice(0, 500)
      : "unspecified";
  await sweepUnservableDocuments({
    db: deps.db,
    neverAllow: deps.config.labels.neverAllow,
    reason,
    log: deps.logger.child({ jobId: job.id }),
  });
}
