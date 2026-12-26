// The subpath, not the package root: auth.ts runs in Edge middleware, and the
// root pulls Node-only modules (fs, path) into that bundle.
import {
  AZURE_CLOUDS,
  M365_CLOUDS,
  azureEndpoints,
  graphEndpoints,
  type AzureCloud,
  type AzureEndpoints,
  type GraphEndpoints,
  type M365Cloud,
} from "@rag/core/cloud";

function isM365Cloud(value: string): value is M365Cloud {
  return (M365_CLOUDS as readonly string[]).includes(value);
}

function isAzureCloud(value: string): value is AzureCloud {
  return (AZURE_CLOUDS as readonly string[]).includes(value);
}

/**
 * The web app's Microsoft 365 cloud (`M365_CLOUD`, default `commercial`):
 * sign-in authority and Graph host for GCC High and DoD tenants (D-40). An
 * unknown value throws rather than falling back to commercial endpoints.
 */
export function webGraphEndpoints(): GraphEndpoints {
  const cloud = process.env.M365_CLOUD ?? "commercial";
  if (!isM365Cloud(cloud)) {
    throw new Error(
      `M365_CLOUD must be one of ${M365_CLOUDS.join(", ")} for the web app.`,
    );
  }
  return graphEndpoints(cloud);
}

/** The web app's Azure cloud (`AZURE_CLOUD`, default `public`), same rules. */
export function webAzureEndpoints(): AzureEndpoints {
  const cloud = process.env.AZURE_CLOUD ?? "public";
  if (!isAzureCloud(cloud)) {
    throw new Error(
      `AZURE_CLOUD must be one of ${AZURE_CLOUDS.join(", ")} for the web app.`,
    );
  }
  return azureEndpoints(cloud);
}
