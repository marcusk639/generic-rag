import type { AppSpec, EnvVar } from "../app-spec.js";
import type { InfraOutputs } from "../infra-outputs.js";
import type { DeploySettings } from "../settings.js";
import {
  SCANNER_APP,
  cloudEnv,
  finalize,
  imageRef,
  plain,
  secret,
  withOperatorEnv,
} from "./shared.js";

/** Env that web and teams-bot share. */
function clientEnv(s: DeploySettings, o: InfraOutputs): EnvVar[] {
  const apiUrl = s.apiExternal
    ? `https://rag-api.${o.containerAppsDefaultDomain}`
    : "http://rag-api";
  return [
    plain("NODE_ENV", "production"),
    ...cloudEnv(s),
    plain("RAG_API_URL", apiUrl),
    secret("DATABASE_URL", "database-url"),
    plain("DATABASE_SSL", "require"),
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
    if (!s.auth.graphClientId) {
      throw new Error("features.msGraph is on but auth.graphClientId is unset");
    }
    env.push(
      plain("MS_TENANT_ID", s.auth.tenantId),
      plain("MS_CLIENT_ID", s.auth.graphClientId),
      secret("MS_CLIENT_SECRET", "ms-client-secret"),
    );
  }
  return env;
}

function teamsBotEnv(s: DeploySettings, o: InfraOutputs): EnvVar[] {
  const bot = s.auth.bot;
  if (!bot) {
    throw new Error("features.teamsBot is on but auth.bot is unset");
  }
  return [
    ...clientEnv(s, o),
    plain("MICROSOFT_APP_ID", bot.appId),
    secret("MICROSOFT_APP_PASSWORD", "microsoft-app-password"),
    plain("MICROSOFT_APP_TENANT_ID", s.auth.tenantId),
    plain("BOT_ENTRA_SSO_SCOPE", `${bot.appIdUri}/${bot.ssoScope}`),
    plain("BOT_OAUTH_CONNECTION_NAME", bot.oauthConnectionName),
    secret("INTERNAL_SCOPE_JWT_SECRET", "scope-secret-teams-bot"),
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
    maxReplicas: 1, // the bot's MemoryStorage is per replica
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
