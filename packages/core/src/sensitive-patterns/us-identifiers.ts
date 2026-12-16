/**
 * The `us-identifiers` pattern set: US personal and business identifiers.
 *
 * Always on. Every label here is **identifying** (see `IDENTIFYING_LABELS` in
 * ../sensitive-scanner.ts), so a match blocks generation regardless of the
 * configured policy. Listing this set in `SENSITIVE_PATTERN_SETS` is optional;
 * leaving it out does not disable it.
 */

import type { SensitivePattern } from "./types.js";

export const US_IDENTIFIER_PATTERNS: readonly SensitivePattern[] = [
  {
    label: "SSN",
    // Match dash-separated (123-45-6789) and space-separated (123 45 6789).
    // A bare 9-digit run is deliberately NOT matched here: it overlaps account
    // numbers, phone digits, and zip+4 badly enough that treating it as an
    // identifier would block ordinary procedures. The labelled unformatted
    // form is handled by `SSN-unformatted` below. ITIN (9XX-XX-XXXX) shares
    // this format and is intentionally matched here; the audit label "SSN"
    // covers both, since both identify a person.
    regex: /\b\d{3}[-\s]\d{2}[-\s]\d{4}\b/,
  },
  {
    label: "SSN-unformatted",
    // A 9-digit run that an adjacent SSN/TIN/ITIN token identifies as a
    // personal identifier — the form an OCR'd record usually carries, where
    // the separators are lost but the field label survives.
    //
    // This exists because the `SSN` pattern above matches formatted values
    // only, and that narrowness used to be justified by contextual patterns
    // (now the opt-in `us-tax` set) catching the rest. Once those became
    // policy-tunable via the identifying/contextual split, the backstop was
    // gone at the `warn` setting and an unformatted identifier could be
    // disclosed to a third-party model. See `IDENTIFYING_LABELS`.
    //
    // Requiring the label token is what keeps this in the identifying class:
    // the class's contract is "blocks regardless of policy", which is only
    // defensible for a pattern that does not fire on ordinary prose.
    // 's' flag (dotAll): the label and the value are on separate lines in
    // most OCR output.
    regex: /\b(?:SSN|SSNs|social\s+security|TIN|ITIN)\b.{0,40}?\b\d{9}\b/is,
  },
  {
    label: "EIN",
    // Match dash-separated (12-3456789) and space-separated (12 3456789).
    //
    // KNOWN GAP: this matches any two digits, a separator, and seven digits —
    // a vendor account number or an OCR'd figure can trip it. Because the
    // identifying class blocks regardless of policy, and `off` (the only
    // escape) disables SSN detection too, a single false positive can make
    // every question that retrieves that chunk fail permanently. Adding a
    // proximity requirement here, or a per-label exemption, needs a decision
    // and a corpus measurement first:
    // docs/specs/tri-identifying-pattern-exemptions.md
    regex: /\b\d{2}[-\s]\d{7}\b/,
  },
];
