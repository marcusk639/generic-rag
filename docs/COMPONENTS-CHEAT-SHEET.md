---
title: Components cheat sheet and gap map
status: current
last_verified: 2026-12-12
answers: What every component of the RAG system is, what it is configured to do by default, and where the known gaps are.
read_when: You need a one-page view of the whole system, or you are deciding where to invest next.
---

# Components cheat sheet and gap map

A one-page map of the RAG system: every deployable piece, every pluggable provider, what ships on by default, and
the gaps. It summarises; the linked docs and nested `AGENTS.md` files are the detailed home for each fact. Checked
against commit `d3184de` (2026-12-12).

**Legend:** ✅ built and on by default · ⚙️ built, off or opt-in · 🟡 partial · ❌ not built · 🚫 deliberately not
adopted

## 1. The system in one picture

```mermaid
flowchart LR
  subgraph Sources
    SP[SharePoint] & OD[Outlook] & GD[Google Drive] & GM[Gmail] & GIT[git markdown] & ECFR[eCFR] & UP[Browser uploads]
  end
  subgraph Ingestion["Ingestion (async)"]
    W[worker<br/>pg-boss jobs] --> P[parser-py<br/>FastAPI sidecar]
    P --> G[safety gates<br/>labels, scan, screen]
    G --> C[chunker] --> E[embedder]
  end
  subgraph Store
    PG[(Postgres + pgvector<br/>docs, chunks, HNSW, tsvector,<br/>job queue, audit log)]
  end
  subgraph Serving
    API[api<br/>Fastify HTTP] & MCP[mcp<br/>agent tools]
    SVC[services<br/>search / ask / sources]
  end
  subgraph Clients
    WEB[web UI<br/>Next.js BFF] & TB[Teams bot] & AG[AI agents]
  end
  Sources --> W
  E --> PG
  WEB --> API
  TB --> API
  AG --> MCP
  API --> SVC
  MCP --> SVC
  SVC --> PG
  SVC --> LLM[generator LLM]
```

Ingestion and serving never share a process: the API and MCP server only enqueue syncs, and the worker never answers
queries. Everything stateful lives in one Postgres database.

## 2. Deployable components

| Component                         | What it does                                                                                                         | Talks to                                    | Notes                                                                                             |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **api** (`apps/api`)              | HTTP API: search, ask (JSON and streaming), sources, sync, purge, uploads, documents, feedback, admin endpoints.     | Postgres, embedder, generator               | Bearer auth on every route except `/health` and `/ready`. Routes in [API.md](reference/API.md).   |
| **mcp** (`apps/mcp`)              | Agent-facing MCP server: 6 tools (search, ask, get document, list sources, trigger sync, purge source) + a resource. | Postgres, embedder, generator               | stdio (local, admin scope) or Streamable HTTP (authenticated, scoped). [MCP.md](reference/MCP.md) |
| **worker** (`apps/worker`)        | The only process that ingests. Runs 4 jobs (section 5).                                                              | Postgres, parser, connectors, embedder      | Owns database migrations (runs as a pre-deploy step).                                             |
| **web** (`apps/web`)              | Chat UI with a server-side BFF; Entra ID sign-in; admin pages for access and the docs-gap digest.                    | api (HTTP); Postgres for grant lookups only | Browser never holds a backend credential.                                                         |
| **teams-bot** (`apps/teams-bot`)  | Teams bot with Entra SSO and Adaptive Cards. Channel answers use only sources every member can read.                 | api (HTTP); Postgres for grant lookups only | **Single instance only** (in-memory SSO storage).                                                 |
| **parser** (`services/parser-py`) | Converts any document format to markdown + structured tables (MarkItDown, Unstructured, openpyxl, OCR).              | Called by worker                            | The only Python in the system. Optional shared-secret auth.                                       |
| **Postgres + pgvector**           | Documents, chunks, 768-dim embeddings (HNSW), full-text index (GIN), job queue, audit log, access grants, labels.    | —                                           | All three backend apps refuse to start if the search indexes are missing.                         |

All seven ship as Docker images and run together from `docker/compose.prod.yml`.

## 3. Internal packages

| Package              | Owns                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| `@rag/core`          | Contracts: interfaces, validated config, errors, auth providers, authorization scope.                     |
| `@rag/db`            | Every SQL statement: schema, migrations, the single-statement hybrid search, access grants, label checks. |
| `@rag/rag`           | Embedders, chunkers, retriever, reranker, generator, prompts, parser client, object storage, audit sink.  |
| `@rag/connectors`    | One adapter per source kind, with delta-sync cursors and retry policy.                                    |
| `@rag/ingestion`     | The ingestion pipeline, the sensitivity-label gate and the job queue definitions.                         |
| `@rag/services`      | Business logic shared by api and mcp. The only place access and audit decisions are made.                 |
| `@rag/runtime`       | Wires the shared dependency graph and runs the startup checks.                                            |
| `@rag/term-screen`   | Content-screen engine: identifier detection, protected-term lists, OCR on images.                         |
| `@rag/test-fixtures` | Deterministic fakes for tests. Never ships.                                                               |

