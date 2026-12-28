---
title: Design decisions
status: current
last_verified: 2026-10-21
verified_against: 89ca54a
answers: Why the system is built the way it is — each durable design decision, the alternatives rejected and why, and whether it still holds.
read_when: Before changing a structural choice (queue, vector store, auth, scoping, tenancy, egress, migrations), or when a review flags something that may be deliberate.
supersedes:
  [
    QUEUE-ARCHITECTURE-REVIEW.md (decision),
    DEPLOYMENT-TARGET.md (D1),
    design rationale in archived plans and specs,
  ]
code:
  [
    packages/ingestion/src/queue.ts,
    packages/core/src/internal-scope-auth.ts,
    packages/core/src/egress-policy.ts,
    apps/teams-bot/src/scope.ts,
  ]
---

# Design decisions

This is the log of durable design decisions: what was chosen, why, what was rejected, and whether it still holds.
It records reasons, not mechanism. How each piece works today is in [`ARCHITECTURE.md`](./ARCHITECTURE.md) and
[`RETRIEVAL.md`](./RETRIEVAL.md), and the ground rules are in the root [`AGENTS.md`](../../AGENTS.md). If a choice
below looks wrong, read its entry before changing it: most were made after the obvious alternative failed or was
measured.

## How entries work

- Each entry is `D-<nn>`, numbered once and never reused. Headings are stable anchors.
- **Date** is when the decision was made, from the source document or the commit that shipped it.
- **Status** is one of: `active` (true in the code today); `superseded-by-D-<nn>`; `revisit-when-<trigger>` (active,
  with a named condition that reopens it); `not adopted` (designed or proposed, never built).
- **Source** is the archived plan, spec or review the decision came from. Those are history; where they disagree with
  this file or the code, the code wins.
- Questions not yet decided live in [`../KNOWN-ISSUES.md`](../KNOWN-ISSUES.md), not here.

## Index

