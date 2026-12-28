import { describe, expect, it, vi } from "vitest";
import {
  DENY_ALL_SCOPE,
  GroupResolutionError,
  StaticTokenAuthProvider,
  parsePrincipalsConfig,
  type Principal,
} from "@rag/core";
import {
  DENY_ALL_SESSION,
  isSessionScopeStale,
  resolveMcpSession,
} from "./http.js";

/**
 * The MCP HTTP transport binds each session to the scope AND consumer of the
 * credential that initialized it. stdio has no principal and binds no
 * consumer (see main.ts).
 */
const provider = new StaticTokenAuthProvider(
  ["plain-admin"],
  parsePrincipalsConfig(
    JSON.stringify([
      { token: "web-tok", allowedSourceIds: ["s1"], consumerId: "web" },
      { token: "bare-tok", allowedSourceIds: ["s2"] },
    ]),
  ),
);

describe("resolveMcpSession", () => {
  it("binds the principal's scope and consumer", async () => {
    await expect(
      resolveMcpSession(provider, "Bearer web-tok"),
    ).resolves.toEqual({
      scope: { enforcedSourceIds: ["s1"], aclPrincipals: [] },
      consumerId: "web",
      principal: expect.objectContaining({
        kind: "scoped",
        allowedSourceIds: ["s1"],
      }),
    });
  });

  it("binds no consumer for a principal without one", async () => {
    await expect(
      resolveMcpSession(provider, "Bearer bare-tok"),
    ).resolves.toMatchObject({ consumerId: null });
    await expect(
      resolveMcpSession(provider, "Bearer plain-admin"),
    ).resolves.toEqual({
      scope: { enforcedSourceIds: null, aclPrincipals: null },
      consumerId: null,
      principal: expect.objectContaining({ kind: "admin" }),
    });
  });

  it("keeps the principal's subject, so its audit rows name the user", async () => {
    const principal: Principal = {
      kind: "scoped",
      allowedSourceIds: ["s1"],
      subject: "aad-oid-1",
    };
    const session = await resolveMcpSession(
      { authenticate: async () => principal },
      "Bearer a-jwt",
    );
    expect(session.principal).toBe(principal);
  });

  it("fails closed: deny-all scope and no consumer for a bad credential", async () => {
    for (const header of [undefined, "", "Bearer nope", "Basic web-tok"]) {
      await expect(resolveMcpSession(provider, header)).resolves.toBe(
        DENY_ALL_SESSION,
      );
    }
    expect(DENY_ALL_SESSION.scope).toEqual(DENY_ALL_SCOPE);
    expect(DENY_ALL_SESSION.principal).toBeNull();
  });
});