## 4. Pluggable providers (what is switchable by config)

| Capability              | Env var                       | Options                                                                                | Default                                                                     | State                                                                     |
| ----------------------- | ----------------------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Embeddings              | `EMBEDDING_PROVIDER`          | `azure-openai`, `gemini`, `openai`, `local` (ONNX, no egress)                          | `azure-openai` (`text-embedding-3-large`, 768-dim)                          | ✅ `local` or approved `azure-openai` only under `strict`                 |
| Answer generation       | `GENERATION_PROVIDER`         | `azure-openai`, `gemini`, `openai` (also any OpenAI-compatible local server), `claude` | off in code; compose and `env.example` ship `azure-openai` (`gpt-5.4-mini`) | ✅ `azure-openai` must pass the approval record under `strict`            |
| Reranking               | `RERANK_PROVIDER`             | `none`, `cohere`, `jina`, `llm`                                                        | `none`                                                                      | ⚙️ built, off; `llm` throws "not yet implemented"; refused under `strict` |
| Client auth             | `AUTH_PROVIDER`               | `static-token`, `oidc`, `composite`                                                    | `composite` (static, then OIDC)                                             | ✅                                                                        |
| Protected-term screen   | `SCREEN_PROVIDER`             | `none`, `hashed-list`, `http`, `protected-terms` (DB-managed lists)                    | `none`                                                                      | ⚙️ required (enforcing) under `strict`                                    |
| Semantic content scan   | `CONTENT_SCAN_PROVIDER`       | `none`, `ollama`                                                                       | `none`                                                                      | ⚙️ required under `strict`                                                |
| Sensitive-data policy   | `GENERATION_SENSITIVE_POLICY` | `block`, `warn`, `off`                                                                 | `block`                                                                     | ✅ forced to `block` under `strict`                                       |
| Sensitive-data patterns | `SENSITIVE_PATTERN_SETS`      | `us-identifiers`, `us-tax` (comma-separated)                                           | `us-identifiers`                                                            | ✅ must be set explicitly on api, mcp and worker under `strict`           |
| Original-file storage   | `OBJECT_STORE_PROVIDER`       | `none`, `s3` (or S3-compatible, e.g. MinIO), `azure-blob`                              | `none`                                                                      | ⚙️                                                                        |
| Audit log shipping      | `AUDIT_SINK_PROVIDER`         | `none`, `webhook`                                                                      | `none`                                                                      | ⚙️                                                                        |
| Compliance mode         | `COMPLIANCE_MODE`             | `none`, `strict`                                                                       | `none`                                                                      | ⚙️ hard boot checks when on                                               |

`env.example` is the authoritative list of every variable and its constraints.

## 5. Ingestion: connectors and background jobs

| Connector      | Source                           | Delta sync | Notes                                                                              |
| -------------- | -------------------------------- | ---------- | ---------------------------------------------------------------------------------- |
| `sharepoint`   | SharePoint document libraries    | ✅         | Can read Purview sensitivity labels per file. Shares the Graph quota with Outlook. |
| `outlook`      | Outlook mail                     | ✅         | Microsoft Graph.                                                                   |
| `gdrive`       | Google Drive                     | ✅         |                                                                                    |
| `gmail`        | Gmail                            | ✅         | Bodies parsed inline; attachments become their own documents.                      |
| `git-markdown` | A local clone of a markdown repo | ✅         |                                                                                    |
| `ecfr-part4`   | eCFR bulk XML                    | ✅         |                                                                                    |
| `custom`       | Browser uploads                  | n/a        | Staged in the database, built directly by the worker.                              |

Details: [CONNECTORS.md](reference/CONNECTORS.md).

| Job                   | Trigger                                 | Does                                                                                                                      |
| --------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `rag.sync_source`     | API/MCP sync request                    | Pulls up to 5 pages from a source, parses, gates, chunks, embeds; re-queues itself until done. One active job per source. |
| `rag.label_sweep`     | Label policy change; every worker start | Quarantines already-indexed documents the current label policy no longer allows.                                          |
| `rag.docs_gap_digest` | Weekly schedule                         | Reports questions the knowledge base could not answer.                                                                    |
| `rag.ship_audit_log`  | Cron (`AUDIT_SINK_CRON`)                | Ships audit rows to the webhook sink; retries from the same rows on failure.                                              |

## 6. Retrieval and answering

