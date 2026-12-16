import {
  ECHOABLE_ERROR_CODES,
  ObjectStoreError,
  objectStoreFailureLogFields,
  RagError,
} from "@rag/core";
import { captureException } from "@rag/runtime";
import {
  ElicitRequestURLParamsSchema,
  ErrorCode,
  McpError,
  UrlElicitationRequiredError,
  type CallToolResult,
  type ElicitRequestURLParams,
} from "@modelcontextprotocol/sdk/types.js";
import type { Logger } from "pino";
import { ZodError } from "zod";

// The audited showable-message set lives in `@rag/core` as
// `ECHOABLE_ERROR_CODES`, because `apps/api/src/error-handler.ts` enforces the
// same list and a security allow-list duplicated per transport drifts. The
// rationale, and what must stay out of it, is documented there.

/**
 * `RagError.code`s that describe a fault in the *call* rather than in the
 * server — the agent sent something wrong, asked for something absent, or hit
 * a deliberate policy refusal. These are logged at `warn` and not reported to
 * Sentry; every other code is treated as a server fault.
 *
 * This is the MCP-side expression of the same split `STATUS_BY_CODE` encodes in
 * `apps/api/src/error-handler.ts` (exactly its sub-500 entries: 400, 403, 404,
 * 409, 413, 422). MCP has no status codes, so only the fault attribution survives
 * the translation. Keep the two aligned when adding a `RagError` subclass. The
 * one 5xx code that is not a server fault is in {@link DEPLOYMENT_REFUSAL_CODES}.
 */
export const CLIENT_FAULT_CODES = new Set([
  "VALIDATION_ERROR",
  "FORBIDDEN",
  "NOT_FOUND",
  "SYNC_ALREADY_RUNNING",
  "COMPLIANCE_VIOLATION",
  "OBJECT_NOT_FOUND",
  "ORIGINAL_TOO_LARGE",
]);

/**
 * 5xx codes that are neither the caller's fault nor a server fault: the
 * deployment chose not to offer the capability. `SIGNED_URL_UNAVAILABLE` (501
 * in `STATUS_BY_CODE`) is returned on every `delivery: "link"` call when links
 * are off, which is the default, so treating it as a fault would log at
 * `error` and send a Sentry event per agent call. These are logged at `warn`
 * and not reported, like a client fault, but stay out of
 * {@link CLIENT_FAULT_CODES} so the resource guard still answers with
 * `InternalError` rather than blaming the request's parameters.
 */
export const DEPLOYMENT_REFUSAL_CODES = new Set(["SIGNED_URL_UNAVAILABLE"]);

/** Warn-and-skip-Sentry: a client fault or a deployment refusal. */
function isQuietRefusal(code: string): boolean {
  return CLIENT_FAULT_CODES.has(code) || DEPLOYMENT_REFUSAL_CODES.has(code);
}

/**
 * The one throw the TOOL guard must not fold into an `isError` result. The
 * SDK's tool path deliberately re-throws an `McpError` coded
 * `UrlElicitationRequired` (`server/mcp.js:176-179`, SDK 1.32.1) so the client
 * can run the URL-elicitation flow; returning a result instead would silently
 * break that flow for any tool that uses it.
 *
 * The caught error is never passed through as-is. Whoever constructs an
 * `McpError` chooses its message and `data`, so forwarding it would reopen the
 * leak this guard exists to close. Instead a fresh
 * `UrlElicitationRequiredError` is built from the elicitations alone, each
 * validated against the SDK's own schema, under the SDK's fixed default
 * message. Returns `null` when the error is not that signal or its
 * elicitations are malformed, in which case it is sanitized like any other.
 *
 * Resources get no such exemption: the SDK's ReadResource handler has no
 * elicitation contract, so there the code is sanitized like any other.
 */
