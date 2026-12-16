import { contextualizeQuestion } from "@rag/rag";
import type { AuthorizationScope, RetrievalResult } from "@rag/core";
import { ComplianceError, EgressError } from "@rag/core";
import type { AskDeps, AskInput, GenerationTrace } from "./ask.js";

/**
 * The knowledge base is indexed as-is, so the same SOP often exists as several
 * copies. Identical chunks from different files would otherwise take several
 * of the `topK` context slots with one passage. Keeps the best-ranked copy.
 *
 * Compared on the chunk BODY: chunk text opens with a `# Title › heading` line
 * that differs between copies with different file names, so that line is
 * ignored, and whitespace and case are normalized.
 */
export function dropDuplicateChunks(
  results: RetrievalResult[],
): RetrievalResult[] {
  const seen = new Set<string>();
  return results.filter((r) => {
    const newline = r.text.indexOf("\n");
    const body =
      r.text.startsWith("# ") && newline !== -1
        ? r.text.slice(newline)
        : r.text;
    const key = body.replace(/\s+/g, " ").trim().toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Per-document diversity cap. Returns a NEW array (no mutation) keeping at most
 * `cap` chunks from any single document, preserving the original relevance
 * order. Stops one long file from crowding out other sources before the
 * generator (or caller) sees the results. `cap <= 0` disables the cap.
 */
export function capChunksPerDocument(
  results: RetrievalResult[],
  cap: number,
): RetrievalResult[] {
  if (cap <= 0) return results;
  const seenPerDoc = new Map<string, number>();
  return results.filter((r) => {
    const count = seenPerDoc.get(r.document.id) ?? 0;
    if (count >= cap) return false;
    seenPerDoc.set(r.document.id, count + 1);
    return true;
  });
}

/**
 * How many extra candidates to fetch when the per-document cap is on. Capping
 * exactly `topK` results silently shrinks the generator's context — worst when
 * one long document dominates the ranking, which is precisely when the cap is
 * meant to make room for other sources.
 */
const CAP_OVERFETCH_MULTIPLIER = 3;

/**
 * Let the generator remove context it must not send (per-chunk sensitive-data screening),
 * BEFORE generation. Everything downstream — the prompt, the citations, and the
 * `retrieved` returned to the caller — uses the screened list, so the `[N]` the
 * model writes always indexes the documents it was actually shown. Empty
 * retrieval is left alone: it short-circuits without a provider call.
 *
 * Records on `trace` how many passages screening removed: `0` for an empty
 * retrieval (nothing could be removed), the full context length when every
 * passage was dropped, and nothing at all when the screen fails for another
 * reason (it did not finish, so the row says it never ran).
 */
export async function screenForGeneration(
  deps: AskDeps,
  question: string,
  trace: Pick<GenerationTrace, "screenedOut">,
  retrieved: RetrievalResult[],
): Promise<RetrievalResult[]> {
  if (retrieved.length === 0) {
    trace.screenedOut = 0;
    return retrieved;
  }
  // `screen` is required by the Generator contract; this guard only tolerates
  // unit-test doubles cast past the type. Every real generator screens.
  if (typeof deps.generator.screen !== "function") return retrieved;
  let screened: RetrievalResult[];
  try {
    screened = await deps.generator.screen(question, retrieved);
  } catch (err) {
    // The question stage inside `screen` repeats `screenQuestion` (A1), which
    // already passed this exact question under the same policy and content
    // screen before retrieval. So a ComplianceError here comes from the passage
    // stage: every passage was dropped.
    if (err instanceof ComplianceError) trace.screenedOut = retrieved.length;
    throw err;
  }
  trace.screenedOut = retrieved.length - screened.length;
  return screened;
}

/**
 * The text retrieval searches with, screened for sensitive data BEFORE it is embedded.
 *
 * Retrieval embeds the query with the configured provider, which may be an
 * external API. The generation pre-flight only protects the generation call,
 * so a question carrying a client identifier used to reach the embedding API
 * first. The question is screened here, under the generator's sensitive-data policy,
 * and a blocking match fails the request before any provider call.
 *
 * With conversation history, the follow-up is rewritten into a standalone
 * question. The rewrite can carry an identifier forward from an EARLIER turn,
 * so it is screened too; a blocked rewrite falls back to the (already
 * screened) original question. Every fallback is logged, never swallowed.
 */
async function retrievalQuery(deps: AskDeps, input: AskInput): Promise<string> {
  await screenQuestion(deps, input.question);
  const complete = deps.generator.complete?.bind(deps.generator);
  if (!complete || !input.history?.length) return input.question;

  const rewritten = await contextualizeQuestion(
    complete,
    input.question,
    input.history,
    {
      onError: (err) =>
        deps.logger.warn(
          {
            err,
            marker:
              err instanceof ComplianceError || err instanceof EgressError
                ? "ask.condensation_blocked"
                : "ask.condensation_failed",
          },
          "follow-up condensation failed; retrieving with the original question",
        ),
    },
  );
  if (rewritten === input.question) return rewritten;
  try {
    await screenQuestion(deps, rewritten);
    return rewritten;
  } catch (err) {
    deps.logger.warn(
      { err, marker: "ask.rewrite_blocked" },
      "rewritten follow-up failed sensitive-data screening; retrieving with the original question",
    );
    return input.question;
  }
}

/** Throws (ComplianceError) when `text` must not be sent to a provider. */
async function screenQuestion(deps: AskDeps, text: string): Promise<void> {
  // `screen` is required by the Generator contract; the guard only tolerates
  // unit-test doubles cast past the type.
  if (typeof deps.generator.screen === "function") {
    await deps.generator.screen(text, []);
  }
}

export async function retrieveForAnswer(
  deps: AskDeps,
  input: AskInput,
  defaultTopK: number,
  scope: AuthorizationScope,
  maxChunksPerDocument: number,
): Promise<RetrievalResult[]> {
  const query = buildQuery(
    input,
    defaultTopK,
    await retrievalQuery(deps, input),
  );
  // Always over-fetch: both duplicate collapse and the per-document cap
  // remove candidates, and without spare candidates the context would shrink
  // below topK instead of being backfilled.
  const candidates = await deps.retriever.search(
    { ...query, topK: query.topK * CAP_OVERFETCH_MULTIPLIER },
    scope,
  );
  return capChunksPerDocument(
    dropDuplicateChunks(candidates),
    maxChunksPerDocument,
  ).slice(0, query.topK);
}

function buildQuery(input: AskInput, defaultTopK: number, query: string) {
  return {
    query,
    topK: input.topK ?? defaultTopK,
    ...(input.sourceIds ? { sourceIds: input.sourceIds } : {}),
    ...(input.filter ? { filter: input.filter } : {}),
  };
}
