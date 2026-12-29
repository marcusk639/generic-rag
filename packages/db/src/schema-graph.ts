import { sql } from "drizzle-orm";
import {
  bigserial,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { documents } from "./schema.js";

// ----------------------------------------------------------------------------
// GraphRAG graph tables (D-45, migration 0034). Derived data only: rebuilt
// from documents, truncated to roll back. Nodes and edges are shared across
// documents; every per-document fact lives on graph_evidence, and reads show
// a node or edge only through evidence whose document the caller may read
// (graph-visibility.ts). The CHECK constraints live in the migration.
// ----------------------------------------------------------------------------
export const graphNodes = pgTable(
  "graph_nodes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind").notNull(),
    key: text("key").notNull(),
    displayName: text("display_name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    kindKey: unique("graph_nodes_kind_key_unique").on(t.kind, t.key),
  }),
);

export const graphEdges = pgTable(
  "graph_edges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    srcNodeId: uuid("src_node_id")
      .notNull()
      .references(() => graphNodes.id, { onDelete: "restrict" }),
    dstNodeId: uuid("dst_node_id")
      .notNull()
      .references(() => graphNodes.id, { onDelete: "restrict" }),
    kind: text("kind").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    srcDstKind: unique("graph_edges_src_dst_kind_unique").on(
      t.srcNodeId,
      t.dstNodeId,
      t.kind,
    ),
    dstKind: index("graph_edges_dst_kind_idx").on(t.dstNodeId, t.kind),
  }),
);

export const graphEvidence = pgTable(
  "graph_evidence",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    nodeId: uuid("node_id").references(() => graphNodes.id, {
      onDelete: "restrict",
    }),
    edgeId: uuid("edge_id").references(() => graphEdges.id, {
      onDelete: "restrict",
    }),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    lineStart: integer("line_start"),
    lineEnd: integer("line_end"),
    section: text("section"),
    chunkOrdinal: integer("chunk_ordinal"),
    builder: text("builder").notNull(),
    builderVersion: integer("builder_version").notNull(),
    confidence: text("confidence"),
    detail: jsonb("detail")
      .$type<Record<string, string | number | boolean>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (t) => ({
    node: index("graph_evidence_node_idx")
      .on(t.nodeId)
      .where(sql`node_id IS NOT NULL`),
    edge: index("graph_evidence_edge_idx")
      .on(t.edgeId)
      .where(sql`edge_id IS NOT NULL`),
    document: index("graph_evidence_document_idx").on(t.documentId),
  }),
);

export const graphBuildState = pgTable("graph_build_state", {
  documentId: uuid("document_id")
    .primaryKey()
    .references(() => documents.id, { onDelete: "cascade" }),
  contentHash: text("content_hash").notNull(),
  engineVersion: text("engine_version").notNull(),
  status: text("status")
    .$type<"pending" | "done" | "failed" | "skipped">()
    .notNull(),
  costTokens: integer("cost_tokens").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
