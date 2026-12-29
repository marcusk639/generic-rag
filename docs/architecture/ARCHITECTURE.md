---
title: Architecture
status: current
last_verified: 2026-10-21
verified_against: be4b30e
answers: How the RAG system is built — packages, runtime surfaces, ingestion and queue semantics, schema and migrations, parser, auth layers, startup gates, worker lifecycle, and how each part fails. Retrieval and /ask are in RETRIEVAL.md.
read_when: Before changing ingestion, the queue, the schema, retrieval, /ask, or auth; or when you need the mechanism behind a behaviour you are debugging.
supersedes:
  [
    RAG-ARCHITECTURE-GUIDE.md,
    QUEUE-ARCHITECTURE-REVIEW.md,
    PLAN-PER-PAGE-REENQUEUE.md,
  ]
code:
  [
    packages/ingestion/src/pipeline.ts,
    packages/ingestion/src/queue.ts,
    apps/worker/src/handlers/sync-source.ts,
    packages/db/src/schema.ts,
    packages/db/src/migrate.ts,
    packages/core/src/access-control.ts,
  ]
---

# Architecture

This is the canonical description of how the system works. One Postgres database (with pgvector)
holds documents, chunks, embeddings, the full-text index and the pg-boss job queue. Connectors feed
an asynchronous, per-page ingestion pipeline run by a worker. A single SQL statement does hybrid
retrieval: dense HNSW search and sparse full-text search, fused with weighted Reciprocal Rank
Fusion. Two thin adapters, the HTTP API and the MCP server, sit over one transport-agnostic service
layer, and every retrieval call carries a fail-closed authorization scope.

What this file does not repeat:

- The ground rules, commands and gotchas live in the root [`AGENTS.md`](../../AGENTS.md). That
  covers layering rules, "ingestion is always async", the `COMPLIANCE_MODE=strict` boot
  checks, the `CHUNK_SIZE` cap and links to the nested add-a-provider checklists.
- Why each design was chosen, and what was rejected, is in [`DECISIONS.md`](./DECISIONS.md).
- Endpoint, tool and error-code tables are in [`../reference/API.md`](../reference/API.md) and
  [`../reference/MCP.md`](../reference/MCP.md). Connector specifics are in
  [`../reference/CONNECTORS.md`](../reference/CONNECTORS.md).
- The content-safety gates (redaction, semantic scan, classification) are in
  [`../compliance/CONTENT-SAFETY-DESIGN.md`](../compliance/CONTENT-SAFETY-DESIGN.md).
- Hybrid search, reranking, the `/ask` stages, chunking and embeddings are in
  [`RETRIEVAL.md`](./RETRIEVAL.md), split out for size.

If this file disagrees with the code, the code wins. Fix this file.

## System at a glance

```
 Connectors ──► worker (pg-boss job, ≤5 pages) ──► parser sidecar ──► safety gates ──► chunker ──► embedder ──► Postgres
 SharePoint, Drive,   per-page continuation         MarkItDown →        Layer 2/1/1.5/3   markdown /   azure-openai/ chunks: HNSW +
 Gmail, Outlook,      jobs, singleton per source    Unstructured                          table        gemini/local/ tsvector + GIN
 git-markdown, eCFR,                                                                                   openai
 custom (uploads)

 web (BFF) / teams-bot ──► apps/api ─┐
 MCP clients ──────────► apps/mcp ──┴► @rag/services ──► Retriever ──► hybridSearch (one SQL statement, RRF)
                                                    └──► /ask: screen → condense → retrieve → assemble → screen → generate → cite
```

## Packages and layering

Each cross-cutting concern has exactly one owner. Apps are thin input/output adapters.

| Package           | Owns                                                                                                                                                                                                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@rag/core`       | Contracts only: interfaces, the env-validated `Config` (`config.ts`, `config-schema.ts`), validation (`validation.ts`), error classes, auth providers, `Principal` and `AuthorizationScope` (`access-control.ts`), parser types generated from the sidecar's OpenAPI. |
| `@rag/db`         | Every SQL statement: `schema.ts`, `queries.ts`, `hybrid-search.ts`, `hnsw.ts`, `required-indexes.ts`, `embedding-dimensions.ts`, `migrate.ts`, `manage-access.ts`.                                                                                                    |
| `@rag/graph`      | The adapter from the GraphRAG engine (`@graphrag/engine`, vendored in `vendor/`) to `@rag/db`: `createGraphStore` implements the engine's `GraphStore`. Graph SQL and all graph permission logic stay in `@rag/db` (`graph-visibility.ts`); see D-45.                 |
| `@rag/rag`        | Chunkers, embedding providers, the `Retriever`, the reranker, the generator and prompt building.                                                                                                                                                                      |
| `@rag/connectors` | Source adapters. The four OAuth connectors share `util/paginate.ts` and `util/cursor.ts` (one cursor codec, one `done` definition) instead of a base class.                                                                                                           |
| `@rag/ingestion`  | The pipeline (`pipeline.ts`), content-safety gates (`ingest-gates.ts`, `classify-document.ts`), and the queue (`queue.ts`).                                                                                                                                           |
| `@rag/services`   | Transport-agnostic business logic. The function list is in [`AGENTS.md`](../../AGENTS.md). `triggerSync` is the only code that creates `ingestion_jobs` rows.                                                                                                         |
| `@rag/runtime`    | The composition root. `buildCoreDeps(config, logger)` wires the DB pool, embedder, retriever (with optional reranker), queue, optional generator and an idempotent `close()`. `buildAuthProvider` builds the `AuthProvider`. `captureException` reports to Sentry.    |

## Runtime surfaces

| Surface              | Role                                                                                                                                                       | Talks to                                                                                               |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `apps/api` (Fastify) | HTTP API: search, ask (JSON and SSE stream), documents and downloads, sources, sync, purge, uploads, feedback. Bearer auth on every non-public route.      | `CoreDeps`                                                                                             |
| `apps/mcp`           | Agent-facing MCP server: seven tools plus a `documents://{id}` resource, over stdio or Streamable HTTP.                                                    | `CoreDeps`                                                                                             |
| `apps/worker`        | pg-boss consumer for `rag.sync_source`, plus two scheduled jobs: `rag.docs_gap_digest` and `rag.ship_audit_log`.                                           | `CoreDeps` plus parser, chunker, connectors, scanner pack                                              |
| `apps/web` (Next.js) | Chat UI with a server-side BFF. It signs a 60-second per-user scope-assertion JWT and calls the API. See [`apps/web/AGENTS.md`](../../apps/web/AGENTS.md). | API over HTTP; reads `@rag/db` only to resolve grants (`resolveSourceIdsForUser`) and for the admin UI |
| `apps/teams-bot`     | Teams bot with Entra SSO and Adaptive Cards. Replicas share state in Blob (`BlobsStorageV2`, versioned writes).                                            | API over HTTP; reads `@rag/db` only to resolve grants                                                  |
| `services/parser-py` | FastAPI sidecar that converts any format to markdown plus tables. The only Python in the system.                                                           | Called by the worker (`HttpParserClient`)                                                              |
| Postgres + pgvector  | All state, including the `pgboss` schema, which pg-boss creates on first connect.                                                                          | —                                                                                                      |

