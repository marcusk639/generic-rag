import { describe, expect, it } from "vitest";
import {
  classifyLoginName,
  findGuidFields,
  mapGraphPermission,
  mapSiteGroupMember,
  redactReport,
} from "./acl-probe-mapping.js";

const TENANT = "11111111-2222-4333-8444-555555555555";
const OID = "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE";
const GROUP = "99999999-8888-4777-8666-555555555555";

describe("classifyLoginName", () => {
  it("reads a member user claim as a UPN", () => {
    expect(classifyLoginName("i:0#.f|membership|alice@contoso.com")).toEqual({
      kind: "user",
      value: "alice@contoso.com",
    });
  });

  it("reads an #ext# membership claim as a guest", () => {
    expect(
      classifyLoginName(
        "i:0#.f|membership|bob_fabrikam.com#ext#@contoso.onmicrosoft.com",
      ).kind,
    ).toBe("guest");
  });

  it("reads federateddirectoryclaimprovider as an Entra group and _o as its owners", () => {
    expect(
      classifyLoginName(`c:0o.c|federateddirectoryclaimprovider|${GROUP}`),
    ).toEqual({ kind: "entra-group", value: GROUP });
    expect(
      classifyLoginName(`c:0o.c|federateddirectoryclaimprovider|${GROUP}_o`),
    ).toEqual({ kind: "entra-group-owners", value: GROUP });
  });

  it("reads the tenant claim as an Entra security group", () => {
    expect(classifyLoginName(`c:0t.c|tenant|${GROUP}`)).toEqual({
      kind: "entra-security-group",
      value: GROUP,
    });
  });

  it("reads spo-grid-all-users as everyone except external users", () => {
    expect(
      classifyLoginName(`c:0-.f|rolemanager|spo-grid-all-users/${TENANT}`),
    ).toEqual({ kind: "everyone-except-external", value: TENANT });
  });

  it("separates everyone, apps, the system account and unknown claims", () => {
    expect(classifyLoginName("c:0(.s|true").kind).toBe("everyone");
    expect(classifyLoginName("i:0i.t|ms.sp.ext|app@tenant").kind).toBe("app");
    expect(classifyLoginName("SHAREPOINT\\system").kind).toBe("system");
    expect(classifyLoginName("x:whatever").kind).toBe("unknown");
  });
});

describe("mapGraphPermission", () => {
  it("maps grantedToV2.user to user:<oid> and grantedToV2.group to group:<oid>, lower-cased", () => {
    expect(
      mapGraphPermission(
        { id: "p1", roles: ["read"], grantedToV2: { user: { id: OID } } },
        TENANT,
      ),
    ).toMatchObject({
      source: "grantedToV2.user",
      principals: [`user:${OID.toLowerCase()}`],
    });
    expect(
      mapGraphPermission(
        { id: "p2", roles: ["write"], grantedToV2: { group: { id: GROUP } } },
        TENANT,
      ).principals,
    ).toEqual([`group:${GROUP}`]);
  });

  it("ignores sharing links with scope anonymous and organization", () => {
    for (const scope of ["anonymous", "organization"]) {
      const mapped = mapGraphPermission(
        {
          id: "l",
          roles: ["read"],
          link: { scope, type: "view" },
          grantedToIdentitiesV2: [{ user: { id: OID } }],
        },
        TENANT,
      );
      expect(mapped.principals).toEqual([]);
      expect(mapped.linkScope).toBe(scope);
      expect(mapped.note).toMatch(/ignored/);
    }
  });

  it("maps link scope users via grantedToIdentitiesV2", () => {
    expect(
      mapGraphPermission(
        {
          id: "l",
          roles: ["read"],
          link: { scope: "users" },
          grantedToIdentitiesV2: [
            { user: { id: OID } },
            { group: { id: GROUP } },
          ],
        },
        TENANT,
      ).principals,
    ).toEqual([`user:${OID.toLowerCase()}`, `group:${GROUP}`]);
  });

  it("reports a siteGroup grant for expansion instead of mapping it", () => {
    const mapped = mapGraphPermission(
      {
        id: "g",
        roles: ["write"],
        grantedToV2: { siteGroup: { id: "5", displayName: "Members" } },
      },
      TENANT,
    );
    expect(mapped.siteGroupId).toBe(5);
    expect(mapped.principals).toEqual([]);
  });

  it("maps a siteUser claim through classifyLoginName", () => {
    const mapped = mapGraphPermission(
      {
        id: "e",
        roles: ["read"],
        grantedToV2: {
          siteUser: {
            loginName: `c:0-.f|rolemanager|spo-grid-all-users/${TENANT}`,
          },
        },
      },
      TENANT,
    );
    expect(mapped.claimKind).toBe("everyone-except-external");
    expect(mapped.principals).toEqual([`tenant:${TENANT}`]);
  });

  it("marks inherited grants and leaves an unknown shape unmapped", () => {
    const mapped = mapGraphPermission(
      { id: "x", roles: ["read"], inheritedFrom: { id: "root" } },
      TENANT,
    );
    expect(mapped.inherited).toBe(true);
    expect(mapped.principals).toEqual([]);
    expect(mapped.note).toMatch(/unmapped/);
  });
});

