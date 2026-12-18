-- Per-source ("knowledge base") customization of the generation system
-- prompt. Additive instructions only: there is no mode column.
--
-- Additive only: a new table, a partial unique index on it, and one nullable
-- audit_log column with no default (metadata-only ADD COLUMN, no table
-- rewrite, no backfill; existing rows keep NULL).
--
-- source_prompts is append-only history, mirroring consumer_prompts (0022).
-- Replacing a prompt revokes the active row and inserts a new one inside one
-- transaction that holds
-- pg_advisory_xact_lock(hashtext('source:' || source_id || ':' || prompt_name));
-- the partial unique index is the backstop if that lock is ever bypassed.
-- source_id references sources(id) ON DELETE CASCADE, so purging a source
-- deletes its prompt history. `screening` stores rule ids, spans and the
-- screener version — never the matched text.
CREATE TABLE IF NOT EXISTS "source_prompts" (
    "id" uuid PRIMARY KEY DEFAULT uuid_generate_v4() NOT NULL,
    "source_id" uuid NOT NULL REFERENCES "sources"("id") ON DELETE CASCADE,
    "prompt_name" text NOT NULL,
    "content" text NOT NULL,
    "content_sha256" text NOT NULL,
    "screening" jsonb NOT NULL,
    "screening_version" text NOT NULL,
    "created_by" text NOT NULL,
    "created_at" timestamptz DEFAULT now() NOT NULL,
    "revoked_at" timestamptz,
    "revoked_by" text,
    CONSTRAINT "source_prompts_prompt_name_check"
        CHECK ("prompt_name" IN ('generation-system')),
    CONSTRAINT "source_prompts_content_length"
        CHECK (char_length("content") BETWEEN 1 AND 8000),
    CONSTRAINT "source_prompts_revoked_pair"
        CHECK (("revoked_at" IS NULL) = ("revoked_by" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "source_prompts_active_unique"
    ON "source_prompts" ("source_id", "prompt_name")
    WHERE "revoked_at" IS NULL;
--> statement-breakpoint
-- Provenance only (an id); the prompt text never enters audit_log.
-- source_prompt_id has NO foreign key: an audit row must outlive anything it
-- references, including a purged source and its prompt rows.
ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "source_prompt_id" uuid;
