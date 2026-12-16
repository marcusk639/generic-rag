-- Protected-term lists for SCREEN_PROVIDER=protected-terms: a company's own
-- protected terms (names, code names) managed through the admin API and
-- screened by the built-in @rag/term-screen engine.
--
--   protected_term_catalogue      one row: a version bumped by every write, in
--                                 the writing transaction, so a screen can tell
--                                 its compiled dictionary is stale
--   protected_term_lists          list metadata (name, key id, counts, actors);
--                                 retired, never deleted
--   protected_term_list_changes   append-only audit of every write (create,
--                                 append, replace, retire) with actor + reason
--   protected_term_variants       the terms, ONLY as keyed HMAC hashes: each
--                                 row is one name variant, one 128-bit hex hash
--                                 per normalized token (the
--                                 term-screen/hashed-list@1 representation).
--                                 A replace marks the old rows replaced; nothing
--                                 is deleted.
--
-- No plaintext term is ever stored: the CHECK on `tokens` admits only
-- 32-hex-digit hashes, so a bug that tried to write a raw term fails the insert.
-- `key_id` is the key fingerprint (`keyIdOf`, HMAC of a fixed label) that the
-- hashed list file carries, so a screen configured with a different key refuses
-- to load rather than match nothing.
--
-- Additive only: four new tables, nothing existing is altered. No index named in
-- REQUIRED_SEARCH_INDEXES / REQUIRED_CHUNK_TRIGGERS is touched.

CREATE TABLE "protected_term_catalogue" (
  "id"         boolean     PRIMARY KEY DEFAULT true CHECK ("id"),
  "version"    bigint      NOT NULL DEFAULT 0 CHECK ("version" >= 0),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
INSERT INTO "protected_term_catalogue" ("id", "version") VALUES (true, 0);

CREATE TABLE "protected_term_lists" (
  "id"            uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  "name"          text        NOT NULL,
  "key_id"        text        NOT NULL,
  "entry_count"   integer     NOT NULL DEFAULT 0 CHECK ("entry_count" >= 0),
  "variant_count" integer     NOT NULL DEFAULT 0 CHECK ("variant_count" >= 0),
  "dropped_count" integer     NOT NULL DEFAULT 0 CHECK ("dropped_count" >= 0),
  "created_at"    timestamptz NOT NULL DEFAULT now(),
  "created_by"    text        NOT NULL,
  "updated_at"    timestamptz,
  "updated_by"    text,
  "retired_at"    timestamptz,
  "retired_by"    text,
  CONSTRAINT "protected_term_lists_name_nonblank"
    CHECK (length(btrim("name")) BETWEEN 1 AND 200),
  CONSTRAINT "protected_term_lists_key_id_shape"
    CHECK ("key_id" ~ '^[0-9a-f]{16}$')
);
-- Active list names are unique case-insensitively; a retired name can be reused.
CREATE UNIQUE INDEX "protected_term_lists_active_name_unique"
  ON "protected_term_lists" (lower("name"))
  WHERE "retired_at" IS NULL;

CREATE TABLE "protected_term_list_changes" (
  "id"         bigserial   PRIMARY KEY,
  "list_id"    uuid        NOT NULL REFERENCES "protected_term_lists" ("id"),
  "action"     text        NOT NULL
    CHECK ("action" IN ('create', 'append', 'replace', 'retire')),
  "key_id"     text        NOT NULL CHECK ("key_id" ~ '^[0-9a-f]{16}$'),
  "entries"    integer     NOT NULL DEFAULT 0 CHECK ("entries" >= 0),
  "dropped"    integer     NOT NULL DEFAULT 0 CHECK ("dropped" >= 0),
  "variants"   integer     NOT NULL DEFAULT 0 CHECK ("variants" >= 0),
  "actor"      text        NOT NULL CHECK (length(btrim("actor")) > 0),
  "reason"     text        NOT NULL
    CHECK (length(btrim("reason")) BETWEEN 1 AND 2000),
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX "protected_term_list_changes_list_idx"
  ON "protected_term_list_changes" ("list_id", "id");

CREATE TABLE "protected_term_variants" (
  "id"                  bigserial PRIMARY KEY,
  "list_id"             uuid      NOT NULL REFERENCES "protected_term_lists" ("id"),
  "change_id"           bigint    NOT NULL REFERENCES "protected_term_list_changes" ("id"),
  "tokens"              text[]    NOT NULL,
  -- Set by the `replace` change that superseded this variant.
  "replaced_change_id"  bigint    REFERENCES "protected_term_list_changes" ("id"),
  CONSTRAINT "protected_term_variants_hashed_only" CHECK (
    cardinality("tokens") BETWEEN 1 AND 64
    AND array_to_string("tokens", ',') ~ '^[0-9a-f]{32}(,[0-9a-f]{32})*$'
  )
);
-- One live copy of a variant per list (re-importing the same terms is a no-op),
-- and the screen's load reads exactly these rows.
CREATE UNIQUE INDEX "protected_term_variants_live_unique"
  ON "protected_term_variants" ("list_id", "tokens")
  WHERE "replaced_change_id" IS NULL;
