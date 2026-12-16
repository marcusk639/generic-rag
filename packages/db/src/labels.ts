import { asc, desc, eq, isNull, sql } from "drizzle-orm";
import type {
  LabelPolicySnapshot,
  LabelSource,
  SensitivityLabelRef,
} from "@rag/core";
import type { Db } from "./client.js";
import {
  labelPolicyAllowedLabels,
  labelPolicyVersions,
  sensitivityLabels,
  type SensitivityLabel,
} from "./schema-labels.js";
import { sources } from "./schema.js";

// ============================================================================
// Sensitivity-label catalogue and policy (migration 0026).
//
// Nothing here hard-deletes: labels are retired (never un-retired), and policy
// versions are append-only. Every write records its actor. Authorization is
// decided in @rag/services; these functions trust their caller.
// ============================================================================

/** Postgres unique_violation. */
const UNIQUE_VIOLATION = "23505";

function uniqueViolationIndex(err: unknown): string | null {
  const e = (err as { cause?: unknown })?.cause ?? err;
  if (
    typeof e === "object" &&
    e !== null &&
    (e as { code?: unknown }).code === UNIQUE_VIOLATION
  ) {
    return String((e as { constraint?: unknown }).constraint ?? "");
  }
  return null;
}

function conflictField(constraint: string): "name" | "externalId" {
  return constraint.includes("external_id") ? "externalId" : "name";
}

export function toLabelRef(row: SensitivityLabel): SensitivityLabelRef {
  return {
    id: row.id,
    name: row.name,
    rank: row.rank,
    retired: row.retiredAt !== null,
  };
}

export async function listLabels(
  db: Db,
  opts: { includeRetired?: boolean } = {},
): Promise<SensitivityLabel[]> {
  const query = db.select().from(sensitivityLabels);
  const rows = opts.includeRetired
    ? await query.orderBy(
        asc(sensitivityLabels.rank),
        asc(sensitivityLabels.name),
      )
    : await query
        .where(isNull(sensitivityLabels.retiredAt))
        .orderBy(asc(sensitivityLabels.rank), asc(sensitivityLabels.name));
  return rows;
}

export async function getLabel(
  db: Db,
  id: string,
): Promise<SensitivityLabel | undefined> {
  const [row] = await db
    .select()
    .from(sensitivityLabels)
    .where(eq(sensitivityLabels.id, id));
  return row;
}

export interface NewLabelInput {
  name: string;
  rank: number;
  externalId: string | null;
  exposeSourceUrl: boolean;
  description: string | null;
  createdBy: string;
}

export type LabelWriteConflict = {
  status: "conflict";
  field: "name" | "externalId";
};

export async function createLabel(
  db: Db,
  input: NewLabelInput,
): Promise<{ status: "ok"; label: SensitivityLabel } | LabelWriteConflict> {
  try {
    const [label] = await db
      .insert(sensitivityLabels)
      .values({
        name: input.name.trim(),
        rank: input.rank,
        externalId: input.externalId,
        exposeSourceUrl: input.exposeSourceUrl,
        description: input.description,
        createdBy: input.createdBy,
      })
      .returning();
    if (!label) throw new Error("createLabel: insert returned no row");
    return { status: "ok", label };
  } catch (err) {
    const constraint = uniqueViolationIndex(err);
    if (constraint === null) throw err;
    return { status: "conflict", field: conflictField(constraint) };
  }
}

export interface LabelPatch {
  name?: string;
  rank?: number;
  externalId?: string | null;
  exposeSourceUrl?: boolean;
  description?: string | null;
}

/**
 * Update a live label. A retired label is frozen (`retired`), so retirement
 * cannot be undone by editing it back.
 */
export async function updateLabel(
  db: Db,
  id: string,
  patch: LabelPatch,
  actor: string,
): Promise<
  | { status: "ok"; label: SensitivityLabel }
  | { status: "not_found" }
  | { status: "retired" }
  | LabelWriteConflict
> {
  const existing = await getLabel(db, id);
  if (!existing) return { status: "not_found" };
  if (existing.retiredAt) return { status: "retired" };
  try {
    const [label] = await db
      .update(sensitivityLabels)
      .set({
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        ...(patch.rank !== undefined ? { rank: patch.rank } : {}),
        ...(patch.externalId !== undefined
          ? { externalId: patch.externalId }
          : {}),
        ...(patch.exposeSourceUrl !== undefined
          ? { exposeSourceUrl: patch.exposeSourceUrl }
          : {}),
        ...(patch.description !== undefined
          ? { description: patch.description }
          : {}),
        updatedAt: new Date(),
        updatedBy: actor,
      })
      .where(
        sql`${sensitivityLabels.id} = ${id} AND ${sensitivityLabels.retiredAt} IS NULL`,
      )
      .returning();
    return label ? { status: "ok", label } : { status: "retired" };
  } catch (err) {
    const constraint = uniqueViolationIndex(err);
    if (constraint === null) throw err;
    return { status: "conflict", field: conflictField(constraint) };
  }
}

/** Retire a label: soft, permanent, attributed. */
export async function retireLabel(
  db: Db,
  id: string,
  actor: string,
): Promise<
  | { status: "ok"; label: SensitivityLabel }
  | { status: "not_found" }
  | { status: "already_retired" }
