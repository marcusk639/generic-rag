import {
  ComplianceError,
  EgressPolicy,
  GenerationIncompleteError,
  contentScreenCategories,
  identifyingPatterns,
  scanForSensitiveData,
  type ContentScreen,
  type SensitivePatternSetName,
} from "@rag/core";
import type { ComposedSystemPrompt, RetrievalResult } from "@rag/core";
import { buildPrompt } from "./prompt-context.js";
import {
  screenGenerationContext,
  type DroppedContext,
  type SensitivePolicy,
} from "./screen-context.js";

/**
 * Pieces every concrete `Generator` shares: the options contract, the
 * sensitive-data + egress pre-flight, context screening, and the
 * truncation/stream-completion handling. One module so the provider classes
 * (generator.ts, azure-openai-generator.ts) cannot drift apart.
 */
/**
 * Appended to an answer the provider cut off at its output-token limit. A
 * procedure truncated mid-step reads as complete otherwise — the worst shape
 * for an answer users are told to follow near-verbatim.
 */
export const TRUNCATION_NOTICE =
  "\n\n_Answer cut off: the model reached its output limit. Ask a narrower question to get the rest._";

/**
 * Appended when a provider-side safety system stopped the answer: OpenAI /
 * Azure OpenAI `finish_reason: "content_filter"`, Gemini SAFETY-class finish
 * reasons or a blocked prompt, Claude `stop_reason: "refusal"`. Without it a
 * cut-off answer — or an empty one — would read as complete.
 */
export const CONTENT_FILTER_NOTICE =
  "\n\n_Answer stopped by the model provider's safety filter. Rephrase the question or ask about a narrower part of the topic._";

export interface GeneratorOptions {
  apiKey: string;
  model: string;
  maxOutputTokens?: number;
  egressPolicy?: EgressPolicy;
  /** Defaults to `block`. `complianceMode=strict` forces `block` upstream. */
  sensitivePolicy?: SensitivePolicy;
  /**
   * Invoked instead of throwing when `sensitivePolicy === "warn"`. This is the audit
   * signal — a permissive policy must still be observable, otherwise "warn"
   * silently becomes "off". Wired to the pino logger in packages/runtime.
   */
  onSensitiveDetected?: (patterns: string[]) => void;
  /**
   * Pattern sets the pre-flight scans with (`config.sensitivePatternSets`).
   * Omitted → identifiers only; `us-identifiers` is applied either way.
   */
  sensitivePatternSets?: readonly SensitivePatternSetName[];
  /**
   * Override the API base URL. Applies to the `openai` provider only, and is
   * how a self-hosted OpenAI-compatible endpoint (Ollama, vLLM, LM Studio,
   * llama.cpp) is selected — combined with `EMBEDDING_PROVIDER=local` it
   * yields a deployment that makes no third-party calls at all.
   *
   * The egress allow-list applies to THIS host, not to api.openai.com — see
   * `preFlight` below. `EGRESS_ALLOWED_HOSTS` must name it or every call
   * throws `EgressError`.
   *
   * This does NOT relax `sensitivePolicy`. A local-looking host is not verifiable
   * as local, so the scan stays under explicit operator control.
   */
  baseURL?: string;
  /**
   * Transport override. Present so tests can run without network access; in
   * production this is left unset and a redirect-refusing wrapper is used.
   */
  fetch?: typeof globalThis.fetch;
  /**
   * Called when `screen()` removes chunks carrying sensitive data from the
   * context, so the
   * operator can find and fix the source documents.
   */
  /** Called whenever a provider reports the answer hit the output-token limit. */
  onTruncated?: () => void;
  /** Called whenever a provider-side safety stop (filter or refusal) ended the answer. */
  onContentFiltered?: () => void;
  /**
   * Gemini only: explicit thinking budget in tokens. Thinking tokens draw on
   * the same output budget as the answer, so an unset (dynamic) budget can
   * truncate a long answer. `undefined` leaves the provider default.
   */
  thinkingBudget?: number;
  onContextDropped?: (dropped: DroppedContext[]) => void;
  /**
   * Deterministic content screen (`ContentScreen`). When set, a protected term
   * or identifier in the question refuses the request, a passage containing
   * one is dropped from context, and the assembled prompt is checked again
   * before it leaves. Applies under every `sensitivePolicy`, `off` included.
   */
  contentScreen?: ContentScreen;
}

/**
 * Shared sensitive-data + egress pre-flight for every provider. Factored out of the
 * per-provider classes so the two implementations cannot drift — they
 * previously carried byte-identical copies of this logic.
 *
 * Throws `ComplianceError` under `sensitivePolicy === "block"`, and — regardless of
 * policy — whenever the scan matched an **identifying** pattern (`SSN`/`EIN`).
 * `sensitivePolicy` governs only the contextual patterns; see
 * `IDENTIFYING_LABELS` in @rag/core for why the two classes cannot share
 * one knob. `sensitivePolicy === "off"` skips the scan entirely and so disables both,
 * which is correct only where no third-party disclosure occurs.
 *
 * Always throws `EgressError` for a disallowed host (the egress allow-list is a
 * hard boundary and is deliberately not policy-tunable here).
 */
