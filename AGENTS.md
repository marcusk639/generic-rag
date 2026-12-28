# AGENTS.md

This file provides guidance to coding agents (Codex, Claude Code and others) working in this repository. Claude Code reads it directly; there is no `CLAUDE.md`.

## What this repo is

A generic Retrieval-Augmented Generation (RAG) service. The mental model:

1. **Connectors** pull files/messages from external sources (SharePoint, Google Drive, Gmail, Outlook, a local git markdown clone, and the eCFR bulk-XML mirror).
2. The **Python parser sidecar** converts every format (`.docx`, `.pdf`, `.xlsx`, `.html`, `.md`, `.doc`, etc.) to clean markdown + structured metadata.
3. The **chunker** splits markdown into ~800-token chunks respecting headings/lists/code blocks.
4. The **embedder** generates 768-dim vectors (Azure OpenAI `text-embedding-3-large` at `EMBEDDING_DIMENSIONS=768` by default; `local` ONNX, Gemini `gemini-embedding-001` and OpenAI also ship). ⚠ `text-embedding-004` is **retired** — never configure it.
5. **Postgres + pgvector** stores chunks, embeddings, and a tsvector index for hybrid (dense + sparse) retrieval.
6. The **API** and **MCP server** expose search/ask endpoints. The MCP server is the agent-facing surface.
7. The **worker** runs ingestion asynchronously via `pg-boss` jobs.

## Common commands

```bash
pnpm install                  # bootstrap workspace
pnpm docker:up                # boot Postgres + Python parser locally
pnpm docker:down              # stop the local stack
pnpm docker:logs              # tail Postgres + parser logs
pnpm db:generate              # generate Drizzle SQL from schema changes
pnpm db:migrate               # apply migrations
pnpm db:studio                # open Drizzle Studio
pnpm dev:api                  # run HTTP API (port 3000)
pnpm dev:mcp                  # run MCP server (stdio by default)
pnpm dev:worker               # run ingestion worker
pnpm build                    # build all packages + apps
pnpm lint                     # workspace-wide lint
pnpm format:check             # prettier --check . (what the pre-commit hook enforces)
pnpm typecheck                # workspace-wide tsc --noEmit
pnpm test                     # workspace-wide vitest
pnpm test:fresh               # build then unit-test (e2e excluded) — REQUIRED on a fresh clone (tests resolve workspace deps via dist/)
pnpm e2e                      # end-to-end tests (@rag/e2e, in tests/e2e/)
pnpm eval                     # retrieval evaluation harness (@rag/e2e)
pnpm eval:real                # eval harness against real providers (needs API keys)
pnpm eval:gold                # eval against the curated gold set (docs/evaluation/EVAL-GOLD-SET-GUIDE.md)
pnpm gen:parser-types         # regenerate parser TS types from the live parser's OpenAPI schema
pnpm --filter @rag/<pkg> test -- <name>   # single test in one package
pnpm --filter @rag/web dev    # web UI — there is NO root `dev:web` script
```

One-off scripts that have no package.json entry:

```bash
HF_CACHE_DIR=<path> EMBEDDING_MODEL=<model> node_modules/.bin/tsx scripts/warm-model.ts   # pre-download local ONNX weights
npx tsx scripts/reembed-chunks.ts                                          # re-embed after an embedding-model change
./scripts/reembed-and-stream.sh                                            # re-embed + watch progress
```

## Architectural ground rules

