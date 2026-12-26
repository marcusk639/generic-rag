import { describe, expect, it, vi } from "vitest";
import {
  classifyLoginName,
  createSiteGroupExpander,
  mapSiteGroupMember,
} from "./site-groups.js";
import { createRetryPolicy } from "../util/retry.js";

// Hand-written fixtures in the shape SharePoint REST documents for
// /_api/web/sitegroups/getbyid(n)/users (odata=nometadata). B0's live probe has
// NOT run, so none of this is captured tenant data; the field set (notably
// AadObjectId) is the provisional D-39 reading, pending B0 Q3.
const TENANT = "11111111-1111-4111-8111-111111111111";
const USER_OID = "22222222-2222-4222-8222-222222222222";
const GROUP_OID = "33333333-3333-4333-8333-333333333333";
const SEC_GROUP_OID = "44444444-4444-4444-8444-444444444444";
const SITE = "https://contoso.sharepoint.com/sites/finance";

const userMember = (oid: string | null = USER_OID) => ({
  Id: 7,
  LoginName: "i:0#.f|membership|alice@contoso.example",
  PrincipalType: 1,
  ...(oid
    ? {
        AadObjectId: {
          NameId: oid,
          NameIdIssuer: "urn:federation:microsoftonline",
        },
      }
    : {}),
});

describe("classifyLoginName", () => {
  it("recognises every claim kind the provisional mapping handles", () => {
    expect(classifyLoginName("i:0#.f|membership|a@b.example").kind).toBe(
      "user",
    );
    expect(
      classifyLoginName("i:0#.f|membership|a_b.example#ext#@c.example").kind,
    ).toBe("guest");
    expect(
      classifyLoginName(`c:0o.c|federateddirectoryclaimprovider|${GROUP_OID}`),
    ).toEqual({ kind: "entra-group", value: GROUP_OID });
    expect(
      classifyLoginName(`c:0o.c|federateddirectoryclaimprovider|${GROUP_OID}_o`)
        .kind,
    ).toBe("entra-group-owners");
    expect(classifyLoginName(`c:0t.c|tenant|${SEC_GROUP_OID}`).kind).toBe(
      "entra-security-group",
    );
    expect(
      classifyLoginName(`c:0-.f|rolemanager|spo-grid-all-users/${TENANT}`).kind,
    ).toBe("everyone-except-external");
    expect(classifyLoginName("c:0(.s|true").kind).toBe("everyone");
    expect(classifyLoginName("SHAREPOINT\\system").kind).toBe("system");
    expect(classifyLoginName("i:0i.t|ms.sp.ext|app@realm").kind).toBe("app");
    expect(classifyLoginName("something-else").kind).toBe("unknown");
  });
});

describe("mapSiteGroupMember", () => {
  it("maps a user through its AadObjectId, never its UPN", () => {
    expect(
      mapSiteGroupMember(userMember(USER_OID.toUpperCase()), TENANT),
    ).toEqual({
      kind: "principal",
      principal: `user:${USER_OID}`,
    });
  });

  it("a user without an object id is unmappable", () => {
    expect(mapSiteGroupMember(userMember(null), TENANT)).toEqual({
      kind: "unmappable",
    });
    expect(
      mapSiteGroupMember(
        {
          LoginName: "i:0#.f|membership|a@b.example",
          AadObjectId: { NameId: "not-a-guid" },
        },
        TENANT,
      ),
    ).toEqual({ kind: "unmappable" });
  });

  it("maps Entra and security groups to group: and our tenant's everyone-except-external to tenant:", () => {
    expect(
      mapSiteGroupMember(
        { LoginName: `c:0o.c|federateddirectoryclaimprovider|${GROUP_OID}` },
        TENANT,
      ),
    ).toEqual({ kind: "principal", principal: `group:${GROUP_OID}` });
    expect(
      mapSiteGroupMember(
        { LoginName: `c:0t.c|tenant|${SEC_GROUP_OID}` },
        TENANT,
      ),
    ).toEqual({ kind: "principal", principal: `group:${SEC_GROUP_OID}` });
    expect(
      mapSiteGroupMember(
        { LoginName: `c:0-.f|rolemanager|spo-grid-all-users/${TENANT}` },
        TENANT,
      ),
    ).toEqual({ kind: "principal", principal: `tenant:${TENANT}` });
  });

  it("never widens: owners claims, Everyone, apps, the system account and a foreign tenant are ignored", () => {
    for (const LoginName of [
      `c:0o.c|federateddirectoryclaimprovider|${GROUP_OID}_o`,
      "c:0(.s|true",
      "i:0i.t|ms.sp.ext|app@realm",
      "SHAREPOINT\\system",
      `c:0-.f|rolemanager|spo-grid-all-users/${USER_OID}`,
    ]) {
      expect(mapSiteGroupMember({ LoginName }, TENANT).kind).toBe("ignored");
    }
  });

  it("an unknown claim or a malformed member is unmappable", () => {
    expect(mapSiteGroupMember({ LoginName: "x:weird" }, TENANT).kind).toBe(
      "unmappable",
    );
    expect(mapSiteGroupMember({ Id: 1 }, TENANT).kind).toBe("unmappable");
    expect(mapSiteGroupMember("nope", TENANT).kind).toBe("unmappable");
  });
});

