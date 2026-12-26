import {
  azureEndpoints,
  graphEndpoints,
  type Config,
  type GroupResolver,
} from "@rag/core";
import {
  createGraphGroupResolver,
  createTokenProvider,
} from "@rag/connectors/microsoft";

/**
 * The caller-group resolver for per-document ACLs (D-39), or `undefined` when
 * `ACL_ENFORCEMENT` is off (every scoped caller then sees source-mode
 * documents only). `loadConfig` has already refused enforcement without Graph
 * credentials or with a non-GUID tenant id. The token provider is the same
 * cached one the worker's SharePoint connector uses for these credentials.
 */
export function buildGroupResolver(config: Config): GroupResolver | undefined {
  if (!config.acl.enabled || !config.microsoft) return undefined;
  const endpoints = graphEndpoints(config.cloud.m365);
  const provider = createTokenProvider({
    ...config.microsoft,
    endpoints,
    tokenExchangeAudience: azureEndpoints(config.cloud.azure)
      .tokenExchangeAudience,
  });
  return createGraphGroupResolver(provider, endpoints, {
    cacheSeconds: config.acl.groupCacheSeconds,
    tenantId: config.microsoft.tenantId,
  });
}
