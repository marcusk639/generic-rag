import { sql, type SQL } from "drizzle-orm";
import type { Db } from "./client.js";
import {
  isGraphDenyAll,
  visibleEdgeCondition,
  visibleEvidenceFrom,
  visibleNodeExists,
  type GraphVisibility,
} from "./graph-visibility.js";

// ============================================================================
// Permission-filtered graph reads (D-45, spec §10). Every permission check
// comes from graph-visibility.ts; nothing here decides what a caller may see.
//
// - A node is visible through its own readable evidence.
// - An edge is visible through its own readable evidence, and only when both
//   endpoints are visible.
// - Only readable citations are returned, newest first, at most
//   GRAPH_CITATIONS_PER_ITEM per item, with the count of all readable ones.
// - A forbidden start node gives exactly the result a missing one does.
//
// The walk runs one query per hop against the set of nodes already reached,
// rather than one recursive CTE: a CTE that tracks paths to stop cycles
// grows with the number of paths, which explodes around hub nodes, while a
// visited set stays bounded by the limit. All queries of one read share a
// read-only repeatable-read snapshot.
// ============================================================================

/** Mirrors the engine's MAX_CITATIONS_PER_ITEM. */
export const GRAPH_CITATIONS_PER_ITEM = 20;
export const GRAPH_MAX_HOPS = 3;
export const GRAPH_DEFAULT_NEIGHBORHOOD_LIMIT = 100;
export const GRAPH_MAX_NEIGHBORHOOD_LIMIT = 500;

export interface GraphCitationRow {
  documentId: string;
  sourceId: string;
  externalId: string;
  lineStart: number | null;
  lineEnd: number | null;
  section: string | null;
  chunkOrdinal: number | null;
  builder: string;
  confidence: string | null;
  detail: Record<string, string | number | boolean>;
}

export interface GraphNodeRow {
  id: string;
  kind: string;
  key: string;
  displayName: string;
  evidence: GraphCitationRow[];
  evidenceTotal: number;
}

export interface GraphEdgeRow {
  id: string;
  kind: string;
  srcNodeId: string;
  dstNodeId: string;
  evidence: GraphCitationRow[];
  evidenceTotal: number;
}

export interface GraphNeighborhoodQuery {
  from: { kind: string; key: string };
  /** Edge kinds to follow; omitted = all, `[]` = none. */
  edgeKinds?: string[];
  direction: "out" | "in" | "both";
  maxHops: 1 | 2 | 3;
  /** Most nodes to return, the start node included; clamped to 1..500. */
  limit: number;
}

export interface GraphNeighborhoodRows {
  nodes: GraphNodeRow[];
  edges: GraphEdgeRow[];
  truncated: boolean;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const empty = (): GraphNeighborhoodRows => ({
  nodes: [],
  edges: [],
  truncated: false,
});

/** A uuid[] built from one JSON parameter, whatever the list's length. */
const uuidArray = (ids: readonly string[]) =>
  sql`ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid)`;

const kindFilter = (kinds: readonly string[] | undefined) =>
  kinds === undefined
    ? sql``
    : sql`AND e.kind IN (SELECT jsonb_array_elements_text(${JSON.stringify(kinds)}::jsonb))`;

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return GRAPH_DEFAULT_NEIGHBORHOOD_LIMIT;
  return Math.min(GRAPH_MAX_NEIGHBORHOOD_LIMIT, Math.max(1, Math.trunc(limit)));
}