The API and MCP enqueue syncs but never run them. The worker never serves queries.

## Ingestion pipeline

### Trigger and history row

1. `POST /sources/:id/sync` or the MCP `trigger_sync` tool calls `triggerSync()`
   (`packages/services/src/sources.ts`). It creates one `ingestion_jobs` row with status `pending`,
   then calls `enqueueSync` with that row's id as `ingestionId`.
2. If the enqueue fails, `triggerSync` deletes the row (on `SyncAlreadyRunningError`) or marks it
   `failed` (any other error), so no row is left stuck in `pending`.
3. The worker only moves that row through its lifecycle: `running`, then `completed` or `failed`.
   It never creates one, and continuation jobs reuse the same `ingestionId`. One logical sync is
   one history row.

### What one job does

`handleSyncSource` (`apps/worker/src/handlers/sync-source.ts`) runs these steps:

1. Load the source. If it was deleted after the enqueue, mark the row `failed` with "source not
   found" and return. Otherwise pg-boss would mark the job complete and the row would stay
   `pending` forever.
2. On the first job of a sync only: set the row to `running` with `startedAt`, and call
   `connector.validate()`. Continuations skip both, so a long sync doesn't multiply Microsoft
   Graph auth calls against the shared Graph quota.
3. Pick the start cursor. `mode: "full"` starts at `null` on the first job only. Every
   continuation resumes from the persisted `sources.cursor`, even for a full sync.
4. Call `runIngestion` with `pageSize: 50` and `maxPagesPerRun: PAGES_PER_RUN` (5), which is about
   250 documents per job. On the first job, `retryFailed: true` re-attempts documents that failed
   on earlier syncs. A document stops being retried after `MAX_INGEST_ATTEMPTS` (5, in
   `packages/ingestion/src/failed-documents.ts`).
