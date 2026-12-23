import { groupPrincipal, tenantPrincipal, userPrincipal } from "@rag/core";
import type { Logger } from "pino";
import type { TokenProvider } from "../microsoft/token-provider.js";
import { createRetryPolicy, type RetryPolicy } from "../util/retry.js";

/**
 * SharePoint site groups (Owners, Members, Visitors and custom groups) are
 * expanded at ingestion through SharePoint REST, because Graph v1.0 cannot
 * list classic site-group members (D-39: site groups are never stored).
 *
 * PROVISIONAL MAPPING. The B0 live probe has not run, so how members appear
 * (Q3) is the D-39 reading, not an observed one:
 *   - user / guest (`i:0#.f|membership|<upn>`) → `user:<oid>` ONLY through a
 *     GUID object id on the member (`AadObjectId.NameId`); a UPN is never a
 *     principal, so a user without one makes the group unresolvable.
 *   - Entra / Microsoft 365 group (`c:0o.c|federateddirectoryclaimprovider|<id>`)
 *     and security group (`c:0t.c|tenant|<id>`) → `group:<id>`.
 *   - "Everyone except external users" of OUR tenant → `tenant:<tid>`.
 *   - Ignored, because mapping them would widen access or grants nobody who
 *     can call us: group owners (`<id>_o`), "Everyone", apps, the system
 *     account, another tenant's everyone-except-external claim.
 *   - Anything else (an unknown claim, a malformed member) is unmappable and
 *     the whole group is unresolvable, so the document is unreadable.
 */

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** SharePoint Online hosts: commercial/GCC, GCC High, DoD. */
const SHAREPOINT_HOST_SUFFIXES = [
  ".sharepoint.com",
  ".sharepoint.us",
  ".sharepoint-mil.us",
] as const;

export const SITE_GROUP_TIMEOUT_MS = 30_000;
const MAX_PAGES = 50;

export type ClaimKind =
  | "user"
  | "guest"
  | "entra-group"
  | "entra-group-owners"
  | "entra-security-group"
  | "everyone-except-external"
  | "everyone"
  | "app"
  | "system"
  | "unknown";

export interface ClaimClass {
  kind: ClaimKind;
  /** UPN for users and guests; object or tenant id for the others. */
  value?: string;
}

const isGuid = (v: unknown): v is string =>
  typeof v === "string" && GUID.test(v);

type Json = Record<string, unknown>;
const asObj = (v: unknown): Json | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Json)
    : undefined;

