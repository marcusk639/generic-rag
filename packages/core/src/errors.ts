/**
 * Base for all RAG-system errors. Carries a stable `code` so callers can
 * branch on category without string-matching the message.
 *
 * `cause` is passed to `Error`'s constructor (ES2022) rather than stored as
 * a parameter property, because `Error.cause` already exists in the prototype
 * and re-declaring it as a readonly parameter property triggers TS4115 under
 * `noImplicitOverride`.
 */
export class RagError extends Error {
  readonly code: string;

  constructor(message: string, code: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.code = code;
    this.name = this.constructor.name;
  }
}

/** Bad user/agent input — should surface as 400 in the API. */
export class ValidationError extends RagError {
  constructor(message: string, cause?: unknown) {
    super(message, "VALIDATION_ERROR", cause);
  }
}

/** Auth/permission failure with an external system (expired token, missing scope). */
export class ConnectorAuthError extends RagError {
  constructor(message: string, cause?: unknown) {
    super(message, "CONNECTOR_AUTH_ERROR", cause);
  }
}

/** Source is unreachable or returned an unexpected response — transient, retryable. */
export class ConnectorTransientError extends RagError {
  constructor(message: string, cause?: unknown) {
    super(message, "CONNECTOR_TRANSIENT_ERROR", cause);
  }
}

/** Parser sidecar could not handle a document (corrupt, unsupported, too large). */
export class ParserError extends RagError {
  constructor(message: string, cause?: unknown) {
    super(message, "PARSER_ERROR", cause);
  }
}

/** Embedding provider failed (rate limited, quota exceeded, model error). */
export class EmbeddingError extends RagError {
  constructor(message: string, cause?: unknown) {
    super(message, "EMBEDDING_ERROR", cause);
  }
}

/** Resource not found (e.g. document, source). 404 in the API. */
export class NotFoundError extends RagError {
  constructor(message: string) {
    super(message, "NOT_FOUND", undefined);
  }
}

/**
 * Thrown when an outbound call would reach a host not on the egress allow-list.
 * Fail-closed: this is a hard block — the caller must not silently retry.
 * Add the host to EGRESS_ALLOWED_HOSTS (and confirm a DPA is on file) to allow it.
 */
export class EgressError extends RagError {
  readonly host: string;
  constructor(host: string) {
    super(
      `Outbound call to "${host}" blocked — not in EGRESS_ALLOWED_HOSTS. ` +
        `Add the host to the allow-list only after confirming a signed DPA is on file.`,
      "EGRESS_BLOCKED",
      undefined,
    );
    this.host = host;
  }
}

/**
 * Thrown when a compliance pre-flight check blocks an operation.
 * Currently used when sensitive-data patterns (see sensitive-scanner.ts) are
 * detected in text destined for an external generation API.
 */
export class ComplianceError extends RagError {
  constructor(message: string) {
    super(message, "COMPLIANCE_VIOLATION", undefined);
  }
}

/**
 * Thrown when an upload arrives but no object store is configured to persist
 * the original bytes. Zero-argument by design: `STORAGE_NOT_CONFIGURED` is in
 * {@link ECHOABLE_ERROR_CODES}, so this message reaches clients — a free-form
 * parameter here could echo an endpoint or credential without failing a test.
 */
export class StorageNotConfiguredError extends RagError {
  constructor() {
    super(
      "object store is not configured; uploads are disabled",
      "STORAGE_NOT_CONFIGURED",
      undefined,
    );
  }
}

/**
 * Thrown by an `ObjectStore` when no object exists under the requested key.
 * Zero-argument: `OBJECT_NOT_FOUND` is echoable, and a key parameter would put
 * a storage key (which embeds source and document ids) into a client message.
 */
export class ObjectNotFoundError extends RagError {
  constructor() {
    super("object not found", "OBJECT_NOT_FOUND", undefined);
  }
}

/**
 * Thrown by an `ObjectStore` when the provider request fails for any reason
 * other than a missing object (5xx, network error, auth rejection). The
 * message is fixed because provider text can name the account, container, a
 * request id or a signed URL. The provider's error is kept as `cause` only so
 * {@link objectStoreFailureLogFields} can read a few identifier fields from
 * it: the cause itself (message, stack, request, URL) is never logged or sent
 * to Sentry. The api and mcp transports log only `code`, `causeName`,
 * `causeStatus` and `causeCode`.
 * `OBJECT_STORE_ERROR` is deliberately NOT in {@link ECHOABLE_ERROR_CODES}.
 */
export class ObjectStoreError extends RagError {
  constructor(cause: unknown) {
    super("object store request failed", "OBJECT_STORE_ERROR", cause);
  }
}

