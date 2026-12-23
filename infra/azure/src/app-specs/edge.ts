import type { AppSpec, EnvVar } from "../app-spec.js";
import type { InfraOutputs } from "../infra-outputs.js";
import {
  BOT_APP_PASSWORD_SECRET,
  DATABASE_URL_EDGE_SECRET,
} from "../secrets.js";
import type { DeploySettings } from "../settings.js";
import {
  BOT_SETTINGS,
  SCANNER_APP,
  cloudEnv,
  finalize,
  graphEnv,
  imageRef,
  plain,
  secret,
  withOperatorEnv,
} from "./shared.js";

/** The bot's state container; Terraform's `azapi_resource.teams_bot_state`
 * creates it and grants the edge identity Storage Blob Data Contributor on it. */
export const BOT_STATE_CONTAINER = "teams-bot-state";

/** Env that web and teams-bot share. */
function clientEnv(s: DeploySettings, o: InfraOutputs): EnvVar[] {
  const apiUrl = s.apiExternal
    ? `https://rag-api.${o.containerAppsDefaultDomain}`
    : "http://rag-api";
  const entra = s.postgres.auth === "entra";
  return [
    plain("NODE_ENV", "production"),
    ...cloudEnv(s),
    plain("RAG_API_URL", apiUrl),
    // The edge identity, for the Postgres token and managed-identity Graph.
    plain("AZURE_CLIENT_ID", o.edgeIdentityClientId),
    secret("DATABASE_URL", entra ? DATABASE_URL_EDGE_SECRET : "database-url"),
    plain("DATABASE_SSL", "require"),
    ...(entra ? [plain("DATABASE_AUTH", "entra")] : []),
  ];
}

function webEnv(s: DeploySettings, o: InfraOutputs): EnvVar[] {
  const env: EnvVar[] = [
    ...clientEnv(s, o),
    secret("AUTH_SECRET", "auth-secret"),
    plain("AUTH_URL", `https://rag-web.${o.containerAppsDefaultDomain}`),
    plain("AUTH_ENTRA_CLIENT_ID", s.auth.webClientId),
    secret("AUTH_ENTRA_CLIENT_SECRET", "auth-entra-client-secret"),
    plain("AUTH_ENTRA_TENANT_ID", s.auth.tenantId),
    secret("INTERNAL_SCOPE_JWT_SECRET", "scope-secret-web"),
    plain("RAG_ADMINS_GROUP_ID", s.auth.adminsGroupId),
    plain("WEB_AUTH_MODE", "entra"),
  ];
  if (s.features.msGraph) {
    env.push(...graphEnv(s, o.edgeIdentityClientId));
  }
  return env;
}

function teamsBotEnv(s: DeploySettings, o: InfraOutputs): EnvVar[] {
  const bot = s.auth.bot;
  if (!bot) {
    throw new Error("features.teamsBot is on but auth.bot is unset");
  }
  // The Agents SDK's connection settings (D-42), validated by the bot's
  // loadBotConfig. Under FederatedCredentials the edge identity signs, so no
  // app password exists anywhere.
  return [
    ...clientEnv(s, o),
    plain(`${BOT_SETTINGS}clientId`, bot.appId),
    plain(`${BOT_SETTINGS}tenantId`, s.auth.tenantId),
    plain(`${BOT_SETTINGS}authType`, bot.authType),
    ...(bot.authType === "ClientSecret"
      ? [secret(`${BOT_SETTINGS}clientSecret`, BOT_APP_PASSWORD_SECRET)]
      : [plain(`${BOT_SETTINGS}federatedClientId`, o.edgeIdentityClientId)]),
    plain("BOT_ENTRA_SSO_SCOPE", `${bot.appIdUri}/${bot.ssoScope}`),
    plain("BOT_OAUTH_CONNECTION_NAME", bot.oauthConnectionName),
    secret("INTERNAL_SCOPE_JWT_SECRET", "scope-secret-teams-bot"),
    // Shared state (E2), reached through the blob private endpoint and signed
    // by AZURE_CLIENT_ID (the edge identity) with the cloud's storage scope.
    plain(
      "BOT_STATE_CONTAINER_URL",
      `${o.blobAccountUrl}/${BOT_STATE_CONTAINER}`,
    ),
    // Task E3: the bot refuses to start in usgovernment without the
    // operator's acknowledgement (settings already required it). Its Bot
    // Framework endpoints come from AZURE_CLOUD's profile, never from env.
    ...(s.cloud.azure === "usgovernment" && bot.govAcceptance
      ? [plain("BOT_GOV_ACCEPTANCE", "true")]
      : []),
  ];
}

function buildWeb(s: DeploySettings, o: InfraOutputs, tag: string): AppSpec {
  return finalize({
    kind: "app",
    name: "rag-web",
    image: imageRef(o, "rag-web", tag),
    identity: "edge",
    cpu: "0.5",
    memory: "1Gi",
    minReplicas: 1,
    maxReplicas: 3,
    ingress: { external: true, targetPort: 3000, allowInsecure: false },
    probePath: "/api/health",
    env: withOperatorEnv(webEnv(s, o), s, ["web"]),
    volumes: [],
    command: null,
    replicaTimeoutSeconds: null,
  });
}

function buildTeamsBot(
  s: DeploySettings,
  o: InfraOutputs,
  tag: string,
): AppSpec {
  return finalize({
    kind: "app",
    name: "rag-teams-bot",
    image: imageRef(o, "rag-teams-bot", tag),
    identity: "edge",
    cpu: "0.5",
    memory: "1Gi",
    minReplicas: 1,
    // State is in Blob with versioned writes, so replicas share sign-ins and
    // history, and a duplicate token exchange is processed once (E2).
    maxReplicas: 3,
    ingress: { external: true, targetPort: 3978, allowInsecure: false },
    probePath: "/health",
    env: withOperatorEnv(teamsBotEnv(s, o), s, ["teamsBot"]),
    volumes: [],
    command: null,
    replicaTimeoutSeconds: null,
  });
}

function buildScanner(o: InfraOutputs, tag: string): AppSpec {
  return finalize({
    kind: "app",
    name: SCANNER_APP,
    image: imageRef(o, SCANNER_APP, tag),
    identity: "edge",
    cpu: "4",
    memory: "8Gi",
    minReplicas: 1,
    maxReplicas: 1,
    ingress: { external: false, targetPort: 11434, allowInsecure: true },
    probePath: "/",
    env: [],
    volumes: [],
    command: null,
    replicaTimeoutSeconds: null,
  });
}

/** web, then the Teams bot and the content scanner when their features are on. */
export function buildEdgeSpecs(
  s: DeploySettings,
  o: InfraOutputs,
  tag: string,
): AppSpec[] {
  return [
    buildWeb(s, o, tag),
    ...(s.features.teamsBot ? [buildTeamsBot(s, o, tag)] : []),
    ...(s.features.contentScanner ? [buildScanner(o, tag)] : []),
  ];
}
