# rag-system — New Machine Setup

RAG API + MCP server + worker + web UI. TypeScript pnpm monorepo.

## Prerequisites

| Tool           | Version | Install                                                     |
| -------------- | ------- | ----------------------------------------------------------- |
| Node.js        | ≥20     | `brew install node` or [nvm](https://github.com/nvm-sh/nvm) |
| pnpm           | ≥9      | `npm install -g pnpm`                                       |
| Docker Desktop | latest  | [docker.com](https://docker.com)                            |
| Python         | 3.12    | `brew install python@3.12`                                  |

## Clone & Install

```bash
git clone <repository-url> rag-system
cd rag-system
pnpm install
```

## Environment

```bash
cp env.example .env
# Fill in values — see inline docs in env.example
```

Key secrets (keep them in your team's secret store):

| Variable                                             | Source                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AZURE_OPENAI_API_KEY`                               | Azure portal, your Azure OpenAI resource → Keys and Endpoint. Used by the default embedding and generation providers (`azure-openai`); leave it empty with `AZURE_OPENAI_AUTH=managed-identity` (startup refuses a value). Setup: [docs/operations/AZURE-OPENAI-EMBEDDINGS.md](docs/operations/AZURE-OPENAI-EMBEDDINGS.md) |
| `API_TOKENS`                                         | Generated: `openssl rand -hex 32` per token (comma-separated; see `env.example`)                                                                                                                                                                                                                                           |
| `API_PRINCIPALS`                                     | JSON list of scoped tokens; format and examples in `env.example`                                                                                                                                                                                                                                                           |
| `PARSER_SECRET`                                      | Any random string you set                                                                                                                                                                                                                                                                                                  |
| `DATABASE_URL`                                       | Local: auto-set by Docker. Production: your managed Postgres (needs the `vector` extension)                                                                                                                                                                                                                                |
| `MS_CLIENT_ID` / `MS_TENANT_ID` / `MS_CLIENT_SECRET` | Azure Entra app registration                                                                                                                                                                                                                                                                                               |
| `OPENAI_API_KEY`                                     | OpenAI dashboard (if using OpenAI embeddings)                                                                                                                                                                                                                                                                              |
| `GEMINI_API_KEY`                                     | Google AI Studio (only if you select `gemini` embeddings or generation)                                                                                                                                                                                                                                                    |

> **Upgrading a non-Azure deployment (breaking).** Embeddings and generation now default to `azure-openai`, and
> `docker/compose.prod.yml` defaults `GENERATION_PROVIDER` to it. A Gemini, OpenAI, Claude or local deployment must
> set `EMBEDDING_PROVIDER` and `GENERATION_PROVIDER` explicitly (`GENERATION_PROVIDER=` empty for search-only), or
> startup fails asking for `AZURE_OPENAI_*` variables. Details:
> [AZURE-OPENAI-EMBEDDINGS.md](docs/operations/AZURE-OPENAI-EMBEDDINGS.md).

## Start (local dev)

```bash
# 1. Start Postgres + Python parser sidecar
pnpm docker:up

# 2. Apply DB migrations (first time only, or after schema changes)
pnpm db:migrate

# 3. Run services (each in a separate terminal)
pnpm dev:api       # HTTP API  → localhost:3000
pnpm dev:worker    # Ingestion worker
pnpm dev:mcp       # MCP server (stdio)
pnpm --filter apps/web dev  # Web UI → localhost:3001
```

## Verify

```bash
curl http://localhost:3000/health
# → {"status":"ok"}
```

## Deployment

Each app ships a Dockerfile (`apps/{api,mcp,worker,web,teams-bot}/Dockerfile`, `services/parser-py/Dockerfile`). Deploy order matters on a schema-changing release:

- Run the migrations first, as a separate step before the worker starts: `node node_modules/@rag/db/dist/migrate.js` in the worker image. Never run it from api/mcp.
- Deploy the worker, then api/mcp.

`API_PRINCIPALS` or `API_TOKENS` must be set before the API accepts requests.

## Useful commands

```bash
pnpm db:studio        # Drizzle Studio — browse DB
pnpm docker:logs      # Tail Postgres + parser logs
pnpm test             # All tests
pnpm typecheck        # Type check all packages
pnpm eval             # Retrieval eval harness
```

## Notes

- `.env` is gitignored — never commit it
- Parser runs as a Docker sidecar; if parsing fails, check `docker ps` and `pnpm docker:logs`
- See `AGENTS.md` for full architectural context