/** What a log line may say about an `ObjectStoreError`. */
export interface ObjectStoreFailureLogFields {
  code: "OBJECT_STORE_ERROR";
  /** The cause's error class name (e.g. `RestError`), when it looks like one. */
  causeName?: string;
  /** The provider's HTTP status, when the cause carries a numeric one. */
  causeStatus?: number;
  /**
   * The cause's `code` (an Azure `RestError` service code such as
   * `AuthorizationPermissionMismatch`, or a Node errno such as `ECONNRESET`),
   * when it is a bare identifier. Every Azure SDK error is named `RestError`,
   * so without this an RBAC 403 and a firewall 403 log identically.
   */
  causeCode?: string;
}

/** Letters and underscores only: a fixed SDK/errno identifier, never free text. */
const CAUSE_CODE_PATTERN = /^[A-Za-z_]{1,64}$/;

/**
 * The ONLY fields a transport may log or report for an `OBJECT_STORE_ERROR`:
 * the code, the cause's class name, its numeric HTTP status
 * (`$metadata.httpStatusCode` on an AWS SDK error, `statusCode` on an Azure
 * `RestError`) and its `code`. Never the cause's message, stack, request ids,
 * URLs or the raw object: provider text can name the account, container, a
 * request id or a signed URL. A name or code that does not look like an
 * identifier is dropped.
 */
