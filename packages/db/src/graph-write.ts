import { sql } from "drizzle-orm";
import type { Db } from "./client.js";

// ============================================================================
// Replacing one document's graph (D-45). One transaction: drop the
// document's evidence, make sure its nodes and edges exist, insert its new
// evidence, record the build. Nodes and edges are shared, so this never
// deletes them; orphan cleanup (graph-orphans.ts) does.
//
// Concurrency:
//   - Existing nodes and edges are inserted with ON CONFLICT DO NOTHING,
//     which takes no row lock, so documents that share a node (a repo's
//     `repo:` node, a popular package) never wait for each other.
//   - Inserting evidence takes a shared (KEY SHARE) lock on each node and edge
//     through its foreign key; that is what keeps cleanup's FOR UPDATE SKIP
//     LOCKED off them. Shared locks don't conflict between writers.
//   - New keys are inserted in a fixed order, so two writes creating the
//     same new nodes wait for each other instead of deadlocking.
//   - If cleanup deleted a node or edge after this write saw it, the write
//     fails its foreign key (23503) or finds a row missing, and retries.
// ============================================================================

export interface GraphNodeInput {
  kind: string;
  key: string;
  displayName: string;
}

export interface GraphEdgeInput {
  kind: string;
  src: { kind: string; key: string };
  dst: { kind: string; key: string };
}

export interface GraphEvidenceInput {
  target: { node: { kind: string; key: string } } | { edge: GraphEdgeInput };
  lineStart: number | null;
  lineEnd: number | null;
  section: string | null;
  chunkOrdinal: number | null;
  builder: string;
  builderVersion: number;
  confidence: string | null;
  detail: Record<string, string | number | boolean>;
}

/** One document's graph as plain rows. Shape is validated by the caller. */
export interface DocumentGraphRows {
  nodes: GraphNodeInput[];
  edges: GraphEdgeInput[];
  evidence: GraphEvidenceInput[];
}

export interface ReplaceDocumentGraphOptions {
  /** Test seam: called inside the transaction around the evidence insert. */
  testHooks?: {
    beforeEvidence?: (attempt: number) => Promise<void>;
    afterEvidence?: (attempt: number) => Promise<void>;
  };
}

export const MAX_GRAPH_WRITE_ATTEMPTS = 3;

/** The Postgres error code of a failed query, through Drizzle's wrapper. */
export function pgCode(err: unknown): string | undefined {
  const e = (err as { cause?: unknown })?.cause ?? err;
  const code = (e as { code?: unknown })?.code;
  return typeof code === "string" ? code : undefined;
}

/** A node or edge this write needs vanished under it (cleanup won a race). */
class GraphRowVanished extends Error {}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const nodeKey = (n: { kind: string; key: string }) => `${n.kind}\u0000${n.key}`;
const edgeKey = (src: string, dst: string, kind: string) =>
  `${src}\u0000${dst}\u0000${kind}`;
const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

