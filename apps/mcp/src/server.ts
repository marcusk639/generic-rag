import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type AuthorizationScope,
  type Principal,
  ValidationError,
} from "@rag/core";
import { type AuditCaller, getDocumentById } from "@rag/services";
import type { Logger } from "pino";
import type { CoreDeps } from "@rag/runtime";
import { registerSearchDocuments } from "./tools/search-documents.js";
import { registerGetDocument } from "./tools/get-document.js";
import { registerGetOriginalFile } from "./tools/get-original-file.js";
import { registerListSources } from "./tools/list-sources.js";
import { registerTriggerSync } from "./tools/trigger-sync.js";
import { registerPurgeSource } from "./tools/purge-source.js";
import { registerAsk } from "./tools/ask.js";
import { guardResourceHandler } from "./tool-error.js";

/**
 * Handler for the `documents://{id}` resource, guarded so an unexpected
 * failure (a dead pool, a pg error carrying the connection string) cannot
 * reach the client.
 *
 * Exported for direct testing: unlike a tool, a resource callback has no
 * result envelope, so the SDK forwards whatever it throws straight into the
 * JSON-RPC error message (see `guardResourceHandler`).
 *
 * The two expected refusals are typed rather than bare `Error`s so the guard
 * recognizes them as client faults and keeps their messages — a bare Error
 * would be correctly genericized and the agent would lose the "not found"
 * signal entirely.
 */
export function buildDocumentResourceHandler(
  deps: CoreDeps,
  scope: AuthorizationScope,
  logger: Logger,
) {
  return guardResourceHandler(
    "documents",
    logger,
    async (uri: URL, { id }: { id?: string | string[] }) => {
      const docId = Array.isArray(id) ? id[0] : id;
      if (!docId) {
        throw new ValidationError("documents:// resource requires an id");
      }
      // Confidentiality boundary (P1b), enforced by the service: a document
      // outside the session's source set throws the same NotFoundError as a
      // missing id, so the forbidden case is indistinguishable and the markdown
      // body is never returned.
      const doc = await getDocumentById(deps, docId, scope);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: doc.markdown,
          },
        ],
      };
    },
  );
}

/**
 * Build a fully configured McpServer instance. The same builder is used by
 * both transports (stdio and Streamable HTTP). The HTTP transport calls this
 * once per session so each session gets an isolated server, mirroring the
 * pattern in the SDK's official Streamable HTTP example.
 *
 * `scope` is the MANDATORY retrieval authorization scope for THIS server
 * instance, derived from the caller's token (HTTP) or the explicit trusted
 * decision for stdio. It is threaded into the search/ask tools so they enforce
 * the principal's allowed sources. HTTP builds one server per session so the
 * scope is per-token; stdio passes ADMIN_SCOPE (see startStdio / main.ts).
 */
export function buildServer(opts: {
  deps: CoreDeps;
  logger: Logger;
  scope: AuthorizationScope;
  /**
   * The consumer whose generation prompt `ask` uses, from the session's
   * verified principal; `null` = native (always the case for stdio).
   */
  consumerId: string | null;
  /**
   * Who the session's verified credential is, recorded on its `audit_log` rows;
   * `null` is the deny-all session. Never decides access: `scope` does.
   */
  principal: Principal | null;
}): McpServer {
  const { deps, logger, scope, consumerId, principal } = opts;
  const caller: AuditCaller = { principal, channel: "mcp" };

  const server = new McpServer({
    name: "rag",
    version: "0.1.0",
  });

  // Tools — every tool receives the enforced authorization scope.
  registerSearchDocuments(server, deps, scope, caller);
  registerGetDocument(server, deps, scope);
  registerGetOriginalFile(server, deps, scope, caller);
  registerListSources(server, deps, scope);
  registerTriggerSync(server, deps, scope);
  registerPurgeSource(server, deps, scope);
  registerAsk(server, deps, scope, consumerId, caller);

  // Resource: documents://{id} — agents can read a single document by id
  // without going through the get_document tool. Useful for embedding in
  // prompts via resource references.
  server.registerResource(
    "document",
    new ResourceTemplate("documents://{id}", { list: undefined }),
    {
      title: "Document",
      description:
        "A single indexed document, addressed by its UUID. Returns the parsed markdown body. Pair with search_documents results to fetch full context for top hits.",
      mimeType: "text/markdown",
    },
    buildDocumentResourceHandler(deps, scope, logger),
  );

  logger.info(
    {
      tools: [
        "search_documents",
        "get_document",
        "get_original_file",
        "list_sources",
        "trigger_sync",
        "purge_source",
        "ask",
      ],
      resources: ["documents://{id}"],
    },
    "MCP server built",
  );

  return server;
}
