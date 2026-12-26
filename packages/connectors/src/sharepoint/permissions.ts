import {
  type AclReading,
  groupPrincipal,
  isAclPrincipal,
  userPrincipal,
} from "@rag/core";
import type { Logger } from "pino";
import type { GraphReader } from "./client.js";
import {
  classifyLoginName,
  mapClaim,
  type ClaimMapping,
  type SiteGroupExpander,
} from "./site-groups.js";

/**
 * Reading a SharePoint item's access list for D-39 through Microsoft Graph
 * v1.0 `GET /drives/{drive-id}/items/{item-id}/permissions`, without ever
 * downloading the item's content.
 *
 * PROVISIONAL MAPPING (B0 has not run; Q1 and Q3 are unanswered):
 *   - `grantedToV2.user` → `user:<oid>`; `grantedToV2.group` → `group:<oid>`.
 *   - `grantedToV2.siteGroup` → expanded through SharePoint REST
 *     (`site-groups.ts`); an unresolvable group makes the reading unreadable.
 *   - `grantedToV2.siteUser` → by its login-name claim (groups, and OUR
 *     tenant's "Everyone except external users" as `tenant:<tid>`).
 *   - Sharing links: `anonymous` and `organization` are ignored (they never
 *     widen access), `existingAccess` grants nothing new, `users` maps its
 *     `grantedToIdentitiesV2`. Any other scope is unmappable.
 *   - Skipped, because they grant nobody we serve: application grants, and
 *     any grant whose `expirationDateTime` has passed.
 *   - Roles are not distinguished: every role can read.
 *
 * Fail-closed, never a fallback: an HTTP error (403 included), throttling
 * past the Graph client's retries, a timeout, a malformed body, an unmappable
 * grant, an unresolvable site group or a tenant id that is not a GUID is
 * `unreadable`, which stores the document with zero entries. Only a complete
 * read is `resolved`, and a resolved list with zero principals (e.g. only
 * organization links) is visible to no scoped caller either.
 */
export const PERMISSIONS_TIMEOUT_MS = 30_000;
const MAX_PAGES = 20;

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Json = Record<string, unknown>;
const asObj = (v: unknown): Json | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Json)
    : undefined;

export interface ParsedPermissions {
  principals: string[];
  /** SharePoint site-group ids to expand (numeric, de-duplicated, sorted). */
  siteGroupIds: number[];
}

type Classified =
  ({ ok: true } & ParsedPermissions) | { ok: false; reason: string };

type IdentityMapping = ClaimMapping | { kind: "siteGroup"; id: number };

/** Maps one Graph identitySet (sharePointIdentitySet). */
function mapIdentity(set: Json, tenantId: string): IdentityMapping {
  const user = asObj(set.user);
  if (user) {
    return typeof user.id === "string" && GUID.test(user.id)
      ? { kind: "principal", principal: userPrincipal(user.id) }
      : { kind: "unmappable" };
  }
  const group = asObj(set.group);
  if (group) {
    return typeof group.id === "string" && GUID.test(group.id)
      ? { kind: "principal", principal: groupPrincipal(group.id) }
      : { kind: "unmappable" };
  }
  const siteGroup = asObj(set.siteGroup);
  if (siteGroup) {
    const raw = siteGroup.id;
    const id =
      typeof raw === "number"
        ? raw
        : typeof raw === "string" && /^\d{1,10}$/.test(raw)
          ? Number(raw)
          : NaN;
    return Number.isSafeInteger(id) && id >= 0
      ? { kind: "siteGroup", id }
      : { kind: "unmappable" };
  }
  const siteUser = asObj(set.siteUser);
  if (siteUser) {
    if (typeof siteUser.loginName !== "string") return { kind: "unmappable" };
    // A user claim carries only a UPN here; without `user.id` it cannot map.
    return mapClaim(classifyLoginName(siteUser.loginName), tenantId);
  }
  if (asObj(set.application)) return { kind: "ignored" };
  return { kind: "unmappable" };
}

/** The identity sets a permission grants, `null` for an unknown shape. */
function grantees(perm: Json): Json[] | "none" | null {
  const link = asObj(perm.link);
  if (link) {
    const scope = link.scope;
    if (scope === "anonymous" || scope === "organization") return "none";
    if (scope === "existingAccess") return "none";
    if (scope !== "users") return null;
    const sets = perm.grantedToIdentitiesV2 ?? perm.grantedToIdentities;
    if (!Array.isArray(sets) || sets.length === 0) return null;
    const objs = sets.map(asObj);
    return objs.every((o) => o !== undefined) ? (objs as Json[]) : null;
  }
  const granted = asObj(perm.grantedToV2) ?? asObj(perm.grantedTo);
  if (granted) return [granted];
  const sets = perm.grantedToIdentitiesV2;
  if (Array.isArray(sets) && sets.length > 0) {
    const objs = sets.map(asObj);
    return objs.every((o) => o !== undefined) ? (objs as Json[]) : null;
  }
  return null;
}

