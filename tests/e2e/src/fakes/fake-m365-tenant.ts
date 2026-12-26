import type { GraphReader } from "@rag/connectors";

/**
 * An in-memory Microsoft 365 tenant for the access-list fidelity suite
 * (Task B7): one SharePoint site with one document library, its SharePoint
 * site groups, and an Entra directory of users and groups. It answers the
 * three wire surfaces the production code reads, in their documented shapes,
 * so the REAL SharePoint connector, site-group expander and Graph group
 * resolver run against it unchanged:
 *
 *   - `graph`: Microsoft Graph v1.0 as `GraphReader` (the connector's seam):
 *     `/drives/{d}/root/delta`, `/drives/{d}/items/{i}`, `.../content`,
 *     `.../permissions`, `/sites/{id}` and `/sites/{id}?$select=webUrl`.
 *   - `sharePointFetch`: SharePoint REST
 *     `{site}/_api/web/sitegroups/getbyid(N)/users` (the expander's seam).
 *   - `directoryFetch`: Graph `/users/{oid}?$select=userType` and
 *     `/users/{oid}/transitiveMemberOf` (the group resolver's seam).
 *
 * Every JSON body is hand-written from Microsoft's documented shapes, not
 * captured from a tenant (the B0 spike has not run). Deterministic, no
 * network, no randomness.
 */

export const FAKE_GRAPH_BASE = "https://graph.microsoft.com/v1.0";
export const FAKE_SITE_ID =
  "contoso.sharepoint.com,5a58bb09-1fba-41c1-8125-69da264370a0,9f2ec1da-0be4-4a74-9254-973f0add78fd";
export const FAKE_SITE_URL =
  "https://contoso.sharepoint.com/sites/acl-fidelity";
export const FAKE_DRIVE_ID =
  "b!CbtYWrofwUGBJWnaJkNwoNrBLp_kC3RKklSXPwrdeP0E-7cCfJ2zRbV6nBhqLvb7";

export interface FakeUser {
  oid: string;
  upn: string;
  userType: "Member" | "Guest";
  /** The user's id in the site's user information list (SharePoint REST). */
  siteUserId: number;
}

export type FakeSiteGroupMember =
  { kind: "user"; oid: string } | { kind: "entraGroup"; groupId: string };

export interface FakeItem {
  id: string;
  name: string;
  text: string;
  /** Graph `permission` resources, as `/permissions` returns them. */
  permissions: Record<string, unknown>[];
  /** When set, `/permissions` fails with this HTTP status. */
  permissionsStatus?: number;
}

export interface FakeTenantInit {
  tenantId: string;
  users: FakeUser[];
  /** Entra groups: id → member object ids (users or nested groups). */
  groups: Record<string, string[]>;
  /** SharePoint site groups: numeric id → members. */
  siteGroups: Record<number, FakeSiteGroupMember[]>;
  items: FakeItem[];
}

class GraphHttpError extends Error {
  constructor(readonly status: number) {
    super(`fake graph: HTTP ${status}`);
    this.name = "GraphHttpError";
  }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function urlOf(input: string | URL | Request): URL {
  return new URL(
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url,
  );
}

function hasBearer(init: RequestInit | undefined): boolean {
  const headers = new Headers(init?.headers);
  return /^Bearer \S+$/.test(headers.get("authorization") ?? "");
}

export class FakeM365Tenant {
  readonly tenantId: string;
  /** Directory reads served (both Graph calls), for cache assertions. */
  directoryReads = 0;
  private readonly users: Map<string, FakeUser>;
  private readonly groups: Map<string, Set<string>>;
  private readonly siteGroups: Map<number, FakeSiteGroupMember[]>;
  private readonly items: Map<string, FakeItem>;

  constructor(init: FakeTenantInit) {
    this.tenantId = init.tenantId;
    this.users = new Map(init.users.map((u) => [u.oid, u]));
    this.groups = new Map(
      Object.entries(init.groups).map(([id, m]) => [id, new Set(m)]),
    );
    this.siteGroups = new Map(
      Object.entries(init.siteGroups).map(([id, m]) => [Number(id), [...m]]),
    );
    this.items = new Map(
      init.items.map((i) => [
        i.id,
        { ...i, permissions: i.permissions.map((p) => ({ ...p })) },
      ]),
    );
  }

