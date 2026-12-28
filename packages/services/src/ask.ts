import { randomUUID } from "node:crypto";
import type { Citation, Generator } from "@rag/rag";
import {
  buildCitations,
  filterCitationsToAnswer,
  findInvalidCitations,
  type ConversationTurn,
} from "@rag/rag";
import type {
  AuthorizationScope,
  ComposedSystemPrompt,
  RetrievalResult,
  SanitizedRetrievalResult,
} from "@rag/core";
import { MAX_ASK_TOP_K, sanitizeRetrievalResults } from "@rag/core";
import { getChunksByOrdinals } from "@rag/db";
import { retrieveForAnswer, screenForGeneration } from "./ask-retrieval.js";
import {
  assertAuditCallerArgument,
  recordRetrievalAudit,
  type AuditCaller,
} from "./audit.js";
import {
  NO_MODEL_PROVENANCE,
  resolveSystemPrompt,
  type AnswerProvenance,
} from "./consumer-prompts.js";
import type { ServiceDeps } from "./deps.js";
import { GenerationNotConfiguredError } from "./errors.js";
import { EMPTY_ANSWER, isRefusal } from "./refusal.js";

export { capChunksPerDocument, dropDuplicateChunks } from "./ask-retrieval.js";

/**
 * `ServiceDeps` with the generator proven non-null. Retrieval+generation logic
 * is typed against this so "no generator" is unrepresentable in the core path;
 * the one place that proves it is the seam in `auditedAskEvents`.
 */
export type AskDeps = Omit<ServiceDeps, "generator"> & {
  generator: Generator;
};

export interface AskInput {
  question: string;
  /** Falls back to `defaultTopK` when omitted. */
  topK?: number;
  sourceIds?: string[];
  filter?: Record<string, string | string[]>;
  /**
   * Prior turns of the conversation, already resolved by the transport (today
   * the request body; later a server-side session). Used ONLY to rewrite a
   * follow-up into a standalone RETRIEVAL query — generation always receives
   * `question` itself. How many turns count is decided by the condenser.
   */
  history?: ConversationTurn[];
}

/**
 * Server-sourced review status stamped on every generated answer. AI output is
 * a DRAFT that a qualified practitioner must review before use. It is a typed field (not free text in the answer body) so a transport or
 * UI cannot silently drop it, and it is set HERE — never by the client.
 */
export const REVIEW_STATUS = "draft_requires_practitioner_review" as const;
export const ANSWER_DISCLAIMER =
  "Draft — AI-generated and may be inaccurate. Requires review by a qualified " +
  "practitioner before use.";

export interface AskResult {
  answer: string;
  citations: Citation[];
  retrieved: SanitizedRetrievalResult[];
  /** Always present; AI answers are drafts pending practitioner review. */
  reviewStatus: typeof REVIEW_STATUS;
  /** Human-readable form of `reviewStatus` for direct display. */
  disclaimer: string;
  /** Stable id for this answer; feedback references it. */
  answerId: string;
  /** Citation problems detected in the answer; empty when it checks out. */
  citationWarnings: CitationWarning[];
}

/**
 * What was handed to the generator and under which prompt, for the audit row.
 * Owned by the audit wrapper (`auditedAskEvents`), because a request that fails or is abandoned
 * never returns a result to read it from. Stays empty until generation starts,
 * so empty retrieval and an early refusal record no passages and no provenance.
 */
export interface GenerationTrace {
  retrieved: RetrievalResult[];
  provenance: AnswerProvenance;
  /**
   * Passages `screenForGeneration` removed. Unset until screening has run, so
   * a request refused or failed before it records `null`; see
   * `RetrievalAuditEvent.screenedOut` for the full rule.
   */
  screenedOut?: number;
}

function newGenerationTrace(): GenerationTrace {
  return { retrieved: [], provenance: NO_MODEL_PROVENANCE };
}

/** The fields of an `ask` audit event that do not depend on how it ended. */
function askAuditEvent(
  caller: AuditCaller,
  input: AskInput,
  trace: GenerationTrace,
) {
  return {
    caller,
    endpoint: "ask",
    question: input.question,
    retrieved: trace.retrieved,
    provenance: trace.provenance,
    screenedOut: trace.screenedOut,
  } as const;
}

