import type { DeploySettings } from "./settings.js";

export const POSTGRES_PASSWORD_SECRET = "postgres-admin-password";
export const DATABASE_URL_SECRET = "database-url";
export const SCOPE_SECRETS_SECRET = "internal-scope-jwt-secrets";
export const SCOPE_WEB_SECRET = "scope-secret-web";
export const SCOPE_BOT_SECRET = "scope-secret-teams-bot";
/** The bot app's client secret; only under auth.bot.authType ClientSecret. */
export const BOT_APP_PASSWORD_SECRET = "microsoft-app-password";
/** The CI GitHub App's private key (.pem); only with ci.runner vnet (D-43). Terraform uses the same literal. */
export const GITHUB_APP_KEY_SECRET = "github-app-key";

/** The "generated" catalogue rows: created when absent, never overwritten. */
export const GENERATED_SECRETS: readonly string[] = [
  POSTGRES_PASSWORD_SECRET,
  "parser-secret",
  "api-tokens",
  SCOPE_WEB_SECRET,
  SCOPE_BOT_SECRET,
  "auth-secret",
];

type RandomBytes = (n: number) => Buffer;

/** A fresh value for one generated secret, in its catalogue format. */
export function generateSecret(name: string, randomBytes: RandomBytes): string {
  switch (name) {
    case POSTGRES_PASSWORD_SECRET:
      // The prefix guarantees upper, lower, digit and symbol for Postgres complexity rules.
      return `Aa1-${randomBytes(24).toString("base64url")}`;
    case "parser-secret":
    case "api-tokens":
    case SCOPE_WEB_SECRET:
    case SCOPE_BOT_SECRET:
      return randomBytes(32).toString("hex");
    case "auth-secret":
      return randomBytes(33).toString("base64");
    default:
      throw new Error(`${name} is not a generated secret`);
  }
}

/** `postgresql://<user>:<url-encoded password>@<fqdn>:5432/rag`; no sslmode (DATABASE_SSL carries it). */
export function databaseUrl(
  user: string,
  password: string,
  fqdn: string,
): string {
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${fqdn}:5432/rag`;
}

/** With postgres.auth entra, the edge apps' URL (their own Entra role). */
export const DATABASE_URL_EDGE_SECRET = "database-url-edge";

/** The managed identity's name, which is also its Postgres Entra role. */
export function identityName(s: DeploySettings, key: "core" | "edge"): string {
  return `id-rag-${s.name}-${key}`;
}

/** `postgresql://<Entra role>@<fqdn>:5432/rag`: no password, the token is it. */
export function entraDatabaseUrl(role: string, fqdn: string): string {
  return `postgresql://${encodeURIComponent(role)}@${fqdn}:5432/rag`;
}

/** Secrets a person must set before the apps roll out, deduped in catalogue order. */
export function requiredOperatorSecrets(s: DeploySettings): string[] {
  const names = ["auth-entra-client-secret"];
  if (s.features.msGraph && s.auth.graphAuth === "secret") {
    names.push("ms-client-secret");
  }
  if (s.features.teamsBot && s.auth.bot?.authType === "ClientSecret") {
    names.push(BOT_APP_PASSWORD_SECRET);
  }
  if (s.ci?.runner === "vnet") {
    names.push(GITHUB_APP_KEY_SECRET);
  }
  if (s.complianceMode === "strict") {
    names.push(
      "compliance-vendor-dpa-azure-openai",
      "compliance-vendor-azure-openai",
    );
  }
  for (const map of Object.values(s.secretEnv)) {
    names.push(...Object.values(map));
  }
  return [...new Set(names)];
}