  // --------------------------------------------------------------------------
  // Changes an administrator makes in SharePoint or Entra
  // --------------------------------------------------------------------------

  /** Delete one permission (by its Graph id) from an item. */
  revokePermission(itemId: string, permissionId: string): void {
    const item = this.mustItem(itemId);
    const before = item.permissions.length;
    item.permissions = item.permissions.filter((p) => p.id !== permissionId);
    if (item.permissions.length === before) {
      throw new Error(`fake tenant: no permission ${permissionId}`);
    }
  }

  removeGroupMember(groupId: string, memberId: string): void {
    if (!this.groups.get(groupId)?.delete(memberId)) {
      throw new Error(`fake tenant: ${memberId} is not in ${groupId}`);
    }
  }

  removeSiteGroupMember(siteGroupId: number, oid: string): void {
    const members = this.siteGroups.get(siteGroupId) ?? [];
    const next = members.filter((m) => !(m.kind === "user" && m.oid === oid));
    if (next.length === members.length) {
      throw new Error(
        `fake tenant: ${oid} is not in site group ${siteGroupId}`,
      );
    }
    this.siteGroups.set(siteGroupId, next);
  }

  // --------------------------------------------------------------------------
  // Microsoft Graph (connector side)
  // --------------------------------------------------------------------------

  readonly graph: GraphReader = {
    getJson: async <T>(urlOrPath: string): Promise<T> =>
      this.graphJson(urlOrPath) as T,
    getBytes: async (urlOrPath: string) => {
      const m = /^\/drives\/([^/]+)\/items\/([^/]+)\/content$/.exec(
        this.graphPath(urlOrPath).pathname,
      );
      if (!m || decodeURIComponent(m[1]!) !== FAKE_DRIVE_ID) {
        throw new GraphHttpError(404);
      }
      const item = this.items.get(decodeURIComponent(m[2]!));
      if (!item) throw new GraphHttpError(404);
      return {
        bytes: Buffer.from(item.text, "utf8"),
        contentType: "text/plain",
      };
    },
    postAction: async () => {
      // Labels are declared on the source; extractSensitivityLabels is never called.
      throw new GraphHttpError(501);
    },
  };

  private graphPath(urlOrPath: string): URL {
    const absolute = urlOrPath.startsWith("/")
      ? `${FAKE_GRAPH_BASE}${urlOrPath}`
      : urlOrPath;
    const url = new URL(absolute);
    if (!url.href.startsWith(`${FAKE_GRAPH_BASE}/`)) {
      throw new GraphHttpError(400);
    }
    url.pathname = url.pathname.slice(new URL(FAKE_GRAPH_BASE).pathname.length);
    return url;
  }

  private graphJson(urlOrPath: string): unknown {
    const url = this.graphPath(urlOrPath);
    const path = url.pathname;
    const site = `/sites/${encodeURIComponent(FAKE_SITE_ID)}`;
    if (
      decodeURIComponent(path) === `/sites/${FAKE_SITE_ID}` ||
      path === site
    ) {
      return url.searchParams.get("$select") === "webUrl"
        ? { webUrl: FAKE_SITE_URL }
        : { id: FAKE_SITE_ID, webUrl: FAKE_SITE_URL };
    }
    const drive = /^\/drives\/([^/]+)\/(.+)$/.exec(path);
    if (!drive || decodeURIComponent(drive[1]!) !== FAKE_DRIVE_ID) {
      throw new GraphHttpError(404);
    }
    const rest = drive[2]!;
    if (rest === "root/delta") {
      return {
        value: [...this.items.values()].map((i) => this.driveItem(i)),
        "@odata.deltaLink": `${FAKE_GRAPH_BASE}/drives/${FAKE_DRIVE_ID}/root/delta?token=fake-1`,
      };
    }
    const item = /^items\/([^/]+)(\/permissions)?$/.exec(rest);
    const found = item ? this.items.get(decodeURIComponent(item[1]!)) : null;
    if (!item || !found) throw new GraphHttpError(404);
    if (!item[2]) return this.driveItem(found);
    if (found.permissionsStatus) {
      throw new GraphHttpError(found.permissionsStatus);
    }
    return { value: found.permissions.map((p) => ({ ...p })) };
  }

