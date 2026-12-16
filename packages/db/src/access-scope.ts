import { sql, type SQL } from "drizzle-orm";
import type { Db } from "./client.js";
import { servableDeclaredSourceFilter } from "./label-enforcement.js";

// ---------------------------------------------------------------------------
// Identity → scope: which sources may a user read?
//
// Two grant paths, both soft-revocable (revoked_at IS NULL = active):
//   1. group-routed — an active access_group_members row for the user, joined
//      to an active access_group_sources row for the same group;
//   2. direct — an active staff_source_assignments row for the user.
//
// An unmapped user resolves to [] and callers MUST treat [] as fail-closed:
// pass it as `enforcedSourceIds` to hybridSearch, which short-circuits to an
// empty result set. Grants are never hard-deleted, so grant history stays
// reconstructible for audit.
// ---------------------------------------------------------------------------

/**
 * THE definition of a group-routed grant: `(user_id, group_id, source_id)`
 * rows for active memberships joined to active group→source grants, limited
 * to the users `userPredicate` selects (written against alias `m`).
 *
 * Every resolver below embeds this one fragment, so a condition added here (an
 * expiry, a tenant check) reaches all of them. It replaced three hand-copied
 * joins that had to be kept in sync by a comment.
 */
function groupRoutedGrants(userPredicate: SQL): SQL {
  return sql`
    SELECT m.user_id, m.group_id, gs.source_id
    FROM access_group_members m
    JOIN access_group_sources gs ON gs.group_id = m.group_id
    WHERE ${userPredicate}
      AND m.revoked_at IS NULL AND gs.revoked_at IS NULL
  `;
}

/**
 * The source ids `userId` may read: group-routed grants UNION direct grants.
 * UNION (not UNION ALL) removes cross-branch duplicates. Returns [] for an
 * unmapped user — fail closed, see the section comment.
 */
export async function resolveSourceIdsForUser(
  db: Db,
  userId: string,
): Promise<string[]> {
  const rows = await db.execute<{ source_id: string }>(sql`
    SELECT source_id FROM (
      SELECT g.source_id FROM (${groupRoutedGrants(sql`m.user_id = ${userId}`)}) g
      UNION
      SELECT source_id
      FROM staff_source_assignments
      WHERE user_id = ${userId}
        AND revoked_at IS NULL
    ) combined
  `);
  return rows.rows.map((r) => r.source_id);
}

/**
 * Source-ids that EVERY user in `userIds` has an active grant to, limited to
 * sources whose DECLARED sensitivity label the current policy allows (an
 * unlabelled source, or one whose label is refused or retired, is left out —
 * this replaced the old "exclude client_confidential" rule). Used to compute a channel-safe scope for the
 * Teams bot: a source appears only if all channel members can already see it,
 * so a channel answer can never expose content a member lacks access to.
 *
 * Reuses the SAME grant definition as resolveSourceIdsForUser (group-routed +
 * direct grants) so channel scope and per-user scope never diverge on what a
 * grant is. Intersection = HAVING count(DISTINCT user_id) = number of members.
 * Empty `userIds` returns [] (no shared scope over an empty member set).
 *
 * Uses `IN (${sql.join(...)})` rather than `= ANY(${distinct})`: this driver's
 * tagged-template `sql` expands a JS array as individual scalar params, not a
 * single Postgres array bind, so `ANY(${array})` throws 42809 ("op ANY/ALL
 * (array) requires array on right side").
 */
export async function resolveSharedSourceIdsForUsers(
  db: Db,
  userIds: string[],
): Promise<string[]> {
  const distinct = [...new Set(userIds)];
  if (distinct.length === 0) return [];
  const userIdList = sql.join(
    distinct.map((id) => sql`${id}`),
    sql`, `,
  );
  const rows = await db.execute<{ source_id: string }>(sql`
    SELECT grants.source_id
    FROM (
      SELECT g.user_id, g.source_id
      FROM (${groupRoutedGrants(sql`m.user_id IN (${userIdList})`)}) g
      UNION
      SELECT user_id, source_id
      FROM staff_source_assignments
      WHERE user_id IN (${userIdList})
        AND revoked_at IS NULL
    ) grants
    JOIN sources ON sources.id = grants.source_id
    -- The ceiling (LABELS_NEVER_ALLOW) is not applied here: this runs in
    -- processes that do not load it, and every served DOCUMENT is filtered
    -- against it at query time anyway (label-enforcement.ts).
    WHERE ${servableDeclaredSourceFilter([])}
    GROUP BY grants.source_id
    HAVING count(DISTINCT grants.user_id) = ${distinct.length}
  `);
  return rows.rows.map((r) => r.source_id);
}

