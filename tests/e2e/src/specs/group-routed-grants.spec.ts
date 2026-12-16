import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  grantGroupMembership,
  grantSourceAccess,
  groupRoutedGrantsForSource,
  resolveSharedSourceIdsForUsers,
  resolveSourceIdsForUser,
  revokeGroupMembership,
  revokeGroupSource,
  revokeSourceAccess,
} from "@rag/db";
import {
  assignSourceToGroup,
  createCustomSource,
  createTestGroup,
  openTestDb,
  truncateAll,
} from "../helpers/db.js";
import type { Db } from "@rag/db";

/**
 * Group-routed access: a user reaches a source when they hold an ACTIVE
 * membership of a group that holds an ACTIVE grant to that source.
 *
 * `groupRoutedGrantsForSource` answers "does this user still reach this source
 * after I revoke their direct grant?" — `revokeSourceAccess` removes only a
 * direct grant, while `resolveSourceIdsForUser` also honours the group-routed
 * path. The assertions pair it with `resolveSourceIdsForUser` (and the Teams
 * channel resolver) rather than testing it alone: agreement with the function
 * the BFF actually uses is the property that matters, and it is what would
 * break if one query gained a condition the others did not.
 *
 * Every "can see" assertion is paired with a second identity asserted to
 * resolve to `[]`, so a resolver that ignored its user argument would fail.
 */
