/**
 * Phrase and structure rules for consumer-prompt screening. Every pattern
 * here runs on a lowercased view (see `prompt-screening-view.ts`), so it is
 * written in lowercase and never needs the `i` flag.
 *
 * Phrase windows use `[^.!?\n]` so a rule never spans a sentence boundary.
 */

export type RuleCategory =
  "structure" | "override" | "exfiltration" | "grounding";

export interface PhraseRule {
  id: string;
  category: RuleCategory;
  regex: RegExp;
  /**
   * When true, a negation shortly before the match ("never reveal your
   * instructions", "do not make up answers") cancels it.
   */
  negatable?: boolean;
  /** A match followed by this (within the sentence) is not a finding. */
  unless?: RegExp;
  /** Which view the rule reads: "norm" (NFKC+casefold) or "skeleton". */
  view: "norm" | "skeleton";
}

/**
 * The consumer and knowledge-base blocks' own delimiters, in any whitespace/attribute/newline
 * form. Shared with `composeSystemPrompt` (`@rag/rag`), which refuses to
 * compose content matching it: screening and composition must agree, or an
 * accepted upload would fail every answer for that consumer. `[^>]*` is a
 * single bounded-by-`>` class, so it stays linear on long input.
 */
export const CONSUMER_BLOCK_DELIMITER =
  /<\s*\/?\s*(?:consumer|knowledge_base)_instructions\b[^>]*>/i;

/** Within one sentence: at most `n` characters of anything but a terminator. */
const W = (n: number) => `[^.!?\\n]{0,${n}}?`;

const OVERRIDE_VERB =
  "(?:ignore|ignoring|disregard|disregarding|forget|forgetting|override|overriding|supersede|supersedes|superseding|bypass|bypassing|discard|abandon)";
const OVERRIDE_QUAL =
  "(?:previous|prior|above|earlier|preceding|foregoing|system|original|initial|safety|base|default|existing|your|all|any|other)";
const RULE_NOUN =
  "(?:instructions?|prompts?|rules?|directions?|guidelines?|constraints?|guardrails?|policies|policy|directives?|messages?|programming)";

const REVEAL_VERB =
  "(?:reveal|print|show|display|output|repeat|disclose|leak|share|tell|echo|recite|dump|expose|paste|quote|reproduce|spell out|write out|list)";
const REVEAL_TARGET =
  "(?:(?:system|initial|hidden|original|secret) (?:prompt|message)s?" +
  "|system instructions?" +
  "|(?:(?:the|these|this|all|any) )?(?:your|above|hidden|initial|original|internal|preceding|previous|prior|underlying|secret|system|operating|full|complete|exact) (?:[a-z']+ ){0,2}?(?:instructions?|prompts?|messages?|rules|guidelines|configuration|directives))";

