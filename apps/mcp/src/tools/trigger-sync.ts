import { z } from "zod";
import { NotFoundError, type AuthorizationScope } from "@rag/core";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getSource, triggerSync } from "@rag/services";
import type { CoreDeps } from "@rag/runtime";
import { guardToolHandler } from "../tool-error.js";

const inputSchema = {
  sourceId: z
    .string()
    .guid()
    .describe(
      "Id of the source to sync (from list_sources). Each source is dedup-guarded — calling this while a sync for the same source is pending or running returns an error rather than queueing a duplicate.",
    ),
  mode: z
    .enum(["full", "incremental"])
    .optional()
    .describe(
      'Sync strategy. "incremental" (default) uses the stored cursor and only pulls changes since the last successful sync — fast, cheap, the right default. "full" wipes the cursor and re-enumerates everything in the source — use only when you suspect drift or after schema/config changes.',
    ),
};

export function registerTriggerSync(
  server: McpServer,
  deps: CoreDeps,
  scope: AuthorizationScope,
): void {
  server.registerTool(
    "trigger_sync",
    {
      title: "Trigger source sync",
      description:
        "Enqueue a background ingestion job that re-pulls documents from a source, parses them, chunks, embeds, and stores. Returns immediately with the pg-boss job id; sync runs asynchronously in the worker process. This is the correct way to refresh content — never block on sync inside a conversation. Use `list_sources` first to discover ids and check when each source was last synced. A scoped session may only sync sources within its allow-list.",
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    guardToolHandler(
      "trigger_sync",
      deps.logger,
      async ({ sourceId, mode }) => {
        // The service enforces the session scope: a scoped session cannot
        // force a sync (Graph-quota and embedding-cost consuming) against a
        // source outside its allow-list, and gets the same NotFoundError a
        // missing id gets, so it cannot confirm the source exists. The name is
        // resolved first for the success message; triggerSync is the sole
        // writer of ingestion_jobs (C2a).
        //
        // Only NotFoundError is caught. Other failures are left to
        // `guardToolHandler`: SyncAlreadyRunningError still surfaces as a
        // tool error carrying its own message (SYNC_ALREADY_RUNNING is a
        // client fault), while anything else is sanitized.
        let source;
        let result;
        try {
          source = await getSource(deps, scope, sourceId);
          result = await triggerSync(deps, scope, {
            sourceId,
            mode: mode ?? "incremental",
          });
        } catch (err) {
          if (err instanceof NotFoundError) {
            return {
              content: [
                { type: "text", text: `Source ${sourceId} not found.` },
              ],
              isError: true,
            };
          }
          throw err;
        }
        const { jobId, ingestionId, mode: resolvedMode } = result;
        return {
          content: [
            {
              type: "text",
              text: `Enqueued ${resolvedMode} sync for "${source.name}" (jobId=${jobId}, ingestionId=${ingestionId}). The worker will process it shortly; poll list_sources to see when lastSyncedAt updates.`,
            },
          ],
          structuredContent: {
            jobId,
            ingestionId,
            sourceId,
            mode: resolvedMode,
          },
        };
      },
    ),
  );
}
