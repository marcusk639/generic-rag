import { isAclPrincipal, type AclReading } from "@rag/core";
import {
  getSource,
  listAclRefreshBatch,
  listPermissionEnforcingSourceIds,
  refreshDocumentAcl,
} from "@rag/db";
import { enqueueAclRefresh, type RefreshAclsPayload } from "@rag/ingestion";
import type { JobWithMetadata } from "pg-boss";
import type { WorkerDeps } from "../deps.js";

/**
 * Scheduled ACL refresh (D-39). The `rag.refresh_acls_schedule` tick fans
 * out one `rag.refresh_acls` job per source with `enforcePermissions`; each
 * re-reads every `document`-mode document's access list through
 * `connector.readAcl` (permissions only, never content) and replaces the
 * stored entries. This is how a grant revoked in SharePoint stops being
 * served: within one `ACL_REFRESH_CRON` interval plus the run's length.
 *
 * Fail closed throughout: a failed read, a connector that cannot be built,
 * or one without `readAcl` writes `unreadable` (zero entries, the document is
 * hidden until a later read succeeds). An old grant is never kept.
 */

/** Documents read per keyset page. */
export const ACL_REFRESH_PAGE_SIZE = 200;

/**
 * Permission reads in flight at once. Each read is a few Graph (and possibly
 * SharePoint REST) calls on the source's shared, throttled quota.
 */
const READ_CONCURRENCY = 4;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A reason code is logged only when it looks like one (never a URL or text). */
const REASON_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

type Outcome =
  | "completed"
  | "invalidPayload"
  | "sourceMissing"
  | "notEnforcing"
  | "enforcementTurnedOff"
  | "failed";

type Reader = (externalId: string) => Promise<AclReading>;

const unreadable = (reason: string): AclReading => ({
  kind: "unreadable",
  reason,
});

/** The scheduled tick: enqueue a refresh for every enforcing source. */
export async function handleRefreshAclsSchedule(
  job: JobWithMetadata<object | null>,
  deps: WorkerDeps,
): Promise<void> {
  const ids = await listPermissionEnforcingSourceIds(deps.db);
  let enqueued = 0;
  let alreadyQueued = 0;
  for (const sourceId of ids) {
    const id = await enqueueAclRefresh(deps.queue, { sourceId });
    if (id) enqueued++;
    else alreadyQueued++;
  }
  deps.logger.child({ jobId: job.id }).info(
    {
      marker: "acl.refresh.scheduled",
      sources: ids.length,
      enqueued,
      alreadyQueued,
    },
    "acl refresh scheduled",
  );
}

/**
 * Refresh one source. Logs exactly one `acl.refresh.summary` line per run
 * (counts and reason codes only), including when it fails; a database error
 * is rethrown so pg-boss retries. The whole source is one job: the stately
 * queue keeps at most one queued and one active per source.
 */
export async function handleRefreshAcls(
  job: JobWithMetadata<RefreshAclsPayload | null>,
  deps: WorkerDeps,
): Promise<void> {
  const started = Date.now();
  const rawId = job.data?.sourceId;
  const sourceId = typeof rawId === "string" && UUID.test(rawId) ? rawId : null;
  const log = deps.logger.child({ jobId: job.id });
  const counts = {
    pages: 0,
    documents: 0,
    resolved: 0,
    unreadable: 0,
    documentGone: 0,
    stale: 0,
  };
  const unreadableReasons: Record<string, number> = {};
  let outcome: Outcome = "failed";

  try {
    outcome = sourceId
      ? await refreshSource(sourceId, deps, counts, unreadableReasons)
      : "invalidPayload";
  } finally {
    log.info(
      {
        marker: "acl.refresh.summary",
        sourceId,
        outcome,
        ...counts,
        unreadableReasons,
        durationMs: Date.now() - started,
      },
      "acl refresh summary",
    );
  }
}

