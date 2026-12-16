/**
 * The `us-tax` pattern set: US tax-return information (IRC §7216 "tax return
 * information") — narrative and form references near a dollar amount.
 *
 * **Opt-in.** Enabled only when `SENSITIVE_PATTERN_SETS` lists `us-tax`
 * (e.g. `SENSITIVE_PATTERN_SETS=us-identifiers,us-tax`). A tax-practice
 * deployment that relied on these patterns before they became opt-in must set
 * that explicitly; the runtime logs a warning when it sees signs of such a
 * deployment (the deprecated `GENERATION_TRI_POLICY` variable, or
 * `COMPLIANCE_MODE=strict`) without this set enabled.
 *
 * Every label here is **contextual**: it matches text *about* a tax return,
 * which is also what a procedure explaining how to prepare one looks like, so
 * these follow `GENERATION_SENSITIVE_POLICY` rather than blocking outright.
 *
 * The regexes and their order are unchanged from the scanner they were
 * extracted from; `sensitive-scanner.us-tax.test.ts` holds the original suite.
 */

import type { SensitivePattern } from "./types.js";

export const US_TAX_PATTERNS: readonly SensitivePattern[] = [
  {
    label: "taxpayer+amount",
    // "taxpayer" followed by a dollar amount within ~30 chars.
    // 's' flag (dotAll): '.' matches newlines so a cross-line "taxpayer\n$X"
    // phrase is not bypassed.
    regex: /taxpayer.{0,30}\$[\d,]+/is,
  },
  {
    label: "tax-form+amount",
    // Named IRS income-tax return form followed by a dollar amount within ~50 chars.
    // 's' flag (dotAll): prevents bypass via a newline between form reference
    // and the dollar figure.
    regex: /\b(Form\s+)?(1040|1065|1041|1120)[A-Z-]*.{0,50}\$[\d,]+/is,
  },
  {
    label: "1099+amount",
    // 1099 series (1099-MISC, 1099-NEC, 1099-DIV, 1099-INT, 1099-B, 1099-R …)
    // with a dollar amount within ~50 chars. A 1-3 char separator (ASCII
    // hyphen, en-dash U+2013, em-dash U+2014, space, or combinations like
    // "1099 - NEC") is required to avoid matching zip codes and account
    // numbers, while still catching OCR/PDF typographic-dash variants.
    regex: /\b1099[-–—\s]{1,3}[A-Z]{1,4}.{0,50}\$[\d,]+/is,
  },
  {
    label: "W2+amount",
    // W-2 or W2 wage/salary statement with a nearby dollar amount. Allows
    // optional whitespace around an optional hyphen/en-dash/em-dash separator
    // so "W – 2" and "W - 2" (OCR/PDF variants) are not bypassed.
    // Word boundary after the digit prevents matching "W2000" or "W2C" tool names.
    regex: /\bW\s*[-–—]?\s*2\b.{0,50}\$[\d,]+/is,
  },
  {
    label: "schedule+amount",
    // IRS Schedule references (Schedule C, Sch D, Sch. SE, etc.) with amounts.
    // Matches one- or two-letter schedules (C, D, E, F, SE) but not numeric
    // schedule references (Schedule 2, etc.) to reduce false positives.
    // Allows hyphen/dash separators ("Schedule-C") so OCR/PDF variants are caught.
    regex: /\b(?:Schedule|Sch\.?)[-–—\s]+[A-Z]{1,2}\b.{0,50}\$[\d,]+/is,
  },
];
