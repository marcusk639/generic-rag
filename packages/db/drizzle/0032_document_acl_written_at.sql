-- When a document's access list was last written (the transaction's now()), so
-- a sync whose permission read began before that write can drop its older
-- reading instead of restoring a revoked grant. Nullable: unset until the
-- first write. Additive, forward-only.
ALTER TABLE documents ADD COLUMN acl_written_at timestamptz;
