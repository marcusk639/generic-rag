import {
  ADMIN_SCOPE,
  GroupResolutionError,
  groupPrincipal,
  tenantPrincipal,
  userPrincipal,
  type AuthorizationScope,
  type CallerDirectoryFacts,
  type GroupResolver,
  type Principal,
} from "@rag/core";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What scope resolution may read beyond the principal itself. Every field is
 * optional: absent means that step does not run.
 *
 * - `groupResolver` — the caller's directory groups, for per-document ACLs.
 * - `accessGrants` — a directory user's own source grants (access groups and
 *   direct assignments, `resolveSourceIdsForUser` in `@rag/db`), keyed by the
 *   lower-cased object id. Read only for a principal flagged
 *   `directoryGrants` (an OIDC user, including an agent's on-behalf-of token)
 *   whose client maps to a consumer and whose subject is a GUID, so the agent
 *   answers from what that user may read in the web app. Wired only when
 *   `OIDC_USER_GRANTS=true`.
 * - `knowledgeBases` — consumer id → the sources that consumer (an agent or
 *   app) answers from (`CONSUMER_KNOWLEDGE_BASES`). A consumer with an entry
 *   is narrowed to it, whoever calls; it never widens a scope.
 */
export interface ScopeResolverDeps {
  groupResolver?: GroupResolver;
  accessGrants?: (subject: string) => Promise<readonly string[]>;
  knowledgeBases?: ReadonlyMap<string, readonly string[]>;
  /** Clock for the grant read time. Defaults to `Date.now`. */
  now?: () => number;
}

/**
 * The `AuthorizationScope` a request runs under, including its per-document
 * ACL principals (D-39). Every API route and MCP session builds its scope
 * here; `principalToScope` (`@rag/core`) is the synchronous, source-level-only
 * form this replaces on request paths.
 *
 * Sources: admin → all; scoped → `allowedSourceIds`, plus the user's own
 * grants when `accessGrants` applies. Then a consumer's knowledge base, when
 * it has one, intersects that (an admin narrowed this way is treated as a
 * caller without a directory identity).
 *
 * ACL principals:
 *   - unrestricted admin             => `ADMIN_SCOPE`.
 *   - no subject, a shared scope, a
 *     non-GUID subject, no resolver,
 *     or no readable source          => `aclPrincipals: []` (source-mode
 *                                        documents only).
 *   - otherwise                      => `[user:<oid>, ...group:<id>,
 *                                        tenant:<tid> if a tenant member]`.
 *
 * The groups come from `groupResolver` (Graph `transitiveMemberOf`, never a
 * token's `groups` claim). Its failure, or the grant lookup's, fails the
 * request: a `GroupResolutionError` propagates (HTTP 503) and anything else
 * is wrapped in one. A guessed or partial scope is never returned.
 */
export async function resolveAuthorizationScope(
  principal: Principal,
  deps: ScopeResolverDeps,
): Promise<AuthorizationScope> {
  return (await resolveAuthorizationScopeWithAge(principal, deps)).scope;
}

/**
 * {@link resolveAuthorizationScope}, plus when the directory or the grants
 * were read (epoch ms, the earlier of the two; `null` when neither was). An
 * MCP session binds its scope once, so it must age from the read, not from
 * its initialize: a cached read can already be nearly ACL_GROUP_CACHE_SECONDS
 * old.
 */
export async function resolveAuthorizationScopeWithAge(
  principal: Principal,
  deps: ScopeResolverDeps,
): Promise<{ scope: AuthorizationScope; resolvedAt: number | null }> {
  const knowledgeBase =
    principal.consumerId === undefined
      ? undefined
      : deps.knowledgeBases?.get(principal.consumerId);

  if (principal.kind === "admin") {
    if (knowledgeBase === undefined)
      return { scope: ADMIN_SCOPE, resolvedAt: null };
    return {
      scope: { enforcedSourceIds: [...knowledgeBase], aclPrincipals: [] },
      resolvedAt: null,
    };
  }

  const { subject } = principal;
  let sources = principal.allowedSourceIds;
  let grantsReadAt: number | null = null;
  // Grants only for a known client (a consumer from OIDC_CONSUMER_MAP), so an
  // agent registered under an unmapped client id cannot read a user's grants
  // outside any knowledge base; and only for a directory object id.
  if (
    principal.directoryGrants === true &&
    principal.sharedScope !== true &&
    principal.consumerId !== undefined &&
    subject !== undefined &&
    GUID.test(subject) &&
    deps.accessGrants !== undefined
  ) {
    sources = union(
      sources,
      await readGrants(deps.accessGrants, subject.toLowerCase()),
    );
    grantsReadAt = (deps.now ?? Date.now)();
  }
  if (knowledgeBase !== undefined) {
    const inBase = new Set(knowledgeBase);
    sources = sources.filter((id) => inBase.has(id));
  }

  const sourceOnly: AuthorizationScope = {
    enforcedSourceIds: sources,
    aclPrincipals: [],
  };
  if (
    sources.length === 0 ||
    principal.sharedScope === true ||
    subject === undefined ||
    !GUID.test(subject) ||
    deps.groupResolver === undefined
  ) {
    return { scope: sourceOnly, resolvedAt: grantsReadAt };
  }

  let facts: CallerDirectoryFacts;
  try {
    facts = await deps.groupResolver.resolve(subject);
  } catch (err) {
    if (err instanceof GroupResolutionError) throw err;
    throw new GroupResolutionError("group resolver failed", { cause: err });
  }
  if (!Number.isFinite(facts.resolvedAt)) {
    // Without a read time a session could not age out: a broken answer.
    throw new GroupResolutionError("group resolver returned no read time");
  }
  return {
    scope: { ...sourceOnly, aclPrincipals: principalsOf(subject, facts) },
    resolvedAt:
      grantsReadAt === null
        ? facts.resolvedAt
        : Math.min(grantsReadAt, facts.resolvedAt),
  };
}

async function readGrants(
  accessGrants: NonNullable<ScopeResolverDeps["accessGrants"]>,
  subject: string,
): Promise<readonly string[]> {
  try {
    return await accessGrants(subject);
  } catch (err) {
    if (err instanceof GroupResolutionError) throw err;
    throw new GroupResolutionError("access grant lookup failed", {
      cause: err,
    });
  }
}

/** `a`, then each id of `b` not already present, in order. */
function union(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])];
}

function principalsOf(subject: string, facts: CallerDirectoryFacts): string[] {
  try {
    const principals = new Set<string>([userPrincipal(subject)]);
    for (const id of facts.groupIds) principals.add(groupPrincipal(id));
    if (facts.tenantMember) principals.add(tenantPrincipal(facts.tenantId));
    return [...principals];
  } catch (err) {
    // A resolver answer that cannot be a principal is a broken answer, not a
    // smaller one: refuse the request rather than drop the bad entry.
    throw new GroupResolutionError("group resolver returned a malformed id", {
      cause: err,
    });
  }
}
