import { sql, type SQL } from "drizzle-orm";
import {
  effectiveSourceFilter,
  enforcedAclPrincipals,
  type AuthorizationScope,
} from "@rag/core";
import { aclPredicate } from "./acl-enforcement.js";
import type { Db } from "./client.js";
import {
  resolveNeverAllowLabelIds,
  servableDocumentPredicate,
} from "./label-enforcement.js";

// ============================================================================
// Graph visibility (D-45). The ONLY place graph reads get permission logic.
//
// A node or edge carries no permissions of its own. A caller sees it when at
// least one piece of its evidence comes from a document the caller may read,
// and sees only those citations. "May read" is exactly what hybrid search
// applies to chunks, the same four mandatory filters over `documents doc`:
// lifecycle, enforced sources, the label boundary and the per-document ACL.
// Reusing them, rather than restating them, is what keeps the graph from ever
// showing what retrieval would hide.
// ============================================================================

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The resolved inputs of the four filters, for one request. */
export interface GraphVisibility {
  /** `null` = admin (every source); `[]` = nothing. */
  enforcedSourceIds: string[] | null;
  /** `null` = no per-document filter (admin); `[]` = source-mode only. */
  aclPrincipals: string[] | null;
  /** Never-allow label ids (resolved from names). */
  excludedLabelIds: string[];
}

/**
 * The visibility a request runs under. `requestedSourceIds` is the caller's
 * own pick (a tool's `repo` argument, a knowledge base picked in an app),
 * intersected with the scope exactly as the retriever does
 * (`effectiveSourceFilter`): it can narrow, never widen, and a pick outside
 * the scope leaves nothing. `undefined` means "no pick"; `[]` means "pick
 * nothing" and sees nothing. A malformed or duplicate id is dropped, so it
 * reads as a missing source rather than failing the query.
 */
export async function resolveGraphVisibility(
  db: Db,
  scope: AuthorizationScope,
  neverAllowLabels: readonly string[],
  requestedSourceIds?: readonly string[],
): Promise<GraphVisibility> {
  return {
    enforcedSourceIds: effectiveSourceFilter(
      requestedSourceIds === undefined
        ? undefined
        : [...new Set(requestedSourceIds.filter((id) => UUID.test(id)))],
      scope.enforcedSourceIds,
    ),
    aclPrincipals: enforcedAclPrincipals(scope),
    excludedLabelIds: await resolveNeverAllowLabelIds(db, neverAllowLabels),
  };
}

/**
 * Whether the visibility admits nothing, so a read can skip the database.
 * Only an empty source list qualifies: principals `[]` still admit
 * source-mode documents.
 */
export function isGraphDenyAll(vis: GraphVisibility): boolean {
  return vis.enforcedSourceIds !== null && vis.enforcedSourceIds.length === 0;
}

/**
 * The `AND ...` conditions a document row (alias `doc`) must meet to support
 * anything the caller sees: the same four filters as hybrid search's
 * `mandatoryPreFilter`. An empty source list emits `AND false` rather than
 * nothing, so a caller that forgets `isGraphDenyAll` still gets no rows.
 */
export function servableDocumentFilter(vis: GraphVisibility): SQL {
  const sources =
    vis.enforcedSourceIds === null
      ? sql``
      : vis.enforcedSourceIds.length === 0
        ? sql`AND false`
        : sql`AND doc.source_id IN (${sql.join(
            vis.enforcedSourceIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`;
  return sql`
    AND doc.lifecycle_status = 'active'
    ${sources}
    AND ${servableDocumentPredicate(vis.excludedLabelIds)}
    ${aclPredicate(vis.aclPrincipals)}`;
}

/**
 * `EXISTS` evidence matching `target` (a condition on `ge`, such as
 * `ge.node_id = n.id`) whose document the caller may read.
 */
export function visibleEvidenceExists(target: SQL, vis: GraphVisibility): SQL {
  return sql`EXISTS (
    SELECT 1 FROM graph_evidence ge
    JOIN documents doc ON doc.id = ge.document_id
    WHERE (${target})
      ${servableDocumentFilter(vis)}
  )`;
}
