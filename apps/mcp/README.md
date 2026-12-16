# @rag/mcp

Model Context Protocol server for the RAG system. This is the agent-facing
surface — Claude Desktop, IDE agents, and any other MCP-capable client can
search and ask questions against the indexed corpus through this server.

## Transports

Two transports are supported, chosen by `MCP_TRANSPORT`:

| Transport | When to use                                                                           |
| --------- | ------------------------------------------------------------------------------------- |
| `stdio`   | Local agents that spawn the server as a child process (e.g. Claude Desktop). Default. |
| `http`    | Remote/shared deployments. Streamable HTTP per MCP spec, mounted at `/mcp`.           |

For `stdio`, all logs are written to **stderr** because stdout carries the
JSON-RPC protocol frames.

## Running locally

```bash
# build the workspace once
pnpm install
pnpm --filter @rag/mcp build

# stdio (the default — sits idle waiting for a client to attach)
pnpm --filter @rag/mcp start

# HTTP on port 3001
MCP_TRANSPORT=http MCP_HTTP_PORT=3001 pnpm --filter @rag/mcp start
```

For development with hot reload: `pnpm dev:mcp`.

The server expects a Postgres database with the RAG schema applied
(`pnpm db:migrate`) and a running worker for `trigger_sync` jobs to make
progress.

## Claude Desktop configuration

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`
(macOS) or the equivalent path on your OS:

```json
{
  "mcpServers": {
    "rag": {
      "command": "node",
      "args": ["/absolute/path/to/rag-system/apps/mcp/dist/main.js"],
      "env": {
        "DATABASE_URL": "postgres://rag:rag@localhost:5432/rag",
        "EMBEDDING_PROVIDER": "azure-openai",
        "EMBEDDING_MODEL": "text-embedding-3-large",
        "EMBEDDING_DIMENSIONS": "768",
        "AZURE_OPENAI_ENDPOINT": "https://<resource>.openai.azure.com",
        "AZURE_OPENAI_EMBEDDING_DEPLOYMENT": "<embedding-deployment>",
        "AZURE_OPENAI_API_VERSION": "2024-10-21",
        "AZURE_OPENAI_REGION": "eastus2",
        "AZURE_OPENAI_DEPLOYMENT_TYPE": "standard",
        "AZURE_OPENAI_API_KEY": "your-key",
        "EGRESS_ALLOWED_HOSTS": "<resource>.openai.azure.com",
        "PARSER_URL": "http://localhost:8000",
        "API_TOKENS": "ignored-but-required-by-config-schema",
        "MCP_TRANSPORT": "stdio",
        "GENERATION_PROVIDER": "azure-openai",
        "GENERATION_MODEL": "gpt-5.4-mini"
      }
    }
  }
}
```

These are the Azure OpenAI defaults from `env.example`. The embedding values must
match what the worker indexed with (embeddings are immutable per model); for a
Gemini index use `EMBEDDING_PROVIDER=gemini`, `EMBEDDING_MODEL=gemini-embedding-001`
and `GEMINI_API_KEY` in place of the embedding values above. `GENERATION_MODEL`
is also the Azure deployment name unless `AZURE_OPENAI_GENERATION_DEPLOYMENT` is
set. Leave out the two `GENERATION_*` lines to run without generation (`ask`
then returns `isError`).

Restart Claude Desktop. The `rag` server should appear with six tools and a
`documents://{id}` resource template.

## Tools

### `search_documents`

Hybrid (dense vector + sparse BM25) search across all ingested documents.
Returns ranked chunks with citation metadata.

| Input       | Type                               | Notes                                                     |
| ----------- | ---------------------------------- | --------------------------------------------------------- |
| `query`     | string                             | Required.                                                 |
| `topK`      | int, 1–50                          | Default `DEFAULT_TOP_K` (12). Screening can return fewer. |
| `sourceIds` | uuid[]                             | Optional. Restrict to specific sources.                   |
| `filter`    | Record<string, string \| string[]> | Optional. Matches against document metadata.              |

Structured output: `{ results: RetrievalResult[] }`.

### `get_document`

Fetch the full normalized markdown of a single document by id. Use after
`search_documents` to pull surrounding context.

| Input        | Type | Notes     |
| ------------ | ---- | --------- |
| `documentId` | uuid | Required. |

### `list_sources`

List every registered ingestion source. No inputs. Returns
`{ sources: { id, kind, name, lastSyncedAt }[] }`.

### `trigger_sync`

Enqueue a background ingestion job (returns the pg-boss job id).

| Input      | Type                        | Notes                    |
| ---------- | --------------------------- | ------------------------ |
| `sourceId` | uuid                        | Required.                |
| `mode`     | `"full"` \| `"incremental"` | Default `"incremental"`. |

### `purge_source`

Permanently delete a source and everything indexed from it (documents, chunks,
ingestion history, pending uploads). Irreversible. The session's scope applies:
an out-of-scope source reports "not found", like a missing one.

| Input      | Type | Notes     |
| ---------- | ---- | --------- |
| `sourceId` | uuid | Required. |

### `ask`

Retrieve + generate. Returns a cited answer. Requires
`GENERATION_PROVIDER` + `GENERATION_MODEL` to be configured; otherwise
returns `isError`.

| Input       | Type                               | Notes                                                                                                |
| ----------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `question`  | string                             | Required.                                                                                            |
| `topK`      | int, 1–30                          | Default `DEFAULT_TOP_K` (12).                                                                        |
| `sourceIds` | uuid[]                             | Optional source restriction.                                                                         |
| `filter`    | Record<string, string \| string[]> | Optional metadata filter.                                                                            |
| `history`   | `{ role, content }[]`              | Optional prior turns, oldest first. Used only to rewrite a follow-up into a standalone search query. |

Structured output: `{ answer, citations, retrievedCount, reviewStatus, disclaimer, answerId, citationWarnings }`.

## Resources

| URI template       | Description                                           |
| ------------------ | ----------------------------------------------------- |
| `documents://{id}` | Read a single document by uuid; returned as markdown. |

## Environment

This app reads its configuration via `@rag/core`'s `loadConfig()`. The
relevant env vars are documented in the repo-root `env.example`. The
MCP-specific ones are:

- `MCP_TRANSPORT` — `stdio` (default) or `http`
- `MCP_HTTP_PORT` — listening port when transport is `http` (default `3001`)
- `LOG_LEVEL` — pino level (default `info`)