describe("mapSiteGroupMember", () => {
  it("maps an Entra group claim to group:<oid>", () => {
    expect(
      mapSiteGroupMember(
        { LoginName: `c:0o.c|federateddirectoryclaimprovider|${GROUP}` },
        TENANT,
        new Map(),
      ).principal,
    ).toBe(`group:${GROUP}`);
  });

  it("maps everyone-except-external to tenant:<tid> only for the configured tenant", () => {
    const other = "00000000-0000-4000-8000-000000000001";
    expect(
      mapSiteGroupMember(
        { LoginName: `c:0-.f|rolemanager|spo-grid-all-users/${TENANT}` },
        TENANT,
        new Map(),
      ).principal,
    ).toBe(`tenant:${TENANT}`);
    expect(
      mapSiteGroupMember(
        { LoginName: `c:0-.f|rolemanager|spo-grid-all-users/${other}` },
        TENANT,
        new Map(),
      ).principal,
    ).toBeNull();
  });

  it("maps a user only through a resolved object id, never the UPN", () => {
    const login = "i:0#.f|membership|alice@contoso.com";
    expect(
      mapSiteGroupMember({ LoginName: login }, TENANT, new Map()).principal,
    ).toBeNull();
    expect(
      mapSiteGroupMember(
        { LoginName: login },
        TENANT,
        new Map([["alice@contoso.com", OID]]),
      ),
    ).toMatchObject({
      principal: `user:${OID.toLowerCase()}`,
      basis: "upn-lookup",
    });
  });

  it("never maps everyone, group owners, apps or the system account", () => {
    for (const LoginName of [
      "c:0(.s|true",
      `c:0o.c|federateddirectoryclaimprovider|${GROUP}_o`,
      "i:0i.t|ms.sp.ext|app@tenant",
      "SHAREPOINT\\system",
    ]) {
      expect(
        mapSiteGroupMember({ LoginName }, TENANT, new Map()).principal,
      ).toBeNull();
    }
  });
});

describe("findGuidFields", () => {
  it("lists the paths whose value is a GUID", () => {
    expect(
      findGuidFields({
        Id: 7,
        AadObjectId: { NameId: OID },
        UserId: { NameId: "1003bffd8a2b3c4d" },
      }),
    ).toEqual(["AadObjectId.NameId"]);
  });
});

describe("redactReport", () => {
  it("replaces GUIDs, emails, SharePoint hosts and names consistently", () => {
    const out = redactReport({
      tenant: TENANT,
      principal: `tenant:${TENANT}`,
      user: { id: OID, email: "alice@contoso.com", displayName: "Alice Doe" },
      again: OID.toLowerCase(),
      login: "i:0#.f|membership|alice@contoso.com",
      site: "https://contoso.sharepoint.com/sites/Secret",
      webUrl: "https://contoso.sharepoint.com/sites/Secret/Doc.docx",
      name: "Salaries.xlsx",
    }) as Record<string, unknown>;
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/contoso|Alice|Salaries|Secret/i);
    expect(text).not.toContain(OID.toLowerCase());
    expect(text).not.toContain(TENANT);
    expect(out.principal).toBe(`tenant:${out.tenant as string}`);
    expect((out.user as Record<string, unknown>).id).toBe(out.again);
    expect(out.login).toBe(
      `i:0#.f|membership|${(out.user as Record<string, unknown>).email as string}`,
    );
  });

  it("masks the cursor in a delta link", () => {
    const out = redactReport({
      deltaLink:
        "https://graph.microsoft.com/v1.0/drives/b!x/root/delta?token=abc123",
    }) as Record<string, string>;
    expect(out.deltaLink).not.toContain("abc123");
  });
});