/** Classifies a SharePoint `LoginName` claim string (same rules as the B0 probe). */
export function classifyLoginName(loginName: string): ClaimClass {
  const membership = /^i:0#\.f\|membership\|(.+)$/i.exec(loginName);
  if (membership?.[1]) {
    const upn = membership[1];
    return { kind: upn.includes("#ext#") ? "guest" : "user", value: upn };
  }
  const fdcp = /^c:0o\.c\|federateddirectoryclaimprovider\|([^|]+)$/i.exec(
    loginName,
  );
  if (fdcp?.[1]) {
    const raw = fdcp[1];
    if (raw.endsWith("_o") && isGuid(raw.slice(0, -2))) {
      return { kind: "entra-group-owners", value: raw.slice(0, -2) };
    }
    if (isGuid(raw)) return { kind: "entra-group", value: raw };
  }
  const tenantClaim = /^c:0t\.c\|tenant\|([^|]+)$/i.exec(loginName);
  if (tenantClaim?.[1] && isGuid(tenantClaim[1])) {
    return { kind: "entra-security-group", value: tenantClaim[1] };
  }
  const grid = /^c:0-\.f\|rolemanager\|spo-grid-all-users\/([^|]+)$/i.exec(
    loginName,
  );
  if (grid?.[1] && isGuid(grid[1])) {
    return { kind: "everyone-except-external", value: grid[1] };
  }
  if (/^c:0\(\.s\|true$/i.test(loginName)) return { kind: "everyone" };
  if (/^i:0i\.t\|ms\.sp\.ext\|/i.test(loginName)) return { kind: "app" };
  if (/^sharepoint\\system$/i.test(loginName)) return { kind: "system" };
  return { kind: "unknown" };
}

export type ClaimMapping =
  | { kind: "principal"; principal: string }
  /** Grants nobody we serve, or would widen access if mapped: skipped. */
  | { kind: "ignored" }
  /** Cannot be mapped without guessing: the reading must fail closed. */
  | { kind: "unmappable" };

/**
 * Maps a claim that carries its own id. Users and guests need an object id
 * from elsewhere (`oid`), never their UPN.
 */
export function mapClaim(
  claim: ClaimClass,
  tenantId: string,
  oid?: unknown,
): ClaimMapping {
  switch (claim.kind) {
    case "user":
    case "guest":
      return isGuid(oid)
        ? { kind: "principal", principal: userPrincipal(oid) }
        : { kind: "unmappable" };
    case "entra-group":
    case "entra-security-group":
      return { kind: "principal", principal: groupPrincipal(claim.value!) };
    case "everyone-except-external":
      return claim.value!.toLowerCase() === tenantId.toLowerCase()
        ? { kind: "principal", principal: tenantPrincipal(claim.value!) }
        : { kind: "ignored" };
    case "entra-group-owners":
    case "everyone":
    case "app":
    case "system":
      return { kind: "ignored" };
    default:
      return { kind: "unmappable" };
  }
}

/** The Entra object id SharePoint REST reports for a user, if any. */
function memberObjectId(member: Json): unknown {
  const raw = member.AadObjectId;
  return typeof raw === "string" ? raw : asObj(raw)?.NameId;
}

/** Maps one SharePoint REST site-group member. */
export function mapSiteGroupMember(
  member: unknown,
  tenantId: string,
): ClaimMapping {
  const m = asObj(member);
  if (!m || typeof m.LoginName !== "string") return { kind: "unmappable" };
  return mapClaim(classifyLoginName(m.LoginName), tenantId, memberObjectId(m));
}

/** Expands a SharePoint site group into principal strings. */
export interface SiteGroupExpander {
  /** Sorted, de-duplicated principals; `null` means unresolvable. */
  expand(siteWebUrl: string, groupId: number): Promise<string[] | null>;
}

export interface SiteGroupExpanderOptions {
  /** This deployment's tenant (GUID): only its everyone-except-external maps. */
  tenantId: string;
  fetch?: typeof fetch;
  retry?: RetryPolicy;
  timeoutMs?: number;
  log?: Pick<Logger, "warn">;
}

/** `https://<sharepoint host>/<path>` without a trailing slash, or null. */
function siteBase(siteWebUrl: string): URL | null {
  let url: URL;
  try {
    url = new URL(siteWebUrl);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    !SHAREPOINT_HOST_SUFFIXES.some(
      (s) => host.endsWith(s) && host.length > s.length,
    )
  ) {
    return null;
  }
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

/**
 * SharePoint REST site-group expander. One per connector, and the worker
 * builds a connector per sync job, so results are cached per job. Only
 * successes are cached; concurrent expansions of one group share one read.
 * Every failure (token, HTTP status, throttling past the retry budget,
 * timeout, malformed body, off-domain link, unmappable member) is `null`.
 */
export function createSiteGroupExpander(
  provider: TokenProvider,
  opts: SiteGroupExpanderOptions,
): SiteGroupExpander {
  const fetchImpl = opts.fetch ?? fetch;
  const retry = opts.retry ?? createRetryPolicy();
  const timeoutMs = opts.timeoutMs ?? SITE_GROUP_TIMEOUT_MS;
  const cache = new Map<string, string[]>();
  const inflight = new Map<string, Promise<string[] | null>>();

  const fail = (groupId: number, reason: string): null => {
    opts.log?.warn(
      { marker: "sharepoint.site_group_unresolvable", groupId, reason },
      "sharepoint site group could not be expanded; its documents fail closed",
    );
    return null;
  };

  async function read(base: URL, groupId: number): Promise<string[] | null> {
    const scope = `https://${base.hostname}/.default`;
    const members: unknown[] = [];
    let next: string | undefined =
      `${base.href}/_api/web/sitegroups/getbyid(${groupId})/users`;
    for (let page = 0; next; page++) {
      if (page >= MAX_PAGES) return fail(groupId, "tooManyPages");
      const target = new URL(next);
      // Never send the SharePoint token anywhere but the site's own host.
      if (target.protocol !== "https:" || target.host !== base.host) {
        return fail(groupId, "offDomainLink");
      }
      let res: Response;
      try {
        res = await retry.send(async () =>
          fetchImpl(target.href, {
            headers: {
              Accept: "application/json;odata=nometadata",
              Authorization: `Bearer ${await provider(scope)}`,
            },
            redirect: "error",
            signal: AbortSignal.timeout(timeoutMs),
          }),
        );
      } catch (err) {
        const name = err instanceof Error ? err.name : "";
        return fail(groupId, name === "TimeoutError" ? "timeout" : "error");
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        return fail(groupId, `http${res.status}`);
      }
      let body: Json | undefined;
      try {
        body = asObj(await res.json());
      } catch {
        return fail(groupId, "malformedResponse");
      }
      if (!body || !Array.isArray(body.value)) {
        return fail(groupId, "malformedResponse");
      }
      members.push(...body.value);
      const link = body["odata.nextLink"] ?? body["@odata.nextLink"];
      if (link !== undefined && typeof link !== "string") {
        return fail(groupId, "malformedResponse");
      }
      try {
        next = link === undefined ? undefined : new URL(link, base).href;
      } catch {
        return fail(groupId, "malformedResponse");
      }
    }
    const principals = new Set<string>();
    for (const member of members) {
      const mapped = mapSiteGroupMember(member, opts.tenantId);
      if (mapped.kind === "unmappable")
        return fail(groupId, "unmappableMember");
      if (mapped.kind === "principal") principals.add(mapped.principal);
    }
    return [...principals].sort();
  }

  return {
    async expand(siteWebUrl, groupId) {
      if (!Number.isSafeInteger(groupId) || groupId < 0) return null;
      const base = siteBase(siteWebUrl);
      if (!base) return null;
      const key = `${base.href}|${groupId}`;
      const hit = cache.get(key);
      if (hit) return [...hit];
      const pending = inflight.get(key);
      if (pending) return pending.then((r) => (r ? [...r] : null));
      const promise = read(base, groupId)
        .then((r) => {
          if (r) cache.set(key, r);
          return r;
        })
        .finally(() => inflight.delete(key));
      inflight.set(key, promise);
      return promise.then((r) => (r ? [...r] : null));
    },
  };
}
