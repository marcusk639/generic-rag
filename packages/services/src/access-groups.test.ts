import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_SCOPE,
  DENY_ALL_SCOPE,
  type AuthorizationScope,
} from "@rag/core";
import type { ServiceDeps } from "./deps.js";

/**
 * Access-group administration. Authorization is decided here, not in a route:
 * only an admin (unrestricted) scope may read or write groups. A scoped or
 * deny-all caller is refused BEFORE any database call, so a refusal cannot be
 * used to probe which groups, members or sources exist.
 */

const db = vi.hoisted(() => ({
  listAccessGroups: vi.fn(),
  createAccessGroup: vi.fn(),
  getAccessGroup: vi.fn(),
  listGroupMembers: vi.fn(),
  grantGroupMembership: vi.fn(),
  revokeGroupMembership: vi.fn(),
  listGroupSources: vi.fn(),
  grantGroupSource: vi.fn(),
  revokeGroupSource: vi.fn(),
  getSource: vi.fn(),
}));

vi.mock("@rag/db", () => db);

const svc = await import("./access-groups.js");
const { AccessGroupForbiddenError } = await import("./errors.js");

const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
const deps = { db: {}, logger } as unknown as ServiceDeps;
const SCOPED: AuthorizationScope = {
  enforcedSourceIds: ["s1"],
  aclPrincipals: [],
};
const GROUP = { id: "g1", name: "Finance" };
const ACTOR = "ops-admin";

beforeEach(() => {
  for (const fn of Object.values(db)) fn.mockReset();
  db.getAccessGroup.mockResolvedValue(GROUP);
  db.getSource.mockResolvedValue({ id: "s1" });
});

const everyOperation: [
  string,
  (scope: AuthorizationScope) => Promise<unknown>,
][] = [
  ["listAccessGroups", (s) => svc.listAccessGroups(deps, s)],
  [
    "createAccessGroup",
    (s) => svc.createAccessGroup(deps, s, { name: "x", actor: ACTOR }),
  ],
  ["getAccessGroup", (s) => svc.getAccessGroup(deps, s, "g1")],
  [
    "listAccessGroupMembers",
    (s) => svc.listAccessGroupMembers(deps, s, "g1", { includeRevoked: false }),
  ],
  [
    "addAccessGroupMember",
    (s) =>
      svc.addAccessGroupMember(deps, s, {
        groupId: "g1",
        userId: "u1",
        actor: ACTOR,
      }),
  ],
  [
    "removeAccessGroupMember",
    (s) =>
      svc.removeAccessGroupMember(deps, s, {
        groupId: "g1",
        userId: "u1",
        actor: ACTOR,
      }),
  ],
  [
    "listAccessGroupSources",
    (s) => svc.listAccessGroupSources(deps, s, "g1", { includeRevoked: true }),
  ],
  [
    "grantAccessGroupSource",
    (s) =>
      svc.grantAccessGroupSource(deps, s, {
        groupId: "g1",
        sourceId: "s1",
        actor: ACTOR,
      }),
  ],
  [
    "revokeAccessGroupSource",
    (s) =>
      svc.revokeAccessGroupSource(deps, s, {
        groupId: "g1",
        sourceId: "s1",
        actor: ACTOR,
      }),
  ],
];

describe("access-group services: admin only", () => {
  for (const [name, run] of everyOperation) {
    for (const [label, scope] of [
      ["scoped", SCOPED],
      ["deny-all", DENY_ALL_SCOPE],
    ] as const) {
      it(`${name} refuses a ${label} caller before touching the database`, async () => {
        await expect(run(scope)).rejects.toBeInstanceOf(
          AccessGroupForbiddenError,
        );
        for (const fn of Object.values(db)) expect(fn).not.toHaveBeenCalled();
      });
    }
  }

  it("the refusal carries the FORBIDDEN code the API maps to 403", () => {
    expect(new AccessGroupForbiddenError().code).toBe("FORBIDDEN");
  });
});

