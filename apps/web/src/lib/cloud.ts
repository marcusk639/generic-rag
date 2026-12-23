import {
  M365_CLOUDS,
  graphEndpoints,
  type GraphEndpoints,
  type M365Cloud,
} from "@rag/core";

function isM365Cloud(value: string): value is M365Cloud {
  return (M365_CLOUDS as readonly string[]).includes(value);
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
