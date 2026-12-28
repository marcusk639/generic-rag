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
  type ScopeResolverDeps,
} from "./authz.js";

const OID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const G1 = "11111111-1111-4111-8111-111111111111";
const TENANT = "72f988bf-86f1-41af-91ab-2d7cd011db47";
const SHAREPOINT = "src-sharepoint";
const DRIVE = "src-drive";
const PAYROLL = "src-payroll";

const member: CallerDirectoryFacts = {
  groupIds: [G1],
  tenantMember: false,
  tenantId: TENANT,
  resolvedAt: 5_000,
};

function resolverOf(facts: CallerDirectoryFacts): GroupResolver & {
  resolve: ReturnType<typeof vi.fn>;
} {
  return { resolve: vi.fn(async () => facts) };
}

const kb = (entries: Record<string, string[]>) =>
  new Map(Object.entries(entries));

/** An agent calling on behalf of a signed-in user (OIDC OBO token). */
function onBehalfOf(
  extra: Partial<Extract<Principal, { kind: "scoped" }>> = {},
): Principal {
  return {
    kind: "scoped",
    allowedSourceIds: [],
    subject: OID,
    directoryGrants: true,
    consumerId: "hr-agent",
    ...extra,
  };
}

describe("knowledge base: a consumer is bound to a set of sources", () => {
  it("narrows a scoped caller to the sources the consumer's knowledge base holds", async () => {
    const scope = await resolveAuthorizationScope(
      {
        kind: "scoped",
        allowedSourceIds: [SHAREPOINT, PAYROLL, DRIVE],
        consumerId: "hr-agent",
      },
      { knowledgeBases: kb({ "hr-agent": [DRIVE, SHAREPOINT] }) },
    );
    expect(scope).toEqual({
      enforcedSourceIds: [SHAREPOINT, DRIVE],
      aclPrincipals: [],
    });
  });

  it("never widens: a knowledge-base source the caller lacks stays out", async () => {
    const scope = await resolveAuthorizationScope(
      { kind: "scoped", allowedSourceIds: [DRIVE], consumerId: "hr-agent" },
      { knowledgeBases: kb({ "hr-agent": [DRIVE, SHAREPOINT] }) },
    );
    expect(scope.enforcedSourceIds).toEqual([DRIVE]);
  });

  it("narrows an admin to the knowledge base, seeing only source-mode documents", async () => {
    const groupResolver = resolverOf(member);
    const scope = await resolveAuthorizationScope(
      { kind: "admin", consumerId: "hr-agent" },
      {
        groupResolver,
        knowledgeBases: kb({ "hr-agent": [SHAREPOINT, DRIVE] }),
      },
    );
    expect(scope).toEqual({
      enforcedSourceIds: [SHAREPOINT, DRIVE],
      aclPrincipals: [],
    });
    expect(groupResolver.resolve).not.toHaveBeenCalled();
  });

  it("an empty knowledge base reads nothing", async () => {
    const scope = await resolveAuthorizationScope(
      { kind: "admin", consumerId: "hr-agent" },
      { knowledgeBases: kb({ "hr-agent": [] }) },
    );
    expect(scope).toEqual({ enforcedSourceIds: [], aclPrincipals: [] });
  });

  it("a consumer without a knowledge base, or no consumer, is not narrowed", async () => {
    const deps = { knowledgeBases: kb({ "hr-agent": [DRIVE] }) };
    await expect(
      resolveAuthorizationScope({ kind: "admin", consumerId: "web" }, deps),
    ).resolves.toEqual(ADMIN_SCOPE);
    await expect(
      resolveAuthorizationScope(
        { kind: "scoped", allowedSourceIds: [PAYROLL] },
        deps,
      ),
    ).resolves.toEqual({ enforcedSourceIds: [PAYROLL], aclPrincipals: [] });
  });

  it("two agents for one user get disjoint scopes", async () => {
    const accessGrants = vi.fn(async () => [SHAREPOINT, DRIVE, PAYROLL]);
    const deps: ScopeResolverDeps = {
      accessGrants,
      knowledgeBases: kb({
        "hr-agent": [SHAREPOINT, DRIVE],
        "payroll-agent": [PAYROLL],
      }),
    };
    const [hr, payroll] = await Promise.all([
      resolveAuthorizationScope(onBehalfOf(), deps),
      resolveAuthorizationScope(
        onBehalfOf({ consumerId: "payroll-agent" }),
        deps,
      ),
    ]);
    expect(hr.enforcedSourceIds).toEqual([SHAREPOINT, DRIVE]);
    expect(payroll.enforcedSourceIds).toEqual([PAYROLL]);
  });
});

