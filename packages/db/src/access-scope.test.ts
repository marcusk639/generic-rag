import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  groupRoutedGrantsForSource,
  resolveSharedSourceIdsForUsers,
  resolveSourceIdsForUser,
} from "./access-scope.js";
import type { Db } from "./client.js";

// ---------------------------------------------------------------------------
// Unit tests for the access-scope resolvers (no live DB required).
//
// Row semantics (UNION, revocation, isolation between users) are proven
// against real Postgres in tests/e2e/src/specs/group-routed-grants.spec.ts and
// access-grants.spec.ts. These tests pin the boundary contract (empty → [],
// rows → ids) and the SQL each resolver sends: every group-routed read must
// filter BOTH a revoked membership and a revoked group→source grant, and the
// three resolvers must share one definition of a group-routed grant so they
// cannot drift apart.
// ---------------------------------------------------------------------------

const dialect = new PgDialect();

interface Captured {
  db: Db;
  queries: { sql: string; params: unknown[] }[];
}

function stubDb(rows: Record<string, unknown>[]): Captured {
  const queries: Captured["queries"] = [];
  const db = {
    execute: async (query: SQL) => {
      queries.push(dialect.sqlToQuery(query));
      return { rows };
    },
  } as unknown as Db;
  return { db, queries };
}

/** Whitespace-normalised SQL text, so assertions ignore formatting. */
const flat = (text: string) => text.replace(/\s+/g, " ").trim();

describe("resolveSourceIdsForUser", () => {
  it("returns [] for an unmapped user (no rows)", async () => {
    const { db } = stubDb([]);
    expect(await resolveSourceIdsForUser(db, "user-unknown")).toEqual([]);
  });

  it("returns the source ids the rows carry", async () => {
    const ids = [
      "11111111-1111-1111-1111-111111111111",
      "22222222-2222-2222-2222-222222222222",
    ];
    const { db } = stubDb(ids.map((id) => ({ source_id: id })));
    expect(await resolveSourceIdsForUser(db, "user-bob")).toEqual(ids);
  });

  it("unions group-routed and direct grants, both filtered to active rows", async () => {
    const { db, queries } = stubDb([]);
    await resolveSourceIdsForUser(db, "user-alice");
    const text = flat(queries[0]!.sql);
    expect(text).toContain("FROM access_group_members m");
    expect(text).toContain(
      "JOIN access_group_sources gs ON gs.group_id = m.group_id",
    );
    expect(text).toContain("m.revoked_at IS NULL");
    expect(text).toContain("gs.revoked_at IS NULL");
    expect(text).toContain("UNION");
    expect(text).toContain("FROM staff_source_assignments");
    // The user id is bound, never interpolated, on both branches.
    expect(queries[0]!.params).toEqual(["user-alice", "user-alice"]);
  });
});

describe("resolveSharedSourceIdsForUsers", () => {
  it("returns [] without a query for an empty member set", async () => {
    const { db, queries } = stubDb([{ source_id: "x" }]);
    expect(await resolveSharedSourceIdsForUsers(db, [])).toEqual([]);
    expect(queries).toHaveLength(0);
  });

  it("filters revoked memberships and revoked group grants", async () => {
    const { db, queries } = stubDb([]);
    await resolveSharedSourceIdsForUsers(db, ["a", "b", "a"]);
    const text = flat(queries[0]!.sql);
    expect(text).toContain("m.revoked_at IS NULL");
    expect(text).toContain("gs.revoked_at IS NULL");
    // Deduplicated members: the HAVING count is 2, not 3.
    expect(queries[0]!.params.at(-1)).toBe(2);
  });
});

describe("groupRoutedGrantsForSource", () => {
  it("returns the group ids the rows carry", async () => {
    const { db } = stubDb([{ group_id: "g1" }, { group_id: "g2" }]);
    expect(await groupRoutedGrantsForSource(db, "u", "s")).toEqual([
      "g1",
      "g2",
    ]);
  });

  it("filters revoked memberships and revoked group grants", async () => {
    const { db, queries } = stubDb([]);
    await groupRoutedGrantsForSource(db, "u", "s");
    const text = flat(queries[0]!.sql);
    expect(text).toContain("m.revoked_at IS NULL");
    expect(text).toContain("gs.revoked_at IS NULL");
  });
});

describe("one definition of a group-routed grant", () => {
  // Formerly a SYNC WARNING comment: the join was copied into three queries.
  // It is now one SQL fragment; this pins that all three still embed it, so a
  // condition added for one resolver reaches the other two.
  it("all three resolvers embed the same join and filters", async () => {
    const texts: string[] = [];
    for (const run of [
      (db: Db) => resolveSourceIdsForUser(db, "u"),
      (db: Db) => resolveSharedSourceIdsForUsers(db, ["u"]),
      (db: Db) => groupRoutedGrantsForSource(db, "u", "s"),
    ]) {
      const { db, queries } = stubDb([]);
      await run(db);
      texts.push(flat(queries[0]!.sql));
    }
    const fragment =
      "FROM access_group_members m JOIN access_group_sources gs ON gs.group_id = m.group_id";
    for (const text of texts) {
      expect(text).toContain(fragment);
      expect(text).toMatch(/m\.revoked_at IS NULL AND gs\.revoked_at IS NULL/);
    }
  });
});
