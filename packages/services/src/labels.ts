import {
  canManageLabels,
  isPolicyTightening,
  LABEL_SOURCES,
  normalizeLabelName,
  policyWriteViolations,
  servableLabelIds,
  buildLabelGateContext,
  type LabelSource,
  type PolicyWriteViolation,
  type Principal,
} from "@rag/core";
import {
  appendPolicyVersion,
  createLabel as dbCreateLabel,
  getLabel,
  getSource,
  listLabels as dbListLabels,
  listPolicyVersions,
  getCurrentPolicy,
  retireLabel as dbRetireLabel,
  setSourceLabel as dbSetSourceLabel,
  toLabelRef,
  updateLabel as dbUpdateLabel,
  type LabelPatch,
  type LabelPolicyVersionRow,
  type SensitivityLabel,
} from "@rag/db";
import { enqueueLabelSweep } from "@rag/ingestion";
import type { ServiceDeps } from "./deps.js";
import { LabelAdminForbiddenError } from "./errors.js";

/**
 * Sensitivity-label administration, shared by every transport. Authorization
 * is decided HERE, before any database read:
 *
 *  - reading the catalogue and policy needs an admin principal;
 *  - every write needs the separate label-admin capability
 *    (`canManageLabels`), which a non-admin can never hold.
 *
 * Writes record the acting principal's `actor`. Nothing is hard-deleted:
 * labels are retired, and the policy is append-only.
 *
 * LABELS_NEVER_ALLOW (`deps.neverAllowLabels`) is a ceiling the API cannot
 * move: a policy that allows such a label is rejected, and such a label can
 * be neither renamed nor given a different external id (either would move it
 * out from under the ceiling).
 *
 * A write that can make an indexed document unservable (a policy that drops a
 * label, a retirement, any label edit) enqueues the quarantine sweep. Search
 * already enforces the new state at query time; the sweep makes it durable.
 * An enqueue failure is logged and reported (`sweepEnqueued: false`), never
 * turned into a failed write: the write has committed, and the worker sweeps
 * again at its next start.
 */

type Deps = Pick<ServiceDeps, "db" | "logger" | "queue" | "neverAllowLabels">;

function requireReader(principal: Principal | null): void {
  if (principal?.kind !== "admin") throw new LabelAdminForbiddenError();
}

function requireWriter(principal: Principal | null): string {
  if (!canManageLabels(principal) || !principal?.actor) {
    throw new LabelAdminForbiddenError();
  }
  return principal.actor;
}

async function sweep(deps: Deps, reason: string): Promise<boolean> {
  try {
    await enqueueLabelSweep(deps.queue, { reason });
    return true;
  } catch (err) {
    deps.logger.error(
      {
        errorName: err instanceof Error ? err.name : typeof err,
        marker: "labels.sweep_enqueue_failed",
      },
      "label sweep could not be enqueued; search already enforces the change, and the worker sweeps again at start",
    );
    return false;
  }
}

const neverAllowSet = (deps: Deps) =>
  new Set(deps.neverAllowLabels.map(normalizeLabelName));

export interface LabelView extends SensitivityLabel {
  /** True when LABELS_NEVER_ALLOW names this label. */
  neverAllow: boolean;
}

const view = (deps: Deps, label: SensitivityLabel): LabelView => ({
  ...label,
  neverAllow: neverAllowSet(deps).has(normalizeLabelName(label.name)),
});

export async function listSensitivityLabels(
  deps: Deps,
  principal: Principal | null,
  opts: { includeRetired?: boolean } = {},
): Promise<LabelView[]> {
  requireReader(principal);
  return (await dbListLabels(deps.db, opts)).map((l) => view(deps, l));
}

export interface CreateLabelInput {
  name: string;
  rank: number;
  externalId?: string | null;
  exposeSourceUrl?: boolean;
  description?: string | null;
}

export async function createSensitivityLabel(
  deps: Deps,
  principal: Principal | null,
  input: CreateLabelInput,
): Promise<
  | { status: "ok"; label: LabelView }
  | { status: "conflict"; field: "name" | "externalId" }
> {
  const actor = requireWriter(principal);
  const result = await dbCreateLabel(deps.db, {
    name: input.name,
    rank: input.rank,
    externalId: input.externalId ?? null,
    exposeSourceUrl: input.exposeSourceUrl ?? false,
    description: input.description ?? null,
    createdBy: actor,
  });
  if (result.status !== "ok") return result;
  deps.logger.info(
    { labelId: result.label.id, actor, marker: "labels.created" },
    "sensitivity label created",
  );
  return { status: "ok", label: view(deps, result.label) };
}

export type UpdateLabelOutcome =
  | { status: "ok"; label: LabelView; sweepEnqueued: boolean }
  | { status: "not_found" }
  | { status: "retired" }
  | { status: "conflict"; field: "name" | "externalId" }
  | { status: "never_allow_locked" };

