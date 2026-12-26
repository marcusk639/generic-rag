import { describe, expect, it, vi } from "vitest";
import {
  ADMIN_SCOPE,
  GroupResolutionError,
  type CallerDirectoryFacts,
  type GroupResolver,
  type Principal,
} from "@rag/core";
import {
  resolveAuthorizationScope,
  resolveAuthorizationScopeWithAge,
} from "./authz.js";

const TENANT = "72f988bf-86f1-41af-91ab-2d7cd011db47";
const OID = "0F8FAD5B-D9CB-469F-A165-70867728950E";
const G1 = "11111111-1111-4111-8111-111111111111";
const G2 = "22222222-2222-4222-8222-222222222222";
const SRC = "src-a";

function resolverOf(facts: CallerDirectoryFacts): GroupResolver & {
  resolve: ReturnType<typeof vi.fn>;
} {
  return { resolve: vi.fn(async () => facts) };
}

const member: CallerDirectoryFacts = {
  groupIds: [G1, G2],
  tenantMember: true,
  tenantId: TENANT,
  resolvedAt: 1_000_000,
};

function scoped(extra: Partial<Extract<Principal, { kind: "scoped" }>> = {}) {
  return {
    kind: "scoped",
    allowedSourceIds: [SRC],
    ...extra,
  } as Principal;
}

describe("resolveAuthorizationScope", () => {
  it("admin gives ADMIN_SCOPE without reading the directory", async () => {
    const groupResolver = resolverOf(member);
    await expect(
      resolveAuthorizationScope({ kind: "admin" }, { groupResolver }),
    ).resolves.toEqual(ADMIN_SCOPE);
    expect(groupResolver.resolve).not.toHaveBeenCalled();
  });

  it("a member gets user, every group and the tenant principal", async () => {
    const groupResolver = resolverOf(member);
    const scope = await resolveAuthorizationScope(scoped({ subject: OID }), {
      groupResolver,
    });
    expect(scope).toEqual({
      enforcedSourceIds: [SRC],
      aclPrincipals: [
        `user:${OID.toLowerCase()}`,
        `group:${G1}`,
        `group:${G2}`,
        `tenant:${TENANT}`,
      ],
    });
    expect(groupResolver.resolve).toHaveBeenCalledWith(OID);
  });

  it("guest users get no tenant principal", async () => {
    const groupResolver = resolverOf({ ...member, tenantMember: false });
    const scope = await resolveAuthorizationScope(scoped({ subject: OID }), {
      groupResolver,
    });
    expect(scope.aclPrincipals).toEqual([
      `user:${OID.toLowerCase()}`,
      `group:${G1}`,
      `group:${G2}`,
    ]);
    expect(scope.aclPrincipals!.some((p) => p.startsWith("tenant:"))).toBe(
      false,
    );
  });

  it("a scoped principal without subject gets source-mode documents only", async () => {
    const groupResolver = resolverOf(member);
    await expect(
      resolveAuthorizationScope(scoped(), { groupResolver }),
    ).resolves.toEqual({ enforcedSourceIds: [SRC], aclPrincipals: [] });
    expect(groupResolver.resolve).not.toHaveBeenCalled();
  });

  it("a shared scope never gets document-level principals", async () => {
    const groupResolver = resolverOf(member);
    await expect(
      resolveAuthorizationScope(scoped({ subject: OID, sharedScope: true }), {
        groupResolver,
      }),
    ).resolves.toEqual({ enforcedSourceIds: [SRC], aclPrincipals: [] });
    expect(groupResolver.resolve).not.toHaveBeenCalled();
  });

  it("without a group resolver (ACL_ENFORCEMENT off) a subject gets no principals", async () => {
    await expect(
      resolveAuthorizationScope(scoped({ subject: OID }), {}),
    ).resolves.toEqual({ enforcedSourceIds: [SRC], aclPrincipals: [] });
  });

  it("a non-GUID subject fails closed to source-mode documents only", async () => {
    const groupResolver = resolverOf(member);
    await expect(
      resolveAuthorizationScope(scoped({ subject: "alice@contoso.com" }), {
        groupResolver,
      }),
    ).resolves.toEqual({ enforcedSourceIds: [SRC], aclPrincipals: [] });
    expect(groupResolver.resolve).not.toHaveBeenCalled();
  });

  it("a principal that may read no source skips the directory", async () => {
    const groupResolver = resolverOf(member);
    await expect(
      resolveAuthorizationScope(
        scoped({ subject: OID, allowedSourceIds: [] }),
        { groupResolver },
      ),
    ).resolves.toEqual({ enforcedSourceIds: [], aclPrincipals: [] });
    expect(groupResolver.resolve).not.toHaveBeenCalled();
  });

  it("propagates GroupResolutionError (never a guessed principal set)", async () => {
    const err = new GroupResolutionError("graph returned HTTP 503");
    const groupResolver: GroupResolver = {
      resolve: vi.fn(async () => {
        throw err;
      }),
    };
    await expect(
      resolveAuthorizationScope(scoped({ subject: OID }), { groupResolver }),
    ).rejects.toBe(err);
  });

  it("turns any other resolver failure into GroupResolutionError", async () => {
    const groupResolver: GroupResolver = {
      resolve: vi.fn(async () => {
        throw new TypeError("bug");
      }),
    };
    await expect(
      resolveAuthorizationScope(scoped({ subject: OID }), { groupResolver }),
    ).rejects.toBeInstanceOf(GroupResolutionError);
  });

  it("refuses a resolver answer with a malformed group id", async () => {
    const groupResolver = resolverOf({ ...member, groupIds: ["Sales Team"] });
    await expect(
      resolveAuthorizationScope(scoped({ subject: OID }), { groupResolver }),
    ).rejects.toBeInstanceOf(GroupResolutionError);
  });

  it("deduplicates repeated group ids", async () => {
    const groupResolver = resolverOf({
      ...member,
      groupIds: [G1, G1.toUpperCase()],
      tenantMember: false,
    });
    const scope = await resolveAuthorizationScope(scoped({ subject: OID }), {
      groupResolver,
    });
    expect(scope.aclPrincipals).toEqual([
      `user:${OID.toLowerCase()}`,
      `group:${G1}`,
    ]);
  });
});

// Final review #4: an MCP session ages from when the directory was read.
describe("resolveAuthorizationScopeWithAge", () => {
  it("reports the resolver's resolvedAt with directory principals", async () => {
    const result = await resolveAuthorizationScopeWithAge(
      scoped({ subject: OID }),
      { groupResolver: resolverOf(member) },
    );
    expect(result.resolvedAt).toBe(1_000_000);
    expect(result.scope.aclPrincipals).toContain(`group:${G1}`);
  });

  it("reports null when the directory was not read", async () => {
    const cases: Array<[Principal, { groupResolver?: GroupResolver }]> = [
      [{ kind: "admin" } as Principal, { groupResolver: resolverOf(member) }],
      [scoped({ subject: OID }), {}],
      [scoped(), { groupResolver: resolverOf(member) }],
    ];
    for (const [principal, deps] of cases) {
      const result = await resolveAuthorizationScopeWithAge(principal, deps);
      expect(result.resolvedAt).toBeNull();
    }
  });
});
