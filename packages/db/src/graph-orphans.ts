import { sql, type SQL } from "drizzle-orm";
import type { Db } from "./client.js";
import { pgCode } from "./graph-write.js";

// ============================================================================
// Orphan cleanup (D-45). A node or edge stays while any evidence supports it
// (and a node while any edge joins it); once a document's evidence goes, by
// re-extraction or by the document's deletion, cleanup removes what nothing
// supports any more. Reads already hide those rows, because visibility comes
// from evidence; cleanup only reclaims space.
//
// Batches use FOR UPDATE SKIP LOCKED, so a row a write in progress has locked
// through its evidence foreign key is passed over rather than waited on (or
// deleted under it), and two cleanup runs never block each other. A write
// that commits evidence between a batch's check and its delete makes the
// RESTRICT foreign key refuse the delete (23503); that batch is retried once.
// ============================================================================

export const DEFAULT_ORPHAN_BATCH_SIZE = 1000;

const orphanEdges = (batch: number) => sql`
  DELETE FROM graph_edges WHERE id IN (
    SELECT e.id FROM graph_edges e
    WHERE NOT EXISTS (SELECT 1 FROM graph_evidence ge WHERE ge.edge_id = e.id)
    LIMIT ${batch}
    FOR UPDATE SKIP LOCKED)`;

const orphanNodes = (batch: number) => sql`
  DELETE FROM graph_nodes WHERE id IN (
    SELECT n.id FROM graph_nodes n
    WHERE NOT EXISTS (SELECT 1 FROM graph_evidence ge WHERE ge.node_id = n.id)
      AND NOT EXISTS (SELECT 1 FROM graph_edges e WHERE e.src_node_id = n.id)
      AND NOT EXISTS (SELECT 1 FROM graph_edges e WHERE e.dst_node_id = n.id)
    LIMIT ${batch}
    FOR UPDATE SKIP LOCKED)`;

async function drain(db: Db, statement: SQL): Promise<number> {
  let total = 0;
  for (;;) {
    let deleted: number;
    try {
      deleted = (await db.execute(statement)).rowCount ?? 0;
    } catch (err) {
      if (pgCode(err) !== "23503") throw err;
      deleted = (await db.execute(statement)).rowCount ?? 0;
    }
    if (deleted === 0) return total;
    total += deleted;
  }
}

/**
 * Deletes every edge, then every node, that nothing supports, in batches of
 * `batchSize`. Returns how many of each it deleted.
 */
export async function deleteGraphOrphans(
  db: Db,
  opts: { batchSize?: number } = {},
): Promise<{ edges: number; nodes: number }> {
  const batch = opts.batchSize ?? DEFAULT_ORPHAN_BATCH_SIZE;
  if (!Number.isInteger(batch) || batch < 1)
    throw new RangeError("batchSize must be a positive integer");
  const edges = await drain(db, orphanEdges(batch));
  const nodes = await drain(db, orphanNodes(batch));
  return { edges, nodes };
}
