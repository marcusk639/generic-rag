import type pg from "pg";
import { parseIntoClientConfig } from "pg-connection-string";
import { azureEndpoints, type AzureCloud } from "@rag/core";

/**
 * How the app authenticates to Postgres (DATABASE_AUTH, D-41):
 *   - `password`: the password in DATABASE_URL (today's default).
 *   - `entra`: a Microsoft Entra token for `scope` (the cloud profile's
 *     `postgresScope`) from the workload's managed identity, fetched for every
 *     new connection. DATABASE_URL then names the Entra role as its user and
 *     carries no password.
 */
export type DatabaseAuth =
  | { kind: "password" }
  | { kind: "entra"; scope: string; managedIdentityClientId?: string };

/**
 * DATABASE_AUTH plus the cloud profile as a `DatabaseAuth`: Entra uses the
 * Azure cloud's Postgres scope and the workload's managed identity.
 */
export function databaseAuthFor(
  kind: "password" | "entra",
  azureCloud: AzureCloud,
  managedIdentityClientId: string | undefined,
): DatabaseAuth {
  if (kind === "password") return { kind: "password" };
  return {
    kind: "entra",
    scope: azureEndpoints(azureCloud).postgresScope,
    ...(managedIdentityClientId ? { managedIdentityClientId } : {}),
  };
}

/**
 * DATABASE_AUTH, AZURE_CLOUD and AZURE_CLIENT_ID read straight from the
 * environment, for the processes that do not run `loadConfig` (the migrate
 * job, the web app, the Teams bot, CLIs and scripts). Invalid values throw.
 */
export function databaseAuthFromEnv(env: NodeJS.ProcessEnv): DatabaseAuth {
  const mode = env.DATABASE_AUTH || "password";
  if (mode !== "password" && mode !== "entra") {
    throw new Error("DATABASE_AUTH must be password or entra");
  }
  const cloud = env.AZURE_CLOUD || "public";
  if (cloud !== "public" && cloud !== "usgovernment") {
    throw new Error("AZURE_CLOUD must be public or usgovernment");
  }
  return databaseAuthFor(mode, cloud, env.AZURE_CLIENT_ID || undefined);
}

/** Builds a token getter for a managed identity and scope. */
export type TokenSource = (
  clientId: string | undefined,
  scope: string,
) => () => Promise<string>;

/**
 * Discrete node-postgres connection fields, never a `connectionString`:
 * pg 8.23 silently drops a `password` function when `connectionString` is
 * also passed (`connection.test.ts` pins that), and the Entra token is a
 * function. Other URL parameters (sslmode, application_name, options) are
 * kept, with the same precedence over explicit pool options as before.
 */
export interface PgConnectionOptions {
  host: string;
  port: number;
  user: string;
  database: string;
  password: string | (() => Promise<string>);
  ssl?: pg.ClientConfig["ssl"];
  options?: string;
  application_name?: string;
}

/**
 * Managed-identity token source. `@azure/identity` loads on the first token
 * request, so password deployments never load it. Kept here rather than in
 * @rag/rag (which has the same helper for Azure OpenAI) because @rag/rag
 * depends on this package.
 */
export const managedIdentityTokenSource: TokenSource = (clientId, scope) => {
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
};

export function resolvePgConnection(
  databaseUrl: string,
  auth: DatabaseAuth,
  deps: { tokenSource?: TokenSource } = {},
): PgConnectionOptions {
  let parsed: ReturnType<typeof parseIntoClientConfig>;
  try {
    parsed = parseIntoClientConfig(databaseUrl);
  } catch {
    // The parser's message can quote the URL, password included.
    throw new Error("DATABASE_URL could not be parsed as a Postgres URL");
  }
  if (!parsed.host || !parsed.database) {
    throw new Error("DATABASE_URL must name a host and a database");
  }
  const fields = {
    host: parsed.host,
    port: parsed.port ? Number(parsed.port) : 5432,
    user: parsed.user ?? "",
    database: parsed.database,
    ...(parsed.ssl !== undefined ? { ssl: parsed.ssl } : {}),
    ...(parsed.options ? { options: parsed.options } : {}),
    ...(parsed.application_name
      ? { application_name: parsed.application_name }
      : {}),
  };
  if (auth.kind === "password") {
    return { ...fields, password: String(parsed.password ?? "") };
  }
  if (parsed.password) {
    throw new Error(
      "DATABASE_AUTH=entra: DATABASE_URL must not carry a password (the Entra token is the password)",
    );
  }
  if (!fields.user) {
    throw new Error(
      "DATABASE_AUTH=entra: DATABASE_URL must name the Entra role as its user",
    );
  }
  const getToken = (deps.tokenSource ?? managedIdentityTokenSource)(
    auth.managedIdentityClientId,
    auth.scope,
  );
  // pg calls this for every new connection; the token source caches and
  // refreshes the token before it expires.
  return { ...fields, password: () => getToken() };
}
