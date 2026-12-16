import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { signInternalScopeToken } from "@rag/core";
import { resolveSourceIdsForUser, type Db } from "@rag/db";
import { createCustomSource, openTestDb, truncateAll } from "../helpers/db.js";
import { buildTestApi, type TestInject } from "../helpers/api.js";
import { TEST_INTERNAL_SCOPE_SECRET } from "../env.js";

/**
 * The admin access-group API (`/admin/access-groups/**`) against a real
 * database: what an admin writes through HTTP is what the BFF's resolver then
 * reads, and nothing below admin can call any of it.
 */
const BASE = "/admin/access-groups";
const SCOPED = "e2e-access-groups-scoped-token";
const ADMIN = "e2e-access-groups-admin-token";

describe("E2E: access-group admin API", () => {
  let db: Db;
  let closeDb: () => Promise<void>;
  let inject: TestInject;
  let closeApi: () => Promise<void>;
  let sourceId: string;

  beforeAll(async () => {
    const handle = openTestDb();
    db = handle.db;
    closeDb = handle.close;
    const api = await buildTestApi({
      db,
      configure: (c) => ({
        ...c,
        api: {
          ...c.api,
          principals: [
            { token: ADMIN, allowedSourceIds: [], isAdmin: true, label: "ops" },
            { token: SCOPED, allowedSourceIds: [], label: "scoped" },
          ],
        },
      }),
    });
    inject = (req) =>
      api.inject({
        ...req,
        headers: { authorization: `Bearer ${ADMIN}`, ...(req.headers ?? {}) },
      });
    closeApi = api.close;
  });

  beforeEach(async () => {
    await truncateAll(db);
    sourceId = await createCustomSource(db, "access-groups-api");
  });

  afterAll(async () => {
    await closeApi();
    await closeDb();
  });

  async function createGroup(name: string): Promise<string> {
    const res = await inject({ method: "POST", url: BASE, payload: { name } });
    expect(res.statusCode).toBe(201);
    return (res.json() as { id: string }).id;
  }

  it("creates a group, attributes it to the actor, and refuses a duplicate name", async () => {
    const res = await inject({
      method: "POST",
      url: BASE,
      payload: { name: "Finance", description: "finance team" },
    });
    expect(res.statusCode).toBe(201);
    const group = res.json() as Record<string, unknown>;
    expect(group).toMatchObject({
      name: "Finance",
      description: "finance team",
      createdBy: "ops",
    });

    const dup = await inject({
      method: "POST",
      url: BASE,
      payload: { name: "Finance" },
    });
    expect(dup.statusCode).toBe(409);

    const list = await inject({ method: "GET", url: BASE });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({
      groups: [
        {
          id: group.id,
          name: "Finance",
          activeMemberCount: 0,
          activeSourceCount: 0,
        },
      ],
    });
  });

  it("member + source grant through HTTP resolves for the member and nobody else; revokes are soft", async () => {
    const groupId = await createGroup("Engineering");
    const url = `${BASE}/${groupId}`;

    const member = await inject({
      method: "POST",
      url: `${url}/members`,
      payload: { userId: "oid-member" },
    });
    expect(member.statusCode).toBe(200);
    expect(member.json()).toMatchObject({
      groupId,
      userId: "oid-member",
      grantedBy: "ops",
      revokedAt: null,
    });

    const grant = await inject({
      method: "POST",
      url: `${url}/sources`,
      payload: { sourceId },
    });
    expect(grant.statusCode).toBe(201);
    // Granting an active pair again is idempotent.
    const again = await inject({
      method: "POST",
      url: `${url}/sources`,
      payload: { sourceId },
    });
    expect(again.statusCode).toBe(200);

    expect(await resolveSourceIdsForUser(db, "oid-member")).toEqual([sourceId]);
    expect(await resolveSourceIdsForUser(db, "oid-outsider")).toEqual([]);

    // Counts are per group: a second, empty group must read 0/0 while this
    // one reads 1/1 (a mis-correlated count subquery fails one or the other).
    const emptyId = await createGroup("Empty");
    const listed = (await inject({ method: "GET", url: BASE })).json() as {
      groups: {
        id: string;
        activeMemberCount: number;
        activeSourceCount: number;
      }[];
    };
    const counts = Object.fromEntries(
      listed.groups.map((g) => [
        g.id,
        [g.activeMemberCount, g.activeSourceCount],
      ]),
    );
    expect(counts).toEqual({ [groupId]: [1, 1], [emptyId]: [0, 0] });

    const removed = await inject({
      method: "DELETE",
      url: `${url}/members/oid-member`,
    });
    expect(removed.statusCode).toBe(204);
    expect(await resolveSourceIdsForUser(db, "oid-member")).toEqual([]);
    const removedAgain = await inject({
      method: "DELETE",
      url: `${url}/members/oid-member`,
    });
    expect(removedAgain.statusCode).toBe(404);

    const members = await inject({
      method: "GET",
      url: `${url}/members?includeRevoked=true`,
    });
    expect(members.json()).toMatchObject({
      members: [{ userId: "oid-member", revokedBy: "ops" }],
    });
    const activeMembers = await inject({
      method: "GET",
      url: `${url}/members`,
    });
    expect(activeMembers.json()).toEqual({ members: [] });

    // Re-add, then revoke the SOURCE grant: access goes again.
    await inject({
      method: "POST",
      url: `${url}/members`,
      payload: { userId: "oid-member" },
    });
    expect(await resolveSourceIdsForUser(db, "oid-member")).toEqual([sourceId]);
    const revokeSource = await inject({
      method: "DELETE",
      url: `${url}/sources/${sourceId}`,
    });
    expect(revokeSource.statusCode).toBe(204);
    expect(await resolveSourceIdsForUser(db, "oid-member")).toEqual([]);

    const sources = await inject({
      method: "GET",
      url: `${url}/sources?includeRevoked=true`,
    });
    expect(sources.json()).toMatchObject({
      sources: [{ sourceId, grantedBy: "ops", revokedBy: "ops" }],
    });

    // Nothing was hard-deleted.
    const rows = await db.execute<{ n: string }>(sql`
      SELECT (SELECT count(*) FROM access_group_members)
           + (SELECT count(*) FROM access_group_sources) AS n
    `);
    expect(Number(rows.rows[0]!.n)).toBe(2);
  });

  it("returns 404 for an unknown group or source", async () => {
    const groupId = await createGroup("Legal");
    const unknownGroup = await inject({
      method: "POST",
      url: `${BASE}/no-such-group/members`,
      payload: { userId: "oid-x" },
    });
    expect(unknownGroup.statusCode).toBe(404);
    const unknownSource = await inject({
      method: "POST",
      url: `${BASE}/${groupId}/sources`,
      payload: { sourceId: "00000000-0000-4000-8000-000000000000" },
    });
    expect(unknownSource.statusCode).toBe(404);
    expect(
      (await inject({ method: "GET", url: `${BASE}/no-such-group` }))
        .statusCode,
    ).toBe(404);
  });

  it("refuses every route to a scoped principal and to a web scope token, before validation", async () => {
    const groupId = await createGroup("Ops");
    const webToken = await signInternalScopeToken(
      { sub: "oid-web-user", allowedSourceIds: [sourceId] },
      TEST_INTERNAL_SCOPE_SECRET,
    );
    const calls = [
      { method: "GET", url: BASE },
      // An invalid body still gets 403, never a 400 describing the rules.
      { method: "POST", url: BASE, payload: { nope: true } },
      { method: "GET", url: `${BASE}/${groupId}` },
      { method: "GET", url: `${BASE}/${groupId}/members` },
      {
        method: "POST",
        url: `${BASE}/${groupId}/members`,
        payload: { userId: "me" },
      },
      { method: "DELETE", url: `${BASE}/${groupId}/members/someone` },
      { method: "GET", url: `${BASE}/${groupId}/sources` },
      {
        method: "POST",
        url: `${BASE}/${groupId}/sources`,
        payload: { sourceId },
      },
      { method: "DELETE", url: `${BASE}/${groupId}/sources/${sourceId}` },
    ] as const;
    for (const token of [SCOPED, webToken]) {
      for (const call of calls) {
        const res = await inject({
          ...call,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.statusCode, `${call.method} ${call.url}`).toBe(403);
      }
    }
    // No write got through.
    expect(await resolveSourceIdsForUser(db, "me")).toEqual([]);
  });

  it("rejects an unauthenticated call", async () => {
    const res = await inject({
      method: "GET",
      url: BASE,
      headers: { authorization: "" },
    });
    expect(res.statusCode).toBe(401);
  });
});
