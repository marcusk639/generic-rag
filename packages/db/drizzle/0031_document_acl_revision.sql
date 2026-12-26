-- A counter bumped by every write of a document's access list, so a scheduled
-- refresh that read Graph earlier can tell a concurrent sync wrote a newer list
-- and drop its stale reading. Additive, forward-only.
ALTER TABLE documents ADD COLUMN acl_revision bigint NOT NULL DEFAULT 0;
