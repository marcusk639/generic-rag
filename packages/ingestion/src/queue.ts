import { PgBoss, type SendOptions } from "pg-boss";
import {
  resolvePgConnection,
  type DatabaseAuth,
  type pgSslOption,
  type TokenSource,
} from "@rag/db";
import { SyncAlreadyRunningError } from "./errors.js";

/** How long completed jobs stay in the job table (observability window). */
export const COMPLETED_JOB_RETENTION_SECONDS = 60 * 60 * 24;

/**
 * Thin wrapper around pg-boss. We define the job names + payload shapes once
 * here so producers (api) and consumers (worker) cannot drift.
 */

export const JOB_NAMES = {
  syncSource: "rag.sync_source",
  /**
   * First recurring (pg-boss `schedule()`) job in this codebase — see
   * `createQueue` below. No payload: it's a scheduled tick, not a producer-
   * enqueued job, so it has no `*Payload` interface like `SyncSourcePayload`.
   */
  docsGapDigest: "rag.docs_gap_digest",
  /**
   * Second recurring (pg-boss `schedule()`) job in this codebase — ships
   * `audit_log` rows to the configured off-host sink (see
   * apps/worker/src/handlers/ship-audit-log.ts). No payload, same as
   * docsGapDigest.
   */
  shipAuditLog: "rag.ship_audit_log",
  /**
   * Quarantine already-indexed documents the CURRENT label policy no longer
   * serves (see `sweepUnservableDocuments`). Enqueued by a policy tightening,
   * a label retirement or edit, and once at every worker start (which is how a
   * changed LABELS_NEVER_ALLOW reaches documents). Idempotent.
   */
  labelSweep: "rag.label_sweep",
  /**
   * Recurring tick (pg-boss `schedule()`, cron `Config.acl.refreshCron`) that
   * enqueues one `refreshAcls` job per source with `enforcePermissions`. No
   * payload. Fanning out from one tick, instead of one schedule per source,
   * means turning enforcement on or off needs no schedule bookkeeping.
   */
  refreshAclsSchedule: "rag.refresh_acls_schedule",
  /**
   * Re-read one enforcing source's document ACLs from the connector, without
   * downloading content (`RefreshAclsPayload`; apps/worker/src/handlers/
   * refresh-acls.ts). Stately queue: at most one queued and one active job
   * per source, so ticks never pile up behind a long run.
   */
  refreshAcls: "rag.refresh_acls",
} as const;

export interface RefreshAclsPayload {
  sourceId: string;
}

/**
 * How long a refresh job may stay `active` before pg-boss reclaims and
 * retries it. A whole source runs in one job, so this is sized for a large
 * library (tens of thousands of permission reads), and also bounds how long a
 * crashed worker's job blocks the next refresh of that source.
 */
export const REFRESH_ACLS_EXPIRE_SECONDS = 2 * 60 * 60;

export interface LabelSweepPayload {
  /** Why the sweep was enqueued; recorded on every document it quarantines. */
  reason: string;
}

export interface SyncSourcePayload {
  sourceId: string;
  /** "full" forces cursor=null (re-enumerate everything), "incremental" uses stored cursor */
  mode: "full" | "incremental";
  /**
   * Id of the `ingestion_jobs` history row created by the producer
   * (`triggerSync`). The worker updates *this* row through its lifecycle
   * instead of creating its own — keeping `triggerSync` the sole writer.
   */
  ingestionId: string;
  /**
   * True on a self-re-enqueued continuation (the source spans more pages than
   * one job processes). A continuation resumes from the persisted cursor
   * regardless of `mode`, does NOT reset the history row to "running", and does
   * NOT re-validate connector credentials.
   */
  continuation?: boolean;
  /** How many continuations have fired for this logical sync (loop-safety bound). */
  continuationCount?: number;
}

/**
 * Per-page jobs are short, so size expiry to a page-budget's worst-case
 * DURATION (a handful of large PDFs through parser + embedder), not a whole
 * source. A job stuck `active` past this is reclaimed → retried/failed.
 */
export const SYNC_EXPIRE_SECONDS = 1800;

/** Hard cap on continuations per logical sync — a runaway-connector backstop. */
export const MAX_SYNC_CONTINUATIONS = 100_000;

