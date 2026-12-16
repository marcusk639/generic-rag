import {
  labelRefusal,
  type ContentScreenCategory,
  type LabelGateContext,
  type LabelRefusal,
  type RedactionFinding,
  type SensitivityLabelRef,
} from "@rag/core";

/**
 * Layer 3 — the per-document sensitivity-label gate.
 *
 * ── The rule ───────────────────────────────────────────────────────────────
 *
 * A document starts with the label its source gives it (the declared label, or
 * the file's own label for `file` / `file-required` sources). Evidence from
 * the document itself can only make that stricter, never looser:
 *
 *  - an identifier hit (a structured identifier Layer 1 redacted, or one the
 *    content screen found) implies the policy's IDENTIFIER escalation label;
 *  - a protected-term hit or Layer 1.5's semantic finding implies the policy's
 *    TERM escalation label;
 *  - a `screen-failed` verdict refuses, always: no verdict is never relaxed.
 *
 * The document is admitted only if its starting label AND every label a
 * detector implies are allowed right now (current policy, not retired, not
 * under LABELS_NEVER_ALLOW). Its FINAL label — stored and shown in citations —
 * is the highest-ranked of those. Checking every implied label, not only the
 * final one, is deliberate: labels are not a strict ladder, and a refused
 * starting label must never become admissible because a detector found
 * something and escalated it to an allowed, higher-ranked label.
 *
 * A detector that fires with no escalation label configured refuses the
 * document: an unconfigured escalation is not permission.
 *
 * Absence of evidence is not evidence of absence: a screen that finds nothing
 * means "nothing detected", so the starting label is a ceiling on trust, not
 * a verdict.
 */

export type ClassificationReason =
  | "source-declared"
  | "file-label"
  | "unlabelled-source"
  | "identifier-found"
  | "screen-identifier-found"
  | "semantic-context-detected"
  | "protected-term-found"
  | "screen-failed";

export interface DocumentClassification {
  /** Final (highest-ranked) label; null only when no label could be resolved. */
  label: SensitivityLabelRef | null;
  /** Every label the gate required to be allowed, starting label first. */
  gateLabelIds: string[];
  /** Why — every escalation is auditable. */
  reasons: ClassificationReason[];
  /** Null when admitted. */
  refusal: LabelRefusal | null;
  /** True when the document must not be indexed. */
  quarantine: boolean;
}

export interface ClassifyDocumentInput {
  /**
   * The resolved starting label(s): the declared label, or every label the
   * file carries. Empty = the source gave no usable label.
   */
  startingLabelIds: readonly string[];
  /** Where the starting labels came from. */
  startingFrom: "source-declared" | "file-label";
  /** Set when resolving the file's label already refused it (see file-label.ts). */
  startingRefusal?: LabelRefusal;
  /** Findings from Layer 1 redaction, if it ran. */
  redactionFindings?: readonly RedactionFinding[];
  /** Layer 1.5 flagged identifying context (a name in prose). */
  semanticContextDetected?: boolean;
  /** Categories the deterministic content screen hit on the redacted text. */
  contentScreenCategories?: readonly ContentScreenCategory[];
  /** Catalogue, current policy and the never-allow ceiling. */
  ctx: LabelGateContext;
}

/**
 * Redaction kinds that count as an identifier hit. `account` is not one: the
 * account heuristic is the weakest signal in the redactor and would escalate
 * on context words alone.
 */
const IDENTIFIER_KINDS = new Set(["ssn", "ein", "routing", "card"]);

export function classifyDocument(
  input: ClassifyDocumentInput,
): DocumentClassification {
  const { ctx } = input;
  const reasons: ClassificationReason[] = [];
  const refusals: LabelRefusal[] = [];
  const required: string[] = [];

  if (input.startingRefusal) refusals.push(input.startingRefusal);
  if (input.startingLabelIds.length > 0) {
    reasons.push(input.startingFrom);
    required.push(...input.startingLabelIds);
  } else {
    reasons.push("unlabelled-source");
    refusals.push(ctx.policy ? "no-label" : "no-policy");
  }

  const screened = input.contentScreenCategories ?? [];
  if (screened.includes("screen-failed")) {
    reasons.push("screen-failed");
    refusals.push("screen-failed");
  }

  const redactedIdentifier = (input.redactionFindings ?? []).some(
    (f) => f.count > 0 && IDENTIFIER_KINDS.has(f.kind),
  );
  if (redactedIdentifier) reasons.push("identifier-found");
  const screenIdentifier = screened.some(
    (c) => c !== "protected-term" && c !== "screen-failed",
  );
  if (screenIdentifier) reasons.push("screen-identifier-found");
  if (redactedIdentifier || screenIdentifier) {
    escalate(
      ctx.policy?.identifierEscalationLabelId,
      "no-identifier-escalation-label",
    );
  }

  if (input.semanticContextDetected) reasons.push("semantic-context-detected");
  if (screened.includes("protected-term")) reasons.push("protected-term-found");
  if (input.semanticContextDetected || screened.includes("protected-term")) {
    escalate(ctx.policy?.termEscalationLabelId, "no-term-escalation-label");
  }

  for (const id of required) {
    const refusal = labelRefusal(id, ctx);
    if (refusal) refusals.push(refusal);
  }

  const gateLabelIds = [...new Set(required)];
  const label = highestRanked(gateLabelIds, ctx);
  const refusal = refusals[0] ?? null;
  return {
    label,
    gateLabelIds,
    reasons,
    refusal,
    quarantine: refusal !== null,
  };

  function escalate(
    labelId: string | null | undefined,
    missing: LabelRefusal,
  ): void {
    if (!ctx.policy) {
      refusals.push("no-policy");
    } else if (!labelId) {
      refusals.push(missing);
    } else {
      required.push(labelId);
    }
  }
}

/** The highest-ranked catalogued label; ties keep the earlier (starting) one. */
function highestRanked(
  ids: readonly string[],
  ctx: LabelGateContext,
): SensitivityLabelRef | null {
  let best: SensitivityLabelRef | null = null;
  for (const id of ids) {
    const label = ctx.labelsById.get(id);
    if (label && (!best || label.rank > best.rank)) best = label;
  }
  return best;
}