describe("access-group services: admin", () => {
  it("creates a group attributed to the actor", async () => {
    db.createAccessGroup.mockResolvedValue({ status: "ok", group: GROUP });
    const out = await svc.createAccessGroup(deps, ADMIN_SCOPE, {
      name: "Finance",
      description: "team",
      actor: ACTOR,
    });
    expect(out).toEqual({ status: "ok", group: GROUP });
    expect(db.createAccessGroup).toHaveBeenCalledWith(deps.db, {
      name: "Finance",
      description: "team",
      createdBy: ACTOR,
    });
  });

  it("reports a duplicate name as a conflict", async () => {
    db.createAccessGroup.mockResolvedValue({ status: "name_taken" });
    expect(
      await svc.createAccessGroup(deps, ADMIN_SCOPE, {
        name: "Finance",
        actor: ACTOR,
      }),
    ).toEqual({ status: "conflict" });
  });

  it("adds a member attributed to the actor", async () => {
    const member = { groupId: "g1", userId: "u1" };
    db.grantGroupMembership.mockResolvedValue(member);
    expect(
      await svc.addAccessGroupMember(deps, ADMIN_SCOPE, {
        groupId: "g1",
        userId: "u1",
        actor: ACTOR,
      }),
    ).toEqual({ status: "ok", value: member });
    expect(db.grantGroupMembership).toHaveBeenCalledWith(deps.db, {
      groupId: "g1",
      userId: "u1",
      grantedBy: ACTOR,
    });
  });

  it("returns not_found for an unknown group without writing", async () => {
    db.getAccessGroup.mockResolvedValue(null);
    expect(
      await svc.addAccessGroupMember(deps, ADMIN_SCOPE, {
        groupId: "nope",
        userId: "u1",
        actor: ACTOR,
      }),
    ).toEqual({ status: "not_found", what: "group" });
    expect(db.grantGroupMembership).not.toHaveBeenCalled();
    expect(
      await svc.listAccessGroupMembers(deps, ADMIN_SCOPE, "nope", {
        includeRevoked: false,
      }),
    ).toEqual({ status: "not_found", what: "group" });
  });

  it("removes a member softly, attributed to the actor; a second removal is not_found", async () => {
    db.revokeGroupMembership.mockResolvedValueOnce(true);
    expect(
      await svc.removeAccessGroupMember(deps, ADMIN_SCOPE, {
        groupId: "g1",
        userId: "u1",
        actor: ACTOR,
      }),
    ).toEqual({ status: "ok", value: null });
    expect(db.revokeGroupMembership).toHaveBeenCalledWith(deps.db, {
      groupId: "g1",
      userId: "u1",
      revokedBy: ACTOR,
    });
    db.revokeGroupMembership.mockResolvedValueOnce(false);
    expect(
      await svc.removeAccessGroupMember(deps, ADMIN_SCOPE, {
        groupId: "g1",
        userId: "u1",
        actor: ACTOR,
      }),
    ).toEqual({ status: "not_found", what: "membership" });
  });

  it("refuses to grant an unknown source", async () => {
    db.getSource.mockResolvedValue(null);
    expect(
      await svc.grantAccessGroupSource(deps, ADMIN_SCOPE, {
        groupId: "g1",
        sourceId: "s-missing",
        actor: ACTOR,
      }),
    ).toEqual({ status: "not_found", what: "source" });
    expect(db.grantGroupSource).not.toHaveBeenCalled();
  });

  it("grants and revokes a source attributed to the actor", async () => {
    const grant = { groupId: "g1", sourceId: "s1" };
    db.grantGroupSource.mockResolvedValue({ grant, created: true });
    expect(
      await svc.grantAccessGroupSource(deps, ADMIN_SCOPE, {
        groupId: "g1",
        sourceId: "s1",
        actor: ACTOR,
      }),
    ).toEqual({ status: "ok", value: { grant, created: true } });
    expect(db.grantGroupSource).toHaveBeenCalledWith(deps.db, {
      groupId: "g1",
      sourceId: "s1",
      grantedBy: ACTOR,
    });

    db.revokeGroupSource.mockResolvedValue(false);
    expect(
      await svc.revokeAccessGroupSource(deps, ADMIN_SCOPE, {
        groupId: "g1",
        sourceId: "s1",
        actor: ACTOR,
      }),
    ).toEqual({ status: "not_found", what: "grant" });
    expect(db.revokeGroupSource).toHaveBeenCalledWith(deps.db, {
      groupId: "g1",
      sourceId: "s1",
      revokedBy: ACTOR,
    });
  });
});
