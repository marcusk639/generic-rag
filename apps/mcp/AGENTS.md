# AGENTS.md - @rag/mcp

The MCP server, the agent-facing surface (stdio or Streamable HTTP at `/mcp`, chosen by `MCP_TRANSPORT`). Tools are thin adapters over `@rag/services`; repo-wide rules are in [`../../AGENTS.md`](../../AGENTS.md).

- **One tool per file in `src/tools/`, registered from `src/server.ts:buildServer`.** Copy `tools/search-documents.ts` for a new tool: zod input schema, call the service with the session's scope and `caller`, wrap in `guardToolHandler`. Never duplicate search/ask/source logic here.
- **Scope is per server instance, set at build time.** HTTP builds one `McpServer` per session from the credential's resolved scope (`transports/http.ts`, `resolveMcpSession`); a failed authentication yields `DENY_ALL`, never admin. `buildServer` threads `scope`, `consumerId` and `principal` into every tool and into the `documents://{id}` resource.
- **stdio is the only unscoped path.** `src/main.ts` passes `ADMIN_SCOPE` on stdio as an explicit decision (local, spawned, no token). Don't reuse that for anything network-facing.
- **stdout is the protocol on stdio.** Log to stderr only (`main.ts` builds pino with `dest: 2`); never `console.log` or print from tools.
- **Audit channel is fixed to `mcp`** (`server.ts`: `caller = { principal, channel: "mcp" }`). It is not client-supplied; the HTTP API refuses that value from headers for the same reason.
- **Errors never leak.** Wrap every tool handler in `guardToolHandler` and resource handler in `guardResourceHandler` (`src/tool-error.ts`): only `ECHOABLE_ERROR_CODES` (`@rag/core`) keep their message, and `CLIENT_FAULT_CODES` must stay aligned with the sub-500 entries of `STATUS_BY_CODE` in `apps/api/src/error-handler.ts`. `DEPLOYMENT_REFUSAL_CODES` (`SIGNED_URL_UNAVAILABLE`, 501) is the one 5xx that warns without a Sentry event: links being off is a deployment choice, not a fault. `UrlElicitationRequired` is the one `McpError` that must be re-thrown. Pinned by `tools/error-sanitization.test.ts` and `tool-error.test.ts`.
- **HTTP transport hardening** (`transports/http.ts`): auth is required, `Origin` must exactly match `MCP_ALLOWED_ORIGINS` (empty means no browser callers), and sessions are capped by `MCP_MAX_SESSIONS` (503 when full).
- **Tool JSON Schemas are a contract.** `src/tool-schemas.test.ts` snapshots what `tools/list` returns; a zod or SDK bump that changes it should fail there.
- **Tests:** `pnpm --filter @rag/mcp test -- <name>`. Scope behaviour is exercised against the real `@rag/services` with only db/queue faked (`tools/trigger-sync.test.ts`).
