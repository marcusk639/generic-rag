/**
 * The SharePoint ACL probe (Task B0), minus process wiring: argument parsing,
 * a GET-only HTTP client, and `runProbe`, which asks Q1–Q5 of one site and
 * returns a JSON report. `sharepoint-acl-probe.ts` is the CLI around it.
 *
 * Read-only by construction: `ProbeHttp` has no method but `get`, and the
 * real client only ever issues `GET`. Tokens stay in the Authorization header;
 * no result, error or report field carries one.
 */
import type { GraphEndpoints } from "@rag/core";
import {
  classifyLoginName,
  isGuid,
  mapGraphPermission,
  mapSiteGroupMember,
  type ClaimKind,
  type MappedMember,
  type MappedPermission,
} from "./acl-probe-mapping.js";

export class ProbeUsageError extends Error {}

export interface ProbeArgs {
  site: string;
  drive?: string;
  items: string[];
  limit: number;
  siteGroups: number[];
  user?: string;
  deltaLink?: string;
  changedItem?: string;
  raw: boolean;
  help: boolean;
}

const VALUE_FLAGS = new Set([
  "--site",
  "--drive",
  "--item",
  "--limit",
  "--site-group",
  "--user",
  "--delta-link",
  "--changed-item",
]);

export function parseArgs(argv: readonly string[]): ProbeArgs {
  const out: ProbeArgs = {
    site: "",
    items: [],
    limit: 20,
    siteGroups: [],
    raw: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === "--help" || flag === "-h") {
      out.help = true;
      continue;
    }
    if (flag === "--raw") {
      out.raw = true;
      continue;
    }
    if (!VALUE_FLAGS.has(flag))
      throw new ProbeUsageError(`unknown flag ${flag}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) {
      throw new ProbeUsageError(`${flag} needs a value`);
    }
    switch (flag) {
      case "--site":
        if (!/^[A-Za-z0-9.,-]+$/.test(value)) {
          throw new ProbeUsageError(
            "--site must be a Graph site id (host,siteGuid,webGuid)",
          );
        }
        out.site = value;
        break;
      case "--drive":
        out.drive = value;
        break;
      case "--item":
        out.items.push(value);
        break;
      case "--changed-item":
        out.changedItem = value;
        break;
      case "--limit": {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1 || n > 200) {
          throw new ProbeUsageError("--limit must be an integer from 1 to 200");
        }
        out.limit = n;
        break;
      }
      case "--site-group": {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0)
          throw new ProbeUsageError("--site-group must be an integer id");
        out.siteGroups.push(n);
        break;
      }
      case "--user":
        if (!isGuid(value))
          throw new ProbeUsageError("--user must be an Entra object id (GUID)");
        out.user = value.toLowerCase();
        break;
      case "--delta-link":
        if (!value.startsWith("https://"))
          throw new ProbeUsageError("--delta-link must be an https URL");
        out.deltaLink = value;
        break;
    }
  }
  if (!out.help && !out.site) throw new ProbeUsageError("--site is required");
  return out;
}

export interface HttpResult {
  status: number;
  body?: unknown;
  error?: string;
}

export interface ProbeHttp {
  get(
    url: string,
    scope: string,
    headers?: Record<string, string>,
  ): Promise<HttpResult>;
  /** Lets the client send a token to the site's SharePoint host. */
  allowHost(host: string): void;
}

const TIMEOUT_MS = 30_000;

/** The only HTTP the probe does: GET, to allowed hosts, bearer from `tokens`. */
export function createGetOnlyHttp(opts: {
  tokens: (scope: string) => Promise<string>;
  allowedHosts: readonly string[];
  fetch?: typeof fetch;
}): ProbeHttp {
  const allowed = new Set(opts.allowedHosts.map((h) => h.toLowerCase()));
  const fetchImpl = opts.fetch ?? fetch;
  return {
    allowHost: (host) => void allowed.add(host.toLowerCase()),
    async get(url, scope, headers = {}) {
      let host: string;
      try {
        host = new URL(url).hostname.toLowerCase();
      } catch {
        return { status: 0, error: "invalid URL" };
      }
      if (!allowed.has(host))
        return { status: 0, error: `host ${host} is not allowed` };
      let token: string;
      try {
        token = await opts.tokens(scope);
      } catch (err) {
        // The message only: an MSAL cause can quote request details.
        return { status: 0, error: `token: ${(err as Error).message}` };
      }
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: "GET",
          headers: {
            Accept: "application/json",
            ...headers,
            Authorization: `Bearer ${token}`,
          },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (err) {
        return { status: 0, error: `network: ${(err as Error).name}` };
      }
      const text = await res.text();
      let body: unknown;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        body = undefined;
      }
      if (res.ok) return { status: res.status, body };
      return {
        status: res.status,
        error: errorText(body) ?? `HTTP ${res.status}`,
      };
    },
  };
}

/** Graph `{error:{code,message}}` or SharePoint `{"odata.error":{code,message:{value}}}`. */
function errorText(body: unknown): string | undefined {
  type ErrorBody = { code?: string; message?: string | { value?: string } };
  const b = body as
    { error?: ErrorBody; "odata.error"?: ErrorBody } | undefined;
  const e = b?.error ?? b?.["odata.error"];
  if (!e) return undefined;
  const message = typeof e.message === "string" ? e.message : e.message?.value;
  return `${e.code ?? "error"}: ${message ?? ""}`.trim();
}

interface Collected {
  status: number;
  error?: string;
  values: Record<string, unknown>[];
  pages: number;
  deltaLink?: string;
}

const MAX_PAGES = 50;

/** GETs a collection and follows `@odata.nextLink` / `odata.nextLink`. */
async function collect(
  http: ProbeHttp,
  url: string,
  scope: string,
  headers?: Record<string, string>,
): Promise<Collected> {
  const values: Record<string, unknown>[] = [];
  let next: string | undefined = url;
  let pages = 0;
  while (next && pages < MAX_PAGES) {
    const res = await http.get(next, scope, headers);
    pages++;
    if (res.status !== 200)
      return { status: res.status, error: res.error, values, pages };
    const body = (res.body ?? {}) as Record<string, unknown>;
    if (Array.isArray(body.value))
      values.push(...(body.value as Record<string, unknown>[]));
    const delta = body["@odata.deltaLink"];
    if (typeof delta === "string")
      return { status: 200, values, pages, deltaLink: delta };
    const n = body["@odata.nextLink"] ?? body["odata.nextLink"];
    next = typeof n === "string" ? n : undefined;
  }
  return { status: 200, values, pages };
}

export interface ProbeDeps {
  http: ProbeHttp;
  graph: GraphEndpoints;
  tenantId: string;
  authKind: "secret" | "certificate" | "managed-identity";
  now?: () => Date;
}

const SP_REST = { Accept: "application/json;odata=nometadata" };
const MAX_UPN_LOOKUPS = 20;

export async function runProbe(args: ProbeArgs, deps: ProbeDeps) {
  const { http, graph, tenantId } = deps;
  const G = graph.graphBaseUrl;
  const gs = graph.graphScope;
  const header = {
    probe: "sharepoint-acl",
    version: 1,
    ranAt: (deps.now?.() ?? new Date()).toISOString(),
    graphBaseUrl: G,
    authKind: deps.authKind,
    tenantId,
  };

  const siteRes = await http.get(
    `${G}/sites/${args.site}?$select=id,webUrl,displayName`,
    gs,
  );
  const siteBody = (siteRes.body ?? {}) as Record<string, unknown>;
  const webUrl =
    typeof siteBody.webUrl === "string"
      ? siteBody.webUrl.replace(/\/$/, "")
      : "";
  const site = {
    status: siteRes.status,
    error: siteRes.error,
    id: siteBody.id,
    webUrl,
  };
  if (siteRes.status !== 200 || !webUrl) {
    return { ...header, site, ...notRun(args, "site could not be read") };
  }
  const siteHost = new URL(webUrl).hostname;
  http.allowHost(siteHost);
  const spScope = `https://${siteHost}/.default`;

  // Drive and items.
  let driveId = args.drive;
  let driveError: string | undefined;
  if (!driveId) {
    const d = await http.get(
      `${G}/sites/${args.site}/drive?$select=id,name`,
      gs,
    );
    driveId = (d.body as { id?: string } | undefined)?.id;
    driveError = d.error;
  }
  const items: {
    id: string;
    name?: unknown;
    status: number;
    error?: string;
  }[] = [];
  if (driveId && args.items.length > 0) {
    for (const id of args.items) {
      const r = await http.get(
        `${G}/drives/${enc(driveId)}/items/${enc(id)}?$select=id,name,webUrl`,
        gs,
      );
      items.push({
        id,
        name: (r.body as Record<string, unknown>)?.name,
        status: r.status,
        error: r.error,
      });
    }
  } else if (driveId) {
    const r = await http.get(
      `${G}/drives/${enc(driveId)}/root/children?$select=id,name,webUrl&$top=${args.limit}`,
      gs,
    );
    const value = (
      (r.body as { value?: Record<string, unknown>[] })?.value ?? []
    ).slice(0, args.limit);
    for (const v of value)
      items.push({ id: String(v.id), name: v.name, status: 200 });
    if (r.status !== 200) driveError = r.error ?? `HTTP ${r.status}`;
  }

  // Q1: item permissions.
  const q1Items: {
    itemId: string;
    name?: unknown;
    status: number;
    error?: string;
    permissions: MappedPermission[];
    raw: Record<string, unknown>[];
  }[] = [];
  for (const item of items) {
    if (!driveId || item.status !== 200) {
      q1Items.push({
        itemId: item.id,
        status: item.status,
        error: item.error,
        permissions: [],
        raw: [],
      });
      continue;
    }
    const c = await collect(
      http,
      `${G}/drives/${enc(driveId)}/items/${enc(item.id)}/permissions`,
      gs,
    );
    q1Items.push({
      itemId: item.id,
      name: item.name,
      status: c.status,
      error: c.error,
      permissions:
        c.status === 200
          ? c.values.map((p) => mapGraphPermission(p, tenantId))
          : [],
      raw: c.values,
    });
  }

  // Q2: SharePoint REST site-group membership with an app-only token.
  const listed = await collect(
    http,
    `${webUrl}/_api/web/sitegroups?$select=Id,Title`,
    spScope,
    SP_REST,
  );
  const groupIds = [
    ...new Set([
      ...q1Items.flatMap((i) =>
        i.permissions.flatMap((p) =>
          p.siteGroupId === undefined ? [] : [p.siteGroupId],
        ),
      ),
      ...args.siteGroups,
    ]),
  ];
  const groups: {
    id: number;
    status: number;
    error?: string;
    raw: Record<string, unknown>[];
  }[] = [];
  for (const id of groupIds) {
    const c = await collect(
      http,
      `${webUrl}/_api/web/sitegroups/getbyid(${id})/users`,
      spScope,
      SP_REST,
    );
    groups.push({ id, status: c.status, error: c.error, raw: c.values });
  }

  // Q3: how members appear, and whether each maps to a D-39 principal.
  const rawMembers = groups.flatMap((g) =>
    g.raw.map((m) => ({ groupId: g.id, m })),
  );
  const upns = [
    ...new Set(
      rawMembers.flatMap(({ m }) => {
        const c = classifyLoginName(String(m.LoginName ?? ""));
        const unmapped =
          mapSiteGroupMember(m, tenantId, new Map()).principal === null;
        return (c.kind === "user" || c.kind === "guest") && unmapped
          ? [c.value!.toLowerCase()]
          : [];
      }),
    ),
  ].slice(0, MAX_UPN_LOOKUPS);
  const upnToOid = new Map<string, string>();
  const upnLookups: { upn: string; status: number; error?: string }[] = [];
  for (const upn of upns) {
    const r = await http.get(`${G}/users/${enc(upn)}?$select=id`, gs);
    const id = (r.body as { id?: unknown } | undefined)?.id;
    if (r.status === 200 && isGuid(id)) upnToOid.set(upn, id);
    upnLookups.push({ upn, status: r.status, error: r.error });
  }
  const members: (MappedMember & { groupId: number; fields: string[] })[] =
    rawMembers.map(({ groupId, m }) => ({
      groupId,
      fields: Object.keys(m).sort(),
      ...mapSiteGroupMember(m, tenantId, upnToOid),
    }));

  const q4 = await probeDelta(args, deps, driveId);
  const q5 = await probeGroups(args, deps);

  const claimKinds: Partial<Record<ClaimKind, number>> = {};
  for (const m of members)
    claimKinds[m.claimKind] = (claimKinds[m.claimKind] ?? 0) + 1;
  const userObjectIdFields = [
    ...new Set(
      members
        .filter((m) => m.claimKind === "user" || m.claimKind === "guest")
        .flatMap((m) => m.guidFields),
    ),
  ];

  return {
    ...header,
    site,
    drive: { id: driveId, error: driveError },
    q1: { items: q1Items },
    q2: {
      listedGroups: {
        status: listed.status,
        error: listed.error,
        raw: listed.values,
      },
      groups,
    },
    q3: { members, upnLookups },
    q4,
    q5,
    verdicts: {
      q1: {
        permissionsReadable:
          q1Items.length === 0 ? null : q1Items.every((i) => i.status === 200),
        completeness: "compare with Manage access",
      },
      q2: {
        authKind: deps.authKind,
        restAccepted:
          groups.length === 0 ? null : groups.every((g) => g.status === 200),
      },
      q3: {
        claimKinds,
        userObjectIdFields,
        upnLookupsOk: upnLookups.filter((u) => u.status === 200).length,
      },
      q4: {
        permissionChangeInDelta:
          q4.mode === "compare" ? (q4.changedItemSeen ?? null) : null,
      },
      q5: q5.ran
        ? { works: q5.status === 200, groupCount: q5.groupCount }
        : { works: null, groupCount: null },
    },
  };
}

export type ProbeReport = Awaited<ReturnType<typeof runProbe>>;

function enc(segment: string): string {
  return encodeURIComponent(segment);
}

/**
 * Q4. Without --delta-link: take a baseline cursor (`token=latest`). With it:
 * read what changed since, and say whether --changed-item is among it. Never
 * sends `Prefer: deltashowsharingchanges` — the question is whether a
 * permission-only change shows up without it.
 */
export interface DeltaResult {
  mode: "baseline" | "compare";
  status: number;
  error?: string;
  /** compare mode: ids of the items the delta page returned. */
  itemIds?: string[];
  changedItemSeen?: boolean;
  /** A sync cursor, not a credential; redacted in the default output. */
  nextDeltaLink?: string;
}

async function probeDelta(
  args: ProbeArgs,
  deps: ProbeDeps,
  driveId: string | undefined,
): Promise<DeltaResult> {
  const { http, graph } = deps;
  if (!args.deltaLink) {
    if (!driveId) return { mode: "baseline", status: 0, error: "no drive" };
    const c = await collect(
      http,
      `${graph.graphBaseUrl}/drives/${enc(driveId)}/root/delta?token=latest`,
      graph.graphScope,
    );
    return {
      mode: "baseline",
      status: c.status,
      error: c.error,
      nextDeltaLink: c.deltaLink,
    };
  }
  if (
    new URL(args.deltaLink).hostname !== new URL(graph.graphBaseUrl).hostname
  ) {
    return {
      mode: "compare",
      status: 0,
      error: "--delta-link is not on the Graph host",
    };
  }
  const c = await collect(http, args.deltaLink, graph.graphScope);
  const itemIds = c.values.map((v) => String(v.id));
  return {
    mode: "compare",
    status: c.status,
    error: c.error,
    itemIds,
    changedItemSeen: args.changedItem
      ? itemIds.includes(args.changedItem)
      : undefined,
    nextDeltaLink: c.deltaLink,
  };
}

/** Q5: transitive group ids for one user, app-only, with paging. */
async function probeGroups(args: ProbeArgs, deps: ProbeDeps) {
  if (!args.user) return { ran: false as const, reason: "pass --user <oid>" };
  const { http, graph } = deps;
  const c = await collect(
    http,
    `${graph.graphBaseUrl}/users/${args.user}/transitiveMemberOf/microsoft.graph.group?$select=id&$top=999`,
    graph.graphScope,
  );
  return {
    ran: true as const,
    status: c.status,
    error: c.error,
    groupCount: c.values.length,
    pages: c.pages,
  };
}

function notRun(args: ProbeArgs, reason: string) {
  return {
    q1: { items: [] },
    q2: { groups: [] },
    q3: { members: [], upnLookups: [] },
    q4: {
      mode: args.deltaLink ? "compare" : "baseline",
      status: 0,
      error: reason,
    } satisfies DeltaResult as DeltaResult,
    q5: { ran: false as const, reason },
    verdicts: {
      q1: {
        permissionsReadable: null,
        completeness: "compare with Manage access",
      },
      q2: { authKind: null, restAccepted: null },
      q3: { claimKinds: {}, userObjectIdFields: [], upnLookupsOk: 0 },
      q4: { permissionChangeInDelta: null },
      q5: { works: null, groupCount: null },
    },
  };
}
