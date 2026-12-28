import {
  AZURE_CLOUDS,
  azureEndpoints,
  cloudFamily,
  type AzureCloud,
  type M365Cloud,
} from "./cloud.js";
import { Config } from "./config-schema.js";
import { ValidationError } from "./errors.js";

/**
 * Microsoft Graph credentials for the SharePoint and Outlook connectors and
 * the web app's Graph calls (D-40/D3 secretless identities). `MS_AUTH` picks
 * the mode; it defaults to `secret` when `MS_CLIENT_SECRET` is set, and with
 * neither there are no credentials (the Microsoft connectors refuse to build).
 * Managed identity signs the app's token request with a federated credential,
 * which Microsoft does not support across cloud families.
 */
export function loadMicrosoftConfig(
  env: NodeJS.ProcessEnv,
): Config["microsoft"] {
  const mode = env.MS_AUTH || (env.MS_CLIENT_SECRET ? "secret" : undefined);
  if (!mode) return undefined;
  if (!env.MS_TENANT_ID || !env.MS_CLIENT_ID) {
    if (!env.MS_AUTH) return undefined;
    throw new ValidationError(
      `MS_AUTH=${mode} requires MS_TENANT_ID and MS_CLIENT_ID`,
    );
  }
  const base = { tenantId: env.MS_TENANT_ID, clientId: env.MS_CLIENT_ID };
  switch (mode) {
    case "secret":
      if (!env.MS_CLIENT_SECRET) {
        throw new ValidationError("MS_AUTH=secret requires MS_CLIENT_SECRET");
      }
      return {
        ...base,
        auth: { kind: "secret", clientSecret: env.MS_CLIENT_SECRET },
      };
    case "certificate":
      if (!env.MS_CLIENT_CERT_PATH) {
        throw new ValidationError(
          "MS_AUTH=certificate requires MS_CLIENT_CERT_PATH (a PEM file with the private key and certificate)",
        );
      }
      return {
        ...base,
        auth: {
          kind: "certificate",
          certificatePemPath: env.MS_CLIENT_CERT_PATH,
        },
      };
    case "managed-identity": {
      const managedIdentityClientId =
        env.MS_MANAGED_IDENTITY_CLIENT_ID || env.AZURE_CLIENT_ID;
      if (!managedIdentityClientId) {
        throw new ValidationError(
          "MS_AUTH=managed-identity requires MS_MANAGED_IDENTITY_CLIENT_ID or AZURE_CLIENT_ID",
        );
      }
      const azure = (env.AZURE_CLOUD || "public") as AzureCloud;
      const m365 = (env.M365_CLOUD || "commercial") as M365Cloud;
      if (cloudFamily(azure) !== cloudFamily(m365)) {
        throw new ValidationError(
          `MS_AUTH=managed-identity refuses AZURE_CLOUD=${azure} with M365_CLOUD=${m365}: ` +
            "they are different cloud families, and Microsoft does not support " +
            "workload identity federation across them. Use MS_AUTH=certificate.",
        );
      }
      return {
        ...base,
        auth: { kind: "managed-identity", managedIdentityClientId },
      };
    }
    default:
      throw new ValidationError(
        "MS_AUTH must be secret, certificate or managed-identity",
      );
  }
}

/**
 * Provider-specific env parsing for `loadConfig`: the Azure OpenAI settings the
 * embedder and generator share, the azure-openai generation key rule, and the
 * per-provider generation defaults. Messages name variables, never values.
 */

/**
 * Validates the Azure OpenAI connection settings the embedder and generator
 * share: an https endpoint and a known `AZURE_OPENAI_AUTH`. Messages name
 * variables only — never their values.
 */
