import {
  DEFAULT_NEIGHBORHOOD_LIMIT,
  MAX_NEIGHBORHOOD_LIMIT,
  displayName,
  isConfidence,
  isEdgeKind,
  isNodeKind,
  validateDocumentGraph,
  type Citation,
  type DocumentGraph,
  type EvidenceLocation,
  type GraphStore,
  type Neighborhood,
  type VisibleEdge,
  type VisibleNode,
} from "@graphrag/engine";
import type { AuthorizationScope } from "@rag/core";
import {
  deleteGraphOrphans,
  findVisibleGraphNode,
  replaceDocumentGraphRows,
  resolveGraphVisibility,
  visibleGraphNeighborhood,
  type Db,
  type DocumentGraphRows,
  type GraphCitationRow,
  type GraphEdgeRow,
  type GraphNodeRow,
} from "@rag/db";
import { InvalidDocumentGraphError } from "./errors.js";

// ============================================================================
// The engine's GraphStore over @rag/db. The visibility handle is the caller's
// AuthorizationScope; each read resolves it (with the caller's own source
// pick, which only narrows) into the @rag/db GraphVisibility. No permission
// logic lives here.
// ============================================================================

function toRows(graph: DocumentGraph): DocumentGraphRows {
  return {
    // Display names come from the key only, never from builder input.
    nodes: graph.nodes.map((n) => ({
      kind: n.kind,
      key: n.key,
      displayName: displayName(n),
    })),
    edges: graph.edges.map((e) => ({
      kind: e.kind,
      src: { kind: e.src.kind, key: e.src.key },
      dst: { kind: e.dst.kind, key: e.dst.key },
    })),
    evidence: graph.evidence.map((ev) => ({
      target:
        "node" in ev.target
          ? { node: { kind: ev.target.node.kind, key: ev.target.node.key } }
          : {
              edge: {
                kind: ev.target.edge.kind,
                src: {
                  kind: ev.target.edge.src.kind,
                  key: ev.target.edge.src.key,
                },
                dst: {
                  kind: ev.target.edge.dst.kind,
                  key: ev.target.edge.dst.key,
                },
              },
            },
      lineStart: ev.location.lineStart ?? null,
      lineEnd: ev.location.lineEnd ?? null,
      section: ev.location.section ?? null,
      chunkOrdinal: ev.location.chunkOrdinal ?? null,
      builder: ev.builder,
      builderVersion: ev.builderVersion,
      confidence: ev.confidence ?? null,
      detail: ev.detail ?? {},
    })),
  };
}

function toCitation(r: GraphCitationRow): Citation {
  const location: EvidenceLocation = {};
  if (r.lineStart !== null) location.lineStart = r.lineStart;
  if (r.lineEnd !== null) location.lineEnd = r.lineEnd;
  if (r.section !== null) location.section = r.section;
  if (r.chunkOrdinal !== null) location.chunkOrdinal = r.chunkOrdinal;
  const c: Citation = {
    documentId: r.documentId,
    sourceId: r.sourceId,
    externalId: r.externalId,
    location,
    builder: r.builder,
    detail: r.detail,
  };
  if (r.confidence !== null && isConfidence(r.confidence))
    c.confidence = r.confidence;
  return c;
}

/** Null for a kind this engine version does not know (written by a newer one). */
function toNode(r: GraphNodeRow): VisibleNode | null {
  if (!isNodeKind(r.kind)) return null;
  return {
    id: r.id,
    kind: r.kind,
    key: r.key,
    displayName: r.displayName,
    evidence: r.evidence.map(toCitation),
    evidenceTotal: r.evidenceTotal,
  };
}

function toEdge(r: GraphEdgeRow): VisibleEdge | null {
  if (!isEdgeKind(r.kind)) return null;
  return {
    id: r.id,
    kind: r.kind,
    srcNodeId: r.srcNodeId,
    dstNodeId: r.dstNodeId,
    evidence: r.evidence.map(toCitation),
    evidenceTotal: r.evidenceTotal,
  };
}

export function createGraphStore(
  db: Db,
  opts: { neverAllowLabels: readonly string[] },
): GraphStore<AuthorizationScope> {
  const visibility = (
    scope: AuthorizationScope,
    sourceIds?: readonly string[],
  ) => resolveGraphVisibility(db, scope, opts.neverAllowLabels, sourceIds);

  return {
    async replaceDocumentGraph(documentId, graph, build) {
      const result = validateDocumentGraph(graph);
      if (!result.ok) throw new InvalidDocumentGraphError(result.errors);
      await replaceDocumentGraphRows(db, documentId, toRows(graph), build);
    },

    deleteOrphans: () => deleteGraphOrphans(db),

    async findNode(scope, ref, sourceIds) {
      const row = await findVisibleGraphNode(
        db,
        await visibility(scope, sourceIds),
        ref,
      );
      return row === null ? null : toNode(row);
    },

    async neighborhood(scope, query): Promise<Neighborhood> {
      const vis = await visibility(scope, query.sourceIds);
      const rows = await visibleGraphNeighborhood(db, vis, {
        from: query.from,
        ...(query.edgeKinds === undefined
          ? {}
          : { edgeKinds: query.edgeKinds }),
        direction: query.direction,
        maxHops: query.maxHops,
        limit: Math.min(
          MAX_NEIGHBORHOOD_LIMIT,
          query.limit ?? DEFAULT_NEIGHBORHOOD_LIMIT,
        ),
      });
      const start = rows.nodes[0];
      // A start node of an unknown kind reads as missing, like a hidden one.
      if (start !== undefined && toNode(start) === null)
        return { nodes: [], edges: [], truncated: false };
      const nodes = rows.nodes.flatMap((r) => toNode(r) ?? []);
      const kept = new Set(nodes.map((n) => n.id));
      const edges = rows.edges.flatMap((r) => {
        const e = toEdge(r);
        return e !== null && kept.has(e.srcNodeId) && kept.has(e.dstNodeId)
          ? [e]
          : [];
      });
      return { nodes, edges, truncated: rows.truncated };
    },
  };
}
