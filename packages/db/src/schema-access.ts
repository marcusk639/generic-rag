import { sql } from "drizzle-orm";
import {
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sources } from "./schema.js";

// Lives outside schema.ts to keep that file under the 800-line cap.
// ---------------------------------------------------------------------------
// Identity → scope mapping
// ---------------------------------------------------------------------------
// Answers: "which sources may this user access?"
//
// access_groups        — named groups (the catalogue)
// access_group_members — user  ↔ group  (who belongs to which group)
// access_group_sources — group ↔ source (which sources a group may read)
//
// resolveSourceIdsForUser (access-scope.ts) joins members to group grants and
// unions direct staff_source_assignments. Soft-delete only (revoked_at) — grant
// history must stay reconstructible for audit; rows are NEVER hard-deleted.
// Renamed from staff_/source_client_assignments by migration 0025; group ids
// stay text so the legacy client ids remained valid group ids.
// ---------------------------------------------------------------------------

export const accessGroups = pgTable(
  "access_groups",
  {
    /** Text, not uuid: backfilled legacy ids are free-form; new ones are uuids. */
    id: text("id")
      .primaryKey()
      .default(sql`(uuid_generate_v4())::text`),
    name: text("name").notNull(),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Actor who created the group — audit trail. */
    createdBy: text("created_by").notNull(),
  },
  (table) => ({
    nameUnique: uniqueIndex("access_groups_name_unique").on(table.name),
  }),
);

export const accessGroupMembers = pgTable(
  "access_group_members",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    /** IdP userId (opaque string — not a DB FK). */
    userId: text("user_id").notNull(),
    groupId: text("group_id")
      .notNull()
      .references(() => accessGroups.id),
    grantedAt: timestamp("granted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Actor who granted the membership — audit trail. */
    grantedBy: text("granted_by").notNull(),
    /** Null = active. Set to now() to revoke. Never DELETE. */
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    /** Actor who revoked it; cleared when the membership is re-granted. */
    revokedBy: text("revoked_by"),
  },
  (table) => ({
    userIdx: index("agm_user_idx").on(table.userId),
    groupIdx: index("agm_group_idx").on(table.groupId),
    userGroupUnique: uniqueIndex("agm_user_group_unique").on(
      table.userId,
      table.groupId,
    ),
  }),
);

export const accessGroupSources = pgTable(
  "access_group_sources",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => accessGroups.id),
    grantedAt: timestamp("granted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Actor who granted it. Pre-0025 rows read `unattributed:pre-0025`. */
    grantedBy: text("granted_by").notNull(),
    /** Null = active. Set to now() to revoke. Never DELETE. */
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
  },
  (table) => ({
    sourceIdx: index("ags_source_idx").on(table.sourceId),
    groupIdx: index("ags_group_idx").on(table.groupId),
    // One ACTIVE grant per (group, source); a revoke-then-regrant appends a
    // new row, so the full history is kept.
    activeUnique: uniqueIndex("ags_group_source_active_unique")
      .on(table.groupId, table.sourceId)
      .where(sql`revoked_at IS NULL`),
  }),
);

/**
 * Direct per-source access grants — a user ↔ source pairing that bypasses
 * access groups entirely, for one-off access that does not warrant a group.
 * NOT a nullable-groupId sentinel on accessGroupMembers: that would need a
 * special-cased NULL-match join branch that would grant every "direct" user
 * access to every "direct" source, not a specific per-user-per-source pairing.
 * Soft-delete only (revoked_at), same reconstructibility rule as
 * accessGroupMembers.
 */
export const staffSourceAssignments = pgTable(
  "staff_source_assignments",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`uuid_generate_v4()`),
    /** PropelAuth/IdP userId (opaque string — not a DB FK). */
    userId: text("user_id").notNull(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    grantedAt: timestamp("granted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** userId of the admin who granted access — audit trail. */
    grantedBy: text("granted_by").notNull(),
    /** Null = active. Set to now() to revoke. Never DELETE. */
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => ({
    ssaUserSourceUnique: uniqueIndex("ssa_user_source_unique").on(
      table.userId,
      table.sourceId,
    ),
    // source_id carries an ON DELETE CASCADE FK, so a standalone index here
    // avoids a sequential scan on every source deletion (mirrors
    // ags_source_idx on accessGroupSources). No separate user_id-only index — the
    // composite unique index above already leads with user_id, so lookups
    // by user_id alone use it via leftmost-prefix matching.
    sourceIdx: index("ssa_source_idx").on(table.sourceId),
  }),
);

export type AccessGroup = typeof accessGroups.$inferSelect;
export type AccessGroupMember = typeof accessGroupMembers.$inferSelect;
export type AccessGroupSourceGrant = typeof accessGroupSources.$inferSelect;

export type StaffSourceAssignment = typeof staffSourceAssignments.$inferSelect;
export type NewStaffSourceAssignment =
  typeof staffSourceAssignments.$inferInsert;