- **TypeScript is primary.** Python lives only in `services/parser-py/` because the document-parsing ecosystem there is materially better. Do not creep Python into other services.
- **All cross-package contracts live in `@rag/core`.** Connectors, parsers, embedders, and chunkers all implement interfaces defined there. Adding a provider = implement the interface, register it in the factory.
- **Business logic is transport-agnostic in `@rag/services`.** The service functions take a structural `ServiceDeps` and are shared by both the HTTP API and the MCP server — never duplicate search/ask logic in a route or tool. The full surface (`packages/services/src/index.ts`): `searchDocuments` / `askQuestion` / `askQuestionStream` (each takes the caller's `AuditCaller` and writes the `audit_log` row itself, including for a refused or failed request; a route or tool never builds a row); `createSource` / `getSource` / `listPublicSources` / `triggerSync` / `purgeSource` / `stageUpload` / `setPermissionEnforcement` (each takes the caller's `AuthorizationScope`; source-level access is decided only here, never in a route or tool); `getDocumentById`; `getDocumentDownload` / `getDocumentDownloadLink` (each takes the caller's `AuthorizationScope` and `AuditCaller` and writes its own `audit_log` row, endpoint `download` / `download_link`); `submitAnswerFeedback`.
- **The shared dependency graph is built once via `@rag/runtime`.** `buildCoreDeps(config, logger)` wires the DB pool, embedder, retriever, queue, and optional generator (plus a hardened idempotent `close()`). The three backend apps (api/mcp/worker) boot through `bootCore(config, logger)`, which adds the startup asserts (embedding dimensions, required indexes) around it; api and mcp use `CoreDeps` as-is (no app `deps.ts`), and the worker layers its own resources on with `buildWorkerDeps`. The other two apps consume the HTTP API instead and never touch `CoreDeps`: `apps/web` (Next.js frontend — see `apps/web/AGENTS.md`) and `apps/teams-bot` (Microsoft Teams bot, Entra SSO + Adaptive Cards; its replicas share sign-in state and history in Blob, `BOT_STATE_CONTAINER_URL`).
- **Database access goes through `@rag/db`.** Apps and packages never import `pg`/`drizzle-orm` directly — they import typed query functions.
- **Authentication is a pluggable `AuthProvider` in `@rag/core`.** Apps don't hand-roll token checks — they call `buildAuthProvider(config, logger)` (`@rag/runtime`), which returns an `AuthProvider` (`authenticate(credential) → Principal | null`). Strategies: `static-token`, `oidc`, `composite` (default; static tried first, then OIDC), selected via `AUTH_PROVIDER`. The downstream authorization contract (`Principal` → `AuthorizationScope` → scope-threaded retrieval) is unchanged — this sits in front of `resolvePrincipal`, it does not replace the scope machinery. The core has zero IdP-specific (e.g. Entra) code.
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
| Railway deployment config | `.railway/railway.ts` (Railway IaC; see the trip-wire below before running `railway config apply`)                                       |
| E2E suites                | `tests/e2e/` (`@rag/e2e`, also hosts the eval harness) and `tests/web-e2e/`                                                              |
| Shared test fixtures      | `packages/test-fixtures/`                                                                                                                |

## Adding a provider (connector, embedding model, auth strategy)

All three follow the same shape: implement the interface from `@rag/core`, register it in the factory, document env in `env.example`. A new connector also needs a `sourceKindEnum` value **plus** its migration; `custom` is the one kind `createConnector` deliberately rejects. Auth providers must fail closed (return `null`, never throw) and keep env parsing out of core. The full step lists are in the nested guides: [connector](packages/connectors/AGENTS.md#adding-a-new-connector), [embedding provider](packages/rag/AGENTS.md#adding-a-new-embedding-provider), [auth provider](packages/core/AGENTS.md#adding-a-new-auth-provider).

## Things that will trip you up

- **Some docs are local-only.** Security-sensitive docs (`docs/KNOWN-ISSUES.md`, `docs/operations/{DEPLOYMENT,BACKUP-AND-RECOVERY,ACCESS-CONTROL,…}.md`, `docs/launch/`, most of `docs/compliance/`) are listed in `.gitignore` and absent from clones; links to them below only resolve on the owner's machine. `check-docs` accepts a missing link target only if it is gitignored.
- **Docker builds fail with `ERR_PNPM_CATALOG_ENTRY_NOT_FOUND_FOR_SPEC` when a dependency leaks a `catalog:` spec.** Some packages are published with `"<name>": "catalog:"` left in their own `devDependencies`, pointing at their upstream monorepo's catalog. `pnpm install` and the build ignore them, but `pnpm deploy` does not, so the api, mcp, teams-bot and worker image builds fail at the `pnpm --filter … deploy --prod` step while local dev keeps working. The fix is a placeholder entry per leaked name under `catalog:` in [`pnpm-workspace.yaml`](pnpm-workspace.yaml); its comment lists the current leaks (`vite-plus` from `gpt-tokenizer`, nine names from the Sentry CLI package `sentry`, which `packages/runtime` reaches through `@sentry/node`) and the command that finds new ones. After bumping any of those, re-run that command and reproduce an image build's step locally with `pnpm --filter @rag/worker deploy --prod <empty-dir>`.
- **`.railway/railway.ts` owns every Railway service variable, not just the ones it lists values for.** It was generated by `railway config pull --variables managed` and declares each service's build, health check, pre-deploy step and variable names. Each variable is `preserve()`, so `railway config apply` keeps the value Railway holds, and no secret is in the file. But a variable added only in the Railway dashboard is not in the file, so the next `apply` treats it as drift and deletes it (`plan` marks the deletion as destructive): add its name to the service's `env` first. Always run `railway config plan` and read the diff before `apply`. Both commands need the root dev dependency `railway` (the `railway/iac` SDK) and a checkout linked with `railway link --project generic-rag --environment production`.
- **`pnpm test` fails on a fresh clone.** Tests resolve workspace packages via their built `dist/` entry points, so an unbuilt checkout errors with `Failed to resolve entry for package "@rag/core"`. Run `pnpm test:fresh` (or `pnpm -r build` first). CI builds before testing, so this only bites locally.
- **Database and Postgres operations have their own trip-wires**, kept in [`packages/db/AGENTS.md`](packages/db/AGENTS.md): migrations run from a single migrate step before the worker deploys (deploy the worker first; never run it from api/mcp, and every app crash-loops on an unmigrated DB), `chunks.embedding` is a fixed `vector(768)`, `REINDEX DATABASE` must run after any Postgres image change, and pg-boss must never point at the legacy `pgboss` schema. Read it before any schema, migration, index or deploy work.
- **`COMPLIANCE_MODE=strict` makes every safety layer mandatory**, and each gate below is a hard failure, never a degraded mode. `client-data` is the deprecated name, still read as `strict` with a boot warning. The authoritative annotations are in `env.example`; read it before changing any embedding, scanning, screening or generation env var.
  - **DPA on record.** A `docs/compliance/vendor-dpa-<vendor>.md` must exist (startup checks the file exists, not its content). `EGRESS_ALLOWED_HOSTS` stays blank unless a signed DPA covers each listed host; that rule is documented, not enforced.
  - **Content scanning.** `CONTENT_SCAN_PROVIDER=none` is refused, and the worker refuses a scanner URL that isn't self-hosted.
  - **Pattern sets.** `SENSITIVE_PATTERN_SETS` must be set explicitly on api, mcp and worker, so a changed default can't narrow detection.
  - **Embeddings.** Only `local` or `azure-openai`.
    - `local` refuses runtime HuggingFace downloads, so weights are pre-warmed at image build (`scripts/warm-model.ts`). It needs `HF_CACHE_DIR` naming a durable path: `LocalEmbeddingProvider`'s **constructor** throws without it (`packages/rag/src/embeddings/local.ts`), so an empty-string compose override is as bad as unset.
    - `azure-openai` needs a passing vendor approval record, and every search/ask question is screened for sensitive data (`SENSITIVE_PATTERN_SETS`) before it is embedded. Documents are screened at ingestion. Setup: `docs/operations/AZURE-OPENAI-EMBEDDINGS.md`.
  - **Generation.** `azure-openai` generation must pass the approval record's `generation` block. Any other provider with a `GENERATION_BASE_URL` on an Azure OpenAI host or an AI gateway host (`*.ai.gateway.azure.com`, `*.azure-api.net`, `*.azure-api.us`) is refused, so the record can't be bypassed. No provider routes generation through a gateway yet. Other hosted generation vendors are not refused: their host must be on `EGRESS_ALLOWED_HOSTS` and a `vendor-dpa-*.md` must exist, but which vendor the DPA covers is not checked.
  - **Reranking.** Every hosted reranker is refused; `RERANK_PROVIDER` must be `none`.
  - **Protected-term screen.** `SCREEN_PROVIDER=none` and `SCREEN_INGEST_MODE=report` are refused, and `protected-terms` with no active entries fails startup.
  - **Sensitive-data policy.** Forced to `block` for generation and search, whatever `GENERATION_SENSITIVE_POLICY` says.
- **Subsystem trip-wires live in the nested `AGENTS.md` next to the code**, and every app, package, service and test suite has one — read it before editing there. Among them: the parser sidecar is a separate process and `PARSER_SECRET` auth is opt-in ([`services/parser-py/AGENTS.md`](services/parser-py/AGENTS.md)); Graph retries stop after 3 per call and 5 minutes per sync job ([`packages/connectors/AGENTS.md`](packages/connectors/AGENTS.md)); `CHUNK_SIZE` is capped at 512 under `EMBEDDING_PROVIDER=local` ([`packages/rag/AGENTS.md`](packages/rag/AGENTS.md)); `scripts/` is a workspace package only so its tests run ([`scripts/AGENTS.md`](scripts/AGENTS.md)).
- **Client auth config fails loud by design.** `AUTH_PROVIDER=oidc` with no `OIDC_ISSUER`/`OIDC_AUDIENCE` throws at startup. `composite` (the default) tries static tokens first, then OIDC; with no `OIDC_*` set it behaves exactly like the legacy static-token setup. An empty token allow-list throws at construction — a misconfigured deployment never silently accepts everything.

## Conventions enforced mechanically

Repo-committed (every contributor gets these via `pnpm install` → husky):

- Pre-commit: prettier + eslint on staged files (lint-staged), secret scan (`scripts/check-secrets.mjs`), 800-line file cap (`scripts/check-file-sizes.mjs`).
- Pre-push: `pnpm -r build && pnpm -r --filter '!@rag/*e2e' run test` (both `@rag/e2e` and `@rag/web-e2e` are excluded — it needs Docker and runs via `pnpm e2e` / CI instead), skipped when `.test-passed` matches HEAD.
- Do not edit `.env` files — the template lives at `env.example`.
- Do not edit `pnpm-lock.yaml` by hand — run `pnpm install` to update.

## Quality gates

Mechanically enforced (pre-commit hook — see `scripts/check-file-sizes.mjs` and `scripts/check-secrets.mjs`):

- **800-line hard cap** per source file. The hook blocks commits that stage a violating file. `packages/db/src/queries.ts` is grandfathered; shrink it, never extend the grandfather list.
- **No secrets in source.** API keys, tokens, and private-key blocks block the commit. Secrets belong in `.env` (template: `env.example`).

Advisory targets (not hook-enforced — reviewer judgment):

- 200–400 lines is the healthy file size; approaching 800 means split by responsibility.
- Functions under ~50 lines; nesting under 4 levels.
- Validate all external input at boundaries with zod (repo convention).
- Log via pino, never `console.*` (eslint warns on this already).

## Test-driven development

New features and bug fixes in this repo are test-first:

1. Write the failing test next to the source file (`foo.ts` → `foo.test.ts` in the same directory — colocation is the repo convention).
2. Run it and confirm it fails for the right reason: `pnpm --filter @rag/<pkg> test -- <name>`.
3. Implement the minimal change to pass. Refactor after green.

Repo-specific expectations:

- Bug fixes MUST start with a regression test reproducing the bug.
- Do not use `--passWithNoTests` to dodge coverage for new packages — `packages/test-fixtures` is the only existing gap, don't add more.
- Connector changes: unit-test cursor/pagination/delta logic directly; the e2e suite only covers connectors black-box.
- Retrieval-affecting changes (chunking, embeddings, RRF, parser, prompts) additionally require the eval harness: run `pnpm eval` before shipping.

---

## Effort calibration for this repo

Which changes need the most care. This section records only what is
_repo-specifically_ risky.

Highest care (cross-cutting, security-relevant, or expensive to get wrong):

- Retrieval pipeline architecture changes (RRF weights, embedding strategy)
- Auth provider changes (OIDC, JWT, composite) and anything touching `access-control.ts`
- The sensitivity-label gate (`packages/ingestion/src/{label-gate,classify-document}.ts`, called from `pipeline.ts`) and its query-time twin (`packages/db/src/label-enforcement.ts`, applied by `hybridSearch` and the document reads) — every label a document carries (starting label and every detector escalation) must be allowed by the CURRENT policy, no policy or an empty allow-list indexes and serves nothing, `screen-failed` always refuses, and `LABELS_NEVER_ALLOW` is a ceiling the API cannot move. Any change that admits on one of those paths admits everywhere; label names are company data and never appear in code, tests or migrations
- pg-boss job handler orchestration
- Cross-package API contract changes (`@rag/core` types)
- Drizzle migration authoring — migrations are **forward-only** and the journal's `when` must be strictly monotonic (this repo has hit a non-monotonic-timestamp bug before)

Standard care (clear pattern to follow, real judgment calls):

- New connector implementation (follow the connector/ pattern; see [`packages/connectors/AGENTS.md`](packages/connectors/AGENTS.md#adding-a-new-connector))
- New MCP tool (follow the tools/ pattern)
- Vitest e2e spec authoring

Mechanical (a sibling exists to copy):

- Zod schema boilerplate for new entities
- Pino log statement additions
- New Fastify route (copy from routes/ pattern)
- Python parser endpoint expansion (copy from parse endpoint pattern)
