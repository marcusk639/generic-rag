import { NotFoundError, type AuthorizationScope } from "@rag/core";
import { getSource, purgeSource } from "@rag/services";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CoreDeps } from "@rag/runtime";
import { guardToolHandler } from "../tool-error.js";

const inputSchema = z.object({
  sourceId: z
    .string()
    .guid()
    .describe(
      "UUID of the source to permanently delete. All documents, chunks, ingestion history, and pending uploads for this source are removed. This action is irreversible.",
    ),
});

/**
 * Register the `purge_source` tool, which permanently deletes a source and all
 * of its associated data (documents, chunks, ingestion jobs, pending uploads).
 *
 * The tool is scope-aware: a scoped session may only purge sources within its
 * enforced allow-list. An admin session (stdio or an admin-scoped token) may
 * purge any source.
 */
export function registerPurgeSource(
  server: McpServer,
  deps: CoreDeps,
  scope: AuthorizationScope,
): void {
  server.registerTool(
    "purge_source",
    {
      title: "Purge source",
      description:
        "Permanently delete a source and all of its indexed content (documents, chunks, ingestion history, pending uploads). This is irreversible. Use `list_sources` first to confirm the correct source id before calling this tool.",
      inputSchema,
      annotations: {
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    guardToolHandler("purge_source", deps.logger, async ({ sourceId }) => {
      // The service enforces the session scope: an out-of-scope source throws
      // the same NotFoundError as a missing one, before any DB access. The
      // name is resolved first for a friendly confirmation message.
      //
      // Only NotFoundError is caught; any other purge failure is left to
      // `guardToolHandler`, which turns it into a sanitized tool error.
      let source;
      try {
        source = await getSource(deps, scope, sourceId);
        await purgeSource(deps, scope, sourceId);
      } catch (err) {
        if (err instanceof NotFoundError) {
          return {
            content: [{ type: "text", text: `Source ${sourceId} not found.` }],
            isError: true,
          };
        }
        throw err;
      }
      return {
        content: [
          {
            type: "text",
            text: `Source "${source.name}" (${sourceId}) and all its data have been permanently deleted.`,
          },
        ],
        structuredContent: { sourceId, name: source.name, purged: true },
      };
    }),
  );
}
