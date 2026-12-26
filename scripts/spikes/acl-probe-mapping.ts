/**
 * Pure helpers for the SharePoint ACL probe (Task B0): classify SharePoint
 * claims, map Graph permissions and site-group members to the D-39 principal
 * strings, and redact a report before it is pasted anywhere.
 *
 * The mapping here is the plan's ASSUMED mapping (D-39), written down so the
 * live run can confirm or refute it. It is not shipped code: Task B4 owns the
 * production mapper and must follow what the live run shows.
 */

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GUID_ANYWHERE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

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
  /** UPN for users and guests, object/tenant id for groups and the tenant. */
  value?: string;
}

export function isGuid(value: unknown): value is string {
  return typeof value === "string" && GUID.test(value);
}

/** Classifies a SharePoint `LoginName` claim string. */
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

/** The principal D-39 assumes for a claim that carries its own id. */
function principalForClaim(c: ClaimClass, tenantId: string): string | null {
  switch (c.kind) {
    case "entra-group":
    case "entra-security-group":
      return `group:${c.value!.toLowerCase()}`;
    case "everyone-except-external":
      return c.value!.toLowerCase() === tenantId.toLowerCase()
        ? `tenant:${c.value!.toLowerCase()}`
        : null;
    default:
      return null;
  }
}

export interface MappedPermission {
  id: string;
  roles: string[];
  inherited: boolean;
  /** Which field the grant came from, e.g. `grantedToV2.user`. */
  source: string;
  linkScope?: string;
  siteGroupId?: number;
  claimKind?: ClaimKind;
  principals: string[];
  note?: string;
}

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined;

/** Maps one identitySet (user / group / siteUser / siteGroup / application). */
function mapIdentity(
  set: Obj,
  tenantId: string,
): Pick<
  MappedPermission,
  "source" | "principals" | "siteGroupId" | "claimKind" | "note"
> {
  const user = asObj(set.user);
  if (isGuid(user?.id)) {
    return { source: "user", principals: [`user:${user.id.toLowerCase()}`] };
  }
  const group = asObj(set.group);
  if (isGuid(group?.id)) {
    return { source: "group", principals: [`group:${group.id.toLowerCase()}`] };
  }
  const siteGroup = asObj(set.siteGroup);
  if (siteGroup && siteGroup.id !== undefined) {
    return {
      source: "siteGroup",
      principals: [],
      siteGroupId: Number(siteGroup.id),
      note: "site group: expand through SharePoint REST (Q2)",
    };
  }
  const siteUser = asObj(set.siteUser);
  if (typeof siteUser?.loginName === "string") {
    const claim = classifyLoginName(siteUser.loginName);
    const principal = principalForClaim(claim, tenantId);
    return {
      source: "siteUser",
      principals: principal ? [principal] : [],
      claimKind: claim.kind,
      ...(principal ? {} : { note: `unmapped siteUser claim (${claim.kind})` }),
    };
  }
  if (asObj(set.application)) {
    return { source: "application", principals: [], note: "unmapped app" };
  }
  return { source: "unknown", principals: [], note: "unmapped identity" };
}

/** Maps one Graph `permission` resource under the D-39 assumptions. */
export function mapGraphPermission(
  perm: Obj,
  tenantId: string,
): MappedPermission {
  const base = {
    id: String(perm.id ?? ""),
    roles: Array.isArray(perm.roles) ? perm.roles.map(String) : [],
    inherited: asObj(perm.inheritedFrom) !== undefined,
  };
  const link = asObj(perm.link);
  if (link) {
    const linkScope = String(link.scope ?? "unknown");
    if (linkScope === "anonymous" || linkScope === "organization") {
      return {
        ...base,
        source: "link",
        linkScope,
        principals: [],
        note: `ignored: ${linkScope} sharing link (D-39)`,
      };
    }
    const sets = Array.isArray(perm.grantedToIdentitiesV2)
      ? perm.grantedToIdentitiesV2
      : Array.isArray(perm.grantedToIdentities)
        ? perm.grantedToIdentities
        : [];
    const mapped = sets.map((s) => mapIdentity(asObj(s) ?? {}, tenantId));
    return {
      ...base,
      source: "link.grantedToIdentitiesV2",
      linkScope,
      principals: mapped.flatMap((m) => m.principals),
      ...(mapped.some((m) => m.principals.length === 0)
        ? { note: "some link identities unmapped" }
        : {}),
    };
  }
  const granted = asObj(perm.grantedToV2) ?? asObj(perm.grantedTo);
  if (!granted) {
    return { ...base, source: "none", principals: [], note: "unmapped grant" };
  }
  const field = asObj(perm.grantedToV2) ? "grantedToV2" : "grantedTo";
  const m = mapIdentity(granted, tenantId);
  return { ...base, ...m, source: `${field}.${m.source}` };
}

export interface MappedMember {
  loginName: string;
  claimKind: ClaimKind;
  principal: string | null;
  basis: "claim" | "object-id-field" | "upn-lookup" | "unmapped";
  guidFields: string[];
}

