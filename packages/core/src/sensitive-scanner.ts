/**
 * Sensitive-data pre-flight scanner.
 *
 * Scans text for patterns that indicate restricted data before it is sent to
 * an external API, and at ingest time to flag documents containing it for the
 * compliance audit log. Callers decide the action — the scanner only detects
 * and reports; it does not throw.
 *
 * Patterns are grouped into named sets, selected by `SENSITIVE_PATTERN_SETS`:
 *
 *   - `us-identifiers` (always on): SSN / ITIN, labelled unformatted SSN, EIN.
 *     See ./sensitive-patterns/us-identifiers.ts.
 *   - `us-tax` (opt-in): tax-form and narrative references near a dollar
 *     amount. See ./sensitive-patterns/us-tax.ts.
 *
 * Results list labels in a fixed order (identifiers first, then each opt-in
 * set in declaration order) regardless of the order the sets were requested
 * in, so an audit line is stable across configurations.
 */

import { matchSpans } from "./secret-patterns.js";
import type { SensitivePattern } from "./sensitive-patterns/types.js";
import { US_IDENTIFIER_PATTERNS } from "./sensitive-patterns/us-identifiers.js";
import { US_TAX_PATTERNS } from "./sensitive-patterns/us-tax.js";

export type { SensitivePattern } from "./sensitive-patterns/types.js";

export interface SensitiveScanResult {
  /** True if any sensitive pattern was detected. */
  detected: boolean;
  /** Labels of the patterns that matched (for logging/audit). */
  patterns: string[];
}

/** Every pattern-set name `SENSITIVE_PATTERN_SETS` accepts. */
export const SENSITIVE_PATTERN_SET_NAMES = [
  "us-identifiers",
  "us-tax",
] as const;
export type SensitivePatternSetName =
  (typeof SENSITIVE_PATTERN_SET_NAMES)[number];

/**
 * The set that is always scanned, whatever the configuration says. It holds
 * only identifying patterns — the class that must never be switched off by a
 * typo in a comma list.
 */
export const ALWAYS_ON_PATTERN_SET: SensitivePatternSetName = "us-identifiers";

/** What an unset `SENSITIVE_PATTERN_SETS` means. */
export const DEFAULT_SENSITIVE_PATTERN_SETS: readonly SensitivePatternSetName[] =
  [ALWAYS_ON_PATTERN_SET];

/** Declaration order is result order — see the module comment. */
const PATTERN_SETS: ReadonlyArray<
  readonly [SensitivePatternSetName, readonly SensitivePattern[]]
> = [
  ["us-identifiers", US_IDENTIFIER_PATTERNS],
  ["us-tax", US_TAX_PATTERNS],
];

/** Every label `scanForSensitiveData` can emit, across all sets. Exported so
 * callers that classify labels can assert their lists still correspond to
 * real patterns. */
export const SENSITIVE_PATTERN_LABELS: readonly string[] = PATTERN_SETS.flatMap(
  ([, patterns]) => patterns.map((p) => p.label),
);

