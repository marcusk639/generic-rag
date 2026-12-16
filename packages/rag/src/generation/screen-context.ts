import {
  contentScreenCategories,
  ComplianceError,
  screenTexts,
  identifyingPatterns,
  scanForSensitiveData,
  type ContentScreen,
  type RetrievalResult,
  type SensitivePatternSetName,
} from "@rag/core";

export type SensitivePolicy = "block" | "warn" | "off";

export interface DroppedContext {
  chunkId: string;
  documentId: string;
  patterns: string[];
}

export interface ScreenedContext {
  context: RetrievalResult[];
  dropped: DroppedContext[];
}

/** Passage text as sent to the model: title, heading path, chunk text. */
function passageOf(r: RetrievalResult): string {
  return [r.document.title, r.chunk.headingPath.join(" › "), r.text].join("\n");
}

/** Would this set of detected patterns block under `policy`? */
function blocks(patterns: string[], policy: SensitivePolicy): boolean {
  if (patterns.length === 0) return false;
  return policy === "block" || identifyingPatterns(patterns).length > 0;
}

/** What a query screen is refusing: the wording names it in the error. */
export type ScreenedSubject = "question" | "search query";

export interface ScreenQueryOptions {
  policy: SensitivePolicy;
  patternSets?: readonly SensitivePatternSetName[];
  contentScreen?: ContentScreen;
  /** Called with the non-blocking matches, only when there are any. */
  onSensitiveDetected?: (patterns: string[]) => void;
  subject: ScreenedSubject;
}

/** The noun used after "from the" and the verb used before "again". */
const SUBJECT_WORDING: Record<
  ScreenedSubject,
  { short: string; retry: string }
> = {
  question: { short: "question", retry: "ask" },
  "search query": { short: "query", retry: "search" },
};

/**
 * Screen a question or search query on its own, before it is embedded or sent
 * to a model. Throws a ComplianceError naming `subject`; never drops or
 * degrades.
 *
 * - The content screen runs first under every policy, including `off`: `off`
 *   relaxes the contextual patterns for a deployment with no third-party
 *   disclosure, never the content screen. Categories only.
 * - Then, unless the policy is `off`, the sensitive-data scan: a match that
 *   blocks under `policy` throws; pattern labels only, never matched text.
 *
 * Returns the non-blocking matches (empty under `off`), and reports them via
 * `onSensitiveDetected` when there are any.
 */
export async function screenQuery(
  text: string,
  opts: ScreenQueryOptions,
): Promise<string[]> {
  const { short, retry } = SUBJECT_WORDING[opts.subject];
  const hits = opts.contentScreen
    ? contentScreenCategories(await opts.contentScreen.screen(text))
    : [];
  if (hits.length > 0) {
    throw new ComplianceError(
      `Protected content detected in the ${opts.subject} (content screen: ${hits.join(", ")}). ` +
        `Remove protected names and identifiers from the ${short} and ${retry} again.`,
    );
  }
  if (opts.policy === "off") return [];

  const scan = scanForSensitiveData(text, opts.patternSets);
  if (blocks(scan.patterns, opts.policy)) {
    throw new ComplianceError(
      `Sensitive data detected in the ${opts.subject} (patterns: ${scan.patterns.join(", ")}). ` +
        `Remove personal identifiers from the ${short} and ${retry} again.`,
    );
  }
  if (scan.patterns.length > 0) opts.onSensitiveDetected?.(scan.patterns);
  return scan.patterns;
}

export interface ScreenedPassages<T extends RetrievalResult> {
  kept: T[];
  dropped: DroppedContext[];
  /** Non-blocking matches in the kept passages, deduplicated, in order. */
  warned: string[];
}

/**
 * Screen each passage on its own (title, heading path and text, as sent to a
 * model or returned to a caller) and drop the ones that must not leave.
 *
 * - The content screen applies under every policy, including `off`; a hit
 *   drops the passage with `client-screen:<category>` labels (the prefix is
 *   kept as-is: logs, alerts and audit rows already key on it). All passages
 *   go to the screen in one batch, so a remote provider makes one request.
 * - Unless the policy is `off`, a passage whose sensitive matches block under
 *   `policy` is dropped with those pattern labels. Identifying patterns block
 *   under `warn` too.
 * - Under `warn`, non-blocking matches in kept passages are returned in
 *   `warned`.
 *
 * Never throws on its own account and never logs: what to do when every
 * passage is dropped, and what to log, is the caller's decision. A throwing
 * content screen or scanner propagates, so a caller fails closed.
 */