/**
 * Maps one SharePoint REST site-group member. A user maps only through an
 * Entra object id: a GUID field on the member (if Q3 shows one exists) or a
 * Graph UPN lookup (`upnToOid`). A bare UPN is never a principal.
 */
export function mapSiteGroupMember(
  member: Obj,
  tenantId: string,
  upnToOid: ReadonlyMap<string, string>,
): MappedMember {
  const loginName = String(member.LoginName ?? "");
  const claim = classifyLoginName(loginName);
  const guidFields = findGuidFields(member);
  const base = { loginName, claimKind: claim.kind, guidFields };
  const fromClaim = principalForClaim(claim, tenantId);
  if (fromClaim) return { ...base, principal: fromClaim, basis: "claim" };
  if (claim.kind === "user" || claim.kind === "guest") {
    const field = guidFields.find((p) => /aadobjectid/i.test(p));
    const fieldValue = field ? readPath(member, field) : undefined;
    if (isGuid(fieldValue)) {
      return {
        ...base,
        principal: `user:${fieldValue.toLowerCase()}`,
        basis: "object-id-field",
      };
    }
    const oid = upnToOid.get(claim.value!.toLowerCase());
    if (isGuid(oid)) {
      return {
        ...base,
        principal: `user:${oid.toLowerCase()}`,
        basis: "upn-lookup",
      };
    }
  }
  return { ...base, principal: null, basis: "unmapped" };
}

function readPath(obj: Obj, path: string): unknown {
  return path.split(".").reduce<unknown>((acc, key) => asObj(acc)?.[key], obj);
}

/** Dotted paths of every field whose value is a GUID (Q3: is there an oid?). */
export function findGuidFields(obj: Obj, prefix = ""): string[] {
  return Object.entries(obj).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isGuid(value)) return [path];
    const child = asObj(value);
    return child ? findGuidFields(child, path) : [];
  });
}

const EMAIL = /[A-Za-z0-9._%+#-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IS_EMAIL = /[A-Za-z0-9._%+#-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const SP_HOST = /[a-z0-9-]+\.sharepoint(?:-df)?\.(?:com|us)/i;
/** A SharePoint URL: host, then the path up to a query, fragment or quote. */
const SP_URL = new RegExp(`https://${SP_HOST.source}([^\\s"'?#]*)`, "gi");
const NAME_KEYS = new Set([
  "displayName",
  "Title",
  "title",
  "name",
  "Email",
  "email",
  "UserPrincipalName",
  "userPrincipalName",
]);
const URL_KEYS = new Set(["webUrl", "Url", "url", "siteUrl", "webURL"]);

/**
 * Redacts a probe report for the spike doc and test fixtures. GUIDs, emails
 * and names are replaced by stable placeholders, so the same id still lines
 * up across sections (a `tenant:` principal still names the redacted tenant).
 * Delta cursors are masked; claim prefixes and structure are kept.
 */
export function redactReport(report: unknown): unknown {
  const guids = new Map<string, string>();
  const emails = new Map<string, string>();
  const names = new Map<string, string>();
  const urls = new Map<string, string>();
  const stable = (
    m: Map<string, string>,
    k: string,
    make: (n: number) => string,
  ) => {
    const existing = m.get(k);
    if (existing) return existing;
    const v = make(m.size + 1);
    m.set(k, v);
    return v;
  };
  const guid = (g: string) =>
    stable(
      guids,
      g.toLowerCase(),
      (n) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`,
    );
  // A site or file path names the site and the file, so it is replaced; a
  // REST path (`/_api/...`) is kept, because it only names the call.
  const spUrl = (_m: string, path: string): string => {
    const api = path.indexOf("/_api/");
    const kept =
      api >= 0
        ? path.slice(api)
        : stable(urls, path.toLowerCase(), (n) => `/<url ${n}>`);
    return `https://example.sharepoint.com${kept}`;
  };
  const scrub = (s: string): string =>
    s
      .replace(/([?&](?:token|\$skiptoken|\$deltatoken)=)[^&]+/gi, "$1<cursor>")
      .replace(SP_URL, spUrl)
      .replace(GUID_ANYWHERE, guid)
      .replace(EMAIL, (e) =>
        stable(emails, e.toLowerCase(), (n) => `user${n}@example.invalid`),
      )
      .replace(new RegExp(SP_HOST.source, "gi"), "example.sharepoint.com");
  const walk = (value: unknown, key?: string): unknown => {
    if (typeof value === "string") {
      if (key && NAME_KEYS.has(key) && !IS_EMAIL.test(value)) {
        return stable(names, value, (n) => `<name ${n}>`);
      }
      if (key && URL_KEYS.has(key)) {
        return stable(
          urls,
          value,
          (n) => `https://example.sharepoint.com/<url ${n}>`,
        );
      }
      return scrub(value);
    }
    if (Array.isArray(value)) return value.map((v) => walk(v));
    const obj = asObj(value);
    if (!obj) return value;
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [k, walk(v, k)]),
    );
  };
  return walk(report);
}
