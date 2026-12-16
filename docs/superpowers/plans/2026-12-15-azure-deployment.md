---
title: Azure deployment — implementation plan
status: current
last_verified: 2026-12-15
answers: The task-by-task plan that deploys rag-system to Azure — Container Apps, PostgreSQL Flexible Server, Azure OpenAI, Blob Storage, Key Vault, Application Insights and Azure Bot — with Bicep and a TypeScript deploy CLI.
read_when: Executing or reviewing the Azure deployment work.
---

# Azure Deployment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for
> tracking.

**Goal:** One command (and one GitHub Actions workflow) provisions a complete, isolated rag-system environment on
Azure and rolls out all seven services on Azure-native infrastructure, with Azure OpenAI for embeddings and answers.

**Architecture:** Two-stage deployment. Stage 1 (`infra/azure/bicep/main.bicep`) creates the infrastructure:
network, identities, Key Vault, registry, observability, Azure OpenAI, Postgres, Blob and the Container Apps
environment. Stage 2 (`infra/azure/bicep/apps.bicep`) is a thin loop. It turns `AppSpec` objects into Container Apps
and one migration job. The specs are computed in TypeScript, so every rule about env, secrets, ingress, replicas and
compliance mounts is unit-tested without Azure. A TypeScript CLI runs the stages in the order `packages/db/AGENTS.md`
requires: migrate before the worker, worker before api/mcp.

**Tech Stack:** Bicep (via `az bicep`), Azure CLI, TypeScript + zod + vitest (new workspace package
`@rag/infra-azure`), `@azure/monitor-opentelemetry`, GitHub Actions with OIDC.

