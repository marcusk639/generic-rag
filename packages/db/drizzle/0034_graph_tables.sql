-- GraphRAG graph tables (D-45). Hand-written, forward-only.
--
-- These tables hold derived data only: every row can be rebuilt from the
-- documents table, and rolling the graph back means truncating them. Design:
-- ~/dev/graphrag/docs/superpowers/specs/2026-12-28-graphrag-design.md (§7).
--
-- Nodes and edges are shared across documents and carry no per-document
-- facts; those live on graph_evidence, which ties each fact to the document
-- it came from. Reads show a node or edge only through evidence whose
-- document the caller may read, so permissions never live on the graph.
--
-- Deletes: evidence dies with its document (CASCADE). A node or edge with
-- evidence, or a node an edge still joins, cannot be deleted (RESTRICT):
-- orphan cleanup removes them once nothing supports them.
CREATE TABLE graph_nodes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text NOT NULL,
  key          text NOT NULL CHECK (char_length(key) BETWEEN 1 AND 2048),
  display_name text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT graph_nodes_kind_key_unique UNIQUE (kind, key));
--> statement-breakpoint
CREATE TABLE graph_edges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  src_node_id uuid NOT NULL REFERENCES graph_nodes(id) ON DELETE RESTRICT,
  dst_node_id uuid NOT NULL REFERENCES graph_nodes(id) ON DELETE RESTRICT,
  kind        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT graph_edges_src_dst_kind_unique UNIQUE (src_node_id, dst_node_id, kind));
--> statement-breakpoint
CREATE INDEX graph_edges_dst_kind_idx ON graph_edges (dst_node_id, kind);
--> statement-breakpoint
CREATE TABLE graph_evidence (
  id              bigserial PRIMARY KEY,
  node_id         uuid REFERENCES graph_nodes(id) ON DELETE RESTRICT,
  edge_id         uuid REFERENCES graph_edges(id) ON DELETE RESTRICT,
  document_id     uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  line_start      integer CHECK (line_start >= 1),
  line_end        integer CHECK (line_end >= 1),
  section         text,
  chunk_ordinal   integer CHECK (chunk_ordinal >= 0),
  builder         text NOT NULL,
  builder_version integer NOT NULL CHECK (builder_version >= 1),
  confidence      text CHECK (confidence IN ('exact', 'pattern', 'resolved', 'ambiguous', 'unresolved')),
  detail          jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT graph_evidence_one_target CHECK ((node_id IS NULL) <> (edge_id IS NULL)),
  CONSTRAINT graph_evidence_line_order CHECK (line_end IS NULL OR line_start IS NULL OR line_end >= line_start));
--> statement-breakpoint
CREATE INDEX graph_evidence_node_idx ON graph_evidence (node_id) WHERE node_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX graph_evidence_edge_idx ON graph_evidence (edge_id) WHERE edge_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX graph_evidence_document_idx ON graph_evidence (document_id);
--> statement-breakpoint
CREATE TABLE graph_build_state (
  document_id    uuid PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  content_hash   text NOT NULL,
  engine_version text NOT NULL,
  status         text NOT NULL CHECK (status IN ('pending', 'done', 'failed', 'skipped')),
  cost_tokens    integer NOT NULL DEFAULT 0,
  updated_at     timestamptz NOT NULL DEFAULT now());
