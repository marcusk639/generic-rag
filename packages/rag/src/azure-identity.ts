/**
 * Token source for managed-identity auth: the user-assigned identity named by
 * `clientId` (`AZURE_CLIENT_ID`), else the system-assigned one, for the Entra
 * `scope` the caller names — Azure OpenAI's Cognitive Services scope, the
 * Postgres scope, and so on, each taken from the cloud profile (`@rag/core`
 * `azureEndpoints`). The bearer-token provider caches the token and refreshes
 * it before expiry, so callers can ask on every request.
 *
 * `@azure/identity` is imported on the first token request, not at module
 * load: it is slow to load cold, and api-key deployments never need it.
 */
export function managedIdentityToken(
  clientId: string | undefined,
  scope: string,
): () => Promise<string> {
  let provider: Promise<() => Promise<string>> | undefined;
  return async () => {
    provider ??= import("@azure/identity").then(
      ({ ManagedIdentityCredential, getBearerTokenProvider }) =>
        getBearerTokenProvider(
          clientId
            ? new ManagedIdentityCredential({ clientId })
            : new ManagedIdentityCredential(),
          scope,
        ),
    );
    return (await provider)();
  };
}