function classifyPermissions(
  body: unknown,
  tenantId: string,
  now: Date,
): Classified {
  const value = asObj(body)?.value;
  if (!Array.isArray(value))
    return { ok: false, reason: "malformedPermissions" };
  const principals = new Set<string>();
  const siteGroupIds = new Set<number>();
  for (const raw of value) {
    const perm = asObj(raw);
    if (!perm) return { ok: false, reason: "malformedPermissions" };
    const expires = perm.expirationDateTime;
    if (expires !== undefined && expires !== null) {
      const at = typeof expires === "string" ? Date.parse(expires) : NaN;
      if (Number.isNaN(at))
        return { ok: false, reason: "malformedPermissions" };
      if (at <= now.getTime()) continue;
    }
    const sets = grantees(perm);
    if (sets === null) return { ok: false, reason: "unmappableGrant" };
    if (sets === "none") continue;
    for (const set of sets) {
      const mapped = mapIdentity(set, tenantId);
      if (mapped.kind === "unmappable") {
        return { ok: false, reason: "unmappableGrant" };
      }
      if (mapped.kind === "principal") principals.add(mapped.principal);
      if (mapped.kind === "siteGroup") siteGroupIds.add(mapped.id);
    }
  }
  return {
    ok: true,
    principals: [...principals].sort(),
    siteGroupIds: [...siteGroupIds].sort((a, b) => a - b),
  };
}

/**
 * Parses one (or a concatenated) permissions collection body. Pure; `null`
 * when the body is malformed or holds a grant that cannot be mapped.
 */
export function parsePermissions(
  body: unknown,
  tenantId: string,
  now: Date = new Date(),
): ParsedPermissions | null {
  const c = classifyPermissions(body, tenantId, now);
  return c.ok
    ? { principals: c.principals, siteGroupIds: c.siteGroupIds }
    : null;
}

export interface ReadItemAclOptions {
  /** This deployment's Entra tenant id; anything but a GUID is unreadable. */
  tenantId: string;
  /**
   * The site's web URL for site-group expansion, or `null` when it cannot be
   * read. Called only when a site group is granted.
   */
  siteWebUrl: () => Promise<string | null>;
  log?: Pick<Logger, "warn">;
  now?: () => Date;
}

/** A short code for a failed Graph read: a status or an error class. */
function failureReason(err: unknown): string {
  const status = statusOf(err) ?? statusOf((err as { cause?: unknown })?.cause);
  if (status !== undefined) return `http${status}`;
  const name = err instanceof Error ? err.name : "";
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  return "error";
}

function statusOf(err: unknown): number | undefined {
  const s = (err as { status?: unknown } | null | undefined)?.status;
  return typeof s === "number" && Number.isFinite(s) ? s : undefined;
}

export async function readItemAcl(
  graph: GraphReader,
  siteGroups: SiteGroupExpander,
  driveId: string,
  itemId: string,
  opts: ReadItemAclOptions,
): Promise<AclReading> {
  const unreadable = (reason: string): AclReading => {
    // Ids and a fixed code only: never principals, URLs or content.
    opts.log?.warn(
      { marker: "sharepoint.acl_unreadable", driveId, itemId, reason },
      "sharepoint item permissions could not be read; the document fails closed",
    );
    return { kind: "unreadable", reason };
  };
  if (!GUID.test(opts.tenantId)) return unreadable("tenantNotConfigured");

  const values: unknown[] = [];
  let next: string | undefined =
    `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/permissions`;
  for (let page = 0; next; page++) {
    if (page >= MAX_PAGES) return unreadable("tooManyPages");
    let body: Json | undefined;
    try {
      body = asObj(
        await graph.getJson<unknown>(next, {
          timeoutMs: PERMISSIONS_TIMEOUT_MS,
        }),
      );
    } catch (err) {
      return unreadable(failureReason(err));
    }
    if (!body || !Array.isArray(body.value)) {
      return unreadable("malformedPermissions");
    }
    values.push(...body.value);
    const link = body["@odata.nextLink"];
    if (link !== undefined && typeof link !== "string") {
      return unreadable("malformedPermissions");
    }
    next = link;
  }

  const parsed = classifyPermissions(
    { value: values },
    opts.tenantId,
    opts.now?.() ?? new Date(),
  );
  if (!parsed.ok) return unreadable(parsed.reason);

  const principals = new Set(parsed.principals);
  if (parsed.siteGroupIds.length > 0) {
    const siteWebUrl = await opts.siteWebUrl();
    if (!siteWebUrl) return unreadable("siteUrlUnavailable");
    const expanded = await Promise.all(
      parsed.siteGroupIds.map((id) => siteGroups.expand(siteWebUrl, id)),
    );
    for (const members of expanded) {
      if (members === null) return unreadable("siteGroupUnresolvable");
      for (const p of members) principals.add(p);
    }
  }
  // B1 stores a resolved reading with ANY malformed principal as zero
  // entries; refuse it here so that case is logged with its ids.
  if ([...principals].some((p) => !isAclPrincipal(p))) {
    return unreadable("malformedPrincipal");
  }
  return { kind: "resolved", principals: [...principals].sort() };
}