/**
 * A citation problem `filterCitationsToAnswer` would otherwise hide:
 * - `invalid_citation`: the answer cites `[N]` for no retrieved document.
 * - `uncited_answer`: a non-refusal answer with no valid citation left.
 *
 * Not a per-claim check: an answer with one valid citation and other
 * unsupported claims produces no warning, so an empty list is not proof the
 * whole answer is grounded.
 */
export type CitationWarning =
  { kind: "invalid_citation"; indices: number[] } | { kind: "uncited_answer" };

export { EMPTY_ANSWER } from "./refusal.js";

/**
 * The citations an answer actually references, plus warnings for what could
 * not be verified. Built once, in the one pipeline (`askEvents`), from the
 * context the generator saw.
 * Logs only the answerId and warning shape — never question or answer text,
 * whose retention AUDIT_LOG_CONTENT governs.
 */
function verifyCitations(
  logger: ServiceDeps["logger"],
  answerId: string,
  answer: string,
  retrieved: RetrievalResult[],
): Pick<AskResult, "citations" | "citationWarnings"> {
  const all = buildCitations(retrieved);
  const citations = filterCitationsToAnswer(answer, all);
  const invalid = findInvalidCitations(answer, all);
  const citationWarnings: CitationWarning[] = [
    ...(invalid.length > 0
      ? [{ kind: "invalid_citation" as const, indices: invalid }]
      : []),
    ...(citations.length === 0 && !isRefusal(answer)
      ? [{ kind: "uncited_answer" as const }]
      : []),
  ];
  if (citationWarnings.length > 0) {
    logger.warn(
      { answerId, citationWarnings },
      "answer citations could not be verified",
    );
  }
  return { citations, citationWarnings };
}

/**
 * Retrieval + grounded generation. Transport-agnostic core of POST /ask and
 * the `ask` MCP tool.
 *
 * - Throws `GenerationNotConfiguredError` when no generator is configured.
 * - Short-circuits with a fixed answer when retrieval returns nothing (the
 *   model would otherwise hallucinate).
 *
 * `scope` is the MANDATORY confidentiality boundary (P1) — the same enforced
 * source-id scope applied to /search. Generation runs against the screened but
 * unsanitized results (the generator returns answer text only; citations are
 * built here, from the same results), but the
 * `retrieved` array returned to the caller is passed through the metadata
 * allowlist (P2) so non-exposable metadata never leaves the service.
 *
 * `consumerId` selects the consumer's generation prompt and MUST come from
 * the verified principal (never a request body or header). `null` means the
 * native prompt. It is required so no caller can forget it.
 *
 * Writes one `audit_log` row on behalf of `caller`, including when the request
 * is refused or fails. `GenerationNotConfiguredError` writes none: nothing was
 * embedded or sent, and it is a permanent misconfiguration.
 */
export async function askQuestion(
  deps: ServiceDeps,
  input: AskInput,
  defaultTopK: number,
  scope: AuthorizationScope,
  consumerId: string | null,
  caller: AuditCaller,
  maxChunksPerDocument = 0,
  options: AskOptions = {},
): Promise<AskResult> {
  let result: AskResult | null = null;
  for await (const event of auditedAskEvents(
    deps,
    input,
    defaultTopK,
    scope,
    consumerId,
    caller,
    maxChunksPerDocument,
    options,
    wholeText,
  )) {
    if (event.type === "done") {
      // An explicit field list, never a rest-spread: `/ask` has no response
      // schema, so anything later added to `done` would reach the body. The
      // order is the body's key order on the wire.
      result = {
        answer: event.answer,
        citations: event.citations,
        citationWarnings: event.citationWarnings,
        retrieved: event.retrieved,
        reviewStatus: event.reviewStatus,
        disclaimer: event.disclaimer,
        answerId: event.answerId,
      };
    }
  }
  // Unreachable: the pipeline ends in `done` or throws.
  if (!result) throw new Error("ask pipeline ended without a done event");
  return result;
}

/**
 * Tests are not type-checked here, and the argument after `scope` used to be
 * `maxChunksPerDocument` — a number passed into this slot would otherwise
 * select no consumer silently. Fail loud instead.
 */
function assertConsumerIdArgument(consumerId: unknown): void {
  if (consumerId !== null && typeof consumerId !== "string") {
    throw new TypeError(
      "askQuestion: consumerId must be a string or null (the argument after scope)",
    );
  }
}

