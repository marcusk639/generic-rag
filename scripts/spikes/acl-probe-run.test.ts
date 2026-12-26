import { describe, expect, it, vi } from "vitest";
import { graphEndpoints } from "@rag/core";
import {
  createGetOnlyHttp,
  parseArgs,
  ProbeUsageError,
  runProbe,
  type HttpResult,
  type ProbeHttp,
} from "./acl-probe-run.js";

const TENANT = "11111111-2222-4333-8444-555555555555";
const OID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const GROUP = "99999999-8888-4777-8666-555555555555";
const SITE =
  "contoso.sharepoint.com,1f1f1f1f-0000-4000-8000-000000000001,2e2e2e2e-0000-4000-8000-000000000002";
const G = "https://graph.microsoft.com/v1.0";
const WEB = "https://contoso.sharepoint.com/sites/acl-test";
const FAKE_TOKEN = "eyFAKE.TOKEN.VALUE";

describe("parseArgs", () => {
  it("requires --site", () => {
    expect(() => parseArgs([])).toThrow(ProbeUsageError);
  });

  it("collects repeated --item and --site-group flags", () => {
    const a = parseArgs([
      "--site",
      SITE,
      "--item",
      "A",
      "--item",
      "B",
      "--site-group",
      "3",
      "--site-group",
      "5",
      "--user",
      OID,
      "--raw",
    ]);
    expect(a).toMatchObject({
      site: SITE,
      items: ["A", "B"],
      siteGroups: [3, 5],
      user: OID,
      raw: true,
    });
  });

  it("rejects a non-GUID --user, a non-numeric --site-group and unknown flags", () => {
    expect(() => parseArgs(["--site", SITE, "--user", "alice"])).toThrow(
      /GUID/,
    );
    expect(() => parseArgs(["--site", SITE, "--site-group", "x"])).toThrow(
      /integer/,
    );
    expect(() => parseArgs(["--site", SITE, "--write"])).toThrow(/unknown/);
  });

  it("rejects a site id with path or query characters", () => {
    expect(() => parseArgs(["--site", "x/../../users"])).toThrow(/site/);
  });

  it("accepts --help without --site", () => {
    expect(parseArgs(["--help"]).help).toBe(true);
  });
});

