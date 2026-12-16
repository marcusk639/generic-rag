/** Entra scope for Azure OpenAI (Cognitive Services) data-plane calls. */
const COGNITIVE_SERVICES_SCOPE = "https://cognitiveservices.azure.com/.default";

/**
 * Token source for `AZURE_OPENAI_AUTH=managed-identity`: the user-assigned
 * identity named by `clientId` (`AZURE_CLIENT_ID`), else the system-assigned
 * one. The bearer-token provider caches the token and refreshes it before
 * expiry, so callers can ask on every request. Shared by the Azure OpenAI
 * embedder and generator so both authenticate identically.
 *
 * `@azure/identity` is imported on the first token request, not at module
 * load: it is slow to load cold, and api-key deployments never need it.
 */
export function managedIdentityToken(
  clientId: string | undefined,
): () => Promise<string> {
  let provider: Promise<() => Promise<string>> | undefined;
  return async () => {
    provider ??= import("@azure/identity").then(
      ({ ManagedIdentityCredential, getBearerTokenProvider }) =>
        getBearerTokenProvider(
          clientId
            ? new ManagedIdentityCredential({ clientId })
            : new ManagedIdentityCredential(),
          COGNITIVE_SERVICES_SCOPE,
        ),
    );
    return (await provider)();
  };
}