async function runPreFlight(
  prompt: string,
  endpoint: string,
  egressPolicy: EgressPolicy,
  sensitivePolicy: SensitivePolicy,
  onSensitiveDetected?: (patterns: string[]) => void,
  patternSets?: readonly SensitivePatternSetName[],
  contentScreen?: ContentScreen,
): Promise<void> {
  // The deterministic content screen is a hard block whatever the
  // sensitive-data policy says, `off` included: a protected term or an
  // identifier never reaches a model. Categories only, never values.
  const screened = contentScreen
    ? contentScreenCategories(await contentScreen.screen(prompt))
    : [];
  if (screened.length > 0) {
    throw new ComplianceError(
      `Protected content detected in generation input (content screen: ${screened.join(", ")}). ` +
        `Use self-hosted generation or complete the required consent workflow before sending restricted data to an external API.`,
    );
  }
  if (sensitivePolicy !== "off") {
    const scan = scanForSensitiveData(prompt, patternSets);
    if (scan.detected) {
      const identifying = identifyingPatterns(scan.patterns);
      if (sensitivePolicy === "block" || identifying.length > 0) {
        // Name the identifying subset when that is what forced the block, so
        // the operator is not left re-reading a policy that says "warn".
        const cause =
          identifying.length > 0 && sensitivePolicy !== "block"
            ? `identifying patterns: ${identifying.join(", ")} — these block regardless of GENERATION_SENSITIVE_POLICY`
            : `patterns: ${scan.patterns.join(", ")}`;
        throw new ComplianceError(
          `Sensitive data detected in generation input (${cause}). ` +
            `Use self-hosted generation or complete the required consent workflow before sending restricted data to an external API.`,
        );
      }
      onSensitiveDetected?.(scan.patterns);
    }
  }
  egressPolicy.assertAllowed(endpoint);
}

/**
 * What the pre-flight scans: the user prompt, plus the composed system prompt
 * when a consumer prompt contributed to it. Native prompt text is fixed and
 * reviewed, so scanning it on every call would only cost time; a custom one
 * was screened at upload under the pattern sets of THAT moment, and must be
 * re-checked under the sets active now.
 */
function preFlightText(
  prompt: string,
  systemPrompt: ComposedSystemPrompt,
): string {
  return systemPrompt.custom ? `${systemPrompt.text}\n\n${prompt}` : prompt;
}

/**
 * The options the pre-flight and context screen read — every generator
 * carries them, whatever its credential shape.
 */
export type ScreeningOptions = Pick<
  GeneratorOptions,
  | "sensitivePolicy"
  | "onSensitiveDetected"
  | "sensitivePatternSets"
  | "contentScreen"
  | "onContextDropped"
>;

/** Sensitive-data + egress pre-flight under a generator's options. Throws ComplianceError or EgressError. */
export function preFlightOrThrow(
  opts: ScreeningOptions,
  egressPolicy: EgressPolicy,
  endpoint: string,
  text: string,
): Promise<void> {
  return runPreFlight(
    text,
    endpoint,
    egressPolicy,
    opts.sensitivePolicy ?? "block",
    opts.onSensitiveDetected,
    opts.sensitivePatternSets,
    opts.contentScreen,
  );
}

/**
 * The prompt for `answer`/`answerStream`, pre-flighted (with any custom system
 * prompt) by the provider's own `preFlight` before any provider call.
 */
export async function answerPrompt(
  question: string,
  context: RetrievalResult[],
  systemPrompt: ComposedSystemPrompt,
  preFlight: (text: string) => Promise<void>,
): Promise<string> {
  const prompt = buildPrompt(question, context, {
    tagSources: systemPrompt.knowledgeBaseSourceIds.length > 0,
  });
  await preFlight(preFlightText(prompt, systemPrompt));
  return prompt;
}

/** Per-chunk sensitive-data screening under a generator's policy (see screen-context.ts). */
export async function screenContext(
  opts: ScreeningOptions,
  question: string,
  context: RetrievalResult[],
): Promise<RetrievalResult[]> {
  const screened = await screenGenerationContext(
    question,
    context,
    opts.sensitivePolicy ?? "block",
    opts.onSensitiveDetected,
    opts.sensitivePatternSets,
    opts.contentScreen,
  );
  if (screened.dropped.length > 0) {
    opts.onContextDropped?.(screened.dropped);
  }
  return screened.context;
}

/**
 * A provider stream that ends with no finish reason was cut off: each SDK
 * reads a dropped connection as a clean EOF. Failing it makes the caller
 * record an error instead of returning partial text as a finished answer.
 * `answer()` needs no equivalent — a truncated JSON body fails to parse.
 */
export function assertStreamFinished(finished: boolean): void {
  if (!finished) throw new GenerationIncompleteError();
}

export function withContentFilterNotice(
  answer: string,
  filtered: boolean,
  onContentFiltered: (() => void) | undefined,
): string {
  if (!filtered) return answer;
  onContentFiltered?.();
  return answer + CONTENT_FILTER_NOTICE;
}

/**
 * `withContentFilterNotice` for a complete (non-streamed) answer. A stop that
 * left no text returns the notice without its leading blank lines; any other
 * answer is returned untouched apart from the appended notice, so leading
 * whitespace the model produced (an indented code block) survives.
 */
export function answerWithFilterNotice(
  answer: string,
  filtered: boolean,
  onContentFiltered: (() => void) | undefined,
): string {
  const out = withContentFilterNotice(answer, filtered, onContentFiltered);
  return filtered && answer === "" ? out.trimStart() : out;
}

export function withTruncationNotice(
  answer: string,
  truncated: boolean,
  onTruncated: (() => void) | undefined,
): string {
  if (!truncated) return answer;
  onTruncated?.();
  return answer + TRUNCATION_NOTICE;
}
