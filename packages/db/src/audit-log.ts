import { and, eq, gt, gte, inArray, lt, or, sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { auditLog, type AuditLog, type NewAuditLog } from "./schema.js";

/**
 * `audit_log` writes and the egress projection. Moved out of `queries.ts`
 * (grandfathered over the 800-line cap) so new columns land here instead of
 * growing it.
 */

export interface AskEventRow {
  principalKind: "admin" | "scoped";
  principalSources: string[] | null;
  /**
   * The AAD oid from a BFF-asserted scope-assertion JWT's `sub` claim, when
   * present — null for admin/static-token/OIDC-non-subject principals. Raw
   * (not hashed): structured retrieval logs need a plain per-user identity
   * for anomaly detection.
   */
  principalSubject: string | null;
  /**
   * SHA-256 of the question, or the sentinel "refused" when it was refused for
   * its content: the hash is unsalted, so a refused identifier would be
   * reversible. A download or download-link row has no question and stores the
   * sentinel "none" (`NO_QUESTION_HASH` in `@rag/services`).
   */
  questionHash: string;
  channel: "api" | "mcp" | "teams" | "web";
  model: string | null;
  /**
   * Regulated-disclosure recordkeeping — which embedding
   * provider/model processed the query text. Always present on ask and search
   * rows: both embed the query, even when there's no generation model. On a
   * request refused before embedding, this names the configured provider, which
   * never received the query. Null on download and download-link rows, which
   * embed nothing.
   */
  embeddingProvider: string | null;
  embeddingModel: string | null;
  /**
   * The passages handed to the generator (on /search, the results returned).
   * On a non-"ok" row they do NOT prove the generation provider received them:
   * COMPLIANCE_VIOLATION and EGRESS_BLOCKED mean it did not, and any other code,
   * or an "aborted" row, means it may have. That covers this generation call
   * only. Earlier steps may already have sent data: the embedder has usually
   * received the question, a hosted reranker receives passage text, and
   * rewriting a follow-up sends the question and history to the provider.
   */
  sourceIds: string[];
  chunkIds: string[];
  docIds: string[];
  retrievedCount: number;
  /**
   * Which endpoint produced this row: a retrieval ("ask" | "search") or an
   * original-file fetch ("download" streams the bytes, "download_link" issues a
   * signed URL, which is never stored). Readers that assume a retrieval must
   * filter on it, as `getWeakResultAuditEvents` does.
   */
  endpoint: "ask" | "search" | "download" | "download_link";
  /** Top retrieval result's combined score (0-1); null when nothing retrieved. */
  topScore: number | null;
  /**
   * The `answerId` returned alongside the answer (`AskResult.answerId`,
   * `packages/services/src/ask.ts`) — links this audit row to any
   * `answer_feedback` votes cast against the same answer. Not a FK (that
   * write is best-effort and may be absent). Required (not optional) at the
   * TypeScript layer so every call site makes an explicit choice: an "ok" `/ask`
   * row has a real answerId; `/search` and any non-"ok" row have no answer to
   * reference and pass `null` — matching the nullable SQL column (pre-0018 rows
   * also have none).
   */
  answerId: string | null;
  /**
   * Question/answer text, already filtered through `resolveAuditContent`
   * (`@rag/core`). Required rather than optional, for the same reason
   * `answerId` is: every call site has to make an explicit choice, and a site
   * that silently omitted these would retain nothing on a deployment that
   * asked for retention — the failure would be invisible until someone needed
   * the record.
   *
   * Pass the result of `resolveAuditContent(...)`, never raw text.
   */
  questionText: string | null;
  answerText: string | null;
  /**
   * Prompt provenance (consumer and source). All four are null when nothing was handed to
   * the generator (empty retrieval, or a request refused or failed before then)
   * and on /search. `consumerPromptId` is null for the native
   * prompt; the composed prompt is reproducible from it plus the prompt
   * bundle version. Required, like the fields above, so every call site
   * decides explicitly.
   */
  consumerId: string | null;
  consumerPromptId: string | null;
  /**
   * Every source ("knowledge base") prompt row composed into the system
   * prompt, in block order: `[]` when none applied, null when no model was
   * called. Ids only, no text. `source_prompt_id` is derived from it.
   */
  sourcePromptIds: string[] | null;
  systemPromptSha256: string | null;
  /**
   * How the request ended. Only "ok" rows reach the docs-gap digest and the
   * audit sink: a refused or abandoned request says nothing about the corpus,
   * and the sink's column list cannot tell it apart from an empty retrieval.
   */
  outcome: "ok" | "error" | "aborted";
  /**
   * When `outcome` is "error", `RagError.code`, or "INTERNAL_ERROR" for anything
   * else; null otherwise. Never `err.message`, which can carry the text a
   * compliance screen just refused.
   */
  errorCode: string | null;
  /**
   * How many passages the screens (client screen and sensitive-data policy)
   * removed from the candidates when screening ran: on /search, before the
   * topK cut; on /ask, the context handed to the generator. 0 when it ran and
   * removed nothing, including over an empty retrieval; null when it never ran
   * (a request refused or failed before it). An ask refused because EVERY
   * passage was screened out records the full context length. Required, like
   * the fields above, so every call site decides explicitly.
   */
  screenedOutCount: number | null;
}

/**
 * Write one row to `audit_log` for one retrieval or original-file fetch. The
 * callers are `recordRetrievalAudit` and `recordDownloadAudit` in
 * `@rag/services`, which write one for every search, ask, download and link
 * issuance, including a refused, failed or abandoned one. Not awaited: a failed
 * write is logged and does not block the response.
 */
export async function logAskEvent(db: Db, row: AskEventRow): Promise<void> {
  const values: NewAuditLog = {
    principalKind: row.principalKind,
    principalSources: row.principalSources,
    principalSubject: row.principalSubject,
    questionHash: row.questionHash,
    channel: row.channel,
    model: row.model ?? null,
    embeddingProvider: row.embeddingProvider,
    embeddingModel: row.embeddingModel,
    sourceIds: row.sourceIds,
    chunkIds: row.chunkIds,
    docIds: row.docIds,
    retrievedCount: row.retrievedCount,
    endpoint: row.endpoint,
    topScore: row.topScore,
    answerId: row.answerId,
    questionText: row.questionText,
    answerText: row.answerText,
    consumerId: row.consumerId,
    consumerPromptId: row.consumerPromptId,
    sourcePromptId:
      row.sourcePromptIds?.length === 1 ? row.sourcePromptIds[0]! : null,
    sourcePromptIds: row.sourcePromptIds,
    systemPromptSha256: row.systemPromptSha256,
    outcome: row.outcome,
    errorCode: row.errorCode,
    screenedOutCount: row.screenedOutCount,
  };
  await db.insert(auditLog).values(values);
}

/**
 * Every `audit_log` column that may leave the primary database.
 *
 * Enumerated rather than `select()`-ing the row, because the shipper POSTs
 * whatever it gets to `AUDIT_SINK_WEBHOOK_URL` — a third party. `questionText`
 * and `answerText` are deliberately absent: retaining client content in our
 * own database (AUDIT_LOG_CONTENT) and disclosing it to an outside log
 * collector are different decisions, and the second is the one regulated-data
 * rules penalize most heavily. A blanket select would have conflated them the
 * moment those columns existed.
 *
 * Adding a column to `audit_log` does NOT add it here. That is the point: a
 * new column is un-shipped until someone decides otherwise, in this list,
 * on purpose.
 */
const SHIPPABLE_AUDIT_COLUMNS = {
  id: auditLog.id,
  principalKind: auditLog.principalKind,
  principalSources: auditLog.principalSources,
  principalSubject: auditLog.principalSubject,
  questionHash: auditLog.questionHash,
  channel: auditLog.channel,
  model: auditLog.model,
  embeddingProvider: auditLog.embeddingProvider,
  embeddingModel: auditLog.embeddingModel,
  sourceIds: auditLog.sourceIds,
  chunkIds: auditLog.chunkIds,
  docIds: auditLog.docIds,
  retrievedCount: auditLog.retrievedCount,
  endpoint: auditLog.endpoint,
  topScore: auditLog.topScore,
  answerId: auditLog.answerId,
  // Added deliberately (consumer prompts): an id, a consumer name and a
  // hash — provenance, not content. The prompt TEXT never enters audit_log.
  consumerId: auditLog.consumerId,
  consumerPromptId: auditLog.consumerPromptId,
  sourcePromptId: auditLog.sourcePromptId,
  sourcePromptIds: auditLog.sourcePromptIds,
  systemPromptSha256: auditLog.systemPromptSha256,
  createdAt: auditLog.createdAt,
} as const;

/** An `audit_log` row with the content columns removed. */
export type ShippableAuditLog = {
  [K in keyof typeof SHIPPABLE_AUDIT_COLUMNS]: AuditLog[K];
};

/**
 * Successful `audit_log` rows created strictly after `since` (or all of them
 * when `since` is `null` — the job's first-ever tick), oldest first so the
 * caller can advance the watermark to the last row's `createdAt`.
 *
 * Returns `ShippableAuditLog`, NOT the full row — see
 * `SHIPPABLE_AUDIT_COLUMNS`.
 */
export async function getAuditLogRowsSince(
  db: Db,
  since: Date | null,
): Promise<ShippableAuditLog[]> {
  return db
    .select(SHIPPABLE_AUDIT_COLUMNS)
    .from(auditLog)
    .where(
      and(
        eq(auditLog.outcome, "ok"),
        since ? gt(auditLog.createdAt, since) : undefined,
      ),
    )
    .orderBy(auditLog.createdAt);
}

/** The endpoints whose rows are retrievals; the rest are file fetches. */
const RETRIEVAL_ENDPOINTS: AskEventRow["endpoint"][] = ["ask", "search"];

export interface WeakResultAuditQuery {
  /** Only rows created at or after this timestamp. */
  since: Date;
  /** `topScore < minScore` counts as weak (null topScore never matches this arm). */
  minScore: number;
}

/**
 * The exact, narrow shape the documentation-gap digest needs — nothing more.
 * Deliberately excludes `questionHash` (and every other `audit_log` column):
 * per Phase 3's privacy design decision, raw question/query content is never
 * stored, so the digest path shouldn't even pull the hash into memory when it
 * has no use for it.
 */
export type WeakResultAuditEvent = Pick<
  AuditLog,
  | "sourceIds"
  | "endpoint"
  | "retrievedCount"
  | "chunkIds"
  | "topScore"
  | "screenedOutCount"
>;

/**
 * Selects successful search and ask `audit_log` rows from the digest window
 * that look like a documentation gap: nothing was retrieved, the chunk list is empty, or the
 * top result's confidence was below `minScore`. A refused or failed request
 * also retrieves nothing, but says nothing about the corpus; nor does one whose
 * passages were screened out (`screened_out_count > 0`): the screen, not the
 * corpus, may have removed the best match. Download and download-link rows
 * are excluded: they record no chunks, and a file fetch is not a retrieval.
 * Projects only `sourceIds`/
 * `endpoint`/`retrievedCount`/`chunkIds`/`topScore`/`screenedOutCount` —
 * never `questionHash` — per Phase 3's privacy design decision (raw question
 * text is never stored/derived, and this path has no reason to fetch its hash
 * either).
 *
 * Aggregation by `sourceIds`/`endpoint` happens in the caller (JS), not here:
 * `sourceIds` is a `text[]` column, so SQL `GROUP BY` can't group by array
 * equality the way a caller wants (see `docs-gap-digest.ts`).
 */
export async function getWeakResultAuditEvents(
  db: Db,
  { since, minScore }: WeakResultAuditQuery,
): Promise<WeakResultAuditEvent[]> {
  return db
    .select({
      sourceIds: auditLog.sourceIds,
      endpoint: auditLog.endpoint,
      retrievedCount: auditLog.retrievedCount,
      chunkIds: auditLog.chunkIds,
      topScore: auditLog.topScore,
      screenedOutCount: auditLog.screenedOutCount,
    })
    .from(auditLog)
    .where(
      and(
        gte(auditLog.createdAt, since),
        eq(auditLog.outcome, "ok"),
        inArray(auditLog.endpoint, RETRIEVAL_ENDPOINTS),
        sql`coalesce(${auditLog.screenedOutCount}, 0) = 0`,
        or(
          eq(auditLog.retrievedCount, 0),
          sql`array_length(${auditLog.chunkIds}, 1) IS NULL`,
          lt(auditLog.topScore, minScore),
        ),
      ),
    );
}