async function writeOnce(
  tx: Tx,
  documentId: string,
  rows: DocumentGraphRows,
  build: { contentHash: string; engineVersion: string },
  attempt: number,
  opts: ReplaceDocumentGraphOptions,
): Promise<void> {
  // Two writes of one document (a retried or doubly enqueued job) must not
  // interleave: under READ COMMITTED the later DELETE cannot see the earlier
  // write's uncommitted evidence, and both graphs would survive. Taken first,
  // before any row lock, so it cannot join a lock cycle; a hash collision only
  // serializes two unrelated documents.
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${documentId}::text, 0))`,
  );
  await tx.execute(
    sql`DELETE FROM graph_evidence WHERE document_id = ${documentId}`,
  );

  // Nodes, deduplicated and in a fixed order.
  const nodes = [
    ...new Map(rows.nodes.map((n) => [nodeKey(n), n])).values(),
  ].sort((a, b) => byString(a.kind, b.kind) || byString(a.key, b.key));
  const nodeIds = new Map<string, string>();
  if (nodes.length > 0) {
    const payload = JSON.stringify(
      nodes.map((n) => ({
        kind: n.kind,
        key: n.key,
        display_name: n.displayName,
      })),
    );
    await tx.execute(sql`
      INSERT INTO graph_nodes (kind, key, display_name)
      SELECT x.kind, x.key, x.display_name
      FROM jsonb_to_recordset(${payload}::jsonb) AS x(kind text, key text, display_name text)
      ORDER BY x.kind, x.key
      ON CONFLICT (kind, key) DO NOTHING`);
    const found = await tx.execute<{
      id: string;
      kind: string;
      key: string;
    }>(sql`
      SELECT n.id, n.kind, n.key
      FROM graph_nodes n
      JOIN jsonb_to_recordset(${payload}::jsonb) AS x(kind text, key text)
        ON n.kind = x.kind AND n.key = x.key`);
    for (const r of found.rows) nodeIds.set(nodeKey(r), r.id);
    if (nodeIds.size !== nodes.length)
      throw new GraphRowVanished("node vanished");
  }
  const nodeId = (n: { kind: string; key: string }) => {
    const id = nodeIds.get(nodeKey(n));
    if (id === undefined)
      throw new Error(`node ${n.kind} ${n.key} is not in this graph`);
    return id;
  };

  // Edges, deduplicated and in a fixed order.
  const edgeRows = [
    ...new Map(
      rows.edges.map((e) => {
        const r = { src: nodeId(e.src), dst: nodeId(e.dst), kind: e.kind };
        return [edgeKey(r.src, r.dst, r.kind), r] as const;
      }),
    ).values(),
  ].sort(
    (a, b) =>
      byString(a.src, b.src) ||
      byString(a.dst, b.dst) ||
      byString(a.kind, b.kind),
  );
  const edgeIds = new Map<string, string>();
  if (edgeRows.length > 0) {
    const payload = JSON.stringify(edgeRows);
    await tx.execute(sql`
      INSERT INTO graph_edges (src_node_id, dst_node_id, kind)
      SELECT x.src, x.dst, x.kind
      FROM jsonb_to_recordset(${payload}::jsonb) AS x(src uuid, dst uuid, kind text)
      ORDER BY x.src, x.dst, x.kind
      ON CONFLICT (src_node_id, dst_node_id, kind) DO NOTHING`);
    const found = await tx.execute<{
      id: string;
      src: string;
      dst: string;
      kind: string;
    }>(sql`
      SELECT e.id, e.src_node_id AS src, e.dst_node_id AS dst, e.kind
      FROM graph_edges e
      JOIN jsonb_to_recordset(${payload}::jsonb) AS x(src uuid, dst uuid, kind text)
        ON e.src_node_id = x.src AND e.dst_node_id = x.dst AND e.kind = x.kind`);
    for (const r of found.rows)
      edgeIds.set(edgeKey(r.src, r.dst, r.kind), r.id);
    if (edgeIds.size !== edgeRows.length)
      throw new GraphRowVanished("edge vanished");
  }

  await opts.testHooks?.beforeEvidence?.(attempt);
  if (rows.evidence.length > 0) {
    const payload = JSON.stringify(
      rows.evidence.map((ev) => {
        let node_id: string | null = null;
        let edge_id: string | null = null;
        if ("node" in ev.target) node_id = nodeId(ev.target.node);
        else {
          const e = ev.target.edge;
          const id = edgeIds.get(edgeKey(nodeId(e.src), nodeId(e.dst), e.kind));
          if (id === undefined)
            throw new Error(`edge ${e.kind} is not in this graph`);
          edge_id = id;
        }
        return {
          node_id,
          edge_id,
          line_start: ev.lineStart,
          line_end: ev.lineEnd,
          section: ev.section,
          chunk_ordinal: ev.chunkOrdinal,
          builder: ev.builder,
          builder_version: ev.builderVersion,
          confidence: ev.confidence,
          detail: ev.detail,
        };
      }),
    );
    await tx.execute(sql`
      INSERT INTO graph_evidence (node_id, edge_id, document_id, line_start, line_end,
        section, chunk_ordinal, builder, builder_version, confidence, detail)
      SELECT x.node_id, x.edge_id, ${documentId}::uuid, x.line_start, x.line_end,
        x.section, x.chunk_ordinal, x.builder, x.builder_version, x.confidence,
        COALESCE(x.detail, '{}'::jsonb)
      FROM jsonb_to_recordset(${payload}::jsonb) AS x(
        node_id uuid, edge_id uuid, line_start integer, line_end integer,
        section text, chunk_ordinal integer, builder text, builder_version integer,
        confidence text, detail jsonb)`);
  }
  await opts.testHooks?.afterEvidence?.(attempt);

  await tx.execute(sql`
    INSERT INTO graph_build_state (document_id, content_hash, engine_version, status, updated_at)
    VALUES (${documentId}, ${build.contentHash}, ${build.engineVersion}, 'done', now())
    ON CONFLICT (document_id) DO UPDATE SET
      content_hash = EXCLUDED.content_hash,
      engine_version = EXCLUDED.engine_version,
      status = 'done',
      updated_at = now()`);
}

/**
 * Replaces everything `documentId` contributes to the graph with `rows`, in
 * one transaction, retrying up to {@link MAX_GRAPH_WRITE_ATTEMPTS} times when
 * orphan cleanup deletes a node or edge out from under it.
 */
export async function replaceDocumentGraphRows(
  db: Db,
  documentId: string,
  rows: DocumentGraphRows,
  build: { contentHash: string; engineVersion: string },
  opts: ReplaceDocumentGraphOptions = {},
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await db.transaction((tx) =>
        writeOnce(tx, documentId, rows, build, attempt, opts),
      );
      return;
    } catch (err) {
      const raced = err instanceof GraphRowVanished || pgCode(err) === "23503";
      if (!raced || attempt >= MAX_GRAPH_WRITE_ATTEMPTS) throw err;
    }
  }
}
