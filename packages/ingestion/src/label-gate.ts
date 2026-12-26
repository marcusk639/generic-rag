import {
  buildLabelGateContext,
  type FileLabelReading,
  type LabelGateContext,
  type LabelRefusal,
  type LabelSource,
} from "@rag/core";
import { loadLabelGateState, type Db } from "@rag/db";
import { UNLABELLED, type AuditLabel } from "./ingest-gates.js";

/** A source's label configuration (`sources.label_id` / `label_source`). */
export interface SourceLabelConfig {
  labelSource: LabelSource;
  declaredLabelId: string | null;
}

/** Catalogue + current policy + ceiling, plus the external-id index. */
export interface LabelGateSnapshot {
  ctx: LabelGateContext;
  /** Lower-cased external id -> label id. */
  externalIds: ReadonlyMap<string, string>;
}

/**
 * Loads the label state the gate decides against. Injected through
 * `PipelineDeps.labelGate` and called once per document, so a policy change
 * reaches the next document rather than the next sync.
 */
export interface LabelGateLoader {
  load(): Promise<LabelGateSnapshot>;
}

/** The production loader: reads the database; the ceiling comes from config. */
export function createDbLabelGate(
  db: Db,
  neverAllow: readonly string[],
): LabelGateLoader {
  return {
    async load() {
      const state = await loadLabelGateState(db);
      return {
        ctx: buildLabelGateContext({
          labels: state.labels,
          policy: state.policy,
          neverAllow,
        }),
        externalIds: state.externalIds,
      };
    },
  };
}

export interface StartingLabels {
  labelIds: string[];
  from: "source-declared" | "file-label";
  refusal?: LabelRefusal;
  /**
   * The connector's token for an unreadable or protected file label (a Graph
   * error code or an error name; never text), recorded on the audit row.
   */
  detail?: string;
}

/**
 * The label(s) a document starts with, before any detector runs.
 *
 * `declared`: the source's declared label. `file` / `file-required`: the
 * file's own label, mapped through the catalogue's external ids. Every
 * uncertain case refuses rather than falling back: a label the connector did
 * not or could not read, a label id the catalogue does not know, and a label
 * that applies protection. Only a file KNOWN to carry no label falls back to
 * the declared label, and only for `file`.
 */
export function resolveStartingLabels(
  source: SourceLabelConfig,
  reading: FileLabelReading | undefined,
  externalIds: ReadonlyMap<string, string>,
): StartingLabels {
  const declared = (): StartingLabels => ({
    labelIds: source.declaredLabelId ? [source.declaredLabelId] : [],
    from: "source-declared",
  });
  const refuse = (refusal: LabelRefusal): StartingLabels => ({
    labelIds: [],
    from: "file-label",
    refusal,
  });

  if (source.labelSource === "declared") return declared();
  if (source.labelSource !== "file" && source.labelSource !== "file-required") {
    return refuse("no-label");
  }
  if (!reading) return refuse("file-label-unreadable");
  if (reading.status === "unreadable") {
    return { ...refuse("file-label-unreadable"), detail: reading.reason };
  }
  if (reading.status === "protected") {
    return { ...refuse("file-label-protected"), detail: reading.reason };
  }
  if (reading.status === "unlabelled") {
    return source.labelSource === "file"
      ? declared()
      : refuse("file-label-missing");
  }
  if (reading.protection === true) return refuse("file-label-protected");
  const ids = reading.externalIds.map((e) => externalIds.get(e.toLowerCase()));
  if (ids.length === 0 || ids.some((id) => id === undefined)) {
    return refuse("file-label-unknown");
  }
  return { labelIds: [...new Set(ids as string[])], from: "file-label" };
}

export function auditLabelOf(
  label: { id: string; name: string } | null,
): AuditLabel {
  return label ? { name: label.name, id: label.id } : UNLABELLED;
}

/** The source's declared label as an audit label, for failure rows. */
export function declaredAuditLabel(
  source: SourceLabelConfig | undefined,
  gate: LabelGateSnapshot,
): AuditLabel {
  const id = source?.declaredLabelId;
  const label = id ? gate.ctx.labelsById.get(id) : undefined;
  return auditLabelOf(label ?? null);
}
