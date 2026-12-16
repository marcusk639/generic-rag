-- Sensitivity labels replace the hard-coded A-D document classes and the
-- `data_class` source enum.
--
--   sensitivity_labels          the catalogue (name, rank, external id,
--                               expose_source_url); retired, never deleted
--   label_policy_versions       append-only policy versions; current = MAX
--   label_policy_allowed_labels the allow-list of each version
--   sources.label_id/label_source       the declared label + how files are labelled
--   documents.label_id/gate_label_ids   what the ingest gate assigned
--   documents.quarantined_at/_reason    set by the policy-tightening sweep
--   ingest_log.label_id                 label at ingest time (audit, no FK)
--
-- Additive only: nothing is dropped or renamed. `sources.data_class` stays in
-- place, DEPRECATED and unread by the new code, because the api is redeployed
-- after the worker (which runs this migration) and must keep working until it
-- is. Existing ingest_log / audit_log rows are not rewritten.
--
-- Backfill runs ONLY when sources already exist, so an upgraded deployment
-- behaves exactly as before:
--   * four neutral labels equivalent to the old classes, ranks ascending:
--     legacy-a (expose_source_url = true: only class A exposed URLs),
--     legacy-b, legacy-c, legacy-d (false);
--   * policy v1 (actor 'migration:0026') allows legacy-a and legacy-b, with
--     identifier hits escalating to legacy-d and protected-term / semantic
--     hits to legacy-c -- the old "C and D blocked" rule;
--   * sources: general/sop -> legacy-a, research -> legacy-b,
--     client_confidential -> legacy-d (the old class mapping);
--   * documents: their stored metadata.docClass A/B/C/D -> legacy-a..d. A
--     document with no stored class was retrievable before with its URL
--     withheld, so it maps to legacy-b (served, URL withheld) -- except in a
--     client_confidential source, where it maps to legacy-d (withheld; the one
--     place this migration is stricter than before, never looser).
-- An empty database gets an empty catalogue and no policy: nothing is indexed
-- or served until an operator configures labels through the admin API.
--
-- No index named in REQUIRED_SEARCH_INDEXES / REQUIRED_CHUNK_TRIGGERS is
-- touched. Deploy order is unchanged: rag-worker (which migrates) first.

CREATE TYPE "label_source" AS ENUM ('declared', 'file', 'file-required');

CREATE TABLE "sensitivity_labels" (
  "id"                uuid        PRIMARY KEY DEFAULT uuid_generate_v4(),
  "name"              text        NOT NULL,
  "rank"              integer     NOT NULL,
  "external_id"       text,
  "expose_source_url" boolean     NOT NULL DEFAULT false,
  "description"       text,
  "created_at"        timestamptz NOT NULL DEFAULT now(),
  "created_by"        text        NOT NULL,
  "updated_at"        timestamptz,
  "updated_by"        text,
  "retired_at"        timestamptz,
  "retired_by"        text,
  CONSTRAINT "sensitivity_labels_name_nonblank"
    CHECK (length(btrim("name")) BETWEEN 1 AND 200)
);
CREATE UNIQUE INDEX "sensitivity_labels_name_lower_unique"
  ON "sensitivity_labels" (lower("name"));
CREATE UNIQUE INDEX "sensitivity_labels_external_id_lower_unique"
  ON "sensitivity_labels" (lower("external_id"))
  WHERE "external_id" IS NOT NULL;

CREATE TABLE "label_policy_versions" (
  "version"                        integer     PRIMARY KEY CHECK ("version" > 0),
  "identifier_escalation_label_id" uuid        REFERENCES "sensitivity_labels" ("id"),
  "term_escalation_label_id"       uuid        REFERENCES "sensitivity_labels" ("id"),
  "actor"                          text        NOT NULL,
  "reason"                         text        NOT NULL,
  "created_at"                     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE "label_policy_allowed_labels" (
  "policy_version" integer NOT NULL REFERENCES "label_policy_versions" ("version"),
  "label_id"       uuid    NOT NULL REFERENCES "sensitivity_labels" ("id"),
  PRIMARY KEY ("policy_version", "label_id")
);
CREATE INDEX "lpal_label_idx" ON "label_policy_allowed_labels" ("label_id");

ALTER TABLE "sources"
  ADD COLUMN "label_id" uuid REFERENCES "sensitivity_labels" ("id");
ALTER TABLE "sources"
  ADD COLUMN "label_source" "label_source" NOT NULL DEFAULT 'declared';

ALTER TABLE "documents"
  ADD COLUMN "label_id" uuid REFERENCES "sensitivity_labels" ("id");
ALTER TABLE "documents"
  ADD COLUMN "gate_label_ids" uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE "documents" ADD COLUMN "quarantined_at" timestamptz;
ALTER TABLE "documents" ADD COLUMN "quarantine_reason" text;
CREATE INDEX "documents_label_idx" ON "documents" ("label_id");

ALTER TABLE "ingest_log" ADD COLUMN "label_id" uuid;

DO $$
DECLARE
  la uuid;
  lb uuid;
  lc uuid;
  ld uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "sources") THEN
    RETURN;
  END IF;

  INSERT INTO "sensitivity_labels" ("name", "rank", "expose_source_url", "description", "created_by")
  VALUES ('legacy-a', 10, true, 'Former class A (seeded by migration 0026).', 'migration:0026')
  RETURNING "id" INTO la;
  INSERT INTO "sensitivity_labels" ("name", "rank", "expose_source_url", "description", "created_by")
  VALUES ('legacy-b', 20, false, 'Former class B (seeded by migration 0026).', 'migration:0026')
  RETURNING "id" INTO lb;
  INSERT INTO "sensitivity_labels" ("name", "rank", "expose_source_url", "description", "created_by")
  VALUES ('legacy-c', 30, false, 'Former class C (seeded by migration 0026).', 'migration:0026')
  RETURNING "id" INTO lc;
  INSERT INTO "sensitivity_labels" ("name", "rank", "expose_source_url", "description", "created_by")
  VALUES ('legacy-d', 40, false, 'Former class D (seeded by migration 0026).', 'migration:0026')
  RETURNING "id" INTO ld;

  INSERT INTO "label_policy_versions"
    ("version", "identifier_escalation_label_id", "term_escalation_label_id", "actor", "reason")
  VALUES (1, ld, lc, 'migration:0026',
    'Equivalent of the former rule: classes A and B indexed, C and D refused.');
  INSERT INTO "label_policy_allowed_labels" ("policy_version", "label_id")
  VALUES (1, la), (1, lb);

  UPDATE "sources" SET "label_id" = CASE "data_class"
    WHEN 'general' THEN la
    WHEN 'sop' THEN la
    WHEN 'research' THEN lb
    WHEN 'client_confidential' THEN ld
    ELSE NULL
  END;

  UPDATE "documents" doc SET "label_id" = CASE doc."metadata"->>'docClass'
    WHEN 'A' THEN la
    WHEN 'B' THEN lb
    WHEN 'C' THEN lc
    WHEN 'D' THEN ld
    ELSE CASE WHEN src."data_class" = 'client_confidential' THEN ld ELSE lb END
  END
  FROM "sources" src
  WHERE src."id" = doc."source_id";

  UPDATE "documents" SET "gate_label_ids" = ARRAY["label_id"]
  WHERE "label_id" IS NOT NULL;
END $$;
