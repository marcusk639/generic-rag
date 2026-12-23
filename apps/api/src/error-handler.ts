import {
  ECHOABLE_ERROR_CODES,
  ObjectStoreError,
  objectStoreFailureLogFields,
  RagError,
} from "@rag/core";
import { captureException } from "@rag/runtime";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";

/**
 * Map a `RagError.code` to an HTTP status. Anything we don't know about
 * falls through to 500. Keep this list aligned with `packages/core/src/errors.ts`.
 */
export const STATUS_BY_CODE: Record<string, number> = {
  VALIDATION_ERROR: 400,
  // A non-admin principal tried to create a source
  // (@rag/core's SourceCreationForbiddenError).
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  // A duplicate sync was rejected by pg-boss's singletonKey dedupe — the
  // request is well-formed, the resource is just busy. (@rag/ingestion's
  // SyncAlreadyRunningError, surfaced from triggerSync.)
  SYNC_ALREADY_RUNNING: 409,
  // Enabling per-document enforcement while ACL_ENFORCEMENT is off would hide
  // the source from every user; the deployment's state forbids it.
  // (@rag/services' PermissionEnforcementUnavailableError.)
  ACL_ENFORCEMENT_DISABLED: 409,
  // /ask was called but no generation provider is configured on the server.
  // (@rag/services' GenerationNotConfiguredError.)
  GENERATION_NOT_CONFIGURED: 503,
  // A document upload arrived but no object store is configured to persist the
  // original bytes — a server misconfiguration, not a client error.
  STORAGE_NOT_CONFIGURED: 503,
  // The generation-time sensitive-data pre-flight refused to send the assembled prompt to
  // an external provider (`sensitivePolicy=block`). This is a deliberate server-side
  // policy decision about *this* request's content, not a crash — 422 so the
  // client can say something true instead of "Internal server error", and so it
  // is distinguishable from a real 500 in logs and dashboards.
  // (@rag/core's ComplianceError.)
  COMPLIANCE_VIOLATION: 422,
  // The egress allow-list refused the provider host. A server misconfiguration
  // (missing EGRESS_ALLOWED_HOSTS entry), not a client error.
  EGRESS_BLOCKED: 503,
  CONNECTOR_AUTH_ERROR: 502,
  CONNECTOR_TRANSIENT_ERROR: 503,
  // The caller's directory groups could not be read for per-document ACLs
  // (@rag/core's GroupResolutionError). The request fails closed rather than
  // run with a guessed principal set; the message (Graph detail) is not echoed.
  GROUP_RESOLUTION_FAILED: 503,
  PARSER_ERROR: 502,
  EMBEDDING_ERROR: 502,
  // Object storage (@rag/core's object-store errors). A missing object is the
  // caller's 404 and an original over the inline cap is 413; both carry fixed
  // text. Disabled signed links are a deployment choice (501, fixed text). A
  // provider failure is 502 and never echoed: its cause is provider text.
  OBJECT_NOT_FOUND: 404,
  ORIGINAL_TOO_LARGE: 413,
  SIGNED_URL_UNAVAILABLE: 501,
  OBJECT_STORE_ERROR: 502,
};

interface ErrorPayload {
  error: { code: string; message: string };
}

function payload(code: string, message: string): ErrorPayload {
  return { error: { code, message } };
}

/**
 * Decide what the client is allowed to read.
 *
 * Gated on `ECHOABLE_ERROR_CODES` (`@rag/core`) — the audited set shared with
 * the MCP surface — and NOT on the status, because the two do not line up:
 * `EGRESS_BLOCKED` is a 503 whose message is audited (a hostname the operator
 * needs), while an unaudited 4xx would otherwise echo simply for being a
 * client fault. Everything outside the set gets fixed text and logs the real
 * message, with `error.code` returned either way.
 */
function clientMessage(code: string, status: number, message: string): string {
  if (ECHOABLE_ERROR_CODES.has(code)) return message;
  // Every sub-500 code in STATUS_BY_CODE is echoable today, so suppression only
  // ever reaches a 5xx; `error-handler.test.ts` pins that partition, and a new
  // unaudited 4xx code fails it rather than landing here silently. The 4xx
  // fallback is kept anyway so that if one ever does land here it reads as a
  // client error instead of claiming a server fault.
  if (status < 500) return "Bad request";
  if (status === 502) return "Upstream service error";
  if (status === 503) return "Service temporarily unavailable";
  return "Internal server error";
}

/**
 * Register a single global error handler. We log the full error server-side
 * (with stack + cause) and return a sanitized envelope to the client so we
 * never leak internal details (DB errors, stack frames, secret-laden URLs).
 * The exception is `OBJECT_STORE_ERROR`: its cause is the storage provider's
 * error, so only `objectStoreFailureLogFields` (`@rag/core`) is logged and
 * reported, never the cause itself.
 */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler(
    (error: unknown, request: FastifyRequest, reply: FastifyReply) => {
      // Fastify schema validation failures (zod) — surface field errors.
      if (error instanceof ZodError) {
        request.log.warn({ issues: error.issues }, "zod validation failed");
        return reply.code(400).send({
          error: {
            code: "VALIDATION_ERROR",
            message: error.issues
              .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
              .join("; "),
          },
        });
      }

      if (error instanceof RagError) {
        const status = STATUS_BY_CODE[error.code] ?? 500;
        // Log at warn for client errors, error for server/upstream issues.
        const logLevel = status < 500 ? "warn" : "error";
        // A storage provider's error can name the account, a request id or a
        // signed URL: log and report only the code, cause name and status.
        const storage =
          error.code === "OBJECT_STORE_ERROR"
            ? objectStoreFailureLogFields(error)
            : null;
        request.log[logLevel](
          storage ?? { err: error, code: error.code, cause: error.cause },
          "rag error",
        );
        if (status >= 500) {
          captureException(storage ? new ObjectStoreError(undefined) : error, {
            url: request.url,
            method: request.method,
            code: error.code,
            ...storage,
          });
        }
        return reply
          .code(status)
          .send(
            payload(
              error.code,
              clientMessage(error.code, status, error.message),
            ),
          );
      }

      // Fastify-native validation error (e.g. malformed JSON body).
      const maybeFastify = error as {
        statusCode?: number;
        validation?: unknown;
        message?: string;
      };
      if (maybeFastify.validation) {
        request.log.warn({ err: error }, "fastify schema validation failed");
        return reply
          .code(400)
          .send(
            payload(
              "VALIDATION_ERROR",
              maybeFastify.message ?? "Invalid request",
            ),
          );
      }
      if (
        typeof maybeFastify.statusCode === "number" &&
        maybeFastify.statusCode >= 400 &&
        maybeFastify.statusCode < 500
      ) {
        request.log.warn({ err: error }, "client error");
        return reply
          .code(maybeFastify.statusCode)
          .send(payload("CLIENT_ERROR", maybeFastify.message ?? "Bad request"));
      }

      // Unknown — log full detail, capture to Sentry, return generic 500.
      request.log.error({ err: error }, "unhandled error");
      captureException(error, { url: request.url, method: request.method });
      return reply
        .code(500)
        .send(payload("INTERNAL_ERROR", "Internal server error"));
    },
  );

  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    return reply
      .code(404)
      .send(
        payload(
          "NOT_FOUND",
          `Route ${request.method} ${request.url} not found`,
        ),
      );
  });
}
