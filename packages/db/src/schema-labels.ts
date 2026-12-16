import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

// ----------------------------------------------------------------------------
// Sensitivity labels (migration 0026). Replaces the hard-coded A–D classes and
// the `data_class` enum. Label names are company data and are configured at
// runtime through the admin API; nothing here or in the migration seeds a
// company's labels (0026 seeds four neutral `legacy-*` labels only when it
// upgrades a database that already has sources).
//
// Nothing in these tables is ever hard-deleted: labels are retired, and the
// policy is append-only (current = highest version).
// ----------------------------------------------------------------------------

/** How a source decides each document's starting label. */
export const labelSourceEnum = pgEnum("label_source", [
  "declared",
  "file",
  "file-required",
]);

export const sensitivityLabels = pgTable(
  "sensitivity_labels",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    /** Unique case-insensitively (index on lower(name), in the migration). */
    name: text("name").notNull(),
    /** Ordering only: escalation keeps the higher-ranked label. */
    rank: integer("rank").notNull(),
    /** E.g. a Purview label GUID. Unique case-insensitively when present. */
    externalId: text("external_id"),
    /** Whether a document with this label may expose its source URL/path. */
    exposeSourceUrl: boolean("expose_source_url").notNull().default(false),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdBy: text("created_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
    updatedBy: text("updated_by"),
    /** A retired label is never allowed and cannot be un-retired. */
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    retiredBy: text("retired_by"),
  },
  // The two case-insensitive unique indexes are expression indexes and are
  // owned by the migration (drizzle cannot express lower()).
);

/** One append-only policy version. Current = MAX(version). */
export const labelPolicyVersions = pgTable("label_policy_versions", {
  version: integer("version").primaryKey(),
  identifierEscalationLabelId: uuid(
    "identifier_escalation_label_id",
  ).references(() => sensitivityLabels.id),
  termEscalationLabelId: uuid("term_escalation_label_id").references(
    () => sensitivityLabels.id,
  ),
  actor: text("actor").notNull(),
  reason: text("reason").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** The allow-list of one policy version (a row per allowed label). */
export const labelPolicyAllowedLabels = pgTable(
  "label_policy_allowed_labels",
  {
    policyVersion: integer("policy_version")
      .notNull()
      .references(() => labelPolicyVersions.version),
    labelId: uuid("label_id")
      .notNull()
      .references(() => sensitivityLabels.id),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.policyVersion, table.labelId] }),
    labelIdx: index("lpal_label_idx").on(table.labelId),
  }),
);

export type SensitivityLabel = typeof sensitivityLabels.$inferSelect;
export type LabelPolicyVersion = typeof labelPolicyVersions.$inferSelect;
