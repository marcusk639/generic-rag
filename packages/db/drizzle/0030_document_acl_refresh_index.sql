-- Serves listAclRefreshBatch: one source's `document`-mode documents, keyset
-- paged by id. Partial, so it holds only the enforcing minority of documents.
-- Additive, forward-only.
CREATE INDEX documents_acl_refresh_idx ON documents (source_id, id) WHERE acl_mode = 'document';
