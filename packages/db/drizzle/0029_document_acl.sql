-- Per-document access lists (D-39). Hand-written, forward-only.
--
-- documents.acl_mode: 'source' keeps today's per-source behaviour; 'document'
-- serves the row only to callers whose principals intersect its entries in
-- document_acl_entries. A 'document' row with zero entries is visible to no
-- scoped caller (the fail-closed state for an unreadable access list).
-- acl_synced_at: when the entries were last written from a successful read;
-- NULL while unread or unreadable.
-- Principals are 'user:<oid>', 'group:<oid>' or 'tenant:<tid>' (lower-cased
-- GUIDs), validated in @rag/db before insert.
CREATE TYPE acl_mode AS ENUM ('source', 'document');
--> statement-breakpoint
ALTER TABLE documents ADD COLUMN acl_mode acl_mode NOT NULL DEFAULT 'source',
                      ADD COLUMN acl_synced_at timestamptz;
--> statement-breakpoint
CREATE TABLE document_acl_entries (
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  principal   text NOT NULL,
  PRIMARY KEY (document_id, principal));
--> statement-breakpoint
CREATE INDEX document_acl_entries_principal_idx ON document_acl_entries (principal);
