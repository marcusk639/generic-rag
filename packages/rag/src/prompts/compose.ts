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
 *   <consumer_instructions>     —       yes      yes
 *   generation-closing.md       —       yes      yes
 *
 * Order: persona → floor → native → consumer block → closing. The closing
 * line states the precedence (floor > consumer > native) and restates the
 * three invariants, so consumer text never ends the prompt.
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
 * `consumer_prompt_id`.
 */
export const PROMPT_BUNDLE_VERSION = "2026-12-13.2";

export type ConsumerPromptMode = "combine" | "replace";

export interface ConsumerPromptInput {
  mode: ConsumerPromptMode;
  /** Canonical (screened, NFC) consumer text. */
  content: string;
}

const PERSONA = loadPrompt("generation-persona");
const FLOOR = loadPrompt("generation-safety-floor");
const NATIVE = loadPrompt("generation-native");
const CLOSING = loadPrompt("generation-closing");

const OPEN = "<consumer_instructions>";
const CLOSE = "</consumer_instructions>";

/**
 * Last-line defence for the block boundary. Upload screening refuses the same
 * pattern (shared from @rag/core); this re-checks at composition time so a
 * row stored under an older screener can never close its own block.
 */
const DELIMITER = CONSUMER_BLOCK_DELIMITER;

function brand(text: string, custom: boolean): ComposedSystemPrompt {
  return {
    text,
    custom,
    sha256: createHash("sha256").update(text).digest("hex"),
  } as ComposedSystemPrompt;
}

export function composeSystemPrompt(
  consumer?: ConsumerPromptInput | null,
): ComposedSystemPrompt {
  if (!consumer) return NATIVE_SYSTEM_PROMPT;
  const content = consumer.content.trim();
  if (content.length === 0) {
    throw new Error("consumer prompt content is empty");
  }
  if (DELIMITER.test(content)) {
    throw new Error(
      "consumer prompt content contains a composition delimiter; refusing to compose",
    );
  }
  const block = `${OPEN}\n${content}\n${CLOSE}`;
  const parts =
    consumer.mode === "replace"
      ? [FLOOR, block, CLOSING]
      : [PERSONA, FLOOR, NATIVE, block, CLOSING];
  return brand(parts.join("\n\n"), true);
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
