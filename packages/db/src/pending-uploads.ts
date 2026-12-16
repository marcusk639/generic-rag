import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "./client.js";
import { pendingUploads } from "./schema.js";

/**
 * Settling claimed uploads. `claimPendingUploads` (`queries.ts`) flips a batch
 * from "pending" to "ingested" before the `custom` connector reads any bytes,
 * so a row the connector could not ingest must be moved on explicitly:
 *
 * - "failed" for an upload whose object is missing — terminal, a re-upload is
 *   the remedy, and `status` now says so instead of claiming it was ingested;
 * - back to "pending" for rows a page abandoned on a transient failure, so the
 *   next sync claims them again instead of losing them.
 *
 * Both only touch rows still "ingested" for the given source, i.e. rows this
 * claim produced; a row in any other state is left alone. `status` is free
 * text ("pending" | "ingested" | "failed", `schema.ts`), so neither value
 * needs a migration.
 */
export type ClaimedUploadOutcome = "failed" | "pending";

/** The UPDATE behind {@link settleClaimedUploads}; exported for SQL tests. */
export function settleClaimedUploadsQuery(
  db: Db,
  sourceId: string,
  externalIds: readonly string[],
  status: ClaimedUploadOutcome,
) {
  return db
    .update(pendingUploads)
    .set({ status })
    .where(
      and(
        eq(pendingUploads.sourceId, sourceId),
        eq(pendingUploads.status, "ingested"),
        inArray(pendingUploads.externalId, [...externalIds]),
      ),
    )
    .returning({ externalId: pendingUploads.externalId });
}

/**
 * Move claimed uploads of one source to `status`. Returns how many rows
 * changed. An empty id list is a no-op that issues no query.
 */
export async function settleClaimedUploads(
  db: Db,
  sourceId: string,
  externalIds: readonly string[],
  status: ClaimedUploadOutcome,
): Promise<number> {
  if (externalIds.length === 0) return 0;
  const rows = await settleClaimedUploadsQuery(
    db,
    sourceId,
    externalIds,
    status,
  );
  return rows.length;
}
