---
title: Azure deployment — implementation plan
status: current
last_verified: 2026-12-15
answers: The task-by-task plan that deploys rag-system to Azure — Container Apps, PostgreSQL Flexible Server, Azure OpenAI, Blob Storage, Key Vault, Application Insights and Azure Bot — with Terraform and a TypeScript deploy CLI.
read_when: Executing or reviewing the Azure deployment work.
---

# Azure Deployment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for
> tracking.

**Goal:** One command (and one GitHub Actions workflow) provisions a complete, isolated rag-system environment on
Azure and rolls out all seven services on Azure-native infrastructure, with Azure OpenAI for embeddings and answers.

**Architecture:** Two-stage deployment, all infrastructure as Terraform (owner decision 2026-12-16). Stage 1 is the
root module `infra/azure/terraform/infra`: network, identities, Key Vault, registry, observability, Azure OpenAI,
Postgres, Blob, the Container Apps environment and the Azure Bot. Stage 2 is the root module
`infra/azure/terraform/apps`, a thin `for_each` that turns `AppSpec` objects into Container Apps and one migration
job. It is applied once per rollout stage, each stage with its own state file. The specs are computed in TypeScript,
so every rule about env, secrets, ingress, replicas and compliance mounts is unit-tested without Azure; Terraform's own
`terraform test` with a mocked `azurerm` provider pins the resource shapes. A TypeScript CLI runs the stages in the
order `packages/db/AGENTS.md` requires: migrate before the worker, worker before api/mcp.

**Tech Stack:** Terraform ≥ 1.11 (pinned `1.17.3` in CI) with `hashicorp/azurerm` `~> 5.16` and an `azurerm` remote
state backend, Azure CLI, TypeScript + zod + vitest (new workspace package `@rag/infra-azure`),
`@azure/monitor-opentelemetry`, GitHub Actions with OIDC.

