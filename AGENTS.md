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

- [Architecture](docs/agents/architecture.md): pipeline, ground rules, where things live, adding a provider, what needs the most care
- [Strict compliance mode](docs/agents/compliance-strict-mode.md): every gate `COMPLIANCE_MODE=strict` enforces
- [Operations](docs/agents/operations.md): full commands, local-only docs, Docker image builds, Railway IaC
- [Quality and testing](docs/agents/quality-and-testing.md): hooks, quality gates, test-first rules
- [Database](packages/db/AGENTS.md): migrations, the 768-dimension chain, Postgres hazards, hybrid-search invariants