| Stage               | How                                                                                                     | State  |
| ------------------- | ------------------------------------------------------------------------------------------------------- | ------ |
| Chunking            | Structure-aware: ~800 tokens, respects headings, lists, code and tables (capped at 512 for `local`).    | ✅     |
| Hybrid search       | One SQL statement: dense (HNSW cosine) + sparse (full-text) fused with weighted RRF, default 0.7 / 0.3. | ✅     |
| Access filtering    | Source-level scope, withdrawn docs and label policy applied inside the search, before ranking.          | ✅     |
| Reranking           | Cross-encoder over a 5× candidate pool.                                                                 | ⚙️ off |
| Follow-up questions | Client sends recent history; a model call rewrites the follow-up for retrieval only.                    | ✅     |
| Answer generation   | Single-shot, cited answer; question screened before embedding, context screened before generation.      | ✅     |
| Citations           | Only citations actually used in the answer survive.                                                     | ✅     |
| Audit               | Every search/ask writes an audit row (question hash by default, not raw text), including refusals.      | ✅     |

Details: [RETRIEVAL.md](architecture/RETRIEVAL.md).

## 7. Security and access controls

| Control                        | How it works                                                                                                             |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Authentication                 | Static bearer tokens and/or OIDC JWTs (Entra ID works). Bad or missing credentials fail closed.                          |
| Authorization                  | Per-**source** scope. Unknown callers get deny-all, never admin. Denied and missing look identical (404).                |
| Web and Teams identity         | Entra `oid`; the BFF/bot signs a 60-second scope token per request. Grants come from access groups + direct assignments. |
| Agent (MCP over HTTP) identity | Token's claim (default `groups`) mapped to source ids by `OIDC_SCOPE_MAP` in env.                                        |
| Sensitivity labels             | Every document is gated at ingest and again at query time against the current label policy. Uncertain = refused.         |
| Content safety                 | Identifier redaction, optional semantic scan, optional protected-term screen; a gate that can't decide refuses.          |
| Egress                         | One allow-list (`EGRESS_ALLOWED_HOSTS`) governs every outbound call; `strict` mode forbids most vendors.                 |
| Rate limiting, error hygiene   | Per-caller rate limit; clients see real error text only for an allow-listed set of codes.                                |

## 8. Quality, testing and delivery

| Area                      | What exists                                                                                         | State |
| ------------------------- | --------------------------------------------------------------------------------------------------- | ----- |
| Unit tests                | Vitest, colocated; Python pytest for the parser.                                                    | ✅    |
| Backend e2e               | Real Postgres + parser, fake models. Runs in CI.                                                    | ✅    |
| Browser e2e               | Playwright against the real web UI and API. Runs in CI (model-heavy specs excluded).                | ✅    |
| Retrieval eval            | recall / precision / nDCG / MRR on two synthetic corpora, in CI.                                    | ✅    |
| Gold-set eval             | Harness built; **no gold questions exist** (must come from domain experts per deployment).          | 🟡    |
| Faithfulness scoring      | Scorer and judge prompt built; judge not calibrated, not run.                                       | 🟡    |
| User feedback             | Helpful / not-helpful rating on web and Teams, stored per answer.                                   | ✅    |
| CI                        | Build, typecheck, lint, format, docs check, tests, dependency audit, parser tests, both e2e suites. | ✅    |
| Commit guards             | Secret scan, 800-line file cap, prettier/eslint on staged files.                                    | ✅    |
| Image publishing / deploy | Only the shared model-cache base image is published. No app image push, no deploy pipeline.         | ❌    |
| Infrastructure as code    | None merged. Azure Terraform design is a draft on `feat/azure-terraform-infra`.                     | ❌    |
| Observability             | Structured logs (pino) and Sentry error reporting. No metrics, tracing or dashboards.               | 🟡    |

## 9. Gap map

Ordered by how much each one matters for the planned Azure / AI Factory deployment (agents calling the MCP server
over private endpoints). "Where" points at the evidence.

### Blocking or near-blocking for the Azure deployment

| #   | Gap                                          | Why it matters                                                                                                                 | Where                                         |
| --- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| 1   | **No infrastructure code** in the repo yet   | Nothing to deploy with. The Terraform design is drafted, not approved or built.                                                | Not in this repo                              |
| 2   | **No image build/push or deploy pipeline**   | The Terraform design takes image references as inputs, so something must build and push them.                                  | `.github/workflows/` (CI only tests)          |
| 3   | **Azure OpenAI embedder is API-key only**    | The Azure design requires managed identity, no keys. Needs an app change.                                                      | `packages/rag/src/embeddings/azure-openai.ts` |
| 4   | **Object storage is S3-only**                | No Azure Blob provider, so original-file downloads stay off unless an S3-compatible shim is added.                             | `packages/rag/src/storage/factory.ts`         |
| 5   | **Agent scope mapping is static env config** | Each new source or agent group means editing `OIDC_SCOPE_MAP` and restarting api/mcp. Fine for a few agents, awkward for many. | `env.example` (`OIDC_SCOPE_MAP`)              |
| 6   | **No metrics, tracing or dashboards**        | A shared service for many agents needs latency, error-rate and queue-depth visibility and alerting.                            | `packages/runtime` (Sentry only)              |

