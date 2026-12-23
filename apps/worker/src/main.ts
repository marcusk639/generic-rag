import { EgressPolicy, loadConfig } from "@rag/core";
import {
  enqueueLabelSweep,
  JOB_NAMES,
  type LabelSweepPayload,
  type RefreshAclsPayload,
  type SyncSourcePayload,
} from "@rag/ingestion";
import { bootCore, initMonitoring } from "@rag/runtime";
import type { JobWithMetadata } from "pg-boss";
import pino from "pino";
import { buildWorkerDeps, type WorkerDeps } from "./deps.js";
import { handleDocsGapDigest } from "./handlers/docs-gap-digest.js";
import { handleLabelSweep } from "./handlers/label-sweep.js";
import {
  handleRefreshAcls,
  handleRefreshAclsSchedule,
} from "./handlers/refresh-acls.js";
import { handleShipAuditLog } from "./handlers/ship-audit-log.js";
import { handleSyncSource } from "./handlers/sync-source.js";

/**
 * Entry point for the pg-boss worker. Long-running process:
 *   1. Load + validate config from env.
 *   2. Boot the shared graph (`bootCore`: refuses to start on a dimension
 *      mismatch or missing search indexes), then layer the worker-only deps
 *      (parser client, chunker, pack, scanner, connector factory).
 *   3. Register handlers for every job name we know about.
 *   4. Wait for SIGTERM/SIGINT, then drain pg-boss + close the DB pool.
 *
 * Scaling: run N copies of this process against the same Postgres. pg-boss
 * uses row-level locks so jobs are dispatched to exactly one worker at a time.
 */

const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  // Pretty printing is left to PINO_TRANSPORT in dev; production stays JSON.
});

let deps: WorkerDeps | undefined;
let shuttingDown = false;

async function main(): Promise<void> {
  const config = loadConfig();
  initMonitoring(config.monitoring, EgressPolicy.fromEnv());
  deps = buildWorkerDeps(await bootCore(config, logger));
  const builtDeps = deps;
  const pollingIntervalSeconds = Math.max(
    1,
    Math.round(config.worker.pollIntervalMs / 1000),
  );

  // pg-boss worker-pool knobs (v10+):
  //   batchSize       — how many jobs a single poll pulls (was `teamSize`)
  //   pollingIntervalSeconds — poll cadence
  // The handler receives an array of jobs; we process them serially because
  // the ingestion pipeline already parallelizes documents within a single
  // sync via `concurrency`, and stacking both would multiply load on the
  // parser sidecar and embedding API.
  await builtDeps.queue.work(
    JOB_NAMES.syncSource,
    {
      batchSize: config.worker.concurrency,
      pollingIntervalSeconds,
      includeMetadata: true,
    },
    async (jobs: JobWithMetadata<SyncSourcePayload>[]) => {
      for (const job of jobs) {
        await handleSyncSource(job, builtDeps);
      }
    },
  );

  // First recurring job in this codebase (registered via `boss.schedule()` in
  // `createQueue`, packages/ingestion/src/queue.ts). pg-boss's `schedule()`
  // enqueues at most one job instance per cron tick, so — unlike sync, which
  // can have many sources' jobs in flight at once — this never needs a large
  // batchSize; 1 is enough headroom for the (currently impossible) case of
  // two ticks landing in the same poll window.
  await builtDeps.queue.work(
    JOB_NAMES.docsGapDigest,
    {
      batchSize: 1,
      pollingIntervalSeconds,
      includeMetadata: true,
    },
    async (jobs: JobWithMetadata<object>[]) => {
      for (const job of jobs) {
        await handleDocsGapDigest(job, builtDeps);
      }
    },
  );

  // Second recurring job (registered via `boss.schedule()` in `createQueue`,
  // same as docsGapDigest above) — ships `audit_log` rows to the configured
  // off-host sink. No-ops per-tick when `AUDIT_SINK_PROVIDER=none`
  // (builtDeps.auditLogSink is null) — see handleShipAuditLog.
  await builtDeps.queue.work(
    JOB_NAMES.shipAuditLog,
    {
      batchSize: 1,
      pollingIntervalSeconds,
      includeMetadata: true,
    },
    async (jobs: JobWithMetadata<object>[]) => {
      for (const job of jobs) {
        await handleShipAuditLog(job, builtDeps);
      }
    },
  );

  // Label-policy sweep: enqueued by the label admin API on a tightening, and
  // once here at every start, so a LABELS_NEVER_ALLOW change made at deploy
  // time quarantines what it now refuses (search already hides it).
  await builtDeps.queue.work(
    JOB_NAMES.labelSweep,
    { batchSize: 1, pollingIntervalSeconds, includeMetadata: true },
    async (jobs: JobWithMetadata<LabelSweepPayload | null>[]) => {
      for (const job of jobs) {
        await handleLabelSweep(job, builtDeps);
      }
    },
  );
  // Scheduled ACL refresh (D-39): the tick (registered via `boss.schedule()`
  // in `createQueue`, cron ACL_REFRESH_CRON) fans out one refresh per
  // enforcing source; each refresh re-reads permissions only, no content.
  await builtDeps.queue.work(
    JOB_NAMES.refreshAclsSchedule,
    { batchSize: 1, pollingIntervalSeconds, includeMetadata: true },
    async (jobs: JobWithMetadata<object | null>[]) => {
      for (const job of jobs) {
        await handleRefreshAclsSchedule(job, builtDeps);
      }
    },
  );
  await builtDeps.queue.work(
    JOB_NAMES.refreshAcls,
    { batchSize: 1, pollingIntervalSeconds, includeMetadata: true },
    async (jobs: JobWithMetadata<RefreshAclsPayload | null>[]) => {
      for (const job of jobs) {
        await handleRefreshAcls(job, builtDeps);
      }
    },
  );

  await enqueueLabelSweep(builtDeps.queue, {
    reason:
      "worker start: re-check against the current policy and LABELS_NEVER_ALLOW",
  });

  logger.info(
    {
      concurrency: config.worker.concurrency,
      pollIntervalMs: config.worker.pollIntervalMs,
      jobs: Object.values(JOB_NAMES),
    },
    "worker started",
  );
}

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "shutting down worker");
  try {
    await deps?.close();
  } catch (err) {
    logger.error({ err }, "error during shutdown");
  }
  process.exit(exitCode);
}

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
process.on("unhandledRejection", (err) => {
  logger.fatal({ err }, "unhandledRejection");
  void shutdown("unhandledRejection", 1);
});
process.on("uncaughtException", (err) => {
  logger.fatal({ err }, "uncaughtException");
  void shutdown("uncaughtException", 1);
});

main().catch((err) => {
  logger.fatal({ err }, "worker failed to start");
  void shutdown("startup-failure", 1);
});
