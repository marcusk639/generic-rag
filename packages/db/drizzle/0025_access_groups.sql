-- Access groups: generalise "client assignments" into named access groups.
--
--   staff_client_assignments  (user   <-> client) -> access_group_members
--   source_client_assignments (source <-> client) -> access_group_sources
--   + access_groups, the catalogue both now reference.
--
-- Data-preserving: tables, columns, indexes and constraints are RENAMED in
-- place (ids, timestamps and revocation state untouched); nothing is dropped
-- and re-created. Every existing grant resolves exactly as before:
--
--   * group_id stays `text`, so every existing client id is a valid group id
--     unchanged. Each distinct id is backfilled into access_groups (name = id)
--     BEFORE the foreign keys are added, so both FKs validate.
--   * access_group_sources gains revoked_at; every existing row reads NULL
--     (active), which is what the rows meant before (they could only be hard
--     deleted). The resolvers now also require gs.revoked_at IS NULL.
--   * Duplicate active (group, source) rows -- possible before, since there was
--     no unique index -- are soft-revoked down to one active row (the oldest),
--     so the partial unique index can be built. The duplicates granted nothing
--     the remaining row does not, so resolution is unchanged, and the rows are
--     kept for the audit trail.
--
-- Grants are soft-revoked, never hard-deleted (revoked_at / revoked_by).
-- Groups have no delete path; FKs are NO ACTION, so a group with rows cannot
-- be removed out from under its grants.
--
-- No index named in REQUIRED_SEARCH_INDEXES / REQUIRED_CHUNK_TRIGGERS is
-- touched. Deploy order is unchanged: rag-worker (which migrates) first. Until
-- the web BFF and Teams bot are redeployed they query the old table names and
-- fail closed (empty scope), so redeploy them right after the worker.

-- 1. Memberships: staff_client_assignments -> access_group_members.
ALTER TABLE "staff_client_assignments" RENAME TO "access_group_members";
ALTER TABLE "access_group_members" RENAME COLUMN "client_id" TO "group_id";
ALTER TABLE "access_group_members"
  RENAME CONSTRAINT "staff_client_assignments_pkey" TO "access_group_members_pkey";
ALTER INDEX "sca_user_idx" RENAME TO "agm_user_idx";
ALTER INDEX "sca_client_idx" RENAME TO "agm_group_idx";
ALTER INDEX "sca_user_client_unique" RENAME TO "agm_user_group_unique";
ALTER TABLE "access_group_members" ADD COLUMN "revoked_by" text;

-- 2. Group -> source grants: source_client_assignments -> access_group_sources.
ALTER TABLE "source_client_assignments" RENAME TO "access_group_sources";
ALTER TABLE "access_group_sources" RENAME COLUMN "client_id" TO "group_id";
ALTER TABLE "access_group_sources" RENAME COLUMN "created_at" TO "granted_at";
ALTER TABLE "access_group_sources"
  RENAME CONSTRAINT "source_client_assignments_pkey" TO "access_group_sources_pkey";
ALTER TABLE "access_group_sources"
  RENAME CONSTRAINT "source_client_assignments_source_id_fkey"
  TO "access_group_sources_source_id_fkey";
ALTER INDEX "src_client_source_idx" RENAME TO "ags_source_idx";
ALTER INDEX "src_client_client_idx" RENAME TO "ags_group_idx";
-- Existing rows predate attribution; the constant default is metadata-only
-- (no rewrite) and is dropped at once so every new row must name its granter.
ALTER TABLE "access_group_sources"
  ADD COLUMN "granted_by" text NOT NULL DEFAULT 'unattributed:pre-0025';
ALTER TABLE "access_group_sources" ALTER COLUMN "granted_by" DROP DEFAULT;
ALTER TABLE "access_group_sources" ADD COLUMN "revoked_at" timestamptz;
ALTER TABLE "access_group_sources" ADD COLUMN "revoked_by" text;

UPDATE "access_group_sources" t
SET "revoked_at" = now(), "revoked_by" = 'migration:0025:duplicate'
FROM (
  SELECT "id",
    ROW_NUMBER() OVER (
      PARTITION BY "group_id", "source_id"
      ORDER BY "granted_at", "id"
    ) AS rn
  FROM "access_group_sources"
  WHERE "revoked_at" IS NULL
) d
WHERE t."id" = d."id" AND d.rn > 1;

CREATE UNIQUE INDEX "ags_group_source_active_unique"
  ON "access_group_sources" ("group_id", "source_id")
  WHERE "revoked_at" IS NULL;

-- 3. The group catalogue, backfilled from every id already in use.
CREATE TABLE "access_groups" (
  "id"          text        PRIMARY KEY DEFAULT (uuid_generate_v4())::text,
  "name"        text        NOT NULL,
  "description" text,
  "created_at"  timestamptz NOT NULL DEFAULT now(),
  "created_by"  text        NOT NULL
);
CREATE UNIQUE INDEX "access_groups_name_unique" ON "access_groups" ("name");

INSERT INTO "access_groups" ("id", "name", "created_by")
SELECT ids."group_id", ids."group_id", 'migration:0025'
FROM (
  SELECT "group_id" FROM "access_group_members"
  UNION
  SELECT "group_id" FROM "access_group_sources"
) ids;

ALTER TABLE "access_group_members"
  ADD CONSTRAINT "access_group_members_group_id_fkey"
  FOREIGN KEY ("group_id") REFERENCES "access_groups" ("id");
ALTER TABLE "access_group_sources"
  ADD CONSTRAINT "access_group_sources_group_id_fkey"
  FOREIGN KEY ("group_id") REFERENCES "access_groups" ("id");
