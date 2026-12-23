/**
 * Task F2: the deploy CLIs on the in-VNet runner (D-43). The Container Apps job
 * sets RAG_RUNNER_IN_VNET=1 and AZURE_CLIENT_ID (the `ci` identity); there the
 * CLIs open no leases and Terraform signs in with that managed identity.
 */
export const RUNNER_IN_VNET_ENV = "RAG_RUNNER_IN_VNET";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Container Apps' API version for its managed identity endpoint (the azurerm guide's value). */
const CONTAINER_APPS_MSI_API_VERSION = "2019-08-01";

type Env = Readonly<Record<string, string | undefined>>;

/** True only for `RAG_RUNNER_IN_VNET=1`; unset or empty is a GitHub-hosted runner. */
export function runnerInVnet(env: Env): boolean {
  const value = env[RUNNER_IN_VNET_ENV];
  if (value === undefined || value === "") return false;
  if (value === "1") return true;
  throw new Error(
    `${RUNNER_IN_VNET_ENV} must be 1 or unset, got ${JSON.stringify(value)}`,
  );
}

/**
 * Variables that override the job's GitHub OIDC settings for Terraform (the
 * providers and the azurerm backend) on the in-VNet runner. Empty elsewhere.
 */
export function terraformAuthEnv(env: Env): Record<string, string> {
  if (!runnerInVnet(env)) return {};
  const clientId = env.AZURE_CLIENT_ID ?? "";
  if (!GUID.test(clientId)) {
    throw new Error(
      "AZURE_CLIENT_ID must be the ci identity's client id (a GUID) on the in-VNet runner",
    );
  }
  const endpoint = env.IDENTITY_ENDPOINT ?? "";
  let protocol = "";
  try {
    protocol = new URL(endpoint).protocol;
  } catch {
    protocol = "";
  }
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error(
      "IDENTITY_ENDPOINT must be the Container Apps managed identity endpoint (http or https URL) on the in-VNet runner",
    );
  }
  return {
    ARM_USE_OIDC: "false",
    ARM_USE_MSI: "true",
    ARM_CLIENT_ID: clientId,
    ARM_MSI_ENDPOINT: endpoint,
    ARM_MSI_API_VERSION: CONTAINER_APPS_MSI_API_VERSION,
  };
}
