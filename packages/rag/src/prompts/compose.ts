import { createHash } from "node:crypto";
import { CONSUMER_BLOCK_DELIMITER, type ComposedSystemPrompt } from "@rag/core";
import { loadPrompt } from "./index.js";

/**
 * Deterministic composition of the generation system prompt.
 *
 *   slot                        native  combine  replace
 *   generation-persona.md       yes     yes      — (consumer text instead)
 *   generation-safety-floor.md  yes     yes      yes
 *   generation-native.md        yes     yes      —
 *   <knowledge_base_instructions> —     yes      yes   (one per source prompt given)
 *   <consumer_instructions>     —       yes      yes
 *   generation-closing.md       —       yes      yes
 *
 * Knowledge-base blocks alone (no consumer) compose like combine mode.
 * Order: persona → floor → native → knowledge-base blocks → consumer block →
 * closing. The closing line states the precedence (floor > consumer >
 * knowledge base > native), scopes each knowledge-base block to the
 * documents carrying its `source=`, and restates the three invariants, so
 * consumer or knowledge-base text never ends the prompt.
 *
 * Plain concatenation: consumer text is never passed through `renderPrompt`,
 * so `{{…}}`, `$&` and friends stay literal.
 */

/**
 * Identifies the persona/floor/native/closing file set, plus the
 * `generation-request` template every answer call wraps the question in.
 * Bump it whenever any
 * of those files changes (a test pins the files' hash to this value): an
 * audit row reproduces its composed prompt from this version plus its
 * `consumer_prompt_id` and `source_prompt_ids` (in block order).
 */
export const PROMPT_BUNDLE_VERSION = "2026-12-27.1";

export type ConsumerPromptMode = "combine" | "replace";

export interface ConsumerPromptInput {
  mode: ConsumerPromptMode;
  /** Canonical (screened, NFC) consumer text. */
  content: string;
}

export interface SourcePromptInput {
  /** The source the instructions govern; becomes the block's `source=`. */
  sourceId: string;
  /** Canonical (screened, NFC) knowledge-base text. */
  content: string;
}

const PERSONA = loadPrompt("generation-persona");
const FLOOR = loadPrompt("generation-safety-floor");
const NATIVE = loadPrompt("generation-native");
const CLOSING = loadPrompt("generation-closing");

/**
 * Last-line defence for the block boundary. Upload screening refuses the same
 * pattern (shared from @rag/core); this re-checks at composition time so a
 * row stored under an older screener can never close its own block.
 */
const DELIMITER = CONSUMER_BLOCK_DELIMITER;

/**
 * Source ids are server-assigned UUIDs, never user text; this keeps one from
 * ever opening an attribute or a tag if that assumption breaks.
 */
const SOURCE_ID = /^[A-Za-z0-9_-]+$/;

function brand(
  text: string,
  custom: boolean,
  knowledgeBaseSourceIds: readonly string[] = [],
): ComposedSystemPrompt {
  return {
    text,
    custom,
    sha256: createHash("sha256").update(text).digest("hex"),
    knowledgeBaseSourceIds,
  } as ComposedSystemPrompt;
}

function wrapBlock(
  label: string,
  tag: string,
  rawContent: string,
  attributes = "",
): string {
  const content = rawContent.trim();
  if (content.length === 0) {
    throw new Error(`${label} prompt content is empty`);
  }
  if (DELIMITER.test(content)) {
    throw new Error(
      `${label} prompt content contains a composition delimiter; refusing to compose`,
    );
  }
  return `<${tag}${attributes}>\n${content}\n</${tag}>`;
}

function knowledgeBaseBlocks(sources: readonly SourcePromptInput[]): string[] {
  const seen = new Set<string>();
  return sources.map(({ sourceId, content }) => {
    if (!SOURCE_ID.test(sourceId)) {
      throw new Error("knowledge-base source id is not a plain identifier");
    }
    if (seen.has(sourceId)) {
      throw new Error(
        "duplicate knowledge-base source id; refusing to compose",
      );
    }
    seen.add(sourceId);
    return wrapBlock(
      "knowledge-base",
      "knowledge_base_instructions",
      content,
      ` source="${sourceId}"`,
    );
  });
}

export function composeSystemPrompt(
  consumer?: ConsumerPromptInput | null,
  sources?: readonly SourcePromptInput[] | null,
): ComposedSystemPrompt {
  const kbSources = sources ?? [];
  if (!consumer && kbSources.length === 0) return NATIVE_SYSTEM_PROMPT;
  const kbBlocks = knowledgeBaseBlocks(kbSources);
  const consumerBlock = consumer
    ? [wrapBlock("consumer", "consumer_instructions", consumer.content)]
    : [];
  const parts =
    consumer?.mode === "replace"
      ? [FLOOR, ...kbBlocks, ...consumerBlock, CLOSING]
      : [PERSONA, FLOOR, NATIVE, ...kbBlocks, ...consumerBlock, CLOSING];
  return brand(
    parts.join("\n\n"),
    true,
    kbSources.map((s) => s.sourceId),
  );
}

/**
 * A general-purpose, document-grounded answerer: users may ask any kind of
 * question (fact lookup, how-to, summary, comparison, explanation) against a
 * document corpus that is deliberately indexed as-is, superseded documents
 * included. The answer shape follows the question.
 *
 * Three properties of this prompt are load-bearing and should not be softened
 * without re-running the answer-quality pass (docs/evaluation/EVALUATION.md):
 *
 * - **Near-verbatim steps.** For how-to answers, paraphrasing a procedure is how a subtle
 *   procedural error gets introduced, and paraphrasing an identifier
 *   (`HW-STD-LAPTOP` → "the standard laptop item") makes an answer unusable. This
 *   deliberately overrides any general preference for brevity.
 * - **Partial answer beats refusal.** `aggregateFaithfulness()` scores
 *   abstentions `null`, never 0, so an over-eager refusal on a question the
 *   corpus partially covers is invisible in the metrics while being a real
 *   failure. The A/B/C decision makes the boundary explicit.
 * - **Conflicts are surfaced, never resolved.** Recency is evidence, not a
 *   verdict — a recently-touched file may be a copy while the authoritative
 *   version is older. See docs/evaluation/EVAL-CORPUS-GROUND-TRUTH.md.
 *
 * This is the prompt every request without a consumer prompt uses. The
 * partial-answer rule lives in the safety floor and survives replace mode;
 * near-verbatim steps and conflict handling live in `generation-native.md`
 * and do not — a replace-mode consumer prompt must restate them if wanted.
 */
export const NATIVE_SYSTEM_PROMPT: ComposedSystemPrompt = brand(
  [PERSONA, FLOOR, NATIVE].join("\n\n"),
  false,
);
