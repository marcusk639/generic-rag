import { sql } from "drizzle-orm";
import type { AclReading } from "@rag/core";
import type { Db } from "./client.js";
import { replaceDocumentAcl } from "./document-acl.js";
import {
  resolveNeverAllowLabelIds,
  servableLabelsPredicate,
} from "./label-enforcement.js";
import type { NewDocument } from "./schema.js";

/** Why a write-time check quarantined a document (stored and audited). */
export const WRITE_TIME_QUARANTINE_REASON =
  "label not servable under the label policy current at write time";

/**
 * Upsert a document keyed by (sourceId, externalId). Returns the row id, a
 * flag saying whether content changed (callers re-chunk and re-embed only
 * then), and whether the write left the document QUARANTINED.
 *
 * The write re-checks the label policy as it stands at write time. The ingest
 * gate decided against the policy it read at the start of the document; if
 * the policy was tightened since, the row is written quarantined instead of
 * served, so a later loosening can never resurrect a document no gate passed
 * under the current policy. A successful write is otherwise the ONLY thing
 * that lifts a quarantine set by the label sweep.
 *
 * The SHARE lock on `label_policy_versions` conflicts with the EXCLUSIVE lock
 * `appendPolicyVersion` takes, so no policy version can commit between this
 * check and this write: a tightening either lands before (and the check sees
 * it) or after (and its sweep, enqueued after it commits, sees this row).
 * Concurrent upserts share the lock and do not block each other.
 *
 * Per-document ACLs (D-39) follow the source's enforcement as it stands at
 * write time, read under FOR KEY SHARE on the source row (which
 * `setSourcePermissionEnforcement`'s FOR UPDATE waits for). With enforcement
 * on, a NEW row is inserted in `document` mode (hidden until it has entries),
 * and `row.acl`, when given, replaces the entries in this same transaction.
 * Without `row.acl` an existing row's ACL mode and entries are left as they
 * are. With enforcement off, `row.acl` is ignored, so a sync that read the
 * old config cannot strand a row in `document` mode.
 */
