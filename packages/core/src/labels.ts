/**
 * Sensitivity labels — the runtime-configured replacement for the hard-coded
 * A–D document classes.
 *
 * The model, in one paragraph: a deployment keeps a CATALOGUE of labels (name,
 * rank, optional external id such as a Microsoft Purview label GUID, and
 * whether a document carrying it may expose its source URL). A versioned,
 * append-only POLICY names which labels may be indexed (an allow-list, not a
 * maximum tier: labels are not a strict ladder) and which label a detector hit
 * escalates a document to. `LABELS_NEVER_ALLOW` is a deploy-time ceiling the
 * API can never override. No policy, or an empty allow-list, indexes nothing.
 *
 * This module is the pure part shared by ingestion (the gate), retrieval (which
 * labels are servable right now) and the admin API (which policy writes are
 * legal). Label NAMES are company data: none appear in code; they arrive at
 * runtime through the API.
 */

/** How a source decides the starting label of each of its documents. */
export const LABEL_SOURCES = ["declared", "file", "file-required"] as const;
export type LabelSource = (typeof LABEL_SOURCES)[number];

/** Longest label name the catalogue accepts. */
export const MAX_LABEL_NAME_LENGTH = 200;

/** The gate's view of one catalogue row. */
export interface SensitivityLabelRef {
  id: string;
  name: string;
  /** Ordering only: escalation keeps the higher-ranked label for display. */
  rank: number;
  /** A retired label is never allowed, whatever a stored policy says. */
  retired: boolean;
}

/** The gate's view of the current (latest) policy version. */
export interface LabelPolicySnapshot {
  version: number;
  allowedLabelIds: readonly string[];
  /** Label an identifier hit escalates to; null = an identifier hit refuses. */
  identifierEscalationLabelId: string | null;
  /** Label a protected-term or semantic-context hit escalates to; null = refuses. */
  termEscalationLabelId: string | null;
}

/** Everything a label decision needs, loaded at decision time. */
export interface LabelGateContext {
  /** Null when no policy has ever been written: index nothing. */
  policy: LabelPolicySnapshot | null;
  labelsById: ReadonlyMap<string, SensitivityLabelRef>;
  /** `LABELS_NEVER_ALLOW`, normalized (see `normalizeLabelName`). */
  neverAllow: ReadonlySet<string>;
  allowed: ReadonlySet<string>;
}

/** Why a label (or a document) is refused. Fixed vocabulary: it is audited. */
export type LabelRefusal =
  | "no-label"
  | "unknown-label"
  | "no-policy"
  | "not-allowed"
  | "retired"
  | "never-allow"
  | "screen-failed"
  | "no-identifier-escalation-label"
  | "no-term-escalation-label"
  /** label_source file|file-required: the file's label could not be read. */
  | "file-label-unreadable"
  /** The file's label id is not in the catalogue. */
  | "file-label-unknown"
  /** label_source file-required: the file has no label. */
  | "file-label-missing"
  /** The file's label applies encryption/protection. */
  | "file-label-protected";

/**
 * Case-insensitive identity of a label name: NFKC, trimmed, lower-cased. The
 * ONE normalization: the ingest gate, the admin API and the query-time
 * ceiling (which resolves names to ids with this, then compares ids in SQL)
 * all use it, so no path can match a name another path misses.
 */
export function normalizeLabelName(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase();
}

/**
 * Parse `LABELS_NEVER_ALLOW`: comma-separated label names, matched
 * case-insensitively. A name containing a comma cannot be listed. Throws on a
 * name no label could have, so a typo fails boot instead of silently matching
 * nothing.
 */
export function parseNeverAllowLabels(raw: string | undefined): string[] {
  if (!raw || raw.trim() === "") return [];
  const names = raw
    .split(",")
    .map(normalizeLabelName)
    .filter((n) => n.length > 0);
  for (const name of names) {
    if (name.length > MAX_LABEL_NAME_LENGTH) {
      throw new Error(
        `LABELS_NEVER_ALLOW: a label name is longer than ${MAX_LABEL_NAME_LENGTH} characters`,
      );
    }
  }
  return [...new Set(names)];
}

export function buildLabelGateContext(input: {
  labels: readonly SensitivityLabelRef[];
  policy: LabelPolicySnapshot | null;
  neverAllow: readonly string[];
}): LabelGateContext {
  return {
    policy: input.policy,
    labelsById: new Map(input.labels.map((l) => [l.id, l])),
    neverAllow: new Set(input.neverAllow.map(normalizeLabelName)),
    allowed: new Set(input.policy?.allowedLabelIds ?? []),
  };
}

/**
 * Whether a document carrying `labelId` may be indexed (or served) right now.
 * Null means allowed. Checks, in order: a policy exists, the label exists, it
 * is not retired, it is not under the never-allow ceiling, and the policy
 * allows it. Every branch except the last refuses: the default is no.
 */
export function labelRefusal(
  labelId: string | null | undefined,
  ctx: LabelGateContext,
): LabelRefusal | null {
  if (!ctx.policy) return "no-policy";
  if (!labelId) return "no-label";
  const label = ctx.labelsById.get(labelId);
  if (!label) return "unknown-label";
  if (label.retired) return "retired";
  if (ctx.neverAllow.has(normalizeLabelName(label.name))) return "never-allow";
  return ctx.allowed.has(label.id) ? null : "not-allowed";
}

/** The ids `ctx` currently allows: the policy minus retired and never-allow labels. */
export function servableLabelIds(ctx: LabelGateContext): string[] {
  return [...ctx.allowed].filter((id) => labelRefusal(id, ctx) === null);
}

export interface PolicyWriteInput {
  allowedLabelIds: readonly string[];
  identifierEscalationLabelId: string | null;
  termEscalationLabelId: string | null;
}

export interface PolicyWriteViolation {
  labelId: string;
  problem: "unknown" | "retired" | "never-allow";
}

/**
 * Problems that make a proposed policy version illegal. An allowed label must
 * exist, be live and not be under `LABELS_NEVER_ALLOW`. An escalation label
 * must exist and be live, but MAY be a never-allow label: escalating to one is
 * how a deployment refuses every hit of that detector.
 */
export function policyWriteViolations(
  input: PolicyWriteInput,
  labels: readonly SensitivityLabelRef[],
  neverAllow: readonly string[],
): PolicyWriteViolation[] {
  const byId = new Map(labels.map((l) => [l.id, l]));
  const ceiling = new Set(neverAllow.map(normalizeLabelName));
  const violations: PolicyWriteViolation[] = [];
  const check = (labelId: string, allowing: boolean) => {
    const label = byId.get(labelId);
    if (!label) violations.push({ labelId, problem: "unknown" });
    else if (label.retired) violations.push({ labelId, problem: "retired" });
    else if (allowing && ceiling.has(normalizeLabelName(label.name)))
      violations.push({ labelId, problem: "never-allow" });
  };
  for (const id of new Set(input.allowedLabelIds)) check(id, true);
  for (const id of [
    input.identifierEscalationLabelId,
    input.termEscalationLabelId,
  ]) {
    if (id) check(id, false);
  }
  return violations;
}

/**
 * Whether moving from `before` to `after` can make a currently servable label
 * unservable — the case that must quarantine already-indexed documents. A
 * label leaving the allow-list is a tightening; a label joining it is not.
 */
export function isPolicyTightening(
  before: readonly string[] | null,
  after: readonly string[],
): boolean {
  if (!before) return false;
  const next = new Set(after);
  return before.some((id) => !next.has(id));
}