function rebuildElicitationSignal(
  err: unknown,
): UrlElicitationRequiredError | null {
  if (
    !(err instanceof McpError) ||
    err.code !== ErrorCode.UrlElicitationRequired
  ) {
    return null;
  }
  const raw = (err.data as { elicitations?: unknown } | undefined)
    ?.elicitations;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const elicitations: ElicitRequestURLParams[] = [];
  for (const e of raw) {
    const r = ElicitRequestURLParamsSchema.safeParse(e);
    if (!r.success) return null;
    elicitations.push(r.data);
  }
  return new UrlElicitationRequiredError(elicitations);
}

/**
 * Log and report a server-fault `RagError` with its cause, except
 * `OBJECT_STORE_ERROR`: that cause is the storage provider's error, whose
 * text can name the account, a request id or a signed URL. For it only
 * `objectStoreFailureLogFields` is logged, and Sentry gets a cause-free
 * stand-in, because it would otherwise follow `cause` itself.
 */
function reportServerFault(
  logger: Logger,
  context: { tool: string } | { resource: string },
  err: RagError,
  message: string,
): void {
  if (err.code === "OBJECT_STORE_ERROR") {
    const fields = objectStoreFailureLogFields(err);
    logger.error({ ...context, ...fields }, message);
    captureException(new ObjectStoreError(undefined), {
      ...context,
      ...fields,
    });
    return;
  }
  logger.error({ err, ...context, code: err.code, cause: err.cause }, message);
  captureException(err, { ...context, code: err.code });
}

function toolError(code: string, message: string): CallToolResult {
  return {
    content: [{ type: "text", text: message }],
    structuredContent: { error: { code, message } },
    isError: true,
  };
}

/**
 * Wrap an MCP tool handler so a thrown error can never reach the client as a
 * raw `Error.message`. The one throw it re-throws rather than returns is the
 * elicitation signal, rebuilt from validated parts so that path cannot carry a
 * raw message either (see `rebuildElicitationSignal`).
 *
 * Without this, any error a handler does not catch itself is converted by the
 * SDK into `createToolError(error.message)` (see
 * `@modelcontextprotocol/sdk/dist/esm/server/mcp.js:181`, SDK 1.32.1) and sent
 * verbatim — Postgres connection strings, provider response bodies, and
 * stack-adjacent internals included. Neither transport guarded this originally:
 * `registerErrorHandler` (`apps/api/src/error-handler.ts`) echoed every
 * `RagError.message`, including the codes that map to 5xx, and the MCP surface
 * had no equivalent at all. Both now gate on the same audited set.
 *
 * Two independent questions, deliberately kept apart — conflating them is what
 * made an earlier version of this guard too permissive:
 *
 *   - WHOSE FAULT is it (`CLIENT_FAULT_CODES`, plus the no-fault
 *     `DEPLOYMENT_REFUSAL_CODES`) decides the log level and whether Sentry
 *     hears about it.
 *   - IS THE MESSAGE SHOWABLE (`ECHOABLE_ERROR_CODES`) decides whether the
 *     caller sees `err.message` or a generic string. The code is always
 *     returned either way.
 *
 * So a `RagError` message is NOT trusted by default. An `EmbeddingError`
 * interpolates the provider's own error text and is reachable on every
 * `search_documents`/`ask` call, so it is logged and reported in full and the
 * caller gets the code with a generic message.
 *
 * `apps/api/src/error-handler.ts` enforces this same set, so the two
 * non-streaming transports no longer disagree about which messages are
 * showable. The SSE path on `/ask` is deliberately stricter still
 * (`STREAMABLE_ERROR_CODES`, `apps/api/src/routes/ask.ts`): that payload
 * carries no status and drops a non-member's code as well as its message, so
 * it admits only two of these codes. `ECHOABLE_ERROR_CODES` in
 * `packages/core/src/errors.ts` records why.
 *
 * Every tool registration goes through this. A new tool that skips it is a
 * leak, so wrap the handler as the existing ones do.
 */