/** A fetch fake: url → Response (or thrown error); records every call. */
function fakeFetch(route: (url: string) => Response | Error) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fn = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      const r = route(url);
      if (r instanceof Error) throw r;
      return r;
    },
  );
  return { fetch: fn as unknown as typeof fetch, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const noWaitRetry = () =>
  createRetryPolicy({ sleep: async () => undefined, maxAttempts: 3 });

describe("createSiteGroupExpander", () => {
  it("requests a token for https://{siteHost}/.default and maps the members", async () => {
    const scopes: string[] = [];
    const f = fakeFetch(() =>
      json({
        value: [
          userMember(),
          { LoginName: `c:0o.c|federateddirectoryclaimprovider|${GROUP_OID}` },
          { LoginName: "SHAREPOINT\\system" },
        ],
      }),
    );
    const expander = createSiteGroupExpander(
      async (scope) => {
        scopes.push(scope);
        return "sp-token";
      },
      { tenantId: TENANT, fetch: f.fetch, retry: noWaitRetry() },
    );
    const principals = await expander.expand(`${SITE}/`, 5);
    expect(principals).toEqual([`group:${GROUP_OID}`, `user:${USER_OID}`]);
    expect(scopes).toEqual(["https://contoso.sharepoint.com/.default"]);
    expect(f.calls[0]!.url).toBe(
      `${SITE}/_api/web/sitegroups/getbyid(5)/users`,
    );
    const headers = f.calls[0]!.init!.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sp-token");
    expect(headers.Accept).toBe("application/json;odata=nometadata");
    expect(f.calls[0]!.init!.signal).toBeInstanceOf(AbortSignal);
    expect(f.calls[0]!.init!.redirect).toBe("error");
  });

  it("follows odata.nextLink on the same host", async () => {
    const f = fakeFetch((url) =>
      url.includes("skip")
        ? json({ value: [{ LoginName: `c:0t.c|tenant|${SEC_GROUP_OID}` }] })
        : json({
            value: [userMember()],
            "odata.nextLink": `${SITE}/_api/next?skip=1`,
          }),
    );
    const expander = createSiteGroupExpander(async () => "t", {
      tenantId: TENANT,
      fetch: f.fetch,
      retry: noWaitRetry(),
    });
    expect(await expander.expand(SITE, 3)).toEqual([
      `group:${SEC_GROUP_OID}`,
      `user:${USER_OID}`,
    ]);
    expect(f.calls).toHaveLength(2);
  });

  it("refuses an off-domain nextLink before sending the token", async () => {
    const f = fakeFetch(() =>
      json({
        value: [userMember()],
        "odata.nextLink": "https://evil.example/_api/next",
      }),
    );
    const expander = createSiteGroupExpander(async () => "t", {
      tenantId: TENANT,
      fetch: f.fetch,
      retry: noWaitRetry(),
    });
    expect(await expander.expand(SITE, 3)).toBeNull();
    expect(f.calls).toHaveLength(1);
  });

  it("refuses a site URL that is not https on a SharePoint host", async () => {
    const f = fakeFetch(() => json({ value: [] }));
    const tokens = vi.fn(async () => "t");
    const expander = createSiteGroupExpander(tokens, {
      tenantId: TENANT,
      fetch: f.fetch,
      retry: noWaitRetry(),
    });
    expect(
      await expander.expand("http://contoso.sharepoint.com/sites/x", 1),
    ).toBeNull();
    expect(
      await expander.expand("https://contoso.sharepoint.com.evil.example/", 1),
    ).toBeNull();
    expect(await expander.expand("not a url", 1)).toBeNull();
    expect(await expander.expand(SITE, -1)).toBeNull();
    expect(await expander.expand(SITE, 1.5)).toBeNull();
    expect(tokens).not.toHaveBeenCalled();
    expect(f.calls).toHaveLength(0);
  });

  it("accepts the Government SharePoint hosts", async () => {
    const f = fakeFetch(() => json({ value: [] }));
    const expander = createSiteGroupExpander(async () => "t", {
      tenantId: TENANT,
      fetch: f.fetch,
      retry: noWaitRetry(),
    });
    expect(
      await expander.expand("https://agency.sharepoint.us/sites/a", 1),
    ).toEqual([]);
    expect(
      await expander.expand("https://agency.sharepoint-mil.us/sites/a", 1),
    ).toEqual([]);
  });

  it.each([
    ["HTTP 401", () => json({ "odata.error": { code: "x" } }, 401)],
    ["HTTP 403", () => json({}, 403)],
    ["HTTP 404", () => json({}, 404)],
    ["a malformed body", () => json({ value: "nope" })],
    ["a non-JSON body", () => new Response("<html>", { status: 200 })],
    ["a network error", () => new TypeError("fetch failed")],
    ["a timeout", () => new DOMException("timed out", "TimeoutError")],
    ["throttling that outlasts its retries", () => json({}, 429)],
    ["an unmappable member", () => json({ value: [userMember(null)] })],
  ])("%s is unresolvable (null)", async (_label, respond) => {
    const f = fakeFetch(respond);
    const expander = createSiteGroupExpander(async () => "t", {
      tenantId: TENANT,
      fetch: f.fetch,
      retry: noWaitRetry(),
    });
    expect(await expander.expand(SITE, 9)).toBeNull();
  });

  it("a token failure is unresolvable", async () => {
    const f = fakeFetch(() => json({ value: [] }));
    const expander = createSiteGroupExpander(
      async () => {
        throw new Error("AADSTS: no");
      },
      { tenantId: TENANT, fetch: f.fetch, retry: noWaitRetry() },
    );
    expect(await expander.expand(SITE, 1)).toBeNull();
    expect(f.calls).toHaveLength(0);
  });

  it("caches successes for the expander's lifetime and never caches a failure", async () => {
    let fail = true;
    const f = fakeFetch(() =>
      fail ? json({}, 503) : json({ value: [userMember()] }),
    );
    const expander = createSiteGroupExpander(async () => "t", {
      tenantId: TENANT,
      fetch: f.fetch,
      retry: createRetryPolicy({
        sleep: async () => undefined,
        maxAttempts: 1,
      }),
    });
    expect(await expander.expand(SITE, 2)).toBeNull();
    fail = false;
    expect(await expander.expand(SITE, 2)).toEqual([`user:${USER_OID}`]);
    const before = f.calls.length;
    expect(await expander.expand(`${SITE}/`, 2)).toEqual([`user:${USER_OID}`]);
    expect(f.calls.length).toBe(before);
  });

  it("concurrent expansions of one group share one read", async () => {
    const f = fakeFetch(() => json({ value: [userMember()] }));
    const expander = createSiteGroupExpander(async () => "t", {
      tenantId: TENANT,
      fetch: f.fetch,
      retry: noWaitRetry(),
    });
    const [a, b] = await Promise.all([
      expander.expand(SITE, 4),
      expander.expand(SITE, 4),
    ]);
    expect(a).toEqual(b);
    expect(f.calls).toHaveLength(1);
  });
});