| ID                                                                                                            | Decision                                                                                  | Date       | Status                                  |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------- | --------------------------------------- |
| [D-01](#d-01-rag-system-is-the-platform-of-record)                                                            | rag-system is the platform; the earlier backend retired, not ported                       | 2026-06-23 | active                                  |
| [D-02](#d-02-single-vm-and-docker-compose-for-tenant-1)                                                       | Single VM + docker-compose for tenant #1 (D1)                                             | 2026-06-14 | superseded-by-D-03                      |
| [D-03](#d-03-a-managed-paas-is-the-deployment-target)                                                         | A managed PaaS is the deployment target                                                   | 2026-06-21 | superseded                              |
| [D-04](#d-04-host-the-web-app-on-the-same-paas-not-vercel)                                                    | Host the web app on the same PaaS, not Vercel                                             | 2026-06-21 | superseded                              |
| [D-05](#d-05-one-isolated-deployment-per-tenant)                                                              | One isolated deployment per tenant; no `tenant_id`; no forks (D5)                         | 2026-06-14 | active                                  |
| [D-06](#d-06-postgres-and-pgvector-for-everything)                                                            | Postgres + pgvector for vectors, data and queue                                           | 2026-05-29 | revisit-when-vectors-reach-millions     |
| [D-07](#d-07-pg-boss-is-the-job-queue)                                                                        | pg-boss is the job queue                                                                  | 2026-06-19 | revisit-when-an-outgrow-trigger-fires   |
| [D-08](#d-08-serialize-syncs-with-the-singleton-queue-policy)                                                 | Serialize syncs with the `singleton` queue policy                                         | 2026-06-20 | active                                  |
| [D-09](#d-09-parse-documents-in-a-python-sidecar)                                                             | Parse documents in a Python sidecar                                                       | 2026-05-29 | active                                  |
| [D-10](#d-10-fuse-dense-and-sparse-results-with-rrf)                                                          | Fuse dense and sparse results with RRF                                                    | 2026-05-26 | active                                  |
| [D-11](#d-11-mandatory-filters-run-inside-the-candidate-ctes)                                                 | Mandatory filters run inside the candidate CTEs                                           | 2026-10-03 | active                                  |
| [D-12](#d-12-structure-aware-chunking)                                                                        | Structure-aware chunking: heading path, table chunker                                     | 2026-05-26 | active                                  |
| [D-13](#d-13-content-hash-short-circuit)                                                                      | Content-hash short-circuit on re-ingest                                                   | 2026-05-26 | active                                  |
| [D-14](#d-14-embeddings-are-immutable-per-model)                                                              | Embeddings are immutable per provider and model                                           | 2026-05-29 | active                                  |
| [D-15](#d-15-drizzle-migrations-are-hand-checked-and-when-gated)                                              | Drizzle migrations: bootstrap outside the journal, `when` gating                          | 2026-05-26 | active                                  |
| [D-16](#d-16-originals-in-object-storage-and-404-not-403)                                                     | Originals in object storage; out-of-scope download is 404                                 | 2026-06-26 | active                                  |
| [D-17](#d-17-prefer-deletion-over-abstraction)                                                                | `@rag/runtime` outside core; prefer deletion over abstraction                             | 2026-06-08 | active                                  |
| [D-18](#d-18-the-generator-interface-lives-in-core)                                                           | The `Generator` interface lives in `@rag/core`                                            | 2026-06-23 | active                                  |
| [D-19](#d-19-constant-time-bearer-token-comparison)                                                           | Constant-time bearer comparison (SHA-256 + `timingSafeEqual`)                             | 2026-05-26 | active                                  |
| [D-20](#d-20-bff-mints-a-scope-assertion-jwt)                                                                 | The BFF mints a short-lived scope-assertion JWT                                           | 2026-07-06 | active                                  |
| [D-21](#d-21-scope-secret-handling)                                                                           | Scope secrets: 64+ chars, sign one, verify many, JSON-or-CSV                              | 2026-07-06 | active                                  |
| [D-22](#d-22-identity-is-the-aad-oid-and-admin-is-a-group)                                                    | Identity is the AAD `oid`; admin is an AAD group                                          | 2026-07-06 | active                                  |
| [D-23](#d-23-browser-talks-only-to-the-bff)                                                                   | The browser talks only to the BFF                                                         | 2026-06-16 | active                                  |
| [D-24](#d-24-teams-bot-is-a-bff-with-channel-intersection-scope)                                              | Teams bot is a BFF; channel scope is the member intersection                              | 2026-07-16 | active                                  |
| [D-25](#d-25-direct-grants-get-their-own-table)                                                               | Direct grants get their own table, not a NULL sentinel                                    | 2026-07-10 | active                                  |
| [D-26](#d-26-audit-stores-the-raw-oid-and-a-question-hash)                                                    | Audit stores the raw `oid` and only a question hash                                       | 2026-07-08 | active                                  |
| [D-27](#d-27-conversation-memory-b0)                                                                          | Conversation memory B0: client-held history, retrieval-only                               | 2026-08-01 | revisit-when-question-retention-decided |
| [D-28](#d-28-chat-sessions-are-ephemeral-in-the-browser)                                                      | Chat sessions are ephemeral in the browser                                                | 2026-06-16 | active                                  |
| [D-29](#d-29-reranker-built-but-off)                                                                          | Reranker built but off by default                                                         | 2026-06-26 | revisit-when-vendor-dpa-and-gain-shown  |
| [D-30](#d-30-uploads-are-validated-at-the-bff-and-the-api)                                                    | Uploads are validated at both the BFF and the API                                         | 2026-06-16 | active                                  |
| [D-31](#d-31-dates-are-evidence-not-a-verdict)                                                                | Dates in the prompt are evidence, not a verdict                                           | 2026-08-03 | active                                  |
| [D-32](#d-32-core-enforces-packs-supply-policy)                                                               | Core enforces; packs supply policy; no dynamic loading or npm                             | 2026-08-03 | active                                  |
| [D-33](#d-33-egress-hardening-rules)                                                                          | Egress hardening rules learned from local generation                                      | 2026-08-03 | active                                  |
| [D-34](#d-34-never-auto-relax-the-sensitive-data-gate-for-local-endpoints)                                    | Never auto-relax the sensitive-data gate for "local" endpoints                            | 2026-08-03 | active                                  |
| [D-35](#d-35-content-safety-layering)                                                                         | Content-safety layering (pointer)                                                         | 2026-08-03 | active                                  |
| [D-36](#d-36-approaches-deliberately-not-adopted)                                                             | Approaches deliberately not adopted                                                       | various    | not adopted                             |
| [D-38](#d-38-azure-reference-deployment-container-apps-flexible-server-terraform-private-endpoints)           | Azure reference deployment: Container Apps, Flexible Server, Terraform, private endpoints | 2026-12-18 | active                                  |
| [D-39](#d-39-per-document-access-lists-with-a-fail-closed-acl-mode)                                           | Per-document access lists with a fail-closed ACL mode                                     | 2026-12-23 | revisit-when-the-B0-spike-runs          |
| [D-40](#d-40-cloud-profile-one-endpoint-table-for-azure-public-azure-government-and-the-microsoft-365-clouds) | Cloud profile: one endpoint table for Azure public, Azure Government and Microsoft 365    | 2026-12-23 | active                                  |
| [D-41](#d-41-entra-token-authentication-to-postgresql)                                                        | Entra token authentication to PostgreSQL                                                  | 2026-12-23 | active                                  |
| [D-42](#d-42-teams-bot-on-the-microsoft-365-agents-sdk-with-federated-credentials)                            | Teams bot on the Microsoft 365 Agents SDK with federated credentials                      | 2026-12-23 | active                                  |
| [D-43](#d-43-ci-runs-inside-the-vnet-on-a-container-apps-job)                                                 | CI runs inside the VNet on a Container Apps job                                           | 2026-12-23 | active                                  |
| [D-44](#d-44-images-are-built-by-acr-tasks-on-an-agent-pool-in-the-vnet)                                      | Images are built by ACR Tasks on an agent pool in the VNet                                | 2026-12-23 | active                                  |
| [D-45](#d-45-graphrag-engine-hosted-through-raggraph-superseding-the-graph-rag-rejection-in-d-36)             | GraphRAG engine hosted through `@rag/graph`; supersedes the Graph RAG row of D-36         | 2026-12-28 | active                                  |

## Platform

### D-01: rag-system is the platform of record

- **Date:** 2026-06-23.
- **Decision:** Build on `rag-system`. A standalone knowledge-base UI mock is deprecated; its shell became
  `apps/web`. The earlier backend (Express, Mongo, Vespa) is retired and **not to be ported**; its session-CRUD and
  S3-presign route shapes are reference only.
- **Why:** rag-system returns grounded, cited answers; the other stack's RAG pipeline was dead code with no call
  sites. The weighted comparison scored 6.9 against 2.0.
- **Rejected:** merging the backends (nothing worth merging); continuing the standalone UI (drift).
- **Consequences:** the memo's premise that the SharePoint corpus held no client data was later falsified. That
  changed compliance posture, not this choice.
- **Status:** active. **Source:** `archive/plans/PLAN-LIVE-DEPLOY-AND-CHAT-UI.md` (do-not-port note).

### D-02: Single VM and docker-compose for tenant 1

- **Date:** 2026-06-14 (decision D1).
- **Decision:** One cloud VM running `docker/compose.prod.yml`, with the Postgres volume on an encrypted disk.
- **Why:** low ops burden, full control of the encrypted volume and pgvector image, one data-residency story, and
  the compose file doubled as the per-tenant provisioning unit.
- **Consequences:** `docker/compose.prod.yml` remains a working self-host option, and the VM reasoning (encrypted
  volume; move to namespace-per-tenant Kubernetes only when N compose hosts become unwieldy) still applies to it.
- **Status:** superseded-by-D-03. **Source:** `archive/history/DEPLOYMENT-TARGET.md`; `archive/plans/PLAN-LAUNCH-READINESS.md`.

### D-03: A managed PaaS is the deployment target

- **Date:** by 2026-06-21 (PaaS-hosted services ran the first SharePoint sync).
- **Decision:** Every app deploys to a managed PaaS from its own platform config; `rag-worker`'s pre-deploy command is the
  single migration owner.
- **Why:** managed hosting with a private network between services, for no more ops effort than one VM.
- **Rejected:** D-02's single VM; managed Postgres (production runs the `postgres-ssl` image for the reasons in the
  root `AGENTS.md`).
- **Status:** superseded. The managed-Postgres rejection is reversed for Azure by D-38. The deployment target is otherwise each operator's choice; the repo ships a Dockerfile per
  app and `docker/compose.prod.yml`, and no platform config. The migration-ownership rule survives: see
  [`packages/db/AGENTS.md`](../../packages/db/AGENTS.md).

### D-04: Host the web app on the same PaaS, not Vercel

- **Date:** 2026-06-21; deploy config shipped 2026-07-12 (`e285d89`).
- **Decision:** `apps/web` runs as the PaaS service `rag-web`.
- **Why:** one platform and bill, and the BFF reaches `rag-api` over the private network
  (`http://rag-api.internal:8080`).
- **Rejected:** Vercel: the best Next.js experience, but a second vendor and a BFF that needs `rag-api` public.
- **Consequences:** `rag-api` still has a public domain for other callers; the BFF just doesn't depend on it.
- **Status:** superseded with D-03; where `apps/web` runs is each operator's choice.

### D-05: One isolated deployment per tenant

- **Date:** 2026-06-14 (decision D5); restated 2026-07-17.
- **Decision:** Each tenant gets its own deployment: Postgres and volume, connector credentials, secrets, and hosting
  project or environment. No shared database with a `tenant_id` column, and no fork per customer. Tenants differ by
  env file and data; a security fix reaches every tenant by redeploy.
- **Why:** isolation is the compliance story. Tenant A can't reach tenant B because it is a different database, not
  because a filter ran. Forks would turn every security fix into N merges.
- **Rejected:** commingled multi-tenant tables; a hosted multi-tenant control plane; a fork per customer (a hard fork
  is only for a deployment that will never re-sync).
- **Consequences:** the 2026-07-17 provisioning script (`scripts/provision-tenant.sh`), `tenants/` directory and code
  plugin registry were never built; data-first packs ([D-32](#d-32-core-enforces-packs-supply-policy)) replaced the
  registry. Per-source connector credentials, the multi-tenant prerequisite, are not built either.
- **Status:** active for isolation and no-fork; not adopted for the provisioning script and plugin registry.
  **Source:** `archive/plans/PLAN-LAUNCH-READINESS.md`.

## Storage, queue and retrieval

### D-06: Postgres and pgvector for everything

- **Date:** 2026-05-29 (initial commit).
- **Decision:** Embeddings, documents, sources, ingestion history and the job queue share one Postgres with pgvector
  HNSW.
- **Why:** one database gives uniform backups, point-in-time recovery and access control; metadata filters are plain
  SQL; HNSW is competitive with dedicated stores up to several million vectors.
- **Rejected:** a dedicated vector store (Pinecone, Weaviate, Qdrant, Milvus): a second stateful system and filter
  language.
- **Status:** revisit-when-vectors-reach-millions; even then IVFFlat or a read replica comes before a new store.
  **Source:** archived `ARCHITECTURE.md` "Why these specific choices" (git `6d5b458^`).

### D-07: pg-boss is the job queue

- **Date:** chosen 2026-05-29; reaffirmed by the queue review on 2026-06-19.
- **Decision:** Keep pg-boss in the same Postgres. Changing queue library needs its own decision with an outgrow
  trigger met.
- **Why:** job rate is tiny (one job covers a few pages of one source), so pg-boss's ceiling is orders of magnitude
  above need. It adds no infrastructure. Enqueue shares a database with the app's own records, so there is no
  dual-write "committed one, lost the other" hazard. Singleton keys, retries with backoff, expiry, archival,
  graceful drain and row-locked dispatch are built in.
- **Outgrow triggers:** per-document or per-page fan-out at thousands of jobs per second; a need for sub-second
  pickup; Postgres becoming the contention point.
- **Consequences:** the review's real finding, coarse whole-sync jobs, was fixed with per-page continuation, not a new
  queue. Keep `singletonKey`, and keep `triggerSync` the only writer of `ingestion_jobs` rows. There is no
  dead-letter queue ([`../KNOWN-ISSUES.md`](../KNOWN-ISSUES.md)).
- **Status:** revisit-when-an-outgrow-trigger-fires. **Source:** `archive/reviews/QUEUE-ARCHITECTURE-REVIEW.md`.

Rejected alternatives for D-07:

| Option                     | Why not                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------- |
| BullMQ (Redis)             | A second stateful service and a dual-write hazard; overkill at this job rate          |
| Graphile Worker            | A real peer with lower latency, but pg-boss's feature set is richer and already wired |
| Temporal                   | Best fit for long resumable workflows, but heavy to operate                           |
| SQS / Cloud Tasks / PubSub | Loses transactional enqueue; doesn't fit a persistent worker on a PaaS                |

### D-08: Serialize syncs with the singleton queue policy

- **Date:** spike 2026-06-19 to 2026-06-20; shipped 2026-06-26 (`f57366c`).
- **Decision:** `createQueue` applies `policy: "singleton"` to `rag.sync_source` with `boss.updateQueue` on every boot
  (`packages/ingestion/src/queue.ts`).
- **Why:** under the default `standard` policy a `singletonKey` deduplicates nothing; pg-boss gates its uniqueness
  indexes on policy. `singleton` allows one active job per key and queues the rest, so a per-page continuation can
  queue behind its own job while two jobs never race on `sources.cursor`.
- **Rejected:** dropping and recreating the queue (`updateQueue` is idempotent and reversible); `boss.insert` for the
  continuation (no singleton support); `singletonNextSlot` (changes timing).
- **Consequences:** a duplicate external trigger now queues instead of returning 409. Whether to restore a hard
  reject with a `running`-row guard is undecided ([`../KNOWN-ISSUES.md`](../KNOWN-ISSUES.md)).
- **Status:** active. **Source:** `archive/plans/PLAN-PER-PAGE-REENQUEUE.md`.

### D-09: Parse documents in a Python sidecar

- **Date:** 2026-05-29.
- **Decision:** All format conversion runs in `services/parser-py`, a separate container, and Python stays there.
- **Why:** the long tail (legacy `.doc`, scanned PDFs, complex spreadsheets) is materially better served in Python,
  and heavy native dependencies (LibreOffice, Tesseract, Poppler) stay out of the TypeScript images.
- **Rejected:** TypeScript parsers (`pdf-parse`, `mammoth`): weaker on the long tail.
- **Consequences:** the wire format is camelCase via pydantic aliases to match the consumer; TS types are generated
  from the parser's OpenAPI schema (`pnpm gen:parser-types`), and parser output isn't re-validated at runtime.
- **Status:** active. **Source:** archived `ARCHITECTURE.md` (git `6d5b458^`); `archive/history/SESSION-2026-05-26.md`.

### D-10: Fuse dense and sparse results with RRF

- **Date:** 2026-05-26.
- **Decision:** Reciprocal Rank Fusion, `k = 60`, weighted 0.7 dense and 0.3 sparse by default and overridable per
  query.
- **Why:** dense search misses identifiers and sparse misses paraphrases. RRF fuses by rank, so the scale mismatch
  between cosine similarity and unbounded `ts_rank_cd` doesn't matter.
- **Rejected:** score-level fusion (needs a normalization the arms don't share). For the sparse arm,
  `plainto_tsquery` and `websearch_to_tsquery` were rejected because both AND every term, which left the arm dead on a
  third of real questions; it uses an OR `tsquery`.
- **Status:** active ([mechanism](./RETRIEVAL.md#hybrid-search)). **Source:** `archive/history/SESSION-2026-05-26.md`;
  `archive/reviews/PROTOTYPE-READINESS-REVIEW-2026-08-01.md` (H-1).

### D-11: Mandatory filters run inside the candidate CTEs

- **Date:** 2026-10-03 (`e834dd0`).
- **Decision:** The ACL and the withdrawal gate run inside both candidate CTEs, before `LIMIT pool`, and again in the
  final `SELECT`.
- **Why:** as post-filters, unreadable or withdrawn chunks still took candidate slots and pushed servable chunks out
  of the pool, giving a silently short result list. The adaptive retry hid this for scoped users but not for an admin
  query with no caller filter.
- **Rejected:** the 2026-05-26 design of filtering only in the outer `SELECT`, chosen so HNSW could serve the dense
  arm unfiltered.
- **Consequences:** the planner may sequential-scan the filtered dense arm, which is faster at today's corpus size.
  `hnsw.iterative_scan` waits on the production pgvector version (UNVERIFIED; see
  [`RETRIEVAL.md`](./RETRIEVAL.md#filter-placement)).
- **Status:** active. **Source:** commit `e834dd0`; `archive/history/SESSION-2026-05-26.md`.

### D-12: Structure-aware chunking

- **Date:** 2026-05-26.
- **Decision:** Markdown splits by heading hierarchy, keeps code blocks whole and prefixes each chunk with its
  heading path. Spreadsheets skip the markdown chunker and go to `TableChunker`, which repeats the header in every
  chunk, never splits a row and overlaps 2 rows (`apps/worker/src/deps.ts` `rowOverlap: 2`).
- **Why:** vectors score chunks in isolation, and the heading path restores the context the split removed. A
  recursive splitter slices tables and fences. A spreadsheet's markdown is its rendered tables, so both chunkers
  would duplicate chunks; the row overlap keeps a totals row next to the rows it sums.
- **Rejected:** a naive recursive splitter; text-to-SQL routing for tabular sheets (deferred until a workload needs
  it).
- **Status:** active ([mechanism](./RETRIEVAL.md#chunking)). **Source:** `archive/history/SESSION-2026-05-26.md`.

### D-13: Content-hash short-circuit

- **Date:** 2026-05-26.
- **Decision:** `ingestOne` (`packages/ingestion/src/pipeline.ts`) skips parse, chunk and embed when a document's
  content hash is unchanged. A matching hash with no chunks is treated as changed, so a half-ingested document heals.
- **Why:** most of a re-sync is unchanged files, and retries become nearly free.
- **Status:** active. **Source:** `archive/history/SESSION-2026-05-26.md`.

### D-14: Embeddings are immutable per model

- **Date:** 2026-05-29.
- **Decision:** Each chunk records `embedding_provider` and `embedding_model`; dense search compares only chunks from
  the active embedder. Changing model means re-embedding.
- **Why:** vectors from different models aren't comparable, and mixing them degrades ranking silently.
- **Status:** active ([procedure](./RETRIEVAL.md#changing-the-model)). **Source:** root `AGENTS.md`;
  `packages/db/src/schema.ts`.

### D-15: Drizzle migrations are hand-checked and when-gated

- **Date:** 2026-05-26 (bootstrap outside the journal); guard test 2026-07-08 (`df6541d`).
- **Decision:**
  - `0000_init.sql` is idempotent and applied outside Drizzle's journal.
  - A migration is hand-authored whenever `drizzle-kit`'s diff would touch objects it can't see; `0002` was, to keep
    the HNSW and GIN indexes and the tsvector trigger.
  - Journal `when` values must strictly increase, enforced by `packages/db/src/migration-guard.test.ts`.
  - UUID keys use `uuid_generate_v4()` from `uuid-ossp`.
- **Why:** Drizzle's breakpoint parser can't split `DO $$` blocks and triggers. Drizzle runs an entry only if its
  `when` exceeds the `MAX(created_at)` already applied, so a lower `when` (usually from a merge resolution) is skipped
  silently and forever; this has happened here. `pgcrypto` isn't installed, and `gen_random_uuid()` would drift from
  the schema defaults.
- **Rejected:** generating every migration with `drizzle-kit generate` (it emits `DROP INDEX` for the search
  indexes); relying on review to catch `when` order.
- **Consequences:** migrations are forward-only, and concurrent branches agree migration numbers up front. A
  hand-applied migration must also write its tracking row
  ([procedure](../operations/BACKUP-AND-RECOVERY.md#applying-a-drizzle-migration-by-hand)).
- **Status:** active ([mechanism](./ARCHITECTURE.md#two-phase-migrations)). **Source:**
  `archive/plans/PLAN-POST-MERGE-FOLLOWUPS.md`; `archive/plans/PLAN-PILOT-READINESS-AUTOMATABLE.md`; the `0002` header.

### D-16: Originals in object storage and 404 not 403

- **Date:** 2026-06-26 (`f57366c`).
- **Decision:** Original bytes go to object storage behind the `ObjectStore` contract (`packages/core/src/interfaces.ts`), never a
  Postgres `bytea` column. A download that is out of scope, missing or not stored returns 404, as `getDocumentById`
  does.
- **Why:** large blobs stay out of the primary database. A 403 would confirm that a document the caller can't see
  exists.
- **Rejected:** `bytea` storage; 403 for out-of-scope.
- **Consequences:** a deployment without a bucket still runs; downloads just 404.
- **Status:** active. The store was S3-compatible only when this was decided; `createObjectStore`
  (`packages/rag/src/storage/factory.ts`) now also builds `azure-blob` (settings in `env.example`). **Source:**
  `archive/plans/PLAN-SHAREPOINT-READINESS.md`.

### D-45: GraphRAG engine hosted through `@rag/graph`, superseding the Graph RAG rejection in D-36

- **Date:** 2026-12-28.
- **Decision:** a generic GraphRAG engine (`@graphrag/engine`, repo `graphrag`) holds the graph model, node keys,
  document-graph validation and a `GraphStore` interface, and knows nothing about databases, labels or ACLs.
  generic-rag hosts it (approach C1): the graph lives in plain Postgres tables in generic-rag's own database
  (`graph_nodes`, `graph_edges`, `graph_evidence`, `graph_build_state`, migration 0034), is written by the worker, and
  is served by its own services and MCP server. `@rag/graph` adapts `@rag/db` to the engine's `GraphStore`, with the
  engine vendored as a packed tarball under `packages/graph/vendor/`. Nodes and edges are shared across documents and
  carry no permissions: visibility is computed at query time from the documents behind each piece of evidence,
  through the same four filters hybrid search applies to chunks (lifecycle, enforced sources, the label boundary and
  the per-document ACL) plus the caller's own source pick, which only narrows. A node is visible through readable
  evidence, an edge through its own readable evidence and both endpoints, and only readable citations are returned
  (`packages/db/src/graph-visibility.ts`, the only place graph reads get permission logic).
- **Why:** multi-hop and cross-document questions (which service calls which, what a regulation section references,
  what depends on a package) that chunk retrieval answers poorly, for coding agents across many repos as well as for
  SharePoint and eCFR users. Hosting the engine inside generic-rag means label tightening, quarantine, purges and ACL
  changes reach the graph on the next read with no second copy of the permission logic.
- **Rejected:** (A) a standalone GraphRAG system with its own ingestion, database and API, which duplicates the
  connectors, parsing and the whole compliance stack; (B) building everything inside generic-rag, which leaves
  nothing reusable outside it; (C2) the engine as a separate service with its own database, which would never see a
  label tightening or a quarantine unless all of that logic were duplicated and kept in step; Apache AGE, which needs
  a new extension approval in every government boundary and whose Cypher queries can't reuse the SQL permission
  filter; Neo4j, a second datastore to accredit and secure that sits outside the permission filter.
- **Consequences:** agents get graph tools through MCP. Users get graph context in `ask` only where an admin turns on
  the per-knowledge-base switch, off by default (Plan 2), through `askQuestion`'s existing generation path. Graph
  reads follow knowledge bases through the caller's scope and source pick. Graph reads cost more than a chunk lookup:
  one query per hop (at most three), each checking evidence visibility; at 1M evidence rows every read uses indexes,
  with hub neighborhoods around 45 ms p50 locally (not yet measured at the expected tens of millions). Changing an
  exported engine type is a breaking change for `@rag/graph`: bump the engine version and refresh the vendored tarball
  in the same change. The tarball stays until an air-gapped package registry is chosen.
- **Status:** active. **Source:** `graphrag` repo, `docs/superpowers/specs/2026-12-28-graphrag-design.md` §5 and §15;
  `packages/db/src/graph-*.ts`, `packages/graph/`.

## Code structure

### D-17: Prefer deletion over abstraction

- **Date:** 2026-06-08 (`c9279ce`).
- **Decision:** The composition root `buildCoreDeps` lives in its own `@rag/runtime` package, not `@rag/core`.
  Duplicated logic gets one owner, not a framework: no `BaseConnector` class, no DI container or service registry, no
  `withGeneration` flag or options bags. Connectors share two small utilities. MCP HTTP keeps its Origin allowlist and
  zero-token refusal although the token check is shared. A connector's `done` means the feed is exhausted, not that a
  page was empty.
- **Why:** `@rag/core` is the dependency-free contracts package; a factory there would import db, rag and ingestion
  and form a cycle. Abstractions for imagined variation had produced the duplicated paths being removed. The MCP
  extras defend against browser DNS-rebinding, which the API doesn't face.
- **Status:** active. **Source:** `archive/plans/PLAN-FIVE-SYSTEMS.md`.

### D-18: The Generator interface lives in core

- **Date:** 2026-06-23 (option D-1a); shipped 2026-06-26.
- **Decision:** `Generator` and `GenerationResult` are declared in `packages/core/src/interfaces.ts` beside the other
  provider interfaces and re-exported from `@rag/rag`.
- **Why:** `@rag/test-fixtures`' `FakeGenerator` needs the type, and `@rag/rag`'s tests depend on the fixtures, so
  importing it from `@rag/rag` would be a declared dependency cycle.
- **Rejected:** leaving `FakeGenerator` out of the shared fixtures (D-1b).
- **Status:** active. **Source:** `archive/plans/2026-06-23-test-fixtures-package.md`.

### D-19: Constant-time bearer token comparison

- **Date:** 2026-05-26.
- **Decision:** Static bearer tokens are compared as SHA-256 digests with `timingSafeEqual`, checking every candidate
  even after a match (`packages/core/src/auth.ts`).
- **Why:** `Set.has` leaks through timing; hashing first equalizes lengths so neither length nor content leaks.
- **Status:** active. **Source:** `archive/history/SESSION-2026-05-26.md`.

## Authentication and scope

### D-20: BFF mints a scope-assertion JWT

- **Date:** 2026-07-06 (design); shipped 2026-07-07 (`e8aba14`).
- **Decision:** The web BFF signs the user in with Entra, resolves their source grants from Postgres, and sends the
  API an HS256 JWT with a 60-second expiry asserting `allowedSourceIds`. The API verifies it with
  `InternalScopeAuthProvider` (`packages/core/src/internal-scope-auth.ts`) inside the composite provider.
- **Why:** it reuses the per-user grant tables and the pluggable `AuthProvider` pattern, and any surface that can
  identify its user can mint the same token ([D-24](#d-24-teams-bot-is-a-bff-with-channel-intersection-scope)). A
  60-second token needs no revocation list: a revoked grant stops on the next request.
- **Rejected:** forwarding the user's Entra token and mapping AAD groups with `OIDC_SCOPE_MAP` (one AAD group per
  customer, and it ignores the database grants); an HMAC-signed scope header (same idea, bespoke protocol);
  the earlier third-party session provider plus a static service token (removed).
- **Consequences:** `algorithms: ["HS256"]` is passed explicitly to block `alg: none` and algorithm swaps. A failed
  grant lookup fails closed, and an empty list becomes deny-all. `WEB_AUTH_MODE=static-fallback` is a temporary
  break-glass only.
- **Status:** active ([web wiring](../../apps/web/AGENTS.md)). **Source:** `archive/specs/2026-07-06-web-app-auth-design.md`.

### D-21: Scope secret handling

- **Date:** 2026-07-06; JSON-array form 2026-07-08 (`1e884db`).
- **Decision:** Scope secrets must be at least 64 characters (32 random bytes as hex), checked when signing
  (`signInternalScopeToken`) and when the API loads config. The BFF signs with one secret (`INTERNAL_SCOPE_JWT_SECRET`);
  the API verifies against a list (`INTERNAL_SCOPE_JWT_SECRETS`). Multi-value secrets parse as a JSON array, or as
  comma-separated values when the value doesn't start with `[` (`packages/core/src/config.ts` `parseMultiValueSecret`).
- **Why:** this secret has the largest blast radius in the system: a leak forges a token for every source. One signer
  and many verifiers gives zero-downtime rotation (add, deploy, wait out the 60-second tokens, remove). JSON covers
  values containing a comma; CSV keeps deployed values working.
- **Rejected:** changing the delimiter, which would break deployed values.
- **Consequences:** the design also requires a real secret manager and an alert on a sustained rise in verification
  failures. UNVERIFIED: whether either exists in production; settle by checking the platform's variables and Sentry alert
  rules.
- **Status:** active. **Source:** `archive/specs/2026-07-06-web-app-auth-design.md`; `archive/plans/PLAN-POST-MERGE-FOLLOWUPS.md`.

### D-22: Identity is the AAD oid and admin is a group

- **Date:** 2026-07-06.
- **Decision:** The identity key is the AAD `oid`, and sign-in fails without it (`apps/web/src/lib/auth.ts`). Admin
  means membership of the `RAG-Admins` group (`RAG_ADMINS_GROUP_ID`); under Entra groups overage, membership is checked
  with Graph `checkMemberGroups` (`apps/web/src/lib/admin-check.ts`). Sign-in uses its own delegated-permission app
  registration, separate from the connectors' application-permission app.
- **Why:** `oid` is immutable while `upn` changes with email. AAD groups already govern the connectors, so there is
  no roles table to drift. Under overage the `groups` claim is absent, and reading that as "not admin" would be wrong.
  Delegated sign-in and app-only Graph access are different flows, and a client secret carries every permission on its
  app.
- **Rejected:** an `is_admin` column or roles table; keying on `upn`; reusing the connectors' app.
- **Status:** active. **Source:** `archive/specs/2026-07-06-web-app-auth-design.md`.

### D-23: Browser talks only to the BFF

- **Date:** 2026-06-16.
- **Decision:** No API credential reaches the browser; Next.js server routes call the API. The middleware exempts
  `/api/auth` and its children by exact-or-child path match only.
- **Why:** a token in the browser can be lifted by anyone. A plain `startsWith("/api/auth")` would also exempt paths
  like `/api/authz`.
- **Rejected:** browser-to-API calls with CORS (`API_ALLOWED_ORIGINS` was never added and isn't needed).
- **Consequences:** the middleware is tested by calling it directly with an encoded session cookie
  (`apps/web/src/middleware.test.ts`).
- **Status:** active. **Source:** `archive/plans/PLAN-CHAT-FRONTEND.md`; `archive/plans/PLAN-POST-MERGE-FOLLOWUPS.md`.

### D-24: Teams bot is a BFF with channel-intersection scope

- **Date:** 2026-07-16 (design and scope code, `38c0826`).
- **Decision:** The Teams bot gets the asker's `oid` from Teams SSO and mints the same scope token as the web BFF. A
  direct message uses the asker's grants. A channel uses the intersection of every member's grants, limited to
  sources whose declared sensitivity label the current policy allows (was: minus `client_confidential` sources, until migration 0026), in one query (`packages/db/src/queries.ts` `resolveSharedSourceIdsForUsers`,
  `apps/teams-bot/src/scope.ts` `mintScope`).
- **Why:** every member sees a channel answer, so it may only draw on sources every member can read; the intersection
  is leak-free by construction. A guest or member without an `oid` shrinks it toward empty, the safe direction. The
  label exclusion holds even if such a source were granted to everyone, and every served document is label-checked again at query time. Reusing the single-user grant
  logic keeps DM and channel scope from diverging.
- **Rejected:** the on-behalf-of flow, with the API accepting Entra tokens: a second enforcement path for the
  confidentiality boundary, and an API auth change.
- **Consequences:** the token's `sub` is still the asker, so the audit row names who asked; the bot sends
  `X-RAG-Channel: teams`. The isolation test is mandatory. Deployment state is in
  [`../launch/LAUNCH-STATUS.md`](../launch/LAUNCH-STATUS.md).
- **Status:** active. **Source:** `archive/specs/2026-07-16-teams-bot-design.md`.

### D-25: Direct grants get their own table

- **Date:** 2026-07-10 (`c481929`).
- **Decision:** Per-user, per-source grants live in `staff_source_assignments` beside the client-routed grants and are
  combined with `UNION`, guarded by a negative isolation test.
- **Why:** the alternative needed a NULL-matching join branch that would grant every "direct" user every "direct"
  source.
- **Rejected:** a nullable `clientId` sentinel on the existing assignment table.
- **Status:** active. **Source:** `archive/plans/PLAN-PILOT-READINESS-AUTOMATABLE.md`.

### D-26: Audit stores the raw oid and a question hash

- **Date:** 2026-07-08 (`b287399`).
- **Decision:** `audit_log.principal_subject` holds the raw AAD `oid`. The question is stored only as `question_hash`
  unless `AUDIT_LOG_CONTENT=full` is set deliberately.
- **Why:** requirement CR-10 expects a plain per-user identity in retrieval logs for anomaly detection
  ([`../compliance/REQUIREMENTS.md`](../compliance/REQUIREMENTS.md)). Question text can carry client data, and
  retaining it is a separate privacy decision.
- **Rejected:** hashing or salting the subject.
- **Status:** active. **Source:** `archive/plans/PLAN-POST-MERGE-FOLLOWUPS.md`.

## Answers

### D-27: Conversation memory B0

- **Date:** decided 2026-08-01; shipped 2026-09-16 (`631c5c5`).
- **Decision:** Clients send bounded, client-held `history` with `/ask`. A small model call condenses a follow-up
  into a standalone question used **for retrieval only**; the generator still gets the original question. A
  server-side session store is the eventual destination and isn't built.
- **Why:** a server store creates a transcript retention surface the system has never had, while even retaining
  question text is undecided. Ephemeral history gets the usability win without forcing that decision. History in the
  generation prompt would invite answers from the conversation instead of the documents.
- **Seam rules:** `@rag/services` receives resolved history and doesn't know its origin, so a future store changes
  only the route. The turn window is the condenser's policy (`packages/rag/src/retrieval/contextualize.ts`,
  `maxTurns` default 6); client caps (`MAX_HISTORY_TURNS` = 12) are DoS bounds. No `sessionId` field until something
  honours it.
- **Rejected:** history in the prompt; a server store now. The consulting workspace's "r1" rule-out of query rewriting doesn't
  apply: it covers single-turn vocabulary rewriting, not conversational condensation.
- **Consequences:** the question and the rewrite are both sensitive-data screened, and a blocked rewrite falls back to the
  original question (`packages/services/src/ask.ts` `retrievalQuery`).
- **Status:** revisit-when-question-retention-decided. **Source:** `archive/plans/superpowers/2026-08-01-reranking-and-conversation-memory.md`.

### D-28: Chat sessions are ephemeral in the browser

- **Date:** 2026-06-16.
- **Decision:** Chat sessions live in React state only, with no tables, persistence endpoints or `localStorage`
  (`apps/web/src/hooks/use-chat-sessions.tsx`). A reload clears them.
- **Why:** no transcript is stored anywhere, which keeps the retention question closed.
- **Consequences:** revised, not replaced, by [D-27](#d-27-conversation-memory-b0): the in-memory session now feeds
  bounded history to `/ask`.
- **Status:** active. **Source:** `archive/plans/PLAN-CHAT-FRONTEND.md`.

### D-29: Reranker built but off

- **Date:** built 2026-06-26; egress and wire-contract fixes 2026-08.
- **Decision:** `RERANK_PROVIDER` defaults to `none`. A hosted reranker is checked against the egress allow-list,
  refuses redirects, and is refused outright under `COMPLIANCE_MODE=strict` (`packages/rag/src/retrieval/reranker.ts`).
- **Why:** it sends chunk text to a third party, which needs a vendor and DPA decision first, and its gain hasn't been
  measured on the gold set.
- **Consequences:** `pnpm eval` on the starter corpus stays flat with reranking on; that reflects the corpus, not the
  reranker.
- **Status:** revisit-when-vendor-dpa-and-gain-shown ([`../KNOWN-ISSUES.md`](../KNOWN-ISSUES.md)). **Source:**
  `archive/plans/superpowers/2026-08-01-reranking-and-conversation-memory.md`.

### D-30: Uploads are validated at the BFF and the API

- **Date:** 2026-06-16 (design); shipped 2026-06-26.
- **Decision:** The BFF (`apps/web/src/app/api/upload/route.ts`) and the API (`apps/api/src/routes/sources.ts`
  `ALLOWED_UPLOAD_MIME`) each check the upload. An unfinished upload feature hides its modal rather than showing a dead
  button.
- **Why:** the API has callers besides the BFF, and the client's declared MIME type can't be trusted on its own.
- **Status:** active. **Source:** `archive/plans/PLAN-CHAT-FRONTEND.md`.

### D-31: Dates are evidence, not a verdict

- **Date:** 2026-08-03 (`896170e`).
- **Decision:** The system prompt tells the model to cite `modified=` dates as evidence and surface conflicts between
  documents, never resolve them (`packages/rag/src/generation/generator.ts`).
- **Why:** a newer file isn't necessarily authoritative; the corpus has year twins and draft-versus-final pairs, and a
  silent pick reads as a confident wrong answer.
- **Rejected:** "prefer the newer document", as planned in the pilot-readiness plan.
- **Status:** active. **Source:** `archive/plans/PLAN-PILOT-READINESS-AUTOMATABLE.md`.

## Safety and egress

### D-32: Core enforces, packs supply policy

- **Date:** 2026-08-03 (design); fail-closed pack loader 2026-09-01 (`a11b44c`).
- **Decision:** `@rag/core` owns the guarantees: the sensitivity gate exists and fails closed, and every answer is
  scoped and audited. A pack (`packs/default/pack.yaml`, or a domain pack of the deployment's own) supplies data only: what trips the gate and what the
  tiers mean. A pack never widens or reimplements enforcement. Named extensions must be compiled into the image;
  nothing loads dynamically, and `@rag/*` isn't published to npm.
- **Why:** otherwise core accumulates every vertical's scanners and regulatory taxonomy. Static extensions keep the
  supply chain auditable. There is no external library consumer, and publishing would put corpus findings from code
  comments on a public registry.
- **Rejected:** code plugins with a registry (the 2026-07-17 design); dynamic module loading; npm publishing.
- **Consequences:** an incompatible `PACK_CONTRACT_VERSION` fails boot. Rejecting unknown pack fields is planned but not built: `PackFile` is a plain `z.object`, so extra keys load silently.
- **Status:** active. **Source:** `archive/specs/2026-08-03-multi-vertical-rag-platform-design.md`.

### D-33: Egress hardening rules

- **Date:** 2026-08-03 (`d12ea9a`); redirects 2026-08-31 (`6fc48ab`).
- **Decision:** four rules, each from a defect found after local generation shipped:
  1. Pass security-relevant SDK options unconditionally. A conditional `...(baseURL ? { baseURL } : {})` let the OpenAI
     SDK fall back to `OPENAI_BASE_URL`; the generator now always passes `effectiveBaseURL`.
  2. Check SDK capability claims against the SDK's types before writing a security rationale. Google's SDK does have a
     base-URL option; `GeminiGenerator` pins it and refuses `baseURL`.
  3. Never send a hosted vendor's key to a self-hosted URL. Precedence is explicit key, then a placeholder when
     `GENERATION_BASE_URL` is set, then the embedding key only when vendors match
     (`packages/core/src/generation-credentials.ts` `resolveGenerationCredentials`).
  4. Refuse redirects on egress-checked calls. `assertAllowed` sees only the first hop, and `fetch` re-sends the body on
     307/308 (`packages/core/src/egress-policy.ts` `NO_REDIRECT_INIT`). A provider that needs redirects gets a per-hop
     re-check, not blind following.
- **Why:** each closed a path for the assembled prompt or a production key to reach an unchecked host.
- **Status:** active ([operator guide](../operations/LOCAL-GENERATION.md)). **Source:**
  `archive/plans/superpowers/2026-08-03-local-generation.md` (Corrections).

### D-34: Never auto-relax the sensitive-data gate for local endpoints

- **Date:** 2026-08-03.
- **Decision:** `GENERATION_SENSITIVE_POLICY` (formerly `GENERATION_TRI_POLICY`) is never inferred from the generation endpoint. An air-gapped deployment may
  relax it only by setting it explicitly.
- **Why:** "looks local" isn't a security property; `localhost:11434` can be an SSH tunnel to anywhere.
- **Rejected:** inferring a relaxed policy from a local-looking `GENERATION_BASE_URL`. Decided against, not deferred.
- **Status:** active. Why the policy is `warn` today: [`../compliance/CONTENT-SAFETY-DESIGN.md`](../compliance/CONTENT-SAFETY-DESIGN.md).
  **Source:** `archive/specs/2026-08-03-multi-vertical-rag-platform-design.md` §5.2.

### D-35: Content-safety layering

- **Date:** 2026-08-03 onward.
- **Decision:** the content-safety decisions are recorded once, in
  [`../compliance/CONTENT-SAFETY-DESIGN.md`](../compliance/CONTENT-SAFETY-DESIGN.md): redaction is an egress control,
  not a confidentiality control (citations still open the original); identifying patterns block while contextual ones
  only flag; exclusion beats redaction; and there is no NER or Presidio gate.
- **Consequences:** the sensitivity-label gate checks every label a document carries, so a change that admits on
  one path admits everywhere (root `AGENTS.md`, "Effort calibration"; D-37).
- **Status:** active. **Source:** [`../compliance/CONTENT-SAFETY-DESIGN.md`](../compliance/CONTENT-SAFETY-DESIGN.md).

### D-44: Images are built by ACR Tasks on an agent pool in the VNet

- **Date:** 2026-12-23.
- **Decision:** with settings `ci.runner: "vnet"` and `vars.RAG_RUNNER = vnet`, the deploy workflow's `build` job
  runs on the in-VNet runner (D-43) as the `ci` identity and queues each image with
  `az acr build --agent-pool ragbuild` on a dedicated ACR Tasks agent pool (tier S2, one instance) in its own
  undelegated subnet `snet-acr-tasks`. The pool reaches the registry over its private endpoint, so the registry keeps
  public network access off and the ACR Tasks network bypass off (`network_rule_bypass_for_tasks_enabled = false`),
  and the build opens no lease. The subnet is private (no default outbound access) and egresses through a NAT
  gateway with a static IP, for the public base images and the scan model. Image names, tags
  (`<acr_login_server>/<image>:<github.sha>`), Dockerfiles, contexts and build args are the GitHub-hosted path's,
  so `checkImages` finds the same images. Without `vnet` the build is unchanged: Docker on `ubuntu-latest` inside
  an `acr` lease (also the bootstrap run that creates the runner and the pool). `ci` gets AcrPush on the registry
  only.
- **Comparison (a written spike; nothing was run against Azure):**
  - (a) ACR Tasks dedicated agent pool. Premium tier (the registry already is). Preview, Linux only, in a listed set
    of regions that includes USGov Arizona, USGov Texas and USGov Virginia; default quota 16 vCPU per registry for
    standard pools ([tasks-agent-pools](https://learn.microsoft.com/azure/container-registry/tasks-agent-pools)).
    With public access disabled `az acr build` fails unless it runs on a dedicated agent pool
    ([private endpoints, "Use az acr build with private endpoint and private registry"](https://learn.microsoft.com/azure/container-registry/container-registry-private-endpoints#use-az-acr-build-with-private-endpoint-and-private-registry)).
    Since 1 June 2025 tasks bypass network rules only when `networkRuleBypassAllowedForTasks` is set, and the agent
    pool is the documented alternative
    ([manage-network-bypass-policy-for-tasks](https://learn.microsoft.com/azure/container-registry/manage-network-bypass-policy-for-tasks)).
    Queuing needs the Tasks actions (`listBuildSourceUploadUrl`, `scheduleRun`, runs, agent pool read), all in
    Contributor ([Container Registry Tasks Contributor](https://learn.microsoft.com/azure/role-based-access-control/built-in-roles/containers#container-registry-tasks-contributor)).
    Pool outbound needs Key Vault, Storage, Event Hubs, Entra ID and Azure Monitor, plus any public registry the
    build pulls from (same agent-pool page). `--file` for a local context is resolved against the working directory
    and the context's `.dockerignore` applies (azure-cli `acr/build.py`, `acr/_archive_utils.py`).
  - (b) A daemonless builder on the runner job. Container Apps doesn't allow privileged containers
    ([containers, Limitations](https://learn.microsoft.com/azure/container-apps/containers#limitations)) and exposes no
    seccomp, AppArmor or `/proc` masking options. Rootless BuildKit needs `unshare` and `mount` (seccomp and AppArmor
    unconfined), unprivileged user namespaces, and `systempaths=unconfined` or the discouraged
    `--oci-worker-no-process-sandbox` ([moby/buildkit docs/rootless.md](https://github.com/moby/buildkit/blob/master/docs/rootless.md)),
    none of which Container Apps documents. Kaniko is archived and unmaintained, and must run as its own executor
    image ([GoogleContainerTools/kaniko](https://github.com/GoogleContainerTools/kaniko)), not inside the runner image,
    which runs as non-root `runner`.
- **Why:** gap G5. (a) is documented by Microsoft to work with registry public access off, in Azure Government
  regions, and needs no change to the Dockerfiles or the runner image. (b) depends on kernel and sandbox settings
  Container Apps does not document, so it could only be confirmed by trial.
- **Rejected:** (b); `networkRuleBypassAllowedForTasks = true` (tasks on shared Microsoft infrastructure would
  bypass the registry firewall); adding the `AzureContainerRegistry` service tag IPs to the firewall (public access
  stays on, and the ranges change); the subnet's default outbound access (retiring, and unpredictable IPs); removing
  the GitHub-hosted path (the bootstrap run needs it before the runner and pool exist).
- **Consequences:** the pool and the NAT gateway are billed while allocated, also between deploys; a pool with zero
  instances cannot run a task. The pool builds one image at a time (the matrix is serial already). Build args are
  visible to the ACR team (only `SCAN_MODEL` is passed). **Unverified until a sandbox deploy:** an agent-pool build
  with public access off end to end (source upload and log streaming use Microsoft-managed storage from the
  runner); Docker Hub, GHCR and the Ollama registry from the NAT IP (anonymous rate limits apply); the GHCR warm-base
  image pulled without credentials (if the package is private the build fails at `FROM`; `az acr build` takes no
  base-image credentials); classic `docker build` versus BuildKit behaviour of the Dockerfiles on ACR Tasks; agent
  pools and NAT gateways being offered in the target Government subscription; the preview's agent-pool permission
  migration.
- **Status:** active. **Source:** `infra/azure/terraform/infra/build-pool.tf`, `.github/workflows/azure-deploy.yml`
  (`build`); [AZURE-DEPLOYMENT.md](../operations/AZURE-DEPLOYMENT.md) section 5.

### D-43: CI runs inside the VNet on a Container Apps job

- **Date:** 2026-12-23.
- **Decision:** with settings `ci.runner: "vnet"`, GitHub Actions jobs labelled `self-hosted, rag-vnet-<name>` (one label per deployment) run on
  `rag-ci-runner`, an event-triggered Container Apps job in the environment (the apps subnet, no ingress). The KEDA
  `github-runner` scaler polls the repository's queue and starts one ephemeral runner per queued job. Both the
  scaler (`applicationID`, `installationID`, `appKey`) and the runner's registration authenticate as a GitHub App
  whose private key is the Key Vault secret `github-app-key`, read by the platform with the job's own identity;
  there is no PAT. The job runs as a new `ci` identity with Contributor and a Role Based Access Control
  Administrator grant constrained by condition to the roles Terraform assigns (never Owner, User Access
  Administrator, Role Based Access Control Administrator or Contributor), Key Vault Secrets Officer, and AcrPull.
  The Terraform state account gets a blob private endpoint in the VNet. The image
  (`infra/azure/runner/Dockerfile`) pins Terraform 1.17.3, Node 22, pnpm 9.12.0, the Azure CLI and the runner, each
  checked against its publisher's checksum or signing key.
- **Why:** gap G5. GitHub-hosted runners reach private resources only by opening public IP rules (leases), and the
  state lease may never match a GitHub-hosted runner in the account's region (runbook section 12). A runner in the
  VNet uses the private endpoints like the apps do.
- **Rejected:** a PAT (a long-lived user credential; the GitHub App key is scoped to one installation); Actions
  Runner Controller on AKS (a cluster to run for CI alone); a VM scale set runner (patching, no scale to zero);
  Owner or User Access Administrator for `ci` (the condition stops it from escalating itself); Terraform-managed
  roles on the state account (the deployer holds no role-assignment right there, so the `ci` identity's Storage Blob
  Data Contributor on the state container is a runbook step).
- **Consequences:** this reverses "self-hosted VNet runners" in D-38 and runbook sections 5 and 12. Leases remain
  for operators and for the GitHub-hosted path; the image build moved into the VNet in Task F3 (D-44, which also
  gives `ci` AcrPush on the registry). The `ci` identity cannot change its own role assignments; that
  needs the bootstrap deployer. Workflows switch runners in Task F2. Any job on the runner can read the `ci`
  identity's token, so a job-started hook baked into the image (`ACTIONS_RUNNER_HOOK_JOB_STARTED`, set by
  Terraform) refuses every job but `azure-deploy.yml@refs/heads/main` dispatched by hand; do not set `RAG_RUNNER` to
  `vnet` without it. An organization runner group limited to selected workflows would be stronger still (runbook
  section 5). Unverified until a sandbox deploy: the scaler
  reading a Key Vault-referenced secret, the job's KEDA version accepting these metadata keys, and Container Apps
  jobs and the `github-runner` scaler in Azure Government.
- **Status:** active. **Source:** `infra/azure/terraform/modules/ci-runner/`, `infra/azure/runner/`;
  [AZURE-DEPLOYMENT.md](../operations/AZURE-DEPLOYMENT.md) section 5.

### D-39: Per-document access lists with a fail-closed ACL mode

- **Date:** 2026-12-23.
- **Decision:** a document is in one of two ACL modes. `source` keeps the per-source behaviour
  (`AuthorizationScope.enforcedSourceIds`). `document` serves the document only to a caller whose principals intersect
  its rows in `document_acl_entries` (migration `0029_document_acl`).
  - Principal strings are `user:<oid>`, `group:<oid>` and `tenant:<tenantId>`, lower-cased GUIDs built only by the
    `@rag/core` helpers (`packages/core/src/acl.ts`). `tenant:` stands for "everyone except external users".
  - SharePoint site groups are expanded to their members at ingestion and never stored as principals.
  - Sharing links with scope `anonymous` or `organization` are ignored, so they never widen access.
  - Anything unreadable fails closed: the document gets `document` mode with zero entries, visible to no scoped
    caller. A `resolved` reading with any malformed principal is stored the same way, never as a partial list.
  - Enforcement is per source (`sources.config.enforcePermissions`) and changes only through
    `setSourcePermissionEnforcement`. Turning it on hides every existing document of the source and nulls its cursor,
    so the next sync is a full one that writes each ACL. Turning it off returns them to `source` mode. Admins switch
    it with `POST /sources/:id/permission-enforcement` (SharePoint sources only), which enqueues that full sync
    after the toggle commits.
  - A scope token that stands for several people (a Teams channel or group chat) carries `shared: true`. Such a
    caller never gets document-level principals, so it sees only `source`-mode documents.
  - `upsertDocument` reads the source's enforcement at write time under a lock that the toggle waits for. A new
    document of an enforcing source is inserted hidden, and an ACL reading is ignored for a source that does not
    enforce, so a sync that started before a toggle cannot leave a document visible or stranded.
- **Why:** the architecture requires retrieval to filter by copied access lists matched against the caller's identity
  (enterprise AI platform architecture §6.3, gap G1). Per-source scoping cannot express SharePoint item permissions.
- **Rejected:** storing site-group ids and expanding them at query time (another SharePoint call on every request);
  honouring organization links (they would widen access to the whole tenant); treating an unreadable list as "no
  restrictions".
- **Consequences:** the mapping from SharePoint permissions to principals rests on assumptions. The live-tenant spike
  that answers Q1–Q5 ([`spikes/2026-12-sharepoint-acl.md`](./spikes/2026-12-sharepoint-acl.md)) has **not been run**,
  so its answers are pending, and this record states none of them as findings. Until it runs, the readers (B4, B6)
  follow the plan's assumed answers. A failed Q1 under `Sites.Selected` would stop the workstream.
- **Status:** revisit-when-the-B0-spike-runs. **Source:** `packages/core/src/acl.ts`, `packages/db/src/document-acl.ts`;
  [architecture gap closure plan](../superpowers/plans/2026-12-23-architecture-gap-closure.md).

### D-42: Teams bot on the Microsoft 365 Agents SDK with federated credentials

- **Date:** 2026-12-23.
- **Decision:** the Teams bot runs on `@microsoft/agents-hosting` 1.10.2 (with `-activity` and
  `-hosting-extensions-teams`), pinned exactly; `botbuilder` is removed. `KbAgent extends AgentApplication`, and the
  question route sits behind the SDK's Azure Bot user authorization (`azureBotOAuthConnectionName` =
  `BOT_OAUTH_CONNECTION_NAME`, `enableSso: true`), which sends the OAuthCard, stores the activity, redeems the
  `signin/tokenExchange` invoke and resumes the stored activity. `POST /api/messages` is behind the SDK's
  `authorizeJWT` (issuer validation on); `GET /health` is open. The bot's own Bot Framework credential is the SDK
  connection `serviceConnection`, default `authType` `FederatedCredentials` signed by the `edge` managed identity, so
  no app password exists; `ClientSecret` is the fallback for hosts without a managed identity. Bot Framework token
  service and scope come from the cloud profile (D-40). State is `BlobsStorageV2` (Task E2): one `teams-bot-state`
  container shared by 1 to 3 replicas, with expected-version history writes and a create-only claim per
  `signin/tokenExchange` id so a duplicate exchange is answered once; `MemoryStorageV2` only for local dev.
- **Why:** `botbuilder` 4.23 is archived (gap G4) and needed an app password; the architecture asks for a supported
  Teams SDK and workload identities instead of shared secrets.
- **Rejected:** keeping the botbuilder pending-question stash (the SDK resumes the stored activity itself, pinned by
  `bot.test.ts` "the stored original activity is resumed after signin/tokenExchange"); `@microsoft/agents-hosting-express`
  `startServer` (builds its own adapter, logs with `console.log`, pins its own express); reading
  `MICROSOFT_APP_*` (the SDK's documented `connections__*` names are validated by `loadBotConfig` instead, so the
  value checked is the value the SDK would load).
- **Consequences:** a failed token exchange now answers 412 (Teams retries, then offers the magic code) instead of
  re-sending the sign-in card. Every message with a question asks the token service for the user's token, as the SDK
  handler does. Live Teams sign-in with federated credentials is unverified until a tenant deploy.
- **Government exception (Task E3):** in `AZURE_CLOUD=usgovernment` the bot serves GCC High only and must use
  `ClientSecret`. Agents SDK 1.10.2 asks the managed identity for `api://AzureADTokenExchange` in every cloud
  (`msalTokenProvider.js` `fetchExternalToken`), and an Entra US Government app registration only trusts
  `api://AzureADTokenExchangeUSGov`, so `FederatedCredentials` cannot work there. `KbCloudAdapter` sends the
  profile's Government scope (`https://api.botframework.us`) and token service; the SDK has no channel-service
  setting and verifies Government tokens by issuer. The Government bot is unverified, so the bot, the settings and
  Terraform all refuse it without the operator's acknowledgement (`BOT_GOV_ACCEPTANCE` /
  `auth.bot.govAcceptance`); the acceptance check is in AZURE-DEPLOYMENT.md section 13. Revisit the `ClientSecret`
  rule when an SDK release takes the exchange audience from the authority.
- **Status:** active. **Source:** `apps/teams-bot/src/bot.ts`, `apps/teams-bot/src/adapter.ts`,
  `apps/teams-bot/src/config.ts`; [AZURE-DEPLOYMENT.md](../operations/AZURE-DEPLOYMENT.md) section 3.

### D-41: Entra token authentication to PostgreSQL

- **Date:** 2026-12-23.
- **Decision:** `DATABASE_AUTH=entra` makes every service connect with a Microsoft Entra token from its managed
  identity, for the Azure cloud's Postgres scope, fetched for every new connection. Every pool (app, read-only,
  migrate, pg-boss, web, bot, CLIs) is built from discrete fields by `resolvePgConnection`, never from a
  `connectionString`. On Azure (`postgres.auth: "entra"`) the `core` identity is the server's Entra administrator;
  the migrate job creates the `edge` identity's login role with `pgaadauth_create_principal_with_oid` and makes it a
  member of `rag_edge`: SELECT on the tables the edge apps read (on `sources` only the columns in `EDGE_SOURCES_COLUMNS`, never `config` or `cursor`; the edge reads `listSourceSummaries`, not `listSources`) and INSERT/UPDATE only on `access_group_members` and
  `staff_source_assignments` (the web admin's grant and revoke actions), with no default privileges, so a new table is
  unreachable for the edge until it is listed in `packages/db/src/entra-roles.ts`. An existing role is checked against
  its Entra object id, and tables owned by another login fail the migration with a clear error. `rag_app` (broad DML)
  remains for roles marked `access: "app"`. `database-url` and `database-url-edge` carry no password, and
  password login is turned off after cutover.
- **Why:** workload identities instead of shared secrets; a Postgres password in Key Vault is a long-lived secret
  every app can read. pg 8.23.1 silently drops a `password` function whenever `connectionString` is also passed
  (pinned in `packages/db/src/connection.test.ts`), so discrete fields are the only way to send a token.
- **Rejected:** a token baked into `DATABASE_URL` at deploy (it expires within the hour); a pgbouncer in front
  (another component to run); one shared role for core and edge (the bot and web need no DDL).
- **Consequences:** this reverses the "Entra authentication to Postgres" exclusion in the runbook. The core apps
  still connect as the Entra administrator; a least-privilege role for them is a later step (the edge split is done). libpq tools use
  `PGPASSWORD=$(az account get-access-token --resource-type oss-rdbms ...)`.
- **Status:** active. **Source:** `packages/db/src/connection.ts`, `packages/db/src/entra-roles.ts`;
  [AZURE-DEPLOYMENT.md](../operations/AZURE-DEPLOYMENT.md).

### D-40: Cloud profile: one endpoint table for Azure public, Azure Government and the Microsoft 365 clouds

- **Date:** 2026-12-23.
- **Decision:** `AZURE_CLOUD` (`public` | `usgovernment`) chooses the Azure endpoints: Entra authority, Azure OpenAI
  scope and host suffixes, PostgreSQL and Blob token scopes, the workload identity federation audience and Bot
  Framework. `M365_CLOUD` (`commercial` | `gcc` | `gcchigh` | `dod`) chooses Microsoft Graph and SharePoint; GCC stays
  on commercial Graph. Every value lives in `packages/core/src/cloud.ts`, and no other code hardcodes one. A
  managed-identity federation whose two clouds are in different families is refused.
- **Why:** one data plane per boundary, including FedRAMP High and IL5 in Azure Government, needs every commercial
  host to be replaceable from configuration. Two axes because a deployment picks its Azure cloud and its Microsoft
  365 cloud separately (a commercial Azure subscription can serve a GCC tenant).
- **Rejected:** a single combined setting (it cannot express GCC on Azure public); per-endpoint environment variables
  (an operator could mix clouds by accident); cross-family federation (Microsoft documents it as unsupported).
- **Consequences:** the Government Bot Framework token service
  (`https://tokengcch.botframework.azure.us`) is unverified until a GCC High acceptance run.
- **Status:** active. **Source:** `packages/core/src/cloud.ts`;
  [architecture gap closure plan](../superpowers/plans/2026-12-23-architecture-gap-closure.md).

### D-38: Azure reference deployment: Container Apps, Flexible Server, Terraform, private endpoints

- **Date:** 2026-12-18 (owner decisions on Terraform and private access: 2026-12-16).
- **Decision:** the reference Azure deployment runs the seven services on Azure Container Apps, with Postgres
  Flexible Server 16, Azure OpenAI, Blob Storage, Key Vault and Container Registry. Terraform is the IaC tool. Key Vault, ACR,
  Postgres, Blob, Azure OpenAI and Application Insights ingestion have private endpoints and public network access
  off, and are reached from outside the VNet by just-in-time leases. The Terraform state account is closed with no
  endpoint (leases only; D-43 adds one for the in-VNet runner), and Log Analytics ingestion stays public
  ([runbook section 5](../operations/AZURE-DEPLOYMENT.md#5-private-access)). Procedure:
  [AZURE-DEPLOYMENT.md](../operations/AZURE-DEPLOYMENT.md).
- **Why:** managed point-in-time restore, high availability and encryption at rest, plus Flexible Server PG16
  shipping pgvector 0.8.7, meet D-03's original managed-Postgres objections, which were extension parity,
  image-change REINDEX and WAL archiving. Terraform and private-by-default are owner decisions.
- **Rejected:** a Postgres container on Azure Files (unsupported storage for Postgres); AKS (operations weight);
  Bicep (the owner chose Terraform); self-hosted VNet runners (reversed by D-43) and Front Door (the owner chose JIT
  access and Container Apps public ingress).
- **Consequences:** the REINDEX hazard moves to Azure-managed minor upgrades. `hnsw.iterative_scan` is available
  (D-11). `docker/compose.prod.yml` stays the self-host option. Every data-plane operation from outside the VNet
  needs a lease.
- **Status:** active. **Source:** [AZURE-DEPLOYMENT.md](../operations/AZURE-DEPLOYMENT.md); `infra/azure/`.

### D-37: Runtime sensitivity labels replace the A–D classes

- **Date:** 2026-12-11 (migration `0026_sensitivity_labels`).
- **Decision:** what may be indexed and served is decided by a database label catalogue and an append-only,
  versioned allow-list policy, managed through the admin API under a separate `canManageLabels` capability, with
  `LABELS_NEVER_ALLOW` as a deploy-time ceiling. A document is admitted only if its starting label and every label a
  detector escalates it to are allowed; retrieval re-checks the CURRENT policy on every query, and the label sweep
  quarantines what a tightening withdrew. Upgraded databases get `legacy-a`..`legacy-d` and a policy that reproduces
  the A–D rule; an empty database gets nothing and indexes nothing.
- **Why:** the classes and their meaning were one organisation's; a generic product needs the deployment's own labels
  (including file labels read from Microsoft Purview) without code changes. Labels are not a ladder, so the gate is an
  allow-list, not a maximum tier.
- **Rejected:** checking only the final (highest-ranked) label — it lets a detector hit escalate a refused starting
  label into an allowed one; resurrecting documents automatically on loosening — a loosening takes effect at the next
  sync; dropping `sources.data_class` in the same release — the api is redeployed after the worker.
- **Status:** active. **Source:** [ARCHITECTURE.md](ARCHITECTURE.md#sensitivity-labels), [API.md](../reference/API.md#sensitivity-labels-admin).

### D-36: Approaches deliberately not adopted

- **Date:** 2026-06-21 to 2026-09-16.
- **Decision:** none of the approaches in the table below is built, and each needs new evidence before it is proposed
  again.
- **Status:** not adopted. **Source:** `archive/reviews/RAG-CRITICAL-REVIEW-2026-09-16.md`;
  `archive/specs/2026-08-03-multi-vertical-rag-platform-design.md` §7; `archive/off-topic/timeline-weeks/2026-W25-Jun15-to-Jun21.md`.

| Approach                                        | Why not                                                                                                                                                                                                                            |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Graph RAG (phase 1)                             | Superseded by [D-45](#d-45-graphrag-engine-hosted-through-raggraph-superseding-the-graph-rag-rejection-in-d-36) on 2026-12-28. Rejected for phase 1 on 2026-06-21. UNVERIFIED: the named re-evaluation trigger isn't in any source |
| LangChain / LangGraph scaffolding               | Conflicts with the transport-agnostic `@rag/services` layer                                                                                                                                                                        |
| HyDE, multi-query, parent-document retrieval    | Measured neutral-to-negative on single-document procedural corpora; adds a model call per query                                                                                                                                    |
| MMR diversity                                   | The per-document cap (`MAX_CHUNKS_PER_DOCUMENT`) already provides diversity                                                                                                                                                        |
| Semantic response caching                       | Low volume, answers must track current documents, and a cache shared across principals leaks scope                                                                                                                                 |
| HNSW `m`/`ef_construction` tuning, quantization | Irrelevant at the current corpus size                                                                                                                                                                                              |

The open backlog, including what is deferred rather than rejected, is [`../KNOWN-ISSUES.md`](../KNOWN-ISSUES.md).
