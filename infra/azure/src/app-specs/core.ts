import { graphEndpoints } from "@rag/core";
import type { AppSpec, EnvVar } from "../app-spec.js";
import { egressHosts } from "../egress.js";
import type { InfraOutputs } from "../infra-outputs.js";
import { identityName } from "../secrets.js";
import type { DeploySettings, ServiceKey } from "../settings.js";
import {
  COMPLIANCE_VOLUME,
  SCANNER_APP,
  cloudEnv,
  finalize,
  graphEnv,
  imageRef,
  plain,
  secret,
  withOperatorEnv,
} from "./shared.js";

const MIGRATE_COMMAND = ["node", "node_modules/@rag/db/dist/migrate.js"];

/** Env shared by api, mcp and worker. */
function sharedEnv(s: DeploySettings, o: InfraOutputs): EnvVar[] {
  const rpm = Math.floor((s.openai.embeddingCapacityK * 6 * 8) / 10);
  const env: EnvVar[] = [
    plain("NODE_ENV", "production"),
    ...cloudEnv(s),
    secret("DATABASE_URL", "database-url"),
    plain("DATABASE_SSL", "require"),
    ...(s.postgres.auth === "entra" ? [plain("DATABASE_AUTH", "entra")] : []),
    plain("PARSER_URL", "http://rag-parser"),
    secret("PARSER_SECRET", "parser-secret"),
    plain("PARSER_TIMEOUT_MS", "60000"),
    plain("EMBEDDING_PROVIDER", "azure-openai"),
    plain("EMBEDDING_MODEL", "text-embedding-3-large"),
    plain("EMBEDDING_DIMENSIONS", "768"),
    plain("EMBEDDING_MAX_RETRIES", "5"),
    plain("EMBEDDING_REQUESTS_PER_MINUTE", String(rpm)),
    plain("AZURE_OPENAI_ENDPOINT", o.openaiEndpoint),
    plain("AZURE_OPENAI_EMBEDDING_DEPLOYMENT", o.openaiEmbeddingDeployment),
    plain("AZURE_OPENAI_API_VERSION", "2024-10-21"),
    plain("AZURE_OPENAI_REGION", s.location),
    plain("AZURE_OPENAI_DEPLOYMENT_TYPE", s.openai.deploymentType),
    plain("AZURE_OPENAI_AUTH", "managed-identity"),
    plain("AZURE_CLIENT_ID", o.coreIdentityClientId),
    plain("COMPLIANCE_MODE", s.complianceMode),
    plain("EGRESS_ALLOWED_HOSTS", egressHosts(s, o).join(",")),
    plain(
      "CONTENT_SCAN_PROVIDER",
      s.features.contentScanner ? "ollama" : "none",
    ),
    plain("SENSITIVE_PATTERN_SETS", s.sensitivePatternSets),
    plain("OBJECT_STORE_PROVIDER", "azure-blob"),
    plain("OBJECT_STORE_AZURE_ACCOUNT_URL", o.blobAccountUrl),
    plain("OBJECT_STORE_AZURE_CONTAINER", o.blobContainer),
    plain("OBJECT_STORE_AZURE_AUTH", "managed-identity"),
    plain("OBJECT_STORE_AZURE_CLIENT_ID", o.coreIdentityClientId),
    plain("OBJECT_STORE_SIGNED_URLS", String(s.features.signedUrls)),
    plain("OBJECT_STORE_SIGNED_URL_TTL_SECONDS", "300"),
    plain("LOG_LEVEL", "info"),
  ];
  if (s.features.appInsights) {
    if (!o.appInsightsConnectionString) {
      throw new Error(
        "features.appInsights is on but the infra outputs carry no Application Insights connection string",
      );
    }
    env.push(
      plain(
        "APPLICATIONINSIGHTS_CONNECTION_STRING",
        o.appInsightsConnectionString,
      ),
      plain("NODE_OPTIONS", "--import @azure/monitor-opentelemetry/loader"),
    );
  }
  return env;
}

/** Env for the two request-serving apps (api, mcp). */
function serverEnv(s: DeploySettings, o: InfraOutputs): EnvVar[] {
  const env: EnvVar[] = [
    secret("API_TOKENS", "api-tokens"),
    secret("INTERNAL_SCOPE_JWT_SECRETS", "internal-scope-jwt-secrets"),
    plain("AUTH_PROVIDER", "composite"),
  ];
  if (s.features.aclEnforcement) {
    // Caller groups for per-document ACLs (D-39), read as the core identity's
    // Graph app (GroupMember.Read.All + User.Read.All, runbook section 3).
    env.push(
      plain("ACL_ENFORCEMENT", "true"),
      ...graphEnv(s, o.coreIdentityClientId),
    );
  }
  if (s.auth.oidcAudience) {
    env.push(
      plain(
        "OIDC_ISSUER",
        // Users sign in to the Microsoft 365 tenant, so its cloud picks the
        // issuer host (GCC High and DoD: login.microsoftonline.us).
        `${graphEndpoints(s.cloud.m365).authorityHost}/${s.auth.tenantId}/v2.0`,
      ),
      plain("OIDC_AUDIENCE", s.auth.oidcAudience),
    );
  }
  const g = s.openai.generation;
  if (g) {
    if (!o.openaiGenerationDeployment) {
      throw new Error(
        "openai.generation is set but the infra outputs carry no generation deployment",
      );
    }
    env.push(
      plain("GENERATION_PROVIDER", "azure-openai"),
      plain("GENERATION_MODEL", g.model),
      plain("AZURE_OPENAI_GENERATION_DEPLOYMENT", o.openaiGenerationDeployment),
    );
    if (g.apiVersion) {
      env.push(plain("AZURE_OPENAI_GENERATION_API_VERSION", g.apiVersion));
    }
  }
  return env;
}