/**
 * "Small-to-big" context expansion. For the top `documents` documents in the
 * ranking, fetch up to `chunksPerDocument` chunks adjacent to the ones that
 * were retrieved, so a procedure whose steps span several chunks reaches the
 * generator whole rather than as isolated fragments.
 */
export interface NeighborExpansion {
  /** How many top-ranked documents to expand. `0` disables expansion. */
  documents: number;
  /** Maximum extra chunks fetched per expanded document. */
  chunksPerDocument: number;
}

/** Tuning for /ask beyond the per-document cap. Every field is optional. */
export interface AskOptions {
  neighborExpansion?: NeighborExpansion;
  /**
   * Relevance floor. Chunks with no keyword match AND dense (cosine)
   * similarity below this are dropped before generation; if none remain the
   * fixed refusal is returned without a model call. Unset disables it — tune
   * it from the audit log's `top_score` distribution for the live embedder.
   */
  minDenseSimilarity?: number;
}

/**
 * Share of the question's search terms a chunk must contain to bypass the
 * cosine floor. Measured on the SOP corpus: identifier questions ("what is
 * ABC-123") cover 0.6-1.0; an off-topic question sharing one common word
 * ("client") covers 0.33.
 */
export const MIN_KEYWORD_COVERAGE = 0.5;

/**
 * Hybrid search always returns its nearest neighbours, so without a floor an
 * off-topic question still reaches the model with whatever was least unlike
 * it. A chunk covering most of the question's keywords is kept regardless:
 * identifiers and form numbers score low on cosine similarity by nature.
 *
 * `sparseScore > 0` alone is not that signal — the sparse arm ORs lexemes, so
 * any single shared word scores. It is only the fallback for results that
 * carry no `keywordCoverage`.
 */
export function applyRelevanceFloor(
  results: RetrievalResult[],
  minDenseSimilarity: number | undefined,
): RetrievalResult[] {
  if (minDenseSimilarity === undefined) return results;
  return results.filter((r) => {
    if (r.denseScore >= minDenseSimilarity) return true;
    return r.keywordCoverage === undefined
      ? r.sparseScore > 0
      : r.keywordCoverage >= MIN_KEYWORD_COVERAGE;
  });
}

export const NO_NEIGHBOR_EXPANSION: NeighborExpansion = {
  documents: 0,
  chunksPerDocument: 0,
};

/**
 * Add neighbouring chunks of the top documents to `results`. Originals keep
 * their positions; added chunks are appended with zero scores (they were not
 * retrieved on relevance) and share their document's object. Neighbour order
 * follows the rank of the retrieved chunk they sit beside, so a small budget
 * spends itself around the best evidence first.
 *
 * Only documents already present in `results` are touched, and those were
 * returned by the scope-enforced retriever, so expansion cannot widen access.
 * A failure degrades to the unexpanded results rather than failing the answer.
 */
export async function expandWithNeighbors(
  deps: Pick<ServiceDeps, "db" | "logger">,
  results: RetrievalResult[],
  expansion: NeighborExpansion,
): Promise<RetrievalResult[]> {
  if (expansion.documents <= 0 || expansion.chunksPerDocument <= 0) {
    return results;
  }

  const byDocument = new Map<string, RetrievalResult[]>();
  for (const r of results) {
    const list = byDocument.get(r.document.id);
    if (list) list.push(r);
    else byDocument.set(r.document.id, [r]);
  }
  const topDocuments = [...byDocument.entries()].slice(0, expansion.documents);

  try {
    const added = await Promise.all(
      topDocuments.map(async ([documentId, hits]) => {
        const have = new Set(hits.map((h) => h.chunk.ordinal));
        const wanted: number[] = [];
        for (const h of hits) {
          for (const o of [h.chunk.ordinal - 1, h.chunk.ordinal + 1]) {
            if (o >= 0 && !have.has(o) && !wanted.includes(o)) wanted.push(o);
          }
        }
        const ordinals = wanted.slice(0, expansion.chunksPerDocument);
        if (ordinals.length === 0) return [];
        const rows = await getChunksByOrdinals(deps.db, documentId, ordinals);
        const document = hits[0]!.document;
        return rows.map((row): RetrievalResult => ({
          text: row.text,
          score: 0,
          denseScore: 0,
          sparseScore: 0,
          document,
          chunk: {
            id: row.id,
            ordinal: row.ordinal,
            headingPath: row.headingPath,
            ...(row.page != null ? { page: row.page } : {}),
          },
        }));
      }),
    );
    // `MAX_ASK_TOP_K` is justified in TOKENS (~800 per chunk, see
    // packages/core/src/validation.ts), but it bounds only the `topK` slice —
    // this function appends AFTER it, so without a backstop the prompt could
    // carry `documents × chunksPerDocument` more chunks than the stated bound
    // (38 at the defaults, 44 measured in ask-neighbors.test.ts).
    //
    // `Math.max` guards the sign deliberately: with a set already at or over
    // the budget a bare `slice(0, budget)` would take a NEGATIVE count and
    // silently drop real retrieved chunks off the end, which is worse than the
    // overrun it is meant to fix. Neighbours are flattened in top-document
    // order, so truncating from the end drops the least-relevant context.
    const budget = Math.max(0, MAX_ASK_TOP_K - results.length);
    return [...results, ...added.flat().slice(0, budget)];
  } catch (err) {
    deps.logger.warn(
      { err, marker: "ask.neighbor_expansion_failed" },
      "neighbour chunk expansion failed; answering from retrieved chunks only",
    );
    return results;
  }
}