describe("resolveMcpSession — per-document ACL principals (D-39)", () => {
  const OID = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const GROUP = "33333333-3333-4333-8333-333333333333";
  const TENANT = "72f988bf-86f1-41af-91ab-2d7cd011db47";
  const subjectProvider = {
    authenticate: async (): Promise<Principal> => ({
      kind: "scoped",
      allowedSourceIds: ["s1"],
      subject: OID,
    }),
  };

  it("binds the caller's resolved user, group and tenant principals", async () => {
    const resolve = vi.fn(async () => ({
      groupIds: [GROUP],
      tenantMember: true,
      tenantId: TENANT,
      resolvedAt: 1_000,
    }));
    const session = await resolveMcpSession(subjectProvider, "Bearer jwt", {
      groupResolver: { resolve },
    });
    expect(session.scope).toEqual({
      enforcedSourceIds: ["s1"],
      aclPrincipals: [`user:${OID}`, `group:${GROUP}`, `tenant:${TENANT}`],
    });
    expect(resolve).toHaveBeenCalledWith(OID);
  });

  it("fails closed with GroupResolutionError when the directory is down", async () => {
    const groupResolver = {
      resolve: async () => {
        throw new GroupResolutionError("graph returned HTTP 503");
      },
    };
    await expect(
      resolveMcpSession(subjectProvider, "Bearer jwt", { groupResolver }),
    ).rejects.toBeInstanceOf(GroupResolutionError);
  });

  it("never reads the directory for a credential that does not authenticate", async () => {
    const resolve = vi.fn();
    await expect(
      resolveMcpSession(provider, "Bearer nope", {
        groupResolver: { resolve },
      }),
    ).resolves.toBe(DENY_ALL_SESSION);
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("isSessionScopeStale", () => {
  const withGroups = {
    enforcedSourceIds: ["s1"],
    aclPrincipals: ["user:0f8fad5b-d9cb-469f-a165-70867728950e"],
  };

  it("a session holding directory principals expires after the group cache window", () => {
    expect(isSessionScopeStale(withGroups, 0, 299_000, 300_000)).toBe(false);
    expect(isSessionScopeStale(withGroups, 0, 300_001, 300_000)).toBe(true);
  });

  it("a session that read nothing (no directory principals, no resolvedAt) never expires on this account", () => {
    const sourceOnly = { enforcedSourceIds: ["s1"], aclPrincipals: [] };
    expect(
      isSessionScopeStale(sourceOnly, undefined, 10_000_000, 300_000),
    ).toBe(false);
    expect(
      isSessionScopeStale(
        { enforcedSourceIds: null, aclPrincipals: null },
        undefined,
        10_000_000,
        300_000,
      ),
    ).toBe(false);
  });

  it("a session bound from a user's own grants ages out like a directory read, so a revoked grant stops applying", () => {
    const fromGrants = { enforcedSourceIds: ["s1"], aclPrincipals: [] };
    expect(isSessionScopeStale(fromGrants, 0, 299_999, 300_000)).toBe(false);
    expect(isSessionScopeStale(fromGrants, 0, 300_000, 300_000)).toBe(true);
  });

  it("is stale from exactly resolvedAt + the window, when the resolver's cache entry expires", () => {
    expect(isSessionScopeStale(withGroups, 0, 299_999, 300_000)).toBe(false);
    expect(isSessionScopeStale(withGroups, 0, 300_000, 300_000)).toBe(true);
  });

  it("fails closed: directory principals with no resolvedAt are stale", () => {
    expect(isSessionScopeStale(withGroups, undefined, 0, 300_000)).toBe(true);
  });

  // Final review #4: the session must not add its own window on top of the
  // cache entry's age (up to 2x ACL_GROUP_CACHE_SECONDS of a revoked group).
  it("a session initialized on a 90%-aged cache entry is stale at resolvedAt + cacheSeconds", async () => {
    const CACHE_MS = 300_000;
    const resolvedAt = 5_000_000;
    let clock = resolvedAt + 0.9 * CACHE_MS; // initialize happens now
    const OID = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const session = await resolveMcpSession(
      {
        authenticate: async (): Promise<Principal> => ({
          kind: "scoped",
          allowedSourceIds: ["s1"],
          subject: OID,
        }),
      },
      "Bearer jwt",
      {
        groupResolver: {
          // A cache hit: the facts were read 270 s ago.
          resolve: async () => ({
            groupIds: [],
            tenantMember: false,
            tenantId: "72f988bf-86f1-41af-91ab-2d7cd011db47",
            resolvedAt,
          }),
        },
      },
    );
    expect(session.scopeResolvedAt).toBe(resolvedAt);
    const stale = () =>
      isSessionScopeStale(
        session.scope,
        session.scopeResolvedAt,
        clock,
        CACHE_MS,
      );
    expect(stale()).toBe(false);
    clock = resolvedAt + CACHE_MS - 1;
    expect(stale()).toBe(false);
    clock = resolvedAt + CACHE_MS;
    expect(stale()).toBe(true);
  });

  it("is never stale when no window is configured", () => {
    expect(isSessionScopeStale(withGroups, 0, 10_000_000, undefined)).toBe(
      false,
    );
  });
});
