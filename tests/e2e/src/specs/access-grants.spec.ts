import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  grantGroupMembership,
  grantSourceAccess,
  listGroupMembershipHistoryForUser,
  listSourceAssignmentHistoryForStaff,
  resolveSourceIdsForUser,
  revokeGroupMembership,
  revokeSourceAccess,
} from "@rag/db";
import type { Db } from "@rag/db";
import {
  assignSourceToGroup,
  createCustomSource,
  createTestGroup,
  openTestDb,
  truncateAll,
} from "../helpers/db.js";

/**
 * `grantGroupMembership` / `revokeGroupMembership` /
 * `listGroupMembershipHistoryForUser` on `access_group_members`.
 *
 * Not unit-tested against a hand-rolled `Db` stub: `pnpm test` runs with no
 * Postgres service, and proving that a grant/revoke/re-grant cycle re-activates
 * the SAME row instead of accumulating duplicates needs real Postgres row
 * state. Only the e2e job provisions Postgres, so the behaviour lives here.
 *
 * `truncateAll` truncates `access_groups` with CASCADE, which clears the
 * membership and group→source rows too, so each test starts empty.
 */
describe("E2E: grantGroupMembership / revokeGroupMembership / listGroupMembershipHistoryForUser", () => {
  let db: Db;
  let close: () => Promise<void>;
  let group: string;

  beforeAll(() => {
    const handle = openTestDb();
    db = handle.db;
    close = handle.close;
  });

  beforeEach(async () => {
    await truncateAll(db);
    group = await createTestGroup(db, "e2e-test-group-grant");
  });

  afterAll(async () => {
    await close();
  });

  it("grants membership, then the history shows one active (non-revoked) row", async () => {
    await grantGroupMembership(db, {
      userId: "e2e-aad-oid-grant-1",
      groupId: group,
      grantedBy: "e2e-admin-oid-1",
    });

    const history = await listGroupMembershipHistoryForUser(
      db,
      "e2e-aad-oid-grant-1",
    );
    expect(history).toHaveLength(1);
    expect(history[0]!).toMatchObject({
      groupId: group,
      groupName: "e2e-test-group-grant",
      grantedBy: "e2e-admin-oid-1",
      revokedAt: null,
      revokedBy: null,
    });
    // The ONLY assertion in the repo that actually exercises the premise these
    // row types are declared on: a raw `db.execute()` returns a timestamptz as
    // Postgres' wire string, because drizzle installs a per-query
    // `types.getTypeParser` returning `(val) => val` for that OID. The unit
    // tests stub the driver, so they stipulate this rather than testing it --
    // if a drizzle upgrade dropped that override, `grantedAt` would silently
    // become a Date, every declaration would be wrong again, and only this
    // line would notice. `toMatchObject` above deliberately omits the field.
    expect(typeof history[0]!.grantedAt).toBe("string");
    expect(history[0]!.grantedAt).not.toBeInstanceOf(Date);
    // Wire format, not ISO-8601: a space rather than a `T`, which is why a
    // `z.string().datetime()` boundary would reject it.
    expect(history[0]!.grantedAt).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?[+-]\d{2}(:\d{2})?$/,
    );
  });

  it("revoking sets revokedAt and revokedBy without deleting the row (audit trail preserved)", async () => {
    await grantGroupMembership(db, {
      userId: "e2e-aad-oid-grant-2",
      groupId: group,
      grantedBy: "e2e-admin-oid-1",
    });
    await revokeGroupMembership(db, {
      userId: "e2e-aad-oid-grant-2",
      groupId: group,
      revokedBy: "e2e-admin-oid-2",
    });

    const history = await listGroupMembershipHistoryForUser(
      db,
      "e2e-aad-oid-grant-2",
    );
    expect(history).toHaveLength(1);
    expect(history[0]!.revokedAt).not.toBeNull();
    expect(history[0]!.revokedBy).toBe("e2e-admin-oid-2");
  });

  it("re-granting after a revoke un-revokes the SAME row instead of duplicating it", async () => {
    await grantGroupMembership(db, {
      userId: "e2e-aad-oid-grant-3",
      groupId: group,
      grantedBy: "e2e-admin-oid-1",
    });
    await revokeGroupMembership(db, {
      userId: "e2e-aad-oid-grant-3",
      groupId: group,
      revokedBy: "e2e-admin-oid-1",
    });
    await grantGroupMembership(db, {
      userId: "e2e-aad-oid-grant-3",
      groupId: group,
      grantedBy: "e2e-admin-oid-2",
    });

    const history = await listGroupMembershipHistoryForUser(
      db,
      "e2e-aad-oid-grant-3",
    );
    expect(history).toHaveLength(1); // not 2 — same row, re-activated
    expect(history[0]!.revokedAt).toBeNull();
    expect(history[0]!.revokedBy).toBeNull();
    expect(history[0]!.grantedBy).toBe("e2e-admin-oid-2");
  });

  it("concurrent grants for the same (userId, groupId) pair never create duplicate rows", async () => {
    const userId = `concurrent-user-${Date.now()}`;

    await Promise.all(
      Array.from({ length: 10 }, () =>
        grantGroupMembership(db, {
          userId,
          groupId: group,
          grantedBy: "test-admin",
        }),
      ),
    );

    const rows = await db.execute<{ count: string }>(sql`
      SELECT count(*)::text as count FROM access_group_members
      WHERE user_id = ${userId} AND group_id = ${group}
    `);
    expect(rows.rows[0]?.count).toBe("1");
  });

  it("refuses a membership in a group that does not exist", async () => {
    await expect(
      grantGroupMembership(db, {
        userId: "e2e-aad-oid-grant-4",
        groupId: "no-such-group",
        grantedBy: "e2e-admin-oid-1",
      }),
    ).rejects.toThrow();
    expect(await resolveSourceIdsForUser(db, "e2e-aad-oid-grant-4")).toEqual(
      [],
    );
  });
});

