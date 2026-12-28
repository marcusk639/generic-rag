import { createHash } from "node:crypto";
import {
  computeEnforcedSourceIds,
  RagError,
  resolveAuditContent,
  topRelevanceScore,
  type Principal,
} from "@rag/core";
import { logAskEvent, type AskEventRow } from "@rag/db";
import type { AnswerProvenance } from "./consumer-prompts.js";
import type { ServiceDeps } from "./deps.js";

/**
 * Who a retrieval is on behalf of, for `audit_log` only. `scope` still decides
 * what they may see. Each transport builds this from its verified credential.
 */
export interface AuditCaller {
  /** `null` is the deny-all session: a credential that did not authenticate. */
  principal: Principal | null;
  channel: AskEventRow["channel"];
}

/**
 * Stored instead of a hash when a question was refused for its content. The
 * hash is unsalted SHA-256, so a refused bare SSN would be trivially reversible.
 * `question_hash` is NOT NULL, and nothing compares these rows' hashes.
 */
const REFUSED_QUESTION_HASH = "refused";
const COMPLIANCE_VIOLATION = "COMPLIANCE_VIOLATION";

const CHANNELS: ReadonlySet<unknown> = new Set<AskEventRow["channel"]>([
  "api",
  "web",
  "teams",
  "mcp",
]);

/**
 * Tests are not type-checked here, and `caller` takes a position other
 * arguments used to hold. Without this, a forgotten caller would surface only
 * as a row silently lost to the catch in `recordRetrievalAudit`.
 */
export function assertAuditCallerArgument(caller: unknown): void {
  const c = caller as Partial<AuditCaller> | null | undefined;
  if (
    typeof c !== "object" ||
    c === null ||
    c.principal === undefined ||
    !CHANNELS.has(c.channel)
  ) {
    throw new TypeError(
      "audit caller must be { principal: Principal | null, channel: 'api' | 'web' | 'teams' | 'mcp' }",
    );
  }
}

/** The parts of a retrieved passage a row records. Never its text. */
export interface AuditedPassage {
  document: { id: string; sourceId: string };
  chunk: { id: string };
  denseScore: number;
}

/**
 * One audited retrieval. Only an "ok" event can carry an answer, so a failed or
 * abandoned request has no way to put a partial answer on its row.
 */
export type RetrievalAuditEvent = {
  caller: AuditCaller;
  endpoint: AskEventRow["endpoint"];
  /** The question or search query. Hashed, and retained only on "ok" rows. */
  question: string;
  retrieved: readonly AuditedPassage[];
  provenance: AnswerProvenance;
  /**
   * How many passages screening removed from the candidates, when it ran:
   * on search, before the topK cut; on ask, from the context about to be
   * handed to the generator. `0` when it ran and removed nothing, including
   * over an empty retrieval. Omitted (stored as `null`) when screening never
   * ran: a request refused or failed before it. An ask refused because every
   * passage was screened out records the full context length.
   */
  screenedOut?: number;
} & (
  | { outcome: "ok"; answer: string | null; answerId: string | null }
  | { outcome: "error"; error: unknown }
  | { outcome: "aborted" }
);

/** Only the code: `err.message` can carry the text a screen just refused. */
export function auditErrorCode(error: unknown): string {
  return error instanceof RagError ? error.code : "INTERNAL_ERROR";
}

function errorCodeOf(event: RetrievalAuditEvent): string | null {
  return event.outcome === "error" ? auditErrorCode(event.error) : null;
}

/**
 * Driver messages that hold no row values, for failures that have no `code`.
 * Every other message stays out of the log: it can echo a value from the row.
 */
const KNOWN_DRIVER_MESSAGES: ReadonlySet<unknown> = new Set([
  "timeout exceeded when trying to connect",
  "Cannot use a pool after calling end on the pool",
  "Connection terminated",
  "Connection terminated unexpectedly",
]);

/** Enough to count and reconcile a lost row. Holds no client content. */
function lostRowFields(event: RetrievalAuditEvent) {
  return {
    endpoint: event.endpoint,
    outcome: event.outcome,
    channel: event.caller?.channel,
    errorCode: errorCodeOf(event),
    answerId: event.outcome === "ok" ? event.answerId : null,
  };
}

/**
 * What a failed write may log. Never the error itself: drizzle's query error
 * holds the insert's parameters in its message, stack and `params`, and the
 * driver's `detail` can echo a row, which under AUDIT_LOG_CONTENT=full is the
 * question and answer. Retaining text in this table must not also put it in
 * logs. The code and identifiers name the failure and the schema, not the row.
 */
export function describeWriteFailure(err: unknown) {
  const driver = (err as { cause?: unknown } | null)?.cause ?? err;
  const { code, table, column, constraint, message } = Object(driver) as Record<
    string,
    unknown
  >;
  return {
    code,
    table,
    column,
    constraint,
    ...(KNOWN_DRIVER_MESSAGES.has(message) ? { reason: message } : {}),
  };
}

/** The stack's frames only: its first lines repeat the error's message. */
export function describeBuildFailure(err: unknown) {
  const stack = err instanceof Error ? (err.stack ?? "") : "";
  return {
    errorName: err instanceof Error ? err.name : typeof err,
    frames: stack
      .split("\n")
      .filter((line) => line.trimStart().startsWith("at "))
      .slice(0, 5),
  };
}

/**
 * Fire-and-forget: never awaited and NEVER throws, including while building the
 * row, because it runs on the way out of a request and must not replace the
 * response or the original error. A failed write is logged and otherwise lost.
 */
export function recordRetrievalAudit(
  deps: ServiceDeps,
  event: RetrievalAuditEvent,
): void {
  try {
    const { caller, question, retrieved, provenance } = event;
    const { principal } = caller;
    const errorCode = errorCodeOf(event);
    void logAskEvent(deps.db, {
      principalKind: principal?.kind ?? "scoped",
      principalSources: principal ? computeEnforcedSourceIds(principal) : [],
      principalSubject:
        principal?.kind === "scoped" ? (principal.subject ?? null) : null,
      questionHash:
        errorCode === COMPLIANCE_VIOLATION
          ? REFUSED_QUESTION_HASH
          : createHash("sha256").update(question).digest("hex"),
      channel: caller.channel,
      model: event.endpoint === "ask" ? deps.generationModel : null,
      embeddingProvider: deps.embedder.name,
      embeddingModel: deps.embedder.model,
      sourceIds: [...new Set(retrieved.map((r) => r.document.sourceId))],
      chunkIds: retrieved.map((r) => r.chunk.id),
      docIds: [...new Set(retrieved.map((r) => r.document.id))],
      retrievedCount: retrieved.length,
      endpoint: event.endpoint,
      topScore: topRelevanceScore(retrieved),
      answerId: event.outcome === "ok" ? event.answerId : null,
      ...(event.outcome === "ok"
        ? resolveAuditContent(deps.auditLogContent, question, event.answer)
        : { questionText: null, answerText: null }),
      consumerId: provenance.consumerId,
      consumerPromptId: provenance.consumerPromptId,
      sourcePromptIds: provenance.sourcePromptIds,
      systemPromptSha256: provenance.systemPromptSha256,
      outcome: event.outcome,
      errorCode,
      screenedOutCount: event.screenedOut ?? null,
    }).catch((err: unknown) =>
      deps.logger.error(
        { ...lostRowFields(event), ...describeWriteFailure(err) },
        "audit log failed",
      ),
    );
  } catch (err) {
    deps.logger.error(
      { ...lostRowFields(event), ...describeBuildFailure(err) },
      "audit row could not be built",
    );
  }
}
