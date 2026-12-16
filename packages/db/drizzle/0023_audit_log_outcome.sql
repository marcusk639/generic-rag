-- How each audited retrieval ended, so a failed or abandoned request can have a
-- row without being mistaken for a successful one.
--
-- Additive only: both are metadata-only ADD COLUMNs with no table rewrite and no
-- backfill. Existing rows read 'ok', which is accurate: until now only
-- successful requests wrote a row. Plain text with no CHECK, matching `channel`
-- and `endpoint`; `AskEventRow` holds the allowed values.
--
-- Every reader of this table filters to outcome = 'ok' (the docs-gap digest and
-- the audit sink), so a failed row reaches neither. Neither column leaves the
-- primary database either: SHIPPABLE_AUDIT_COLUMNS does not list them.
ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "outcome" text NOT NULL DEFAULT 'ok';
--> statement-breakpoint
ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "error_code" text;
