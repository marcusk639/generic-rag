import { sql, type SQL } from "drizzle-orm";
import type { Db } from "./client.js";

// ============================================================================
// Query-time per-document ACL enforcement (D-39).
//
// A document in `source` mode is governed by source-level access alone. A
// document in `document` mode is served only to a caller whose principals
// (`user:<oid>`, `group:<oid>`, `tenant:<tid>`) intersect its rows in
// `document_acl_entries`. A `document`-mode row with zero entries (an
// unreadable ACL) therefore matches no scoped caller: fail closed.
// ============================================================================

/**
 * The predicate a document row (alias `doc`) must satisfy for a caller with
 * `principals`, as an `AND ...` fragment.
 *
 *   - `null` => admin / no document-level filter: emits nothing.
 *   - `[]`   => only `source`-mode documents (a scoped caller with no subject).
 *   - `[..]` => `source`-mode documents, plus `document`-mode documents with an
 *               entry for one of the principals.
 *
 * The principals travel as ONE bound parameter (a JSON array, because drizzle
 * expands a JS array into one parameter per element and ~21k principals, x3
 * in hybrid search, would pass Postgres' 65535 bind limit), so a malformed value can only fail
 * to match, never widen the predicate. Duplicates are dropped to keep the
 * payload small.
 */
export function aclPredicate(principals: readonly string[] | null): SQL {
  if (principals === null) return sql``;
  const unique = [...new Set(principals)];
  if (unique.length === 0) return sql`AND doc.acl_mode = 'source'`;
  return sql`AND (
    doc.acl_mode = 'source'
    OR EXISTS (
      SELECT 1 FROM document_acl_entries e
      WHERE e.document_id = doc.id
        AND e.principal IN (
          SELECT jsonb_array_elements_text(${JSON.stringify(unique)}::jsonb)
        )
    )
  )`;
}

/**
 * Whether a caller with `principals` may read one document under its ACL
 * mode. `null` (admin) is always true without a query; a missing document is
 * false for every scoped caller. This is the ACL half only: a caller serving
 * the document also needs the source scope and `isDocumentServable`.
 */
export async function isDocumentReadableBy(
  db: Db,
  documentId: string,
  principals: readonly string[] | null,
): Promise<boolean> {
  if (principals === null) return true;
  const rows = await db.execute<{ ok: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM documents doc
      WHERE doc.id = ${documentId}::uuid
        ${aclPredicate(principals)}
    ) AS ok
  `);
  return rows.rows[0]?.ok === true;
}
