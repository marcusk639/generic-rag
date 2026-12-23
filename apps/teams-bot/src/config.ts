import { z } from "zod";
import {
  AZURE_CLOUDS,
  M365_CLOUDS,
  azureEndpoints,
  type AzureCloud,
  type AzureEndpoints,
  type M365Cloud,
} from "@rag/core/cloud";

/**
 * The Agents SDK's own connection settings (`Connections__<id>__Settings__<property>`,
 * Microsoft Learn "Configure authentication in your agent", configure-authentication-msal).
 * The SDK matches these case-insensitively; the bot reads them under exactly
 * these names so the value it validates is the value the SDK would load.
 */
export const BOT_CONNECTION = "serviceConnection";
const SETTINGS = `connections__${BOT_CONNECTION}__settings__`;
export const BOT_ENV = {
  clientId: `${SETTINGS}clientId`,
  tenantId: `${SETTINGS}tenantId`,
  authType: `${SETTINGS}authType`,
  clientSecret: `${SETTINGS}clientSecret`,
  /** 1.10.2 deprecates `FICClientId` for this name (environmentConfiguration.ts). */
  federatedClientId: `${SETTINGS}federatedClientId`,
} as const;

/** Auth types the bot accepts. FederatedCredentials signs with a managed
 * identity (no app password); ClientSecret is for hosts without one. */
export const BOT_AUTH_TYPES = ["FederatedCredentials", "ClientSecret"] as const;
export type BotAuthType = (typeof BOT_AUTH_TYPES)[number];

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const envSchema = z.object({
  [BOT_ENV.clientId]: z.string().regex(GUID, "must be the bot app's GUID"),
  [BOT_ENV.tenantId]: z.string().regex(GUID, "must be a tenant GUID"),
  [BOT_ENV.authType]: z.enum(BOT_AUTH_TYPES).default("FederatedCredentials"),
  [BOT_ENV.clientSecret]: z.string().min(1).optional(),
  [BOT_ENV.federatedClientId]: z
    .string()
    .regex(GUID, "must be a managed identity client id")
    .optional(),
  AZURE_CLIENT_ID: z
    .string()
    .regex(GUID, "must be a managed identity client id")
    .optional(),
  AZURE_CLOUD: z.enum(AZURE_CLOUDS as [AzureCloud]).default("public"),
  M365_CLOUD: z.enum(M365_CLOUDS as [M365Cloud]).default("commercial"),
  BOT_ENTRA_SSO_SCOPE: z.string().min(1, "BOT_ENTRA_SSO_SCOPE is required"),
  BOT_OAUTH_CONNECTION_NAME: z
    .string()
    .min(1, "BOT_OAUTH_CONNECTION_NAME is required"),
  INTERNAL_SCOPE_JWT_SECRET: z
    .string()
    .min(64, "INTERNAL_SCOPE_JWT_SECRET must be at least 64 characters"),
  RAG_API_URL: z.string().url("RAG_API_URL must be a valid URL"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DATABASE_SSL: z.enum(["disable", "require", "no-verify"]).optional(),
  PORT: z.coerce.number().int().positive().default(3978),
  BOT_STATE_CONTAINER_URL: z.string().optional(),
});

/** Where the bot keeps its state when more than one replica runs (E2). */
export interface BotStateSettings {
  /** `https://<account>.blob.<suffix>/<container>`, no trailing slash. */
  containerUrl: string;
  containerName: string;
  /** The managed identity that signs Blob requests (`edge` on Azure). */
  managedIdentityClientId: string;
  /** The cloud profile's Blob token audience (D-40). */
  storageScope: string;
}

const CONTAINER_NAME = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,62}$/;

/** A container URL with no SAS, no blob path and https only. */
function parseContainerUrl(raw: string): { url: string; name: string } {
  const where = "BOT_STATE_CONTAINER_URL";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail(where, "must be a URL");
  }
  if (url.protocol !== "https:") fail(where, "must use https");
  if (url.search || url.hash || url.username || url.password) {
    fail(where, "must carry no query, fragment or credentials (no SAS)");
  }
  const segments = url.pathname.split("/").filter((s) => s.length > 0);
  const name = segments[0];
  if (segments.length !== 1 || !name || !CONTAINER_NAME.test(name)) {
    fail(where, "must name exactly one Blob container");
  }
  return { url: `${url.origin}/${name}`, name };
}

/** The bot's Bot Framework identity, in the SDK's `AuthConfiguration` terms. */
export interface BotConnectionSettings {
  clientId: string;
  tenantId: string;
  authType: BotAuthType;
  /** Set only under ClientSecret. */
  clientSecret?: string;
  /** Set only under FederatedCredentials: the `edge` identity's client id. */
  federatedClientId?: string;
  /** `<cloud authority host>/<tenant>`, from the cloud profile (D-40). */
  authorityEndpoint: string;
}