export interface QueueOptions {
  databaseUrl: string;
  schema?: string;
  /**
   * TLS option for pg-boss's own pool — pass `pgSslOption(config.databaseSsl)`
   * so `DATABASE_SSL` covers the queue like the app pool. A `sslmode` in
   * `databaseUrl` overrides it (node-postgres precedence).
   */
  ssl?: ReturnType<typeof pgSslOption>;
  /** DATABASE_AUTH; default password. */
  auth?: DatabaseAuth;
  /** Test seam: the Entra token source. */
  tokenSource?: TokenSource;
  /**
   * Cron schedule (5-field crontab syntax) for the recurring docs-gap-digest
   * job. Required (not optional/defaulted here) so a schedule can never be
   * hardcoded in this module — callers must thread it through from
   * `Config.docsGapDigest.cron` (`packages/core/src/config.ts`).
   */
  docsGapDigestCron: string;
  /** IANA timezone the cron expression above is evaluated in. */
  docsGapDigestTz: string;
  /**
   * Cron schedule for the recurring audit-log-shipping job. Required for the
   * same reason as `docsGapDigestCron` — callers must thread it through from
   * `Config.auditSink.cron` (`packages/core/src/config.ts`).
   */
  shipAuditLogCron: string;
  /** IANA timezone the cron expression above is evaluated in. */
  shipAuditLogTz: string;
  /**
   * Cron schedule for the ACL refresh tick. Required for the same reason as
   * `docsGapDigestCron` — thread it from `Config.acl.refreshCron`.
   */
  aclRefreshCron: string;
  /** IANA timezone the cron expression above is evaluated in. */
  aclRefreshTz: string;
}

export async function createQueue(opts: QueueOptions): Promise<PgBoss> {
  // Discrete fields, never connectionString: pg drops a password function
  // (the Entra token) when both are given.
  const boss = new PgBoss({
    ...(opts.ssl !== undefined ? { ssl: opts.ssl } : {}),
    ...resolvePgConnection(
      opts.databaseUrl,
      opts.auth ?? { kind: "password" },
      {
        ...(opts.tokenSource ? { tokenSource: opts.tokenSource } : {}),
      },
    ),
    schema: opts.schema ?? "pgboss_v12",
  });

  boss.on("error", (err: Error) => {
    // eslint-disable-next-line no-console
    console.error("[pg-boss]", err);
  });

  await boss.start();

  // Queues must exist before send()/work(): `send` to an unknown queue inserts
  // nothing, which `enqueueSync` would misread as a duplicate (a false
  // SYNC_ALREADY_RUNNING), while `work()` would poll a queue that never fills.
  // createQueue is `INSERT ... ON CONFLICT DO NOTHING`, so it is safe from
  // every process on every boot — but it also means options only take effect
  // when the queue is first created; changing them later needs updateQueue.
  for (const name of Object.values(JOB_NAMES)) {
    await boss.createQueue(name, {
      // Keep completed jobs 24h for observability (pg-boss default: 7 days).
      deleteAfterSeconds: COMPLETED_JOB_RETENTION_SECONDS,
      // Serialize sync jobs per source. Under the default `standard` policy a
      // `singletonKey` provides no serialization, so two syncs — or a
      // continuation and a retried predecessor — could run concurrently and
      // race `sources.cursor`. `singleton` allows exactly one active job per
      // `singletonKey` while letting the next one queue behind it. pg-boss
      // forbids changing a policy after creation (updateQueue throws), so it
      // has to be set here.
      ...(name === JOB_NAMES.syncSource
        ? { policy: "singleton" as const }
        : {}),
      // One queued + one active refresh per source (`acl:<id>` key): a tick
      // landing while a refresh runs queues exactly one follow-up.
      ...(name === JOB_NAMES.refreshAcls ? { policy: "stately" as const } : {}),
    });
  }

  // Register the docs-gap-digest as a recurring job. pg-boss v10's
  // `schedule(name, cron, data?, options?)` upserts by `name` (see
  // `ON CONFLICT (name) DO UPDATE` in pg-boss's schedule plan) into its own
  // `<schema>.schedule` table, so calling this on every boot — from every
  // process (api/mcp/worker) that builds this queue — is safe and idempotent,
  // the same way createQueue/updateQueue above are. `schedule.name` has a
  // FOREIGN KEY to `<schema>.queue`, so this MUST run after the createQueue
  // loop above (which already creates a queue for every JOB_NAMES entry,
  // including this one) or the insert fails with an FK violation.
  await boss.schedule(
    JOB_NAMES.docsGapDigest,
    opts.docsGapDigestCron,
    // No payload — `data?: object` doesn't accept `null` in pg-boss's types
    // (types.d.ts's `schedule` signature), unlike the plan's draft snippet.
    undefined,
    { tz: opts.docsGapDigestTz },
  );

  // Register the audit-log-shipping job the same way — upsert-by-name, safe
  // to call from every process on every boot, must run after the createQueue
  // loop above (same FK-to-queue constraint as docsGapDigest).
  await boss.schedule(
    JOB_NAMES.shipAuditLog,
    opts.shipAuditLogCron,
    undefined,
    { tz: opts.shipAuditLogTz },
  );

  // And the ACL refresh tick, the same way (upsert by name, after the
  // createQueue loop).
  await boss.schedule(
    JOB_NAMES.refreshAclsSchedule,
    opts.aclRefreshCron,
    undefined,
    { tz: opts.aclRefreshTz },
  );

  return boss;
}