export async function screenPassages<T extends RetrievalResult>(
  context: readonly T[],
  policy: SensitivePolicy,
  patternSets: readonly SensitivePatternSetName[] | undefined,
  contentScreen: ContentScreen | undefined,
): Promise<ScreenedPassages<T>> {
  const kept: T[] = [];
  const dropped: DroppedContext[] = [];
  const warned = new Set<string>();
  const passages = context.map(passageOf);
  const hits = contentScreen
    ? await screenTexts(contentScreen, passages)
    : passages.map(() => []);
  for (const [i, r] of context.entries()) {
    const passage = passages[i]!;
    const screened = contentScreenCategories(hits[i]!);
    if (screened.length > 0) {
      dropped.push({
        chunkId: r.chunk.id,
        documentId: r.document.id,
        patterns: screened.map((c) => `client-screen:${c}`),
      });
      continue;
    }
    if (policy === "off") {
      kept.push(r);
      continue;
    }
    const scan = scanForSensitiveData(passage, patternSets);
    if (blocks(scan.patterns, policy)) {
      dropped.push({
        chunkId: r.chunk.id,
        documentId: r.document.id,
        patterns: scan.patterns,
      });
    } else {
      for (const p of scan.patterns) warned.add(p);
      kept.push(r);
    }
  }
  return { kept, dropped, warned: [...warned] };
}

/**
 * Remove chunks carrying sensitive data from generation context, one chunk at
 * a time.
 *
 * The prompt used to be scanned as a single string, so one retrieved chunk
 * with a false-positive match failed EVERY question that happened to retrieve
 * it, and the user had no way to tell why. Screening per chunk keeps the same
 * guarantee — nothing that would block reaches the provider — while answering
 * from the chunks that are clean.
 *
 * - The question is screened on its own (`screenQuery`): a user who typed an
 *   identifier gets a ComplianceError naming the question, not a silently
 *   degraded answer.
 * - A chunk is screened together with its document title and heading path,
 *   which are sent to the model as attributes (`screenPassages`).
 * - With a content screen, a question holding a protected term or an
 *   identifier is refused, and a passage that does is dropped, regardless of
 *   policy, including `off`.
 * - If nothing survives, a ComplianceError is thrown, as before.
 * - Under `warn`, matches that do not block are reported via `onSensitiveDetected`.
 *
 * The provider call still runs the whole-prompt pre-flight afterwards; this
 * narrows what reaches it, it does not replace it.
 */
export async function screenGenerationContext(
  question: string,
  context: RetrievalResult[],
  policy: SensitivePolicy,
  onSensitiveDetected?: (patterns: string[]) => void,
  patternSets?: readonly SensitivePatternSetName[],
  contentScreen?: ContentScreen,
): Promise<ScreenedContext> {
  // No callback here: the question's matches are reported once, together
  // with the passages', and only if the request is not refused below.
  const questionPatterns = await screenQuery(question, {
    policy,
    patternSets,
    contentScreen,
    subject: "question",
  });
  const { kept, dropped, warned } = await screenPassages(
    context,
    policy,
    patternSets,
    contentScreen,
  );

  if (kept.length === 0 && context.length > 0) {
    // Under `off` only the content screen drops passages.
    throw new ComplianceError(
      policy === "off"
        ? `Protected content in every retrieved passage (${dropped.length} dropped). ` +
            "Use self-hosted generation or complete the required consent workflow before sending restricted data to an external API."
        : `Sensitive data detected in every retrieved passage (${dropped.length} dropped). ` +
            "Use self-hosted generation or complete the required consent workflow before sending restricted data to an external API.",
    );
  }
  // The question's patterns first, as before.
  const reported = new Set<string>([...questionPatterns, ...warned]);
  if (reported.size > 0) onSensitiveDetected?.([...reported]);
  return { context: kept, dropped };
}
