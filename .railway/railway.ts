import {
  defineRailway,
  github,
  postgres,
  preserve,
  project,
  service,
  volume,
} from "railway/iac";

export default defineRailway(() => {
  const genericRag = github("marcusk639/generic-rag", {
    branch: "main",
    checkSuites: false,
  });

  const Postgres = postgres("Postgres", { region: "us-east4-eqdc4a" });
  Postgres.networking = { privateNetworkEndpoint: "postgres" };
  const postgresVolume = volume("postgres-volume", {
    alerts: { usage: { "100": {}, "80": {}, "95": {} } },
    allowOnlineResize: true,
    region: "us-east4-eqdc4a",
    sizeMB: 50000,
  });
  const api = service("api", {
    source: genericRag,
    build: {
      buildEnvironment: "V3",
      builder: "DOCKERFILE",
      dockerfilePath: "apps/api/Dockerfile",
    },
    healthcheck: "/health",
    healthcheckTimeout: 100,
    replicas: { "us-east4-eqdc4a": 1 },
    env: {
      API_PORT: preserve(),
      API_TOKENS: preserve(),
      AUTH_PROVIDER: preserve(),
      DATABASE_SSL: preserve(),
      DATABASE_URL: preserve(),
      EGRESS_ALLOWED_HOSTS: preserve(),
      EMBEDDING_DIMENSIONS: preserve(),
      EMBEDDING_MODEL: preserve(),
      EMBEDDING_PROVIDER: preserve(),
      GEMINI_API_KEY: preserve(),
      GENERATION_MODEL: preserve(),
      GENERATION_PROVIDER: preserve(),
      INTERNAL_SCOPE_JWT_SECRETS: preserve(),
      LOG_LEVEL: preserve(),
      PARSER_SECRET: preserve(),
      PARSER_TIMEOUT_MS: preserve(),
      PARSER_URL: preserve(),
    },
  });
  const worker = service("worker", {
    source: genericRag,
    build: {
      buildEnvironment: "V3",
      builder: "DOCKERFILE",
      dockerfilePath: "apps/worker/Dockerfile",
    },
    preDeploy: "node node_modules/@rag/db/dist/migrate.js",
    replicas: { "us-east4-eqdc4a": 1 },
    env: {
      API_TOKENS: preserve(),
      DATABASE_SSL: preserve(),
      DATABASE_URL: preserve(),
      EGRESS_ALLOWED_HOSTS: preserve(),
      EMBEDDING_DIMENSIONS: preserve(),
      EMBEDDING_MODEL: preserve(),
      EMBEDDING_PROVIDER: preserve(),
      EMBEDDING_REQUESTS_PER_MINUTE: preserve(),
      GEMINI_API_KEY: preserve(),
      GENERATION_MODEL: preserve(),
      GENERATION_PROVIDER: preserve(),
      LOG_LEVEL: preserve(),
      PARSER_SECRET: preserve(),
      PARSER_TIMEOUT_MS: preserve(),
      PARSER_URL: preserve(),
      WORKER_CONCURRENCY: preserve(),
      WORKER_POLL_INTERVAL_MS: preserve(),
    },
  });
  const mcp = service("mcp", {
    source: genericRag,
    build: {
      buildEnvironment: "V3",
      builder: "DOCKERFILE",
      dockerfilePath: "apps/mcp/Dockerfile",
    },
    healthcheck: "/health",
    healthcheckTimeout: 100,
    replicas: { "us-east4-eqdc4a": 1 },
    env: {
      API_TOKENS: preserve(),
      AUTH_PROVIDER: preserve(),
      DATABASE_SSL: preserve(),
      DATABASE_URL: preserve(),
      EGRESS_ALLOWED_HOSTS: preserve(),
      EMBEDDING_DIMENSIONS: preserve(),
      EMBEDDING_MODEL: preserve(),
      EMBEDDING_PROVIDER: preserve(),
      GEMINI_API_KEY: preserve(),
      GENERATION_MODEL: preserve(),
      GENERATION_PROVIDER: preserve(),
      INTERNAL_SCOPE_JWT_SECRETS: preserve(),
      LOG_LEVEL: preserve(),
      MCP_HTTP_PORT: preserve(),
      MCP_MAX_SESSIONS: preserve(),
      MCP_TRANSPORT: preserve(),
      PARSER_SECRET: preserve(),
      PARSER_TIMEOUT_MS: preserve(),
      PARSER_URL: preserve(),
    },
  });
  const parser = service("parser", {
    source: github("marcusk639/generic-rag", {
      branch: "main",
      checkSuites: false,
      rootDirectory: "/services/parser-py",
    }),
    healthcheck: "/health",
    healthcheckTimeout: 100,
    replicas: { "us-east4-eqdc4a": 1 },
    env: {
      PARSER_MAX_UPLOAD_BYTES: preserve(),
      PARSER_SECRET: preserve(),
      PORT: preserve(),
    },
  });
  const web = service("web", {
    source: genericRag,
    build: {
      buildEnvironment: "V3",
      builder: "DOCKERFILE",
      dockerfilePath: "apps/web/Dockerfile",
    },
    healthcheck: "/api/health",
    healthcheckTimeout: 100,
    replicas: { "us-east4-eqdc4a": 1 },
    env: {
      AUTH_ENTRA_CLIENT_ID: preserve(),
      AUTH_ENTRA_CLIENT_SECRET: preserve(),
      AUTH_ENTRA_TENANT_ID: preserve(),
      AUTH_SECRET: preserve(),
      AUTH_TRUST_HOST: preserve(),
      AUTH_URL: preserve(),
      DATABASE_SSL: preserve(),
      DATABASE_URL: preserve(),
      INTERNAL_SCOPE_JWT_SECRET: preserve(),
      MS_CLIENT_ID: preserve(),
      MS_CLIENT_SECRET: preserve(),
      MS_TENANT_ID: preserve(),
      RAG_ADMINS_GROUP_ID: preserve(),
      RAG_API_URL: preserve(),
    },
  });

  return project("generic-rag", {
    variables: { managed: true },
    resources: [api, worker, Postgres, mcp, parser, web, postgresVolume],
  });
});
