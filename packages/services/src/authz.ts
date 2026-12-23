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
 * The `AuthorizationScope` a request runs under, including its per-document
 * ACL principals (D-39). Every API route and MCP session builds its scope
 * here; `principalToScope` (`@rag/core`) is the synchronous, source-level-only
 * form this replaces on request paths.
 *
 *   - admin                          => `ADMIN_SCOPE`.
 *   - scoped, no subject, a shared
 *     scope, a non-GUID subject, no
 *     resolver, or no readable source => `aclPrincipals: []` (source-mode
 *                                        documents only).
 *   - otherwise                      => `[user:<oid>, ...group:<id>,
 *                                        tenant:<tid> if a tenant member]`.
 *
 * The groups come from `groupResolver` (Graph `transitiveMemberOf`, never a
 * token's `groups` claim). Its failure fails the request: a
 * `GroupResolutionError` propagates (HTTP 503) and anything else is wrapped
 * in one. A guessed or partial principal set is never returned.
 */
export async function resolveAuthorizationScope(
  principal: Principal,
  deps: { groupResolver?: GroupResolver },
): Promise<AuthorizationScope> {
  return (await resolveAuthorizationScopeWithAge(principal, deps)).scope;
}

/**
 * {@link resolveAuthorizationScope}, plus when the directory was read
 * (`CallerDirectoryFacts.resolvedAt`, epoch ms; `null` when it was not read).
 * An MCP session binds its scope once, so it must age from the read, not from
 * its initialize: a cached read can already be nearly ACL_GROUP_CACHE_SECONDS
 * old.
 */
export async function resolveAuthorizationScopeWithAge(
  principal: Principal,
  deps: { groupResolver?: GroupResolver },
): Promise<{ scope: AuthorizationScope; resolvedAt: number | null }> {
  if (principal.kind === "admin")
    return { scope: ADMIN_SCOPE, resolvedAt: null };
  const sourceOnly: AuthorizationScope = {
    enforcedSourceIds: principal.allowedSourceIds,
    aclPrincipals: [],
  };
  const { subject } = principal;
  if (
    principal.allowedSourceIds.length === 0 ||
    principal.sharedScope === true ||
    subject === undefined ||
    !GUID.test(subject) ||
    deps.groupResolver === undefined
  ) {
    return { scope: sourceOnly, resolvedAt: null };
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
    resolvedAt: facts.resolvedAt,
  };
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