export function guardToolHandler<Args extends unknown[]>(
  tool: string,
  logger: Logger,
  handler: (...args: Args) => CallToolResult | Promise<CallToolResult>,
): (...args: Args) => Promise<CallToolResult> {
  return async (...args: Args): Promise<CallToolResult> => {
    try {
      return await handler(...args);
    } catch (err) {
      const elicitation = rebuildElicitationSignal(err);
      if (elicitation) {
        logger.info(
          { tool, elicitations: elicitation.elicitations.length },
          "mcp tool elicitation required",
        );
        throw elicitation;
      }

      if (err instanceof ZodError) {
        logger.warn({ tool, issues: err.issues }, "mcp tool input invalid");
        return toolError(
          "VALIDATION_ERROR",
          err.issues
            .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
            .join("; "),
        );
      }

      if (err instanceof RagError) {
        if (isQuietRefusal(err.code)) {
          logger.warn({ err, tool, code: err.code }, "mcp tool client error");
        } else {
          reportServerFault(logger, { tool }, err, "mcp tool server error");
        }
        // Code always; message only if audited. A non-echoable message is
        // replaced rather than dropped, so the agent still learns the
        // category from the code.
        return toolError(
          err.code,
          ECHOABLE_ERROR_CODES.has(err.code)
            ? err.message
            : "Internal server error",
        );
      }

      logger.error({ err, tool }, "mcp tool unhandled error");
      captureException(err, { tool });
      return toolError("INTERNAL_ERROR", "Internal server error");
    }
  };
}

/**
 * The resource-read counterpart of `guardToolHandler`.
 *
 * Resource reads need their own guard because the SDK treats them differently
 * from tool calls: the tool path catches everything except the elicitation
 * signal and converts it to an `isError` result (`server/mcp.js:175-181`, SDK
 * 1.32.1), but the `ReadResourceRequestSchema` handler calls `readCallback`
 * with no catch at all (`server/mcp.js:420-438`), so the throw lands in the
 * protocol layer, which serializes `message: error.message ?? 'Internal error'`
 * verbatim (`shared/protocol.js:427`). A resource handler therefore leaks by
 * exactly the same mechanism, and wrapping the tools alone left it open.
 *
 * There is no result envelope to return here, so sanitizing means throwing a
 * sanitized error: a client-fault `RagError` keeps its message as an
 * `InvalidParams` McpError, and anything else becomes a generic
 * `InternalError` with the real cause logged and reported.
 */
export function guardResourceHandler<Args extends unknown[], R>(
  resource: string,
  logger: Logger,
  handler: (...args: Args) => Promise<R>,
): (...args: Args) => Promise<R> {
  return async (...args: Args): Promise<R> => {
    try {
      return await handler(...args);
    } catch (err) {
      if (err instanceof RagError) {
        // The two tests are independent here exactly as in guardToolHandler.
        // Nesting echoability inside the client-fault check made the inner
        // branch unreachable (CLIENT_FAULT_CODES is a subset of
        // ECHOABLE_ERROR_CODES) and gave this path a different echo policy
        // than the tool path -- EGRESS_BLOCKED is echoable but not a client
        // fault, so it was genericized here and not there.
        const clientFault = CLIENT_FAULT_CODES.has(err.code);
        if (isQuietRefusal(err.code)) {
          logger.warn(
            { err, resource, code: err.code },
            "mcp resource client error",
          );
        } else {
          reportServerFault(
            logger,
            { resource },
            err,
            "mcp resource server error",
          );
        }
        throw new McpError(
          clientFault ? ErrorCode.InvalidParams : ErrorCode.InternalError,
          ECHOABLE_ERROR_CODES.has(err.code)
            ? err.message
            : "Internal server error",
        );
      }

      logger.error({ err, resource }, "mcp resource unhandled error");
      captureException(err, { resource });
      throw new McpError(ErrorCode.InternalError, "Internal server error");
    }
  };
}
