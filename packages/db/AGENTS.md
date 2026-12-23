# packages/db — schema, migrations and Postgres operations

Child guidance for `@rag/db`. The root `../../AGENTS.md` is the source of truth for the rest of the repo; this file holds the database and Postgres-operations trip-wires and the [Postgres contracts](#postgres-contracts) below. Read both before any schema, migration, index or pgvector change.

## Things that will trip you up

- **Migrations run from one place, before the worker deploys.** The deployment runs `node node_modules/@rag/db/dist/migrate.js` as a separate step ahead of the `worker` service — it's the single migration owner. That works because the step is a separate process running only the migrate entrypoint, so it never boots the worker app and never reaches the startup index-assert in `bootCore` (which `migrate.ts` must never call); all three apps, worker included, do assert and crash-loop on a not-yet-migrated DB. On a schema-changing release, deploy the worker first, then api/mcp. Don't run the same step from api/mcp (concurrent `0000_init` bootstrap contends).
- **pgvector dimension mismatch.** The `chunks.embedding` column is `vector(768)`, the width the default `azure-openai` embedder is configured for (`text-embedding-3-large` at `EMBEDDING_DIMENSIONS=768`; Gemini and `local` are 768 too). If you switch to OpenAI 1536-dim, change the column AND drop/rebuild the HNSW index. The migration script in `packages/db/drizzle/` handles this if you regenerate.
- **Production Postgres may run a different image from local and CI.** Local, single-VM, and CI run `pgvector/pgvector:pg16`. Whatever production runs must ship the `vector` extension at a compatible version.
- **After any Postgres image change, `REINDEX DATABASE` every connectable DB _before_ the image's automatic `REFRESH COLLATION VERSION` hides a glibc move.** See [Two operational hazards](#two-operational-hazards).
- **pg-boss schema.** It auto-creates its schema (`PG_BOSS_SCHEMA`, default `pgboss_v12`) on first connect. If you nuke the DB, the worker re-creates it — no manual migration needed. Never point it at the legacy `pgboss` schema: that holds pg-boss v10 tables (schema version 24), which pg-boss >=11 refuses to migrate, so every process fails at boot.

## Postgres contracts

What is already decided here, which a generic Postgres reviewer cannot see.

### The 768-dimension chain — four places, all must agree

1. `chunks.embedding` is `vector(768)` (`packages/db/src/schema.ts`, pinned by
   migration `0000_init.sql`).
2. `EMBEDDING_COLUMN_DIMENSIONS = 768` (`packages/db/src/embedding-dimensions.ts`).
3. `assertEmbeddingDimensions(configured)` throws at startup when they disagree
   (same file).
4. `defaultEmbeddingModel(provider)` (`packages/core/src/config.ts`) picks the
   model: `text-embedding-3-large` (`azure-openai`, the default),
   `gemini-embedding-001`, `Xenova/bge-base-en-v1.5`, or
   `text-embedding-3-small`.

All four defaults are 768-compatible, but **not all are natively 768**.
`text-embedding-3-small` (natively 1536) and `text-embedding-3-large` (natively 3072) are truncated by the provider: the factory threads `dimensions` into
`OpenAIEmbeddingProvider` and `AzureOpenAIEmbeddingProvider`, which pass it to
the API. Gemini does the same via `outputDimensionality`. Do not "fix" the
apparent 1536/3072-vs-768 mismatch — it is handled at the API call.

**`assertEmbeddingDimensions` validates the DECLARED number against the column,
never the model's actual width.** An explicitly mismatched
`EMBEDDING_MODEL` + `EMBEDDING_DIMENSIONS` pair still fails at insert time, not
startup. That gap is known and open.

Changing the embedding model means: re-embed every chunk, change the column, and
drop/rebuild the HNSW index. Embeddings are immutable per
(provider, model, dimensions); `chunks` records the model so mixed-model
collections are detectable.

### Boot-time index assertions

`packages/db/src/required-indexes.ts` exports `REQUIRED_SEARCH_INDEXES` and
`REQUIRED_CHUNK_TRIGGERS` (`chunks_tsv_update`). **All three backend apps assert
them at startup and crash rather than serve degraded retrieval** — all three
boot through `bootCore` (`packages/runtime/src/index.ts`), which runs the
assert after building the graph and closes it on failure. The worker's is the one that matters most: it is
the process that writes embeddings, so a missing `chunks_tsv_update` trigger
there would silently repopulate the corpus with a NULL `tsv`.

Migrations can still run against an un-migrated database because they do not
run inside any app: the migrate step invokes the migrate entrypoint only, which
never boots the app and so never reaches a startup assert
(`packages/db/src/migrate.ts` has no reference to `assertRequiredIndexes`).

### Migrations are forward-only

`packages/db/drizzle/` plus `meta/_journal.json`. The journal's `when` must be
**strictly monotonic** — this repo has shipped a non-monotonic-timestamp bug.
Before adding a migration, check the journal tail against `origin/main`: another
branch may already hold the next index.
Hand-authored migrations here have no `meta/NNNN_snapshot.json`; that is the
established pattern, not an omission.

### Deliberate decisions — do NOT flag these

- **`packages/db/src/queries.ts` exceeds the 800-line cap** and is grandfathered
  (`scripts/check-file-sizes.mjs`). Shrink it; never extend the grandfather list.

### Two operational hazards

**A Postgres image bump can silently invalidate every text index.** An image
rebuild at the same PG minor can still move glibc. If the image's boot script
runs `ALTER DATABASE ... REFRESH COLLATION VERSION` _without reindexing_, that
silences the warning and destroys the only evidence. After any image change:
check `select version()` for a changed `pgdgNN`, and if it moved,
`REINDEX DATABASE` **before** the refresh — for every connectable database
(`rag`, `postgres`, `template1`, and any `rag_premigration_*` leftovers).

**Archiving settings must survive image and role changes.** If production uses
WAL archiving for backups, `archive_mode=on` and the role the archiver connects
as must keep existing, or archiving stops silently.

### Hybrid retrieval shape

Dense (pgvector cosine) + sparse (tsvector) fused with RRF in
`packages/db/src/hybrid-search.ts`. Invariants:

- **Mandatory filters (source scope, withdrawn, label enforcement, the
  per-document ACL `aclPredicate` in `acl-enforcement.ts`) run INSIDE the
  dense/sparse CTEs, before pool truncation**, so they cannot cost a
  candidate-pool slot. Do not move them outward.
- **Optional caller narrowing (`sourceIds`, the metadata filter) is still
  applied AFTER truncation**, and can crowd a selective query out of the pool —
  returning fewer than `topK` rows with no error. That is why there is a
  single retry at the largest pool the HNSW index can serve.
  `enforcedSourceIds` is deliberately not counted toward that retry: as a
  pre-filter it cannot truncate the pool, and counting it charged a second
  round trip to nearly every scoped query.
- `document.url` is assembled there straight from `metadata.url`, and is a
  _separate_ field from the metadata copy. Both are gated in
  `packages/core/src/metadata-policy.ts` — gating only one is cosmetic.

### Access-control test trap

`resolveSourceIdsForUser` (`packages/db/src/access-scope.ts`) is a UNION of two
grant paths — group-routed (`access_group_members` joined to
`access_group_sources` for the same group) and direct
`staff_source_assignments` — both requiring `revoked_at IS NULL`. An empty
scope is fail-closed. So a test authenticating as a fresh user retrieves
**zero** documents and can pass for the wrong reason. Seed a grant for the test
user's oid, assert it is non-empty, and pair any "scoped user CAN see" assertion
with a second unassigned identity asserted to resolve to `[]` — otherwise the
test passes against a lookup that ignores its argument.