export async function upsertDocument(
  db: Db,
  row: Omit<
    NewDocument,
    "aclMode" | "aclSyncedAt" | "aclRevision" | "aclWrittenAt"
  > & {
    acl?: AclReading;
    /**
     * `aclReadMarker(db)`, taken BEFORE the permissions in `acl` were read. If
     * the document's access list was written after it (a scheduled refresh),
     * `acl` is dropped and the content is still written, so a sync can never
     * overwrite a refresh that committed while it ran. Conservative: a refresh
     * whose Graph read predates the marker but commits after it also wins, and
     * its list stands until the next refresh. Omit it and `acl` always writes.
     */
    aclReadStartedAt?: string;
  },
  gate: { neverAllowLabels: readonly string[] },
): Promise<{
  id: string;
  contentChanged: boolean;
  quarantined: boolean;
  /** `acl` was dropped because a newer access list is stored. */
  aclSkipped: boolean;
}> {
  const excludedLabelIds = await resolveNeverAllowLabelIds(
    db,
    gate.neverAllowLabels,
  );
  // Built element-wise: drizzle expands a JS array into separate parameters.
  const gateLabels = row.gateLabelIds?.length
    ? sql`ARRAY[${sql.join(
        row.gateLabelIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}]::uuid[]`
    : sql`'{}'::uuid[]`;
  const servable = servableLabelsPredicate(
    sql`${row.labelId ?? null}::uuid`,
    gateLabels,
    excludedLabelIds,
  );

  return db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE label_policy_versions IN SHARE MODE`);
    const source = await tx.execute<{ enforced: boolean }>(sql`
      SELECT COALESCE(config->'enforcePermissions' = 'true'::jsonb, false)
        AS enforced
      FROM sources WHERE id = ${row.sourceId} FOR KEY SHARE
    `);
    const enforced = source.rows[0]?.enforced === true;
    // Race-safe single-statement upsert. A CTE `prev` snapshots the existing
    // row's hash BEFORE the upserting CTE runs (all CTEs share one snapshot);
    // `xmax = 0` after RETURNING means a fresh insert -- content changed.
    const result = await tx.execute<{
      id: string;
      content_changed: boolean;
      quarantined: boolean;
    }>(sql`
      WITH prev AS (
        SELECT content_hash
        FROM documents
        WHERE source_id = ${row.sourceId} AND external_id = ${row.externalId}
      ),
      upserted AS (
        INSERT INTO documents (
          source_id, external_id, title, mime_type, source_modified_at,
          content_hash, size_bytes, metadata, markdown, label_id, gate_label_ids,
          quarantined_at, quarantine_reason, acl_mode
        )
        VALUES (
          ${row.sourceId}, ${row.externalId}, ${row.title}, ${row.mimeType},
          ${row.sourceModifiedAt ?? null}, ${row.contentHash},
          ${row.sizeBytes ?? null}, ${JSON.stringify(row.metadata)}::jsonb,
          ${row.markdown}, ${row.labelId ?? null}, ${gateLabels},
          CASE WHEN ${servable} THEN NULL ELSE now() END,
          CASE WHEN ${servable} THEN NULL ELSE ${WRITE_TIME_QUARANTINE_REASON} END,
          ${enforced ? "document" : "source"}::acl_mode
        )
        -- NOTE: this SET list is deliberately explicit, and lifecycle_status is
        -- deliberately absent from it. A document withdrawn by the P0 gate #1
        -- content audit must stay withdrawn across a re-sync; adding
        -- lifecycle_status here (or switching to a set-every-column pattern)
        -- would silently resurrect it the next time its source file is edited.
        -- Covered by tests/e2e/src/specs/lifecycle-withdrawn.spec.ts.
        -- acl_mode is absent for the same reason: only document-acl.ts moves
        -- an existing row between ACL modes.
        ON CONFLICT (source_id, external_id) DO UPDATE SET
          title              = EXCLUDED.title,
          mime_type          = EXCLUDED.mime_type,
          source_modified_at = EXCLUDED.source_modified_at,
          content_hash       = EXCLUDED.content_hash,
          size_bytes         = EXCLUDED.size_bytes,
          metadata           = EXCLUDED.metadata,
          markdown           = EXCLUDED.markdown,
          label_id           = EXCLUDED.label_id,
          gate_label_ids     = EXCLUDED.gate_label_ids,
          -- Lifted only when the labels are servable at write time; otherwise
          -- (re)quarantined. See the function comment.
          quarantined_at     = EXCLUDED.quarantined_at,
          quarantine_reason  = EXCLUDED.quarantine_reason
        RETURNING id, xmax, quarantined_at
      )
      SELECT
        u.id,
        (
          u.xmax = 0
          OR (SELECT content_hash FROM prev) IS DISTINCT FROM ${row.contentHash}
        ) AS content_changed,
        (u.quarantined_at IS NOT NULL) AS quarantined
      FROM upserted u
    `);
    const head = result.rows[0];
    if (!head) throw new Error("upsertDocument: no row returned");
    let aclSkipped = false;
    if (enforced && row.acl) {
      if (row.aclReadStartedAt) {
        // The upsert above holds this row's lock, so no refresh can write
        // between this check and the replace.
        const written = await tx.execute<{ newer: boolean }>(sql`
          SELECT COALESCE(acl_written_at > ${row.aclReadStartedAt}::timestamptz, false)
            AS newer
          FROM documents WHERE id = ${head.id}
        `);
        aclSkipped = written.rows[0]?.newer === true;
      }
      if (!aclSkipped) await replaceDocumentAcl(tx, head.id, row.acl);
    }
    return {
      id: head.id,
      contentChanged: head.content_changed,
      quarantined: head.quarantined,
      aclSkipped,
    };
  });
}

/**
 * The database clock now, as an opaque string for `upsertDocument`'s
 * `aclReadStartedAt`. Take it before reading a source's permissions: only the
 * database clock is compared with `acl_written_at`, so connector hosts need no
 * synchronized time.
 */
export async function aclReadMarker(db: Db): Promise<string> {
  const r = await db.execute<{ t: string }>(
    sql`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC',
                       'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`,
  );
  return r.rows[0]!.t;
}
