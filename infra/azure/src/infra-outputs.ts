import { z } from "zod";

export interface InfraOutputs {
  acrLoginServer: string;
  acrName: string;
  keyVaultName: string;
  keyVaultUri: string; // always ends in "/"
  coreIdentityId: string;
  coreIdentityClientId: string;
  edgeIdentityId: string;
  edgeIdentityClientId: string;
  /** Entra object ids: the Postgres Entra admin (core) and the edge role. */
  coreIdentityPrincipalId: string;
  edgeIdentityPrincipalId: string;
  containerAppsEnvironmentId: string;
  containerAppsDefaultDomain: string;
  appInsightsConnectionString: string; // "" when disabled
  openaiEndpoint: string; // https://<host>, no path, no trailing slash
  openaiAccountName: string;
  openaiEmbeddingDeployment: string;
  openaiGenerationDeployment: string; // "" when search-only
  postgresFqdn: string;
  postgresServerName: string;
  postgresAdminUser: string;
  postgresDatabase: string;
  blobAccountUrl: string; // https://<host>, no trailing slash
  blobAccountName: string;
  blobContainer: string;
  botName: string; // "" when the Teams bot is off
}

const str = z.string();
const nonEmpty = z.string().min(1);

/** https://<host> with no path; a trailing slash is dropped. */
const originOnly = z.string().transform((v, ctx) => {
  const trimmed = v.replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    ctx.addIssue({ code: "custom", message: "must be an https URL" });
    return z.NEVER;
  }
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search) {
    ctx.addIssue({
      code: "custom",
      message: "must be https://<host> with no path",
    });
    return z.NEVER;
  }
  return trimmed;
});

const withTrailingSlash = nonEmpty.transform((v) =>
  v.endsWith("/") ? v : `${v}/`,
);

const OutputsSchema = z.object({
  acrLoginServer: nonEmpty,
  acrName: nonEmpty,
  keyVaultName: nonEmpty,
  keyVaultUri: withTrailingSlash,
  coreIdentityId: nonEmpty,
  coreIdentityClientId: nonEmpty,
  edgeIdentityId: nonEmpty,
  edgeIdentityClientId: nonEmpty,
  coreIdentityPrincipalId: nonEmpty,
  edgeIdentityPrincipalId: nonEmpty,
  containerAppsEnvironmentId: nonEmpty,
  containerAppsDefaultDomain: nonEmpty,
  appInsightsConnectionString: str,
  openaiEndpoint: originOnly,
  openaiAccountName: nonEmpty,
  openaiEmbeddingDeployment: nonEmpty,
  openaiGenerationDeployment: str,
  postgresFqdn: nonEmpty,
  postgresServerName: nonEmpty,
  // Empty for a server created Entra-only (no administrator login).
  postgresAdminUser: str,
  postgresDatabase: nonEmpty,
  blobAccountUrl: originOnly,
  blobAccountName: nonEmpty,
  blobContainer: nonEmpty,
  botName: str,
});

function camel(snake: string): string {
  return snake.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/** Parses `terraform output -json` (`{ <snake_key>: { sensitive, type, value } }`). */
export function parseInfraOutputs(raw: unknown): InfraOutputs {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("terraform output is not an object");
  }
  const values: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(raw)) {
    values[camel(key)] =
      typeof entry === "object" && entry !== null && "value" in entry
        ? entry.value
        : undefined;
  }
  return OutputsSchema.parse(values);
}