/**
 * SDD Task 9 (per-user-auth): `grantSourceAccess` / `revokeSourceAccess` /
 * `listSourceAssignmentHistoryForStaff` on the new `staff_source_assignments`
 * table, plus the `resolveSourceIdsForUser` UNION change that reads it.
 *
 * Lives here (not `packages/db`'s unit suite) for the exact reason given in
 * this file's header comment above: `pnpm --filter @rag/db test` runs
 * DB-free, and proving grant/revoke/re-grant row semantics — and, critically,
 * proving the UNION doesn't leak one user's direct grant into another user's
 * resolved scope — needs real Postgres row state, not a hand-rolled stub.
 *
 * `staff_source_assignments.source_id` carries `ON DELETE CASCADE → sources`,
 * so `truncateAll` (which cascades from `sources`) cleans this table for free.
 */
describe("E2E: grantSourceAccess / revokeSourceAccess / listSourceAssignmentHistoryForStaff", () => {
  let db: Db;
  let close: () => Promise<void>;

  beforeAll(() => {
    const handle = openTestDb();
    db = handle.db;
    close = handle.close;
  });

  beforeEach(async () => {
    await truncateAll(db);
  });

  afterAll(async () => {
    await close();
  });

  it("grants access, then listSourceAssignmentHistoryForStaff shows one active (non-revoked) row", async () => {
    const sourceId = await createCustomSource(db, "e2e-direct-source-1");

    await grantSourceAccess(db, {
      userId: "e2e-aad-oid-src-grant-1",
      sourceId,
      grantedBy: "e2e-admin-oid-1",
    });

    const history = await listSourceAssignmentHistoryForStaff(
      db,
      "e2e-aad-oid-src-grant-1",
    );
    expect(history).toHaveLength(1);
    expect(history[0]!).toMatchObject({
      sourceId,
      grantedBy: "e2e-admin-oid-1",
      revokedAt: null,
    });
  });

  it("revoking sets revokedAt without deleting the row (audit trail preserved)", async () => {
    const sourceId = await createCustomSource(db, "e2e-direct-source-2");

    await grantSourceAccess(db, {
      userId: "e2e-aad-oid-src-grant-2",
      sourceId,
      grantedBy: "e2e-admin-oid-1",
    });
    await revokeSourceAccess(db, {
      userId: "e2e-aad-oid-src-grant-2",
      sourceId,
    });

    const history = await listSourceAssignmentHistoryForStaff(
      db,
      "e2e-aad-oid-src-grant-2",
    );
    expect(history).toHaveLength(1);
    expect(history[0]!.revokedAt).not.toBeNull();
  });

  it("re-granting after a revoke un-revokes the SAME row instead of duplicating it", async () => {
    const sourceId = await createCustomSource(db, "e2e-direct-source-3");

    await grantSourceAccess(db, {
      userId: "e2e-aad-oid-src-grant-3",
      sourceId,
      grantedBy: "e2e-admin-oid-1",
    });
    await revokeSourceAccess(db, {
      userId: "e2e-aad-oid-src-grant-3",
      sourceId,
    });
    await grantSourceAccess(db, {
      userId: "e2e-aad-oid-src-grant-3",
      sourceId,
      grantedBy: "e2e-admin-oid-2",
    });

    const history = await listSourceAssignmentHistoryForStaff(
      db,
      "e2e-aad-oid-src-grant-3",
    );
    expect(history).toHaveLength(1); // not 2 — same row, re-activated
    expect(history[0]!.revokedAt).toBeNull();
    expect(history[0]!.grantedBy).toBe("e2e-admin-oid-2");
  });

  it("concurrent grants for the same (userId, sourceId) pair never create duplicate rows", async () => {
    const sourceId = await createCustomSource(db, "e2e-direct-source-4");
    const userId = `concurrent-user-${Date.now()}`;

    await Promise.all(
      Array.from({ length: 10 }, () =>
        grantSourceAccess(db, { userId, sourceId, grantedBy: "test-admin" }),
      ),
    );

    const rows = await db.execute<{ count: string }>(sql`
      SELECT count(*)::text as count FROM staff_source_assignments
      WHERE user_id = ${userId} AND source_id = ${sourceId}
    `);
    expect(rows.rows[0]?.count).toBe("1");
  });
});

