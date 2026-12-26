import { describe, expect, it, vi } from "vitest";
import { ConnectorAuthError, ConnectorTransientError } from "@rag/core";
import type { GraphReader } from "./client.js";
import {
  PERMISSIONS_TIMEOUT_MS,
  parsePermissions,
  readItemAcl,
} from "./permissions.js";
import type { SiteGroupExpander } from "./site-groups.js";

// Hand-written fixtures in the shape Graph v1.0 documents for
// GET /drives/{d}/items/{i}/permissions. B0's live probe has NOT run, so none
// of this is captured tenant data; the mapping it pins is the provisional
// D-39 reading, pending B0 Q1 and Q3.
const TENANT = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const GROUP = "33333333-3333-4333-8333-333333333333";
const LINK_USER = "55555555-5555-4555-8555-555555555555";
const SITE = "https://contoso.sharepoint.com/sites/finance";
const NOW = new Date("2026-12-23T00:00:00Z");

const userGrant = {
  id: "p1",
  roles: ["read"],
  grantedToV2: {
    user: { id: USER.toUpperCase(), displayName: "<name 1>" },
    siteUser: {
      id: "7",
      loginName: "i:0#.f|membership|user1@example.invalid",
    },
  },
};
const groupGrant = {
  id: "p2",
  roles: ["write"],
  grantedToV2: { group: { id: GROUP, displayName: "<name 2>" } },
};
const siteGroupGrant = (id: string) => ({
  id: `sg${id}`,
  roles: ["read"],
  inheritedFrom: { driveId: "d" },
  grantedToV2: { siteGroup: { id, displayName: "Members", loginName: "M" } },
});
const link = (scope: string, extra: Record<string, unknown> = {}) => ({
  id: `link-${scope}`,
  roles: ["read"],
  link: { scope, type: "view", webUrl: "https://example.invalid/<url 1>" },
  ...extra,
});

describe("parsePermissions", () => {
  it("maps grantedToV2.user to user:<oid> and grantedToV2.group to group:<oid>", () => {
    expect(
      parsePermissions({ value: [userGrant, groupGrant] }, TENANT, NOW),
    ).toEqual({
      principals: [`group:${GROUP}`, `user:${USER}`],
      siteGroupIds: [],
    });
  });

  it("ignores sharing links with scope anonymous and organization", () => {
    const redeemed = {
      grantedToIdentitiesV2: [{ user: { id: LINK_USER } }],
    };
    expect(
      parsePermissions(
        {
          value: [
            link("anonymous", redeemed),
            link("organization", redeemed),
            groupGrant,
          ],
        },
        TENANT,
        NOW,
      ),
    ).toEqual({ principals: [`group:${GROUP}`], siteGroupIds: [] });
  });

  it("maps link scope users via grantedToIdentitiesV2", () => {
    expect(
      parsePermissions(
        {
          value: [
            link("users", {
              grantedToIdentitiesV2: [
                { user: { id: LINK_USER } },
                { group: { id: GROUP } },
              ],
            }),
          ],
        },
        TENANT,
        NOW,
      ),
    ).toEqual({
      principals: [`group:${GROUP}`, `user:${LINK_USER}`],
      siteGroupIds: [],
    });
  });

  it("collects siteGroup grants for expansion", () => {
    expect(
      parsePermissions(
        {
          value: [
            siteGroupGrant("3"),
            siteGroupGrant("5"),
            siteGroupGrant("3"),
          ],
        },
        TENANT,
        NOW,
      ),
    ).toEqual({ principals: [], siteGroupIds: [3, 5] });
  });

  it("maps our tenant's everyone-except-external siteUser grant to tenant:", () => {
    const everyone = {
      id: "p9",
      roles: ["read"],
      grantedToV2: {
        siteUser: {
          id: "12",
          loginName: `c:0-.f|rolemanager|spo-grid-all-users/${TENANT}`,
        },
      },
    };
    expect(parsePermissions({ value: [everyone] }, TENANT, NOW)).toEqual({
      principals: [`tenant:${TENANT}`],
      siteGroupIds: [],
    });
  });

  it("skips expired grants and app grants, never widening", () => {
    expect(
      parsePermissions(
        {
          value: [
            { ...groupGrant, expirationDateTime: "2026-01-01T00:00:00Z" },
            {
              id: "a",
              roles: ["write"],
              grantedToV2: { application: { id: "x" } },
            },
            { ...userGrant, expirationDateTime: "2027-01-01T00:00:00Z" },
          ],
        },
        TENANT,
        NOW,
      ),
    ).toEqual({ principals: [`user:${USER}`], siteGroupIds: [] });
  });

  it.each([
    ["a non-object body", "nope"],
    ["a body without value", {}],
    ["a non-array value", { value: {} }],
    ["a non-object permission", { value: ["x"] }],
    [
      "a user grant without an object id",
      { value: [{ id: "x", grantedToV2: { user: { email: "a@b.example" } } }] },
    ],
    [
      "a siteUser user claim (UPN only)",
      {
        value: [
          {
            id: "x",
            grantedToV2: {
              siteUser: { loginName: "i:0#.f|membership|a@b.example" },
            },
          },
        ],
      },
    ],
    ["a grant with no grantee", { value: [{ id: "x", roles: ["read"] }] }],
    ["an unknown link scope", { value: [link("future")] }],
    ["a users link without identities", { value: [link("users")] }],
    ["a non-numeric site group id", { value: [siteGroupGrant("abc")] }],
    [
      "an unparseable expiry",
      { value: [{ ...groupGrant, expirationDateTime: "soon" }] },
    ],
  ])("%s is null (fails closed)", (_label, body) => {
    expect(parsePermissions(body, TENANT, NOW)).toBeNull();
  });
});

