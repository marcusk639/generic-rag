// The `@rag/connectors/microsoft` subpath: Microsoft identity helpers only, so
// apps that need a Graph token or a caller's groups (web, api, mcp) do not
// load the Google SDKs and connector code behind the package root.
export {
  createTokenProvider,
  type GraphAuth,
  type GraphCredentials,
  type TokenProvider,
} from "./token-provider.js";
export {
  createGraphGroupResolver,
  type GraphGroupResolverOptions,
} from "./group-resolver.js";
