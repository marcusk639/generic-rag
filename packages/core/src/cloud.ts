/**
 * The cloud profile (D-40): every endpoint that differs between Azure public
 * cloud and Azure US Government, and between the Microsoft 365 clouds, in one
 * table. Nothing else in the codebase may hardcode one of these hosts.
 *
 * Two axes, because they are chosen separately:
 *   - AZURE_CLOUD picks the Azure data plane: Entra authority, Azure OpenAI,
 *     PostgreSQL, Blob storage, workload identity federation, Bot Framework.
 *   - M365_CLOUD picks Microsoft Graph and SharePoint. GCC is a commercial
 *     tenant on commercial Graph; GCC High and DoD are sovereign.
 *
 * Values were checked against Microsoft Learn on 2026-12-23. The Government
 * Bot Framework token service is the one unverified value; Task E3 confirms it.
 */

export type AzureCloud = "public" | "usgovernment";
export type M365Cloud = "commercial" | "gcc" | "gcchigh" | "dod";

export const AZURE_CLOUDS: readonly AzureCloud[] = ["public", "usgovernment"];
export const M365_CLOUDS: readonly M365Cloud[] = [
  "commercial",
  "gcc",
  "gcchigh",
  "dod",
];

export interface AzureEndpoints {
  authorityHost: string;
  cognitiveServicesScope: string;
  openaiHostSuffixes: readonly string[];
  postgresScope: string;
  storageScope: string;
  tokenExchangeAudience: string;
  botFramework: {
    channelService: string | null;
    scope: string;
    tokenService: string;
  };
}

export interface GraphEndpoints {
  authorityHost: string;
  graphBaseUrl: string;
  graphScope: string;
}

function deepFreeze<T extends object>(value: T): Readonly<T> {
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") deepFreeze(child as object);
  }
  return Object.freeze(value);
}

const AZURE: Readonly<Record<AzureCloud, AzureEndpoints>> = deepFreeze({
  public: {
    authorityHost: "https://login.microsoftonline.com",
    cognitiveServicesScope: "https://cognitiveservices.azure.com/.default",
    openaiHostSuffixes: [
      ".openai.azure.com",
      ".cognitiveservices.azure.com",
      ".services.ai.azure.com",
    ],
    postgresScope: "https://ossrdbms-aad.database.windows.net/.default",
    storageScope: "https://storage.azure.com/.default",
    tokenExchangeAudience: "api://AzureADTokenExchange",
    botFramework: {
      channelService: null,
      scope: "https://api.botframework.com",
      tokenService: "https://api.botframework.com",
    },
  },
  usgovernment: {
    authorityHost: "https://login.microsoftonline.us",
    cognitiveServicesScope: "https://cognitiveservices.azure.us/.default",
    openaiHostSuffixes: [".openai.azure.us", ".cognitiveservices.azure.us"],
    postgresScope: "https://ossrdbms-aad.database.usgovcloudapi.net/.default",
    // Microsoft Learn ("Authorize access to blobs using Microsoft Entra ID",
    // MSAL resource IDs): https://storage.azure.com/ is the resource ID for
    // any storage account and is the same in Azure Global and Azure
    // Government. https://storage.usgovcloudapi.net is not a documented
    // audience; the only other documented form is per-account.
    storageScope: "https://storage.azure.com/.default",
    tokenExchangeAudience: "api://AzureADTokenExchangeUSGov",
    botFramework: {
      channelService: "https://botframework.azure.us",
      scope: "https://api.botframework.us",
      tokenService: "https://tokengcch.botframework.azure.us",
    },
  },
});

const COMMERCIAL_GRAPH: GraphEndpoints = {
  authorityHost: "https://login.microsoftonline.com",
  graphBaseUrl: "https://graph.microsoft.com/v1.0",
  graphScope: "https://graph.microsoft.com/.default",
};

const GRAPH: Readonly<Record<M365Cloud, GraphEndpoints>> = deepFreeze({
  commercial: { ...COMMERCIAL_GRAPH },
  gcc: { ...COMMERCIAL_GRAPH },
  gcchigh: {
    authorityHost: "https://login.microsoftonline.us",
    graphBaseUrl: "https://graph.microsoft.us/v1.0",
    graphScope: "https://graph.microsoft.us/.default",
  },
  dod: {
    authorityHost: "https://login.microsoftonline.us",
    graphBaseUrl: "https://dod-graph.microsoft.us/v1.0",
    graphScope: "https://dod-graph.microsoft.us/.default",
  },
});

export function azureEndpoints(cloud: AzureCloud): AzureEndpoints {
  const endpoints = AZURE[cloud];
  if (!endpoints) throw new Error(`unknown Azure cloud: ${String(cloud)}`);
  return endpoints;
}

export function graphEndpoints(cloud: M365Cloud): GraphEndpoints {
  const endpoints = GRAPH[cloud];
  if (!endpoints)
    throw new Error(`unknown Microsoft 365 cloud: ${String(cloud)}`);
  return endpoints;
}

/**
 * Which identity family a cloud belongs to. Workload identity federation
 * between families is unsupported by Microsoft, so callers refuse a profile
 * whose Azure and Microsoft 365 clouds are in different families.
 */
export function cloudFamily(
  c: AzureCloud | M365Cloud,
): "public" | "government" {
  return c === "usgovernment" || c === "gcchigh" || c === "dod"
    ? "government"
    : "public";
}
