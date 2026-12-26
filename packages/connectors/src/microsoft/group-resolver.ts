import { z } from "zod";
import {
  GroupResolutionError,
  type CallerDirectoryFacts,
  type GraphEndpoints,
  type GroupResolver,
} from "@rag/core";
import type { TokenProvider } from "./token-provider.js";

/**
 * Resolves a caller's directory facts from Microsoft Graph for per-document
 * ACLs (D-39). Server-side only: group ids come from `transitiveMemberOf`,
 * every page, never from a token's `groups` claim (which Entra omits past 200
 * groups). Any failure (token, network, timeout, non-2xx, malformed body, an
 * off-domain link, too many pages) throws `GroupResolutionError`, so the
 * request fails with HTTP 503 instead of running with a guessed or partial
 * principal set.
 *
 * Graph calls (application permissions `GroupMember.Read.All` and
 * `User.Read.All` on the Graph app):
 *   GET {graphBaseUrl}/users/{oid}?$select=userType
 *   GET {graphBaseUrl}/users/{oid}/transitiveMemberOf?$select=id&$top=999
 *       following `@odata.nextLink`, keeping `#microsoft.graph.group` entries.
 * The `/microsoft.graph.group` cast segment is not used: Graph documents it as
 * an advanced query (ConsistencyLevel: eventual), served from an index that
 * can lag directory changes, which would delay a revoked membership.
 */
export interface GraphGroupResolverOptions {
  /** How long a resolved answer is reused (ACL_GROUP_CACHE_SECONDS); 0 = never. */
  cacheSeconds: number;
  /** The directory's tenant id (MS_TENANT_ID), reported as `tenantId`. */
  tenantId: string;
  /** Test seams. */
  fetch?: typeof fetch;
  now?: () => number;
  /** Per Graph request. Default 10 s. */
  timeoutMs?: number;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GROUP_TYPE = "#microsoft.graph.group";
/** 999 per page: 100 pages is ~100k memberships, far past any real user. */
const MAX_PAGES = 100;
/** Bounds the cache against a flood of distinct callers. */
const MAX_CACHE_ENTRIES = 10_000;
const DEFAULT_TIMEOUT_MS = 10_000;

const UserBody = z.object({ userType: z.string().nullish() });
const MemberPage = z.object({
  value: z.array(
    z.object({ "@odata.type": z.string().optional(), id: z.string() }),
  ),
  "@odata.nextLink": z.string().optional(),
});

export function createGraphGroupResolver(
  provider: TokenProvider,
  endpoints: GraphEndpoints,
  opts: GraphGroupResolverOptions,
): GroupResolver {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ttlMs = opts.cacheSeconds * 1000;
  const graphHost = new URL(endpoints.graphBaseUrl).hostname;
  const cache = new Map<
    string,
    { facts: CallerDirectoryFacts; until: number }
  >();
  const inFlight = new Map<string, Promise<CallerDirectoryFacts>>();

  /** GET one Graph URL; `null` only for a 404. Everything else non-2xx throws. */
  async function getJson(url: string): Promise<unknown | null> {
    let token: string;
    try {
      token = await provider(endpoints.graphScope);
    } catch (err) {
      throw new GroupResolutionError("graph token could not be acquired", {
        cause: err,
      });
    }
    let res: Response;
    try {
      res = await doFetch(url, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new GroupResolutionError("graph could not be reached", {
        cause: err,
      });
    }
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new GroupResolutionError(`graph returned HTTP ${res.status}`);
    }
    try {
      return await res.json();
    } catch (err) {
      throw new GroupResolutionError("graph returned a non-JSON body", {
        cause: err,
      });
    }
  }

  /** Only Graph's own host over https may receive the token. */
  function checkedLink(link: string): string {
    let parsed: URL;
    try {
      parsed = new URL(link);
    } catch {
      throw new GroupResolutionError("graph returned a malformed nextLink");
    }
    if (parsed.protocol !== "https:" || parsed.hostname !== graphHost) {
      throw new GroupResolutionError("graph returned an off-domain nextLink");
    }
    return parsed.toString();
  }

  async function readGroups(oid: string): Promise<string[]> {
    const ids = new Set<string>();
    let url: string | undefined =
      `${endpoints.graphBaseUrl}/users/${oid}/transitiveMemberOf?$select=id&$top=999`;
    for (let page = 0; url !== undefined; page++) {
      if (page >= MAX_PAGES) {
        throw new GroupResolutionError(
          "graph membership exceeded the page cap",
        );
      }
      const body = await getJson(url);
      const parsed = MemberPage.safeParse(body);
      if (!parsed.success) {
        throw new GroupResolutionError("graph returned a malformed page");
      }
      for (const entry of parsed.data.value) {
        if (entry["@odata.type"] !== GROUP_TYPE) continue;
        if (!GUID.test(entry.id)) {
          throw new GroupResolutionError("graph returned a non-GUID group id");
        }
        ids.add(entry.id.toLowerCase());
      }
      const next = parsed.data["@odata.nextLink"];
      url = next === undefined ? undefined : checkedLink(next);
    }
    return [...ids];
  }

  async function read(oid: string): Promise<CallerDirectoryFacts> {
    // Stamped before the first Graph call: the answer is no newer than this.
    const resolvedAt = now();
    const user = await getJson(
      `${endpoints.graphBaseUrl}/users/${oid}?$select=userType`,
    );
    // Not in this directory (an app's object id, or another tenant's user):
    // a definitive answer, so no groups and no tenant principal.
    if (user === null) {
      return {
        groupIds: [],
        tenantMember: false,
        tenantId: opts.tenantId,
        resolvedAt,
      };
    }
    const parsed = UserBody.safeParse(user);
    if (!parsed.success) {
      throw new GroupResolutionError("graph returned a malformed user");
    }
    const groupIds = await readGroups(oid);
    return {
      groupIds,
      // Only an explicit Member is "in the tenant": Guest, a missing value or
      // anything new gets no tenant: principal (fail closed).
      tenantMember: parsed.data.userType === "Member",
      tenantId: opts.tenantId,
      resolvedAt,
    };
  }

  function remember(oid: string, facts: CallerDirectoryFacts): void {
    if (ttlMs <= 0) return;
    const at = now();
    if (cache.size >= MAX_CACHE_ENTRIES) {
      for (const [key, entry] of cache) {
        if (entry.until <= at) cache.delete(key);
      }
      while (cache.size >= MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    }
    // Expires cacheSeconds after the read, the same deadline an MCP session
    // holding these facts gets (isSessionScopeStale).
    cache.set(oid, { facts, until: facts.resolvedAt + ttlMs });
  }

  return {
    async resolve(rawOid: string): Promise<CallerDirectoryFacts> {
      if (!GUID.test(rawOid)) {
        throw new GroupResolutionError("caller object id is not a GUID");
      }
      const oid = rawOid.toLowerCase();
      const hit = cache.get(oid);
      if (hit && hit.until > now()) return hit.facts;
      cache.delete(oid);

      const pending = inFlight.get(oid);
      if (pending) return pending;
      const job = read(oid)
        .then((facts) => {
          remember(oid, facts);
          return facts;
        })
        .finally(() => inFlight.delete(oid));
      inFlight.set(oid, job);
      return job;
    },
  };
}