export interface BotConfig {
  connection: BotConnectionSettings;
  azureCloud: AzureCloud;
  m365Cloud: M365Cloud;
  /** Bot Framework scope and token service for `azureCloud` (C1; E3 owns the
   * Government values). */
  botFramework: AzureEndpoints["botFramework"];
  botSsoScope: string;
  /**
   * The Azure Bot resource's OAuth connection *setting name* (Azure Bot →
   * Settings → Configuration → OAuth Connection Settings). The SDK's
   * user authorization handler keys every token-service call on it
   * (`azureBotOAuthConnectionName`); it is NOT the SSO scope URI
   * (`BOT_ENTRA_SSO_SCOPE`), which is configured *inside* that setting.
   */
  botOauthConnectionName: string;
  internalScopeJwtSecret: string;
  ragApiUrl: string;
  databaseUrl: string;
  databaseSsl: "disable" | "require" | "no-verify" | undefined;
  port: number;
  /** Blob state shared by every replica; null = in-process (local dev). */
  state: BotStateSettings | null;
}

function fail(path: string, message: string): never {
  throw new Error(`Invalid teams-bot configuration: ${path}: ${message}`);
}

/**
 * Validates the Teams bot's environment and returns a typed, normalized
 * `BotConfig`. Fails loud: throws a single error naming the first
 * missing/invalid variable rather than silently defaulting or continuing
 * with a partially-configured bot.
 *
 * Auth (D-42): the default `authType` is FederatedCredentials, which signs
 * with the `edge` managed identity (`federatedClientId`, else
 * `AZURE_CLIENT_ID`) and carries no app password; a client secret is refused
 * there so a leftover one can never be the credential in use. ClientSecret
 * requires the secret.
 */
export function loadBotConfig(env: NodeJS.ProcessEnv): BotConfig {
  const candidate: Record<string, unknown> = {};
  for (const key of Object.keys(envSchema.shape)) {
    const value = env[key];
    candidate[key] = value === "" ? undefined : value;
  }
  candidate.PORT ??= 3978;

  const result = envSchema.safeParse(candidate);
  if (!result.success) {
    const first = result.error.issues[0];
    fail(first?.path.join(".") ?? "config", first?.message ?? "invalid");
  }
  const parsed = result.data;

  const authType = parsed[BOT_ENV.authType];
  const clientSecret = parsed[BOT_ENV.clientSecret];
  const federatedClientId =
    parsed[BOT_ENV.federatedClientId] ?? parsed.AZURE_CLIENT_ID;
  if (authType === "ClientSecret" && !clientSecret) {
    fail(BOT_ENV.clientSecret, "is required when authType is ClientSecret");
  }
  if (authType === "FederatedCredentials") {
    if (clientSecret) {
      fail(BOT_ENV.clientSecret, "must be unset under FederatedCredentials");
    }
    if (!federatedClientId) {
      fail(
        BOT_ENV.federatedClientId,
        "or AZURE_CLIENT_ID is required under FederatedCredentials",
      );
    }
  }

  const tenantId = parsed[BOT_ENV.tenantId];
  const azure = azureEndpoints(parsed.AZURE_CLOUD);

  let state: BotStateSettings | null = null;
  if (parsed.BOT_STATE_CONTAINER_URL) {
    const container = parseContainerUrl(parsed.BOT_STATE_CONTAINER_URL);
    if (!parsed.AZURE_CLIENT_ID) {
      fail(
        "AZURE_CLIENT_ID",
        "is required when BOT_STATE_CONTAINER_URL is set",
      );
    }
    state = {
      containerUrl: container.url,
      containerName: container.name,
      managedIdentityClientId: parsed.AZURE_CLIENT_ID,
      storageScope: azure.storageScope,
    };
  }

  return {
    connection: {
      clientId: parsed[BOT_ENV.clientId],
      tenantId,
      authType,
      ...(authType === "ClientSecret"
        ? { clientSecret }
        : { federatedClientId }),
      authorityEndpoint: `${azure.authorityHost}/${tenantId}`,
    },
    azureCloud: parsed.AZURE_CLOUD,
    m365Cloud: parsed.M365_CLOUD,
    botFramework: azure.botFramework,
    botSsoScope: parsed.BOT_ENTRA_SSO_SCOPE,
    botOauthConnectionName: parsed.BOT_OAUTH_CONNECTION_NAME,
    internalScopeJwtSecret: parsed.INTERNAL_SCOPE_JWT_SECRET,
    ragApiUrl: parsed.RAG_API_URL.replace(/\/+$/, ""),
    databaseUrl: parsed.DATABASE_URL,
    databaseSsl: parsed.DATABASE_SSL,
    port: parsed.PORT,
    state,
  };
}
