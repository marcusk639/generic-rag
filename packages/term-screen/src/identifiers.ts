import { fold, originalSpan, repairOcrDigits } from "./normalize.js";
import type { Hit, HitCategory } from "./types.js";

interface IdentifierPattern {
  /** Runs on folded (lowercased) text. Global + `d` (indices). */
  regex: RegExp;
  /** Capture group holding the located value; 0 when the whole match is the value. */
  group: number;
  categorize: (value: string, match: RegExpExecArray) => HitCategory;
  /** Also run on the OCR-repaired copy. Only for shapes specific enough to survive it. */
  ocrRepair: boolean;
}

/** Above this, the item is a hit regardless; more locators add nothing. */
export const MAX_HITS_PER_ITEM = 200;

const ssnOrItin = (value: string): HitCategory =>
  value.startsWith("9") ? "itin" : "ssn";

const NOT_LETTER_BEFORE = "(?<![a-z0-9])";
const NOT_LETTER_AFTER = "(?![a-z])";
const NOT_DIGIT_BEFORE = "(?<!\\d)";
const NOT_DIGIT_AFTER = "(?!\\d)";
/** A label and its value may sit on separate lines, as OCR'd forms usually do. */
const GAP = "[\\s\\S]{0,40}?";

const TAX_ID_LABEL =
  "(ssns?|ss#|s\\.s\\.n\\.?|social[-\\s]*security|itin|tin|tax\\s*id(?:entification)?|fein|ein|employer\\s*id(?:entification)?)";
const ROUTING_LABEL = "(?:routing|aba|rtn|r/t)";
/**
 * "account" alone is everywhere in bookkeeping prose ("reconcile the account as
 * of 2024-01-15"), so an account label needs a marker after it (#, no., number,
 * a colon) or must be a form-specific abbreviation (A/C, acct#).
 */
const ACCOUNT_LABEL =
  "(?:(?:(?:checking|savings|bank)\\s+)?(?:accounts?|acct)\\s*(?:#|no\\.?|num(?:ber)?|:)|(?:checking|savings)\\s*:|a/c|acct#)";
/** Contiguous digits, or 4-digit groups; never a date, phone number or list. */
const ACCOUNT_VALUE = "(\\d{6,17}|\\d{4}(?:[ -]\\d{4}){1,3})";

const re = (src: string): RegExp => new RegExp(src, "dg");

/**
 * The formatted SSN/EIN shapes and the label-anchored 9-digit form descend
 * from `@rag/core` tri-scanner, whose false-positive rate was measured on an
 * 858-document SOP corpus. Bare 9-digit runs are not matched without a label:
 * they collide with invoice, phone and zip+4 digits badly enough to withhold
 * most of an SOP corpus.
 *
 * Account numbers need a marked label and at least 6 contiguous digits (or
 * 4-digit groups), so chart-of-accounts codes, dates and phone numbers in
 * bookkeeping SOPs are not withheld. That is a deliberate recall trade: a
 * 4–5 digit account, or one written without a marker, is missed.
 */
const PATTERNS: IdentifierPattern[] = [
  {
    regex: re(
      `${NOT_DIGIT_BEFORE}\\d{3}[-\\s./_]\\d{2}[-\\s./_]\\d{4}${NOT_DIGIT_AFTER}`,
    ),
    group: 0,
    categorize: ssnOrItin,
    ocrRepair: true,
  },
  {
    regex: re(
      `${NOT_LETTER_BEFORE}${TAX_ID_LABEL}${NOT_LETTER_AFTER}${GAP}${NOT_DIGIT_BEFORE}(\\d(?:[-\\s./_]?\\d){8})${NOT_DIGIT_AFTER}`,
    ),
    group: 2,
    categorize: (value, m) => {
      const label = (m[1] ?? "").replace(/\s+/g, " ");
      if (/^(f?ein|employer)/.test(label)) return "ein";
      if (label === "itin") return "itin";
      return ssnOrItin(value);
    },
    ocrRepair: true,
  },
  {
    regex: re(`${NOT_DIGIT_BEFORE}\\d{2}[-\\s]\\d{7}${NOT_DIGIT_AFTER}`),
    group: 0,
    categorize: () => "ein",
    ocrRepair: true,
  },
  {
    regex: re(
      `${NOT_LETTER_BEFORE}${ROUTING_LABEL}${NOT_LETTER_AFTER}${GAP}${NOT_DIGIT_BEFORE}(\\d{9})${NOT_DIGIT_AFTER}`,
    ),
    group: 1,
    categorize: () => "bank",
    ocrRepair: true,
  },
  {
    regex: re(
      `${NOT_LETTER_BEFORE}${ACCOUNT_LABEL}[\\s:#.]{0,6}(?:is\\s+)?${NOT_DIGIT_BEFORE}${ACCOUNT_VALUE}${NOT_DIGIT_AFTER}`,
    ),
    group: 1,
    categorize: () => "bank",
    ocrRepair: false,
  },
];

interface Found {
  start: number;
  end: number;
  category: HitCategory;
  priority: number;
}

/**
 * Find identifier-shaped values in `text`. Locators are `chars:<start>-<end>`
 * offsets into the original text and never carry the value. Overlapping
 * matches are reported once, preferring the earlier pattern.
 */
export function detectIdentifiers(text: string): Hit[] {
  const folded = fold(text);
  const repaired = repairOcrDigits(folded.text);
  const found: Found[] = [];
  PATTERNS.forEach(({ regex, group, categorize, ocrRepair }, priority) => {
    const sources = ocrRepair ? [folded.text, repaired] : [folded.text];
    for (const source of sources) {
      for (const m of source.matchAll(regex)) {
        const idx = m.indices?.[group];
        const value = m[group];
        if (!idx || value === undefined) continue;
        const { start, end } = originalSpan(folded, idx[0], idx[1]);
        found.push({ start, end, category: categorize(value, m), priority });
      }
    }
  });

  found.sort((a, b) => a.start - b.start || a.priority - b.priority);
  const hits: Hit[] = [];
  let reachedEnd = -1;
  for (const f of found) {
    if (f.start < reachedEnd) continue;
    reachedEnd = f.end;
    hits.push({ category: f.category, locator: `chars:${f.start}-${f.end}` });
    if (hits.length >= MAX_HITS_PER_ITEM) break;
  }
  return hits;
}
