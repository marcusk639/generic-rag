# AGENTS.md

Guidance for coding agents (Codex, Claude Code and others) working in this repository. Claude Code loads it through the one-line root `CLAUDE.md` (`@AGENTS.md`).

A generic Retrieval-Augmented Generation service. Connectors pull files and messages from external sources, a Python parser sidecar converts them to markdown, and the chunker and embedder (768-dim; default Azure OpenAI `text-embedding-3-large`) store them in Postgres + pgvector for hybrid retrieval. The HTTP API and MCP server expose search and ask; the worker runs ingestion as `pg-boss` jobs. `text-embedding-004` is retired: never configure it.

## Commands

```bash
pnpm install && pnpm docker:up            # bootstrap; boot Postgres + Python parser
pnpm test:fresh                           # build, then unit-test: REQUIRED on a fresh clone (tests resolve workspace deps via dist/)
pnpm --filter @rag/<pkg> test -- <name>   # single test in one package
pnpm build && pnpm typecheck && pnpm lint && pnpm format:check
pnpm e2e                                  # end-to-end suites (needs Docker)
pnpm eval                                 # retrieval eval: required before shipping retrieval-affecting changes
pnpm --filter @rag/web dev                # web UI: there is NO root `dev:web` script
```

Full command list and one-off scripts: [operations](docs/agents/operations.md#commands).

## Rules for every task

- **Read the nested `AGENTS.md` next to the code before editing there.** Every app, package, service and test suite has one.
- **Respect the package boundaries.** Contracts live in `@rag/core`; search/ask/source/download logic and its `audit_log` rows live in `@rag/services`, never in a route or tool; database access goes only through `@rag/db`; ingestion is always async via `pg-boss`. Full ground rules: [architecture](docs/agents/architecture.md).
- **Schema, migration, index, pgvector or deploy work:** read [`packages/db/AGENTS.md`](packages/db/AGENTS.md) first. Migrations are forward-only and run from one step before the worker deploys.
- **`COMPLIANCE_MODE=strict` turns every safety gate into a hard startup failure.** Read [strict mode](docs/agents/compliance-strict-mode.md) and `env.example` before changing any embedding, scanning, screening or generation env var.
- **Auth, access control and the sensitivity-label gate are highest care.** Any change that admits on one path admits everywhere; label names never appear in code, tests or migrations. See [what needs the most care](docs/agents/architecture.md#what-needs-the-most-care).
- **Run `railway config plan` and read the diff before `railway config apply`.** `apply` deletes any Railway variable not declared in `.railway/railway.ts`. See [operations](docs/agents/operations.md#railway-iac-owns-every-service-variable).
- **Test-first.** Bug fixes start with a regression test; tests sit next to the source (`foo.ts` → `foo.test.ts`). Hooks enforce Prettier, ESLint, a secret scan and an 800-line file cap. See [quality and testing](docs/agents/quality-and-testing.md).
- **Never edit `.env` files** (the template is `env.example`) **or `pnpm-lock.yaml` by hand** (run `pnpm install`).

## Detailed guides

<<<<<<< HEAD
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
=======
- [Architecture](docs/agents/architecture.md): pipeline, ground rules, where things live, adding a provider, what needs the most care
- [Strict compliance mode](docs/agents/compliance-strict-mode.md): every gate `COMPLIANCE_MODE=strict` enforces
- [Operations](docs/agents/operations.md): full commands, local-only docs, Docker image builds, Railway IaC
- [Quality and testing](docs/agents/quality-and-testing.md): hooks, quality gates, test-first rules
- [Database](packages/db/AGENTS.md): migrations, the 768-dimension chain, Postgres hazards, hybrid-search invariants
>>>>>>> origin/main