/**
 * Incremental answer text chunk, or the terminal payload carrying citations
 * and the (PII-allowlisted) retrieved results. Mirrors the SSE event contract
 * consumed by the web client's stream parser, except `done.answer`, which stays
 * server-side.
 */
export type AskStreamEvent =
  | { type: "token"; text: string }
  | {
      type: "done";
      /** The whole answer text, for the audit row and `askQuestion`. Not sent over SSE. */
      answer: string;
      citations: Citation[];
      citationWarnings: CitationWarning[];
      retrieved: SanitizedRetrievalResult[];
      reviewStatus: typeof REVIEW_STATUS;
      disclaimer: string;
      answerId: string;
    };

/**
 * Streaming counterpart of `askQuestion`. Same confidentiality scope (P1),
 * empty-retrieval short-circuit, and metadata allowlist (P2) — but yields the
 * answer incrementally so transports can forward tokens as they arrive.
 *
 * Throws `GenerationNotConfiguredError` on the first `next()` (before any token) when
 * no generator is configured, so a transport can still map it to a 503 before
 * committing to a streaming response.
 *
 * Writes one `audit_log` row on behalf of `caller` once the stream ends, however
 * it ends; a consumer that leaves before `done` gets `aborted`. See
 * `auditedAskEvents`.
 */
export function askQuestionStream(
  deps: ServiceDeps,
  input: AskInput,
  defaultTopK: number,
  scope: AuthorizationScope,
  consumerId: string | null,
  caller: AuditCaller,
  maxChunksPerDocument = 0,
  options: AskOptions = {},
): AsyncGenerator<AskStreamEvent> {
  return auditedAskEvents(
    deps,
    input,
    defaultTopK,
    scope,
    consumerId,
    caller,
    maxChunksPerDocument,
    options,
    streamedText,
  );
}

/** Where the answer text comes from: the model's stream, or its whole reply. */
type GenerateText = (
  generator: Generator,
  question: string,
  context: RetrievalResult[],
  systemPrompt: ComposedSystemPrompt,
) => AsyncIterable<string>;

const streamedText: GenerateText = (
  generator,
  question,
  context,
  systemPrompt,
) => generator.answerStream(question, context, systemPrompt);

// Non-streaming on purpose, for `/ask` and MCP: the streaming call is not yet
// proven equivalent. An overload reported after a stream's 200 is not retried
// where the same overload before a response is (the OpenAI and Anthropic SDKs'
// default retries), and a filtered finish can return different text.
const wholeText: GenerateText = async function* (
  generator,
  question,
  context,
  systemPrompt,
) {
  yield (await generator.answer(question, context, systemPrompt)).answer;
};

/**
 * The one audit wrapper around the pipeline, for both public entry points.
 * Writes one `audit_log` row once the stream ends, however it ends. A consumer
 * that stops pulling before `done` (a client that left) gets `aborted`, because
 * passages may already have reached the provider. `done` is recorded BEFORE
 * it is yielded, so leaving at that instant still counts as answered: the
 * answer was fully generated. A stream that is never started records nothing,
 * because nothing happened. Argument checks and `GenerationNotConfiguredError`
 * run on the first `next()`, before the row's `try`, so they write no row.
 */
