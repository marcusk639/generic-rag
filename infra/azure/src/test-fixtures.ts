import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { InfraOutputs } from "./infra-outputs.js";
import { DeploySettingsSchema, type DeploySettings } from "./settings.js";

export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

const examplePath = join(import.meta.dirname, "../environments/example.json");

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function merge(base: unknown, override: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = v === undefined ? base[k] : merge(base[k], v);
  }
  return out;
}

/** `environments/example.json` with `overrides` deep-merged (arrays and null replace). */
export function exampleSettings(
  overrides: DeepPartial<DeploySettings> = {},
): DeploySettings {
  const base: unknown = JSON.parse(readFileSync(examplePath, "utf8"));
  return DeploySettingsSchema.parse(merge(base, overrides));
}

const RG =
  "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-rag-example";

const exampleOutputsBase: InfraOutputs = {
  acrLoginServer: "acrragexample.azurecr.io",
  acrName: "acrragexample",
  keyVaultName: "kv-rag-example-abc123",
  keyVaultUri: "https://kv-rag-example-abc123.vault.azure.net/",
  coreIdentityId: `${RG}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-rag-example-core`,
  coreIdentityClientId: "00000000-0000-0000-0000-00000000000c",
  edgeIdentityId: `${RG}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-rag-example-edge`,
  edgeIdentityClientId: "00000000-0000-0000-0000-00000000000e",
  coreIdentityPrincipalId: "00000000-0000-0000-0000-0000000000c1",
  edgeIdentityPrincipalId: "00000000-0000-0000-0000-0000000000e1",
  containerAppsEnvironmentId: `${RG}/providers/Microsoft.App/managedEnvironments/cae-rag-example`,
  containerAppsDefaultDomain: "example.eastus2.azurecontainerapps.io",
  appInsightsConnectionString:
    "InstrumentationKey=00000000-0000-0000-0000-0000000000aa;IngestionEndpoint=https://eastus2-3.in.applicationinsights.azure.com/;LiveEndpoint=https://eastus2.livediagnostics.monitor.azure.com/",
  openaiEndpoint: "https://oai-rag-example-abc123.openai.azure.com",
  openaiAccountName: "oai-rag-example-abc123",
  openaiEmbeddingDeployment: "text-embedding-3-large",
  openaiGenerationDeployment: "gpt-5-mini",
  postgresFqdn: "psql-rag-example-abc123.postgres.database.azure.com",
  postgresServerName: "psql-rag-example-abc123",
  postgresAdminUser: "ragadmin",
  postgresDatabase: "rag",
  blobAccountUrl: "https://stragexampleabcdef12.blob.core.windows.net",
  blobAccountName: "stragexampleabcdef12",
  blobContainer: "originals",
  botName: "bot-rag-example",
};

/** Realistic `InfraOutputs` (Application Insights and generation on). */
export function exampleOutputs(
  overrides: Partial<InfraOutputs> = {},
): InfraOutputs {
  return { ...exampleOutputsBase, ...overrides };
}