5. Add this job's counts to the history row with `incrementIngestionJobCounters`.
6. Decide the outcome:
   - If any document was quarantined because a safety gate could not reach a verdict, mark the row
     `failed`, report to Sentry, and return without throwing. A retry can't help while the gate is
     down.
   - If `result.done`, call `markSourceSynced` (stamps `sources.lastSyncedAt`) and mark the row
     `completed`.
   - Otherwise, enqueue a continuation as the last step. See
     [Queue semantics](#queue-semantics-pg-boss).
7. On any thrown error, mark the row `failed`, log `marker: "ingest.sync.failed"` and re-throw so
   pg-boss applies its retry policy. Sentry is only notified on the final attempt
   (`retryCount >= retryLimit`).

### Inside `runIngestion`, per page

`packages/ingestion/src/pipeline.ts`:

- The run refuses to start without an identifier-scanner pack that has at least one scanner.
- The loop ends on the connector's `page.done` or when the page budget runs out. **An empty page is
  not end-of-feed**: a feed that yields only drafts or deletions must not end the walk early.
- Documents on a page are ingested concurrently, up to `concurrency` at once, by `ingestAndTally`
  (`packages/ingestion/src/document-tally.ts`). The retry pass uses the same function one document at a
  time, so both count into one tally. A failed document is recorded for retry and does not fail the page.
- Deletion tombstones remove the document and its chunks (FK cascade), plus the stored original.
  If any tombstone fails, the page throws `DeletionReconciliationError` **before** the cursor is
  saved, so the deletion is retried rather than lost.
- After each page, `updateSourceCursor` persists the cursor only. It does not touch
  `lastSyncedAt`.

### Inside `ingestOne`, per document

0. **Label gate, first pass.** The document's starting label (the source's declared label, or the
   file's own label for `file`/`file-required` sources) is checked against the current policy. A
   source with no usable label, an unreadable or unknown file label, or a refused starting label
   quarantines the document before it is parsed. See [Sensitivity labels](#sensitivity-labels).
1. **Layer 2, path exclusion.** Excluded paths are never parsed. This reads `metadata.path`, which
   only the SharePoint connector sets. On other connectors the check logs that it could not run.
2. **Parse** through the sidecar. See [Parser sidecar](#parser-sidecar). There is no file-type allowlist: every listed file is
   sent to the parser, and an unsupported or empty file comes back 422. The pipeline records that as a
   per-document failure (`recordIngestFailure`, counted in `documentsFailed`) and carries on with the job.
3. **Layer 1, identifier redaction** over the markdown, tables and title, before anything is
   embedded or stored.
4. **Layer 1.5, semantic scan** for client-identifying context (off unless a scanner is
   configured).
5. **Layer 3, label gate.** Detector hits escalate the starting label (identifier hits to the
   policy's identifier escalation label, protected-term and semantic hits to its term escalation
   label); the document is admitted only if every label involved is allowed. Evidence can only make
   the outcome stricter. A quarantined document gets a durable `ingest_log` row and is purged.
6. **Hash.** SHA-256 of `v${CONTENT_PROCESSING_VERSION}\n` plus the redacted markdown. Bumping
   `CONTENT_PROCESSING_VERSION` (currently `2`) forces every document to re-chunk and re-embed on
   the next sync.
7. **Upsert** on `(source_id, external_id)`. One statement snapshots the previous `content_hash`
   and runs `INSERT ... ON CONFLICT`. `xmax = 0` identifies a fresh insert, so "content changed" is
   race-safe (`packages/db/src/document-upsert.ts` `upsertDocument`). The write re-checks the
   label policy as it stands at write time, under a SHARE lock that serializes with policy appends;
   if the policy was tightened since the gate read it, the row is written quarantined and the
   document is not chunked (an `ingest_log` "quarantined" row). Otherwise an `ingest_log` row is
   written, and a sensitive-data scan adds an audit event without blocking.
8. **Store the original** in the object store, unless the document was redacted. A redacted
   document keeps no original, and any earlier one is deleted.
9. **Short-circuit** if the hash is unchanged **and** chunks already exist for the active embedding
   provider and model. If the hash matches but no chunks exist (for example, an earlier embed hit a
   429), the document is re-embedded.
10. **Chunk**, then **embed** all chunks in one `embedBatch` call. A count mismatch throws
    `EmbeddingError`.
11. **Replace chunks** in one transaction: delete the old ones, insert the new ones in batches of
    200 (`replaceChunks`). A document is never left half-indexed.

Re-ingesting an unchanged corpus costs a parse and a hash per document. The gate details, and why
redaction must come before embedding, are in
[`../compliance/CONTENT-SAFETY-DESIGN.md`](../compliance/CONTENT-SAFETY-DESIGN.md).

## Sensitivity labels

Which documents may be indexed and served is decided by runtime-configured sensitivity labels
(`packages/core/src/labels.ts`, migration `0026_sensitivity_labels`). Label names are company data:
they live in the database and are managed through the admin API
([API.md](../reference/API.md#sensitivity-labels-admin)); none appear in code.

- **Catalogue** (`sensitivity_labels`): name (unique case-insensitively), `rank` (orders labels for
  escalation only — labels are not a strict ladder), optional `external_id` (e.g. a Purview label
  GUID), `expose_source_url` (whether a document may return its source URL/path — only when its
  final label AND every label the gate applied allow it; replaces the old "class A only" rule). Labels are retired, never deleted; a retired label is never allowed.
- **Policy** (`label_policy_versions`, `label_policy_allowed_labels`): append-only versions, current
  = highest. Each names the allowed labels and the two escalation labels. No policy, or an empty
  allow-list, indexes and serves nothing.
- **Ceiling**: `LABELS_NEVER_ALLOW` (env, comma-separated names). A policy allowing one is rejected;
  such labels are refused at ingest and withheld at query time whatever the stored policy says, and
  cannot be renamed or re-identified through the API.
- **Sources** declare a `label_id` and a `label_source`: `declared`, `file` (the file's own label,
  falling back to the declared one for an unlabelled file) or `file-required`. A source with no
  usable label refuses every document.

**The gate** (`packages/ingestion/src/{label-gate,classify-document}.ts`), per document, against
the policy read at that moment:

| Condition                                                                                  | Outcome                                              |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| No policy                                                                                  | refused (`no-policy`)                                |
| No usable starting label (undeclared; unknown id)                                          | refused (`no-label` / `unknown-label`)               |
| File label unreadable, unmapped, protecting, or missing under `file-required`              | refused (`file-label-*`), never a fallback           |
| Content screen could not reach a verdict (`screen-failed`)                                 | refused, in enforce and report mode                  |
| Identifier hit / protected-term or semantic hit with no escalation label configured        | refused (`no-*-escalation-label`)                    |
| Any label involved (starting or escalation) not in the allow-list, retired, or never-allow | refused (`not-allowed` / `retired` / `never-allow`)  |
| Otherwise                                                                                  | indexed; final label = highest-ranked label involved |

Refusals before parsing need only the starting label; detector refusals come after redaction,
the semantic scan and the content screen. Every refusal is a policy quarantine with an
`ingest_log` "blocked" row naming the refusal and label, and any earlier indexed copy is purged.
Checking every label involved (not only the final, highest-ranked one) means evidence can never
launder a refused starting label into an allowed one.

**Query time** (`packages/db/src/label-enforcement.ts`): `hybridSearch` and the direct document
reads serve a document only while it is not quarantined and its final label and every gate label
are servable under the CURRENT policy, minus retired and never-allow labels. Never-allow names are
resolved to label ids in JS with the one shared normalization (NFKC, trim, lower case) and excluded
by id, so SQL never compares names. The policy is read in the same SQL statement (uncorrelated
subqueries, evaluated once), so a tightening applies to the next query, admin callers included. A
source URL is exposed only when the final label and every gate label allow it. The `rag.label_sweep` worker job, enqueued on a tightening, a
retirement or a label edit and once at every worker start, then marks such documents
`quarantined_at` with an `ingest_log` "quarantined" row. Only a re-ingest that passes the gate AND
the write-time re-check lifts a quarantine, so loosening the policy never resurrects a document
that was not re-gated under the current policy.

**Upgrade** (`0026`): when sources already exist, four neutral labels `legacy-a`..`legacy-d` and
policy v1 (allow `legacy-a`, `legacy-b`; identifier hits → `legacy-d`, term hits → `legacy-c`)
reproduce the former A–D rule, and sources and documents are mapped from their old class, so
retrieval and URL exposure are unchanged. An empty database gets no labels and no policy.

## Content screen providers

The deterministic content screen (`@rag/term-screen`, wired in `packages/runtime/src/content-screen.ts`)
runs at ingest and on every search query, retrieved passage and generation prompt. Identifier
detection (SSN, ITIN, EIN, labelled bank numbers) is always on. `SCREEN_PROVIDER` picks where
protected terms (names, code names, anything a company must not index or serve) come from:

| Provider          | Terms live in                                                                         | Managed by                                                               | Pick it when                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `none`            | nowhere: identifiers only, with a loud startup warning                                | -                                                                        | evaluation only. `COMPLIANCE_MODE=strict` refuses it.                                           |
| `hashed-list`     | a keyed-hash list file (`SCREEN_LIST_PATH`) built offline by `term-screen-build-list` | redeploying the file                                                     | the list changes rarely and you want no list data in the database.                              |
| `protected-terms` | keyed-hash lists in the database (migration `0027_protected_terms`)                   | the admin API ([API.md](../reference/API.md#protected-term-lists-admin)) | the list changes often or is owned by an administrator rather than a deployer. No file to ship. |
| `http`            | an external screening service (`SCREEN_URL`, contract v1)                             | that service                                                             | another system already owns the terms, or screening must be shared across products.             |

Every provider fails closed: a list or service that cannot load stops startup, the startup
self-test must catch a synthetic canary, and a provider that cannot reach a verdict at runtime
returns `screen-failed`, which the ingest gate always refuses and generation withholds. Hits carry
a category and a character locator, never the matched text. A `protected-term` hit escalates the
document to the policy's term escalation label (see [Sensitivity labels](#sensitivity-labels)).

**`protected-terms` in detail.** `hashed-list` and `protected-terms` share one key,
`SCREEN_LIST_KEY`, and one representation: every normalized name token is an HMAC-SHA-256 of the
key, truncated to 128 bits.

- **Storage holds no plaintext.** An import's CSV (column mapping as in `term-screen-build-list`)
  is hashed in the API process before anything is written; the `protected_term_variants` CHECK
  admits only 32-hex-digit tokens. An import naming a column the CSV lacks is refused before
  anything is stored or replaced. Responses, logs and errors carry counts, list metadata and the
  key fingerprint only.
- **Audit.** Lists are retired, never deleted; a `replace` marks the old variants superseded.
  Every write (create, append, replace, retire) appends a `protected_term_list_changes` row with
  its actor and reason, and needs the `canManageProtectedTerms` capability.
- **Freshness.** Every write bumps `protected_term_catalogue.version` in its own transaction.
  Each screen call reads that version and, when it differs from the compiled one in either
  direction (a database restore can move it down), reloads all active lists from one
  repeatable-read snapshot and recompiles before screening, so a change applies to the next
  screen in every process. A version read or reload that fails, or a reload older than the
  version just read, makes that call `screen-failed`; the previous dictionary is never reused.
  A restore that lands on exactly the version a process holds cannot be told apart from no
  change, so restart the services (or bump the version) after restoring the database.
- **Key.** `SCREEN_LIST_KEY` must be strict hex or canonical base64 of at least 32 random bytes
  (`openssl rand -hex 32`); a passphrase fails config parsing for both keyed providers. Each list
  records the key fingerprint it was hashed with, shown only to holders of the capability. An active list hashed with a
  different key stops startup (and is `screen-failed` if one appears at runtime). To rotate the
  key, re-import each list with `mode=replace` under the new key, or retire it.
- **Empty catalogue.** No active entry means identifiers only, with a loud warning. Under
  `COMPLIANCE_MODE=strict` startup is refused, and a catalogue emptied at runtime makes every
  screen `screen-failed`. Import the first list before switching a deployment to `strict`.

## Queue semantics (pg-boss)

pg-boss runs in the same Postgres. `^10.1.6` is declared; the lockfile resolves `10.4.2`. Queues
are created at boot by `createQueue` (`packages/ingestion/src/queue.ts`) in every process that
builds `CoreDeps`.

| Setting        | Value                                                                                                                      |
| -------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Job name       | `rag.sync_source`. Payload: `{ sourceId, mode, ingestionId, continuation?, continuationCount? }`                           |
| Queue policy   | `singleton`, applied with `boss.updateQueue` on every boot                                                                 |
| `singletonKey` | `sync:${sourceId}`                                                                                                         |
| Retries        | `retryLimit: 3`, `retryDelay: 60`, `retryBackoff: true`                                                                    |
| Expiry         | `expireInSeconds: SYNC_EXPIRE_SECONDS` (1800). This is per job, which means per page budget, not per sync.                 |
| Archive        | `archiveCompletedAfterSeconds: 86400`                                                                                      |
| Worker knobs   | `WORKER_CONCURRENCY` (default 4) sets `batchSize`. `WORKER_POLL_INTERVAL_MS` (default 2000) sets `pollingIntervalSeconds`. |

**`singletonKey` alone does nothing.** pg-boss's uniqueness indexes are gated on the queue's
policy. Under the default `standard` policy, a `singletonKey` without `singletonSeconds` gives no
deduplication and no serialization. This was confirmed in the pg-boss 10.4.2 source and by a spike
on 2026-06-19. Under `singleton`, at most one job per key is **active**, and later jobs with the
same key queue behind it. That is what stops two jobs racing on `sources.cursor`.

- **`createQueue` can't change a policy.** It is `ON CONFLICT DO NOTHING`. `updateQueue` changes it
  in place, idempotently and reversibly, with no drop and recreate. A policy change applies to
  newly inserted jobs; in-flight jobs finish under their old policy.
- **A duplicate external trigger queues; it isn't rejected.** `boss.send` returns an id for the
  queued job, so `enqueueSync` throws `SyncAlreadyRunningError` (HTTP 409) only if pg-boss refuses
  the insert outright. Whether to restore a hard "reject duplicate" contract with an app-level
  guard on a `running` row is undecided. It is tracked in [`../KNOWN-ISSUES.md`](../KNOWN-ISSUES.md).
- **Continuation.** When a job ends with `done === false`, the worker first checks that the cursor
  advanced, then calls `enqueueContinuation` (same `ingestionId`, `continuation: true`,
  `continuationCount + 1`). A `null` return is treated as an error. The continuation queues behind
  the still-active job.
- **Loop bounds.** A job aborts if the cursor did not advance while `done` is false, or if
  `continuationCount` exceeds `MAX_SYNC_CONTINUATIONS` (100,000).
- **Counters are approximate.** Additive counters can double-count a page that is retried after a
  crash. Treat them as observability. For exact numbers, run `COUNT` over `documents` and `chunks`.
- **`lastSyncedAt` means "the last sync finished".** It advances only on the terminal job. The MCP
  `trigger_sync` tool tells callers to poll it.
- **Mixed-fleet deploys are safe.** A payload without `continuation` is treated as a first job. An
  older worker that receives a continuation drains from `source.cursor`, which is coarse but
  correct.
- **Failure visibility** comes from the `failed` history row, the `ingest.sync.failed` log marker
  and Sentry (when `SENTRY_DSN` is set). There is no dead-letter queue and no health endpoint that
  lists failed syncs.

The reason for keeping pg-boss rather than moving to BullMQ, Graphile Worker, Temporal or a cloud
queue, and the conditions that would reopen that question, are in [`DECISIONS.md`](./DECISIONS.md).

## Database

### Tables

All 13 tables are defined in `packages/db/src/schema.ts`. The four graph tables are in `packages/db/src/schema-graph.ts` (migration 0034). pg-boss keeps its own tables in the
`pgboss` schema, and Drizzle records applied migrations in `drizzle.__drizzle_migrations`.

| Table                      | What one row is                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sources`                  | A configured external system: `kind`, connector `config`, `cursor`, `last_synced_at`, the declared `label_id` and `label_source`. `data_class` is deprecated and unread since migration 0026.                                                                                                                                                                                        |
| `documents`                | One ingested document. Unique on `(source_id, external_id)`. Holds `content_hash`, `metadata` (GIN-indexed), storage columns, `lifecycle_status`, `content_type`, the gate's final `label_id` and every `gate_label_ids`, and `quarantined_at` set by the label sweep.                                                                                                               |
| `chunks`                   | One embedded slice: `text`, `hash`, `ordinal`, `heading_path`, `embedding vector(768)`, `embedding_provider`, `embedding_model`, `tsv`.                                                                                                                                                                                                                                              |
| `ingestion_jobs`           | Human-readable history of one logical sync: status, mode, counters (including quarantine counts), error. pg-boss holds the job state itself.                                                                                                                                                                                                                                         |
| `pending_uploads`          | Browser-uploaded files waiting for the `custom` connector to pick them up on the next sync.                                                                                                                                                                                                                                                                                          |
| `ingest_log`               | One row per document ingestion attempt: ingested, blocked, quarantined or failed. The durable per-document audit trail. `doc_class` holds the label name at ingest time (A–D on rows written before 0026); `label_id` the label id.                                                                                                                                                  |
| `sensitivity_labels`       | The label catalogue: unique-by-lowercase `name`, `rank`, optional `external_id`, `expose_source_url`. Retired, never deleted.                                                                                                                                                                                                                                                        |
| `label_policy_versions`    | Append-only label policy versions (escalation labels, actor, reason); current = highest `version`. Allow-lists in `label_policy_allowed_labels`.                                                                                                                                                                                                                                     |
| `protected_term_lists`     | A protected-term list (`SCREEN_PROVIDER=protected-terms`): name, key fingerprint, counts, actors. Retired, never deleted. Its keyed-hash variants are in `protected_term_variants`, its write history in `protected_term_list_changes`, and `protected_term_catalogue` holds the version every write bumps. Migration 0027; raw-SQL queries in `packages/db/src/protected-terms.ts`. |
| `audit_log`                | One row per ask, ask-stream or search call, including refused, failed and abandoned ones (`outcome`, `error_code`). Holds the question **hash**, chunk ids, top score, `principal_subject` and `screened_out_count` (passages the screens removed). Raw text only under `AUDIT_LOG_CONTENT=full`.                                                                                    |
| `answer_feedback`          | One helpful or not-helpful vote per `(answer_id, principal_subject)`. The last vote wins. No foreign key to `audit_log`.                                                                                                                                                                                                                                                             |
| `access_groups`            | Named access groups: unique `name`, `created_by`. Never deleted.                                                                                                                                                                                                                                                                                                                     |
| `access_group_members`     | User-to-group membership. Soft-delete only (`revoked_at`, `revoked_by`). Unique on `(user_id, group_id)`.                                                                                                                                                                                                                                                                            |
| `access_group_sources`     | Group-to-source grant. Soft-delete only; one active row per `(group_id, source_id)`. Joined with the table above by `resolveSourceIdsForUser`.                                                                                                                                                                                                                                       |
| `staff_source_assignments` | Direct user-to-source grant, for access that does not warrant a group. Soft-delete only.                                                                                                                                                                                                                                                                                             |
| `docs_gap_digest_runs`     | One run of the scheduled docs-gap digest. Aggregate counts only.                                                                                                                                                                                                                                                                                                                     |
| `audit_log_shipper_state`  | A single-row watermark for shipping `audit_log` off-host.                                                                                                                                                                                                                                                                                                                            |
| `graph_nodes`              | One graph entity shared across documents: unique `(kind, key)` and a `display_name` derived from the key. No permissions of its own (D-45).                                                                                                                                                                                                                                          |
| `graph_edges`              | One typed link between two nodes, unique on `(src_node_id, dst_node_id, kind)`. No permissions of its own.                                                                                                                                                                                                                                                                           |
| `graph_evidence`           | Where one document supports one node or one edge: location, builder, confidence, `detail`. Visibility of nodes and edges comes from these rows' documents. Cascades on document delete; `RESTRICT` to nodes and edges.                                                                                                                                                               |
| `graph_build_state`        | The last graph build for one document: content hash, engine version, status.                                                                                                                                                                                                                                                                                                         |

Enums: `source_kind` (`sharepoint`, `gdrive`, `gmail`, `outlook`, `custom`, `git-markdown`,
`ecfr-part4`); `ingestion_status`; `label_source` (`declared`, `file`, `file-required`);
`data_class`, deprecated since 0026 and unread; and `content_type`, a librarian taxonomy kept
separate from sensitivity labels. Grant management is covered
in [`../operations/ACCESS-CONTROL.md`](../operations/ACCESS-CONTROL.md).

### Search objects Drizzle can't see

`0000_init.sql` owns three objects that Drizzle's model cannot express:

- `chunks_embedding_hnsw_idx`: HNSW with `vector_cosine_ops`.
- `chunks_tsv_idx`: GIN on `tsv`.
- `chunks_tsv_update`: the plpgsql trigger that fills `tsv` from `text`.

A stray `drizzle-kit generate` emits `DROP` statements for them. If they are dropped, dense search
falls back to sequential scans and sparse search matches nothing, with no error. Three defences
exist:

- schema comments;
- the startup assert `assertRequiredIndexes` (`packages/db/src/required-indexes.ts`, lists
  `REQUIRED_SEARCH_INDEXES` and `REQUIRED_CHUNK_TRIGGERS`);
- `packages/db/src/migration-guard.test.ts` in CI.

`0000_init.sql` also holds the commented statements for changing the embedding dimension
(re-type the column, then drop and rebuild the HNSW index).

### Two-phase migrations

`applyMigrations` (`packages/db/src/migrate.ts`) is the single migration path. It is used by
`pnpm db:migrate`, the production pre-deploy migrate step and the e2e global setup.

1. **Bootstrap.** `0000_init.sql` runs in one transaction on every migrate. It is idempotent
   (`IF NOT EXISTS`, `DO` blocks) and **deliberately not in the journal**, because Drizzle's
   statement-breakpoint parser cannot split its `DO $$` blocks and triggers. Its absence from the
   journal is not a bug. The journal therefore starts at `0001`, so a journal entry's `idx` is its
   file number minus one.
2. **Journal.** Drizzle's migrator applies `drizzle/meta/_journal.json` entries `0001` to `0021`.

**The journal's `when` must be strictly increasing.** Drizzle runs entries in array order, but it
runs an entry only if `MAX(created_at)` in `__drizzle_migrations` is less than that entry's `when`
(`folderMillis`). This was checked in `drizzle-orm` 0.45.4 `pg-core/dialect.js`. A `when` lower
than an already-applied one is skipped silently, forever.

- `drizzle-kit generate` stamps `Date.now()`, so this bug only comes from hand-editing, typically
  a merge resolution.
- Before adding a migration, check the journal tail on `origin/main`.
- A migration applied by hand must record `hash` as the SHA-256 of the raw `.sql` file and
  `created_at` equal to the journal `when` (that is what Drizzle's `readMigrationFiles` computes).
  The procedure is in
  [`../operations/BACKUP-AND-RECOVERY.md`](../operations/BACKUP-AND-RECOVERY.md).
- Primary keys use `uuid_generate_v4()` from the `uuid-ossp` extension that `0000_init.sql`
  enables. Follow that convention in new migrations.

Who runs migrations on deploy, and in what order services deploy, is in [`packages/db/AGENTS.md`](../../packages/db/AGENTS.md).

## Retrieval and the `/ask` pipeline

Hybrid search, the retriever and reranking, the `/ask` stages, chunking and embeddings are in
[`RETRIEVAL.md`](./RETRIEVAL.md). The short version:

- One SQL statement fuses an HNSW dense arm and an OR-semantics `ts_rank_cd` sparse arm with
  weighted RRF (`k = 60`, 0.7 / 0.3), over a pool of `topK × 8` capped at 1000.
- The ACL and the withdrawal gate run inside both candidate CTEs; caller filters run after fusion.
- `/ask` screens the question before embedding, condenses follow-ups for retrieval only,
  over-fetches, collapses duplicates, caps per document, applies an optional relevance floor,
  expands neighbours, screens context, then generates with `[N]` citations and a server-set draft
  label.

## Parser sidecar

`services/parser-py/app/` (FastAPI):

- **`POST /parse`** takes multipart `file`, plus optional `filename` and `mime_type`. Payloads
  over `PARSER_MAX_UPLOAD_BYTES` (default 100 MB) get `413`. Responses are camelCase (Pydantic
  alias generator). **`GET /health`** never requires auth.
- **General formats** go to MarkItDown first: fast, broad, no OCR. Unstructured is the fallback
  (lazy-imported, about 500 MB of models). It tries `strategy="fast"` first and uses OCR only when
  a PDF or image yields no text.
- **OCR is bounded.** A semaphore allows `PARSER_MAX_CONCURRENT_OCR` (default 1) concurrent OCR
  runs. A request that waits longer than `PARSER_OCR_WAIT_SECONDS` (default 120) gets `503`
  "parser busy".
- **Spreadsheets.** XLSX, XLS, CSV and TSV skip MarkItDown and parse from memory. XLSX is loaded
  twice with `openpyxl`: computed values (`data_only=True`) and formulas. A deterministic
  classifier labels each sheet `tabular`, `narrative`, `financial_model` (formula density ≥ 0.20)
  or `freeform`, and emits one `ParsedTable` per sheet.
- **Auth.** This is opt-in. When `PARSER_SECRET` is set, `X-Parser-Token` must match it. The
  comparison uses `hmac.compare_digest`, the secret is read per request (so rotation needs no
  restart), and duplicated headers are split on commas, with any match accepted. If
  `PARSER_SECRET` is empty outside `NODE_ENV=development`, the sidecar logs a startup warning. The
  worker and the sidecar must agree on the secret, or every parse returns `401`.

## Authentication and authorization

There are two separate layers. Don't merge them.

### Authentication: `AuthProvider`

`authenticate(credential) → Promise<Principal | null>` (`packages/core/src/auth.ts`). It is built
once by `buildAuthProvider(config, logger)` in `@rag/runtime` and selected by `AUTH_PROVIDER`.

| Strategy              | What it accepts                                                                                                                                                                                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `static-token`        | Constant-time match against `API_TOKENS` (admin) and `API_PRINCIPALS` (scoped, or `isAdmin`). With `API_ENFORCE_SCOPING=true`, a plain `API_TOKENS` token authenticates but resolves to **deny-all**; admin must then be an explicit `isAdmin` principal. |
| `oidc`                | A JWT verified against the issuer's JWKS, `iss`, `aud` and `exp`. Claims map to sources through config (`scopeMap`, `adminClaims`). The code is IdP-neutral.                                                                                              |
| `internal-scope`      | The HS256 scope-assertion JWT that the web BFF (and the Teams bot) mints after resolving the user's grants. It lives 60 seconds, needs a secret of at least 64 hex characters, and carries `allowedSourceIds` and `sub`.                                  |
| `composite` (default) | Tries static-token first, then OIDC (if `OIDC_*` is set), then internal-scope (if `INTERNAL_SCOPE_JWT_SECRETS` is set).                                                                                                                                   |

- Every provider fails closed. A credential it can't positively verify returns `null` and never
  throws.
- Misconfiguration throws at startup.
- If `composite` resolves to static-token only, `buildAuthProvider` logs a warning. The API reads
  `INTERNAL_SCOPE_JWT_SECRETS` (plural); only `apps/web` reads the singular
  `INTERNAL_SCOPE_JWT_SECRET`.
- Operator setup is in [`../operations/ACCESS-CONTROL.md`](../operations/ACCESS-CONTROL.md).

### Authorization: `Principal` to scope

`Principal` (`packages/core/src/access-control.ts`) is either `{ kind: "admin" }` or
`{ kind: "scoped", allowedSourceIds, subject? }`. `subject` is the verified Entra `oid`, taken from
the internal-scope JWT's `sub` or the OIDC `oid` claim. It attributes `audit_log` rows and is the
caller's identity for per-document access lists (below). `principalToScope` turns a principal into
an `AuthorizationScope`:

| `enforcedSourceIds` | Meaning                                                             |
| ------------------- | ------------------------------------------------------------------- |
| `null`              | Admin. No restriction.                                              |
| `[]`                | Deny-all (`DENY_ALL_SCOPE`). Retrieval returns `[]` before any SQL. |
| `[...]`             | Results must come from these sources. Enforced inside the SQL CTEs. |

**Per surface:**

- **API.** An `onRequest` hook authenticates once per request and sets `request.principal`. A
  missing or malformed Bearer header, or a `null` principal, gets `401`. Scope is derived per
  request.
- **MCP over HTTP.** Express with `StreamableHTTPServerTransport`. Scope is resolved from the
  Bearer token **once per session**, at `initialize`, and bound to that session's server; a failed
  resolution gives `DENY_ALL_SCOPE`.
  - When the session map reaches `MCP_MAX_SESSIONS` (default 1000), new sessions get `503`.
  - The `MCP_ALLOWED_ORIGINS` allow-list rejects browser Origins, which guards against DNS
    rebinding.
  - `normalizeSessionId` collapses duplicate `mcp-session-id` headers.
- **MCP over stdio.** Gets `ADMIN_SCOPE`. This is the only sanctioned unscoped path: a trusted,
  local, single-user channel. Logs must go to stderr, because stdout carries JSON-RPC.
- **All seven MCP tools are scope-aware.** `list_sources` filters by scope. `trigger_sync` and
  `purge_source` refuse sources outside the scope. Per-route admin rules for the API are in
  [`../reference/API.md`](../reference/API.md).
- **Web and Teams.** The BFF resolves grants from `access_group_members`,
  `access_group_sources` and `staff_source_assignments`, then mints the internal-scope JWT.
  - The browser never holds a backend credential.
  - Group membership is checked with `POST /users/{id}/checkMemberGroups`. This is the Entra
    groups-overage fallback, in `apps/web/src/lib/graph-client.ts`. A
    `GET /groups/{id}/members/{id}/$ref` existence check is not a documented Graph operation.

**Identical not-found.** A document in a forbidden source and a missing id throw the same
`NotFoundError` everywhere that could leak existence:

- `GET /documents/:id`
- `GET /documents/:id/download`
- the MCP `get_document` tool
- the MCP `documents://{id}` resource

### Per-document access lists (D-39)

Source scope decides which sources a caller may read. A SharePoint source with
`enforcePermissions` also copies each item's SharePoint permissions, so a caller reads only the
documents SharePoint lets them read. The decision is
[D-39](./DECISIONS.md#d-39-per-document-access-lists-with-a-fail-closed-acl-mode).

- **Two modes per document** (`documents.acl_mode`). `source` documents are served to anyone with
  the source in scope, as before. `document` documents are served only when the caller's principals
  intersect the document's rows in `document_acl_entries`.
- **Principals** are `user:<oid>`, `group:<oid>` and `tenant:<tenantId>` (everyone in the tenant
  except guests). They are written at ingestion by the SharePoint connector
  (`packages/connectors/src/sharepoint/permissions.ts`). Entra groups are stored as groups;
  SharePoint site groups are expanded into their members through SharePoint REST and never stored.
  `anonymous` and `organization` sharing links are ignored, so they never widen access.
- **Fail closed.** A permission read that fails, or a grant that cannot be mapped, stores the
  document in `document` mode with zero entries. Nobody scoped reads it until a later read
  succeeds.
- **Caller principals** are resolved per request (per session for MCP over HTTP) from Microsoft
  Graph `transitiveMemberOf`, every page, never from the token's `groups` claim. The answer is
  cached for `ACL_GROUP_CACHE_SECONDS` (`packages/connectors/src/microsoft/group-resolver.ts`). If
  Graph cannot answer, the request fails with HTTP 503 (`GroupResolutionError`); it is never served
  with a guessed set. Without a subject, with enforcement off, or on a shared (Teams channel) token,
  the caller gets no principals and reads `source` documents only.
- **Enforced in SQL** on every read path: `aclPredicate` runs inside both candidate CTEs of
  `hybridSearch`, so `/search`, `/ask` and MCP `search_documents` never see a hidden chunk, and
  `isDocumentReadableBy` guards `GET /documents/:id`, the download routes and MCP `get_document`
  with the identical not-found above (`packages/db/src/acl-enforcement.ts`).
- **Staleness is bounded.** A grant revoked in SharePoint stops being served after the next
  `rag.refresh_acls` run (every `ACL_REFRESH_CRON`, `apps/worker/src/handlers/refresh-acls.ts`). A
  removed group membership stops being served after `ACL_GROUP_CACHE_SECONDS`; an MCP session
  holding directory principals is retired `ACL_GROUP_CACHE_SECONDS` after its directory read
  (`CallerDirectoryFacts.resolvedAt`), when the cache entry it came from also expires.
- **Fidelity suite.** `tests/e2e/src/specs/document-acl.spec.ts` drives the real connector and the
  real group resolver against an in-memory tenant with six permission patterns and asserts every
  read path for every identity. It can be pointed at a live site with `E2E_ACL_TARGET=live`
  (`tests/e2e/src/helpers/acl-fidelity-live.ts`); that live run is the Phase 2 gate and has not
  run yet.

## Startup gates

Each of these refuses to start rather than run in a degraded state.

| Gate                                                     | Where                                 | Catches                                                                                                                                                                   |
| -------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loadConfig` validation                                  | every app                             | Bad env values; `AUTH_PROVIDER=oidc` without issuer or audience; an empty token allow-list; the `COMPLIANCE_MODE=strict` checks listed in [`AGENTS.md`](../../AGENTS.md). |
| `assertEmbeddingDimensions(config.embedding.dimensions)` | `bootCore`, before the graph is built | A configured dimension that doesn't match the `chunks.embedding` column. Without it, this only shows at the first INSERT, after embedding credits are spent.              |
| `assertRequiredIndexes`                                  | `bootCore`, after the graph is built  | A missing HNSW index, GIN index or `chunks_tsv_update` trigger. The worker's gate matters most: without the trigger it would write chunks with a NULL `tsv`.              |
| Missing or empty scanner pack                            | `runIngestion`                        | Ingestion with no redaction possible.                                                                                                                                     |

`bootCore(config, logger)` (`packages/runtime/src/index.ts`) is the one boot path for api, mcp
and worker; it closes the graph before rethrowing a failed index assert. The migrate entrypoint
never calls it and runs none of these, so it can run against a database that hasn't been migrated
yet.

## Worker process

`apps/worker/src/main.ts` starts up in this order:

1. `loadConfig`, then `initMonitoring`.
2. `bootCore`: `assertEmbeddingDimensions`, the shared `CoreDeps` graph, then
   `assertRequiredIndexes`.
3. `buildWorkerDeps`: the parser client, chunker, connector factory, scanner pack and optional
   semantic scanner (built with the graph's `egressPolicy`), layered onto `CoreDeps`.
4. Register the workers: `rag.sync_source` with `batchSize = WORKER_CONCURRENCY`, and the two
   scheduled jobs with `batchSize: 1`. Their cron schedules are `DOCS_GAP_DIGEST_CRON` and
   `AUDIT_SINK_CRON`.
5. Wait for `SIGTERM` or `SIGINT`, then `deps.close()`. That calls
   `queue.stop({ graceful: true })` and closes the pool. `unhandledRejection` and
   `uncaughtException` are logged as fatal and exit with code 1.

**Batches run one job at a time on purpose.** The pipeline already runs documents concurrently
within a page, so adding job-level concurrency on top would multiply load on the parser and the
embedding API.

**Scaling** means running more worker copies against the same Postgres. pg-boss row locks hand
each job to exactly one worker, and the singleton policy keeps each source to one active job.

## Test harness boundaries

The e2e suite (`tests/e2e/`) runs against real Postgres and the real parser.

- Migrations are applied with `applyMigrations`.
- Each test truncates with `RESTART IDENTITY CASCADE`.
- `buildTestApi` builds the Fastify app in-process (requests go through `inject()`). It uses fake
  embedder, connector and generator, a real `Retriever`, and a **pg-boss stub with only `stop()`**.
- `runOneIngestion` drives the real pipeline directly.

So **e2e never exercises enqueue and dequeue.** The queue and worker logic is covered by unit tests
(`packages/ingestion/src/queue.test.ts`, `apps/worker/src/handlers/sync-source.test.ts`).

`FakeEmbedder`'s bag-of-words dense signal mirrors BM25, so weight sweeps under it prove only that
the fusion machinery works. Evaluation is covered in
[`../evaluation/EVALUATION.md`](../evaluation/EVALUATION.md).

## Failure modes

| Failure                             | What happens                                                                                                                                                                                                                                                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connector token expired             | `validate()` or `list()` throws `ConnectorAuthError`. The row is marked `failed` and the job is retried up to 3 times, with backoff from 60 s. Sentry is notified on the last attempt. Rotate the secret and re-trigger.                                                                                        |
| Source rate-limits (429)            | The Graph client and eCFR retry in-process, honouring `Retry-After` within a 5-minute wait budget per job; Google relies on googleapis' own retry. SharePoint and Outlook share one Graph quota. If it still fails, `ConnectorTransientError` triggers a job retry. Each job's page budget limits the exposure. |
| Parser down, or OCR saturated       | That document fails (`ParserError`, or `503` "parser busy") and is recorded for retry on the next sync. The page continues.                                                                                                                                                                                     |
| Embedding quota or 429              | Backoff and pacing inside the provider. A document that still fails is recorded for retry, up to 5 attempts across syncs.                                                                                                                                                                                       |
| Worker crashes mid-page             | The cursor for that page was never saved. After 1800 s pg-boss reclaims the job and retries it. Content-hash idempotency makes re-processed documents no-ops, and the singleton policy stops the retry racing a continuation.                                                                                   |
| Tombstone deletion fails            | `DeletionReconciliationError` fails the page before the cursor advances, so the deletion is retried rather than lost.                                                                                                                                                                                           |
| A safety gate can't reach a verdict | The document is quarantined as `gate-failure:` in `ingest_log`. The sync row is marked `failed` with counts only (never file names), Sentry is notified, and nothing is retried. Fix the gate, then re-run with `mode: "full"`.                                                                                 |
| Two triggers for one source         | The second job queues behind the first (singleton policy) instead of running concurrently.                                                                                                                                                                                                                      |
| Connector never ends its feed       | The job aborts when the cursor doesn't advance, or after 100,000 continuations.                                                                                                                                                                                                                                 |
| Source deleted after enqueue        | The row is marked `failed` with "source not found".                                                                                                                                                                                                                                                             |
| Search index or trigger dropped     | The api, mcp and worker refuse to start.                                                                                                                                                                                                                                                                        |
| Embedding dimension changed         | Startup fails. Re-type the column, rebuild HNSW and re-embed.                                                                                                                                                                                                                                                   |
| Reranker errors                     | The query returns plain RRF order and a warning is logged.                                                                                                                                                                                                                                                      |
| Condensation fails                  | Retrieval uses the original question, with a `ask.condensation_failed` or `ask.condensation_blocked` log marker.                                                                                                                                                                                                |

## Invariants — don't break

These were hard-won and are easy to break by accident. Each is enforced in the place named.

| Invariant                                                                                                          | Where                                                           |
| ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| Scope can't be bypassed: `authz` is required, an empty scope returns before SQL, and caller filters only narrow.   | `Retriever.search`, `hybridSearch`                              |
| The ACL, the withdrawal gate and the label boundary run inside both candidate CTEs.                                | `hybrid-search.ts` `mandatoryPreFilter`                         |
| Only documents the CURRENT label policy serves are returned, to every caller; no policy serves nothing.            | `label-enforcement.ts` `servableDocumentPredicate`              |
| Dense search only compares chunks from the same embedding provider and model.                                      | `hybrid-search.ts` `dense_hits`                                 |
| OR-semantics sparse query with `quote_literal`-wrapped lexemes.                                                    | `hybrid-search.ts` `params`                                     |
| Documents are escaped as untrusted data in the prompt; `modified=` is shape-validated.                             | `packages/rag/src/generation/prompt-context.ts`, `generator.ts` |
| Only cited indices survive, and grouped citation forms are parsed.                                                 | `filterCitationsToAnswer`                                       |
| The question is screened before embedding; context is screened before generation.                                  | `ask.ts` `retrievalQuery`, `screenForGeneration`                |
| The draft label is a typed field set server-side, so no transport can drop it.                                     | `ask.ts` `REVIEW_STATUS`, `ANSWER_DISCLAIMER`                   |
| A missing scanner pack blocks ingestion, every label involved must be allowed, and quarantine writes an audit row. | `pipeline.ts`, `classify-document.ts`                           |
| An unchanged hash skips work, except the "hash matches but no chunks" case.                                        | `pipeline.ts` `ingestOne`                                       |
| `triggerSync` is the only code that creates `ingestion_jobs` rows.                                                 | `packages/services/src/sources.ts`                              |
| One active job per source, a stuck-cursor backstop, and bounded pages per job.                                     | `queue.ts`, `sync-source.ts`                                    |
| Boot fails without the HNSW index, the GIN index or the tsv trigger.                                               | `required-indexes.ts`                                           |
| The audit log stores the question hash, never raw text (unless `AUDIT_LOG_CONTENT=full`).                          | `audit_log`, `packages/core/src/audit-content.ts`               |

## What this system is not

- **Not a chat platform.** It offers search and grounded Q&A. `/ask` accepts bounded client-held
  `history`, used only to rewrite the retrieval query. There are no server-side sessions.
- **Not a general permission system.** Per-document access lists exist only for SharePoint sources
  with `enforcePermissions` (see
  [Per-document access lists](#per-document-access-lists-d-39)); every other connector is scoped
  per source. Permissions are copied and refreshed on a schedule, not checked live in SharePoint at
  query time.
- **Not an agent or generation framework.** `/ask` is single-shot. Query decomposition, multi-hop
  reasoning and tool use belong in the consuming app, built on `/search`.
- **Not a reranking system by default.** Reranking is built and configured off.
- **Not a high-throughput queue.** One job covers up to five pages of one source. The point at which
  pg-boss would be outgrown is recorded in [`DECISIONS.md`](./DECISIONS.md).