export function objectStoreFailureLogFields(
  error: RagError,
): ObjectStoreFailureLogFields {
  const cause = Object(error.cause) as {
    name?: unknown;
    code?: unknown;
    statusCode?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const status = cause.$metadata?.httpStatusCode ?? cause.statusCode;
  return {
    code: "OBJECT_STORE_ERROR",
    ...(typeof cause.name === "string" && /^\w{1,64}$/.test(cause.name)
      ? { causeName: cause.name }
      : {}),
    ...(typeof status === "number" && Number.isInteger(status)
      ? { causeStatus: status }
      : {}),
    ...(typeof cause.code === "string" && CAUSE_CODE_PATTERN.test(cause.code)
      ? { causeCode: cause.code }
      : {}),
  };
}

/**
 * Thrown when a signed download link is requested but the deployment has not
 * enabled them (or the configured store cannot sign). Zero-argument: the code
 * is echoable, so the message must be a fixed string.
 */
export class SignedUrlUnavailableError extends RagError {
  constructor() {
    super(
      "signed download links are not enabled for this deployment",
      "SIGNED_URL_UNAVAILABLE",
      undefined,
    );
  }
}

/**
 * Thrown when an original file is larger than the inline-delivery cap. Takes
 * only the configured limit (a number), so the echoable message cannot carry a
 * key, filename or provider text.
 */
export class OriginalTooLargeError extends RagError {
  constructor(maxBytes: number) {
    super(
      `original file exceeds the ${maxBytes}-byte inline limit`,
      "ORIGINAL_TOO_LARGE",
      undefined,
    );
  }
}

/**
 * Thrown when a non-admin principal tries to create a source. A brand-new
 * source has no id an allow-list could contain, so creation is admin-only.
 * Zero-argument for the same reason as {@link StorageNotConfiguredError}:
 * `FORBIDDEN` is echoable, so the message must be a fixed string.
 */
export class SourceCreationForbiddenError extends RagError {
  constructor() {
    super(
      "creating a source requires an admin principal",
      "FORBIDDEN",
      undefined,
    );
  }
}

/**
 * Thrown when a provider's answer stream ends with no finish reason. The SDKs
 * read a dropped connection as a clean EOF, so without this the partial text
 * was returned as a finished answer, with no truncation notice and an `ok`
 * audit row. The audit row keeps the code; the stream's `error` event shows
 * only the generic message, since the code is not in `STREAMABLE_ERROR_CODES`.
 *
 * Also thrown when a provider reports a normal finish but returns no answer
 * text, which would otherwise pass an empty string off as a complete answer.
 * A caller-supplied `message` must be a fixed string: never provider error
 * text, never prompt or answer content.
 */
export class GenerationIncompleteError extends RagError {
  constructor(
    message = "the provider's answer stream ended before it reported a finish reason",
  ) {
    super(message, "GENERATION_INCOMPLETE", undefined);
  }
}

/**
 * `RagError.code`s whose MESSAGE has been audited as safe to return to a
 * caller. Every other code gets a generic string; the CODE is always returned
 * either way, so callers can still branch on the category.
 *
 * This is a different question from whose fault the error is, and conflating
 * the two is what made an earlier version of the MCP guard too permissive.
 * Fault attribution decides the log level and whether Sentry hears about it —
 * it is expressed as the sub-500 entries of `STATUS_BY_CODE`
 * (`apps/api/src/error-handler.ts`) and as `CLIENT_FAULT_CODES`
 * (`apps/mcp/src/tool-error.ts`). Showability is THIS set, and it is not the
 * same shape: `EGRESS_BLOCKED` is a server fault (503) whose message is
 * nonetheless audited — it is a hostname the operator needs to see.
 *
 * Adding a code here means auditing what that error class interpolates into
 * its message. `EmbeddingError` is the standing example of what must stay out:
 * it carries the embedding provider's own error text
 * (`packages/rag/src/embeddings/gemini.ts`) on a path every search and ask
 * call takes.
 *
 * Membership is decided by CODE, so eligibility is a claim about every
 * REQUEST-REACHABLE throw site of that code. Reachability is load-bearing and
 * cannot be dropped from the rule: `VALIDATION_ERROR` is a member, yet
 * `packages/connectors/src/git-markdown/index.ts:96` interpolates a server
 * filesystem path and `String(err)` into one, and
 * `packages/rag/src/content-scanning/ollama-scanner.ts:409` puts a configured
 * base URL into a `COMPLIANCE_VIOLATION`. Neither can reach a client, and in
 * both cases because of the WORKER, not the request path: connector
 * `validate()` has one production call site,
 * `handleSyncSource` (`apps/worker/src/handlers/sync-source.ts`), and `createContentScanner` has
 * one, `buildWorkerDeps` (`apps/worker/src/deps.ts`) — api and mcp never construct a scanner at
 * all. The sibling rag factories (`embeddings/factory.ts`,
 * `retrieval/reranker.ts`) do throw inside `buildCoreDeps`, so those fail the
 * process at boot rather than answering a request.
 *
 * What disqualifies the excluded codes is therefore stronger than "takes a
 * constructor parameter" — several members take one, and three of them
 * (`VALIDATION_ERROR`, `NOT_FOUND`, `COMPLIANCE_VIOLATION`) take a
 * free-form message; the fixed-text classes (`FORBIDDEN`'s, the two
 * *_NOT_CONFIGURED, the object-store ones) take none or only a number. `CONNECTOR_AUTH_ERROR`,
 * `CONNECTOR_TRANSIENT_ERROR`, `PARSER_ERROR` and `EMBEDDING_ERROR` are built
 * by internal code out of upstream state (a provider's rejection, the parser
 * sidecar's response, a failed connection) ON REQUEST-SERVING PATHS, so no
 * audit here can settle them. Those exclusions are permanent.
 *
 * Adding a throw site for a member is therefore a change to this audit: it
 * must either be request-unreachable or carry a caller-authored message.
 *
 * It lives in core because two transports enforce it — `registerErrorHandler`
 * and `guardToolHandler` — and a security allow-list duplicated per transport
 * drifts. `STREAMABLE_ERROR_CODES` (`apps/api/src/routes/ask.ts`) is
 * deliberately NOT this set, and the reason is NOT that a stream cannot carry
 * a code — `streamErrorPayload` does return `{ code, message }`. Nor is it
 * that fewer codes are reachable mid-stream: `apps/api/src/routes/ask.ts:164`
 * writes the 200 header before `pumpAskStream` runs, and
 * `askEvents` (`packages/services/src/ask.ts`) embeds the query, in
 * `retrieveForAnswer`, before its first yield, so an EMBEDDING_ERROR lands mid-stream
 * too. (GENERATION_NOT_CONFIGURED is the one that cannot:
 * `apps/api/src/routes/ask.ts:157` checks
 * the generator before `reply.hijack()`.)
 *
 * The set is narrower because that payload carries no status and a non-member
 * loses its CODE as well as its message, flattening to a bare
 * "Generation failed." — the one surface here where the code is not always
 * returned. A higher bar for a lossier envelope, decided separately.
 */
export const ECHOABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  // Audited. EGRESS_BLOCKED is a hostname (its full-URL path was removed; see
  // egress-policy.ts). COMPLIANCE_VIOLATION is sensitive-data pattern labels on the
  // request path; its config-interpolating sites are boot-time only.
  "EGRESS_BLOCKED",
  "COMPLIANCE_VIOLATION",
  // Caller-authored by construction — a bad argument, a missing id, a busy
  // source.
  "VALIDATION_ERROR",
  "NOT_FOUND",
  "SYNC_ALREADY_RUNNING",
  // Fixed text from @rag/services' zero-argument
  // PermissionEnforcementUnavailableError: why enabling enforcement was refused.
  "ACL_ENFORCEMENT_DISABLED",
  // Thrown only by the zero-argument SourceCreationForbiddenError.
  "FORBIDDEN",
  // Fixed strings describing a permanent misconfiguration (the first names
  // the env vars to set; the second just reports uploads are disabled). Both
  // are thrown by zero-argument error classes, so neither can carry caller or
  // server data. Suppressing them reported a permanent fault as "Service
  // temporarily unavailable", inviting an indefinite retry; docs/reference/API.md
  // documents the GENERATION_NOT_CONFIGURED text as the response body, and
  // apps/web renders both straight to the user.
  "GENERATION_NOT_CONFIGURED",
  "STORAGE_NOT_CONFIGURED",
  // Object-store outcomes whose message is fixed text: ObjectNotFoundError and
  // SignedUrlUnavailableError are zero-argument, and OriginalTooLargeError
  // interpolates only the configured byte limit (a number). OBJECT_STORE_ERROR
  // stays out — its cause is provider text that can name the account.
  "OBJECT_NOT_FOUND",
  "SIGNED_URL_UNAVAILABLE",
  "ORIGINAL_TOO_LARGE",
]);