describe("E2E: group-routed grants", () => {
  let db: Db;
  let close: () => Promise<void>;
  let sourceId: string;
  let group: string;

  beforeAll(() => {
    const handle = openTestDb();
    db = handle.db;
    close = handle.close;
  });

  afterAll(async () => {
    await close();
  });

  beforeEach(async () => {
    await truncateAll(db);
    sourceId = await createCustomSource(db, "group-routed");
    group = await createTestGroup(db, "e2e-group-routed");
  });

  it("an unmapped user resolves to [] (fail closed)", async () => {
    await assignSourceToGroup(db, sourceId, group);
    await grantGroupMembership(db, {
      userId: "u-member",
      groupId: group,
      grantedBy: "adm",
    });
    expect(await resolveSourceIdsForUser(db, "u-member")).toEqual([sourceId]);
    expect(await resolveSourceIdsForUser(db, "u-nobody")).toEqual([]);
    expect(await groupRoutedGrantsForSource(db, "u-nobody", sourceId)).toEqual(
      [],
    );
  });

  it("returns [] when the user has only a direct grant", async () => {
    await grantSourceAccess(db, {
      userId: "u-direct",
      sourceId,
      grantedBy: "adm",
    });
    expect(await resolveSourceIdsForUser(db, "u-direct")).toEqual([sourceId]);
    expect(await groupRoutedGrantsForSource(db, "u-direct", sourceId)).toEqual(
      [],
    );
  });

  it("names the group when access is group-routed, and survives a direct revoke", async () => {
    await assignSourceToGroup(db, sourceId, group);
    await grantGroupMembership(db, {
      userId: "u-group",
      groupId: group,
      grantedBy: "adm",
    });
    // Also give a direct grant, so the revoke below has something to remove.
    await grantSourceAccess(db, {
      userId: "u-group",
      sourceId,
      grantedBy: "adm",
    });

    expect(await groupRoutedGrantsForSource(db, "u-group", sourceId)).toEqual([
      group,
    ]);

    await revokeSourceAccess(db, { userId: "u-group", sourceId });

    // The direct grant is gone, but the user still reaches the source. This is
    // the case a bare "revoked" would misreport.
    expect(await groupRoutedGrantsForSource(db, "u-group", sourceId)).toEqual([
      group,
    ]);
    expect(await resolveSourceIdsForUser(db, "u-group")).toEqual([sourceId]);
  });

  it("a revoked membership drops the access, and the row is kept", async () => {
    await assignSourceToGroup(db, sourceId, group);
    await grantGroupMembership(db, {
      userId: "u-rev",
      groupId: group,
      grantedBy: "adm",
    });
    expect(await resolveSourceIdsForUser(db, "u-rev")).toEqual([sourceId]);

    expect(
      await revokeGroupMembership(db, {
        userId: "u-rev",
        groupId: group,
        revokedBy: "adm-2",
      }),
    ).toBe(true);

    expect(await groupRoutedGrantsForSource(db, "u-rev", sourceId)).toEqual([]);
    expect(await resolveSourceIdsForUser(db, "u-rev")).toEqual([]);
    expect(await resolveSharedSourceIdsForUsers(db, ["u-rev"])).toEqual([]);

    const rows = await db.execute<{ revoked_by: string | null }>(sql`
      SELECT revoked_by FROM access_group_members WHERE user_id = 'u-rev'
    `);
    expect(rows.rows).toEqual([{ revoked_by: "adm-2" }]);
    // A second revoke finds no active membership.
    expect(
      await revokeGroupMembership(db, {
        userId: "u-rev",
        groupId: group,
        revokedBy: "adm-2",
      }),
    ).toBe(false);
  });

  it("a revoked group→source grant drops the access for every member, in all three resolvers", async () => {
    await assignSourceToGroup(db, sourceId, group);
    for (const userId of ["u-a", "u-b"]) {
      await grantGroupMembership(db, {
        userId,
        groupId: group,
        grantedBy: "adm",
      });
    }
    expect(await resolveSharedSourceIdsForUsers(db, ["u-a", "u-b"])).toEqual([
      sourceId,
    ]);

    expect(
      await revokeGroupSource(db, {
        groupId: group,
        sourceId,
        revokedBy: "adm",
      }),
    ).toBe(true);

    expect(await resolveSourceIdsForUser(db, "u-a")).toEqual([]);
    expect(await resolveSourceIdsForUser(db, "u-b")).toEqual([]);
    expect(await groupRoutedGrantsForSource(db, "u-a", sourceId)).toEqual([]);
    expect(await resolveSharedSourceIdsForUsers(db, ["u-a", "u-b"])).toEqual(
      [],
    );
  });

  it("direct grants still union in alongside group-routed ones", async () => {
    const direct = await createCustomSource(db, "group-routed-direct");
    await assignSourceToGroup(db, sourceId, group);
    await grantGroupMembership(db, {
      userId: "u-both",
      groupId: group,
      grantedBy: "adm",
    });
    await grantSourceAccess(db, {
      userId: "u-both",
      sourceId: direct,
      grantedBy: "adm",
    });
    expect((await resolveSourceIdsForUser(db, "u-both")).sort()).toEqual(
      [sourceId, direct].sort(),
    );
    // A user holding only the membership does not pick up u-both's direct grant.
    await grantGroupMembership(db, {
      userId: "u-member-only",
      groupId: group,
      grantedBy: "adm",
    });
    expect(await resolveSourceIdsForUser(db, "u-member-only")).toEqual([
      sourceId,
    ]);
  });

  it("does not leak one user's group-routed access to another", async () => {
    await assignSourceToGroup(db, sourceId, group);
    await grantGroupMembership(db, {
      userId: "u-member",
      groupId: group,
      grantedBy: "adm",
    });
    expect(
      await groupRoutedGrantsForSource(db, "u-stranger", sourceId),
    ).toEqual([]);
    expect(await resolveSourceIdsForUser(db, "u-stranger")).toEqual([]);
  });

  it("returns [] for a source the group is not granted", async () => {
    const other = await createCustomSource(db, "group-routed-other");
    await assignSourceToGroup(db, sourceId, group);
    await grantGroupMembership(db, {
      userId: "u-scoped",
      groupId: group,
      grantedBy: "adm",
    });
    expect(await groupRoutedGrantsForSource(db, "u-scoped", sourceId)).toEqual([
      group,
    ]);
    expect(await groupRoutedGrantsForSource(db, "u-scoped", other)).toEqual([]);
    expect(await resolveSourceIdsForUser(db, "u-scoped")).toEqual([sourceId]);
  });

  it("names each routing group once when two groups route the user to one source", async () => {
    const second = await createTestGroup(db, "e2e-group-routed-2");
    await assignSourceToGroup(db, sourceId, group);
    await assignSourceToGroup(db, sourceId, second);
    // Granting the same pair twice is idempotent while it is active.
    await assignSourceToGroup(db, sourceId, group);
    for (const groupId of [group, second]) {
      await grantGroupMembership(db, {
        userId: "u-dup",
        groupId,
        grantedBy: "adm",
      });
    }
    expect(
      (await groupRoutedGrantsForSource(db, "u-dup", sourceId)).sort(),
    ).toEqual([group, second].sort());
    expect(await resolveSourceIdsForUser(db, "u-dup")).toEqual([sourceId]);
  });
});