describe("createGetOnlyHttp", () => {
  it("sends a GET with the bearer token to an allowed host", async () => {
    const fetch = vi.fn(
      async () => new Response(JSON.stringify({ ok: 1 }), { status: 200 }),
    );
    const http = createGetOnlyHttp({
      tokens: async () => FAKE_TOKEN,
      allowedHosts: ["graph.microsoft.com"],
      fetch,
    });
    const res = await http.get(`${G}/sites/x`, "scope");
    expect(res).toEqual({ status: 200, body: { ok: 1 } });
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${FAKE_TOKEN}`,
    );
  });

  it("refuses a host that is not allowed, before asking for a token", async () => {
    const tokens = vi.fn(async () => FAKE_TOKEN);
    const fetch = vi.fn();
    const http = createGetOnlyHttp({
      tokens,
      allowedHosts: ["graph.microsoft.com"],
      fetch,
    });
    const res = await http.get("https://evil.example/x", "scope");
    expect(res.status).toBe(0);
    expect(res.error).toMatch(/not allowed/);
    expect(tokens).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    http.allowHost("evil.example");
    fetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));
    expect((await http.get("https://evil.example/x", "scope")).status).toBe(
      200,
    );
  });

  it("reports a token failure by message only, never its cause", async () => {
    const err = Object.assign(
      new Error("microsoft graph: failed to acquire token"),
      {
        cause: new Error("secret=hunter2"),
      },
    );
    const http = createGetOnlyHttp({
      tokens: async () => {
        throw err;
      },
      allowedHosts: ["graph.microsoft.com"],
      fetch: vi.fn(),
    });
    const res = await http.get(`${G}/x`, "scope");
    expect(res).toEqual({
      status: 0,
      error: "token: microsoft graph: failed to acquire token",
    });
  });

  it("keeps the Graph error code and message of a non-2xx response", async () => {
    const http = createGetOnlyHttp({
      tokens: async () => FAKE_TOKEN,
      allowedHosts: ["graph.microsoft.com"],
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: { code: "accessDenied", message: "Access denied" },
          }),
          { status: 403 },
        ),
    });
    const res = await http.get(`${G}/x`, "scope");
    expect(res.status).toBe(403);
    expect(res.error).toBe("accessDenied: Access denied");
  });
});

/** A fake tenant: URL → response, recording every call. */
function fakeHttp(routes: Record<string, HttpResult>) {
  const calls: {
    url: string;
    scope: string;
    headers: Record<string, string>;
  }[] = [];
  const allowed: string[] = [];
  const http: ProbeHttp = {
    allowHost: (h) => void allowed.push(h),
    get: async (url, scope, headers = {}) => {
      calls.push({ url, scope, headers });
      return routes[url] ?? { status: 404, error: "itemNotFound: no route" };
    },
  };
  return { http, calls, allowed };
}

const ok = (body: unknown): HttpResult => ({ status: 200, body });

function tenantRoutes(): Record<string, HttpResult> {
  return {
    [`${G}/sites/${SITE}?$select=id,webUrl,displayName`]: ok({
      id: SITE,
      webUrl: WEB,
      displayName: "ACL test",
    }),
    [`${G}/sites/${SITE}/drive?$select=id,name`]: ok({ id: "b!drive" }),
    [`${G}/drives/b!drive/root/children?$select=id,name,webUrl&$top=20`]: ok({
      value: [
        { id: "I1", name: "a.docx" },
        { id: "I2", name: "b.docx" },
      ],
    }),
    [`${G}/drives/b!drive/items/I1/permissions`]: ok({
      value: [
        { id: "p1", roles: ["write"], grantedToV2: { user: { id: OID } } },
        {
          id: "p2",
          roles: ["read"],
          grantedToV2: { siteGroup: { id: "5", displayName: "Members" } },
        },
      ],
    }),
    [`${G}/drives/b!drive/items/I2/permissions`]: ok({
      value: [{ id: "p3", roles: ["read"], link: { scope: "organization" } }],
    }),
    [`${WEB}/_api/web/sitegroups?$select=Id,Title`]: ok({
      value: [{ Id: 5, Title: "Members" }],
    }),
    [`${WEB}/_api/web/sitegroups/getbyid(5)/users`]: ok({
      value: [
        {
          Id: 9,
          LoginName: "i:0#.f|membership|alice@contoso.com",
          PrincipalType: 1,
          UserId: { NameId: "1003bffd8a2b3c4d" },
        },
        {
          Id: 10,
          LoginName: `c:0o.c|federateddirectoryclaimprovider|${GROUP}`,
          PrincipalType: 4,
        },
        {
          Id: 11,
          LoginName: `c:0-.f|rolemanager|spo-grid-all-users/${TENANT}`,
          PrincipalType: 4,
        },
      ],
    }),
    [`${G}/users/alice%40contoso.com?$select=id`]: ok({ id: OID }),
    [`${G}/drives/b!drive/root/delta?token=latest`]: ok({
      value: [],
      "@odata.deltaLink": `${G}/drives/b!drive/root/delta?token=CURSOR1`,
    }),
    [`${G}/users/${OID}/transitiveMemberOf/microsoft.graph.group?$select=id&$top=999`]:
      ok({
        value: [{ id: GROUP }],
        "@odata.nextLink": `${G}/next-page`,
      }),
    [`${G}/next-page`]: ok({
      value: [{ id: "77777777-8888-4777-8666-555555555555" }],
    }),
  };
}

const deps = (http: ProbeHttp) => ({
  http,
  graph: graphEndpoints("commercial"),
  tenantId: TENANT,
  authKind: "certificate" as const,
  now: () => new Date("2026-12-23T00:00:00Z"),
});

describe("runProbe", () => {
  it("answers each question from a fake tenant", async () => {
    const { http, allowed } = fakeHttp(tenantRoutes());
    const report = await runProbe(
      parseArgs(["--site", SITE, "--user", OID]),
      deps(http),
    );

    expect(allowed).toContain("contoso.sharepoint.com");
    expect(report.q1.items.map((i) => i.status)).toEqual([200, 200]);
    expect(report.q1.items[0]!.permissions[0]!.principals).toEqual([
      `user:${OID}`,
    ]);
    expect(report.verdicts.q1).toEqual({
      permissionsReadable: true,
      completeness: "compare with Manage access",
    });

    expect(report.q2.groups[0]).toMatchObject({ id: 5, status: 200 });
    expect(report.verdicts.q2).toEqual({
      authKind: "certificate",
      restAccepted: true,
    });

    expect(report.q3.members.map((m) => m.principal)).toEqual([
      `user:${OID}`,
      `group:${GROUP}`,
      `tenant:${TENANT}`,
    ]);
    expect(report.verdicts.q3.claimKinds).toEqual({
      user: 1,
      "entra-group": 1,
      "everyone-except-external": 1,
    });
    expect(report.verdicts.q3.userObjectIdFields).toEqual([]);

    expect(report.q4).toMatchObject({ mode: "baseline", status: 200 });
    expect(report.q4.nextDeltaLink).toContain("CURSOR1");

    expect(report.q5).toMatchObject({ status: 200, groupCount: 2, pages: 2 });
    expect(report.verdicts.q5).toEqual({ works: true, groupCount: 2 });
  });

  it("uses the SharePoint scope for REST and the Graph scope for Graph", async () => {
    const { http, calls } = fakeHttp(tenantRoutes());
    await runProbe(parseArgs(["--site", SITE]), deps(http));
    for (const c of calls) {
      expect(c.scope).toBe(
        c.url.startsWith(WEB)
          ? "https://contoso.sharepoint.com/.default"
          : "https://graph.microsoft.com/.default",
      );
    }
  });

  it("never sends the deltashowsharingchanges Prefer headers", async () => {
    const { http, calls } = fakeHttp(tenantRoutes());
    await runProbe(parseArgs(["--site", SITE]), deps(http));
    expect(
      calls.some((c) => Object.keys(c.headers).some((h) => /prefer/i.test(h))),
    ).toBe(false);
  });

  it("records HTTP 403 on permissions as unreadable, not as an empty list", async () => {
    const routes = tenantRoutes();
    routes[`${G}/drives/b!drive/items/I2/permissions`] = {
      status: 403,
      error: "accessDenied: no",
    };
    const { http } = fakeHttp(routes);
    const report = await runProbe(parseArgs(["--site", SITE]), deps(http));
    expect(report.q1.items[1]).toMatchObject({
      status: 403,
      error: "accessDenied: no",
      permissions: [],
    });
    expect(report.verdicts.q1.permissionsReadable).toBe(false);
  });

  it("records a SharePoint token failure as REST not accepted", async () => {
    const routes = tenantRoutes();
    routes[`${WEB}/_api/web/sitegroups/getbyid(5)/users`] = {
      status: 0,
      error: "token: failed",
    };
    const { http } = fakeHttp(routes);
    const report = await runProbe(parseArgs(["--site", SITE]), deps(http));
    expect(report.verdicts.q2.restAccepted).toBe(false);
    expect(report.q2.groups[0]!.error).toBe("token: failed");
  });

  it("skips Q5 without --user", async () => {
    const { http } = fakeHttp(tenantRoutes());
    const report = await runProbe(parseArgs(["--site", SITE]), deps(http));
    expect(report.q5).toEqual({ ran: false, reason: "pass --user <oid>" });
    expect(report.verdicts.q5).toEqual({ works: null, groupCount: null });
  });

  it("compares a delta page against --changed-item", async () => {
    const routes = tenantRoutes();
    const link = `${G}/drives/b!drive/root/delta?token=CURSOR1`;
    routes[link] = ok({
      value: [{ id: "I2", name: "b.docx" }],
      "@odata.deltaLink": `${G}/drives/b!drive/root/delta?token=CURSOR2`,
    });
    const { http } = fakeHttp(routes);
    const report = await runProbe(
      parseArgs(["--site", SITE, "--delta-link", link, "--changed-item", "I2"]),
      deps(http),
    );
    expect(report.q4).toMatchObject({
      mode: "compare",
      changedItemSeen: true,
      itemIds: ["I2"],
    });
    expect(report.verdicts.q4).toEqual({ permissionChangeInDelta: true });
  });

  it("refuses a --delta-link outside the Graph host", async () => {
    const { http, calls } = fakeHttp(tenantRoutes());
    const report = await runProbe(
      parseArgs(["--site", SITE, "--delta-link", "https://evil.example/delta"]),
      deps(http),
    );
    expect(report.q4).toMatchObject({ mode: "compare", status: 0 });
    expect(calls.some((c) => c.url.includes("evil"))).toBe(false);
  });

  it("stops at the site when the site cannot be read", async () => {
    const { http } = fakeHttp({});
    const report = await runProbe(parseArgs(["--site", SITE]), deps(http));
    expect(report.site).toMatchObject({ status: 404 });
    // Not run is not "no": the site read itself failed (Sites.Selected grant?).
    expect(report.verdicts.q1.permissionsReadable).toBeNull();
    expect(report.verdicts.q2.restAccepted).toBeNull();
  });
});
