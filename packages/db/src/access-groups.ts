import { and, asc, desc, eq, getTableColumns, isNull, sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { sources } from "./schema.js";
import {
  accessGroupMembers,
  accessGroupSources,
  accessGroups,
  type AccessGroup,
  type AccessGroupMember,
  type AccessGroupSourceGrant,
} from "./schema-access.js";

// ---------------------------------------------------------------------------
// Access groups: the catalogue, memberships (user ↔ group) and group grants
// (group ↔ source). What a user may READ is resolved in access-scope.ts.
//
// Every write names its actor (created_by / granted_by / revoked_by). Nothing
// here hard-deletes: a revoke sets revoked_at, and groups have no delete.
// Callers authorize first — these functions trust their caller (the admin
// service in @rag/services, the web admin actions, the CLI).
// ---------------------------------------------------------------------------

export type CreateAccessGroupResult =
  { status: "ok"; group: AccessGroup } | { status: "name_taken" };

/** Create a group. Names are unique; a taken name is reported, not thrown. */
export async function createAccessGroup(
  db: Db,
  input: { name: string; description?: string | null; createdBy: string },
): Promise<CreateAccessGroupResult> {
  const [group] = await db
    .insert(accessGroups)
    .values({
      name: input.name,
      description: input.description ?? null,
      createdBy: input.createdBy,
    })
    .onConflictDoNothing({ target: accessGroups.name })
    .returning();
  return group ? { status: "ok", group } : { status: "name_taken" };
}

export async function getAccessGroup(
  db: Db,
  id: string,
): Promise<AccessGroup | null> {
  const [group] = await db
    .select()
    .from(accessGroups)
    .where(eq(accessGroups.id, id));
  return group ?? null;
}

export interface AccessGroupSummary extends AccessGroup {
  activeMemberCount: number;
  activeSourceCount: number;
}

/**
 * Every group, by name, with its active member and source-grant counts.
 *
 * The correlated subqueries name `access_groups.id` literally: drizzle renders
 * a column of a single-table select unqualified (`"id"`), which inside the
 * subquery would bind to the member/grant row's own uuid `id` instead.
 */
export async function listAccessGroups(db: Db): Promise<AccessGroupSummary[]> {
  return db
    .select({
      ...getTableColumns(accessGroups),
      activeMemberCount: sql<number>`(
        SELECT count(*)::int FROM access_group_members m
        WHERE m.group_id = access_groups.id AND m.revoked_at IS NULL
      )`,
      activeSourceCount: sql<number>`(
        SELECT count(*)::int FROM access_group_sources gs
        WHERE gs.group_id = access_groups.id AND gs.revoked_at IS NULL
      )`,
    })
    .from(accessGroups)
    .orderBy(asc(accessGroups.name));
}

// ---------------------------------------------------------------------------
// Memberships
// ---------------------------------------------------------------------------

export interface GrantGroupMembershipInput {
  userId: string;
  groupId: string;
  grantedBy: string;
}

/**
 * Make `userId` an active member of `groupId`. Un-revokes an existing row for
 * the exact pair rather than inserting a duplicate: one atomic
 * `INSERT ... ON CONFLICT (user_id, group_id) DO UPDATE` on
 * `agm_user_group_unique`, so concurrent grants cannot race into two rows.
 * Throws (foreign key) if the group does not exist.
 */
export async function grantGroupMembership(
  db: Db,
  { userId, groupId, grantedBy }: GrantGroupMembershipInput,
): Promise<AccessGroupMember> {
  const [row] = await db
    .insert(accessGroupMembers)
    .values({ userId, groupId, grantedBy })
    .onConflictDoUpdate({
      target: [accessGroupMembers.userId, accessGroupMembers.groupId],
      set: {
        revokedAt: null,
        revokedBy: null,
        grantedBy,
        grantedAt: sql`now()`,
      },
    })
    .returning();
  return row!;
}

/**
 * Revoke a membership. Soft-delete only (sets `revoked_at`/`revoked_by`).
 * Returns false when there was no active membership to revoke.
 */
export async function revokeGroupMembership(
  db: Db,
  input: { userId: string; groupId: string; revokedBy: string },
): Promise<boolean> {
  const rows = await db
    .update(accessGroupMembers)
    .set({ revokedAt: sql`now()`, revokedBy: input.revokedBy })
    .where(
      and(
        eq(accessGroupMembers.userId, input.userId),
        eq(accessGroupMembers.groupId, input.groupId),
        isNull(accessGroupMembers.revokedAt),
      ),
    )
    .returning({ id: accessGroupMembers.id });
  return rows.length > 0;
}

/** A group's memberships, newest grant first; active ones only unless asked. */
export async function listGroupMembers(
  db: Db,
  groupId: string,
  opts: { includeRevoked: boolean },
): Promise<AccessGroupMember[]> {
  return db
    .select()
    .from(accessGroupMembers)
    .where(
      opts.includeRevoked
        ? eq(accessGroupMembers.groupId, groupId)
        : and(
            eq(accessGroupMembers.groupId, groupId),
            isNull(accessGroupMembers.revokedAt),
          ),
    )
    .orderBy(desc(accessGroupMembers.grantedAt));
}

/**
 * ⚠ `grantedAt`/`revokedAt` are Postgres WIRE STRINGS, not `Date`s — same
 * raw-`execute()` caveat as `StaffSourceAssignmentHistoryRow` in
 * access-scope.ts (and pinned by `queries.raw-execute-timestamps.test.ts`).
 */
export interface GroupMembershipHistoryRow {
  groupId: string;
  groupName: string;
  grantedAt: string;
  grantedBy: string;
  revokedAt: string | null;
  revokedBy: string | null;
}

/** Every membership one user has ever held, newest first — powers the admin UI's history view. */
export async function listGroupMembershipHistoryForUser(
  db: Db,
  userId: string,
): Promise<GroupMembershipHistoryRow[]> {
  const rows = await db.execute<{
    group_id: string;
    group_name: string;
    granted_at: string;
    granted_by: string;
    revoked_at: string | null;
    revoked_by: string | null;
  }>(sql`
    SELECT m.group_id, g.name AS group_name, m.granted_at, m.granted_by,
           m.revoked_at, m.revoked_by
    FROM access_group_members m
    JOIN access_groups g ON g.id = m.group_id
    WHERE m.user_id = ${userId}
    ORDER BY m.granted_at DESC
  `);
  return rows.rows.map((r) => ({
    groupId: r.group_id,
    groupName: r.group_name,
    grantedAt: r.granted_at,
    grantedBy: r.granted_by,
    revokedAt: r.revoked_at,
    revokedBy: r.revoked_by,
  }));
}

// ---------------------------------------------------------------------------
// Group → source grants
// ---------------------------------------------------------------------------

export interface GrantGroupSourceInput {
  groupId: string;
  sourceId: string;
  grantedBy: string;
}

/**
 * Give `groupId` access to `sourceId`. Idempotent while a grant is active
 * (`created: false` returns the existing row). After a revoke, a re-grant
 * appends a NEW row, so the grant history is kept in full. The partial unique
 * index `ags_group_source_active_unique` makes concurrent grants collapse to
 * one active row. Throws (foreign key) if the group or source does not exist.
 */
export async function grantGroupSource(
  db: Db,
  { groupId, sourceId, grantedBy }: GrantGroupSourceInput,
): Promise<{ grant: AccessGroupSourceGrant; created: boolean }> {
  const [created] = await db
    .insert(accessGroupSources)
    .values({ groupId, sourceId, grantedBy })
    .onConflictDoNothing({
      target: [accessGroupSources.groupId, accessGroupSources.sourceId],
      where: sql`revoked_at IS NULL`,
    })
    .returning();
  if (created) return { grant: created, created: true };
  const [existing] = await db
    .select()
    .from(accessGroupSources)
    .where(
      and(
        eq(accessGroupSources.groupId, groupId),
        eq(accessGroupSources.sourceId, sourceId),
        isNull(accessGroupSources.revokedAt),
      ),
    );
  if (!existing) {
    // The active grant was revoked between the two statements.
    throw new Error("group grant changed concurrently; retry");
  }
  return { grant: existing, created: false };
}

/**
 * Revoke a group's access to a source. Soft-delete only. Returns false when
 * there was no active grant to revoke.
 */
export async function revokeGroupSource(
  db: Db,
  input: { groupId: string; sourceId: string; revokedBy: string },
): Promise<boolean> {
  const rows = await db
    .update(accessGroupSources)
    .set({ revokedAt: sql`now()`, revokedBy: input.revokedBy })
    .where(
      and(
        eq(accessGroupSources.groupId, input.groupId),
        eq(accessGroupSources.sourceId, input.sourceId),
        isNull(accessGroupSources.revokedAt),
      ),
    )
    .returning({ id: accessGroupSources.id });
  return rows.length > 0;
}

export interface GroupSourceGrantView extends AccessGroupSourceGrant {
  sourceName: string;
}

/** A group's source grants with source names, newest first; active only unless asked. */
export async function listGroupSources(
  db: Db,
  groupId: string,
  opts: { includeRevoked: boolean },
): Promise<GroupSourceGrantView[]> {
  return db
    .select({
      ...getTableColumns(accessGroupSources),
      sourceName: sources.name,
    })
    .from(accessGroupSources)
    .innerJoin(sources, eq(sources.id, accessGroupSources.sourceId))
    .where(
      opts.includeRevoked
        ? eq(accessGroupSources.groupId, groupId)
        : and(
            eq(accessGroupSources.groupId, groupId),
            isNull(accessGroupSources.revokedAt),
          ),
    )
    .orderBy(desc(accessGroupSources.grantedAt));
}