  private driveItem(item: FakeItem): Record<string, unknown> {
    return {
      id: item.id,
      name: item.name,
      webUrl: `${FAKE_SITE_URL}/Shared%20Documents/${encodeURIComponent(item.name)}`,
      createdDateTime: "2026-12-01T09:00:00Z",
      lastModifiedDateTime: "2026-12-01T09:00:00Z",
      size: Buffer.byteLength(item.text, "utf8"),
      file: { mimeType: "text/plain" },
      parentReference: { driveId: FAKE_DRIVE_ID, path: "/drive/root:" },
    };
  }

  private mustItem(itemId: string): FakeItem {
    const item = this.items.get(itemId);
    if (!item) throw new Error(`fake tenant: no item ${itemId}`);
    return item;
  }

  // --------------------------------------------------------------------------
  // SharePoint REST (site-group expansion)
  // --------------------------------------------------------------------------

  readonly sharePointFetch: typeof fetch = async (input, init) => {
    if (!hasBearer(init)) return json({ error: "unauthorized" }, 401);
    const url = urlOf(input);
    const m = /^\/_api\/web\/sitegroups\/getbyid\((\d+)\)\/users$/.exec(
      url.href.startsWith(`${FAKE_SITE_URL}/`)
        ? url.pathname.slice(new URL(FAKE_SITE_URL).pathname.length)
        : "",
    );
    const members = m ? this.siteGroups.get(Number(m[1])) : undefined;
    if (!members) return json({ error: "not found" }, 404);
    return json({ value: members.map((member) => this.restMember(member)) });
  };

  private restMember(member: FakeSiteGroupMember): Record<string, unknown> {
    if (member.kind === "entraGroup") {
      return {
        Id: 900,
        LoginName: `c:0t.c|tenant|${member.groupId}`,
        Title: "Entra security group",
        PrincipalType: 4,
      };
    }
    const user = this.users.get(member.oid);
    if (!user) throw new Error(`fake tenant: no user ${member.oid}`);
    return {
      Id: user.siteUserId,
      LoginName: `i:0#.f|membership|${user.upn}`,
      Title: user.upn,
      PrincipalType: 1,
      AadObjectId: {
        NameId: user.oid,
        NameIdIssuer: "urn:federation:microsoftonline",
      },
    };
  }

  // --------------------------------------------------------------------------
  // Microsoft Graph (directory, read by the caller-group resolver)
  // --------------------------------------------------------------------------

  readonly directoryFetch: typeof fetch = async (input, init) => {
    if (!hasBearer(init)) return json({ error: "unauthorized" }, 401);
    this.directoryReads++;
    const url = urlOf(input);
    const base = new URL(FAKE_GRAPH_BASE);
    if (url.origin !== base.origin) return json({ error: "bad host" }, 400);
    const path = url.pathname.slice(base.pathname.length);
    const m = /^\/users\/([^/]+)(\/transitiveMemberOf)?$/.exec(path);
    const user = m ? this.users.get(m[1]!) : undefined;
    if (!m || !user) return json({ error: "Request_ResourceNotFound" }, 404);
    if (!m[2]) return json({ userType: user.userType });
    return json({
      value: [...this.transitiveGroups(user.oid)].map((id) => ({
        "@odata.type": "#microsoft.graph.group",
        id,
      })),
    });
  };

  private transitiveGroups(memberId: string): Set<string> {
    const found = new Set<string>();
    let frontier = new Set([memberId]);
    while (frontier.size > 0) {
      const next = new Set<string>();
      for (const [groupId, members] of this.groups) {
        if (found.has(groupId)) continue;
        if ([...frontier].some((id) => members.has(id))) {
          found.add(groupId);
          next.add(groupId);
        }
      }
      frontier = next;
    }
    return found;
  }
}
