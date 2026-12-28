import type { Config, GroupResolver } from "@rag/core";
import { resolveSourceIdsForUser, type Db } from "@rag/db";

/**
 * What `resolveAuthorizationScope` (`@rag/services`) may read beyond the
 * principal. Structurally the services package's `ScopeResolverDeps`; kept
 * here so the runtime does not depend on the service layer.
 */
export interface ScopeResolverDeps {
  groupResolver?: GroupResolver;
  accessGrants?: (subject: string) => Promise<readonly string[]>;
  knowledgeBases?: ReadonlyMap<string, readonly string[]>;
}

/**
 * The scope-resolution inputs for this deployment: the ACL group resolver
 * (when ACL_ENFORCEMENT is on), each consumer's knowledge base
 * (`CONSUMER_KNOWLEDGE_BASES`), and an OIDC user's own access grants
 * (`OIDC_USER_GRANTS`), read with the query the web app's scope token uses.
 */
export function buildScopeResolverDeps(
  config: Config,
  db: Db,
  groupResolver: GroupResolver | undefined,
): ScopeResolverDeps {
  const knowledgeBases = Object.entries(config.auth.knowledgeBases);
  return {
    ...(groupResolver ? { groupResolver } : {}),
    ...(knowledgeBases.length > 0
      ? { knowledgeBases: new Map(knowledgeBases) }
      : {}),
    ...(config.auth.userGrants
      ? {
          accessGrants: (subject: string) =>
            resolveSourceIdsForUser(db, subject),
        }
      : {}),
  };
}