/** Graph reader fake: url → body (or thrown error); getBytes must never run. */
function fakeGraph(route: (url: string) => unknown) {
  const calls: { url: string; opts: unknown }[] = [];
  const graph: GraphReader = {
    async getJson<T>(url: string, opts?: unknown): Promise<T> {
      calls.push({ url, opts });
      const r = route(url);
      if (r instanceof Error) throw r;
      return r as T;
    },
    getBytes: vi.fn(async () => {
      throw new Error("content must not be downloaded");
    }),
    postAction: vi.fn(async () => {
      throw new Error("no actions");
    }),
  };
  return { graph, calls };
}

const expander = (
  groups: Record<number, string[] | null>,
): SiteGroupExpander & { calls: [string, number][] } => {
  const calls: [string, number][] = [];
  return {
    calls,
    async expand(siteWebUrl, groupId) {
      calls.push([siteWebUrl, groupId]);
      return groups[groupId] ?? null;
    },
  };
};

const opts = (log?: { warn: (...a: unknown[]) => void }) => ({
  tenantId: TENANT,
  siteWebUrl: async () => SITE,
  ...(log ? { log } : {}),
});

describe("readItemAcl", () => {
  it("reads the permissions with a 30 s timeout and resolves the principals", async () => {
    const { graph, calls } = fakeGraph(() => ({
      value: [userGrant, groupGrant],
    }));
    const reading = await readItemAcl(
      graph,
      expander({}),
      "d!1",
      "i/2",
      opts(),
    );
    expect(reading).toEqual({
      kind: "resolved",
      principals: [`group:${GROUP}`, `user:${USER}`],
    });
    expect(calls[0]!.url).toBe("/drives/d!1/items/i%2F2/permissions");
    expect(calls[0]!.opts).toEqual({ timeoutMs: PERMISSIONS_TIMEOUT_MS });
    expect(PERMISSIONS_TIMEOUT_MS).toBe(30_000);
    expect(graph.getBytes).not.toHaveBeenCalled();
  });

  it("follows @odata.nextLink across pages", async () => {
    const { graph, calls } = fakeGraph((url) =>
      url.startsWith("https://")
        ? { value: [groupGrant] }
        : {
            value: [userGrant],
            "@odata.nextLink": "https://graph.microsoft.com/v1.0/next",
          },
    );
    expect(await readItemAcl(graph, expander({}), "d", "i", opts())).toEqual({
      kind: "resolved",
      principals: [`group:${GROUP}`, `user:${USER}`],
    });
    expect(calls).toHaveLength(2);
  });

  it("expands a siteGroup grant through the expander", async () => {
    const { graph } = fakeGraph(() => ({
      value: [siteGroupGrant("4"), userGrant],
    }));
    const sg = expander({ 4: [`group:${GROUP}`, `tenant:${TENANT}`] });
    expect(await readItemAcl(graph, sg, "d", "i", opts())).toEqual({
      kind: "resolved",
      principals: [`group:${GROUP}`, `tenant:${TENANT}`, `user:${USER}`],
    });
    expect(sg.calls).toEqual([[SITE, 4]]);
  });

  it("unresolvable siteGroup makes the whole reading unreadable", async () => {
    const { graph } = fakeGraph(() => ({
      value: [siteGroupGrant("4"), siteGroupGrant("6"), userGrant],
    }));
    const warn = vi.fn();
    const reading = await readItemAcl(
      graph,
      expander({ 4: [`group:${GROUP}`], 6: null }),
      "d",
      "i",
      opts({ warn }),
    );
    expect(reading).toEqual({
      kind: "unreadable",
      reason: "siteGroupUnresolvable",
    });
    // Ids only: never the principals, the site URL or document content.
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("sharepoint.acl_unreadable");
    expect(logged).not.toContain(USER);
    expect(logged).not.toContain(SITE);
  });

  it("a site URL that cannot be read makes a site-group reading unreadable", async () => {
    const { graph } = fakeGraph(() => ({ value: [siteGroupGrant("4")] }));
    expect(
      await readItemAcl(graph, expander({ 4: [] }), "d", "i", {
        tenantId: TENANT,
        siteWebUrl: async () => null,
      }),
    ).toEqual({ kind: "unreadable", reason: "siteUrlUnavailable" });
  });

  it("does not read the site URL when no site group is granted", async () => {
    const { graph } = fakeGraph(() => ({ value: [userGrant] }));
    const siteWebUrl = vi.fn(async () => SITE);
    await readItemAcl(graph, expander({}), "d", "i", {
      tenantId: TENANT,
      siteWebUrl,
    });
    expect(siteWebUrl).not.toHaveBeenCalled();
  });

  it("HTTP 403 on permissions is unreadable, never resolved-empty", async () => {
    const err = new ConnectorAuthError("graph GET: auth failed (HTTP 403)", {
      status: 403,
    });
    const { graph } = fakeGraph(() => err);
    expect(await readItemAcl(graph, expander({}), "d", "i", opts())).toEqual({
      kind: "unreadable",
      reason: "http403",
    });
  });

  it("throttling that outlasts the retries is unreadable", async () => {
    const err = new ConnectorTransientError("transient HTTP 429", {
      status: 429,
    });
    const { graph } = fakeGraph(() => err);
    expect(await readItemAcl(graph, expander({}), "d", "i", opts())).toEqual({
      kind: "unreadable",
      reason: "http429",
    });
  });

  it("timeout is unreadable", async () => {
    const { graph } = fakeGraph(
      () =>
        new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        ),
    );
    expect(await readItemAcl(graph, expander({}), "d", "i", opts())).toEqual({
      kind: "unreadable",
      reason: "timeout",
    });
  });

  it("a malformed body is unreadable", async () => {
    const { graph } = fakeGraph(() => ({ value: "x" }));
    expect(await readItemAcl(graph, expander({}), "d", "i", opts())).toEqual({
      kind: "unreadable",
      reason: "malformedPermissions",
    });
  });

  it("a malformed nextLink is unreadable", async () => {
    const { graph } = fakeGraph(() => ({ value: [], "@odata.nextLink": 5 }));
    expect(await readItemAcl(graph, expander({}), "d", "i", opts())).toEqual({
      kind: "unreadable",
      reason: "malformedPermissions",
    });
  });

  it("a non-GUID tenant is unreadable without calling Graph", async () => {
    const { graph, calls } = fakeGraph(() => ({ value: [userGrant] }));
    expect(
      await readItemAcl(graph, expander({}), "d", "i", {
        tenantId: "contoso.onmicrosoft.com",
        siteWebUrl: async () => SITE,
      }),
    ).toEqual({ kind: "unreadable", reason: "tenantNotConfigured" });
    expect(calls).toHaveLength(0);
  });

  it("an expander that returns a malformed principal is unreadable and logged", async () => {
    const { graph } = fakeGraph(() => ({ value: [siteGroupGrant("4")] }));
    const warn = vi.fn();
    expect(
      await readItemAcl(
        graph,
        expander({ 4: ["user:ALICE"] }),
        "d",
        "i",
        opts({ warn }),
      ),
    ).toEqual({ kind: "unreadable", reason: "malformedPrincipal" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("ALICE");
  });

  it("an item whose only grants are ignored links resolves to zero principals", async () => {
    const { graph } = fakeGraph(() => ({ value: [link("organization")] }));
    expect(await readItemAcl(graph, expander({}), "d", "i", opts())).toEqual({
      kind: "resolved",
      principals: [],
    });
  });
});