async function* auditedAskEvents(
  deps: ServiceDeps,
  input: AskInput,
  defaultTopK: number,
  scope: AuthorizationScope,
  consumerId: string | null,
  caller: AuditCaller,
  maxChunksPerDocument: number,
  options: AskOptions,
  generateText: GenerateText,
): AsyncGenerator<AskStreamEvent> {
  assertConsumerIdArgument(consumerId);
  assertAuditCallerArgument(caller);
  if (!deps.generator) {
    throw new GenerationNotConfiguredError();
  }
  const trace = newGenerationTrace();
  let done: Extract<AskStreamEvent, { type: "done" }> | null = null;
  let failure: { error: unknown } | null = null;
  try {
    // Past this seam the generator is proven present; the pipeline runs on the
    // narrowed `AskDeps` so it never has to re-check (or `!`-assert) the nullable.
    for await (const event of askEvents(
      { ...deps, generator: deps.generator },
      input,
      defaultTopK,
      scope,
      consumerId,
      maxChunksPerDocument,
      options,
      trace,
      generateText,
    )) {
      if (event.type === "done") done = event;
      yield event;
    }
  } catch (err) {
    failure = { error: err };
    throw err;
  } finally {
    // Synchronous on purpose: no `yield` or `await` belongs in this `finally`,
    // which also runs when the consumer calls `return()`.
    const audited = askAuditEvent(caller, input, trace);
    if (failure) {
      recordRetrievalAudit(deps, {
        ...audited,
        outcome: "error",
        error: failure.error,
      });
    } else if (done) {
      recordRetrievalAudit(deps, {
        ...audited,
        outcome: "ok",
        answer: done.answer,
        answerId: done.answerId,
      });
    } else {
      recordRetrievalAudit(deps, { ...audited, outcome: "aborted" });
    }
  }
}

/**
 * The ask pipeline: retrieve, floor, expand, screen, resolve the prompt from
 * the sources that survived, then generate. Shared by every entry point: `/ask/stream` takes its text from
 * `streamedText`, `/ask` and MCP from `wholeText`.
 */
async function* askEvents(
  deps: AskDeps,
  input: AskInput,
  defaultTopK: number,
  scope: AuthorizationScope,
  consumerId: string | null,
  maxChunksPerDocument: number,
  options: AskOptions,
  trace: GenerationTrace,
  generateText: GenerateText,
): AsyncGenerator<AskStreamEvent> {
  const answerId = randomUUID();
  const screened = await screenForGeneration(
    deps,
    input.question,
    trace,
    await expandWithNeighbors(
      deps,
      applyRelevanceFloor(
        await retrieveForAnswer(
          deps,
          input,
          defaultTopK,
          scope,
          maxChunksPerDocument,
        ),
        options.minDenseSimilarity,
      ),
      options.neighborExpansion ?? NO_NEIGHBOR_EXPANSION,
    ),
  );
  // Once, after retrieval and screening: which knowledge-base instructions
  // apply depends on which sources the answer draws on. The rows that shape
  // the answer are the rows the audit records, and a DB error fails the
  // request before any generation call. Nothing retrieved → nothing to read.
  if (screened.length === 0) {
    yield { type: "token", text: EMPTY_ANSWER };
    yield {
      type: "done",
      answer: EMPTY_ANSWER,
      citations: [],
      citationWarnings: [],
      retrieved: [],
      reviewStatus: REVIEW_STATUS,
      disclaimer: ANSWER_DISCLAIMER,
      answerId,
    };
    return;
  }
  // Never empty: resolveSystemPrompt refuses rather than drop every passage.
  const {
    systemPrompt,
    provenance,
    context: retrieved,
  } = await resolveSystemPrompt(deps, consumerId, screened);

  trace.retrieved = retrieved;
  trace.provenance = provenance;
  let answerText = "";
  for await (const chunk of generateText(
    deps.generator,
    input.question,
    retrieved,
    systemPrompt,
  )) {
    if (chunk) {
      answerText += chunk;
      yield { type: "token", text: chunk };
    }
  }

  yield {
    type: "done",
    answer: answerText,
    // Faithful to what the answer actually cites, not everything retrieved.
    ...verifyCitations(deps.logger, answerId, answerText, retrieved),
    retrieved: sanitizeRetrievalResults(retrieved),
    reviewStatus: REVIEW_STATUS,
    disclaimer: ANSWER_DISCLAIMER,
    answerId,
  };
}
