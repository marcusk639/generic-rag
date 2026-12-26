import { sql, type SQL } from "drizzle-orm";
import { normalizeLabelName } from "@rag/core";
import type { Db } from "./client.js";

// ============================================================================
// Query-time label enforcement.
//
// The ingest gate decides what is indexed; these fragments decide what is
// SERVED, against the policy as it stands at the moment of the query. That is
// what makes a tightening take effect immediately: no cache, no job to wait
// for. The tightening sweep (`quarantineUnservableDocuments`) then records the
// state durably, so a later loosening does not resurrect a document until it
// is re-ingested by a sync.
// ============================================================================

/**
 * The ids of the catalogue labels `LABELS_NEVER_ALLOW` names. The NAMES are
 * matched here, in JS, with the same `normalizeLabelName` (NFKC, trim, lower
 * case) the ingest gate and the admin API use, and every query then excludes
 * by ID. Comparing names in SQL instead would let Postgres and JS case-fold
 * some character differently, so a name could be refused at ingest and still
 * served. No names -> no query.
 */
export async function resolveNeverAllowLabelIds(
  db: Db,
  neverAllow: readonly string[],
): Promise<string[]> {
  const names = new Set(
    neverAllow.map(normalizeLabelName).filter((n) => n.length > 0),
  );
  if (names.size === 0) return [];
  const rows = await db.execute<{ id: string; name: string }>(
    sql`SELECT id, name FROM sensitivity_labels`,
  );
  return rows.rows
    .filter((r) => names.has(normalizeLabelName(r.name)))
    .map((r) => r.id);
}

/**
 * `SELECT id` of every label the CURRENT policy allows that is neither retired
 * nor excluded (the resolved `LABELS_NEVER_ALLOW` ids). Uncorrelated, so
 * Postgres evaluates it once per query. No policy -> empty set -> nothing is
 * served.
 */
export function servableLabelIdsQuery(
  excludedLabelIds: readonly string[],
): SQL {
  const ceiling =
    excludedLabelIds.length > 0
      ? sql`AND l.id NOT IN (${sql.join(
          excludedLabelIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`
      : sql``;
  return sql`
    SELECT l.id
    FROM label_policy_allowed_labels a
    JOIN sensitivity_labels l ON l.id = a.label_id
    WHERE a.policy_version = (SELECT max(version) FROM label_policy_versions)
      AND l.retired_at IS NULL
      ${ceiling}
  `;
}

/**
 * Whether a final label and a gate-label array are servable right now.
 * COALESCE: a NULL label makes IN yield NULL, and NOT NULL is NULL, which
 * would let a negated check skip exactly the unlabelled documents.
 */
export function servableLabelsPredicate(
  labelId: SQL,
  gateLabelIds: SQL,
  excludedLabelIds: readonly string[],
): SQL {
  const servable = servableLabelIdsQuery(excludedLabelIds);
  return sql`(
    COALESCE(${labelId} IN (${servable}), false)
    AND ${gateLabelIds} <@ ARRAY(${servable})
  )`;
}

/**
 * The predicate a document row (alias `doc`) must satisfy to be served: not
 * quarantined, its final label servable, and EVERY label the ingest gate
 * required (`gate_label_ids`) still servable. An unlabelled document (a NULL
 * `label_id`) is never served. Takes the RESOLVED never-allow label ids.
 */
export function servableDocumentPredicate(
  excludedLabelIds: readonly string[],
): SQL {
  return sql`(
    doc.quarantined_at IS NULL
    AND ${servableLabelsPredicate(sql`doc.label_id`, sql`doc.gate_label_ids`, excludedLabelIds)}
  )`;
}

/**
 * Whether one document may be served right now under the LABEL policy. This
 * is the label half only: the per-document ACL is `isDocumentReadableBy`
 * (acl-enforcement.ts), and a fetch-by-id path needs both, plus source scope.
 */
export async function isDocumentServable(
  db: Db,
  documentId: string,
  neverAllow: readonly string[],
): Promise<boolean> {
  const excluded = await resolveNeverAllowLabelIds(db, neverAllow);
  const rows = await db.execute<{ ok: boolean }>(sql`
    SELECT ${servableDocumentPredicate(excluded)} AS ok
    FROM documents doc
    WHERE doc.id = ${documentId}
  `);
  return rows.rows[0]?.ok === true;
}