**Spec:** none written. This plan argues from the request ("deploy the generic RAG system to Azure, everything
configured for Azure, using Azure models and any other services the system can take advantage of") and the repo's
binding contracts: root `AGENTS.md`, `packages/db/AGENTS.md`, `docs/operations/AZURE-OPENAI-EMBEDDINGS.md`,
`docs/architecture/DECISIONS.md` (D-03, D-05, D-06, D-07, D-09, D-29, D-33), `env.example` and
`docker/compose.prod.yml`. The service map below plays the spec's role. Executors read it before any task.

## Azure service map (the decisions this plan makes)

| Concern                | Azure service and configuration                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Compute (7 services)   | Azure Container Apps, workload-profiles environment (Consumption), VNet-integrated, peer-traffic encryption on. One resource group per environment (D-05).                                                                                                                                                                                                                      |
| Migrations             | Container Apps **manual job** `rag-migrate` on the worker image, run by the CLI before the worker rolls out.                                                                                                                                                                                                                                                                    |
| Images                 | Azure Container Registry **Premium** (private endpoint, public access off, admin user off), pulled by managed identity over the VNet. Built on the GitHub runner (`linux/amd64`) and pushed inside a JIT lease.                                                                                                                                                                 |
| Database               | Azure Database for PostgreSQL Flexible Server **16** (pgvector 0.8.7), public access disabled + private endpoint, 35-day PITR. Reverses D-03's managed-Postgres rejection → new D-38.                                                                                                                                                                                           |
| Embeddings             | Azure OpenAI `text-embedding-3-large` v`1` at 768 dims (already the default provider in code).                                                                                                                                                                                                                                                                                  |
| Answers                | Azure OpenAI `gpt-6-astra` v`2026-09-03` on the same account (DataZoneStandard; set by the deployment, code default unchanged).                                                                                                                                                                                                                                                 |
| Model auth             | `AZURE_OPENAI_AUTH=managed-identity`, account `disableLocalAuth: true`, private endpoint, public access off, role Cognitive Services OpenAI User.                                                                                                                                                                                                                               |
| Original files         | Blob Storage, shared-key auth off, private endpoint, public access off, managed identity, user-delegation SAS (already in code).                                                                                                                                                                                                                                                |
| Secrets                | Key Vault (RBAC, private endpoint, public access off) referenced by Container Apps secrets; strict-mode compliance files mounted from Key Vault as files.                                                                                                                                                                                                                       |
| Identity               | Two user-assigned identities: `core` (api, mcp, worker, migrate: OpenAI, Blob, KV, ACR) and `edge` (parser, web, teams-bot, scanner: KV, ACR).                                                                                                                                                                                                                                  |
| Logs / APM             | Log Analytics (container console logs) + workspace-based Application Insights via OpenTelemetry in api/mcp/worker (**new code**, Task 2), ingesting only through an Azure Monitor Private Link Scope.                                                                                                                                                                           |
| Layer 1.5 content scan | Ollama on Container Apps (internal ingress, model baked into the image). Required under `strict`; reached as `http://rag-ollama-scanner/v1`.                                                                                                                                                                                                                                    |
| Teams                  | Azure Bot (SingleTenant) + Teams channel pointing at `rag-teams-bot`.                                                                                                                                                                                                                                                                                                           |
| Sign-in / API auth     | Entra ID app registrations (web sign-in, API audience, Graph connector, bot, GitHub OIDC), created by the operator from the runbook.                                                                                                                                                                                                                                            |
| CI/CD                  | GitHub Actions `azure-deploy.yml`, OIDC federated credential, GitHub Environments holding the settings JSON as a variable.                                                                                                                                                                                                                                                      |
| Private access         | Every PaaS resource has a private endpoint and public network access off (owner decision 2026-12-16). From outside the VNet (CI runners, operators), the `azure:access` CLI opens a just-in-time lease: one caller IP for a capped number of minutes, closed in `finally` and swept hourly. Public by necessity: Container Apps ingress for web, teams-bot and an external MCP. |
| Infrastructure as code | Terraform (owner decision 2026-12-16). Two root modules (`infra`, `apps`); state in an operator-created Storage Account (`azurerm` backend, Entra auth, blob versioning), one state file per root and per rollout stage.                                                                                                                                                        |

**Deliberately not adopted** (each goes in the runbook's "Not in this deployment" list with its reason):

- Azure AI Search: D-06 keeps vectors in Postgres.
- Document Intelligence: D-09; it would also send document bytes to another service.
- Azure AI Content Safety as Layer 1.5: a hosted API, which `content-safety.ts` refuses by design.
- Service Bus: D-07.
- Cohere Rerank on Foundry: D-29 keeps the reranker off, and `strict` refuses hosted rerankers.
- Entra auth to Postgres: it touches 7 connection sites, including libpq tools.
- Front Door/WAF and custom domains: the owner kept Container Apps public ingress for web, teams-bot and MCP (2026-12-16).
- Self-hosted VNet runners, point-to-site VPN and Bastion: the owner chose just-in-time leases (2026-12-16).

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

- Azure public cloud only; private DNS zone names are literals: `privatelink.openai.azure.com`, `privatelink.blob.core.windows.net`, `privatelink.vaultcore.azure.net`, `privatelink.postgres.database.azure.com`, `privatelink.azurecr.io`, `privatelink.monitor.azure.com`, `privatelink.oms.opinsights.azure.com`, `privatelink.ods.opinsights.azure.com`, `privatelink.agentsvc.azure-automation.net`.
- Private by default: Key Vault, ACR, Postgres, Blob and Azure OpenAI set `public_network_access_enabled = false` with a private endpoint and default-deny network rules; App Insights ingests only through the private link scope. Terraform sets that baseline and ignores `public_network_access_enabled`, the network rule block and `tags` afterwards, because the JIT lease (Task 7) owns them while a lease is open. Nothing in Terraform, settings or the CLI allow-lists a standing IP.
- One resource group per environment. The CLI never creates it, and refuses to run when it is missing.
- Postgres major version `16`; `azure.extensions` = `VECTOR,PG_TRGM,UUID-OSSP`; database `rag`, charset `UTF8`, collation `en_US.utf8`; admin login `ragadmin`.
- `EMBEDDING_PROVIDER=azure-openai`, `EMBEDDING_MODEL=text-embedding-3-large`, model version `1`, `EMBEDDING_DIMENSIONS=768`, `AZURE_OPENAI_API_VERSION=2024-10-21`.
- Generation model `gpt-6-astra` (owner decision 2026-12-16; version `2026-09-03` in `eastus2`, offered as GlobalStandard and DataZoneStandard). The version is a required setting (look it up with `az cognitiveservices model list -l <location>`).
- `deploymentType` → Azure SKU: `standard`→`Standard`, `datazone-us`→`DataZoneStandard` (default), `global`→`GlobalStandard`. `strict` refuses `global` and any location outside `US_AZURE_REGIONS` (`packages/core/src/azure-approval.ts`). Default location `eastus2`.
- `AZURE_OPENAI_AUTH=managed-identity` and `OBJECT_STORE_AZURE_AUTH=managed-identity` everywhere. No Azure key, connection string or secret value ever appears in Terraform code, Terraform state or plan output, a settings file, a workflow file or a process argv.
- Terraform: `required_version = ">= 1.11"`, `hashicorp/azurerm` `~> 5.16`, `.terraform.lock.hcl` committed, `terraform fmt -check -recursive` clean. Provider block sets `storage_use_azuread = true` (shared keys are off). Backend `azurerm` with partial configuration supplied by the CLI (`use_azuread_auth = true`); state keys are `<name>/infra.tfstate` and `<name>/apps-<stage>.tfstate`.
- No secret value in Terraform state. Key Vault secrets are written by the CLI through `az`, never managed by Terraform; Container Apps reference them by versionless URI. The Postgres admin password reaches Terraform only as an `ephemeral = true`, `sensitive = true` variable feeding `administrator_password_wo` (with `administrator_password_wo_version`), from a 0600 temp var file.
- The resource group and the Terraform state Storage Account exist before the CLI runs (runbook §2). Terraform reads the resource group with a `data` source and never creates either.
- `DATABASE_SSL=require` (verify-full); `DATABASE_URL` carries no `sslmode`. That the Flexible Server certificate verifies through the private endpoint is an assumption until the Task 8 sandbox checkpoint proves it. If it fails there, the documented fallback is `no-verify` (TLS without certificate verification), recorded in the runbook. Do not ship a silent switch between the two.
- Globally unique resource names use `local.uniq = substr(sha256("${data.azurerm_resource_group.this.id}/${var.name_salt}"), 0, N)` (lowercase hex). Key Vault purge protection holds a deleted vault's name for 90 days, and Azure OpenAI holds a soft-deleted account's name for 48 hours, so recreating an environment needs a new `nameSalt`.
- No Container Apps env var is ever emitted with an empty value: a key whose Azure value would be empty is omitted. `NOT_ON_AZURE` names every compose key that is omitted this way.
- `SENTRY_DSN` and `APPLICATIONINSIGHTS_CONNECTION_STRING` are mutually exclusive. Both are OpenTelemetry-based and would contend for the global tracer, so config loading refuses both together.
- Migration ownership: only the `rag-migrate` job runs `node node_modules/@rag/db/dist/migrate.js`, and always before the worker revision. api/mcp never run it.
- `rag-mcp` and `rag-teams-bot` run exactly one replica (in-memory MCP sessions; bot `MemoryStorage`).
- Internal ingress sets `allowInsecure: true` (`allow_insecure_connections`); external ingress sets `allowInsecure: false`.
- Images are `linux/amd64`, tagged with the git SHA, never `latest`. Image repos: `rag-api`, `rag-mcp`, `rag-worker`, `rag-web`, `rag-teams-bot`, `rag-parser`, `rag-ollama-scanner`.
- Real environment settings files (`infra/azure/environments/*.json` except `example.json`) are gitignored.
- No file outside `docs/` cites `docs/operations/AZURE-DEPLOYMENT.md` before Task 10 creates it, because `scripts/check-docs.mjs` fails on unresolved citations.
- Node services log through pino. The CLI writes through `process.stdout.write`/`process.stderr.write`, never `console.*`; `eslint.config.js` is hook-protected, so do not add overrides. 800-line file cap. Tests colocated (`foo.ts` → `foo.test.ts`).
- The App Insights loader needs Node ≥ 22.15.0 at runtime; the `node:22-slim` images satisfy it.

## Review Focus

1. **An internal call hits an HTTP→HTTPS redirect.** `http://rag-api` answered with a 301 turns the web BFF's POST
   into a GET, and `egressSafeFetch` refuses redirects. Expected: every internal-ingress spec sets `allowInsecure:
true`. Pinned in Task 5 (`internal ingress allows insecure and external never does`) and Task 6 (`web and
teams-bot reach the api by internal name unless the api is external`).
2. **A Key Vault reference names a secret that does not exist.** The revision fails to provision with an opaque ARM
   error. Expected: the CLI lists every missing secret by name, with the command to set it, before any app
   deployment. Pinned in Task 8 (`stops before any apply, naming every missing operator secret`).
3. **The migration fails mid-rollout.** Expected: nothing after the job rolls out; the worker, api and mcp keep
   serving their previous revision. Pinned in Task 8 (`stops after a failed migrate execution and never applies the
worker stage`).
4. **The App Insights ingestion host is missing from `EGRESS_ALLOWED_HOSTS`, or the SDK sends its own usage
   telemetry to an unlisted Microsoft host.** Expected: the computed allow-list includes the ingestion host, a
   service handed a host off the list refuses to start rather than export, and statsbeat is off. The statsbeat test
   is `initMonitoring turns off the SDK's own usage telemetry before starting`. Pinned in Task 2
   (`initMonitoring refuses an ingestion host outside EGRESS_ALLOWED_HOSTS and starts nothing`) and Task 5 (`adds the
App Insights ingestion host when enabled`).
5. **`strict` without the compliance files.** api, mcp and worker would crash-loop on boot. Expected: both files are
   mounted at `/app/docs/compliance` and the CLI refuses to roll out when either secret is absent. Pinned in Task 5
   (`strict mounts both compliance files at /app/docs/compliance on api, mcp and worker`) and Task 8 (`strict
requires both compliance secrets`).
6. **A private resource is left open after a failed run.** A crashed deploy or an operator who forgets to close
   leaves Key Vault or Postgres reachable from one IP. Expected: every lease is closed in `finally`, a failed close
   prints the command to finish it, `status` fails on drift, and the hourly sweep closes expired leases. Pinned in
   Task 7 (`withAccess closes every lease even when the work throws`, `status reports drift`), Task 8 (`closes
state, Key Vault and registry access when the rollout throws`) and Task 9 (`closes registry access even when the
build fails`).

---

## Ordering and parallel lanes

- **Task 2** (App Insights, application code) depends on no other task. It can run in a parallel lane at any point
  before Task 5, which needs `appInsightsIngestionEndpoint`.
- **Tasks 3–4** (Terraform `infra` root) and **Task 5** (TypeScript specs) meet only at `InfraOutputs`. Once Task 4's Interfaces block
  is accepted, Task 5 can start in parallel with Task 4's sandbox checkpoint.
- **The two manual sandbox checkpoints** (end of Task 4, end of Task 8) are the plan's walking skeleton. Do not start
  Task 5 until the Task 4 checkpoint passes, or Task 9 until the Task 8 checkpoint passes.

## File structure

```
infra/azure/                      @rag/infra-azure (new workspace package; never built, run with tsx)
  AGENTS.md                       trip-wires for this package
  package.json  tsconfig.json  vitest.config.ts
  environments/example.json       committed example settings (real ones gitignored)
  terraform/
    .gitignore                    .terraform/, *.tfstate*, *.tfplan (lock files stay committed)
    infra/                        root module, stage 1: infrastructure
      versions.tf variables.tf outputs.tf main.tf network.tf identity.tf keyvault.tf registry.tf
      monitoring.tf containerapps-env.tf openai.tf postgres.tf storage.tf bot.tf .terraform.lock.hcl
      tests/foundation.tftest.hcl data.tftest.hcl bot.tftest.hcl
    apps/                         root module, stage 2: AppSpec[] → container apps / jobs (one state per stage)
      versions.tf variables.tf main.tf outputs.tf .terraform.lock.hcl
      tests/apps.tftest.hcl
    modules/private-endpoint/     private endpoint + DNS zone group
  src/
    settings.ts                   DeploySettings schema + loadSettings
    infra-vars.ts                 DeploySettings → infra root variables (+ the separate secret var file)
    infra-outputs.ts              `terraform output -json` → InfraOutputs
    apps-vars.ts                  AppSpec[] + InfraOutputs → apps root variables
    app-spec.ts                   AppSpec / EnvVar types
    app-specs/shared.ts core.ts edge.ts index.ts   buildAppSpecs
    egress.ts                     egressHosts
    secrets.ts                    secret catalogue logic
    az.ts                         Az runner (child_process) + AzError
    tf.ts                         Tf runner (child_process) + TfError, backend-config args
    access/targets.ts leases.ts jit.ts   just-in-time private access (open/close/withAccess/sweep)
    access-cli.ts                 `pnpm azure:access` (open, close, status, close-expired)
    public-ip.ts                  caller IPv4 lookup for leases
    deploy-infra.ts deploy-apps.ts cli.ts
    test-fixtures.ts              exampleSettings / exampleOutputs
  test/terraform.ts               terraformAvailable, runTerraformTests, describeTerraform
  test/terraform.test.ts          runs `terraform test` for both roots under vitest
docker/ollama-scanner/Dockerfile  Ollama image with the scan model baked in
.github/workflows/azure-deploy.yml
.github/workflows/azure-access-sweep.yml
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

### Task 3: Foundation infrastructure in Terraform (network, private DNS, identities, Key Vault, registry, observability, Container Apps environment)

**Files:**

- Create: `infra/azure/terraform/.gitignore`, `infra/azure/terraform/infra/{versions,variables,main,network,identity,keyvault,registry,monitoring,containerapps-env,outputs}.tf`, `infra/azure/terraform/infra/.terraform.lock.hcl`, `infra/azure/terraform/modules/private-endpoint/{main,variables,outputs}.tf`, `infra/azure/terraform/infra/tests/foundation.tftest.hcl`, `infra/azure/test/terraform.ts`, `infra/azure/test/terraform.test.ts`
- Modify: `infra/azure/src/settings.ts` + `settings.test.ts` + `environments/example.json` (add `terraformState`), `infra/azure/AGENTS.md` (Terraform replaces the Bicep note; `terraform test` needs Terraform ≥ 1.11 on PATH), `.github/workflows/ci.yml`

**Interfaces:**

- Consumes: `DeploySettings` (Task 1).
- Produces:
  - `DeploySettings.terraformState: { resourceGroup: string; storageAccount: string /* /^[a-z0-9]{3,24}$/ */; container: string /* default "tfstate" */ }`.
  - Test helpers in `infra/azure/test/terraform.ts`:
    - `terraformAvailable(): boolean` (`terraform version` exits 0).
    - `runTerraformTests(root: "infra" | "apps"): { code: number; output: string }`: runs `terraform -chdir=<root> init -backend=false -input=false` then `terraform -chdir=<root> test -no-color`, with `TF_IN_AUTOMATION=1`.
    - `describeTerraform` = `describe.skipIf(!terraformAvailable() && process.env.REQUIRE_TERRAFORM !== "1")`. With `REQUIRE_TERRAFORM=1` and no Terraform, the suite fails.
  - `infra` root module: `backend "azurerm" {}` (partial configuration; the CLI supplies the rest). Variables: `name`, `name_salt`, `location`, `resource_group_name`, `address_space`, `deployer_principal_id`, `app_insights_enabled`. Outputs (exact snake_case names; `sensitive = true` where marked): `acr_login_server`, `acr_name`, `key_vault_name`, `key_vault_uri`, `core_identity_id`, `core_identity_client_id`, `edge_identity_id`, `edge_identity_client_id`, `container_apps_environment_id`, `container_apps_default_domain`, `app_insights_connection_string` (sensitive; `""` when disabled).
  - `modules/private-endpoint` variables: `name`, `location`, `resource_group_name`, `subnet_id`, `target_resource_id`, `subresource_name`, `private_dns_zone_ids` (list). It creates the endpoint with a `private_dns_zone_group`.

Pinned resources (names use `<abbr>-rag-<name>`, plus `local.uniq` where global uniqueness is needed; see Global Constraints). `data "azurerm_resource_group" "this"` reads the existing group.

- VNet `vnet-rag-<name>`:
  - `snet-aca` = `cidrsubnet(address_space, 7, 0)` (a /23), delegated to `Microsoft.App/environments`.
  - `snet-pe` = `cidrsubnet(address_space, 8, 2)` (a /24), `private_endpoint_network_policies = "Disabled"`.
  - The nine private DNS zones from Global Constraints, each linked to the VNet.
- Identities `id-rag-<name>-core` and `id-rag-<name>-edge`.
- Key Vault `kv-rag-<name>-<uniq6>`:
  - `rbac_authorization_enabled = true`, `purge_protection_enabled = true`, `soft_delete_retention_days = 90`.
  - `public_network_access_enabled = false`, `network_acls { default_action = "Deny", bypass = "AzureServices", ip_rules = [] }`, private endpoint `vault`.
  - `lifecycle { ignore_changes = [public_network_access_enabled, network_acls] }`: the just-in-time firewall (Task 7) owns those two while a lease is open.
  - Roles: Key Vault Secrets User (`4633458b-17de-408a-b874-0445c86b69e6`) → core and edge; Key Vault Secrets Officer (`b86a8fe4-44ce-4948-aee5-eccb2c155cd7`) → deployer.
- ACR `acrrag<name><uniq6>`: **Premium** (private endpoints need it), `admin_enabled = false`, `public_network_access_enabled = false`, `network_rule_set { default_action = "Deny" }`, `network_rule_bypass_option = "AzureServices"`, `data_endpoint_enabled = true`, private endpoint `registry`, same `ignore_changes` rule for `public_network_access_enabled` and `network_rule_set`. Roles: AcrPull (`7f951dda-4ed3-4680-a7ca-43fe172d538d`) → core and edge; AcrPush (`8311e382-0749-4cb8-b61a-304f252e45ec`) → deployer.
- Log Analytics (`PerGB2018`, 30-day retention). Its ingestion stays public: the Container Apps platform ships console logs from outside the VNet.
- Only when `app_insights_enabled`:
  - App Insights (`application_type = "web"`, workspace-based), `internet_ingestion_enabled = false`, `internet_query_enabled = true`.
  - Azure Monitor Private Link Scope `ampls-rag-<name>` (`ingestion_access_mode = "PrivateOnly"`, `query_access_mode = "Open"`), a scoped service for the App Insights component, and a private endpoint `azuremonitor` whose DNS zone group lists the monitor, oms, ods, agentsvc and blob zones.
- Managed environment `cae-rag-<name>`:
  - `workload_profile { name = "Consumption", workload_profile_type = "Consumption" }`.
  - `infrastructure_subnet_id` = `snet-aca`, `internal_load_balancer_enabled = false` (web, teams-bot and an external MCP need public ingress; owner decision 2026-12-16).
  - `logs_destination = "log-analytics"`, `mutual_tls_enabled = true` (peer-traffic encryption).
- Provider block: `features {}`, `storage_use_azuread = true`, `subscription_id = var.subscription_id` is **not** used; the CLI sets `ARM_SUBSCRIPTION_ID`.

Before relying on them, confirm each role GUID with `az role definition list --name "<role name>" --query "[].name" -o tsv`.

- [ ] **Step 1: Write the failing tests.**
  - `foundation.tftest.hcl` (`mock_provider "azurerm"`, `override_data` giving `data.azurerm_resource_group.this` a fixed id, `command = plan`):
    - `the Container Apps subnet is delegated and the endpoint subnet allows private endpoints`.
    - `all nine private DNS zones exist and are linked to the VNet`.
    - `Key Vault uses RBAC, purge protection and no public network access`.
    - `the registry is Premium with no admin user and no public network access`.
    - `Key Vault and the registry have private endpoints for vault and registry`.
    - `role assignments grant AcrPull, AcrPush, Key Vault Secrets User and Secrets Officer`: each GUID ends some `role_definition_id`.
    - `the environment encrypts peer traffic`.
    - `App Insights ingests only through the private link scope when enabled`: one run with `app_insights_enabled = true` (AMPLS `PrivateOnly`, component `internet_ingestion_enabled = false`, an `azuremonitor` endpoint) and one with `false` (no AMPLS, no component).
    - `globally unique names change with name_salt`: two runs with different `name_salt`, asserting different Key Vault names.
  - `infra/azure/test/terraform.test.ts` (inside `describeTerraform`): `infra root terraform tests pass`: `runTerraformTests("infra").code === 0`.
  - `settings.test.ts`: `requires terraformState with a valid storage account name`: `storageAccount: "Bad-Name"` → throws `/terraformState\.storageAccount/`.
- [ ] **Step 2: Run** `pnpm --filter @rag/infra-azure test -- terraform settings`. Expected: FAIL (no root module; no `terraformState`).
- [ ] **Step 3: Implement** the root module, the private-endpoint module and the settings change. Run `terraform -chdir=infra/azure/terraform/infra init -backend=false` once and commit the resulting `.terraform.lock.hcl` (with `terraform providers lock -platform=linux_amd64 -platform=darwin_arm64`). `ci.yml`: before "Unit tests", add `hashicorp/setup-terraform@v3` (`terraform_version: 1.17.3`, `terraform_wrapper: false`) and a step `terraform fmt -check -recursive infra/azure/terraform`; give "Unit tests" `env: REQUIRE_TERRAFORM: "1"`.
- [ ] **Step 4: Run** `pnpm --filter @rag/infra-azure test -- terraform settings && terraform fmt -check -recursive infra/azure/terraform && terraform -chdir=infra/azure/terraform/infra validate`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(infra): add foundation Terraform (network, private DNS, identities, Key Vault, ACR, observability, ACA environment)`.

---

### Task 4: Data and AI services (Azure OpenAI, Postgres, Blob) and the infra contract

**Files:**

- Create: `infra/azure/terraform/infra/{openai,postgres,storage}.tf`, `infra/azure/terraform/infra/tests/data.tftest.hcl`, `infra/azure/src/infra-vars.ts` + test, `infra/azure/src/infra-outputs.ts` + test, `infra/azure/src/test-fixtures.ts` (`exampleSettings` only; Task 5 adds `exampleOutputs`)
- Modify: `infra/azure/terraform/infra/{variables,outputs}.tf`, `infra/azure/test/terraform.test.ts` (no change if it already runs every `.tftest.hcl` in the root)

**Interfaces:**

- Consumes: `DeploySettings` (Task 1, with Task 3's `terraformState`), the `infra` root's variables and outputs (Task 3).
- Produces:
  - `exampleSettings(overrides?: DeepPartial<DeploySettings>): DeploySettings`: loads `environments/example.json` and deep-merges the overrides.
  - `openaiSkuName(t: DeploySettings["openai"]["deploymentType"]): "Standard" | "DataZoneStandard" | "GlobalStandard"`.
  - `postgresSkuName(p: DeploySettings["postgres"]): string`: tier prefix `Burstable`→`B`, `GeneralPurpose`→`GP`, `MemoryOptimized`→`MO`, joined with `_` to `skuName` (`Standard_B1ms` → `B_Standard_B1ms`).
  - `buildInfraVars(settings: DeploySettings): Record<string, unknown>`: the non-secret `infra` variables, written as one JSON var file. Names: Task 3's seven, plus `openai_sku_name`, `embedding_capacity_k`, `generation_enabled`, `generation_model`, `generation_version`, `generation_capacity_k`, `postgres_sku_name`, `postgres_storage_mb` (= `storageGb × 1024`), `postgres_high_availability`, `postgres_geo_redundant_backup`, `postgres_admin_password_version` (default `1`). When `generation` is null, the three generation strings are `""` and the capacity `0`.
  - `buildInfraSecretVars(postgresAdminPassword: string): { postgres_admin_password: string }`: written to its own 0600 temp file.
  - `parseInfraOutputs(raw: unknown): InfraOutputs`. Input is `terraform output -json` (`{ <snake_key>: { sensitive, type, value } }`); output keys are the camelCase of the Terraform names.

```ts
export interface InfraOutputs {
  acrLoginServer: string;
  acrName: string;
  keyVaultName: string;
  keyVaultUri: string; // always ends in "/"
  coreIdentityId: string;
  coreIdentityClientId: string;
  edgeIdentityId: string;
  edgeIdentityClientId: string;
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
}
```

Pinned resources:

- Azure OpenAI `oai-rag-<name>-<uniq6>`:
  - `azurerm_cognitive_account`: `kind = "OpenAI"`, `sku_name = "S0"`, `custom_subdomain_name` = account name (required for Entra auth), `local_auth_enabled = false`, `public_network_access_enabled = false`, `network_acls { default_action = "Deny" }`, private endpoint `account`, JIT `ignore_changes` on `public_network_access_enabled` and `network_acls`.
  - Deployment `text-embedding-3-large`: `model { format = "OpenAI", name = "text-embedding-3-large", version = "1" }`, `sku { name = var.openai_sku_name, capacity = var.embedding_capacity_k }`.
  - Deployment named `var.generation_model`, `count = var.generation_enabled ? 1 : 0`, `depends_on` the embedding deployment (the service rejects concurrent deployment operations).
  - Role: Cognitive Services OpenAI User (`5e0bd9bd-7b93-4f28-af87-19fc36ad61bd`) → core.
- Postgres `psql-rag-<name>-<uniq6>`:
  - `version = "16"`, `sku_name = var.postgres_sku_name`, `storage_mb`, `auto_grow_enabled = true`, `backup_retention_days = 35`, `geo_redundant_backup_enabled`, a `high_availability { mode = "ZoneRedundant" }` block only when enabled, `public_network_access_enabled = false`, `authentication { password_auth_enabled = true }`, `administrator_login = "ragadmin"`, `administrator_password_wo = var.postgres_admin_password`, `administrator_password_wo_version = var.postgres_admin_password_version`, private endpoint `postgresqlServer`, `lifecycle { ignore_changes = [zone, high_availability[0].standby_availability_zone, public_network_access_enabled] }`.
  - `variable "postgres_admin_password" { type = string, sensitive = true, ephemeral = true }`.
  - Configurations `azure.extensions` = `VECTOR,PG_TRGM,UUID-OSSP`, then `require_secure_transport` = `ON`, chained by `depends_on` (concurrent configuration updates conflict).
  - Database `rag` (`charset = "UTF8"`, `collation = "en_US.utf8"`).
- Storage `strag<name><uniq8>`:
  - `account_kind = "StorageV2"`, `shared_access_key_enabled = false`, `allow_nested_items_to_be_public = false`, `min_tls_version = "TLS1_2"`, `public_network_access_enabled = false`, `network_rules { default_action = "Deny", bypass = ["AzureServices"] }`, JIT `ignore_changes` on `public_network_access_enabled` and `network_rules`.
  - `blob_properties`: versioning on, blob and container delete retention 30 days.
  - `azurerm_storage_container` `originals` (via `storage_account_id`, management plane); private endpoint `blob`.
  - Roles → core: Storage Blob Data Contributor (`ba92f5b4-2d11-453d-a403-e96b0029c9fe`) and Storage Blob Delegator (`db58b8e5-c6ad-4a2a-8342-4190687cbf4a`, required for user-delegation SAS).
- Outputs added: `openai_endpoint`, `openai_account_name`, `openai_embedding_deployment`, `openai_generation_deployment`, `postgres_fqdn`, `postgres_server_name`, `postgres_admin_user` (`"ragadmin"`), `postgres_database` (`"rag"`), `blob_account_url`, `blob_account_name`, `blob_container` (`"originals"`).

- [ ] **Step 1: Write the failing tests.**
  - `data.tftest.hcl` (mocked provider, `command = plan`; the ephemeral password variable set in `variables {}`):
    - `the OpenAI account disables keys and public access`.
    - `the embedding deployment is text-embedding-3-large version 1`.
    - `search-only settings create no generation deployment`.
    - `Postgres 16 allow-lists vector, pg_trgm and uuid-ossp`.
    - `Postgres keeps 35 days of backups, no public access, and takes the password write-only`: `administrator_password_wo_version == 1`, and the plan holds no `administrator_password`.
    - `storage refuses shared keys, public blobs and public network access`.
    - `private endpoints exist for account, postgresqlServer and blob`.
    - `the core identity gets OpenAI User, Blob Data Contributor and Blob Delegator`.
  - `infra-vars.test.ts`:
    - `maps every deployment type to its Azure SKU` (all three).
    - `maps the Postgres tier onto the azurerm SKU prefix`: Burstable + `Standard_B1ms` → `B_Standard_B1ms`; GeneralPurpose + `Standard_D2ds_v5` → `GP_Standard_D2ds_v5`.
    - `search-only settings disable the generation deployment`.
    - `the admin password never appears in the non-secret var file`: `JSON.stringify(buildInfraVars(s))` does not contain the password, and `buildInfraSecretVars(pw)` is exactly `{ postgres_admin_password: pw }`.
  - `infra-outputs.test.ts`:
    - `maps snake_case outputs to InfraOutputs, including sensitive ones`.
    - `strips trailing slashes from endpoints`: `https://oai-x.openai.azure.com/` → `https://oai-x.openai.azure.com`.
    - `rejects an OpenAI endpoint with a path`: `.../openai` → throws `/openaiEndpoint/` (the embeddings doc's `/openai/openai` trap).
    - `guarantees a trailing slash on keyVaultUri`.
- [ ] **Step 2: Run** `pnpm --filter @rag/infra-azure test -- terraform infra-vars infra-outputs`. Expected: FAIL.
- [ ] **Step 3: Implement** the `.tf` files, `infra-vars.ts`, `infra-outputs.ts` (zod) and `test-fixtures.ts`.
- [ ] **Step 4: Run** the same command plus `terraform fmt -check -recursive infra/azure/terraform && terraform -chdir=infra/azure/terraform/infra validate`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(infra): add Azure OpenAI, Postgres Flexible Server and Blob Storage behind private endpoints`.
- [ ] **Step 6: Sandbox checkpoint (manual; needs an Azure subscription; the first contact with real Azure).** Create a throwaway resource group `rg-rag-sbx` and a state account per runbook §2. Write the two var files from `buildInfraVars(exampleSettings({ name: "sbx", nameSalt: "<fresh>" }))` and `buildInfraSecretVars(<random password>)`. The `azure:access` command does not exist yet (Task 8), so open the state account by hand first (`az storage account update -n <sa> -g <state rg> --public-network-access Enabled --default-action Deny` plus `az storage account network-rule add --ip-address <your ip>`), and close it the same way afterwards. Then:
  1. `terraform -chdir=infra/azure/terraform/infra init -backend-config=...` (the `backendConfigArgs` keys from Task 8) and `terraform plan -var-file=<vars> -var-file=<secret>`. Expected: only creates, no errors.
  2. `terraform apply` with the same arguments. Expected: complete, with every PaaS resource reporting public network access disabled.

  This proves that ARM accepts the property shapes, that `gpt-6-astra` exists as the chosen SKU with quota in the location, and that the provider can manage a storage account whose public access is off. A failure here is fixed in Tasks 3–4 before Task 5 starts. Keep the group for Task 7's checkpoint, and note the salt used.

---

### Task 5: The AppSpec contract, the `apps` Terraform root, and the core services

**Files:**

- Create: `infra/azure/src/app-spec.ts`, `infra/azure/src/app-specs/{shared,core,index}.ts`, `infra/azure/src/app-specs/core.test.ts`, `infra/azure/src/egress.ts` + test, `infra/azure/src/compose-parity.test.ts`, `infra/azure/src/apps-vars.ts` + test, `infra/azure/terraform/apps/{versions,variables,main,outputs}.tf`, `infra/azure/terraform/apps/.terraform.lock.hcl`, `infra/azure/terraform/apps/tests/apps.tftest.hcl`
- Modify: `infra/azure/src/test-fixtures.ts` (add `exampleOutputs`), `infra/azure/test/terraform.test.ts` (add `apps root terraform tests pass`)

**Interfaces:**

- Consumes: `DeploySettings`, `InfraOutputs`, `appInsightsIngestionEndpoint` (`@rag/core`).
- Produces:
  - `buildAppSpecs(settings: DeploySettings, outputs: InfraOutputs, imageTag: string): AppSpec[]` (Task 6 extends it with the edge apps).
  - `egressHosts(settings: DeploySettings, outputs: InfraOutputs): string[]`.
  - `SCANNER_APP = "rag-ollama-scanner"`, `NOT_ON_AZURE: Record<string, string>` (env key → reason) and `SECRET_ENV_KEYS` in `app-specs/shared.ts`. `SECRET_ENV_KEYS` = `DATABASE_URL`, `PARSER_SECRET`, `API_TOKENS`, `INTERNAL_SCOPE_JWT_SECRETS`, `INTERNAL_SCOPE_JWT_SECRET`, `AUTH_SECRET`, `AUTH_ENTRA_CLIENT_SECRET`, `MS_CLIENT_SECRET`, `MICROSOFT_APP_PASSWORD`.
  - `exampleOutputs(overrides?: Partial<InfraOutputs>): InfraOutputs` (Task 4 already made `exampleSettings`).
  - `buildAppsVars(specs: AppSpec[], outputs: InfraOutputs, location: string): Record<string, unknown>`: the `apps` root variables as one JSON var file. Variables: `location`, `container_apps_environment_id`, `acr_login_server`, `key_vault_uri`, `core_identity_id`, `edge_identity_id`, and `apps`, a list of the specs with snake_case attribute names (`min_replicas`, `secret_ref`, `mount_path`, `replica_timeout_seconds`, `allow_insecure`, `target_port`, `probe_path`). The `apps` variable is a typed `list(object({...}))` with `optional()` for nullable fields.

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

The `apps` root module (`backend "azurerm" {}`, same provider pins as `infra`) maps the specs:

- `azurerm_container_app.app` with `for_each` over the specs whose `kind == "app"`, keyed by name:
  - `identity { type = "UserAssigned" }` with the core or edge identity per `spec.identity`; `revision_mode = "Single"`; `workload_profile_name = "Consumption"`.
  - `registry { server = var.acr_login_server, identity = <that identity> }`.
  - One `secret` per `spec.secrets` entry: `{ name, identity, key_vault_secret_id = "${var.key_vault_uri}secrets/${name}" }` (versionless, so a new Key Vault version reaches the next revision).
  - `ingress` only when set (`external_enabled`, `target_port`, `allow_insecure_connections`, `traffic_weight { latest_revision = true, percentage = 100 }`).
  - Liveness and readiness HTTP probes on `target_port` when `probe_path` is set.
  - Compliance files: one `volume { storage_type = "Secret" }` per spec volume, and one `volume_mounts` entry per file with `path = "<mount_path>/<file.path>"` and `sub_path = <file.secret_ref>`. azurerm's Secret volume cannot select secrets, so the volume exposes every app secret as a file named after it, and `sub_path` mounts exactly one of them at the expected filename. That this works on Container Apps is an assumption until the Task 8 checkpoint; the fallback is an `azapi_update_resource` that sets the ARM `secrets` list on the volume.
- `azurerm_container_app_job.job` for `kind == "job"`: `location = var.location`, `manual_trigger_config { parallelism = 1, replica_completion_count = 1 }`, `replica_retry_limit = 0`, `replica_timeout_in_seconds`, the same identity, registry, secret and volume rules.
- Output `app_names`: the list of app and job names in this state.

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
    - `adds the App Insights ingestion host when enabled`: `eastus2-3.in.applicationinsights.azure.com`, plus `settings.sdk.monitor.azure.com` (the exporter's OneSettings poll, which has no off switch; Task 2 review).
    - `appends extraEgressHosts and dedupes`.
  - `compose-parity.test.ts`: parse `docker/compose.prod.yml` with `yaml`; map api/mcp/worker/parser → `rag-*`; use `exampleSettings()` with every feature on and `oidcAudience` set.
    - `every compose env key reaches its Azure app unless excluded with a reason`: `composeKeys − NOT_ON_AZURE ⊆ specEnvNames`.
    - `excluded keys are absent from every spec`.
  - `apps-vars.test.ts`:
    - `carries every spec field into the apps variable under its snake_case name`.
    - `passes the infra outputs the apps root needs and nothing secret`.
  - `apps.tftest.hcl` (mocked provider, `command = plan`, a fixture `apps` list of one internal app, one external app with a compliance volume, and one job):
    - `container apps run in single-revision mode`.
    - `internal ingress allows insecure connections and external ingress does not`.
    - `every secret is a versionless Key Vault reference read with the app's identity`.
    - `each compliance file is mounted by sub_path at its expected filename`.
    - `the migrate job is manual with no retries`.
  - `terraform.test.ts`: `apps root terraform tests pass`.
- [ ] **Step 2: Run** `pnpm --filter @rag/infra-azure test -- core egress compose-parity apps-vars terraform`. Expected: FAIL.
- [ ] **Step 3: Implement** the types, `app-specs/{shared,core,index}.ts`, `egress.ts`, `apps-vars.ts`, `exampleOutputs` and the `apps` root module (commit its `.terraform.lock.hcl`). Fixture outputs use `containerAppsDefaultDomain: "example.eastus2.azurecontainerapps.io"`.
- [ ] **Step 4: Run** the same command plus `terraform fmt -check -recursive infra/azure/terraform && terraform -chdir=infra/azure/terraform/apps validate`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(infra): compute container app specs for parser, api, mcp, worker and the migrate job`.

---

### Task 6: Edge services (web, Teams bot, content scanner) and the Azure Bot

**Files:**

- Create: `infra/azure/src/app-specs/edge.ts` + `edge.test.ts`, `docker/ollama-scanner/Dockerfile`, `infra/azure/src/ollama-image.test.ts`, `infra/azure/terraform/infra/bot.tf`, `infra/azure/terraform/infra/tests/bot.tftest.hcl`
- Modify: `infra/azure/src/app-specs/index.ts`, `infra/azure/src/compose-parity.test.ts` (add web → `rag-web`, teams-bot → `rag-teams-bot`), `infra/azure/src/infra-vars.ts` (+ `teams_bot_enabled`, `tenant_id`, `bot_app_id`), `infra/azure/src/infra-outputs.ts` (+ `botName: string`, `""` when off), `infra/azure/src/test-fixtures.ts` (`exampleOutputs` gains `botName`), `infra/azure/terraform/infra/{variables,outputs}.tf`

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

Azure Bot (`bot.tf`, `count = var.teams_bot_enabled ? 1 : 0`):

- `azurerm_bot_service_azure_bot` `bot-rag-<name>`: `location = "global"`, `sku = "F0"` (Teams is a standard channel).
- `microsoft_app_type = "SingleTenant"`, `microsoft_app_id = var.bot_app_id`, `microsoft_app_tenant_id = var.tenant_id`, `endpoint = "https://rag-teams-bot.${<environment default domain>}/api/messages"` (route at `apps/teams-bot/src/index.ts:93`).
- `azurerm_bot_channel_ms_teams` on that bot.
- The bot endpoint is public by necessity: the Bot Framework service calls it from the internet. Azure Bot has no private endpoint for channel traffic.
- The OAuth connection setting is a runbook step (Task 10), not Terraform.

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
  - `bot.tftest.hcl` (mocked provider): `the bot is single-tenant with the Teams channel and the /api/messages endpoint`, and `no bot exists when teams_bot_enabled is false`.
  - `compose-parity.test.ts`: the existing two tests now also cover web and teams-bot.
- [ ] **Step 2: Run** `pnpm --filter @rag/infra-azure test -- edge ollama-image compose-parity terraform`. Expected: FAIL.
- [ ] **Step 3: Implement** `edge.ts`, the Dockerfile, `bot.tf`, and the variable/output additions.
- [ ] **Step 4: Run** the same command, then `docker build --platform linux/amd64 -t rag-ollama-scanner:test docker/ollama-scanner && docker run -d --name scan-test -p 11434:11434 rag-ollama-scanner:test && sleep 5 && curl -s localhost:11434/api/tags | jq -r '.models[].name'; docker rm -f scan-test`. Expected: tests PASS; the curl prints `llama3.2:3b`.
- [ ] **Step 5: Commit** `feat(infra): add web, Teams bot and content-scanner apps plus the Azure Bot`.

---

### Task 7: Just-in-time private access (`azure:access`)

Every PaaS resource has public network access disabled and a private endpoint (owner decision 2026-12-16). Nothing outside the VNet can reach a data plane until this module opens a short lease: public network access on, default action Deny, one caller IP allowed. Closing removes the IP and turns public access off again once no lease remains.

**Files:**

- Create: `infra/azure/src/az.ts` (moved here from Task 8: the `Az` runner and `AzError`), `infra/azure/src/access/{targets,leases,jit}.ts` + `targets.test.ts`, `leases.test.ts`, `jit.test.ts`, `infra/azure/src/public-ip.ts` + test, `infra/azure/test/fake-az.ts`
- Modify: `infra/azure/terraform/infra/{keyvault,registry,openai,postgres,storage}.tf` (add `tags` to each JIT resource's `ignore_changes`), `infra/azure/terraform/infra/tests/foundation.tftest.hcl` (assert that rule)

**Interfaces:**

- Consumes: `DeploySettings`, `InfraOutputs`.
- Produces:

```ts
export type Az = (args: readonly string[]) => Promise<string>; // stdout; rejects with AzError(stderr) on non-zero
export type AccessTarget =
  "keyvault" | "acr" | "postgres" | "blob" | "openai" | "state";
export interface Lease {
  id: string; // "jit-" + 8 hex chars
  target: AccessTarget;
  resourceId: string;
  ip: string; // IPv4
  openedBy: string; // `az account show --query user.name`
  expiresAt: string; // ISO 8601
}
export interface AccessDeps {
  az: Az;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  publicIp: () => Promise<string>;
}
export function targetResource(
  t: AccessTarget,
  s: DeploySettings,
  o: InfraOutputs | null, // null is allowed only for "state"
): { name: string; resourceGroup: string; resourceId: string };
export async function openAccess(
  t: AccessTarget,
  s: DeploySettings,
  o: InfraOutputs | null,
  deps: AccessDeps,
  opts: { ip?: string; minutes: number },
): Promise<Lease>;
export async function closeAccess(
  lease: Lease,
  s: DeploySettings,
  deps: AccessDeps,
): Promise<void>;
export async function withAccess<T>(
  targets: readonly AccessTarget[],
  s: DeploySettings,
  o: InfraOutputs | null,
  deps: AccessDeps,
  fn: () => Promise<T>,
  opts?: { minutes?: number },
): Promise<T>;
export async function listLeases(
  s: DeploySettings,
  o: InfraOutputs | null,
  deps: AccessDeps,
): Promise<(Lease & { expired: boolean })[]>;
export async function closeExpired(
  s: DeploySettings,
  o: InfraOutputs | null,
  deps: AccessDeps,
): Promise<Lease[]>;
export class AccessNotReadyError extends Error {
  target: AccessTarget;
}
```

Rules:

- **Lease record:** a tag `rag-jit-<lease id>` = `<ip>|<expiresAt epoch seconds>|<openedBy>` on the target resource, written with `az tag update --resource-id <id> --operation Merge`. Tags live on the management plane, so recording and sweeping leases never needs data-plane access. Terraform ignores `tags` on these resources.
- **Open** (per target; verify each command and flag with `az <group> <command> --help` on Azure CLI ≥ 2.90, and use `az resource update --ids <id> --set properties.publicNetworkAccess=Enabled` where a service lacks a flag):
  - `keyvault`: `keyvault update --public-network-access Enabled --default-action Deny --bypass AzureServices`, then `keyvault network-rule add --ip-address <ip>/32`.
  - `acr`: `acr update --public-network-enabled true --default-action Deny`, then `acr network-rule add --ip-address <ip>`.
  - `blob` and `state`: `storage account update --public-network-access Enabled --default-action Deny`, then `storage account network-rule add --ip-address <ip>`.
  - `openai`: public network access Enabled with default action Deny, then `cognitiveservices account network-rule add --ip-address <ip>`.
  - `postgres`: `postgres flexible-server update --public-access Enabled`, then `postgres flexible-server firewall-rule create --rule-name <lease id> --start-ip-address <ip> --end-ip-address <ip>`.
  - Then write the lease tag.
- **Ready:** after opening, probe the data plane every 10 s for up to 180 s, and throw `AccessNotReadyError` on timeout. Probes: `keyvault secret list --vault-name <kv> --maxresults 1`, `acr repository list -n <acr> --top 1`, `storage container list --account-name <sa> --auth-mode login --num-results 1`. `postgres` and `openai` have no probe.
- **Close:** remove this lease's IP rule (or Postgres firewall rule) and its tag. If no other unexpired `rag-jit-*` tag remains on the resource, set public network access back to Disabled. Concurrent leases (a CI run and an operator) therefore never close each other's access.
- **`withAccess`:** opens every target in order, runs `fn`, and closes every opened lease in `finally`, in reverse order. A close failure never hides `fn`'s error: both are reported, `fn`'s error is rethrown, and close errors are logged with the exact `pnpm azure:access close` command to finish the job.
- **IP:** `publicIp()` GETs `https://api.ipify.org` (plain text) with a 10 s timeout and validates IPv4; `--ip` overrides it. The `ip` is never logged together with secret values.
- **Expiry:** `minutes` defaults to 60 and is capped at 480. Nothing closes a lease on a timer; `closeExpired` does, and Task 9's hourly workflow runs it.

- [ ] **Step 1: Write the failing tests** (`fake-az.ts` records calls and answers by argument prefix):
  - `targets.test.ts`: `maps each target to its resource from InfraOutputs and the state account from settings`, and `refuses a data-plane target without outputs`.
  - `jit.test.ts`:
    - `opens Key Vault with Deny by default and only the caller's /32`.
    - `records the lease as a rag-jit tag with ip, expiry and owner`.
    - `waits until the data plane answers, then throws AccessNotReadyError after 180 s`.
    - `closing the last lease turns public access off; closing one of two leaves it on`.
    - `withAccess closes every lease even when the work throws, and rethrows the work's error`.
    - `withAccess reports a failed close with the command to finish it`.
    - `Postgres access is a firewall rule named after the lease`.
    - `caps minutes at 480`.
  - `leases.test.ts`: `closeExpired closes only expired leases`, and `status reports drift when public access is on without a lease`.
  - `public-ip.test.ts`: `rejects a non-IPv4 answer`.
  - `foundation.tftest.hcl`: `JIT-managed resources ignore tags and public network access`.
- [ ] **Step 2: Run** `pnpm --filter @rag/infra-azure test -- targets jit leases public-ip terraform`. Expected: FAIL.
- [ ] **Step 3: Implement** `az.ts` (`execFile("az", args)`, no shell), the access modules and `public-ip.ts`, each under 400 lines. (The `azure:access` command itself lands in Task 8, which owns Terraform state reads.)
- [ ] **Step 4: Run** the same command plus `pnpm --filter @rag/infra-azure typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(infra): add just-in-time private access to Key Vault, ACR, Postgres, Blob, OpenAI and state`.

---

### Task 8: Deploy CLI (secrets, preflight, ordered rollout)

**Files:**

- Create: `infra/azure/src/{tf,secrets,deploy-infra,deploy-apps,cli,access-cli}.ts`, `infra/azure/src/access-cli.test.ts`, `infra/azure/src/secrets.test.ts`, `infra/azure/src/tf.test.ts`, `infra/azure/src/deploy-infra.test.ts`, `infra/azure/src/deploy-apps.test.ts`, `infra/azure/test/fake-tf.ts`
- Modify: `infra/azure/package.json` (script `azure:access`: `tsx src/access-cli.ts`), root `package.json` (`"azure:deploy": "pnpm --filter @rag/infra-azure run azure:deploy --"` and `"azure:access": "pnpm --filter @rag/infra-azure run azure:access --"`)

**Interfaces:**

- Consumes: `loadSettings`, `buildInfraVars`, `buildInfraSecretVars`, `parseInfraOutputs`, `buildAppSpecs`, `buildAppsVars`, and Task 7's `Az`, `AccessDeps`, `withAccess`.
- Produces:

```ts
export type Tf = (
  root: "infra" | "apps",
  args: readonly string[],
) => Promise<string>; // runs `terraform -chdir=<pkg>/terraform/<root> <args>`; rejects with TfError
export interface DeployDeps extends AccessDeps {
  tf: Tf;
  httpStatus: (url: string) => Promise<number>;
  randomBytes: (n: number) => Buffer;
  tempFile: (
    content: string,
  ) => Promise<{ path: string; remove: () => Promise<void> }>; // mode 0600
}
export function backendConfigArgs(s: DeploySettings, key: string): string[];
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
  opts: { planOnly: boolean },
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

`tf.ts`: `execFile("terraform", ["-chdir=...", ...args])`, no shell, env `TF_IN_AUTOMATION=1` and `ARM_SUBSCRIPTION_ID=<subscriptionId>` added to the inherited environment, and `-input=false -no-color` on every `init`/`plan`/`apply`. `backendConfigArgs(s, key)` returns `-backend-config=` pairs for `resource_group_name`, `storage_account_name`, `container_name`, `key`, `subscription_id` and `use_azuread_auth=true`. Every `init` passes `-reconfigure`, because the same root serves several state keys.

`deployInfra` runs:

1. `account set --subscription <id>`.
2. `group show -n <rg> -o none`. On failure, throw "create resource group <rg> first (runbook §2)". Then `storage account show -n <state account> -g <state rg> -o none`. On failure, throw "create the Terraform state account first (runbook §2)".
3. Inside `withAccess(["state"])`, plus `keyvault` once a vault exists:
   1. `keyvault list -g <rg> --query [].name -o tsv`. If a vault exists, open `keyvault` and read `keyvault secret show --vault-name <kv> -n postgres-admin-password --query value -o tsv`. A missing secret or vault means generate a new password.
   2. Write the non-secret var file and the secret var file with `tempFile`. Run `tf("infra", ["init", ...backendConfigArgs(s, "<name>/infra.tfstate")])`, then `apply -auto-approve -var-file=<vars> -var-file=<secret>`. With `planOnly`, run `plan` with the same var files instead, and return `null`. Remove both temp files in `finally`.
   3. `tf("infra", ["output", "-json"])` → `parseInfraOutputs`.
   4. Open `keyvault` if it is not open yet (first run). `keyvault secret list --vault-name <kv> --query [].name -o tsv`.
   5. Write each missing generated secret, then `postgres-admin-password` when it differs from the value used, then each derived secret when its value differs. Every write is `keyvault secret set --vault-name <kv> --name <n> --file <tempfile> --encoding utf-8 -o none`, with the temp file removed in `finally`.
4. Return the outputs. Every lease is closed by `withAccess`.

`readInfraOutputs` runs `init` with the infra key and `output -json` inside `withAccess(["state"])`.

`deployApps` runs, inside `withAccess(["state", "keyvault", "acr"])`:

1. `account set`.
2. `keyvault secret list`. Missing operator secrets throw `MissingSecretsError`, whose message lists `az keyvault secret set --vault-name <kv> --name <n> --file <path>` for each name, preceded by `pnpm azure:access --settings <file> open keyvault`.
3. `acr repository show -n <acrName> --image <repo>:<tag> -o none` for each distinct repo. A failure throws naming the image.
4. Stages in order: `sidecars` (`rag-parser`, `rag-ollama-scanner`), `migrate` (`rag-migrate`), `worker` (`rag-worker`), `backends` (`rag-api`, `rag-mcp`), `frontends` (`rag-web`, `rag-teams-bot`).
   - Every stage is applied, even an empty one: each stage has its own state (`<name>/apps-<stage>.tfstate`), and an empty apply removes an app that a disabled feature no longer wants.
   - Each stage writes `buildAppsVars(<that stage's specs>, o, s.location)` to a temp file, runs `init` with its key, then `apply -auto-approve -var-file=<file>`. If the apply fails, the CLI waits 60 s and retries it exactly once. The usual first-deploy cause is a Key Vault or AcrPull role assignment from stage 1 that has not propagated yet. A second failure throws, carrying Terraform's error.
   - For each app in the stage, poll `containerapp show -n <app> -g <rg> --query "[properties.latestRevisionName,properties.latestReadyRevisionName]" -o tsv` every 10 s until both columns match. Time out after 10 min with an error naming the app.
   - For the migrate stage, when it holds the job: `containerapp job start -n rag-migrate -g <rg> --query name -o tsv`, then poll `containerapp job execution show -n rag-migrate -g <rg> --job-execution-name <exec> --query properties.status -o tsv` every 10 s for up to 30 min. `Succeeded` continues. `Failed`, `Stopped` or `Degraded` throws `MigrationFailedError`.
5. Smoke check: `httpStatus("https://<app>.<domain><probePath>") === 200` for every external app with a probe. Collect the failures and throw once.

`cli.ts` uses `node:util` `parseArgs`. Flags: `--settings <path>` (resolved against `process.env.INIT_CWD ?? process.cwd()`), `--tag <sha>` (required unless the phase is `infra`), `--phase infra|apps|all` (default `all`) and `--plan` (infra phase only: `terraform plan`, no apply, no secret writes). When `GITHUB_OUTPUT` is set, the infra phase appends `acr_login_server=<value>` and `acr_name=<value>` to it.

`access-cli.ts` (`node:util` `parseArgs`, output through `process.stdout.write`):

- `pnpm azure:access --settings <path> open <target...> [--ip <addr>] [--minutes <n>]`: opens the leases and prints each lease id and expiry. `open postgres` also prints the connection recipe: `psql "host=<postgresFqdn> port=5432 dbname=rag user=ragadmin sslmode=verify-full"` and the `az keyvault secret show` command for the password (which needs `keyvault` open too).
- `close <target...>` closes this caller's leases on those targets; `close --all` closes every lease on every target.
- `status` lists every lease with its target, IP, owner and whether it has expired, and every target whose public access is on with no lease (drift). It exits 1 when it finds drift.
- `close-expired` runs `closeExpired`.
- Reading `InfraOutputs` needs Terraform state, so the CLI wraps `readInfraOutputs` (Task 8) in `withAccess(["state"], ...)`.

- [ ] **Step 1: Write the failing tests.** `fake-tf.ts` records `(root, args)` calls and answers `output -json` from a fixture.
  - `access-cli.test.ts`: `status exits 1 on drift`, and `open postgres prints the verify-full psql recipe without the password`.
  - `tf.test.ts`: `backend config names the state account, container, key and Entra auth`, and `every init reconfigures`.
  - `secrets.test.ts`:
    - `database-url URL-encodes the password`: `p@ss:w/rd` → `postgresql://ragadmin:p%40ss%3Aw%2Frd@h:5432/rag`.
    - `the generated Postgres password has upper, lower, digit and symbol`.
    - `strict requires both compliance secrets`.
    - `teamsBot requires microsoft-app-password and msGraph requires ms-client-secret`.
    - `secretEnv values are required`.
  - `deploy-infra.test.ts`:
    - `refuses to continue when the resource group does not exist`: no `tf` call.
    - `refuses to continue when the state account does not exist`.
    - `opens state access before terraform init and closes every lease even when apply fails`.
    - `applies infra before writing any secret`.
    - `keeps an existing generated secret and only writes missing ones`.
    - `rewrites database-url when the Postgres FQDN changes`.
    - `reuses the stored Postgres password on re-runs`.
    - `passes the Postgres password only through a 0600 secret var file`: no `az` or `tf` argument and no non-secret var file contains it.
    - `plan-only runs terraform plan and writes no secret`.
  - `deploy-apps.test.ts`:
    - `stops before any apply, naming every missing operator secret`: rejects `MissingSecretsError` whose `names` equal the missing list; no `apply`.
    - `refuses to roll out when an image tag is missing from the registry`.
    - `applies sidecars, then the migrate job, then worker, then api and mcp, then web and teams-bot, each with its own state key`.
    - `applies an empty stage so a disabled app is removed`.
    - `stops after a failed migrate execution and never applies the worker stage`.
    - `waits for each app's latest revision to be ready before the next stage`.
    - `reports every failed smoke check at once`.
    - `retries a failed stage apply once after 60 s, then gives up`: the first `apply` rejects and the second resolves → the rollout continues, with `sleep(60000)` recorded between them. Both reject → it throws, and the next stage is never applied.
    - `closes state, Key Vault and registry access when the rollout throws`.
- [ ] **Step 2: Run** `pnpm --filter @rag/infra-azure test -- tf secrets deploy-infra deploy-apps access-cli`. Expected: FAIL.
- [ ] **Step 3: Implement** `tf.ts`, `secrets.ts`, `deploy-infra.ts`, `deploy-apps.ts`, `cli.ts` and `access-cli.ts`, each under 400 lines.
- [ ] **Step 4: Run** the same command plus `pnpm --filter @rag/infra-azure typecheck && pnpm lint`. Expected: PASS, no new lint warnings.
- [ ] **Step 5: Commit** `feat(infra): add the Azure deploy CLI with secret seeding, preflight and ordered Terraform rollout`.
- [ ] **Step 6: Sandbox end-to-end checkpoint (manual; reuses `rg-rag-sbx` from Task 4).** Before Task 9 automates it, run the whole deploy by hand:
  1. `pnpm azure:deploy --settings <sbx settings> --phase infra`.
  2. `pnpm azure:access --settings <sbx settings> open acr --minutes 30`, build and push the images from a workstation (`docker buildx build --platform linux/amd64 --push`, tagged `<acr>/<repo>:sbx1`), then `close acr`.
  3. `open keyvault`, set the operator secrets (dummy values are fine for an Entra sign-in that isn't exercised), `close keyvault`.
  4. `pnpm azure:deploy --settings <sbx settings> --phase apps --tag sbx1`.
  5. `pnpm azure:access --settings <sbx settings> status`.

  Expected:
  - The `rag-migrate` execution reaches `Succeeded`. This proves `DATABASE_SSL=require` (verify-full) works against Flexible Server through the private endpoint, and that `0000_init` can create the three extensions as `ragadmin`.
  - api, mcp and worker reach ready revisions. This proves the Key Vault references and image pulls over private endpoints, managed-identity calls to Azure OpenAI and Blob, and the egress list.
  - With `strict`, the compliance files appear at `/app/docs/compliance/` (`az containerapp exec ... ls /app/docs/compliance`). This proves the `sub_path` mounts (Task 5).
  - With App Insights on, requests appear in the resource within 5 minutes, ingested through the private link scope.
  - `status` shows no lease and no drift.

  If verify-full fails, switch the Global Constraint to `no-verify`, record the reason in the runbook (Task 10) and in `core.test.ts`'s expected `DATABASE_SSL`, then re-run. If the `sub_path` mounts fail, apply the `azapi_update_resource` fallback from Task 5. Delete `rg-rag-sbx` afterwards. Its Key Vault name stays reserved for 90 days, which is why the next sandbox needs a new `nameSalt`.

---

### Task 9: GitHub Actions deployment and lease-sweep workflows

**Files:**

- Create: `.github/workflows/azure-deploy.yml`, `.github/workflows/azure-access-sweep.yml`, `infra/azure/src/workflow.test.ts`

**Interfaces:**

- Consumes: `pnpm azure:deploy --settings <file> --phase infra|apps --tag <sha>` (Task 8; the infra phase writes `acr_login_server` and `acr_name` to `GITHUB_OUTPUT`) and `pnpm azure:access` (Task 7).
- Produces: GitHub Environment contract. Per environment there are vars `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` and `AZURE_DEPLOY_SETTINGS` (the settings JSON); there are no secrets. A repository var `AZURE_ENVIRONMENTS` (JSON array of environment names) drives the sweep.

Pinned:

- `azure-deploy.yml`:
  - `on.workflow_dispatch.inputs.environment` (required).
  - `concurrency: { group: azure-deploy-${{ inputs.environment }}, cancel-in-progress: false }`.
  - `permissions: { contents: read, id-token: write, packages: read }`.
  - Job-level `env` in every job that runs Terraform: `ARM_USE_OIDC: "true"`, `ARM_CLIENT_ID`, `ARM_TENANT_ID`, `ARM_SUBSCRIPTION_ID` from the three vars.
  - `infra` job:
    - `environment: ${{ inputs.environment }}`.
    - Setup: checkout; corepack pnpm `9.12.0`; `actions/setup-node`; `hashicorp/setup-terraform@v3` (`terraform_version: 1.17.3`, `terraform_wrapper: false`); `pnpm install --frozen-lockfile`; `pnpm --filter "@rag/infra-azure..." run build`.
    - Write the settings: `printf '%s' "$SETTINGS" > "$RUNNER_TEMP/settings.json"`, with `SETTINGS` from `vars.AZURE_DEPLOY_SETTINGS`.
    - `azure/login@v2` with the three vars.
    - `pnpm azure:deploy --settings $RUNNER_TEMP/settings.json --phase infra`. Outputs: `acr_login_server`, `acr_name`.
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
    - Log in to `ghcr.io` with `GITHUB_TOKEN` (the warm-base image), `azure/login@v2`, then `pnpm azure:access --settings ... open acr --minutes 30`, `az acr login -n <acr name>`, then `docker/build-push-action` with `platforms: linux/amd64`, `push: true`, `tags: <acr>/<image>:${{ github.sha }}`.
    - A final step with `if: always()`: `pnpm azure:access --settings ... close acr`.
  - `apps` job: `needs: [infra, build]`, same environment, same setup, then `pnpm azure:deploy --settings ... --phase apps --tag ${{ github.sha }}`, then `pnpm azure:access --settings ... status` (fails the run on drift).
- `azure-access-sweep.yml`:
  - `on: { schedule: [{ cron: "17 * * * *" }], workflow_dispatch: {} }`.
  - Matrix `environment: ${{ fromJSON(vars.AZURE_ENVIRONMENTS) }}`; job `environment: ${{ matrix.environment }}`; same OIDC setup.
  - `pnpm azure:access --settings ... close-expired`, then `status`.

- [ ] **Step 1: Write the failing tests** in `workflow.test.ts` (parse with `yaml`):
  - `requests an OIDC token and no repository secrets other than GITHUB_TOKEN`: in both files, `permissions['id-token'] === 'write'`, and the text matches no `secrets\.(?!GITHUB_TOKEN)`.
  - `builds every image with an existing Dockerfile`: the matrix image set equals the 7 repos above, and every `dockerfile` path exists on disk.
  - `tags images with the commit SHA`.
  - `rolls out only after infra and build`: `apps.needs` contains both.
  - `runs infra and apps in the dispatched environment`.
  - `installs Terraform without the wrapper and authenticates it with OIDC`.
  - `closes registry access even when the build fails`: the close step has `if: always()` and comes after the push.
  - `sweeps expired leases hourly in every environment`.
- [ ] **Step 2: Run** `pnpm --filter @rag/infra-azure test -- workflow`. Expected: FAIL, the workflow files are missing.
- [ ] **Step 3: Implement** both workflows.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `ci: add the manual Azure deploy workflow and the hourly access sweep`.

---

### Task 10: Runbook, decision record and docs wiring

**Files:**

- Create: `docs/operations/AZURE-DEPLOYMENT.md`
- Modify: `docs/architecture/DECISIONS.md` (index row + D-38; D-03 status line), `docs/README.md` ("Start here" row "Deploy to Azure"; Operations table row), `AGENTS.md` ("Where to find things" row: `Azure deployment | infra/azure/ (Terraform + deploy and access CLIs); runbook docs/operations/AZURE-DEPLOYMENT.md`), `docs/operations/AZURE-OPENAI-EMBEDDINGS.md` (one line in §3 "On another container platform" pointing Azure Container Apps operators to the runbook), `infra/azure/AGENTS.md` (link the runbook)

**Interfaces:**

- Consumes: the whole deployment. The runbook documents the CLI flags, the settings file, the secret catalogue, the access model and the app table without restating code.

Runbook front matter: `title`, `status: current`, `last_verified`, `answers`, `read_when`, `code: [infra/azure/src/cli.ts, infra/azure/src/access-cli.ts, infra/azure/src/app-specs/index.ts, infra/azure/terraform/infra/main.tf]`. Sections, in order:

1. **What gets deployed**: the service map and app table.
2. **Prerequisites**:
   - Create the resource group.
   - Create the Terraform state account (one per subscription is enough): `az storage account create -n <sa> -g <state rg> --sku Standard_ZRS --kind StorageV2 --min-tls-version TLS1_2 --allow-blob-public-access false --allow-shared-key-access false --public-network-access Disabled`, blob versioning and soft delete on (`az storage account blob-service-properties update --enable-versioning true --enable-delete-retention true --delete-retention-days 30`), a `tfstate` container (created during a JIT lease), and Storage Blob Data Contributor on it for the deployer and the GitHub OIDC identity.
   - Deployer roles: Owner on the RG, or Contributor + User Access Administrator.
   - Register providers `Microsoft.App`, `Microsoft.CognitiveServices`, `Microsoft.DBforPostgreSQL`, `Microsoft.BotService`, `Microsoft.OperationalInsights`, `Microsoft.Insights`, `Microsoft.ContainerRegistry`, `Microsoft.KeyVault`, `Microsoft.Network`, `Microsoft.Storage`.
   - Model quota in the region.
   - Terraform ≥ 1.11 and Azure CLI ≥ 2.90 locally.
   - The `ghcr.io` warm-base package must be readable by the workflow's `GITHUB_TOKEN`.
3. **Entra app registrations**:
   - Web sign-in: redirect `https://rag-web.<domain>/api/auth/callback/microsoft-entra-id`, `groupMembershipClaims: "SecurityGroup"`.
   - API/MCP audience (`OIDC_*`).
   - Graph connector (permissions as in `env.example`).
   - Bot app, plus the OAuth connection: `az bot authsetting create -g <rg> -n <botName> -c <oauthConnectionName> --client-id <bot appId> --client-secret <secret> --service Aadv2 --provider-scope-string <ssoScope> --parameters tenantId=<tenant> tokenExchangeUrl=<appIdUri>`.
   - GitHub OIDC app with federated credential subject `repo:<owner>/<repo>:environment:<env>`.
4. **Settings file**: the fields (including `terraformState`) and the model-version lookup.
5. **Private access** (the owner's private-endpoint decision):
   - What is private: Key Vault, ACR, Postgres, Blob, Azure OpenAI and App Insights ingestion (private link scope), each with a private endpoint and public network access off. The Terraform state account is JIT-only (it predates the VNet).
   - What stays public, and why: Container Apps ingress for web, teams-bot and an external MCP (users and the Bot Framework service must reach them); internal apps (api, parser, scanner, worker) have internal-only ingress. Log Analytics ingestion (the Container Apps platform ships console logs from outside the VNet). The Azure Bot channel. Entra and the ARM management plane. The App Insights exporter's OneSettings poll (`settings.sdk.monitor.azure.com`, no off switch; see `env.example`).
   - How to get in: `pnpm azure:access` (`open`, `close`, `status`, `close-expired`), lease tags `rag-jit-*`, the 480-minute cap, the hourly sweep workflow, and the `status` drift check.
   - Recipes: read or set a Key Vault secret; push an image by hand; `psql` with `sslmode=verify-full` (open `keyvault` and `postgres`); browse blobs; run an eval against Azure OpenAI from a laptop (open `openai`). The Azure portal's data-plane views (Key Vault secrets, blob browser) also need a lease for the browser's IP.
   - DNS: the `privatelink.*` zones resolve only inside the VNet. From outside, the public FQDN reaches the resource only while a lease is open.
   - Not adopted: a point-to-site VPN, Bastion and self-hosted VNet runners (owner chose JIT; revisit if a lease's minutes of exposure are unacceptable).
6. **First deploy**:
   - Run `--phase infra`. The ACA domain now exists, so register the redirect URIs.
   - Set the operator secrets (inside a `keyvault` lease).
   - Run the workflow.
7. **Strict mode**:
   - Compliance secrets (Key Vault max 25 KB per secret), mounted one file per secret by `sub_path`.
   - Content scanner.
   - Approval record region and deployment type.
   - App Insights ingestion host is covered by the Microsoft DPA.
   - Say exactly what the egress check covers. It asserts the configured ingestion host at boot. The exporter's own traffic does not pass through `EgressPolicy`. Statsbeat is switched off in code (`APPLICATION_INSIGHTS_NO_STATSBEAT`); OneSettings is not switchable.
8. **Moving an existing corpus**:
   - `pnpm azure:access open postgres --minutes 240` (plus `keyvault` for the password).
   - `pg_restore --no-owner --role=ragadmin` with libpq `sslmode=require`.
   - `close postgres keyvault`.
   - Re-embed only if the source model differs (`AZURE-OPENAI-EMBEDDINGS.md` §6).
   - Originals reach Blob on the next sync.
9. **Routine deploys and rollback**:
   - `az containerapp revision list` / `revision activate`.
   - Migrations are forward-only, so rolling back across one means PITR restore.
   - Terraform state: per-stage keys, blob versioning as the state backup, `terraform force-unlock` after an interrupted run (inside a `state` lease).
   - Secret rotation. Set a new Key Vault version, then restart the affected apps (`az containerapp revision restart`). Container Apps read secret values when a revision starts. Rotate `scope-secret-web` / `scope-secret-teams-bot` together with `internal-scope-jwt-secrets`, which the CLI re-derives on its next run. Rotating the Postgres admin password: set the new value, bump `postgres_admin_password_version` (settings), redeploy infra.
   - Revision overlap. During a revision switch the single-replica Teams bot and MCP server briefly run as two instances. In-flight MCP sessions and pending bot SSO exchanges are dropped on every deploy.
   - Tearing down and recreating an environment. `terraform destroy` per stage then infra (or delete the resource group and the state blobs), then purge the soft-deleted Azure OpenAI account (`az cognitiveservices account purge`). The Key Vault cannot be purged (purge protection), so set a new `nameSalt` before redeploying.
10. **Troubleshooting**:
    - A Key Vault reference fails (the CLI's one retry covers role propagation; a second failure is a real missing role or secret).
    - `AccessNotReadyError` and a lease left open (`status`, `close --all`).
    - Database TLS. The result of the Task 8 sandbox checkpoint (verify-full or the `no-verify` fallback), and the libpq spelling (`sslmode=require`) for `pg_dump`/`psql`.
    - `MCP_ALLOWED_ORIGINS` unset. What the mcp app does in that case, as recorded in Task 5.
    - A 301 on an internal call.
    - The migrate job failed (Log Analytics `ContainerAppConsoleLogs_CL`, filtered by job execution).
    - Egress refused at boot.
11. **Cost**: a monthly estimate for the example settings, one line per resource, priced from the Azure retail prices API on the day of writing. The always-on 4 vCPU / 8 GiB scanner (contentScanner), the Flexible Server SKU, ACR Premium and the private endpoints (about ten, billed per hour plus data) are the largest lines. Explain why the scanner keeps one minimum replica: a cold start of its multi-GB image exceeds the 120 s `CONTENT_SCAN_TIMEOUT_MS`, which would quarantine documents.
12. **Not in this deployment**: the "deliberately not adopted" list with reasons, plus follow-ups:
    - Self-hosted VNet runners, VPN or Bastion (see §5).
    - Per-app identities.
    - Custom domains, Front Door and IP restrictions on external apps (owner kept Container Apps public ingress).
    - A non-admin Postgres role. This is an explicit go-live decision for the operator: apps connect as `ragadmin`, a member of `azure_pg_admin` (not a superuser).

D-38 "Azure reference deployment: Container Apps, Flexible Server, Terraform, private endpoints":

- **Date:** today.
- **Decision:** the service map; Terraform as the IaC tool; private endpoints with public access off for every PaaS resource, reached from outside by just-in-time leases.
- **Why:** managed PITR, HA and encryption at rest, plus Flexible Server PG16 shipping pgvector 0.8.7, meet D-03's original managed-Postgres objections, which were extension parity, image-change REINDEX and WAL archiving. Terraform and private-by-default are owner decisions (2026-12-16).
- **Rejected:** a Postgres container on Azure Files (unsupported storage for Postgres); AKS (ops weight); Bicep (owner chose Terraform); self-hosted VNet runners and Front Door (owner chose JIT access and Container Apps public ingress).
- **Consequences:** the REINDEX hazard moves to Azure-managed minor upgrades. `hnsw.iterative_scan` is available (D-11). `docker/compose.prod.yml` stays the self-host option. Every data-plane operation from outside the VNet needs a lease.
- **Status:** active.

- [ ] **Step 1: Write the docs** above.
- [ ] **Step 2: Run** `node scripts/check-docs.mjs && pnpm format:check`. Expected: exit 0, no errors.
- [ ] **Step 3: Run the full gate:** `pnpm -r build && pnpm typecheck && pnpm lint && REQUIRE_TERRAFORM=1 pnpm test && terraform fmt -check -recursive infra/azure/terraform`. Expected: PASS.
- [ ] **Step 4: Commit** `docs: add the Azure deployment runbook and decision D-38`.

---

## Acceptance (after all tasks, against a real subscription)

- [ ] `pnpm azure:deploy --settings <file> --phase infra --plan` lists only creates on an empty RG.
- [ ] The workflow run for a fresh environment finishes green. `https://rag-web.<domain>/api/health` returns 200; sign-in works; a question returns a cited answer.
- [ ] `az containerapp job execution list -n rag-migrate -g <rg>` shows one `Succeeded` execution, older than the worker's latest revision. The execution's logs show the TLS mode the runbook records.
- [ ] Application Insights shows requests from `rag-api` and dependency calls to `<account>.openai.azure.com`.
- [ ] Re-running the workflow with no changes writes no Key Vault secret (only the CLI log shows "unchanged") and leaves Terraform with no changes to apply.
- [ ] After every run, `pnpm azure:access --settings <file> status` reports no lease and no drift, and `az resource list -g <rg> --query "[?properties.publicNetworkAccess=='Enabled'].name"` is empty.