function workerEnv(s: DeploySettings, o: InfraOutputs): EnvVar[] {
  const env: EnvVar[] = [
    plain("WORKER_CONCURRENCY", "3"),
    // The worker serves no requests, but loadConfig requires at least one API token.
    secret("API_TOKENS", "api-tokens"),
  ];
  if (s.features.contentScanner) {
    env.push(
      plain("CONTENT_SCAN_BASE_URL", `http://${SCANNER_APP}/v1`),
      plain("CONTENT_SCAN_MODEL", s.contentScanner.model),
      plain("CONTENT_SCAN_TIMEOUT_MS", "120000"),
    );
  }
  if (s.features.msGraph) {
    env.push(...graphEnv(s, o.coreIdentityClientId));
  }
  return env;
}

function mcpEnv(s: DeploySettings): EnvVar[] {
  const env: EnvVar[] = [
    plain("MCP_TRANSPORT", "http"),
    plain("MCP_HTTP_PORT", "3001"),
    plain("MCP_MAX_ORIGINAL_BYTES", "26214400"),
  ];
  if (s.mcpAllowedOrigins.length > 0) {
    env.push(plain("MCP_ALLOWED_ORIGINS", s.mcpAllowedOrigins.join(",")));
  }
  return env;
}

interface CoreApp {
  name: string;
  key: ServiceKey;
  port: number | null;
  external: (s: DeploySettings) => boolean;
  maxReplicas: number;
  extra: (s: DeploySettings, o: InfraOutputs) => EnvVar[];
}

const CORE_APPS: CoreApp[] = [
  {
    name: "rag-api",
    key: "api",
    port: 3000,
    external: (s) => s.apiExternal,
    maxReplicas: 3,
    extra: (s, o) => serverEnv(s, o),
  },
  {
    name: "rag-mcp",
    key: "mcp",
    port: 3001,
    external: (s) => s.mcpExternal,
    maxReplicas: 1,
    extra: (s, o) => [...serverEnv(s, o), ...mcpEnv(s)],
  },
  {
    name: "rag-worker",
    key: "worker",
    port: null,
    external: () => false,
    maxReplicas: 1,
    extra: (s, o) => workerEnv(s, o),
  },
];

function buildCoreApp(
  app: CoreApp,
  s: DeploySettings,
  o: InfraOutputs,
  tag: string,
): AppSpec {
  const external = app.external(s);
  const base = [...sharedEnv(s, o), ...app.extra(s, o)];
  const volumes = s.complianceMode === "strict" ? [COMPLIANCE_VOLUME] : [];
  return finalize({
    kind: "app",
    name: app.name,
    image: imageRef(o, app.name, tag),
    identity: "core",
    cpu: "1",
    memory: "2Gi",
    minReplicas: 1,
    maxReplicas: app.maxReplicas,
    ingress:
      app.port === null
        ? null
        : { external, targetPort: app.port, allowInsecure: !external },
    probePath: app.port === null ? null : "/health",
    env: withOperatorEnv(base, s, ["shared", app.key]),
    volumes,
    command: null,
    replicaTimeoutSeconds: null,
  });
}

function buildParser(o: InfraOutputs, tag: string): AppSpec {
  return finalize({
    kind: "app",
    name: "rag-parser",
    image: imageRef(o, "rag-parser", tag),
    identity: "edge",
    cpu: "2",
    memory: "4Gi",
    minReplicas: 1,
    maxReplicas: 2,
    ingress: { external: false, targetPort: 8000, allowInsecure: true },
    probePath: "/health",
    env: [secret("PARSER_SECRET", "parser-secret")],
    volumes: [],
    command: null,
    replicaTimeoutSeconds: null,
  });
}

function buildMigrate(
  s: DeploySettings,
  o: InfraOutputs,
  tag: string,
): AppSpec {
  return finalize({
    kind: "job",
    name: "rag-migrate",
    image: imageRef(o, "rag-worker", tag),
    identity: "core",
    cpu: "0.5",
    memory: "1Gi",
    minReplicas: 1,
    maxReplicas: 1,
    ingress: null,
    probePath: null,
    env: [
      plain("NODE_ENV", "production"),
      ...cloudEnv(s),
      secret("DATABASE_URL", "database-url"),
      plain("DATABASE_SSL", "require"),
      plain("LOG_LEVEL", "info"),
      // Entra: migrate runs as the core identity (the server's Entra admin)
      // and creates the edge identity's login role in the least-privilege rag_edge role.
      ...(s.postgres.auth === "entra"
        ? [
            plain("DATABASE_AUTH", "entra"),
            plain("AZURE_CLIENT_ID", o.coreIdentityClientId),
            plain(
              "DATABASE_ENTRA_ROLES",
              JSON.stringify([
                {
                  name: identityName(s, "edge"),
                  objectId: o.edgeIdentityPrincipalId,
                  type: "service",
                  access: "edge",
                },
              ]),
            ),
          ]
        : []),
    ],
    volumes: [],
    command: MIGRATE_COMMAND,
    replicaTimeoutSeconds: 1800,
  });
}

/** parser, api, mcp, worker and the migrate job. */
export function buildCoreSpecs(
  s: DeploySettings,
  o: InfraOutputs,
  tag: string,
): AppSpec[] {
  return [
    buildParser(o, tag),
    ...CORE_APPS.map((app) => buildCoreApp(app, s, o, tag)),
    buildMigrate(s, o, tag),
  ];
}