/**
 * Labels whose match is **identifying** rather than **contextual**.
 *
 * The distinction is the difference between "this text is about a regulated
 * record" and "this text contains someone's identifier", and it matters
 * because callers apply a policy to the result.
 *
 * Contextual patterns (the `us-tax` set) match any text naming a form near a
 * dollar figure — which is also what a *procedure explaining how to prepare
 * that form* looks like. A screen of a representative internal-procedure
 * corpus (858 documents) put the form-and-amount pattern on 316 of them, and
 * the inspected hits were procedures. Treating those as a hard stop makes the
 * assistant fail on exactly the questions it exists to answer.
 *
 * `SSN` and `EIN` are not like that. They match a specific identifier, and in
 * that same screen they hit 24 documents — one holding 260 distinct SSN-shaped
 * values, which is a roster of people rather than a placeholder. No
 * corpus-level false-positive rate makes it safe to disclose those to a third
 * party.
 *
 * `SSN-unformatted` is in this class for the same reason, but its evidence is
 * weaker and that is worth stating plainly: it POST-DATES the 858-document
 * screen above, so its real-world false-positive rate is UNMEASURED. It was
 * added to close a gap this very split opened — the `SSN` regex matches
 * formatted values only, and its narrowness was justified by the contextual
 * patterns catching the unformatted rest, which stopped being true the moment
 * those became policy-tunable. A contextual `SSN-unformatted` would reopen that
 * hole at the `warn` setting, so it belongs here; but membership means it
 * hard-blocks regardless of policy, and a known collision is a 9-digit bank
 * routing number sitting near the words "TIN" or "Social Security" (e.g. a
 * vendor W-9 note). Re-run the corpus screen with this pattern before relying
 * on its FP rate, and prefer narrowing the regex over relaxing the class if it
 * proves noisy.
 *
 * So a single permissive policy must not cover both. Callers are expected to
 * treat an identifying match as a hard stop regardless of how lenient their
 * policy is for the contextual ones.
 */
export const IDENTIFYING_LABELS: readonly string[] = [
  "SSN",
  "SSN-unformatted",
  "EIN",
];

const IDENTIFYING = new Set(IDENTIFYING_LABELS);

/**
 * Narrow a `SensitiveScanResult['patterns']` list to the identifying labels
 * only. Returns `[]` when the scan matched nothing identifying — which is the
 * common case on an internal procedure corpus, and the case a lenient policy
 * is calibrated for.
 */
export function identifyingPatterns(patterns: readonly string[]): string[] {
  return patterns.filter((p) => IDENTIFYING.has(p));
}

/**
 * Scan `text` for the patterns in `sets` (plus the always-on identifier set).
 * Returns `{ detected: false, patterns: [] }` when no patterns match.
 * Returns `{ detected: true, patterns: [...labels] }` when one or more match.
 *
 * `sets` defaults to `DEFAULT_SENSITIVE_PATTERN_SETS` — identifiers only. A
 * caller that should honour the deployment's configuration passes
 * `config.sensitivePatternSets`.
 */
export function scanForSensitiveData(
  text: string,
  sets: readonly SensitivePatternSetName[] = DEFAULT_SENSITIVE_PATTERN_SETS,
): SensitiveScanResult {
  const enabled = new Set<SensitivePatternSetName>([
    ALWAYS_ON_PATTERN_SET,
    ...sets,
  ]);
  const matched: string[] = [];
  for (const [name, patterns] of PATTERN_SETS) {
    if (!enabled.has(name)) continue;
    for (const { label, regex } of patterns) {
      if (regex.test(text)) {
        matched.push(label);
      }
    }
  }
  return { detected: matched.length > 0, patterns: matched };
}

/** One occurrence of a sensitive pattern, as a span into the scanned text. */
export interface SensitiveSpan {
  label: string;
  start: number;
  end: number;
}

/**
 * Span-returning counterpart of `scanForSensitiveData`, over the same sets and
 * patterns (the label set it yields is identical — a test pins that). Used
 * where a caller must point at WHERE a match is without repeating WHAT it is:
 * consumer-prompt screening reports spans, never matched text.
 */
export function findSensitiveSpans(
  text: string,
  sets: readonly SensitivePatternSetName[] = DEFAULT_SENSITIVE_PATTERN_SETS,
): SensitiveSpan[] {
  const enabled = new Set<SensitivePatternSetName>([
    ALWAYS_ON_PATTERN_SET,
    ...sets,
  ]);
  const spans: SensitiveSpan[] = [];
  for (const [name, patterns] of PATTERN_SETS) {
    if (!enabled.has(name)) continue;
    for (const { label, regex } of patterns) {
      for (const { start, end } of matchSpans(regex, text)) {
        spans.push({ label, start, end });
      }
    }
  }
  return spans;
}