/**
 * Whether a document (alias `doc`) whose final label is `label` may expose its
 * source URL: only when the final label AND every gate label allow it. A
 * document escalated to a non-exposing label keeps its URL withheld even if
 * its final (highest-ranked) label exposes.
 */
export function exposeSourceUrlExpression(label: SQL): SQL {
  return sql`(
    ${label}.expose_source_url
    -- An empty gate-label list exposes nothing: no label vouched for it.
    AND cardinality(doc.gate_label_ids) > 0
    AND NOT EXISTS (
      SELECT 1 FROM sensitivity_labels g
      WHERE g.id = ANY(doc.gate_label_ids) AND NOT g.expose_source_url
    )
  )`;
}

/** The label a served document carries, as citations need it. */
export interface DocumentLabelView {
  id: string;
  name: string;
  exposeSourceUrl: boolean;
}

export async function getDocumentLabel(
  db: Db,
  documentId: string,
): Promise<DocumentLabelView | null> {
  const rows = await db.execute<{
    id: string;
    name: string;
    expose_source_url: boolean;
  }>(sql`
    SELECT l.id, l.name, ${exposeSourceUrlExpression(sql`l`)} AS expose_source_url
    FROM documents doc
    JOIN sensitivity_labels l ON l.id = doc.label_id
    WHERE doc.id = ${documentId}
  `);
  const r = rows.rows[0];
  return r
    ? { id: r.id, name: r.name, exposeSourceUrl: r.expose_source_url }
    : null;
}

export interface QuarantinedDocument {
  id: string;
  sourceId: string;
  externalId: string;
  labelId: string | null;
  labelName: string | null;
}

/**
 * Mark every not-yet-quarantined document that the current policy no longer
 * serves as quarantined AND write its `ingest_log` row (action "quarantined"),
 * in ONE statement, so the state change and its audit record cannot diverge.
 * Returns what was marked. Idempotent: an already-quarantined document is not
 * touched or logged again.
 *
 * `quarantined_at` is cleared only by a successful re-ingest
 * (`upsertDocument`), so loosening the policy later does not resurrect these
 * documents; the next sync that re-ingests them does.
 */
export async function quarantineUnservableDocuments(
  db: Db,
  neverAllow: readonly string[],
  reason: string,
): Promise<QuarantinedDocument[]> {
  const excluded = await resolveNeverAllowLabelIds(db, neverAllow);
  const rows = await db.execute<{
    id: string;
    source_id: string;
    external_id: string;
    label_id: string | null;
    label_name: string | null;
  }>(sql`
    WITH marked AS (
      UPDATE documents doc
      SET quarantined_at = now(), quarantine_reason = ${reason}
      WHERE doc.quarantined_at IS NULL
        AND NOT ${servableDocumentPredicate(excluded)}
      RETURNING doc.id, doc.source_id, doc.external_id, doc.label_id
    ),
    named AS (
      SELECT m.id, m.source_id, m.external_id, m.label_id, l.name AS label_name
      FROM marked m
      LEFT JOIN sensitivity_labels l ON l.id = m.label_id
    ),
    logged AS (
      INSERT INTO ingest_log
        (source_id, doc_id, external_id, doc_class, label_id, action, rejection_reason)
      SELECT source_id, id, external_id, COALESCE(label_name, 'unlabelled'),
             label_id, 'quarantined', ${reason}
      FROM named
    )
    SELECT id, source_id, external_id, label_id, label_name FROM named
  `);
  return rows.rows.map((r) => ({
    id: r.id,
    sourceId: r.source_id,
    externalId: r.external_id,
    labelId: r.label_id,
    labelName: r.label_name,
  }));
}

/**
 * Source ids whose DECLARED label the current policy serves. Used where a
 * whole source must be judged (the Teams channel scope): a source with no
 * declared label, or one the policy does not allow, is left out.
 */
export function servableDeclaredSourceFilter(
  excludedLabelIds: readonly string[],
): SQL {
  return sql`sources.label_id IN (${servableLabelIdsQuery(excludedLabelIds)})`;
}