### Product and security gaps

| #   | Gap                                                  | Why it matters                                                                                                  | Where                                                                                  |
| --- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 7   | **No per-document permissions**                      | Access is per source. A SharePoint library is all-or-nothing; per-file SharePoint permissions are not enforced. | [ARCHITECTURE.md](architecture/ARCHITECTURE.md#what-this-system-is-not)                |
| 8   | **One set of connector credentials per deployment**  | Can't connect two tenants' SharePoint (or two Google accounts) from one deployment.                             | [DECISIONS.md D-05](architecture/DECISIONS.md#d-05-one-isolated-deployment-per-tenant) |
| 9   | **Teams bot can't scale out**                        | In-memory SSO and pending-question storage; a restart loses state, a second replica breaks SSO.                 | `apps/teams-bot/AGENTS.md`                                                             |
| 10  | **No server-side conversation memory**               | Chat history lives in the browser and is lost on reload. Deliberate until question-retention policy is decided. | [DECISIONS.md D-27](architecture/DECISIONS.md#d-27-conversation-memory-b0)             |
| 11  | **`/ask` is single-shot**                            | No multi-hop or query decomposition; agents needing that must build it on `/search`.                            | [ARCHITECTURE.md](architecture/ARCHITECTURE.md#what-this-system-is-not)                |
| 12  | **Backup and recovery runbooks are not in the repo** | They are kept local-only (gitignored); nothing in the repo automates backups.                                   | root `AGENTS.md`, "Some docs are local-only"                                           |

### Quality and measurement gaps

| #   | Gap                                                                  | Why it matters                                                                                              | Where                                                                      |
| --- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 13  | **No answer-quality numbers on real content**                        | All recorded numbers are synthetic corpora. No Gemini, local or OpenAI run since the 2026-08-01 search fix. | [EVALUATION.md](evaluation/EVALUATION.md#recorded-results)                 |
| 14  | **No gold question set**                                             | Needs domain experts to write questions and verified answers against the real knowledge base.               | [EVAL-GOLD-SET-GUIDE.md](evaluation/EVAL-GOLD-SET-GUIDE.md)                |
| 15  | **Faithfulness judge uncalibrated**; docs-gap threshold uncalibrated | Hallucination rate is not measured.                                                                         | [EVALUATION.md](evaluation/EVALUATION.md#the-four-mechanisms)              |
| 16  | **Reranker off**                                                     | Needs a vendor/DPA decision and a measured gain on a gold set (which depends on #14).                       | [DECISIONS.md D-29](architecture/DECISIONS.md#d-29-reranker-built-but-off) |

### Smaller technical debt

| #   | Gap                                                                                                                   | Where                                                                                 |
| --- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 17  | Startup checks the _declared_ embedding width, not the model's actual output; a mismatched pair fails at insert time. | `packages/db/AGENTS.md`                                                               |
| 18  | Scanner packs accept unknown fields silently (rejection planned, not built).                                          | [DECISIONS.md D-32](architecture/DECISIONS.md#d-32-core-enforces-packs-supply-policy) |
| 19  | Web app lint is not run in CI.                                                                                        | `apps/web/AGENTS.md`                                                                  |
| 20  | Browser e2e suite wipes tables with no guard against a non-local database.                                            | `tests/web-e2e/AGENTS.md`                                                             |
| 21  | `RERANK_PROVIDER=llm` is accepted by config but throws "not yet implemented".                                         | `packages/rag/src/retrieval/reranker.ts`                                              |
| 22  | `db/queries.ts` is over the 800-line cap (grandfathered).                                                             | `packages/db/AGENTS.md`                                                               |

### Unverified production facts

These can't be settled from the repo; each needs a look at the running deployment.

- The production pgvector version (decides whether `hnsw.iterative_scan` can replace the retry). [RETRIEVAL.md](architecture/RETRIEVAL.md#filter-placement)
- The production `GENERATION_PROVIDER` and `AUDIT_LOG_CONTENT` settings. [EVALUATION.md](evaluation/EVALUATION.md)

### Decided against (don't re-raise without new evidence)

Graph RAG, LangChain/LangGraph, HyDE / multi-query / parent-document retrieval, MMR, semantic response caching, HNSW
tuning and quantization. Reasons: [DECISIONS.md D-36](architecture/DECISIONS.md#d-36-approaches-deliberately-not-adopted).

The full open backlog is kept in `docs/KNOWN-ISSUES.md`, which is local-only.