/**
 * Enqueue a refresh of one source's document ACLs. Returns `null` when a
 * refresh of that source is already queued (the stately policy drops the
 * duplicate), which is not an error: the queued one will run.
 */
export async function enqueueAclRefresh(
  boss: PgBoss,
  payload: RefreshAclsPayload,
): Promise<string | null> {
  return boss.send(
    JOB_NAMES.refreshAcls,
    { sourceId: payload.sourceId },
    {
      singletonKey: `acl:${payload.sourceId}`,
      retryLimit: 2,
      retryDelay: 60,
      retryBackoff: true,
      expireInSeconds: REFRESH_ACLS_EXPIRE_SECONDS,
    },
  );
}

/**
 * The send options of every `syncSource` job, first or continuation. One
 * definition because they must agree: a continuation only queues behind its
 * own active job under the singleton policy if its `singletonKey` matches.
 */
function syncSendOptions(sourceId: string) {
  return {
    singletonKey: `sync:${sourceId}`,
    retryLimit: 3,
    retryDelay: 60,
    retryBackoff: true,
    expireInSeconds: SYNC_EXPIRE_SECONDS,
  } satisfies SendOptions;
}

/** Convenience: enqueue a sync. Producers (the HTTP API) call this. */
export async function enqueueSync(
  boss: PgBoss,
  payload: SyncSourcePayload,
): Promise<string> {
  // One active per source (singleton policy). A second concurrent external
  // trigger QUEUES behind the active one rather than returning null, so this
  // throws only when pg-boss rejects the insert outright.
  const id = await boss.send(
    JOB_NAMES.syncSource,
    payload,
    syncSendOptions(payload.sourceId),
  );
  if (!id) {
    throw new SyncAlreadyRunningError(payload.sourceId);
  }
  return id;
}

/** Enqueue a label sweep. Producers: the label admin services and worker boot. */
export async function enqueueLabelSweep(
  boss: PgBoss,
  payload: LabelSweepPayload,
): Promise<string | null> {
  return boss.send(JOB_NAMES.labelSweep, payload, {
    retryLimit: 5,
    retryDelay: 30,
    retryBackoff: true,
  });
}

/**
 * Re-enqueue a continuation of an in-flight sync (the source has more pages).
 * Carries the SAME `ingestionId` (one history row per logical sync) and the
 * same `singletonKey`, so under the singleton policy it queues behind the
 * still-active current job and runs once that completes — never concurrently.
 * Returns the new job id, or `null` if pg-boss unexpectedly dropped the insert
 * (the caller treats `null` as an error).
 */
export async function enqueueContinuation(
  boss: PgBoss,
  payload: SyncSourcePayload,
): Promise<string | null> {
  return boss.send(
    JOB_NAMES.syncSource,
    {
      ...payload,
      continuation: true,
      continuationCount: (payload.continuationCount ?? 0) + 1,
    },
    syncSendOptions(payload.sourceId),
  );
}