async function refreshSource(
  sourceId: string,
  deps: WorkerDeps,
  counts: {
    pages: number;
    documents: number;
    resolved: number;
    unreadable: number;
    documentGone: number;
    stale: number;
  },
  reasons: Record<string, number>,
): Promise<Outcome> {
  const { db } = deps;
  const source = await getSource(db, sourceId);
  if (!source) return "sourceMissing";
  if (source.config.enforcePermissions !== true) return "notEnforcing";

  const read = buildReader(source, deps);
  let afterId: string | null = null;
  for (;;) {
    // Re-check before every page after the first: a toggle-off mid-run ends
    // the run (each write also re-checks under the source lock).
    if (counts.pages > 0) {
      const current = await getSource(db, sourceId);
      if (current?.config.enforcePermissions !== true) {
        return "enforcementTurnedOff";
      }
    }
    const batch = await listAclRefreshBatch(
      db,
      sourceId,
      afterId,
      ACL_REFRESH_PAGE_SIZE,
    );
    if (batch.length === 0) return "completed";
    counts.pages++;

    let turnedOff = false;
    await forEachLimit(batch, READ_CONCURRENCY, async (doc) => {
      if (turnedOff) return;
      const reading = await safeRead(read, doc.externalId);
      if (turnedOff) return;
      const write = await refreshDocumentAcl(
        db,
        sourceId,
        doc.id,
        reading,
        doc.aclRevision,
      );
      if (write === "notEnforcing") {
        turnedOff = true;
        return;
      }
      if (write === "stale") {
        // A sync wrote a newer list while Graph was read; the next refresh
        // reads again.
        counts.stale++;
        return;
      }
      counts.documents++;
      if (write === "documentGone") {
        counts.documentGone++;
        return;
      }
      const effective = storedAs(reading);
      if (effective.kind === "resolved") {
        counts.resolved++;
      } else {
        const code = REASON_CODE.test(effective.reason)
          ? effective.reason
          : "other";
        reasons[code] = (reasons[code] ?? 0) + 1;
        counts.unreadable++;
      }
    });
    if (turnedOff) return "enforcementTurnedOff";
    if (batch.length < ACL_REFRESH_PAGE_SIZE) return "completed";
    afterId = batch[batch.length - 1]!.id;
  }
}

/**
 * The connector's `readAcl`, or a reader that hides every document when
 * there is none to call: a connector that cannot be built (bad config,
 * missing credentials) or one without permission reads.
 */
function buildReader(
  source: NonNullable<Awaited<ReturnType<typeof getSource>>>,
  deps: WorkerDeps,
): Reader {
  let connector;
  try {
    connector = deps.makeConnector({
      id: source.id,
      kind: source.kind,
      config: source.config,
      labelSource: source.labelSource,
    });
  } catch (err) {
    deps.logger.warn(
      {
        marker: "acl.refresh.connector_unavailable",
        sourceId: source.id,
        errorName: err instanceof Error ? err.name : "unknown",
      },
      "acl refresh: connector could not be built; documents stay hidden",
    );
    return async () => unreadable("connectorUnavailable");
  }
  if (typeof connector.readAcl !== "function") {
    return async () => unreadable("aclNotSupported");
  }
  return (externalId) => connector.readAcl!(externalId);
}

/** `readAcl` must not throw; if one does, the document is hidden. */
async function safeRead(read: Reader, externalId: string): Promise<AclReading> {
  try {
    return await read(externalId);
  } catch {
    return unreadable("readFailed");
  }
}

/** What `replaceDocumentAcl` will store: a malformed principal hides it. */
function storedAs(reading: AclReading): AclReading {
  if (
    reading.kind === "resolved" &&
    !reading.principals.every(isAclPrincipal)
  ) {
    return unreadable("malformedPrincipal");
  }
  return reading;
}

/** Run `fn` over `items` with at most `limit` calls in flight. */
async function forEachLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, lane),
  );
}
