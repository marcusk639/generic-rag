import { and, asc, eq, gt, sql } from "drizzle-orm";
import { isAclPrincipal, type AclReading } from "@rag/core";
import type { Db } from "./client.js";
import { documents, sources } from "./schema.js";
import { documentAclEntries } from "./schema-document-acl.js";

// ============================================================================
// Per-document ACL storage (D-39). A document is in `source` mode (today's
// per-source access) or `document` mode (served only to callers whose
// principals intersect its entries). Every write here fails closed: anything
// short of a fully valid `resolved` reading leaves `document` mode with ZERO
// entries, which no scoped caller can read.
//
// Source-level enforcement lives in `sources.config.enforcePermissions` and is
// changed only by `setSourcePermissionEnforcement`, which takes the source row
// FOR UPDATE. `upsertDocument` reads it under FOR KEY SHARE, so a document
// write and an enforcement change never interleave.
// ============================================================================

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** A pool-level handle or an open transaction. */
export type DbOrTx = Db | Tx;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_REFRESH_BATCH = 1000;

/**
 * Replace a document's access list with `reading`, atomically (a savepoint
 * when `tx` is already a transaction), and put the document in `document`
 * mode. `resolved` writes its distinct principals and stamps `acl_synced_at`.
 * `unreadable`, or a `resolved` reading with ANY malformed principal, writes
 * zero entries and clears `acl_synced_at`: never a partial list.
 * Throws when the document does not exist.
 */
export async function replaceDocumentAcl(
  tx: DbOrTx,
  documentId: string,
  reading: AclReading,
): Promise<void> {
  const valid =
    reading.kind === "resolved" && reading.principals.every(isAclPrincipal);
  const principals = valid ? [...new Set(reading.principals)] : [];
  await tx.transaction(async (t) => {
    // Row lock first: serializes concurrent replacements of the same document.
    const updated = await t
      .update(documents)
      .set({
        aclMode: "document",
        aclSyncedAt: valid ? sql`now()` : null,
        aclRevision: sql`${documents.aclRevision} + 1`,
        aclWrittenAt: sql`now()`,
      })
      .where(eq(documents.id, documentId))
      .returning({ id: documents.id });
    if (updated.length === 0) {
      throw new Error("replaceDocumentAcl: document not found");
    }
    await t
      .delete(documentAclEntries)
      .where(eq(documentAclEntries.documentId, documentId));
    if (principals.length > 0) {
      await t
        .insert(documentAclEntries)
        .values(principals.map((principal) => ({ documentId, principal })));
    }
  });
}

/**
 * Turn per-document enforcement on or off for a source, in one transaction.
 *
 * On: sets `config.enforcePermissions = true`, puts EVERY existing document of
 * the source in `document` mode with zero entries (hidden until a sync writes
 * its ACL), and nulls `sources.cursor` so the next sync is a full one.
 * Off: sets it false and returns every document to `source` mode, deleting
 * the entries. The cursor is kept: nothing needs re-reading.
 *
 * Not a no-op when the state already matches: enabling again hides the
 * source until the next full sync. Throws when the source does not exist.
 * Admin-only; the caller (services) authorizes.
 */
export async function setSourcePermissionEnforcement(
  db: Db,
  sourceId: string,
  enabled: boolean,
): Promise<void> {
  await db.transaction(async (tx) => {
    // FOR UPDATE conflicts with upsertDocument's FOR KEY SHARE read.
    const locked = await tx.execute<{ id: string }>(
      sql`SELECT id FROM sources WHERE id = ${sourceId} FOR UPDATE`,
    );
    if (locked.rows.length === 0) {
      throw new Error("setSourcePermissionEnforcement: source not found");
    }
    await tx
      .update(sources)
      .set({
        config: sql`jsonb_set(${sources.config}, '{enforcePermissions}', to_jsonb(${enabled}::boolean))`,
        ...(enabled ? { cursor: null } : {}),
        updatedAt: sql`now()`,
      })
      .where(eq(sources.id, sourceId));
    await tx.execute(sql`
      DELETE FROM document_acl_entries e
      USING documents d
      WHERE e.document_id = d.id AND d.source_id = ${sourceId}
    `);
    await tx
      .update(documents)
      .set({
        aclMode: enabled ? "document" : "source",
        aclSyncedAt: null,
        aclRevision: sql`${documents.aclRevision} + 1`,
      })
      .where(eq(documents.sourceId, sourceId));
  });
}