function readSnapshot<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(fn, {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

async function citationsFor(
  tx: Tx,
  vis: GraphVisibility,
  column: "node_id" | "edge_id",
  ids: readonly string[],
): Promise<Map<string, { evidence: GraphCitationRow[]; total: number }>> {
  const out = new Map<
    string,
    { evidence: GraphCitationRow[]; total: number }
  >();
  if (ids.length === 0) return out;
  const col = column === "node_id" ? sql`ge.node_id` : sql`ge.edge_id`;
  const rows = await tx.execute<{
    target: string;
    document_id: string;
    source_id: string;
    external_id: string;
    line_start: number | null;
    line_end: number | null;
    section: string | null;
    chunk_ordinal: number | null;
    builder: string;
    confidence: string | null;
    detail: Record<string, string | number | boolean> | null;
    total: string;
  }>(sql`
    SELECT x.* FROM (
      SELECT ${col} AS target, doc.id AS document_id, doc.source_id, doc.external_id,
        ge.line_start, ge.line_end, ge.section, ge.chunk_ordinal, ge.builder,
        ge.confidence, ge.detail,
        row_number() OVER (PARTITION BY ${col} ORDER BY ge.id DESC) AS rn,
        count(*) OVER (PARTITION BY ${col}) AS total
      ${visibleEvidenceFrom(sql`${col} = ANY(${uuidArray(ids)})`, vis)}
    ) x
    WHERE x.rn <= ${GRAPH_CITATIONS_PER_ITEM}
    ORDER BY x.target, x.rn`);
  for (const r of rows.rows) {
    let entry = out.get(r.target);
    if (!entry)
      out.set(r.target, (entry = { evidence: [], total: Number(r.total) }));
    entry.evidence.push({
      documentId: r.document_id,
      sourceId: r.source_id,
      externalId: r.external_id,
      lineStart: r.line_start,
      lineEnd: r.line_end,
      section: r.section,
      chunkOrdinal: r.chunk_ordinal,
      builder: r.builder,
      confidence: r.confidence,
      detail: r.detail ?? {},
    });
  }
  return out;
}

/** Visible nodes among `ids`, with their citations, in the order of `ids`. */
async function loadNodes(
  tx: Tx,
  vis: GraphVisibility,
  ids: readonly string[],
): Promise<GraphNodeRow[]> {
  if (ids.length === 0) return [];
  const rows = await tx.execute<{
    id: string;
    kind: string;
    key: string;
    display_name: string;
  }>(sql`
    SELECT n.id, n.kind, n.key, n.display_name FROM graph_nodes n
    WHERE n.id = ANY(${uuidArray(ids)}) AND ${visibleNodeExists(sql`n.id`, vis)}`);
  const byId = new Map(rows.rows.map((r) => [r.id, r]));
  const cites = await citationsFor(tx, vis, "node_id", [...byId.keys()]);
  return ids.flatMap((id) => {
    const r = byId.get(id);
    const c = cites.get(id);
    // A node without readable evidence is not visible, whatever else says so.
    if (!r || !c) return [];
    return [
      {
        id,
        kind: r.kind,
        key: r.key,
        displayName: r.display_name,
        evidence: c.evidence,
        evidenceTotal: c.total,
      },
    ];
  });
}

async function visibleNodeId(
  tx: Tx,
  vis: GraphVisibility,
  ref: { kind: string; key: string },
): Promise<string | null> {
  const r = await tx.execute<{ id: string }>(sql`
    SELECT n.id FROM graph_nodes n
    WHERE n.kind = ${ref.kind} AND n.key = ${ref.key}
      AND ${visibleNodeExists(sql`n.id`, vis)}`);
  return r.rows[0]?.id ?? null;
}

/** The node `ref` with its readable citations, or null if missing or hidden. */
export async function findVisibleGraphNode(
  db: Db,
  vis: GraphVisibility,
  ref: { kind: string; key: string },
): Promise<GraphNodeRow | null> {
  if (isGraphDenyAll(vis)) return null;
  return readSnapshot(db, async (tx) => {
    const id = await visibleNodeId(tx, vis, ref);
    if (id === null) return null;
    return (await loadNodes(tx, vis, [id]))[0] ?? null;
  });
}

/**
 * The visible nodes within `maxHops` of `from`, following visible edges of
 * the given kinds in the given direction, nearest first, and the visible
 * edges among them. `truncated` says more nodes were reachable than `limit`.
 */
export async function visibleGraphNeighborhood(
  db: Db,
  vis: GraphVisibility,
  q: GraphNeighborhoodQuery,
): Promise<GraphNeighborhoodRows> {
  if (
    !Number.isInteger(q.maxHops) ||
    q.maxHops < 1 ||
    q.maxHops > GRAPH_MAX_HOPS
  )
    throw new RangeError(`maxHops must be 1..${GRAPH_MAX_HOPS}`);
  if (isGraphDenyAll(vis)) return empty();
  const limit = clampLimit(q.limit);

  return readSnapshot(db, async (tx) => {
    const start = await visibleNodeId(tx, vis, q.from);
    if (start === null) return empty();

    const order = [start];
    let frontier = [start];
    let truncated = false;
    const kinds = kindFilter(q.edgeKinds);
    const follows = q.edgeKinds === undefined || q.edgeKinds.length > 0;

    for (
      let hop = 1;
      follows && hop <= q.maxHops && frontier.length > 0;
      hop++
    ) {
      const remaining = limit - order.length;
      const f = uuidArray(frontier);
      const [match, other]: [SQL, SQL] =
        q.direction === "out"
          ? [sql`e.src_node_id = ANY(${f})`, sql`e.dst_node_id`]
          : q.direction === "in"
            ? [sql`e.dst_node_id = ANY(${f})`, sql`e.src_node_id`]
            : [
                sql`(e.src_node_id = ANY(${f}) OR e.dst_node_id = ANY(${f}))`,
                sql`CASE WHEN e.src_node_id = ANY(${f}) THEN e.dst_node_id ELSE e.src_node_id END`,
              ];
      const found = await tx.execute<{ id: string }>(sql`
        SELECT x.other AS id FROM (
          SELECT ${other} AS other FROM graph_edges e
          WHERE ${match} ${kinds} AND ${visibleEdgeCondition(sql`e`, vis)}
        ) x
        WHERE NOT (x.other = ANY(${uuidArray(order)}))
        GROUP BY x.other
        ORDER BY x.other
        LIMIT ${remaining + 1}`);
      const next = found.rows.map((r) => r.id);
      if (next.length > remaining) {
        truncated = true;
        next.length = remaining;
      }
      order.push(...next);
      frontier = next;
      if (truncated) break;
    }

    const nodes = await loadNodes(tx, vis, order);
    const ids = nodes.map((n) => n.id);
    const edgeRows = follows
      ? (
          await tx.execute<{
            id: string;
            kind: string;
            src_node_id: string;
            dst_node_id: string;
          }>(sql`
            SELECT e.id, e.kind, e.src_node_id, e.dst_node_id FROM graph_edges e
            WHERE e.src_node_id = ANY(${uuidArray(ids)})
              AND e.dst_node_id = ANY(${uuidArray(ids)})
              ${kinds}
              AND ${visibleEdgeCondition(sql`e`, vis)}
            ORDER BY e.id`)
        ).rows
      : [];
    const cites = await citationsFor(
      tx,
      vis,
      "edge_id",
      edgeRows.map((e) => e.id),
    );
    const edges = edgeRows.flatMap((e) => {
      const c = cites.get(e.id);
      if (!c) return [];
      return [
        {
          id: e.id,
          kind: e.kind,
          srcNodeId: e.src_node_id,
          dstNodeId: e.dst_node_id,
          evidence: c.evidence,
          evidenceTotal: c.total,
        },
      ];
    });
    return { nodes, edges, truncated };
  });
}
