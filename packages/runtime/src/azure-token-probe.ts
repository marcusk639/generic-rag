import { azureEndpoints, type Config } from "@rag/core";
import { managedIdentityToken } from "@rag/rag";

/** Builds a token source for a managed identity; `managedIdentityToken` by default. */
export type ManagedIdentityTokenSource = (
  clientId: string | undefined,
  scope: string,
) => () => Promise<string>;

/**
 * Thrown when the startup token request fails. Names the variable to check and
 * never the inner error: an identity endpoint's message can carry the client
 * id, tenant or endpoint URL. It does not name the RBAC role: Entra issues the
 * token whether or not the identity holds it (the role is checked only when
 * the token is used), so a missing role shows up as 401/403 on use, not here.
 */
export const MANAGED_IDENTITY_PROBE_FAILURE =
  "Azure managed-identity token request failed at startup. Check that " +
  "AZURE_CLIENT_ID names a user-assigned identity assigned to this workload " +
  "(or is unset to use its system-assigned identity, which must be enabled).";

/**
 * The client id to probe with when `AZURE_OPENAI_AUTH=managed-identity` is in
 * effect for azure-openai embeddings or generation; `null` when neither uses
 * it. Both read the same `AZURE_CLIENT_ID`, so either block's value will do.
 */
function managedIdentityInEffect(
  config: Config,
): { clientId: string | undefined } | null {
  const embedding =
    config.embedding.provider === "azure-openai" &&
    config.embedding.azure?.auth === "managed-identity"
      ? config.embedding.azure
      : undefined;
  const generation =
    config.generation?.provider === "azure-openai" &&
    config.generation.azure?.auth === "managed-identity"
      ? config.generation.azure
      : undefined;
  if (!embedding && !generation) return null;
  return {
    clientId:
      embedding?.managedIdentityClientId ?? generation?.managedIdentityClientId,
  };
}

/**
 * Get one token through the same token source the embedder and generator use,
 * so a wrong `AZURE_CLIENT_ID` or an identity not assigned to the workload
 * stops startup instead of failing every request after the app reports
 * healthy. It cannot detect a missing role; see MANAGED_IDENTITY_PROBE_FAILURE. Fails closed: any
 * error, or an empty token, throws {@link MANAGED_IDENTITY_PROBE_FAILURE}.
 */
export async function probeManagedIdentityToken(
  config: Config,
  tokenSource: ManagedIdentityTokenSource = managedIdentityToken,
): Promise<void> {
  const inEffect = managedIdentityInEffect(config);
  if (!inEffect) return;
  let token: string | undefined;
  try {
    token = await tokenSource(
      inEffect.clientId,
      azureEndpoints(config.cloud.azure).cognitiveServicesScope,
    )();
  } catch {
    // No `cause`: pino's err serializer folds causes into the logged
    // `message` (messageWithCauses), which would log the inner text anyway.
    throw new Error(MANAGED_IDENTITY_PROBE_FAILURE);
  }
  if (!token) throw new Error(MANAGED_IDENTITY_PROBE_FAILURE);
}