function azureConnection(env: NodeJS.ProcessEnv): {
  endpoint: string;
  apiVersion: string;
  auth: "api-key" | "managed-identity";
  managedIdentityClientId: string | undefined;
} {
  let endpointOk = false;
  try {
    endpointOk = new URL(env.AZURE_OPENAI_ENDPOINT!).protocol === "https:";
  } catch {
    endpointOk = false;
  }
  if (!endpointOk) {
    throw new ValidationError("AZURE_OPENAI_ENDPOINT must be an https:// URL");
  }
  const auth = env.AZURE_OPENAI_AUTH || "api-key";
  if (auth !== "api-key" && auth !== "managed-identity") {
    throw new ValidationError(
      "AZURE_OPENAI_AUTH must be one of: api-key, managed-identity",
    );
  }
  // Refused rather than ignored, as GENERATION_API_KEY is: a key left set
  // beside managed identity means the operator thinks it is in use. Empty
  // counts as unset, because compose passes `${AZURE_OPENAI_API_KEY:-}`.
  if (auth === "managed-identity" && env.AZURE_OPENAI_API_KEY) {
    throw new ValidationError(
      "AZURE_OPENAI_API_KEY must be unset or empty with " +
        "AZURE_OPENAI_AUTH=managed-identity: azure-openai authenticates with " +
        "the workload identity",
    );
  }
  return {
    endpoint: env.AZURE_OPENAI_ENDPOINT!,
    apiVersion: env.AZURE_OPENAI_API_VERSION!,
    auth,
    managedIdentityClientId: env.AZURE_CLIENT_ID || undefined,
  };
}

function requireAzureVars(
  env: NodeJS.ProcessEnv,
  selector: string,
  required: readonly string[],
  hint = "",
): void {
  const missing = required.filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new ValidationError(
      `${selector} requires: ${missing.join(", ")}${hint}`,
    );
  }
}

/**
 * Appended to azure-openai generation's startup errors. compose.prod.yml
 * defaults GENERATION_PROVIDER to azure-openai, so a non-Azure deployment that
 * set only EMBEDDING_PROVIDER lands here and needs to know its ways out.
 */
const GENERATION_PROVIDER_ALTERNATIVES =
  "set GENERATION_PROVIDER to another provider, or set " +
  "GENERATION_PROVIDER= (empty) to run search-only";

/**
 * Azure OpenAI embedding settings. Empty strings count as missing (Compose/PaaS
 * hosts inject empty values). `AZURE_OPENAI_AUTH` picks api-key (default) or
 * managed-identity; the key itself is read in `loadConfig` and required only
 * by the embedder factory.
 */
export function loadAzureConfig(
  env: NodeJS.ProcessEnv,
): NonNullable<Config["embedding"]["azure"]> {
  requireAzureVars(env, "EMBEDDING_PROVIDER=azure-openai", [
    "AZURE_OPENAI_ENDPOINT",
    "AZURE_OPENAI_EMBEDDING_DEPLOYMENT",
    "AZURE_OPENAI_API_VERSION",
    "AZURE_OPENAI_REGION",
    "AZURE_OPENAI_DEPLOYMENT_TYPE",
  ]);
  const connection = azureConnection(env);
  const deploymentType = env.AZURE_OPENAI_DEPLOYMENT_TYPE;
  if (
    deploymentType !== "standard" &&
    deploymentType !== "datazone-us" &&
    deploymentType !== "global"
  ) {
    throw new ValidationError(
      "AZURE_OPENAI_DEPLOYMENT_TYPE must be one of: standard, datazone-us, global",
    );
  }
  return {
    endpoint: connection.endpoint,
    deployment: env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT!,
    apiVersion: connection.apiVersion,
    region: env.AZURE_OPENAI_REGION!,
    deploymentType,
    approvalFile: env.AZURE_OPENAI_APPROVAL_FILE || undefined,
    auth: connection.auth,
    managedIdentityClientId: connection.managedIdentityClientId,
  };
}

/**
 * Azure OpenAI generation settings, from the same AZURE_OPENAI_* variables as
 * the embedder plus an optional `AZURE_OPENAI_GENERATION_DEPLOYMENT` (default:
 * the model name). `GENERATION_BASE_URL` is refused: the Azure endpoint is the
 * host, and a second URL would leave two candidates for where prompts go.
 */
