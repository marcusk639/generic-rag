import { computeEnforcedSourceIds } from "@rag/core";
import { logAskEvent } from "@rag/db";
import {
  auditErrorCode,
  describeBuildFailure,
  describeWriteFailure,
  type AuditCaller,
} from "./audit.js";
import type { ServiceDeps } from "./deps.js";

/**
 * Stored as `question_hash` on download and download-link rows. The column is
 * NOT NULL and an original-file fetch has no question. Sits beside
 * `REFUSED_QUESTION_HASH` (`audit.ts`) as the second non-hash sentinel.
 */
export const NO_QUESTION_HASH = "none";

type AskEventRow = Parameters<typeof logAskEvent>[1];

/** One audited original-file fetch: an inline download or a link issued. */
export interface DownloadAuditEvent {
  caller: AuditCaller;
  endpoint: "download" | "download_link";
  /** The requested id, recorded on refusals too. */
  documentId: string;
  /** Set once the access decision admitted the document; `null` before that. */
  sourceId: string | null;
  outcome: "ok" | "error";
  error?: unknown;
}

/** A document id as both transports validate it; anything else is not logged. */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What a lost-row log line says: enough to count lost rows by endpoint,
 * outcome and channel, and to name the requested document (only when the id is
 * a UUID, so a caller-supplied string never reaches a log). It does NOT name
 * the principal, so the row cannot be fully reconstructed from it. Holds no
 * storage key or URL: a signed link is a bearer credential and is never in an
 * event.
 */
function lostRowFields(event: DownloadAuditEvent) {
  return {
    endpoint: event.endpoint,
    outcome: event.outcome,
    channel: event.caller?.channel,
    errorCode: event.outcome === "error" ? auditErrorCode(event.error) : null,
    ...(UUID_PATTERN.test(event.documentId)
      ? { documentId: event.documentId }
      : {}),
  };
}

function buildRow(event: DownloadAuditEvent): AskEventRow {
  const { principal } = event.caller;
  const ok = event.outcome === "ok";
  return {
    principalKind: principal?.kind ?? "scoped",
    principalSources: principal ? computeEnforcedSourceIds(principal) : [],
    principalSubject:
      principal?.kind === "scoped" ? (principal.subject ?? null) : null,
    questionHash: NO_QUESTION_HASH,
    channel: event.caller.channel,
    model: null,
    embeddingProvider: null,
    embeddingModel: null,
    sourceIds: event.sourceId === null ? [] : [event.sourceId],
    chunkIds: [],
    docIds: [event.documentId],
    retrievedCount: ok ? 1 : 0,
    endpoint: event.endpoint,
    topScore: null,
    answerId: null,
    questionText: null,
    answerText: null,
    consumerId: null,
    consumerPromptId: null,
    sourcePromptIds: null,
    systemPromptSha256: null,
    outcome: event.outcome,
    errorCode: ok ? null : auditErrorCode(event.error),
    screenedOutCount: null,
  };
}

/**
 * Write the `audit_log` row for one original-file fetch (spec §5.6). Every
 * attempt is recorded, refusals included. `retrieved_count` is 1 only when the
 * object was opened or a link issued, which is exactly an "ok" outcome.
 *
 * Fire-and-forget like `recordRetrievalAudit`: never awaited and NEVER throws,
 * including while building the row. A failed write is logged with the same
 * driver-text-free description and otherwise lost; the download proceeds.
 * Used for every refusal and for an inline download, whose stream is already
 * open. An issued link uses {@link recordIssuedLinkAudit} instead.
 */
export function recordDownloadAudit(
  deps: ServiceDeps,
  event: DownloadAuditEvent,
): void {
  try {
    void logAskEvent(deps.db, buildRow(event)).catch((err: unknown) =>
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

/**
 * Thrown when an issued link's row could not be written. A plain `Error`, not
 * a `RagError`, so both transports answer with their generic internal error;
 * the message is fixed and carries no driver text, and there is no `cause`.
 */
class LinkAuditFailedError extends Error {
  constructor() {
    super("download link withheld: its audit row could not be written");
    this.name = "LinkAuditFailedError";
  }
}

/**
 * Write the `ok` row for an issued signed link and wait for it. FAILS CLOSED:
 * a link is a bearer credential and fetches made with it go straight to
 * storage, unaudited, so this row is the only record that it was handed out.
 * If the row cannot be built or written, the failure is logged (driver-text
 * free, like {@link recordDownloadAudit}) and a `LinkAuditFailedError` is
 * thrown so the URL is never returned.
 */
export async function recordIssuedLinkAudit(
  deps: ServiceDeps,
  event: DownloadAuditEvent & { endpoint: "download_link"; outcome: "ok" },
): Promise<void> {
  let row: AskEventRow;
  try {
    row = buildRow(event);
  } catch (err) {
    deps.logger.error(
      { ...lostRowFields(event), ...describeBuildFailure(err) },
      "audit row could not be built",
    );
    throw new LinkAuditFailedError();
  }
  try {
    await logAskEvent(deps.db, row);
  } catch (err) {
    deps.logger.error(
      { ...lostRowFields(event), ...describeWriteFailure(err) },
      "audit log failed",
    );
    throw new LinkAuditFailedError();
  }
}