/** Ids of every source whose `config.enforcePermissions` is true. */
export async function listPermissionEnforcingSourceIds(
  db: DbOrTx,
): Promise<string[]> {
  const rows = await db
    .select({ id: sources.id })
    .from(sources)
    .where(sql`${sources.config}->'enforcePermissions' = 'true'::jsonb`)
    .orderBy(asc(sources.id));
  return rows.map((r) => r.id);
}

/** What `refreshDocumentAcl` did. */
export type AclRefreshWrite =
  "written" | "notEnforcing" | "documentGone" | "stale";

/**
 * The scheduled refresh's write: `replaceDocumentAcl`, but only while the
 * source still enforces, decided under FOR KEY SHARE on the source row (the
 * lock `upsertDocument` takes, which `setSourcePermissionEnforcement`'s FOR
 * UPDATE waits on). Without it a refresh racing a toggle-off would put a
 * document back in `document` mode after the toggle returned it to `source`
 * mode, stranding it hidden. `notEnforcing`: unknown source or enforcement
 * off, nothing written. `documentGone`: the document no longer exists in
 * this source (a sync deleted it), nothing written. `stale`: the document's
 * `aclRevision` is no longer `expectedRevision` (the value read, with the
 * document, before the Graph call), so a sync or toggle wrote a newer list in
 * between; the reading is dropped rather than restoring a revoked grant, and
 * the next refresh reads again. Checked under a row lock on the document, the
 * same lock `replaceDocumentAcl` takes.
 */
export async function refreshDocumentAcl(
  db: Db,
  sourceId: string,
  documentId: string,
  reading: AclReading,
  expectedRevision: number,
): Promise<AclRefreshWrite> {
  return db.transaction(async (tx) => {
    const source = await tx.execute<{ enforced: boolean }>(sql`
      SELECT COALESCE(config->'enforcePermissions' = 'true'::jsonb, false)
        AS enforced
      FROM sources WHERE id = ${sourceId} FOR KEY SHARE
    `);
    if (source.rows[0]?.enforced !== true) return "notEnforcing";
    const doc = await tx
      .select({ id: documents.id, revision: documents.aclRevision })
      .from(documents)
      .where(
        and(eq(documents.id, documentId), eq(documents.sourceId, sourceId)),
      )
      .for("update");
    if (doc.length === 0) return "documentGone";
    if (doc[0]!.revision !== expectedRevision) return "stale";
    await replaceDocumentAcl(tx, documentId, reading);
    return "written";
  });
}

/**
 * One keyset page of a source's `document`-mode documents, ordered by id, for
 * the scheduled ACL refresh. Pass the last id of the previous page as
 * `afterId` (null for the first page). `limit` is 1–1000.
 */
export async function listAclRefreshBatch(
  db: DbOrTx,
  sourceId: string,
  afterId: string | null,
  limit: number,
): Promise<{ id: string; externalId: string; aclRevision: number }[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_REFRESH_BATCH) {
    throw new RangeError(
      `listAclRefreshBatch: limit must be an integer 1-${MAX_REFRESH_BATCH}`,
    );
  }
  if (afterId !== null && !UUID.test(afterId)) {
    throw new TypeError("listAclRefreshBatch: afterId must be a uuid");
  }
  return db
    .select({
      id: documents.id,
      externalId: documents.externalId,
      aclRevision: documents.aclRevision,
    })
    .from(documents)
    .where(
      and(
        eq(documents.sourceId, sourceId),
        eq(documents.aclMode, "document"),
        afterId === null ? undefined : gt(documents.id, afterId),
      ),
    )
    .orderBy(asc(documents.id))
    .limit(limit);
}
