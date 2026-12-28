---
title: Architecture guide for coding agents
status: current
last_verified: 2026-12-28
answers: How the pipeline fits together, the package ground rules, where each concern lives, how to add a provider, and which changes need the most care.
---

# Architecture guide for coding agents

Read this before a change that crosses packages or adds a provider. The root [`AGENTS.md`](../../AGENTS.md) holds the rules that apply to every task; the nested `AGENTS.md` next to the code holds the subsystem trip-wires.

## The pipeline

1. **Connectors** pull files/messages from external sources (SharePoint, Google Drive, Gmail, Outlook, a local git markdown clone, and the eCFR bulk-XML mirror).
2. The **Python parser sidecar** converts every format (`.docx`, `.pdf`, `.xlsx`, `.html`, `.md`, `.doc`, etc.) to clean markdown + structured metadata.
3. The **chunker** splits markdown into ~800-token chunks respecting headings/lists/code blocks.
4. The **embedder** generates 768-dim vectors (Azure OpenAI `text-embedding-3-large` at `EMBEDDING_DIMENSIONS=768` by default; `local` ONNX, Gemini `gemini-embedding-001` and OpenAI also ship). `text-embedding-004` is **retired**: never configure it.
5. **Postgres + pgvector** stores chunks, embeddings, and a tsvector index for hybrid (dense + sparse) retrieval.
6. The **API** and **MCP server** expose search/ask endpoints. The MCP server is the agent-facing surface.
7. The **worker** runs ingestion asynchronously via `pg-boss` jobs.

## Ground rules