export function loadAzureGenerationConfig(
  env: NodeJS.ProcessEnv,
): NonNullable<NonNullable<Config["generation"]>["azure"]> {
  if (env.GENERATION_BASE_URL) {
    throw new ValidationError(
      "GENERATION_BASE_URL is not supported with GENERATION_PROVIDER=azure-openai; " +
        "AZURE_OPENAI_ENDPOINT selects the host",
    );
  }
  requireAzureVars(
    env,
    "GENERATION_PROVIDER=azure-openai",
    ["AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_VERSION"],
    `. Set them, or ${GENERATION_PROVIDER_ALTERNATIVES}`,
  );
  const connection = azureConnection(env);
  return {
    endpoint: connection.endpoint,
    deployment: env.AZURE_OPENAI_GENERATION_DEPLOYMENT || generationModel(env)!,
    // Reasoning models may need a newer API version than the embedder's
    // tested one; this lets generation move without moving the embedder.
    apiVersion:
      env.AZURE_OPENAI_GENERATION_API_VERSION || connection.apiVersion,
    auth: connection.auth,
    ...(connection.managedIdentityClientId
      ? { managedIdentityClientId: connection.managedIdentityClientId }
      : {}),
    ...(env.AZURE_OPENAI_APPROVAL_FILE
      ? { approvalFile: env.AZURE_OPENAI_APPROVAL_FILE }
      : {}),
  };
}

/**
 * The key `azure-openai` generation sends: `AZURE_OPENAI_API_KEY`, the key of
 * the resource it calls, required in api-key mode — refused at load rather
 * than left to disable generation at boot, because no other variable can
 * supply it. `GENERATION_API_KEY` may only repeat it — any other
 * value is most likely another vendor's key left over from a gemini/openai/
 * claude setup, and sending it to the Azure host would disclose it to
 * Microsoft. Under managed identity no key is sent, so any value is refused
 * rather than silently ignored. Messages name variables, never values.
 */
export function azureGenerationApiKey(
  env: NodeJS.ProcessEnv,
): string | undefined {
  const generationKey = env.GENERATION_API_KEY || undefined;
  if (env.AZURE_OPENAI_AUTH === "managed-identity") {
    if (generationKey) {
      throw new ValidationError(
        "GENERATION_API_KEY must be unset with AZURE_OPENAI_AUTH=managed-identity: " +
          "azure-openai generation authenticates with the workload identity",
      );
    }
    return undefined;
  }
  const azureKey = env.AZURE_OPENAI_API_KEY || undefined;
  if (!azureKey) {
    throw new ValidationError(
      "GENERATION_PROVIDER=azure-openai requires AZURE_OPENAI_API_KEY, or " +
        "AZURE_OPENAI_AUTH=managed-identity; or " +
        GENERATION_PROVIDER_ALTERNATIVES,
    );
  }
  if (generationKey && generationKey !== azureKey) {
    throw new ValidationError(
      "GENERATION_API_KEY differs from AZURE_OPENAI_API_KEY with " +
        "GENERATION_PROVIDER=azure-openai; unset GENERATION_API_KEY so another " +
        "vendor's key is never sent to the Azure endpoint",
    );
  }
  return azureKey;
}

/**
 * The model when `GENERATION_PROVIDER` is set but `GENERATION_MODEL` is not.
 * Only providers with an obvious default get one; for openai and claude the
 * operator must name the model, and generation stays off until they do.
 */
export function generationModel(env: NodeJS.ProcessEnv): string | undefined {
  if (env.GENERATION_MODEL) return env.GENERATION_MODEL;
  switch (env.GENERATION_PROVIDER) {
    case "azure-openai":
      return "gpt-5.4-mini";
    case "gemini":
      return "gemini-2.5-flash";
    default:
      return undefined;
  }
}

/**
 * Generation's output ceiling when `GENERATION_MAX_OUTPUT_TOKENS` is unset.
 * Claude 5 and Azure's GPT-5-series reasoning models spend thinking tokens
 * from the same budget as the answer, so the schema's 2048 default truncates
 * long answers there.
 */