/**
 * Which access groups, if any, route `userId` to `sourceId`.
 *
 * Exists because `revokeSourceAccess` can only remove a DIRECT grant, while
 * `resolveSourceIdsForUser` also honours the group-routed path. Without this, a
 * caller that revokes a direct grant cannot tell whether the user still reaches
 * the source — and reporting "revoked" when access survives is the failure mode
 * the soft-revoke audit trail exists to make visible.
 *
 * Returns the group ids responsible, so a caller can name what to revoke
 * instead. Empty means no group-routed access to that source. DISTINCT keeps a
 * group listed once however many rows route through it.
 */
export async function groupRoutedGrantsForSource(
  db: Db,
  userId: string,
  sourceId: string,
): Promise<string[]> {
  const rows = await db.execute<{ group_id: string }>(sql`
    SELECT DISTINCT g.group_id
    FROM (${groupRoutedGrants(sql`m.user_id = ${userId}`)}) g
    WHERE g.source_id = ${sourceId}
    ORDER BY g.group_id
  `);
  return rows.rows.map((r) => r.group_id);
}

// ---------------------------------------------------------------------------
// Direct per-source grants (staff_source_assignments)
// ---------------------------------------------------------------------------

export interface GrantSourceAccessInput {
  userId: string;
  sourceId: string;
  grantedBy: string;
}

/**
 * Grant a user direct access to a source (no group involved). Un-revokes an
 * existing (possibly revoked) row for this exact (userId, sourceId) pair rather
 * than inserting a duplicate: one atomic `INSERT ... ON CONFLICT DO UPDATE` on
 * the `ssa_user_source_unique` index (migration 0012), which avoids the TOCTOU
 * race a SELECT-then-INSERT/UPDATE version would have.
 */
export async function grantSourceAccess(
  db: Db,
  { userId, sourceId, grantedBy }: GrantSourceAccessInput,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO staff_source_assignments (user_id, source_id, granted_by)
    VALUES (${userId}, ${sourceId}, ${grantedBy})
    ON CONFLICT (user_id, source_id)
    DO UPDATE SET
      revoked_at = NULL,
      granted_by = ${grantedBy},
      granted_at = now()
  `);
}

/**
 * Revoke a user's direct access to a source. Soft-delete only (sets
 * `revoked_at`) — never a hard `DELETE`, preserving the audit trail. A no-op if
 * no active grant exists.
 */
export async function revokeSourceAccess(
  db: Db,
  { userId, sourceId }: { userId: string; sourceId: string },
): Promise<void> {
  await db.execute(sql`
    UPDATE staff_source_assignments
    SET revoked_at = now()
    WHERE user_id = ${userId} AND source_id = ${sourceId} AND revoked_at IS NULL
  `);
}

/**
 * ⚠ `grantedAt`/`revokedAt` are Postgres WIRE STRINGS (`2026-10-06 00:00:00+00`),
 * not `Date`s, and not ISO-8601 — note the space instead of a `T`, which means
 * a `z.string().datetime()` boundary would reject them.
 *
 * These come from a raw `db.execute()`, where drizzle's `NodePgPreparedQuery`
 * installs a per-query `types.getTypeParser` returning `(val) => val` for
 * TIMESTAMPTZ/TIMESTAMP/DATE/INTERVAL (see
 * `drizzle-orm/node-postgres/session.js`, `rawQueryConfig`) so that a drizzle
 * column's own `mapFromDriverValue` can own the conversion. A raw execute has
 * no column type to apply, so nothing converts them. Bare node-postgres WOULD
 * parse them to `Date` — see `queries.raw-execute-timestamps.test.ts`.
 */
export interface StaffSourceAssignmentHistoryRow {
  sourceId: string;
  grantedAt: string;
  grantedBy: string;
  revokedAt: string | null;
}

/** Full grant/revoke history of one user's direct source grants, newest first — powers the admin UI's history view. */
export async function listSourceAssignmentHistoryForStaff(
  db: Db,
  userId: string,
): Promise<StaffSourceAssignmentHistoryRow[]> {
  const rows = await db.execute<{
    source_id: string;
    granted_at: string;
    granted_by: string;
    revoked_at: string | null;
  }>(sql`
    SELECT source_id, granted_at, granted_by, revoked_at
    FROM staff_source_assignments
    WHERE user_id = ${userId}
    ORDER BY granted_at DESC
  `);
  return rows.rows.map((r) => ({
    sourceId: r.source_id,
    grantedAt: r.granted_at,
    grantedBy: r.granted_by,
    revokedAt: r.revoked_at,
  }));
}