- **TypeScript is primary.** Python lives only in `services/parser-py/` because the document-parsing ecosystem there is materially better. Do not creep Python into other services.
- **All cross-package contracts live in `@rag/core`.** Connectors, parsers, embedders, and chunkers all implement interfaces defined there. Adding a provider = implement the interface, register it in the factory.
- **Business logic is transport-agnostic in `@rag/services`.** The service functions take a structural `ServiceDeps` and are shared by both the HTTP API and the MCP server — never duplicate search/ask logic in a route or tool. The full surface (`packages/services/src/index.ts`): `searchDocuments` / `askQuestion` / `askQuestionStream` (each takes the caller's `AuditCaller` and writes the `audit_log` row itself, including for a refused or failed request; a route or tool never builds a row); `createSource` / `getSource` / `listPublicSources` / `triggerSync` / `purgeSource` / `stageUpload` / `setPermissionEnforcement` (each takes the caller's `AuthorizationScope`; source-level access is decided only here, never in a route or tool); `getDocumentById`; `getDocumentDownload` / `getDocumentDownloadLink` (each takes the caller's `AuthorizationScope` and `AuditCaller` and writes its own `audit_log` row, endpoint `download` / `download_link`); `submitAnswerFeedback`.
- **The shared dependency graph is built once via `@rag/runtime`.** `buildCoreDeps(config, logger)` wires the DB pool, embedder, retriever, queue, and optional generator (plus a hardened idempotent `close()`). The three backend apps (api/mcp/worker) boot through `bootCore(config, logger)`, which adds the startup asserts (embedding dimensions, required indexes) around it; api and mcp use `CoreDeps` as-is (no app `deps.ts`), and the worker layers its own resources on with `buildWorkerDeps`. The other two apps consume the HTTP API instead and never touch `CoreDeps`: `apps/web` (Next.js frontend — see [`apps/web/AGENTS.md`](../../apps/web/AGENTS.md)) and `apps/teams-bot` (Microsoft Teams bot, Entra SSO + Adaptive Cards; its replicas share sign-in state and history in Blob, `BOT_STATE_CONTAINER_URL`).
- **Database access goes through `@rag/db`.** Apps and packages never import `pg`/`drizzle-orm` directly — they import typed query functions.
- **Authentication is a pluggable `AuthProvider` in `@rag/core`.** Apps don't hand-roll token checks — they call `buildAuthProvider(config, logger)` (`@rag/runtime`), which returns an `AuthProvider` (`authenticate(credential) → Principal | null`). Strategies: `static-token`, `oidc`, `composite` (default; static tried first, then OIDC), selected via `AUTH_PROVIDER`. The downstream authorization contract (`Principal` → `AuthorizationScope` → scope-threaded retrieval) is unchanged — this sits in front of `resolvePrincipal`, it does not replace the scope machinery. The core has zero IdP-specific (e.g. Entra) code.
- **Client auth config fails loud by design.** `AUTH_PROVIDER=oidc` with no `OIDC_ISSUER`/`OIDC_AUDIENCE` throws at startup. `composite` with no `OIDC_*` set behaves exactly like the legacy static-token setup. An empty token allow-list throws at construction — a misconfigured deployment never silently accepts everything.
- **Ingestion is always async via `pg-boss`.** The API enqueues jobs; the worker executes them. Never run a full source sync inside an HTTP request.
- **Embeddings are immutable per (provider, model, dimensions).** If you change the embedding model, you must re-embed. The `chunks` table records the model used so mixed-model collections are detectable.
- **Idempotency by content hash.** Documents are keyed by `(source_id, external_id)`; chunks store a SHA-256 of their text. Re-ingesting an unchanged file is a no-op.

## Where to find things

| Concern                   | Location                                                                                                                                 |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Shared types/interfaces   | `packages/core/src/`                                                                                                                     |
| Shared service layer      | `packages/services/src/` (search/ask/sources/documents)                                                                                  |
| Shared runtime dep graph  | `packages/runtime/src/index.ts` (`bootCore`, `buildCoreDeps`)                                                                            |
| Auth providers (contract) | `packages/core/src/{auth,oidc-auth,auth-provider-factory}.ts`                                                                            |
| Auth provider wiring      | `packages/runtime/src/index.ts` (`buildAuthProvider`); `apps/api/src/auth.ts`                                                            |
| DB schema + migrations    | `packages/db/src/schema.ts`, `packages/db/drizzle/`                                                                                      |
| Azure deployment          | `infra/azure/` (Terraform + deploy and access CLIs); runbook `docs/operations/AZURE-DEPLOYMENT.md`                                       |
| Embedding providers       | `packages/rag/src/embeddings/`                                                                                                           |
| Chunking strategies       | `packages/rag/src/chunking/`                                                                                                             |
| Hybrid retrieval (RRF)    | `packages/rag/src/retrieval/`                                                                                                            |
| Connector implementations | `packages/connectors/src/{sharepoint,gdrive,gmail,outlook,git-markdown,ecfr-part4,custom}/`                                              |
| Reranking (optional)      | `packages/rag/src/retrieval/reranker.ts` — off by default (`RERANK_PROVIDER=none`)                                                       |
| Content screen            | `packages/term-screen/` (engine, list-builder CLI); providers by `SCREEN_PROVIDER` in `packages/runtime/src/content-screen.ts`           |
| Neighbor expansion        | `packages/rag/src/retrieval/contextualize.ts`                                                                                            |
| Model prompts             | `packages/rag/src/prompts/*.md` — exact model input: Prettier-ignored, copied to `dist/` by the build (rebuild `@rag/rag` after editing) |
| Ingestion pipeline        | `packages/ingestion/src/pipeline.ts`                                                                                                     |
| HTTP routes               | `apps/api/src/routes/`                                                                                                                   |
| MCP tools                 | `apps/mcp/src/tools/`                                                                                                                    |
| Worker job handlers       | `apps/worker/src/handlers/`                                                                                                              |
| Python parser             | `services/parser-py/app/main.py`                                                                                                         |
| Web chat UI (Next.js)     | `apps/web/` — see `apps/web/AGENTS.md` for auth model and server-only credential rules                                                   |
| Teams bot                 | `apps/teams-bot/` — state in Blob (`src/state.ts`), shared by its replicas                                                               |
| Railway deployment config | `.railway/railway.ts` (Railway IaC; read [operations](operations.md#railway-iac-owns-every-service-variable) before `apply`)             |
| E2E suites                | `tests/e2e/` (`@rag/e2e`, also hosts the eval harness) and `tests/web-e2e/`                                                              |
| Shared test fixtures      | `packages/test-fixtures/`                                                                                                                |

## Nested guides

Subsystem trip-wires live in the nested `AGENTS.md` next to the code. Among them:

- The parser sidecar is a separate process and `PARSER_SECRET` auth is opt-in ([`services/parser-py/AGENTS.md`](../../services/parser-py/AGENTS.md)).
- Graph retries stop after 3 per call and 5 minutes per sync job ([`packages/connectors/AGENTS.md`](../../packages/connectors/AGENTS.md)).
- `CHUNK_SIZE` is capped at 512 under `EMBEDDING_PROVIDER=local` ([`packages/rag/AGENTS.md`](../../packages/rag/AGENTS.md)).
- `scripts/` is a workspace package only so its tests run ([`scripts/AGENTS.md`](../../scripts/AGENTS.md)).
- Migrations, the 768-dimension chain, `REINDEX DATABASE` after a Postgres image change, and the pg-boss schema ([`packages/db/AGENTS.md`](../../packages/db/AGENTS.md)).

## Adding a provider (connector, embedding model, auth strategy)

All three follow the same shape: implement the interface from `@rag/core`, register it in the factory, document env in `env.example`. A new connector also needs a `sourceKindEnum` value **plus** its migration; `custom` is the one kind `createConnector` deliberately rejects. Auth providers must fail closed (return `null`, never throw) and keep env parsing out of core. The full step lists are in the nested guides: [connector](../../packages/connectors/AGENTS.md#adding-a-new-connector), [embedding provider](../../packages/rag/AGENTS.md#adding-a-new-embedding-provider), [auth provider](../../packages/core/AGENTS.md#adding-a-new-auth-provider).

## What needs the most care

These changes are cross-cutting, security-relevant, or expensive to get wrong:

- Retrieval pipeline architecture changes (RRF weights, embedding strategy).
- Auth provider changes (OIDC, JWT, composite) and anything touching `access-control.ts`.
- The sensitivity-label gate (`packages/ingestion/src/{label-gate,classify-document}.ts`, called from `pipeline.ts`) and its query-time twin (`packages/db/src/label-enforcement.ts`, applied by `hybridSearch` and the document reads). Every label a document carries (starting label and every detector escalation) must be allowed by the CURRENT policy; no policy or an empty allow-list indexes and serves nothing; `screen-failed` always refuses; and `LABELS_NEVER_ALLOW` is a ceiling the API cannot move. Any change that admits on one of those paths admits everywhere. Label names are company data and never appear in code, tests or migrations.
- pg-boss job handler orchestration.
- Cross-package API contract changes (`@rag/core` types).
- Drizzle migration authoring: forward-only, with a strictly monotonic journal (see [`packages/db/AGENTS.md`](../../packages/db/AGENTS.md#migrations-are-forward-only)).