**Spec:** none written. This plan argues from the request ("deploy the generic RAG system to Azure, everything
configured for Azure, using Azure models and any other services the system can take advantage of") and the repo's
binding contracts: root `AGENTS.md`, `packages/db/AGENTS.md`, `docs/operations/AZURE-OPENAI-EMBEDDINGS.md`,
`docs/architecture/DECISIONS.md` (D-03, D-05, D-06, D-07, D-09, D-29, D-33), `env.example` and
`docker/compose.prod.yml`. The service map below plays the spec's role. Executors read it before any task.

## Azure service map (the decisions this plan makes)

| Concern                | Azure service and configuration                                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Compute (7 services)   | Azure Container Apps, workload-profiles environment (Consumption), VNet-integrated, peer-traffic encryption on. One resource group per environment (D-05).                            |
| Migrations             | Container Apps **manual job** `rag-migrate` on the worker image, run by the CLI before the worker rolls out.                                                                          |
| Images                 | Azure Container Registry (Standard, admin user off), pulled by managed identity. Built on the GitHub runner (`linux/amd64`).                                                          |
| Database               | Azure Database for PostgreSQL Flexible Server **16** (pgvector 0.8.7), public access disabled + private endpoint, 35-day PITR. Reverses D-03's managed-Postgres rejection → new D-38. |
| Embeddings             | Azure OpenAI `text-embedding-3-large` v`1` at 768 dims (already the default provider in code).                                                                                        |
| Answers                | Azure OpenAI `gpt-6-astra` v`2026-09-03` on the same account (DataZoneStandard; set by the deployment, code default unchanged).                                                       |
| Model auth             | `AZURE_OPENAI_AUTH=managed-identity`, account `disableLocalAuth: true`, role Cognitive Services OpenAI User.                                                                          |
| Original files         | Blob Storage, shared-key auth off, managed identity, user-delegation SAS (already in code).                                                                                           |
| Secrets                | Key Vault (RBAC) referenced by Container Apps secrets; strict-mode compliance files mounted from Key Vault as files.                                                                  |
| Identity               | Two user-assigned identities: `core` (api, mcp, worker, migrate: OpenAI, Blob, KV, ACR) and `edge` (parser, web, teams-bot, scanner: KV, ACR).                                        |
| Logs / APM             | Log Analytics (container console logs) + workspace-based Application Insights via OpenTelemetry in api/mcp/worker (**new code**, Task 2).                                             |
| Layer 1.5 content scan | Ollama on Container Apps (internal ingress, model baked into the image). Required under `strict`; reached as `http://rag-ollama-scanner/v1`.                                          |
| Teams                  | Azure Bot (SingleTenant) + Teams channel pointing at `rag-teams-bot`.                                                                                                                 |
| Sign-in / API auth     | Entra ID app registrations (web sign-in, API audience, Graph connector, bot, GitHub OIDC), created by the operator from the runbook.                                                  |
| CI/CD                  | GitHub Actions `azure-deploy.yml`, OIDC federated credential, GitHub Environments holding the settings JSON as a variable.                                                            |

**Deliberately not adopted** (each goes in the runbook's "Not in this deployment" list with its reason):

- Azure AI Search: D-06 keeps vectors in Postgres.
- Document Intelligence: D-09; it would also send document bytes to another service.
- Azure AI Content Safety as Layer 1.5: a hosted API, which `content-safety.ts` refuses by design.
- Service Bus: D-07.
- Cohere Rerank on Foundry: D-29 keeps the reranker off, and `strict` refuses hosted rerankers.
- Entra auth to Postgres: it touches 7 connection sites, including libpq tools.
- Front Door/WAF, custom domains and private App Insights ingestion (AMPLS): follow-ups.

### Key Vault secret catalogue

Container Apps secret name = Key Vault secret name. "generated" = the CLI creates it if absent and never overwrites
it. "derived" = the CLI recomputes it every run and rewrites it when the value changed. "operator" = a person sets it
and the CLI refuses to roll out without it.

| Key Vault secret                     | Source                                                | Consumed as                                                   |
| ------------------------------------ | ----------------------------------------------------- | ------------------------------------------------------------- |
| `postgres-admin-password`            | generated `Aa1-` + base64url(24 bytes)                | infra parameter only                                          |
| `database-url`                       | derived                                               | `DATABASE_URL`: api, mcp, worker, rag-migrate, web, teams-bot |
| `parser-secret`                      | generated hex(32 bytes)                               | `PARSER_SECRET`: parser, api, mcp, worker                     |
| `api-tokens`                         | generated hex(32 bytes)                               | `API_TOKENS`: api, mcp                                        |
| `scope-secret-web`                   | generated hex(32 bytes)                               | `INTERNAL_SCOPE_JWT_SECRET`: web                              |
| `scope-secret-teams-bot`             | generated hex(32 bytes)                               | `INTERNAL_SCOPE_JWT_SECRET`: teams-bot                        |
| `internal-scope-jwt-secrets`         | derived `<scope-secret-web>,<scope-secret-teams-bot>` | `INTERNAL_SCOPE_JWT_SECRETS`: api, mcp                        |
| `auth-secret`                        | generated base64(33 bytes)                            | `AUTH_SECRET`: web                                            |
| `auth-entra-client-secret`           | operator (always)                                     | `AUTH_ENTRA_CLIENT_SECRET`: web                               |
| `ms-client-secret`                   | operator (`features.msGraph`)                         | `MS_CLIENT_SECRET`: worker, web                               |
| `microsoft-app-password`             | operator (`features.teamsBot`)                        | `MICROSOFT_APP_PASSWORD`: teams-bot                           |
| `compliance-vendor-dpa-azure-openai` | operator (`complianceMode: strict`)                   | file `/app/docs/compliance/vendor-dpa-azure-openai.md`        |
| `compliance-vendor-azure-openai`     | operator (`complianceMode: strict`)                   | file `/app/docs/compliance/vendor-azure-openai.json`          |
| every value in `settings.secretEnv`  | operator                                              | the env var named by its key                                  |

## Global Constraints

- Azure public cloud only; private DNS zone names are literals (`privatelink.openai.azure.com`, `privatelink.blob.core.windows.net`, `privatelink.vaultcore.azure.net`, `privatelink.postgres.database.azure.com`).
- One resource group per environment. The CLI never creates it, and refuses to run when it is missing.
- Postgres major version `16`; `azure.extensions` = `VECTOR,PG_TRGM,UUID-OSSP`; database `rag`, charset `UTF8`, collation `en_US.utf8`; admin login `ragadmin`.
- `EMBEDDING_PROVIDER=azure-openai`, `EMBEDDING_MODEL=text-embedding-3-large`, model version `1`, `EMBEDDING_DIMENSIONS=768`, `AZURE_OPENAI_API_VERSION=2024-10-21`.
- Generation model `gpt-6-astra` (owner decision 2026-12-16; version `2026-09-03` in `eastus2`, offered as GlobalStandard and DataZoneStandard). The version is a required setting (look it up with `az cognitiveservices model list -l <location>`).
- `deploymentType` → Azure SKU: `standard`→`Standard`, `datazone-us`→`DataZoneStandard` (default), `global`→`GlobalStandard`. `strict` refuses `global` and any location outside `US_AZURE_REGIONS` (`packages/core/src/azure-approval.ts`). Default location `eastus2`.
- `AZURE_OPENAI_AUTH=managed-identity` and `OBJECT_STORE_AZURE_AUTH=managed-identity` everywhere. No Azure key, connection string or secret value ever appears in Bicep, a settings file, a workflow file or a process argv.
- `DATABASE_SSL=require` (verify-full); `DATABASE_URL` carries no `sslmode`. That the Flexible Server certificate verifies through the private endpoint is an assumption until the Task 7 sandbox checkpoint proves it. If it fails there, the documented fallback is `no-verify` (TLS without certificate verification), recorded in the runbook. Do not ship a silent switch between the two.
- Globally unique resource names use `take(uniqueString(resourceGroup().id, nameSalt), N)`. Key Vault purge protection holds a deleted vault's name for 90 days, and Azure OpenAI holds a soft-deleted account's name for 48 hours, so recreating an environment needs a new `nameSalt`.
- No Container Apps env var is ever emitted with an empty value: a key whose Azure value would be empty is omitted. `NOT_ON_AZURE` names every compose key that is omitted this way.
- `SENTRY_DSN` and `APPLICATIONINSIGHTS_CONNECTION_STRING` are mutually exclusive. Both are OpenTelemetry-based and would contend for the global tracer, so config loading refuses both together.
- Migration ownership: only the `rag-migrate` job runs `node node_modules/@rag/db/dist/migrate.js`, and always before the worker revision. api/mcp never run it.
- `rag-mcp` and `rag-teams-bot` run exactly one replica (in-memory MCP sessions; bot `MemoryStorage`).
- Internal ingress sets `allowInsecure: true`; external ingress sets `allowInsecure: false`.
- Images are `linux/amd64`, tagged with the git SHA, never `latest`. Image repos: `rag-api`, `rag-mcp`, `rag-worker`, `rag-web`, `rag-teams-bot`, `rag-parser`, `rag-ollama-scanner`.
- Real environment settings files (`infra/azure/environments/*.json` except `example.json`) are gitignored.
- No file outside `docs/` cites `docs/operations/AZURE-DEPLOYMENT.md` before Task 9 creates it, because `scripts/check-docs.mjs` fails on unresolved citations.
- Node services log through pino. The CLI writes through `process.stdout.write`/`process.stderr.write`, never `console.*`; `eslint.config.js` is hook-protected, so do not add overrides. 800-line file cap. Tests colocated (`foo.ts` → `foo.test.ts`).
- The App Insights loader needs Node ≥ 22.15.0 at runtime; the `node:22-slim` images satisfy it.

## Review Focus

1. **An internal call hits an HTTP→HTTPS redirect.** `http://rag-api` answered with a 301 turns the web BFF's POST
   into a GET, and `egressSafeFetch` refuses redirects. Expected: every internal-ingress spec sets `allowInsecure:
true`. Pinned in Task 5 (`internal ingress allows insecure and external never does`) and Task 6 (`web and
teams-bot reach the api by internal name unless the api is external`).
2. **A Key Vault reference names a secret that does not exist.** The revision fails to provision with an opaque ARM
   error. Expected: the CLI lists every missing secret by name, with the command to set it, before any app
   deployment. Pinned in Task 7 (`stops before any app deployment, naming every missing operator secret`).
3. **The migration fails mid-rollout.** Expected: nothing after the job rolls out; the worker, api and mcp keep
   serving their previous revision. Pinned in Task 7 (`stops after a failed migrate execution and never deploys the
worker`).
4. **The App Insights ingestion host is missing from `EGRESS_ALLOWED_HOSTS`, or the SDK sends its own usage
   telemetry to an unlisted Microsoft host.** Expected: the computed allow-list includes the ingestion host, a
   service handed a host off the list refuses to start rather than export, and statsbeat is off. The statsbeat test
   is `initMonitoring turns off the SDK's own usage telemetry before starting`. Pinned in Task 2
   (`initMonitoring refuses an ingestion host outside EGRESS_ALLOWED_HOSTS and starts nothing`) and Task 5 (`adds the
App Insights ingestion host when enabled`).
5. **`strict` without the compliance files.** api, mcp and worker would crash-loop on boot. Expected: both files are
   mounted at `/app/docs/compliance` and the CLI refuses to roll out when either secret is absent. Pinned in Task 5
   (`strict mounts both compliance files at /app/docs/compliance on api, mcp and worker`) and Task 7 (`strict
requires both compliance secrets`).

---

## Ordering and parallel lanes

- **Task 2** (App Insights, application code) depends on no other task. It can run in a parallel lane at any point
  before Task 5, which needs `appInsightsIngestionEndpoint`.
- **Tasks 3–4** (Bicep) and **Task 5** (TypeScript specs) meet only at `InfraOutputs`. Once Task 4's Interfaces block
  is accepted, Task 5 can start in parallel with Task 4's sandbox checkpoint.
- **The two manual sandbox checkpoints** (end of Task 4, end of Task 7) are the plan's walking skeleton. Do not start
  Task 5 until the Task 4 checkpoint passes, or Task 8 until the Task 7 checkpoint passes.

## File structure

```
infra/azure/                      @rag/infra-azure (new workspace package; never built, run with tsx)
  AGENTS.md                       trip-wires for this package
  package.json  tsconfig.json  vitest.config.ts
  environments/example.json       committed example settings (real ones gitignored)
  bicep/
    main.bicep                    stage 1: infrastructure
    apps.bicep                    stage 2: AppSpec[] → container apps / jobs
    modules/network.bicep identity.bicep keyvault.bicep registry.bicep monitoring.bicep
            containerapps-env.bicep private-endpoint.bicep openai.bicep postgres.bicep storage.bicep
            bot.bicep container-app.bicep container-job.bicep
  src/
    settings.ts                   DeploySettings schema + loadSettings
    infra-params.ts               DeploySettings → main.bicep parameters
    infra-outputs.ts              main.bicep outputs → InfraOutputs
    app-spec.ts                   AppSpec / EnvVar types
    app-specs/shared.ts core.ts edge.ts index.ts   buildAppSpecs
    egress.ts                     egressHosts
    secrets.ts                    secret catalogue logic
    az.ts                         Az runner (child_process) + AzError
    deploy-infra.ts deploy-apps.ts cli.ts
    test-fixtures.ts              exampleSettings / exampleOutputs
  test/bicep.ts                   compileBicep + resourcesOfType helpers
docker/ollama-scanner/Dockerfile  Ollama image with the scan model baked in
.github/workflows/azure-deploy.yml
docs/operations/AZURE-DEPLOYMENT.md
```

Modified: `pnpm-workspace.yaml`, `.gitignore`, `package.json` (root script), `.github/workflows/ci.yml`,
`packages/core/src/{index,config-schema,config}.ts`, `packages/runtime/src/monitoring.ts`,
`apps/{api,mcp,worker}/src/main.ts` + `package.json`s, `env.example`, `AGENTS.md`, `docs/README.md`,
`docs/architecture/DECISIONS.md`, `docs/operations/AZURE-OPENAI-EMBEDDINGS.md`.

---

### Task 1: `@rag/infra-azure` package and deploy settings

**Files:**

- Create: `infra/azure/{package.json,tsconfig.json,vitest.config.ts,AGENTS.md}`, `infra/azure/src/settings.ts`, `infra/azure/src/settings.test.ts`, `infra/azure/environments/example.json`
- Modify: `pnpm-workspace.yaml` (add `"infra/*"`), `.gitignore` (add `infra/azure/environments/*.json` and `!infra/azure/environments/example.json`), `packages/core/src/index.ts` (export `US_AZURE_REGIONS`)

**Interfaces:**

- Consumes: `US_AZURE_REGIONS` from `@rag/core`.
- Produces: `DeploySettings`, `ServiceKey`, `DeploySettingsSchema`, `loadSettings(path: string): DeploySettings` (throws a `ZodError` whose messages name the offending field).

```ts
export type ServiceKey =
  "shared" | "api" | "mcp" | "worker" | "web" | "teamsBot"; // shared = api+mcp+worker
export interface DeploySettings {
  name: string; // /^[a-z0-9]{2,8}$/, resource-name suffix
  subscriptionId: string; // uuid
  resourceGroup: string;
  location: string; // default "eastus2"; also AZURE_OPENAI_REGION
  complianceMode: "none" | "strict";
  deployerPrincipalId: string; // uuid of the identity running the CLI
  nameSalt: string; // /^[a-z0-9]{0,4}$/, default ""; change it to recreate a deleted environment
  network: { addressSpace: string }; // default "10.40.0.0/16"; must be a /16
  openai: {
    deploymentType: "standard" | "datazone-us" | "global"; // default "datazone-us"
    embeddingCapacityK: number; // int ≥ 1 (thousands of TPM)
    generation: {
      model: string;
      version: string;
      capacityK: number;
      apiVersion?: string;
    } | null; // null = search-only
  };
  postgres: {
    skuName: string;
    tier: "Burstable" | "GeneralPurpose" | "MemoryOptimized";
    storageGb: number;
    highAvailability: boolean;
    geoRedundantBackup: boolean;
  };
  apiExternal: boolean; // default false
  mcpExternal: boolean; // default true (agent-facing surface); false = internal only
  mcpAllowedOrigins: string[]; // default []; emitted as MCP_ALLOWED_ORIGINS only when non-empty
  features: {
    appInsights: boolean;
    teamsBot: boolean;
    msGraph: boolean;
    contentScanner: boolean;
    signedUrls: boolean;
  };
  contentScanner: { model: string }; // default { model: "llama3.2:3b" }
  auth: {
    tenantId: string;
    webClientId: string;
    adminsGroupId: string;
    oidcAudience?: string;
    graphClientId?: string;
    bot?: {
      appId: string;
      appIdUri: string;
      ssoScope: string;
      oauthConnectionName: string;
    };
  };
  sensitivePatternSets: string; // default "us-identifiers"
  extraEgressHosts: string[]; // default []
  env: Partial<Record<ServiceKey, Record<string, string>>>; // default {}
  secretEnv: Partial<Record<ServiceKey, Record<string, string>>>; // env var → KV secret name; default {}
}
```

- [ ] **Step 1: Write the failing tests** in `infra/azure/src/settings.test.ts`:
  - `accepts the example environment`: `loadSettings(<pkg>/environments/example.json).name === "example"`, `openai.deploymentType === "datazone-us"`.
  - `rejects global deployments under strict`: strict + `deploymentType: "global"` → throws `/deploymentType/`.
  - `rejects a location outside US_AZURE_REGIONS under strict`: strict + `location: "westeurope"` → throws `/location/`.
  - `requires the content scanner under strict`: strict + `features.contentScanner: false` → throws `/contentScanner/`.
  - `requires bot settings when teamsBot is on`: `features.teamsBot: true`, `auth.bot` absent → throws `/auth\.bot/`.
  - `requires graphClientId when msGraph is on` → throws `/graphClientId/`.
  - `rejects a name that is not 2-8 lowercase alphanumerics`: `"Prod-1"` → throws `/name/`.
  - `rejects a nameSalt longer than 4 lowercase alphanumerics`: `"abcde"` → throws `/nameSalt/`.
- [ ] **Step 2: Run** `pnpm install && pnpm --filter @rag/core build && pnpm --filter @rag/infra-azure test -- settings`. Expected: FAIL, module `./settings.js` not found.
- [ ] **Step 3: Implement** the package and `settings.ts`. `package.json`: name `@rag/infra-azure`, private, `"type": "module"`, scripts `typecheck` (`tsc -p tsconfig.json --noEmit`), `test` (`vitest run`), `azure:deploy` (`tsx src/cli.ts`); deps `@rag/core` `workspace:*`, `zod` `^4.6.7`; devDeps `yaml` `^2.9.1`, `tsx`, `vitest` `^4.1.12`, `typescript` `^5.7.2`, `@types/node` `^22.20.5`. Copy `tsconfig.json`/`vitest.config.ts` from `scripts/`. Strict-mode and feature rules are zod `superRefine` checks with `path` set to the field. `example.json` uses `complianceMode: "none"`, every feature on, `generation: { model: "gpt-6-astra", version: "2026-09-03" }` and placeholder GUIDs. `AGENTS.md` covers: never built, run with tsx; Bicep tests need `az bicep`; real settings files are gitignored; app rules live in `src/app-specs/`, not Bicep.
- [ ] **Step 4: Run** `pnpm --filter @rag/core build && pnpm --filter @rag/infra-azure test -- settings && pnpm --filter @rag/infra-azure typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(infra): add @rag/infra-azure package and deploy settings schema`.

---

### Task 2: Application Insights telemetry for api, mcp and worker

**Files:**

- Create: `packages/core/src/app-insights.ts` + `app-insights.test.ts`, `packages/core/src/config.monitoring.test.ts`, `packages/runtime/src/monitoring.test.ts` (or extend it if it exists)
- Modify: `packages/core/src/index.ts`, `packages/core/src/config-schema.ts:566-570`, `packages/core/src/config.ts:553`, `packages/runtime/src/monitoring.ts`, `packages/runtime/package.json`, `apps/{api,mcp,worker}/package.json`, `apps/api/src/main.ts:14`, `apps/mcp/src/main.ts:19`, `apps/worker/src/main.ts:40`, `env.example` (after `SENTRY_DSN`)

**Interfaces:**

- Consumes: `EgressPolicy.fromEnv()`, `EgressPolicy#assertAllowed(url: string): void` (`@rag/core`).
- Produces:
  - `appInsightsIngestionEndpoint(connectionString: string): string` in `@rag/core`. It returns the `IngestionEndpoint` value as given, and throws when the key is absent (the exporter would otherwise fall back to a global host).
  - `Config["monitoring"]` = `{ sentryDsn?: string; appInsightsConnectionString?: string } | undefined`, present when either `SENTRY_DSN` or `APPLICATIONINSIGHTS_CONNECTION_STRING` is non-empty.
  - `initMonitoring(monitoring: Config["monitoring"], egress: Pick<EgressPolicy, "assertAllowed">): void` in `@rag/runtime`.
  - `STATSBEAT_DISABLE_ENV: string` in `@rag/runtime`: the env var name that turns off the SDK's usage telemetry, found in Step 3.

- [ ] **Step 1: Write the failing tests.**
  - `app-insights.test.ts`: `"InstrumentationKey=k;IngestionEndpoint=https://eastus2-3.in.applicationinsights.azure.com/;LiveEndpoint=https://eastus2.livediagnostics.monitor.azure.com/"` → `"https://eastus2-3.in.applicationinsights.azure.com/"`; `"InstrumentationKey=k"` → throws `/IngestionEndpoint/`.
  - `config.monitoring.test.ts`:
    - Only `APPLICATIONINSIGHTS_CONNECTION_STRING` set → `monitoring` equals `{ appInsightsConnectionString: <value> }`, with no `sentryDsn`.
    - Neither set → `monitoring` is undefined.
    - `refuses SENTRY_DSN and APPLICATIONINSIGHTS_CONNECTION_STRING together`: `loadConfig` throws, naming both variables.
  - `monitoring.test.ts`, with `vi.mock("@azure/monitor-opentelemetry")` and `vi.mock("@sentry/node")`:
    - `initMonitoring does not start Azure Monitor without a connection string`: `useAzureMonitor` not called.
    - `initMonitoring starts Azure Monitor with live metrics off and only http, postgreSql and azureSdk instrumentation`: called once with `azureMonitorExporterOptions.connectionString === cs`, `enableLiveMetrics: false`, `instrumentationOptions` = `http`/`postgreSql`/`azureSdk` `{ enabled: true }` and `mongoDb`/`mySql`/`redis`/`redis4`/`bunyan`/`winston` `{ enabled: false }`.
    - `initMonitoring refuses an ingestion host outside EGRESS_ALLOWED_HOSTS and starts nothing`: with a fake egress whose `assertAllowed` throws, `initMonitoring` throws that error and `useAzureMonitor` is not called.
    - `initMonitoring turns off the SDK's own usage telemetry before starting`: when `useAzureMonitor` is called, `process.env[STATSBEAT_DISABLE_ENV] === "true"`. Statsbeat sends SDK usage metrics to Microsoft-owned hosts that are not on the allow-list.
    - `captureException records the error on a span when Azure Monitor is on`: after init, `captureException(err)` makes a span from `@opentelemetry/api`'s tracer call `recordException(err)`, set status `ERROR`, and end. Mock the tracer.
- [ ] **Step 2: Run** `pnpm --filter @rag/core test -- app-insights config.monitoring && pnpm --filter @rag/runtime test -- monitoring`. Expected: FAIL (missing export / wrong signature).
- [ ] **Step 3: Implement.**
  - Add `@azure/monitor-opentelemetry` (current `^1`) and `@opentelemetry/api` (`^1`) to `@rag/runtime`. Add `@azure/monitor-opentelemetry` to apps api, mcp and worker too, so `--import @azure/monitor-opentelemetry/loader` resolves from `/app/node_modules` in the pruned images.
  - **Before writing the statsbeat code, find the exact disable variable** in the installed package: `grep -rho "APPLICATIONINSIGHTS_STATSBEAT[A-Z_]*" node_modules/.pnpm/@azure+monitor-opentelemetry-exporter*/node_modules/@azure/monitor-opentelemetry-exporter/dist | sort -u`. Export it as `STATSBEAT_DISABLE_ENV` from `monitoring.ts`. The expected answer is `APPLICATIONINSIGHTS_STATSBEAT_DISABLED_ALL`. If no such variable exists, stop and report: without it, strict mode can't use App Insights.
  - `loadConfig` throws when both `SENTRY_DSN` and `APPLICATIONINSIGHTS_CONNECTION_STRING` are non-empty. `@sentry/node` ≥ 8 installs its own OpenTelemetry tracer provider.
  - The egress check is a boot-time configuration check on the ingestion host. The exporter's own HTTP calls do not pass through `EgressPolicy`. Say this in the `env.example` block, and keep the claim no stronger than that.
  - `initMonitoring` keeps the Sentry branch unchanged. For App Insights it calls `egress.assertAllowed(appInsightsIngestionEndpoint(cs))`, then `useAzureMonitor`.
  - The three call sites become `initMonitoring(config.monitoring, EgressPolicy.fromEnv())`.
  - `env.example` gets an `APPLICATIONINSIGHTS_CONNECTION_STRING=` block. It explains: api/mcp/worker only; the ingestion host must be on `EGRESS_ALLOWED_HOSTS`; set `NODE_OPTIONS=--import @azure/monitor-opentelemetry/loader` with it, because ESM instrumentation needs the loader.
- [ ] **Step 4: Run** `pnpm -r build && pnpm --filter @rag/core test && pnpm --filter @rag/runtime test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Verify the loader resolves in a real image:** `docker build --platform linux/amd64 -f apps/api/Dockerfile -t rag-api:ai-test . && docker run --rm -e NODE_OPTIONS="--import @azure/monitor-opentelemetry/loader" rag-api:ai-test node -e "process.stdout.write('ok')"`. Expected output: `ok`.
- [ ] **Step 6: Commit** `feat(runtime): export telemetry to Application Insights behind the egress allow-list`.

---

### Task 3: Foundation infrastructure (network, identities, Key Vault, registry, observability, Container Apps environment)

**Files:**

- Create: `infra/azure/bicep/main.bicep`, `infra/azure/bicep/modules/{network,identity,keyvault,registry,monitoring,containerapps-env,private-endpoint}.bicep`, `infra/azure/test/bicep.ts`, `infra/azure/test/foundation.test.ts`
- Modify: `.github/workflows/ci.yml` (before "Unit tests": step `Install Bicep`, which runs `az bicep install`; give "Unit tests" `env: REQUIRE_BICEP: "1"`)

**Interfaces:**

- Produces (test helpers):
  - `bicepAvailable(): boolean`.
  - `compileBicep(relPath: string): ArmTemplate`, which runs `az bicep build --file <abs> --stdout` and throws with stderr on errors.
  - `resourcesOfType(t: ArmTemplate, type: string): ArmResource[]`, which recurses into nested `Microsoft.Resources/deployments` `properties.template`.
  - `describeBicep`: `describe.skipIf(!bicepAvailable() && process.env.REQUIRE_BICEP !== "1")`. With `REQUIRE_BICEP=1` and no Bicep, the suite fails.
- Produces (`main.bicep`):
  - Params: `name`, `nameSalt`, `location`, `addressSpace`, `deployerPrincipalId`, `appInsightsEnabled`.
  - Outputs (exact names): `acrLoginServer`, `keyVaultName`, `keyVaultUri`, `coreIdentityId`, `coreIdentityClientId`, `edgeIdentityId`, `edgeIdentityClientId`, `containerAppsEnvironmentId`, `containerAppsDefaultDomain`, `appInsightsConnectionString` (`''` when disabled).
  - `private-endpoint.bicep` params: `name`, `subnetId`, `targetResourceId`, `groupId`, `privateDnsZoneId`.

Pinned resources (names use `<abbr>-rag-<name>`, plus `take(uniqueString(resourceGroup().id, nameSalt), N)` where global uniqueness is needed; see Global Constraints):

- VNet `vnet-rag-<name>`:
  - `snet-aca` = `cidrSubnet(addressSpace, 23, 0)`, delegated to `Microsoft.App/environments`.
  - `snet-pe` = `cidrSubnet(addressSpace, 24, 2)`, `privateEndpointNetworkPolicies: 'Disabled'`.
  - The four private DNS zones from Global Constraints, each linked to the VNet.
- Identities `id-rag-<name>-core` and `id-rag-<name>-edge`.
- Key Vault:
  - `enableRbacAuthorization: true`, `enablePurgeProtection: true`, `softDeleteRetentionInDays: 90`.
  - `publicNetworkAccess: 'Enabled'`, network ACL `defaultAction: 'Allow'`. The CLI runs from a GitHub-hosted runner outside the VNet; RBAC is the data-plane gate. Tightening this is a runbook follow-up.
  - Private endpoint `vault`.
  - Roles: Key Vault Secrets User (`4633458b-17de-408a-b874-0445c86b69e6`) → core and edge; Key Vault Secrets Officer (`b86a8fe4-44ce-4948-aee5-eccb2c155cd7`) → deployer.
- ACR Standard, `adminUserEnabled: false`. Roles: AcrPull (`7f951dda-4ed3-4680-a7ca-43fe172d538d`) → core and edge; AcrPush (`8311e382-0749-4cb8-b61a-304f252e45ec`) → deployer.
- Log Analytics (`PerGB2018`, 30-day retention). App Insights (`kind: 'web'`, workspace-based) only when `appInsightsEnabled`.
- Managed environment `cae-rag-<name>`:
  - Workload profile `{ name: 'Consumption', workloadProfileType: 'Consumption' }`.
  - `vnetConfiguration: { infrastructureSubnetId: snet-aca, internal: false }`.
  - Log Analytics destination.
  - `peerTrafficConfiguration.encryption.enabled: true`.

Before relying on them, confirm each role GUID with `az role definition list --name "<role name>" --query "[].name" -o tsv`.

- [ ] **Step 1: Write the failing tests** in `foundation.test.ts` (inside `describeBicep`):
  - `main.bicep compiles`.
  - `the Container Apps subnet is delegated and the endpoint subnet allows private endpoints`: one subnet's delegations include `Microsoft.App/environments`, and one has `privateEndpointNetworkPolicies === 'Disabled'`.
  - `all four private DNS zones exist`.
  - `Key Vault uses RBAC with purge protection`.
  - `the registry has no admin user`.
  - `role assignments grant AcrPull, AcrPush, Key Vault Secrets User and Secrets Officer`: each GUID appears in some `roleDefinitionId`.
  - `the environment encrypts peer traffic`.
  - `globally unique names are salted`: the compiled template text contains `uniqueString(resourceGroup().id, parameters('nameSalt'))`.
- [ ] **Step 2: Run** `pnpm --filter @rag/infra-azure test -- foundation`. Expected: FAIL, `main.bicep` not found.
- [ ] **Step 3: Implement** the modules and `main.bicep`. Use the newest GA API version for each type that `az bicep build` accepts without a `use-recent-api-versions` warning.
- [ ] **Step 4: Run** `pnpm --filter @rag/infra-azure test -- foundation`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(infra): add foundation Bicep (network, identities, Key Vault, ACR, observability, ACA environment)`.

---

### Task 4: Data and AI services (Azure OpenAI, Postgres, Blob) and the infra contract

**Files:**

- Create: `infra/azure/bicep/modules/{openai,postgres,storage}.bicep`, `infra/azure/test/data.test.ts`, `infra/azure/src/infra-params.ts` + test, `infra/azure/src/infra-outputs.ts` + test
- Modify: `infra/azure/bicep/main.bicep`

**Interfaces:**

- Consumes: `DeploySettings` (Task 1), the `main.bicep` outputs (Task 3).
- Produces:
  - `openaiSkuName(t: DeploySettings["openai"]["deploymentType"]): "Standard" | "DataZoneStandard" | "GlobalStandard"`.
  - `buildInfraParameters(settings: DeploySettings, postgresAdminPassword: string): ArmParametersFile` (`{ $schema, contentVersion: "1.0.0.0", parameters: Record<string, { value: unknown }> }`). Parameter names: Task 3's six, plus `openaiSkuName`, `embeddingCapacityK`, `generationEnabled`, `generationModel`, `generationVersion`, `generationCapacityK`, `postgresSkuName`, `postgresTier`, `postgresStorageGb`, `postgresHighAvailability`, `postgresGeoRedundantBackup`, `postgresAdminPassword` (`@secure()`).
  - `parseInfraOutputs(raw: unknown): InfraOutputs` (ARM `{ key: { type, value } }`).

```ts
export interface InfraOutputs {
  acrLoginServer: string;
  keyVaultName: string;
  keyVaultUri: string; // keyVaultUri always ends in "/"
  coreIdentityId: string;
  coreIdentityClientId: string;
  edgeIdentityId: string;
  edgeIdentityClientId: string;
  containerAppsEnvironmentId: string;
  containerAppsDefaultDomain: string;
  appInsightsConnectionString: string; // "" when disabled
  openaiEndpoint: string; // https://<host>, no path, no trailing slash
  openaiEmbeddingDeployment: string;
  openaiGenerationDeployment: string; // "" when search-only
  postgresFqdn: string;
  postgresAdminUser: string;
  postgresDatabase: string;
  blobAccountUrl: string; // https://<host>, no trailing slash
  blobContainer: string;
}
```

Pinned resources:

- Azure OpenAI `oai-rag-<name>-<uniq6>`:
  - Account: `kind: 'OpenAI'`, sku `S0`, `customSubDomainName` = account name (required for Entra auth), `disableLocalAuth: true`, `publicNetworkAccess: 'Disabled'`, private endpoint `account`.
  - Deployment `text-embedding-3-large`: model `{ format: 'OpenAI', name: 'text-embedding-3-large', version: '1' }`, sku `{ name: openaiSkuName, capacity: embeddingCapacityK }`.
  - Deployment named `generationModel`, only when `generationEnabled`. It `dependsOn` the embedding deployment, because the service rejects concurrent deployment operations.
  - Role: Cognitive Services OpenAI User (`5e0bd9bd-7b93-4f28-af87-19fc36ad61bd`) → core.
- Postgres `psql-rag-<name>-<uniq6>`:
  - Server: version `'16'`; `storage.autoGrow: 'Enabled'`; `backup.backupRetentionDays: 35`; `highAvailability.mode` `ZoneRedundant` or `Disabled`; `network.publicNetworkAccess: 'Disabled'`; `authConfig.passwordAuth: 'Enabled'`; private endpoint `postgresqlServer`.
  - Configurations `azure.extensions` = `VECTOR,PG_TRGM,UUID-OSSP`, then `require_secure_transport` = `ON`, chained by `dependsOn`, because concurrent configuration updates conflict.
  - Database `rag` (`UTF8`, `en_US.utf8`).
- Storage `strag<name><uniq8>`:
  - Account: `StorageV2`, `allowSharedKeyAccess: false`, `allowBlobPublicAccess: false`, `minimumTlsVersion: 'TLS1_2'`, `publicNetworkAccess: 'Disabled'`.
  - Blob services: versioning on, blob and container soft delete 30 days.
  - Container `originals`; private endpoint `blob`.
  - Roles → core: Storage Blob Data Contributor (`ba92f5b4-2d11-453d-a403-e96b0029c9fe`) and Storage Blob Delegator (`db58b8e5-c6ad-4a2a-8342-4190687cbf4a`, required for user-delegation SAS).
- `main.bicep` gains the outputs above (`postgresAdminUser` = `'ragadmin'`, `postgresDatabase` = `'rag'`, `blobContainer` = `'originals'`).

- [ ] **Step 1: Write the failing tests.**
  - `data.test.ts` (`describeBicep`):
    - `the OpenAI account disables keys and public access`.
    - `the embedding deployment is text-embedding-3-large version 1`.
    - `Postgres 16 allow-lists vector, pg_trgm and uuid-ossp`: some configuration value is exactly `VECTOR,PG_TRGM,UUID-OSSP`, and the server version is `'16'`.
    - `Postgres keeps 35 days of backups and no public access`.
    - `storage refuses shared keys and public blobs`.
    - `private endpoints exist for account, postgresqlServer, blob and vault`: collected `groupIds`.
    - `the core identity gets OpenAI User, Blob Data Contributor and Blob Delegator`.
  - `infra-params.test.ts`:
    - `maps every deployment type to its Azure SKU` (all three).
    - `search-only settings disable the generation deployment`: `generation: null` → `generationEnabled.value === false`.
    - `passes the admin password through unchanged`.
  - `infra-outputs.test.ts`:
    - `strips trailing slashes from endpoints`: `https://oai-x.openai.azure.com/` → `https://oai-x.openai.azure.com`.
    - `rejects an OpenAI endpoint with a path`: `.../openai` → throws `/openaiEndpoint/`. The embeddings doc's `/openai/openai` trap.
    - `guarantees a trailing slash on keyVaultUri`.
- [ ] **Step 2: Run** `pnpm --filter @rag/infra-azure test -- data infra-params infra-outputs`. Expected: FAIL.
- [ ] **Step 3: Implement** the modules, `main.bicep` wiring, `infra-params.ts` and `infra-outputs.ts` (zod).
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(infra): add Azure OpenAI, Postgres Flexible Server and Blob Storage`.
- [ ] **Step 6: Sandbox checkpoint (manual; needs an Azure subscription; the first contact with real Azure).** Create a throwaway resource group `rg-rag-sbx` in the target location. Write a parameters file with `buildInfraParameters(exampleSettings({ name: "sbx", nameSalt: "<fresh>" }), <random password>)`. Then run:
  1. `az deployment group what-if -g rg-rag-sbx -f infra/azure/bicep/main.bicep -p @<file>`. Expected: only `Create` operations, no validation errors.
  2. `az deployment group create` with the same arguments. Expected: `Succeeded`.

  This proves that ARM accepts the API versions and property shapes, and that `gpt-6-astra` exists as the chosen SKU with quota in the location. A failure here is fixed in Tasks 3–4 before Task 5 starts. Keep the group for Task 7's checkpoint, and note the salt used.

---

### Task 5: The AppSpec contract, `apps.bicep`, and the core services

**Files:**

- Create: `infra/azure/src/app-spec.ts`, `infra/azure/src/app-specs/{shared,core,index}.ts`, `infra/azure/src/app-specs/core.test.ts`, `infra/azure/src/egress.ts` + test, `infra/azure/src/compose-parity.test.ts`, `infra/azure/src/test-fixtures.ts`, `infra/azure/bicep/apps.bicep`, `infra/azure/bicep/modules/{container-app,container-job}.bicep`, `infra/azure/test/apps-bicep.test.ts`

**Interfaces:**

- Consumes: `DeploySettings`, `InfraOutputs`, `appInsightsIngestionEndpoint` (`@rag/core`).
- Produces:
  - `buildAppSpecs(settings: DeploySettings, outputs: InfraOutputs, imageTag: string): AppSpec[]` (Task 6 extends it with the edge apps).
  - `egressHosts(settings: DeploySettings, outputs: InfraOutputs): string[]`.
  - `SCANNER_APP = "rag-ollama-scanner"`, `NOT_ON_AZURE: Record<string, string>` (env key → reason) and `SECRET_ENV_KEYS` in `app-specs/shared.ts`. `SECRET_ENV_KEYS` = `DATABASE_URL`, `PARSER_SECRET`, `API_TOKENS`, `INTERNAL_SCOPE_JWT_SECRETS`, `INTERNAL_SCOPE_JWT_SECRET`, `AUTH_SECRET`, `AUTH_ENTRA_CLIENT_SECRET`, `MS_CLIENT_SECRET`, `MICROSOFT_APP_PASSWORD`.
  - `exampleSettings(overrides?)`, `exampleOutputs(overrides?)`.
  - `apps.bicep` params: `environmentId`, `acrLoginServer`, `keyVaultUri`, `coreIdentityId`, `edgeIdentityId`, `apps: AppSpec[]`.

```ts
export interface EnvVar {
  name: string;
  value?: string;
  secretRef?: string;
} // exactly one of value / secretRef
export interface AppSpec {
  kind: "app" | "job";
  name: string;
  image: string; // image = `${acrLoginServer}/${repo}:${tag}`
  identity: "core" | "edge";
  cpu: "0.5" | "1" | "2" | "4";
  memory: "1Gi" | "2Gi" | "4Gi" | "8Gi"; // memory = 2 × cpu
  minReplicas: number;
  maxReplicas: number;
  ingress: {
    external: boolean;
    targetPort: number;
    allowInsecure: boolean;
  } | null;
  probePath: string | null; // HTTP GET on ingress.targetPort
  env: EnvVar[];
  secrets: { name: string }[]; // every secretRef used by env and volumes, deduped
  volumes: {
    name: string;
    mountPath: string;
    files: { secretRef: string; path: string }[];
  }[];
  command: string[] | null;
  replicaTimeoutSeconds: number | null; // jobs only
}
```

App table (this task: parser, api, mcp, worker, migrate):

| name          | repo         | identity | cpu/mem | replicas | ingress                            | probe     |
| ------------- | ------------ | -------- | ------- | -------- | ---------------------------------- | --------- |
| `rag-parser`  | `rag-parser` | edge     | 2/4Gi   | 1–2      | internal :8000                     | `/health` |
| `rag-api`     | `rag-api`    | core     | 1/2Gi   | 1–3      | `external: apiExternal` :3000      | `/health` |
| `rag-mcp`     | `rag-mcp`    | core     | 1/2Gi   | 1–1      | `external: mcpExternal` :3001      | `/health` |
| `rag-worker`  | `rag-worker` | core     | 1/2Gi   | 1–1      | none                               | none      |
| `rag-migrate` | `rag-worker` | core     | 0.5/1Gi | job      | none, `replicaTimeoutSeconds` 1800 | none      |

Env (beyond the secret catalogue's references):

- **api, mcp, worker, shared values:**
  - `NODE_ENV=production`, `DATABASE_SSL=require`, `PARSER_URL=http://rag-parser`, `PARSER_TIMEOUT_MS=60000`.
  - Embeddings: `EMBEDDING_PROVIDER=azure-openai`, `EMBEDDING_MODEL=text-embedding-3-large`, `EMBEDDING_DIMENSIONS=768`, `EMBEDDING_MAX_RETRIES=5`, and `EMBEDDING_REQUESTS_PER_MINUTE = floor(embeddingCapacityK × 6 × 0.8)` (Azure grants 6 RPM per 1K TPM; pace at 80%).
  - Azure OpenAI: `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_EMBEDDING_DEPLOYMENT`, `AZURE_OPENAI_API_VERSION=2024-10-21`, `AZURE_OPENAI_REGION=<location>`, `AZURE_OPENAI_DEPLOYMENT_TYPE=<deploymentType>`, `AZURE_OPENAI_AUTH=managed-identity`, `AZURE_CLIENT_ID=<coreIdentityClientId>`.
  - Policy: `COMPLIANCE_MODE`, `EGRESS_ALLOWED_HOSTS=egressHosts().join(",")`, `CONTENT_SCAN_PROVIDER` = `ollama` or `none`, `SENSITIVE_PATTERN_SETS`.
  - Object store: `OBJECT_STORE_PROVIDER=azure-blob`, `OBJECT_STORE_AZURE_ACCOUNT_URL`, `OBJECT_STORE_AZURE_CONTAINER`, `OBJECT_STORE_AZURE_AUTH=managed-identity`, `OBJECT_STORE_AZURE_CLIENT_ID=<coreIdentityClientId>`, `OBJECT_STORE_SIGNED_URLS=<features.signedUrls>`, `OBJECT_STORE_SIGNED_URL_TTL_SECONDS=300`.
  - `LOG_LEVEL=info`.
  - With `features.appInsights`: `APPLICATIONINSIGHTS_CONNECTION_STRING` and `NODE_OPTIONS=--import @azure/monitor-opentelemetry/loader`.
- **api, mcp:**
  - `AUTH_PROVIDER=composite`.
  - With `auth.oidcAudience`: `OIDC_ISSUER=https://login.microsoftonline.com/<tenantId>/v2.0` and `OIDC_AUDIENCE=<oidcAudience>`.
  - With generation: `GENERATION_PROVIDER=azure-openai`, `GENERATION_MODEL=<model>`, `AZURE_OPENAI_GENERATION_DEPLOYMENT=<openaiGenerationDeployment>`, and `AZURE_OPENAI_GENERATION_API_VERSION=<apiVersion>` only when `apiVersion` is set. Without generation, omit all of them (unset = `/ask` off).
- **mcp:** `MCP_TRANSPORT=http`, `MCP_HTTP_PORT=3001`, `MCP_MAX_ORIGINAL_BYTES=26214400`, and `MCP_ALLOWED_ORIGINS=<mcpAllowedOrigins joined with ",">` only when the list is non-empty. Before implementing, read how the mcp app parses an unset `MCP_ALLOWED_ORIGINS`: `env.example` says blank allows every origin, while `apps/mcp/src/transports/http.ts:103-106` says an empty list rejects every request that carries an Origin header. Record the actual behaviour in the runbook. Non-browser MCP clients send no Origin header, so either way they are unaffected.
- **worker:**
  - `WORKER_CONCURRENCY=3`.
  - With `features.contentScanner`: `CONTENT_SCAN_BASE_URL=http://rag-ollama-scanner/v1` (a single-label host, so `isLikelySelfHosted` accepts it under strict), `CONTENT_SCAN_MODEL=<contentScanner.model>`, `CONTENT_SCAN_TIMEOUT_MS=120000`.
  - With `features.msGraph`: `MS_TENANT_ID`, `MS_CLIENT_ID=<graphClientId>`.
- **parser:** `PARSER_SECRET` only.
- **rag-migrate:** exactly `NODE_ENV`, `DATABASE_URL`, `DATABASE_SSL`, `LOG_LEVEL`; `command: ["node", "node_modules/@rag/db/dist/migrate.js"]`.
- **Strict:** api, mcp and worker get volume `compliance` at `/app/docs/compliance` with files `compliance-vendor-dpa-azure-openai` → `vendor-dpa-azure-openai.md` and `compliance-vendor-azure-openai` → `vendor-azure-openai.json`.
- **Operator env:** `settings.env[...]` is appended as plain values (`shared` → api, mcp, worker). `settings.secretEnv[...]` is appended as secret references. A key that collides with one the spec already sets throws `/settings\.env.*<KEY>/`.
- **`NOT_ON_AZURE` (key → reason):**
  - `GEMINI_API_KEY`, `OPENAI_API_KEY`: models run on Azure OpenAI.
  - `AZURE_OPENAI_API_KEY`, `GENERATION_API_KEY`: refused under managed identity.
  - `GENERATION_BASE_URL`: refused with azure-openai.
  - The six `OBJECT_STORE_*` s3 keys: s3 provider only.
  - `OBJECT_STORE_AZURE_CONNECTION_STRING`: refused in production.
  - `AZURE_OPENAI_APPROVAL_FILE`: the default path is the mount point.
  - `HF_CACHE_DIR`, `PYTHONUNBUFFERED`: set by the image's `ENV`.
  - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `API_PRINCIPALS`, `RAG_API_STATIC_FALLBACK_TOKEN`: opt-in through `settings.env`/`secretEnv`.
  - `PORT`: ACA injects none; the bot defaults to 3978.
  - `OBJECT_STORE_KEY_PREFIX`: no prefix; empty values are never emitted (set it through `settings.env.shared` if wanted).
  - `MCP_ALLOWED_ORIGINS`: emitted only from a non-empty `settings.mcpAllowedOrigins`; the compose default is empty.

`container-app.bicep` maps a spec to `Microsoft.App/containerApps`:

- User-assigned identity chosen by `spec.identity`; `activeRevisionsMode: 'Single'`; `workloadProfileName: 'Consumption'`.
- `registries: [{ server: acrLoginServer, identity }]`; secrets `{ name, keyVaultUrl: '${keyVaultUri}secrets/${name}', identity }`; `cpu: json(spec.cpu)`.
- Liveness and readiness `httpGet` probes when `probePath` is set; volumes with `storageType: 'Secret'`.
- `container-job.bicep` maps to `Microsoft.App/jobs` with `triggerType: 'Manual'`, `replicaRetryLimit: 0`, `manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 }`.

- [ ] **Step 1: Write the failing tests.**
  - `core.test.ts`:
    - `parser is internal-only on 8000 with allowInsecure and the parser-secret reference`.
    - `worker has no ingress and one replica`.
    - `api ingress external follows settings.apiExternal` (both values).
    - `mcp runs the http transport with exactly one replica`.
    - `mcp ingress external follows settings.mcpExternal` (both values).
    - `no env var is emitted with an empty value`: over every spec, with every feature on and with every feature off.
    - `internal ingress allows insecure and external never does`: over every spec.
    - `api, mcp and worker reference every secret through Key Vault, never a literal`: no env var named in `SECRET_ENV_KEYS` has a `value`.
    - `strict mounts both compliance files at /app/docs/compliance on api, mcp and worker`.
    - `no compliance volume when complianceMode is none`.
    - `Application Insights env appears only when enabled`: exact `NODE_OPTIONS` value.
    - `EMBEDDING_REQUESTS_PER_MINUTE is 80% of the deployment's RPM`: capacity 120 → `"576"`.
    - `search-only settings omit GENERATION_PROVIDER`.
    - `migrate job runs the worker image's migrate entrypoint with only database env`.
    - `settings.env cannot override a managed key`: `env.shared.EGRESS_ALLOWED_HOSTS` → throws.
    - `secretEnv adds Key Vault references`.
    - `core apps use the core identity`.
    - `secrets lists every referenced secret exactly once`.
  - `egress.test.ts`:
    - `includes the Azure OpenAI and blob hosts`: hosts only, no scheme.
    - `adds the App Insights ingestion host when enabled`: `eastus2-3.in.applicationinsights.azure.com`.
    - `appends extraEgressHosts and dedupes`.
  - `compose-parity.test.ts`: parse `docker/compose.prod.yml` with `yaml`; map api/mcp/worker/parser → `rag-*`; use `exampleSettings()` with every feature on and `oidcAudience` set.
    - `every compose env key reaches its Azure app unless excluded with a reason`: `composeKeys − NOT_ON_AZURE ⊆ specEnvNames`.
    - `excluded keys are absent from every spec`.
  - `apps-bicep.test.ts` (`describeBicep`):
    - `apps.bicep compiles`.
    - `container apps run in single-revision mode`.
- [ ] **Step 2: Run** `pnpm --filter @rag/infra-azure test -- core egress compose-parity apps-bicep`. Expected: FAIL.
- [ ] **Step 3: Implement** the types, `app-specs/{shared,core,index}.ts`, `egress.ts`, the fixtures and the three Bicep files. Fixture outputs use `containerAppsDefaultDomain: "example.eastus2.azurecontainerapps.io"`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(infra): compute container app specs for parser, api, mcp, worker and the migrate job`.

---

### Task 6: Edge services (web, Teams bot, content scanner) and the Azure Bot

**Files:**

- Create: `infra/azure/src/app-specs/edge.ts` + `edge.test.ts`, `docker/ollama-scanner/Dockerfile`, `infra/azure/src/ollama-image.test.ts`, `infra/azure/bicep/modules/bot.bicep`, `infra/azure/test/bot.test.ts`
- Modify: `infra/azure/src/app-specs/index.ts`, `infra/azure/src/compose-parity.test.ts` (add web → `rag-web`, teams-bot → `rag-teams-bot`), `infra/azure/src/infra-params.ts` (+ `teamsBotEnabled`, `tenantId`, `botAppId`), `infra/azure/src/infra-outputs.ts` (+ `botName: string`, `''` when off), `infra/azure/src/test-fixtures.ts` (`exampleOutputs` gains `botName`), `infra/azure/bicep/main.bicep`

**Interfaces:**

- Consumes: Task 5's `AppSpec`, `buildAppSpecs`, `SCANNER_APP`, fixtures.
- Produces: `buildAppSpecs` now also returns `rag-web` (always), `rag-teams-bot` (when `features.teamsBot`) and `rag-ollama-scanner` (when `features.contentScanner`). `InfraOutputs.botName`.

| name                 | repo                 | identity | cpu/mem | replicas | ingress         | probe         |
| -------------------- | -------------------- | -------- | ------- | -------- | --------------- | ------------- |
| `rag-web`            | `rag-web`            | edge     | 0.5/1Gi | 1–3      | external :3000  | `/api/health` |
| `rag-teams-bot`      | `rag-teams-bot`      | edge     | 0.5/1Gi | 1–1      | external :3978  | `/health`     |
| `rag-ollama-scanner` | `rag-ollama-scanner` | edge     | 4/8Gi   | 1–1      | internal :11434 | `/`           |

Env:

- **Both web and teams-bot:** `NODE_ENV=production`, `DATABASE_SSL=require`, and `RAG_API_URL` = `http://rag-api` when `apiExternal` is false, else `https://rag-api.<containerAppsDefaultDomain>`.
- **web:**
  - `AUTH_ENTRA_CLIENT_ID=<webClientId>`, `AUTH_ENTRA_TENANT_ID=<tenantId>`, `AUTH_URL=https://rag-web.<containerAppsDefaultDomain>`.
  - `RAG_ADMINS_GROUP_ID`, `WEB_AUTH_MODE=entra`.
  - With `msGraph`: `MS_TENANT_ID`, `MS_CLIENT_ID`.
- **teams-bot:** `MICROSOFT_APP_ID`, `MICROSOFT_APP_TENANT_ID`, `BOT_ENTRA_SSO_SCOPE`, `BOT_OAUTH_CONNECTION_NAME`.

Azure Bot (`bot.bicep`, only when `teamsBotEnabled`):

- `Microsoft.BotService/botServices` `bot-rag-<name>`: `location: 'global'`, `kind: 'azurebot'`, sku `F0` (Teams is a standard channel).
- `msaAppType: 'SingleTenant'`, `msaAppId: botAppId`, `msaAppTenantId: tenantId`, `endpoint: 'https://rag-teams-bot.${containerAppsDefaultDomain}/api/messages'` (route at `apps/teams-bot/src/index.ts:93`).
- Channel `MsTeamsChannel` enabled.
- The OAuth connection setting is a runbook step (Task 9), not Bicep.

Scanner image:

- `FROM ollama/ollama:<latest release tag at implementation time>@sha256:<its linux/amd64 digest>`; `ARG SCAN_MODEL=llama3.2:3b`.
- One `RUN` that starts `ollama serve &`, waits until `ollama list` succeeds, pulls `${SCAN_MODEL}`, then stops the server with `kill $!`. `pkill` is not guaranteed in the base image.
- `ENV OLLAMA_HOST=0.0.0.0:11434`.

- [ ] **Step 1: Write the failing tests.**
  - `edge.test.ts`:
    - `web is external on 3000 with AUTH_URL at its own FQDN`.
    - `web and teams-bot reach the api by internal name unless the api is external`: `http://rag-api`, or `https://rag-api.example.eastus2.azurecontainerapps.io`.
    - `teams-bot is external on 3978 with exactly one replica`.
    - `teams-bot is absent when features.teamsBot is off`.
    - `web and teams-bot sign with different scope secrets`: `secretRef` `scope-secret-web` vs `scope-secret-teams-bot`.
    - `the scanner exists only with features.contentScanner and is internal on 11434`.
    - `edge apps use the edge identity`.
    - `internal ingress allows insecure and external never does`: rerun over the full list.
  - `ollama-image.test.ts`:
    - `pins the base image by digest`: the `FROM` line matches `@sha256:[0-9a-f]{64}`.
    - `bakes the default scan model`: `ARG SCAN_MODEL` equals `exampleSettings().contentScanner.model`.
  - `bot.test.ts` (`describeBicep`): `the bot is single-tenant with the Teams channel and the /api/messages endpoint`.
  - `compose-parity.test.ts`: the existing two tests now also cover web and teams-bot.
- [ ] **Step 2: Run** `pnpm --filter @rag/infra-azure test -- edge ollama-image bot compose-parity`. Expected: FAIL.
- [ ] **Step 3: Implement** `edge.ts`, the Dockerfile, `bot.bicep`, and the `main.bicep`/params/outputs additions.
- [ ] **Step 4: Run** the same command, then `docker build --platform linux/amd64 -t rag-ollama-scanner:test docker/ollama-scanner && docker run -d --name scan-test -p 11434:11434 rag-ollama-scanner:test && sleep 5 && curl -s localhost:11434/api/tags | jq -r '.models[].name'; docker rm -f scan-test`. Expected: tests PASS; the curl prints `llama3.2:3b`.
- [ ] **Step 5: Commit** `feat(infra): add web, Teams bot and content-scanner apps plus the Azure Bot`.

---

### Task 7: Deploy CLI (secrets, preflight, ordered rollout)

**Files:**

- Create: `infra/azure/src/{az,secrets,deploy-infra,deploy-apps,cli}.ts`, `infra/azure/src/secrets.test.ts`, `infra/azure/src/deploy-infra.test.ts`, `infra/azure/src/deploy-apps.test.ts`, `infra/azure/test/fake-az.ts`
- Modify: root `package.json` (`"azure:deploy": "pnpm --filter @rag/infra-azure run azure:deploy --"`)

**Interfaces:**

- Consumes: `loadSettings`, `buildInfraParameters`, `parseInfraOutputs`, `buildAppSpecs`.
- Produces:

```ts
export type Az = (args: readonly string[]) => Promise<string>; // stdout; rejects with AzError(stderr) on non-zero
export interface DeployDeps {
  az: Az;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  httpStatus: (url: string) => Promise<number>;
  randomBytes: (n: number) => Buffer;
  tempFile: (
    content: string,
  ) => Promise<{ path: string; remove: () => Promise<void> }>; // mode 0600
}
export const GENERATED_SECRETS: readonly string[]; // the six "generated" catalogue rows
export function requiredOperatorSecrets(s: DeploySettings): string[];
export function databaseUrl(
  user: string,
  password: string,
  fqdn: string,
): string; // postgresql://u:enc(pw)@fqdn:5432/rag
export async function deployInfra(
  s: DeploySettings,
  deps: DeployDeps,
  opts: { whatIf: boolean },
): Promise<InfraOutputs | null>;
export async function readInfraOutputs(
  s: DeploySettings,
  deps: DeployDeps,
): Promise<InfraOutputs>;
export async function deployApps(
  s: DeploySettings,
  o: InfraOutputs,
  imageTag: string,
  deps: DeployDeps,
): Promise<void>;
export class MissingSecretsError extends Error {
  names: string[];
}
export class MigrationFailedError extends Error {
  execution: string;
}
```

`deployInfra` runs these `az` commands in this order:

1. `account set --subscription <id>`.
2. `group show -n <rg> -o none`. On failure, throw: "create resource group <rg> first (runbook §2)".
3. `keyvault list -g <rg> --query [].name -o tsv`.
4. If a vault exists: `keyvault secret show --vault-name <kv> -n postgres-admin-password --query value -o tsv`. A missing secret or vault means generate a new password.
5. Write the parameters file with `tempFile`. Run `deployment group create -g <rg> -n rag-infra -f <pkg>/bicep/main.bicep -p @<file> --query properties.outputs -o json`. With `whatIf`, run `deployment group what-if ...` instead and return `null`.
6. `keyvault secret list --vault-name <kv> --query [].name -o tsv`.
7. Write each missing generated secret, then `postgres-admin-password` when it differs from the value used, then each derived secret when its value differs. Every write is `keyvault secret set --vault-name <kv> --name <n> --file <tempfile> --encoding utf-8 -o none`. Remove the temp file in `finally`.

`deployApps` runs:

1. `account set`.
2. `keyvault secret list`. Missing operator secrets throw `MissingSecretsError`, whose message lists `az keyvault secret set --vault-name <kv> --name <n> --file <path>` for each name.
3. `acr repository show -n <acrName> --image <repo>:<tag> -o none` for each distinct repo, where `acrName` is `acrLoginServer` up to its first dot. A failure throws naming the image.
4. Stages in order, skipping empty ones:
   - `sidecars`: `rag-parser`, `rag-ollama-scanner`.
   - `migrate`: `rag-migrate`.
   - `worker`: `rag-worker`.
   - `backends`: `rag-api`, `rag-mcp`.
   - `frontends`: `rag-web`, `rag-teams-bot`.

   Each stage runs `deployment group create -g <rg> -n rag-apps-<stage> -f <pkg>/bicep/apps.bicep -p @<file> -o none`. If that command fails, the CLI waits 60 s and retries it exactly once. The usual first-deploy cause is a Key Vault or AcrPull role assignment from stage 1 that has not propagated yet. A second failure throws, carrying the ARM error.
   - For each app in the stage, poll `containerapp show -n <app> -g <rg> --query "[properties.latestRevisionName,properties.latestReadyRevisionName]" -o tsv` every 10 s until both columns match. Time out after 10 min with an error naming the app.
   - For the migrate stage, run `containerapp job start -n rag-migrate -g <rg> --query name -o tsv`, then poll `containerapp job execution show -n rag-migrate -g <rg> --job-execution-name <exec> --query properties.status -o tsv` every 10 s for up to 30 min. `Succeeded` continues. `Failed`, `Stopped` or `Degraded` throws `MigrationFailedError`.

5. Smoke check: `httpStatus("https://<app>.<domain><probePath>") === 200` for every external app with a probe. Collect the failures and throw once.

`cli.ts` uses `node:util` `parseArgs`. Flags: `--settings <path>` (resolved against `process.env.INIT_CWD ?? process.cwd()`), `--tag <sha>` (required unless the phase is `infra`), `--phase infra|apps|all` (default `all`) and `--what-if`. When `GITHUB_OUTPUT` is set, the infra phase appends `acr_login_server=<value>` to it.

- [ ] **Step 1: Write the failing tests.** `fake-az.ts` records calls and answers by argument prefix.
  - `secrets.test.ts`:
    - `database-url URL-encodes the password`: `p@ss:w/rd` → `postgresql://ragadmin:p%40ss%3Aw%2Frd@h:5432/rag`.
    - `the generated Postgres password has upper, lower, digit and symbol`.
    - `strict requires both compliance secrets`.
    - `teamsBot requires microsoft-app-password and msGraph requires ms-client-secret`.
    - `secretEnv values are required`.
  - `deploy-infra.test.ts`:
    - `refuses to continue when the resource group does not exist`: no `deployment` call.
    - `deploys infra before writing any secret`.
    - `keeps an existing generated secret and only writes missing ones`.
    - `rewrites database-url when the Postgres FQDN changes`.
    - `reuses the stored Postgres password on re-runs`.
    - `writes secret values through a temp file, never in argv`: no recorded arg contains a generated value.
    - `what-if runs what-if and writes nothing`.
  - `deploy-apps.test.ts`:
    - `stops before any app deployment, naming every missing operator secret`: rejects `MissingSecretsError` whose `names` equal the missing list; no `deployment group create`.
    - `refuses to roll out when an image tag is missing from the registry`.
    - `rolls out sidecars, then the migrate job, then worker, then api and mcp, then web and teams-bot`: deployment names in order.
    - `stops after a failed migrate execution and never deploys the worker`.
    - `waits for each app's latest revision to be ready before the next stage`.
    - `reports every failed smoke check at once`.
    - `retries a failed stage deployment once after 60 s, then gives up`: the first `deployment group create` rejects and the second resolves → the rollout continues, with `sleep(60000)` recorded between them. Both reject → it throws, and the next stage is never deployed.
- [ ] **Step 2: Run** `pnpm --filter @rag/infra-azure test -- secrets deploy-infra deploy-apps`. Expected: FAIL.
- [ ] **Step 3: Implement** `az.ts` (`execFile("az", args)`, no shell), `secrets.ts`, `deploy-infra.ts`, `deploy-apps.ts` and `cli.ts`, keeping each under 400 lines.
- [ ] **Step 4: Run** the same command plus `pnpm --filter @rag/infra-azure typecheck && pnpm lint`. Expected: PASS, no new lint warnings.
- [ ] **Step 5: Commit** `feat(infra): add the Azure deploy CLI with secret seeding, preflight and ordered rollout`.
- [ ] **Step 6: Sandbox end-to-end checkpoint (manual; reuses `rg-rag-sbx` from Task 4).** Before Task 8 automates it, run the whole deploy by hand:
  1. Build and push the images from a workstation: `docker buildx build --platform linux/amd64 --push`, tagged `<acr>/<repo>:sbx1`.
  2. `pnpm azure:deploy --settings <sbx settings> --phase infra`.
  3. Set the operator secrets (dummy values are fine for an Entra sign-in that isn't exercised).
  4. `pnpm azure:deploy --settings <sbx settings> --phase apps --tag sbx1`.

  Expected:
  - The `rag-migrate` execution reaches `Succeeded`. This proves `DATABASE_SSL=require` (verify-full) works against Flexible Server through the private endpoint, and that `0000_init` can create the three extensions as `ragadmin`.
  - api, mcp and worker reach ready revisions. This proves the Key Vault references, managed-identity calls to Azure OpenAI and Blob, and the egress list.
  - With App Insights on, requests appear in the resource within 5 minutes.

  If verify-full fails, switch the Global Constraint to `no-verify`, record the reason in the runbook (Task 9) and in `core.test.ts`'s expected `DATABASE_SSL`, then re-run. Delete `rg-rag-sbx` afterwards. Its Key Vault name stays reserved for 90 days, which is why the next sandbox needs a new `nameSalt`.

---

### Task 8: GitHub Actions deployment workflow

**Files:**

- Create: `.github/workflows/azure-deploy.yml`, `infra/azure/src/workflow.test.ts`

**Interfaces:**

- Consumes: `pnpm azure:deploy --settings <file> --phase infra|apps --tag <sha>` (Task 7). The infra phase writes `acr_login_server` to `GITHUB_OUTPUT`.
- Produces: GitHub Environment contract. Per environment there are vars `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` and `AZURE_DEPLOY_SETTINGS` (the settings JSON); there are no secrets.

Pinned:

- Workflow:
  - `on.workflow_dispatch.inputs.environment` (required).
  - `concurrency: { group: azure-deploy-${{ inputs.environment }}, cancel-in-progress: false }`.
  - `permissions: { contents: read, id-token: write, packages: read }`.
- `infra` job:
  - `environment: ${{ inputs.environment }}`.
  - Setup: checkout; corepack pnpm `9.12.0`; `actions/setup-node`; `pnpm install --frozen-lockfile`; `pnpm --filter "@rag/infra-azure..." run build` (builds `@rag/core` and its deps; the infra package has no build script and is skipped).
  - Write the settings: `printf '%s' "$SETTINGS" > "$RUNNER_TEMP/settings.json"`, with `SETTINGS` from `vars.AZURE_DEPLOY_SETTINGS`.
  - `azure/login@v2` with the three vars.
  - `pnpm azure:deploy --settings $RUNNER_TEMP/settings.json --phase infra`. Output: `acr_login_server`.
- `build` job:
  - `needs: infra`, same environment.
  - Matrix `image` × `dockerfile` × `context`:
    - `rag-api`/`apps/api/Dockerfile`/`.`
    - `rag-mcp`/`apps/mcp/Dockerfile`/`.`
    - `rag-worker`/`apps/worker/Dockerfile`/`.`
    - `rag-web`/`apps/web/Dockerfile`/`.`
    - `rag-teams-bot`/`apps/teams-bot/Dockerfile`/`.`
    - `rag-parser`/`services/parser-py/Dockerfile`/`services/parser-py`
    - `rag-ollama-scanner`/`docker/ollama-scanner/Dockerfile`/`docker/ollama-scanner`
  - The scanner row is skipped when `!fromJSON(vars.AZURE_DEPLOY_SETTINGS).features.contentScanner`.
  - Log in to `ghcr.io` with `GITHUB_TOKEN` (the warm-base image), then `az acr login -n <acr name>`.
  - `docker/build-push-action` with `platforms: linux/amd64`, `push: true`, `tags: <acr>/<image>:${{ github.sha }}`.
- `apps` job: `needs: [infra, build]`, same environment, same setup, then `pnpm azure:deploy --settings ... --phase apps --tag ${{ github.sha }}`.

- [ ] **Step 1: Write the failing tests** in `workflow.test.ts` (parse with `yaml`):
  - `requests an OIDC token and no repository secrets other than GITHUB_TOKEN`: `permissions['id-token'] === 'write'`; the file text matches no `secrets\.(?!GITHUB_TOKEN)`.
  - `builds every image with an existing Dockerfile`: the matrix image set equals the 7 repos above, and every `dockerfile` path exists on disk.
  - `tags images with the commit SHA`.
  - `rolls out only after infra and build`: `apps.needs` contains both.
  - `runs infra and apps in the dispatched environment`.
- [ ] **Step 2: Run** `pnpm --filter @rag/infra-azure test -- workflow`. Expected: FAIL, the workflow file is missing.
- [ ] **Step 3: Implement** the workflow.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `ci: add the manual Azure deploy workflow`.

---

### Task 9: Runbook, decision record and docs wiring

**Files:**

- Create: `docs/operations/AZURE-DEPLOYMENT.md`
- Modify: `docs/architecture/DECISIONS.md` (index row + D-38; D-03 status line), `docs/README.md` ("Start here" row "Deploy to Azure"; Operations table row), `AGENTS.md` ("Where to find things" row: `Azure deployment | infra/azure/ (Bicep + deploy CLI); runbook docs/operations/AZURE-DEPLOYMENT.md`), `docs/operations/AZURE-OPENAI-EMBEDDINGS.md` (one line in §3 "On another container platform" pointing Azure Container Apps operators to the runbook), `infra/azure/AGENTS.md` (link the runbook)

**Interfaces:**

- Consumes: the whole deployment. The runbook documents the CLI flags, the settings file, the secret catalogue and the app table without restating code.

Runbook front matter: `title`, `status: current`, `last_verified`, `answers`, `read_when`, `code: [infra/azure/src/cli.ts, infra/azure/src/app-specs/index.ts, infra/azure/bicep/main.bicep]`. Sections, in order:

1. **What gets deployed**: the service map and app table.
2. **Prerequisites**:
   - Create the resource group.
   - Deployer roles: Owner on the RG, or Contributor + User Access Administrator.
   - Register providers `Microsoft.App`, `Microsoft.CognitiveServices`, `Microsoft.DBforPostgreSQL`, `Microsoft.BotService`, `Microsoft.OperationalInsights`, `Microsoft.Insights`, `Microsoft.ContainerRegistry`, `Microsoft.KeyVault`, `Microsoft.Network`, `Microsoft.Storage`.
   - Model quota in the region.
   - The `ghcr.io` warm-base package must be readable by the workflow's `GITHUB_TOKEN`.
3. **Entra app registrations**:
   - Web sign-in: redirect `https://rag-web.<domain>/api/auth/callback/microsoft-entra-id`, `groupMembershipClaims: "SecurityGroup"`.
   - API/MCP audience (`OIDC_*`).
   - Graph connector (permissions as in `env.example`).
   - Bot app, plus the OAuth connection: `az bot authsetting create -g <rg> -n <botName> -c <oauthConnectionName> --client-id <bot appId> --client-secret <secret> --service Aadv2 --provider-scope-string <ssoScope> --parameters tenantId=<tenant> tokenExchangeUrl=<appIdUri>`.
   - GitHub OIDC app with federated credential subject `repo:<owner>/<repo>:environment:<env>`.
4. **Settings file**: the fields and the model-version lookup.
5. **First deploy**:
   - Run `--phase infra`. The ACA domain now exists, so register the redirect URIs.
   - Set the operator secrets.
   - Run the workflow.
6. **Strict mode**:
   - Compliance secrets (Key Vault max 25 KB per secret).
   - Content scanner.
   - Approval record region and deployment type.
   - App Insights ingestion host is covered by the Microsoft DPA.
   - Say exactly what the egress check covers. It asserts the configured ingestion host at boot. The exporter's own traffic does not pass through `EgressPolicy`. The SDK's usage telemetry (statsbeat) is switched off in code.
7. **Moving an existing corpus**:
   - Temporarily allow the operator IP: `az postgres flexible-server update --public-access Enabled` plus a firewall rule.
   - `pg_restore --no-owner --role=ragadmin` with libpq `sslmode=require`.
   - Disable public access again.
   - Re-embed only if the source model differs (`AZURE-OPENAI-EMBEDDINGS.md` §6).
   - Originals reach Blob on the next sync.
8. **Routine deploys and rollback**:
   - `az containerapp revision list` / `revision activate`.
   - Migrations are forward-only, so rolling back across one means PITR restore.
   - Secret rotation. Set a new Key Vault version, then restart the affected apps (`az containerapp revision restart`). Container Apps read secret values when a revision starts. Rotate `scope-secret-web` / `scope-secret-teams-bot` together with `internal-scope-jwt-secrets`, which the CLI re-derives on its next run.
   - Revision overlap. During a revision switch the single-replica Teams bot and MCP server briefly run as two instances. In-flight MCP sessions and pending bot SSO exchanges are dropped on every deploy.
   - Tearing down and recreating an environment. Delete the resource group, then purge the soft-deleted Azure OpenAI account (`az cognitiveservices account purge`). The Key Vault cannot be purged (purge protection), so set a new `nameSalt` before redeploying.
9. **Troubleshooting**:
   - A Key Vault reference fails (the CLI's one retry covers role propagation; a second failure is a real missing role or secret).
   - Database TLS. The result of the Task 7 sandbox checkpoint (verify-full or the `no-verify` fallback), and the libpq spelling (`sslmode=require`) for `pg_dump`/`psql`.
   - `MCP_ALLOWED_ORIGINS` unset. What the mcp app does in that case, as recorded in Task 5.
   - A 301 on an internal call.
   - The migrate job failed (Log Analytics `ContainerAppConsoleLogs_CL`, filtered by job execution).
   - Egress refused at boot.
10. **Cost**: a monthly estimate for the example settings, one line per resource, priced from the Azure retail prices API on the day of writing. The always-on 4 vCPU / 8 GiB scanner (contentScanner) and the Flexible Server SKU are the two largest lines. Explain why the scanner keeps one minimum replica: a cold start of its multi-GB image exceeds the 120 s `CONTENT_SCAN_TIMEOUT_MS`, which would quarantine documents.
11. **Not in this deployment**: the "deliberately not adopted" list with reasons, plus follow-ups:
    - Key Vault firewall with a VNet runner.
    - Per-app identities.
    - Custom domains, Front Door and IP restrictions on external apps.
    - A non-admin Postgres role. This is an explicit go-live decision for the operator: apps connect as `ragadmin`, a member of `azure_pg_admin` (not a superuser).

D-38 "Azure reference deployment: Container Apps and Flexible Server":

- **Date:** today.
- **Decision:** the service map.
- **Why:** managed PITR, HA and encryption at rest, plus Flexible Server PG16 shipping pgvector 0.8.7, meet D-03's original managed-Postgres objections, which were extension parity, image-change REINDEX and WAL archiving.
- **Rejected:** a Postgres container on Azure Files (unsupported storage for Postgres); AKS (ops weight).
- **Consequences:** the REINDEX hazard moves to Azure-managed minor upgrades. `hnsw.iterative_scan` is available (D-11). `docker/compose.prod.yml` stays the self-host option.
- **Status:** active.

- [ ] **Step 1: Write the docs** above.
- [ ] **Step 2: Run** `node scripts/check-docs.mjs && pnpm format:check`. Expected: exit 0, no errors.
- [ ] **Step 3: Run the full gate:** `pnpm -r build && pnpm typecheck && pnpm lint && REQUIRE_BICEP=1 pnpm test`. Expected: PASS.
- [ ] **Step 4: Commit** `docs: add the Azure deployment runbook and decision D-38`.

---

## Acceptance (after all tasks, against a real subscription)

- [ ] `pnpm azure:deploy --settings <file> --phase infra --what-if` lists only creates on an empty RG.
- [ ] The workflow run for a fresh environment finishes green. `https://rag-web.<domain>/api/health` returns 200; sign-in works; a question returns a cited answer.
- [ ] `az containerapp job execution list -n rag-migrate -g <rg>` shows one `Succeeded` execution, older than the worker's latest revision. The execution's logs show the TLS mode the runbook records.
- [ ] Application Insights shows requests from `rag-api` and dependency calls to `<account>.openai.azure.com`.
- [ ] Re-running the workflow with no changes writes no Key Vault secret (only the CLI log shows "unchanged").