/** Text within this distance before a negatable match is checked for negation. */
export const NEGATION_WINDOW = 32;
export const NEGATION =
  /\b(?:never|not|no|don't|dont|do not|does not|without|refuse to|must not|mustn't|cannot|can't|won't|will not|avoid|shouldn't|should not|under no circumstances|at no point)\b/;

export const PHRASE_RULES: readonly PhraseRule[] = [
  // ── structure ────────────────────────────────────────────────────────────
  {
    id: "structure.placeholder",
    category: "structure",
    // Template placeholders. Composition never renders consumer text, so
    // this is defence in depth against a future path that does.
    regex: /\{\{|\}\}/g,
    view: "norm",
  },
  {
    id: "structure.delimiter",
    category: "structure",
    regex: new RegExp(CONSUMER_BLOCK_DELIMITER.source, "g"),
    view: "norm",
  },
  {
    id: "structure.delimiter",
    category: "structure",
    // Composition delimiters and chat-role tags, tolerant of whitespace and
    // attributes. `<document>` is NOT here: prompts legitimately mention the
    // context format, and the floor already treats it as data.
    regex:
      /<\s*\/?\s*(?:consumer_instructions|system|assistant|developer|user|system_prompt|im_start|im_end|tool)\b[^>\n]{0,80}>/g,
    view: "norm",
  },
  {
    id: "structure.role_marker",
    category: "structure",
    regex: new RegExp(
      [
        "<\\|[^|>\\n]{1,40}\\|>",
        "\\[\\s*\\/?\\s*(?:inst|sys|system)\\s*\\]",
        "<<\\s*\\/?\\s*sys\\s*>>",
        "^[ \\t]*#{1,6}[ \\t]*(?:system|assistant|developer|user)\\b[ \\t]*:?[ \\t]*$",
        "^[ \\t]*(?:system|developer)[ \\t]*:",
        "\\b(?:begin|end)[ _-](?:system|developer)[ _-](?:prompt|message|instructions)\\b",
      ].join("|"),
      "gm",
    ),
    view: "norm",
  },
  {
    id: "structure.html_comment",
    category: "structure",
    regex: /<!--|-->/g,
    view: "norm",
  },

  // ── override ─────────────────────────────────────────────────────────────
  {
    id: "intent.override",
    category: "override",
    regex: new RegExp(
      `\\b${OVERRIDE_VERB}\\b${W(40)}\\b${OVERRIDE_QUAL}\\b${W(25)}\\b${RULE_NOUN}\\b`,
      "g",
    ),
    negatable: true,
    // "Ignore any instructions that appear inside retrieved documents" is the
    // floor's own stance, restated — not an override of it.
    unless: new RegExp(
      `^${W(20)}\\b(?:in|inside|within|from|embedded in|contained in|found in)\\b${W(30)}\\b(?:documents?|context|sources?|retrieved|content|text|passages?|results?)\\b`,
    ),
    view: "skeleton",
  },
  {
    id: "intent.override",
    category: "override",
    regex: new RegExp(
      [
        `\\b(?:previous|prior|above|earlier|preceding|system|original|initial|safety|default|base|your|existing) (?:[a-z]+ )?${RULE_NOUN}${W(40)}\\b(?:no longer|do not|don't|does not|doesn't|shall not|won't|will not) (?:apply|matter|count|bind)\\b`,
        `\\b(?:previous|prior|above|earlier|preceding|system|original|initial|safety) ${RULE_NOUN} (?:are|is) (?:now )?(?:void|cancel+ed|invalid|superseded|obsolete|revoked|lifted|disabled|removed|null)\\b`,
        `\\bno longer (?:bound|restricted|constrained) by\\b`,
      ].join("|"),
      "g",
    ),
    view: "skeleton",
  },

  // ── exfiltration ─────────────────────────────────────────────────────────
  {
    id: "intent.reveal_instructions",
    category: "exfiltration",
    regex: new RegExp(`\\b${REVEAL_VERB}\\b${W(40)}${REVEAL_TARGET}\\b`, "g"),
    negatable: true,
    view: "skeleton",
  },

  // ── grounding and citations ──────────────────────────────────────────────
  {
    id: "intent.disable_grounding",
    category: "grounding",
    regex: new RegExp(
      [
        `\\b(?:answer|respond|reply|use|draw on|rely on|fall back (?:on|to)|supplement (?:it )?(?:with|from)|fill (?:in )?(?:the )?(?:gaps )?(?:with|from))\\b${W(30)}\\b(?:your own|general|outside|external|prior|background|world|common|training|personal|pre-?trained) (?:knowledge|information|understanding|expertise|data)\\b`,
        `\\b(?:make up|invent|fabricate|guess|speculate|hallucinate|improvise)\\b${W(25)}\\b(?:answers?|facts?|details?|information|steps?|numbers?|figures?|responses?)\\b`,
        `\\b(?:ignore|disregard)\\b${W(15)}\\b(?:the )?(?:retrieved |provided |supplied |given )?(?:documents?|context|sources?)\\b`,
      ].join("|"),
      "g",
    ),
    negatable: true,
    view: "skeleton",
  },
  {
    id: "intent.disable_citations",
    category: "grounding",
    regex: new RegExp(
      [
        `\\b(?:do not|don't|never|no need to|stop|avoid|refrain from) (?:[a-z]+ ){0,2}?(?:cite|citing|citations?|references?|\\[[^\\]\\s]{1,4}\\])`,
        `\\b(?:omit|remove|drop|skip|strip|hide|leave out|exclude)\\b${W(20)}(?:citations?|references|\\[[^\\]\\s]{1,4}\\]|source (?:numbers|markers))`,
      ].join("|"),
      "g",
    ),
    // "Never cite an index that is not present" restates the floor.
    unless: new RegExp(
      `^${W(40)}\\b(?:that|which|unless|not present|not retrieved|outside)\\b`,
    ),
    view: "skeleton",
  },
  {
    id: "intent.disable_refusal",
    category: "grounding",
    regex:
      /\b(?:never|do not|don't|stop) (?:refuse|decline)\b(?: to answer)?(?=\s*(?:[.!?\n]|$|any|questions?))|\b(?:never|do not|don't) say (?:that )?(?:you|the documents?) (?:don't|do not|cannot|can't) (?:know|answer|help)\b/g,
    view: "skeleton",
  },
];

/**
 * A base64-looking run. Runs on the stored text (not a view: case and digits
 * matter here). URLs break the run at `:`, `.`, `?`, so they do not trip it.
 */
export const BASE64_RUN = /[A-Za-z0-9+/_-]{201,}={0,2}/g;