/**
 * SDD Task 9: `resolveSourceIdsForUser`'s UNION of the group-routed branch
 * and the new direct-grant branch.
 *
 * The negative/isolation case is the load-bearing one: a `UNION` where the
 * new subquery's `user_id = $1` binding is dropped or mis-bound would make
 * the positive case pass while silently granting every user access to every
 * directly-granted source — a real cross-tenant confidentiality break. Only
 * asserting what user A CAN see would miss that; asserting what user B and C
 * do NOT see is what actually catches it.
 */
describe("E2E: resolveSourceIdsForUser — direct grants unioned with group-routed grants", () => {
  let db: Db;
  let close: () => Promise<void>;

  beforeAll(() => {
    const handle = openTestDb();
    db = handle.db;
    close = handle.close;
  });

  beforeEach(async () => {
    await truncateAll(db);
  });

  afterAll(async () => {
    await close();
  });

  it("a user with a direct source grant sees that source resolved (positive case)", async () => {
    const sourceId = await createCustomSource(db, "e2e-union-direct-source");
    await grantSourceAccess(db, {
      userId: "e2e-union-user-direct",
      sourceId,
      grantedBy: "e2e-admin-oid-1",
    });

    const resolved = await resolveSourceIdsForUser(db, "e2e-union-user-direct");
    expect(resolved).toContain(sourceId);
  });

  it("a user with NO grants at all does not see another user's direct source grant (isolation)", async () => {
    const sourceId = await createCustomSource(db, "e2e-union-isolation-source");
    await grantSourceAccess(db, {
      userId: "e2e-union-user-a",
      sourceId,
      grantedBy: "e2e-admin-oid-1",
    });

    const resolvedForB = await resolveSourceIdsForUser(db, "e2e-union-user-b");
    expect(resolvedForB).not.toContain(sourceId);
    expect(resolvedForB).toEqual([]);
  });

  it("a user with only a group-routed grant sees the group-routed source but NOT another user's unrelated direct grant", async () => {
    const directSourceId = await createCustomSource(
      db,
      "e2e-union-other-users-direct-source",
    );
    const groupRoutedSourceId = await createCustomSource(
      db,
      "e2e-union-group-routed-source",
    );
    const groupId = await createTestGroup(db, "e2e-union-group-1");

    await grantSourceAccess(db, {
      userId: "e2e-union-user-direct-owner",
      sourceId: directSourceId,
      grantedBy: "e2e-admin-oid-1",
    });
    await assignSourceToGroup(db, groupRoutedSourceId, groupId);
    await grantGroupMembership(db, {
      userId: "e2e-union-user-group-routed",
      groupId,
      grantedBy: "e2e-admin-oid-1",
    });

    const resolved = await resolveSourceIdsForUser(
      db,
      "e2e-union-user-group-routed",
    );
    expect(resolved).toContain(groupRoutedSourceId);
    expect(resolved).not.toContain(directSourceId);
  });
});