export async function updateSensitivityLabel(
  deps: Deps,
  principal: Principal | null,
  labelId: string,
  patch: LabelPatch,
): Promise<UpdateLabelOutcome> {
  const actor = requireWriter(principal);
  const existing = await getLabel(deps.db, labelId);
  if (!existing) return { status: "not_found" };
  if (neverAllowSet(deps).has(normalizeLabelName(existing.name))) {
    const renamed =
      patch.name !== undefined &&
      normalizeLabelName(patch.name) !== normalizeLabelName(existing.name);
    const reIdentified =
      patch.externalId !== undefined &&
      (patch.externalId ?? "").toLowerCase() !==
        (existing.externalId ?? "").toLowerCase();
    if (renamed || reIdentified) return { status: "never_allow_locked" };
  }
  const result = await dbUpdateLabel(deps.db, labelId, patch, actor);
  if (result.status !== "ok") return result;
  deps.logger.info(
    { labelId, actor, fields: Object.keys(patch), marker: "labels.updated" },
    "sensitivity label updated",
  );
  const sweepEnqueued = await sweep(deps, `label ${labelId} edited`);
  return { status: "ok", label: view(deps, result.label), sweepEnqueued };
}

export async function retireSensitivityLabel(
  deps: Deps,
  principal: Principal | null,
  labelId: string,
): Promise<
  | { status: "ok"; label: LabelView; sweepEnqueued: boolean }
  | { status: "not_found" }
  | { status: "already_retired" }
> {
  const actor = requireWriter(principal);
  const result = await dbRetireLabel(deps.db, labelId, actor);
  if (result.status !== "ok") return result;
  deps.logger.info(
    { labelId, actor, marker: "labels.retired" },
    "sensitivity label retired",
  );
  const sweepEnqueued = await sweep(deps, `label ${labelId} retired`);
  return { status: "ok", label: view(deps, result.label), sweepEnqueued };
}

export interface PolicyView {
  policy: LabelPolicyVersionRow | null;
  /** The allowed labels that are actually servable (not retired, not never-allow). */
  servableLabelIds: string[];
}

export async function getLabelPolicy(
  deps: Deps,
  principal: Principal | null,
): Promise<PolicyView> {
  requireReader(principal);
  const [policy, labels] = await Promise.all([
    getCurrentPolicy(deps.db),
    dbListLabels(deps.db, { includeRetired: true }),
  ]);
  const ctx = buildLabelGateContext({
    labels: labels.map(toLabelRef),
    policy,
    neverAllow: deps.neverAllowLabels,
  });
  return { policy, servableLabelIds: servableLabelIds(ctx) };
}

export async function listLabelPolicyVersions(
  deps: Deps,
  principal: Principal | null,
  opts: { limit?: number } = {},
): Promise<LabelPolicyVersionRow[]> {
  requireReader(principal);
  return listPolicyVersions(deps.db, opts);
}

export interface AppendPolicyInput {
  allowedLabelIds: string[];
  identifierEscalationLabelId: string | null;
  termEscalationLabelId: string | null;
  reason: string;
  expectedVersion?: number;
}

export type AppendPolicyOutcome =
  | {
      status: "ok";
      policy: LabelPolicyVersionRow;
      tightened: boolean;
      sweepEnqueued: boolean;
    }
  | { status: "invalid"; violations: PolicyWriteViolation[] }
  | { status: "stale"; currentVersion: number };

export async function appendLabelPolicy(
  deps: Deps,
  principal: Principal | null,
  input: AppendPolicyInput,
): Promise<AppendPolicyOutcome> {
  const actor = requireWriter(principal);
  const labels = await dbListLabels(deps.db, { includeRetired: true });
  const violations = policyWriteViolations(
    input,
    labels.map(toLabelRef),
    deps.neverAllowLabels,
  );
  if (violations.length > 0) return { status: "invalid", violations };
  const result = await appendPolicyVersion(deps.db, { ...input, actor });
  if (result.status !== "ok") return result;
  const tightened = isPolicyTightening(
    result.previous?.allowedLabelIds ?? null,
    result.policy.allowedLabelIds,
  );
  deps.logger.info(
    {
      version: result.policy.version,
      actor,
      tightened,
      marker: "labels.policy_appended",
    },
    "label policy version appended",
  );
  const sweepEnqueued = tightened
    ? await sweep(
        deps,
        `policy v${result.policy.version} removed labels from the allow-list`,
      )
    : false;
  return { status: "ok", policy: result.policy, tightened, sweepEnqueued };
}

export async function setSourceSensitivityLabel(
  deps: Deps,
  principal: Principal | null,
  sourceId: string,
  input: { labelId: string | null; labelSource: LabelSource },
): Promise<
  | { status: "ok" }
  | { status: "not_found"; what: "source" | "label" }
  | { status: "retired" }
> {
  const actor = requireWriter(principal);
  if (!LABEL_SOURCES.includes(input.labelSource)) {
    throw new Error("unreachable: labelSource is validated at the boundary");
  }
  if (input.labelId) {
    const label = await getLabel(deps.db, input.labelId);
    if (!label) return { status: "not_found", what: "label" };
    if (label.retiredAt) return { status: "retired" };
  }
  if (!(await getSource(deps.db, sourceId))) {
    return { status: "not_found", what: "source" };
  }
  await dbSetSourceLabel(deps.db, sourceId, input);
  deps.logger.info(
    {
      sourceId,
      labelId: input.labelId,
      labelSource: input.labelSource,
      actor,
      marker: "labels.source_label_set",
    },
    "source sensitivity label set; applies from the next sync",
  );
  return { status: "ok" };
}
