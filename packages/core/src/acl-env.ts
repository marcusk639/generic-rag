import { ValidationError } from "./errors.js";

/**
 * Per-document ACL settings (D-39), read from env. Split out of `config.ts`
 * (which is near the 800-line cap); the schema in `config-schema.ts` checks
 * the numbers.
 *
 *   ACL_ENFORCEMENT          `true` | `false` (default). When true the API and
 *                            MCP resolve each caller's directory groups from
 *                            Microsoft Graph so `document`-mode rows can be
 *                            matched; false leaves every scoped caller with
 *                            source-mode documents only.
 *   ACL_GROUP_CACHE_SECONDS  How long a caller's resolved groups are reused
 *                            (default 300, min 30, max 900). A revoked group
 *                            membership can outlive its revocation by at most
 *                            this long, in a fresh request and in an open MCP
 *                            session alike (sessions holding directory
 *                            principals are retired at this age).
 *   ACL_REFRESH_CRON         5-field crontab for the worker's scheduled ACL
 *                            refresh (default every 30 minutes). A grant
 *                            revoked in SharePoint is served for at most one
 *                            interval (plus the run's own length).
 *   ACL_REFRESH_TZ           IANA time zone it is evaluated in (default UTC).
 */
export function aclFromEnv(env: NodeJS.ProcessEnv): {
  enabled: boolean;
  groupCacheSeconds: number | undefined;
  refreshCron: string | undefined;
  refreshTz: string | undefined;
} {
  const raw = env.ACL_ENFORCEMENT;
  if (raw !== undefined && raw !== "" && raw !== "true" && raw !== "false") {
    throw new ValidationError("ACL_ENFORCEMENT must be true or false");
  }
  const cache = env.ACL_GROUP_CACHE_SECONDS;
  return {
    enabled: raw === "true",
    groupCacheSeconds: cache ? Number(cache) : undefined,
    refreshCron: env.ACL_REFRESH_CRON?.trim() || undefined,
    refreshTz: env.ACL_REFRESH_TZ?.trim() || undefined,
  };
}

/** True when `tz` names a time zone this runtime's Intl knows (IANA, or UTC). */
export function isIanaTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Enforcement needs Graph credentials to read groups, and a GUID tenant id,
 * because the tenant id becomes the `tenant:<tid>` principal. Refused at
 * startup rather than degraded to "no groups".
 */
export function assertAclConfig(cfg: {
  acl: { enabled: boolean };
  microsoft?: { tenantId: string };
}): void {
  if (!cfg.acl.enabled) return;
  if (!cfg.microsoft) {
    throw new ValidationError(
      "ACL_ENFORCEMENT=true requires Microsoft Graph credentials " +
        "(MS_TENANT_ID, MS_CLIENT_ID and MS_AUTH or MS_CLIENT_SECRET) on the " +
        "api and mcp services, to read callers' group memberships.",
    );
  }
  if (!GUID.test(cfg.microsoft.tenantId)) {
    throw new ValidationError(
      "ACL_ENFORCEMENT=true requires MS_TENANT_ID to be the tenant's GUID, " +
        "not a domain name: it becomes the tenant: ACL principal.",
    );
  }
}
