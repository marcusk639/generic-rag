-- Per-consumer customization of the generation system prompt.
--
-- Additive only: a new table, a partial unique index on it, and three
-- nullable audit_log columns with no default (metadata-only ADD COLUMN, no
-- table rewrite, no backfill; existing rows keep NULL).
--
-- consumer_prompts is append-only history. Replacing a prompt revokes the
-- active row and inserts a new one inside one transaction that holds
-- pg_advisory_xact_lock(hashtext(consumer_id || ':' || prompt_name)); the
-- partial unique index is the backstop if that lock is ever bypassed.
-- `screening` stores rule ids, spans and the screener version — never the
-- matched text.
CREATE TABLE IF NOT EXISTS "consumer_prompts" (
    "id" uuid PRIMARY KEY DEFAULT uuid_generate_v4() NOT NULL,
    "consumer_id" text NOT NULL,
    "prompt_name" text NOT NULL,
    "mode" text NOT NULL,
    "content" text NOT NULL,
    "content_sha256" text NOT NULL,
    "screening" jsonb NOT NULL,
    "screening_version" text NOT NULL,
    "created_by" text NOT NULL,
    "created_at" timestamptz DEFAULT now() NOT NULL,
    "revoked_at" timestamptz,
    "revoked_by" text,
    CONSTRAINT "consumer_prompts_prompt_name_check"
        CHECK ("prompt_name" IN ('generation-system')),
    CONSTRAINT "consumer_prompts_mode_check"
        CHECK ("mode" IN ('combine', 'replace')),
    CONSTRAINT "consumer_prompts_consumer_id_format"
        CHECK ("consumer_id" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
    CONSTRAINT "consumer_prompts_content_length"
        CHECK (char_length("content") BETWEEN 1 AND 8000),
    CONSTRAINT "consumer_prompts_revoked_pair"
        CHECK (("revoked_at" IS NULL) = ("revoked_by" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "consumer_prompts_active_unique"
    ON "consumer_prompts" ("consumer_id", "prompt_name")
    WHERE "revoked_at" IS NULL;
--> statement-breakpoint
-- Provenance only (an id, a consumer name, a hash); the prompt text never
-- enters audit_log. consumer_prompt_id has NO foreign key: an audit row must
-- outlive anything it references.
ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "consumer_id" text;
--> statement-breakpoint
ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "consumer_prompt_id" uuid;
--> statement-breakpoint
ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "system_prompt_sha256" text;