describe("on behalf of a user: the user's own grants apply", () => {
  it("adds the user's access-group and direct grants to the token's claims", async () => {
    const accessGrants = vi.fn(async () => [DRIVE, SHAREPOINT]);
    const scope = await resolveAuthorizationScope(
      onBehalfOf({ allowedSourceIds: [SHAREPOINT], consumerId: "intranet" }),
      { accessGrants },
    );
    expect(accessGrants).toHaveBeenCalledWith(OID);
    expect(scope.enforcedSourceIds).toEqual([SHAREPOINT, DRIVE]);
  });

  it("resolves the user's groups for per-document ACLs, aging from the earlier read", async () => {
    const groupResolver = resolverOf(member);
    const r = await resolveAuthorizationScopeWithAge(onBehalfOf(), {
      groupResolver,
      accessGrants: async () => [SHAREPOINT],
      knowledgeBases: kb({ "hr-agent": [SHAREPOINT, DRIVE] }),
      now: () => 9_000,
    });
    expect(r.scope).toEqual({
      enforcedSourceIds: [SHAREPOINT],
      aclPrincipals: [`user:${OID}`, `group:${G1}`],
    });
    expect(r.resolvedAt).toBe(5_000);
  });

  it("ages a session from the grant read when no directory was read", async () => {
    const r = await resolveAuthorizationScopeWithAge(onBehalfOf(), {
      accessGrants: async () => [DRIVE],
      now: () => 9_000,
    });
    expect(r).toEqual({
      scope: { enforcedSourceIds: [DRIVE], aclPrincipals: [] },
      resolvedAt: 9_000,
    });
  });

  it("does not read the directory when the knowledge base leaves nothing", async () => {
    const groupResolver = resolverOf(member);
    const scope = await resolveAuthorizationScope(onBehalfOf(), {
      groupResolver,
      accessGrants: async () => [PAYROLL],
      knowledgeBases: kb({ "hr-agent": [SHAREPOINT] }),
    });
    expect(scope).toEqual({ enforcedSourceIds: [], aclPrincipals: [] });
    expect(groupResolver.resolve).not.toHaveBeenCalled();
  });

  it("reads no grants for a caller not flagged by the OIDC provider", async () => {
    const accessGrants = vi.fn(async () => [PAYROLL]);
    const scope = await resolveAuthorizationScope(
      { kind: "scoped", allowedSourceIds: [DRIVE], subject: OID },
      { accessGrants },
    );
    expect(accessGrants).not.toHaveBeenCalled();
    expect(scope.enforcedSourceIds).toEqual([DRIVE]);
  });

  it("reads no grants for a shared (channel) scope", async () => {
    const accessGrants = vi.fn(async () => [PAYROLL]);
    await resolveAuthorizationScope(onBehalfOf({ sharedScope: true }), {
      accessGrants,
    });
    expect(accessGrants).not.toHaveBeenCalled();
  });

  it("without the grant lookup configured, keeps the token's claims only", async () => {
    const scope = await resolveAuthorizationScope(
      onBehalfOf({ allowedSourceIds: [DRIVE], consumerId: undefined }),
      {},
    );
    expect(scope.enforcedSourceIds).toEqual([DRIVE]);
  });

  it("reads no grants for a client not mapped to a consumer, so an unmapped agent cannot escape its knowledge base", async () => {
    const accessGrants = vi.fn(async () => [PAYROLL]);
    const scope = await resolveAuthorizationScope(
      onBehalfOf({ allowedSourceIds: [DRIVE], consumerId: undefined }),
      { accessGrants, knowledgeBases: kb({ "hr-agent": [DRIVE] }) },
    );
    expect(accessGrants).not.toHaveBeenCalled();
    expect(scope.enforcedSourceIds).toEqual([DRIVE]);
  });

  it("reads grants only for a directory object id, keyed in lower case", async () => {
    const accessGrants = vi.fn(async () => [SHAREPOINT]);
    await resolveAuthorizationScope(onBehalfOf({ subject: "not-a-guid" }), {
      accessGrants,
    });
    expect(accessGrants).not.toHaveBeenCalled();
    await resolveAuthorizationScope(
      onBehalfOf({ subject: OID.toUpperCase() }),
      { accessGrants },
    );
    expect(accessGrants).toHaveBeenCalledWith(OID);
  });

  it("a failed grant lookup fails the request rather than guess", async () => {
    const boom = new Error("db down");
    const err = await resolveAuthorizationScope(onBehalfOf(), {
      accessGrants: async () => {
        throw boom;
      },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GroupResolutionError);
    expect((err as Error).cause).toBe(boom);
  });
});