export function defaultGenerationCeiling(provider: string): number | undefined {
  return provider === "claude" || provider === "azure-openai"
    ? 16_000
    : undefined;
}

/**
 * Azure-hosted OpenAI-compatible endpoints (Azure OpenAI, AI Services,
 * Foundry) in EVERY cloud: the refusal below must recognise a Government host
 * from a public deployment too, or it would fail open.
 */
const AZURE_OPENAI_HOST_SUFFIXES: readonly string[] = AZURE_CLOUDS.flatMap(
  (cloud) => azureEndpoints(cloud).openaiHostSuffixes,
);

/**
 * AI gateway runtime hosts (Azure AI Gateway, API Management) that front Azure
 * models. Kept apart from `openaiHostSuffixes` on purpose: a gateway must be
 * refused as an `openai` base URL, but never accepted as an
 * `AZURE_OPENAI_ENDPOINT`.
 */
const AI_GATEWAY_HOST_SUFFIXES: readonly string[] = [
  ".ai.gateway.azure.com",
  ".azure-api.net",
  ".azure-api.us",
];

function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
}

/**
 * Under strict mode, an Azure OpenAI endpoint must belong to the configured
 * Azure cloud: a Government deployment may not send data to a commercial
 * resource, nor a public one to a Government resource. `variable` names the
 * setting in the message; the URL itself is never echoed.
 */
export function assertAzureOpenAIHostInCloud(
  endpoint: string,
  cloud: AzureCloud,
  variable: string,
): void {
  const host = hostnameOf(endpoint);
  const suffixes = azureEndpoints(cloud).openaiHostSuffixes;
  if (host && suffixes.some((s) => host.endsWith(s))) return;
  throw new ValidationError(
    `COMPLIANCE_MODE=strict requires ${variable} to be an Azure OpenAI host ` +
      `in AZURE_CLOUD=${cloud} (${suffixes.join(", ")}).`,
  );
}

/**
 * Under strict mode, refuse a non-`azure-openai` generator pointed at an Azure
 * OpenAI resource. The vendor approval record's `generation` block is checked
 * only for `GENERATION_PROVIDER=azure-openai`; the OpenAI SDK also works
 * against an Azure resource's /openai/v1 path, so `openai` plus an Azure
 * `GENERATION_BASE_URL` would send the retrieved context to Azure unapproved.
 * An AI gateway in front of those models is the same bypass, so its hosts are
 * refused too. Names the variable only, never the URL.
 */
export function assertGenerationHostGated(
  generation: Config["generation"],
): void {
  if (!generation?.baseURL || generation.provider === "azure-openai") return;
  let host: string;
  try {
    host = new URL(generation.baseURL).hostname
      .toLowerCase()
      .replace(/\.$/, "");
  } catch {
    // Fail closed: a host this gate can't read is a host it can't clear.
    throw new ValidationError(
      "COMPLIANCE_MODE=strict requires GENERATION_BASE_URL to be a valid URL",
    );
  }
  if (AZURE_OPENAI_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new ValidationError(
      "COMPLIANCE_MODE=strict refuses a GENERATION_BASE_URL on an Azure " +
        "OpenAI host with GENERATION_PROVIDER=" +
        generation.provider +
        ". Use GENERATION_PROVIDER=azure-openai (AZURE_OPENAI_ENDPOINT selects " +
        "the resource) so the vendor approval record's generation block is " +
        "checked.",
    );
  }
  // The azure-openai provider can't call a gateway yet, so there is no
  // approved route to suggest: refuse outright rather than fail open.
  if (AI_GATEWAY_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new ValidationError(
      "COMPLIANCE_MODE=strict refuses a GENERATION_BASE_URL on an AI gateway " +
        "host with GENERATION_PROVIDER=" +
        generation.provider +
        ". No generation provider checks the vendor approval record for " +
        "gateway-routed traffic yet.",
    );
  }
}