> {
  const [label] = await db
    .update(sensitivityLabels)
    .set({ retiredAt: new Date(), retiredBy: actor })
    .where(
      sql`${sensitivityLabels.id} = ${id} AND ${sensitivityLabels.retiredAt} IS NULL`,
    )
    .returning();
  if (label) return { status: "ok", label };
  return (await getLabel(db, id))
    ? { status: "already_retired" }
    : { status: "not_found" };
}

export interface LabelPolicyVersionRow extends LabelPolicySnapshot {
  actor: string;
  reason: string;
  createdAt: Date;
}

async function allowedFor(db: Db, versions: number[]) {
  if (versions.length === 0) return new Map<number, string[]>();
  const rows = await db
    .select()
    .from(labelPolicyAllowedLabels)
    .where(
      sql`${labelPolicyAllowedLabels.policyVersion} IN (${sql.join(
        versions.map((v) => sql`${v}`),
        sql`, `,
      )})`,
    )
    .orderBy(asc(labelPolicyAllowedLabels.labelId));
  const byVersion = new Map<number, string[]>(versions.map((v) => [v, []]));
  for (const r of rows) byVersion.get(r.policyVersion)?.push(r.labelId);
  return byVersion;
}

/** Policy versions, newest first. */
export async function listPolicyVersions(
  db: Db,
  opts: { limit?: number } = {},
): Promise<LabelPolicyVersionRow[]> {
  const rows = await db
    .select()
    .from(labelPolicyVersions)
    .orderBy(desc(labelPolicyVersions.version))
    .limit(opts.limit ?? 100);
  const allowed = await allowedFor(
    db,
    rows.map((r) => r.version),
  );
  return rows.map((r) => ({
    version: r.version,
    allowedLabelIds: allowed.get(r.version) ?? [],
    identifierEscalationLabelId: r.identifierEscalationLabelId,
    termEscalationLabelId: r.termEscalationLabelId,
    actor: r.actor,
    reason: r.reason,
    createdAt: r.createdAt,
  }));
}

/** The current (latest) policy version, or null when none was ever written. */
export async function getCurrentPolicy(
  db: Db,
): Promise<LabelPolicyVersionRow | null> {
  const [current] = await listPolicyVersions(db, { limit: 1 });
  return current ?? null;
}

export interface AppendPolicyInput {
  allowedLabelIds: readonly string[];
  identifierEscalationLabelId: string | null;
  termEscalationLabelId: string | null;
  actor: string;
  reason: string;
  /** Optimistic concurrency: refuse unless the current version is this one (0 = none). */
  expectedVersion?: number;
}

/**
 * Append a policy version. Serialized by an EXCLUSIVE table lock so two
 * writers cannot both read version N and write N+1; `expectedVersion` lets a
 * caller refuse to overwrite a version it has not seen.
 */
export async function appendPolicyVersion(
  db: Db,
  input: AppendPolicyInput,
): Promise<
  | {
      status: "ok";
      previous: LabelPolicyVersionRow | null;
      policy: LabelPolicyVersionRow;
    }
  | { status: "stale"; currentVersion: number }
> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE label_policy_versions IN EXCLUSIVE MODE`);
    const previous = await getCurrentPolicy(tx as unknown as Db);
    const currentVersion = previous?.version ?? 0;
    if (
      input.expectedVersion !== undefined &&
      input.expectedVersion !== currentVersion
    ) {
      return { status: "stale" as const, currentVersion };
    }
    const version = currentVersion + 1;
    const [row] = await tx
      .insert(labelPolicyVersions)
      .values({
        version,
        identifierEscalationLabelId: input.identifierEscalationLabelId,
        termEscalationLabelId: input.termEscalationLabelId,
        actor: input.actor,
        reason: input.reason,
      })
      .returning();
    if (!row) throw new Error("appendPolicyVersion: insert returned no row");
    const allowed = [...new Set(input.allowedLabelIds)].sort();
    if (allowed.length > 0) {
      await tx
        .insert(labelPolicyAllowedLabels)
        .values(
          allowed.map((labelId) => ({ policyVersion: version, labelId })),
        );
    }
    return {
      status: "ok" as const,
      previous,
      policy: {
        version,
        allowedLabelIds: allowed,
        identifierEscalationLabelId: row.identifierEscalationLabelId,
        termEscalationLabelId: row.termEscalationLabelId,
        actor: row.actor,
        reason: row.reason,
        createdAt: row.createdAt,
      },
    };
  });
}

/** What the ingest gate needs: the whole catalogue (retired included) and the current policy. */
export async function loadLabelGateState(db: Db): Promise<{
  labels: SensitivityLabelRef[];
  externalIds: Map<string, string>;
  policy: LabelPolicySnapshot | null;
}> {
  const [rows, policy] = await Promise.all([
    listLabels(db, { includeRetired: true }),
    getCurrentPolicy(db),
  ]);
  const externalIds = new Map<string, string>();
  for (const r of rows) {
    if (r.externalId) externalIds.set(r.externalId.toLowerCase(), r.id);
  }
  return { labels: rows.map(toLabelRef), externalIds, policy };
}

/** Set a source's declared label and label source. False when no such source. */
export async function setSourceLabel(
  db: Db,
  sourceId: string,
  input: { labelId: string | null; labelSource: LabelSource },
): Promise<boolean> {
  const updated = await db
    .update(sources)
    .set({
      labelId: input.labelId,
      labelSource: input.labelSource,
      updatedAt: new Date(),
    })
    .where(eq(sources.id, sourceId))
    .returning({ id: sources.id });
  return updated.length > 0;
}
