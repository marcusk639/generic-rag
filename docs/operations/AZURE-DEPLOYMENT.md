---
title: Azure deployment runbook
status: current
last_verified: 2026-12-23
answers: How to deploy rag-system to Azure (Container Apps, Flexible Server, Azure OpenAI, Terraform), reach its private resources, roll out, roll back, rotate secrets, move a corpus in, and what it costs.
read_when: Standing up, changing, debugging or tearing down an Azure environment, or opening private access to one.
code:
  [
    infra/azure/src/cli.ts,
    infra/azure/src/access-cli.ts,
    infra/azure/src/app-specs/index.ts,
    infra/azure/terraform/infra/main.tf,
  ]
---

# Azure deployment

This runbook deploys the repo's seven services to one Azure resource group per environment. Settings, flags, secret
names and app rules live in code; this page says what to do with them and links to the code instead of restating it.
Azure OpenAI setup, the strict approval record and the corpus re-embed are in
[AZURE-OPENAI-EMBEDDINGS.md](AZURE-OPENAI-EMBEDDINGS.md). The decision record is
[D-38](../architecture/DECISIONS.md#d-38-azure-reference-deployment-container-apps-flexible-server-terraform-private-endpoints).

**Not yet proven against a real subscription.** The code and its tests are done, but no environment has been
deployed from it. Items marked _proven at the first sandbox deploy_ are assumptions until then (list at the end of
section 12). Do the first deploy in a throwaway resource group.

## 1. What gets deployed

One resource group per environment (D-05), created by you. Terraform has two roots, `infra/azure/terraform/infra`
(network, identities, Key Vault, ACR, Postgres, Azure OpenAI, Blob, monitoring, the Container Apps environment, the
bot) and `infra/azure/terraform/apps` (the Container Apps and the migrate job). The deploy CLI
(`infra/azure/src/cli.ts`) runs them in order and writes the Key Vault secrets between them.

| Container App        | Image                | Ingress                                       | Replicas | Size             | Role                                               |
| -------------------- | -------------------- | --------------------------------------------- | -------- | ---------------- | -------------------------------------------------- |
| `rag-parser`         | `rag-parser`         | internal                                      | 1 to 2   | 2 vCPU / 4 GiB   | Python document parser                             |
| `rag-api`            | `rag-api`            | internal (external if `apiExternal`)          | 1 to 3   | 1 vCPU / 2 GiB   | HTTP API                                           |
| `rag-mcp`            | `rag-mcp`            | external (internal if `mcpExternal` is false) | 1        | 1 vCPU / 2 GiB   | MCP server over HTTP                               |
| `rag-worker`         | `rag-worker`         | none                                          | 1        | 1 vCPU / 2 GiB   | Ingestion jobs (pg-boss)                           |
| `rag-web`            | `rag-web`            | external                                      | 1 to 3   | 0.5 vCPU / 1 GiB | Next.js UI and BFF                                 |
| `rag-teams-bot`      | `rag-teams-bot`      | external                                      | 1 to 3   | 0.5 vCPU / 1 GiB | Teams bot (`features.teamsBot`)                    |
| `rag-ollama-scanner` | `rag-ollama-scanner` | internal                                      | 1        | 4 vCPU / 8 GiB   | Layer 1.5 content scan (`features.contentScanner`) |
| `rag-migrate` (job)  | `rag-worker`         | none                                          | manual   | 0.5 vCPU / 1 GiB | Runs migrations before the worker rolls out        |

The table mirrors `buildCoreSpecs` and `buildEdgeSpecs` in `infra/azure/src/app-specs/`; those files win.

Around them: Azure Container Registry (Premium), Key Vault (RBAC), Postgres Flexible Server 16 (pgvector), one Azure
OpenAI account (embedding deployment, plus a generation deployment when `openai.generation` is set), a Blob account
with an `originals` container (plus `teams-bot-state` when the bot is on), Log Analytics, optional Application
Insights, a VNet with private endpoints, and the Azure Bot. Images are built on the GitHub runner and pushed to ACR inside a just-in-time lease. The identities,
secret catalogue and rollout stages are in `infra/azure/src/secrets.ts` and `infra/azure/src/deploy-apps.ts`
(`STAGES`).

## 2. Prerequisites

Create these yourself; the CLI refuses to run without the first two (`preflight` in `infra/azure/src/deploy-infra.ts`).

1. **Resource group** for the environment (`resourceGroup` in the settings file).
2. **Terraform state account.** One per subscription is enough, in the deployment's subscription. It predates the
   VNet, so it is reached through leases (`state` target), or, with the in-VNet runner (section 5), through its
   private endpoint. **Dedicate it to this tool:** the hourly sweep removes every IP rule on it that no live
   lease backs and turns its public access off whenever no lease is open, so anything else that relies on its
   firewall breaks.

   ```bash
   az storage account create -n <sa> -g <state rg> --sku Standard_ZRS --kind StorageV2 \
     --min-tls-version TLS1_2 --allow-blob-public-access false --allow-shared-key-access false \
     --public-network-access Disabled
   az storage account blob-service-properties update --account-name <sa> -g <state rg> \
     --enable-versioning true --enable-delete-retention true --delete-retention-days 30
   ```

   Create the `tfstate` container (the name in `terraformState.container`) during a lease:
   `pnpm azure:access --settings <file> open state`, then
   `az storage container create --account-name <sa> --name tfstate --auth-mode login`, then
   `pnpm azure:access --settings <file> close state`.

3. **Roles for the deployer.** The deploying principal needs:
   - Owner on the resource group, or Contributor plus User Access Administrator (Terraform creates role assignments).
   - On the state account, all three of: **Storage Account Contributor** (`17d1049b-9a84-46fb-8f53-869881c3d3ab`;
     opening and closing a `state` lease runs `az storage account update` and `network-rule add`/`remove`),
     **Tag Contributor** (`4a9ae827-6dc8-4573-8ac7-8239d42aa03f`; the lease is recorded with `az tag update` on the
     account) and **Storage Blob Data Contributor** (`ba92f5b4-2d11-453d-a403-e96b0029c9fe`; Terraform state and the
     `state` probe `az storage container list --auth-mode login`). Reader alone cannot open a `state` lease.

     ```bash
     SA=$(az storage account show -n <sa> -g <state rg> --query id -o tsv)
     for role in "Storage Account Contributor" "Tag Contributor" "Storage Blob Data Contributor"; do
       az role assignment create --assignee <object id> --role "$role" --scope "$SA"
     done
     ```

   - The CLI's probes read the data plane: Key Vault secret list and ACR repository list. Without those roles every
     `open` waits out its 180 s probe and rolls back. Terraform grants Key Vault Secrets Officer and AcrPush to
     `deployerPrincipalId` and to every object id in `operatorPrincipalIds` (settings, default `[]`). Set
     `deployerPrincipalId` to the GitHub OIDC service principal's object id, and list in `operatorPrincipalIds` every
     person or group who runs the CLI themselves, including whoever runs the first infra phase from a laptop
     (section 6). An id in neither cannot read or set secrets or push images. A group id should work in either field,
     since role assignments accept groups, but it is untested (section 12). Grant `Key Vault Secrets User` by hand to
     someone who only reads secrets.

   - An operator who opens `blob` also needs a Blob data role on the originals account.

   The GitHub OIDC identity (section 3) needs the roles above on the resource group and state account. Terraform
   grants it the Key Vault and ACR roles only when it is the `deployerPrincipalId`.

4. **Resource providers** registered on the subscription: `Microsoft.App`, `Microsoft.CognitiveServices`,
   `Microsoft.DBforPostgreSQL`, `Microsoft.BotService`, `Microsoft.OperationalInsights`, `Microsoft.Insights`,
   `Microsoft.ContainerRegistry`, `Microsoft.KeyVault`, `Microsoft.Network`, `Microsoft.Storage`
   (`az provider register -n <namespace>`).
5. **Model quota** in the region for the embedding model and the generation model, at the deployment type you chose.
6. **Tools** locally: Terraform 1.11 or newer, Azure CLI 2.90 or newer, Node 22, pnpm.
7. **GHCR warm base.** The app Dockerfiles pull a base image from `ghcr.io`; that package must be readable by the
   workflow's `GITHUB_TOKEN`. With the in-VNet runner (D-44) ACR Tasks pulls it without credentials, so it must be
   public.

## 3. Entra app registrations

Create these in the tenant before writing the settings file. Redirect URIs and the bot OAuth connection need
values that exist only after the first infra run (section 6).

| Registration       | Settings field                                                                      | Notes                                                                                                                                                                                                                                                    |
| ------------------ | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web sign-in        | `auth.webClientId`, secret `auth-entra-client-secret`                               | Delegated, authorization code + PKCE. Redirect URI `https://rag-web.<domain>/api/auth/callback/microsoft-entra-id` (`<domain>` is the Container Apps default domain). Manifest `groupMembershipClaims: "SecurityGroup"` so the `groups` claim is filled. |
| API / MCP audience | `auth.oidcAudience` (optional)                                                      | The app id the API expects as `aud`. Setting it turns on `OIDC_ISSUER` / `OIDC_AUDIENCE` on api and mcp. Without it only static `API_TOKENS` authenticate. The `OIDC_*` variables are described in `env.example`.                                        |
| Graph connector    | `auth.graphClientId`, secret `ms-client-secret`                                     | Application permissions with admin consent, as listed under "Microsoft (SharePoint + Outlook)" in `env.example`. Required when `features.msGraph` is on.                                                                                                 |
| Bot                | `auth.bot.*` (secret `microsoft-app-password` only with `authType: "ClientSecret"`) | Single-tenant app with an Application ID URI and an exposed scope (`auth.bot.appIdUri`, `auth.bot.ssoScope`) for Teams SSO, plus a federated credential for the `edge` identity (below). Required when `features.teamsBot` is on.                        |
| GitHub OIDC        | Environment variable `AZURE_CLIENT_ID`                                              | A federated credential with subject `repo:<owner>/<repo>:environment:<env>`, one per GitHub Environment. Give it the roles in section 2.                                                                                                                 |

**Graph without a secret (`auth.graphAuth: "managed-identity"`).** The worker signs the Graph app's token request
with the `core` identity, and the web app with the `edge` identity, through a federated credential; Key Vault then
holds no `ms-client-secret`. On the Graph app registration, add one federated credential per identity
(Certificates & secrets → Federated credentials → "Other issuer"):

- Issuer: `https://login.microsoftonline.com/<tenant>/v2.0` (Government: `https://login.microsoftonline.us/<tenant>/v2.0`).
- Subject identifier: the identity's principal (object) id, from `az identity show -g <rg> -n id-rag-<name>-core
--query principalId -o tsv` (and the same for `-edge`).
- Audience: `api://AzureADTokenExchange` (Government: `api://AzureADTokenExchangeUSGov`).

The two clouds must be in one family: an Azure Government identity cannot federate to a commercial Microsoft 365
tenant (settings and `loadConfig` refuse it). Outside Azure, `MS_AUTH=certificate` with `MS_CLIENT_CERT_PATH` is the
secretless alternative.

**Teams bot without a secret (`auth.bot.authType`, default `"FederatedCredentials"`, D-42).** The bot runs on the
Microsoft 365 Agents SDK and signs its Bot Framework token requests with the `edge` identity through a federated
credential on the **bot** app registration, so Key Vault holds no `microsoft-app-password`. Add it the same way as the
Graph credentials above, with the `edge` identity's principal id as the subject (issuer and audience as above). The
deploy gives the bot the SDK's connection settings: `connections__serviceConnection__settings__clientId` (the bot app
id), `__tenantId`, `__authType=FederatedCredentials` and `__federatedClientId` (the `edge` identity's client id), and
no client secret; the bot refuses to start if one is set. `authType: "ClientSecret"` instead requires
`microsoft-app-password`, which the deploy passes as `__clientSecret`. This credential is separate from the OAuth
connection below, which the Bot Service token store uses for user sign-in (it can also be made secretless with the
"AAD v2 with Federated Credentials" provider). UNVERIFIED against a live tenant: the first deploy should send the bot a
DM and confirm an answer. In Azure Government `FederatedCredentials` is refused and the bot needs `"ClientSecret"`
(section 13, "Teams bot in GCC High").

**Teams bot state and replicas (Task E2).** The bot runs 1 to 3 replicas. They share one Blob container,
`teams-bot-state`, in the originals account: the Agents SDK's sign-in state (the question waiting for the token
exchange), conversation history and token-exchange claims. Terraform creates the container and grants the `edge`
identity Storage Blob Data Contributor on that container only (never the account, so the edge apps cannot read
`originals`); the deploy sets `BOT_STATE_CONTAINER_URL` to it, and the bot signs with `AZURE_CLIENT_ID` and the cloud
profile's storage scope through the blob private endpoint. History writes carry the blob ETag as the expected version
and retry up to 3 times on a conflict; a `signin/tokenExchange` that Teams delivers twice is claimed with a create-only
write, so only one replica answers it. A lifecycle rule deletes superseded blob versions after a day and state left
untouched for 30 days. UNVERIFIED live: that the SDK's start-up `createIfNotExists` on the container succeeds under a
container-scoped grant, and how real Teams duplicates of a token exchange arrive across replicas.

**Per-document ACLs (`ACL_ENFORCEMENT=true`, D-39).** The api and mcp apps then read each caller's groups from
Graph, so the Graph app also needs the Application permissions `GroupMember.Read.All` and `User.Read.All`, with
admin consent. Set `features.aclEnforcement: true` (it requires `features.msGraph`): the deploy then gives api and
mcp `ACL_ENFORCEMENT=true` and the same `MS_*` variables as the worker (`MS_TENANT_ID` must be the tenant GUID).
Under `graphAuth: "managed-identity"` they sign with the `core` identity, which the worker's federated credential
already covers; under `secret` they read `ms-client-secret` from Key Vault. When Graph cannot be read, requests from
callers with a directory identity fail with 503 `GROUP_RESOLUTION_FAILED` rather than run without their groups.

The setting only lets the API read callers' groups. Each SharePoint source is switched on separately by an admin
with `POST /sources/:id/permission-enforcement` (`{"enabled": true}`, [API.md](../reference/API.md)). That hides the
source's documents from every scoped caller until the full resync it enqueues has written each document's access
list, so expect the source to be unavailable to users for the length of one full sync.

**Do not enforce with `graphAuth: "secret"`.** The connector reads SharePoint site-group members through
SharePoint's app-only REST API, which is expected to refuse client-secret tokens. Every item shared through a site
group would then be stored with an unreadable access list and hidden from everyone (fail closed). Outside Azure use
`MS_AUTH=certificate`. On Azure the only other option is `managed-identity`, and whether SharePoint REST accepts a
managed-identity token is spike question Q2(b), still unanswered: run the probe
(`docs/architecture/spikes/2026-12-sharepoint-acl.md`) from inside the workload before enabling a source.

`RAG_ADMINS_GROUP_ID` comes from `auth.adminsGroupId`. The web app's admin check reads the token's `groups` claim.
Only when a user is in too many groups for the token to carry them (Entra's groups overage, about 200) does it call
Microsoft Graph (`apps/web/src/lib/graph-client.ts`), which needs `MS_TENANT_ID`, `MS_CLIENT_ID` and
`MS_CLIENT_SECRET`. Without them that user is denied admin access (`apps/web/src/lib/admin-check.ts` logs
`admin check denied`). Such users need `features.msGraph` on, or those three variables set through `settings.env.web`
and `settings.secretEnv.web`.

After the first infra run, create the bot's OAuth connection. Read the bot name from Azure, because it carries a
unique suffix (`bot-rag-<name>-<suffix>`):

```bash
az bot list -g <rg> --query "[].name" -o tsv
az bot authsetting create -g <rg> -n <botName> -c <oauthConnectionName> \
  --client-id <bot appId> --client-secret <secret> --service Aadv2 \
  --provider-scope-string <ssoScope> --parameters tenantId=<tenant> tokenExchangeUrl=<appIdUri>
```

`<oauthConnectionName>` is `auth.bot.oauthConnectionName`. The secret goes in a file or an env var of your shell,
not on a shared terminal.

## 4. Settings file

One JSON file per environment. `infra/azure/environments/example.json` is the committed template; real files in
`environments/*.json` are gitignored. The schema and every cross-field rule are in `infra/azure/src/settings.ts`
(`DeploySettingsSchema`); a violation names the field. Fields worth knowing:

- `name` (2 to 8 lowercase alphanumerics) prefixes every resource. `nameSalt` (up to 4 characters) changes the
  generated suffix; change it to recreate an environment whose Key Vault is still in its soft-delete period (section 9).
- `terraformState` names the state resource group, account and container from section 2.
- `complianceMode: "strict"` requires `features.contentScanner`, a US `location` and a deployment type other than
  `global`. Section 7 covers the rest.
- `openai.generation` is `{ model, version, capacityK }` or `null` for search-only. The example uses the low-cost test model `gpt-5-mini`
  `2025-08-07`, deployed as DataZoneStandard with `NoAutoUpgrade`. Look up the versions available in your region:

  ```bash
  az cognitiveservices model list -l <location> --query "[?model.name=='gpt-5-mini'].model.version" -o tsv
  ```

  Both deployments use `openai.deploymentType` unless `openai.generation.deploymentType` overrides it for generation.
  Use the override when quota exists for the two models under different SKUs; for example, a new pay-as-you-go
  subscription may have `text-embedding-3-large` quota only under `Standard`, and GPT-5 models only under
  `DataZoneStandard`. Check before choosing:

  ```bash
  az cognitiveservices usage list -l <location> \
    --query "[?contains(name.value,'text-embedding-3-large') || contains(name.value,'<model>')].{name:name.value, limit:limit}" -o table
  ```

- `postgres` takes the SKU, tier, storage, `highAvailability` and `geoRedundantBackup`.
- `apiExternal` (default off), `mcpExternal` (default on) and `mcpAllowedOrigins` set exposure. See section 10 for what
  an empty origin list does.
- `features` switches Application Insights, the Teams bot, Graph, the content scanner and signed download URLs.
- `deployerPrincipalId` and `operatorPrincipalIds` name who gets Key Vault Secrets Officer and AcrPush (section 2).
- `ci` (optional) is `{ runner, repo, githubAppId, githubInstallationId, imageTag }`. `runner` defaults to
  `"github-hosted"`; `"vnet"` creates the in-VNet runner (section 5) and requires the other four.
- `env` and `secretEnv`, per service (`shared`, `api`, `mcp`, `worker`, `web`, `teamsBot`), add variables. `env`
  refuses secret-bearing names and any name the deployment already sets; `secretEnv` maps a variable to a Key Vault
  secret name that you set yourself. That name must be valid in both Key Vault and Container Apps: 1 to 127 lowercase
  letters, digits and `-`, starting and ending with a letter or digit.

Keep the file out of git. In CI it is the `AZURE_DEPLOY_SETTINGS` variable of the GitHub Environment (it holds no
secret values).

## 5. Private access

### What is private, what is public

Private, each with a private endpoint and public network access off: Key Vault, ACR, Postgres, Blob, Azure OpenAI
and Application Insights ingestion (through an Azure Monitor private link scope). That is six private endpoints
(five without Application Insights), in `infra/azure/terraform/infra`. The Terraform state account is the exception:
it predates the VNet, so it is closed and reached by lease, plus a seventh private endpoint
(`pe-rag-<name>-tfstate`) when `ci.runner` is `"vnet"`.

Public, because it has to be:

- Container Apps ingress for `rag-web` and `rag-teams-bot` (users and the Bot Framework service must reach them) and
  for `rag-mcp` while `mcpExternal` is on. `rag-api`, `rag-parser`, `rag-ollama-scanner` and `rag-worker` have
  internal ingress or none.
- Log Analytics ingestion. The Container Apps platform ships console logs from outside the VNet.
- The Azure Bot channel, Entra, and the ARM management plane.
- The Application Insights exporter's poll of `settings.sdk.monitor.azure.com` for SDK configuration. It has no off
  switch (see the Application Insights note in `env.example`), so it is on the egress allow-list when Application
  Insights is on.

### Getting in: leases

From outside the VNet (your laptop, a CI runner) every data-plane call needs a lease:

```bash
pnpm azure:access --settings <file> open <target...> [--ip <addr>] [--minutes <n>]
pnpm azure:access --settings <file> close <target...> | --all | --lease <id>
pnpm azure:access --settings <file> status
pnpm azure:access --settings <file> close-expired
```

Targets: `keyvault`, `acr`, `postgres`, `blob`, `openai`, `state`. Behaviour, from
`infra/azure/src/access/` and `infra/azure/src/access-cli.ts`:

- `open` enables public access with default action Deny and allows one IPv4 address (yours, or `--ip`). Only public
  unicast addresses are accepted. The default is 60 minutes; the cap is 480 (longer requests are capped). It waits up
  to 180 s for the data plane to answer; on failure it closes what it opened and raises `AccessNotReadyError`.
  Opening several targets is all or nothing.
- The lease is recorded first, as a resource tag `rag-jit-<id>` = `<ip>|<expiry epoch>|<opened by>`, and the tag is
  removed last on `close`, so an interrupted run always leaves something the sweep can find.
- `close <target>` closes every lease you opened on that target. `--all` closes everything, `--lease <id>` one lease.
  Two closes running at once can leave public access on with no IP rules until the next sweep.
- The hourly workflow `.github/workflows/azure-access-sweep.yml` runs `close-expired` then `status` for each name in
  the repo variable `AZURE_ENVIRONMENTS`. The sweep restores the closed baseline: it turns public access off on any
  target with no live lease and removes every IP rule or Postgres firewall rule that no live lease backs, including
  rules added by hand (such as `AllowAllAzureServicesAndResourcesWithinAzureIps`). Opening a Postgres lease does the
  same cleanup first. Do not rely on manual firewall exceptions.
- `status` exits 1 on drift (public access on with no live lease), on an invalid or far-future lease tag, and when the
  infra outputs cannot be read (it then reports every target except `state` as unreadable rather than clean).
  `close-expired` without readable outputs still sweeps and reconciles `state`, then exits 1 naming every target it
  could not reach.

The deploy CLI opens its own leases and closes them in a `finally`: 120 minutes in the infra phase and 240 in the
apps phase (`INFRA_LEASE_MINUTES`, `APPS_LEASE_MINUTES`). The workflow's job timeouts (infra 150, apps 300 minutes)
are longer, so a slow run ends in the CLI's `finally`, not in the runner stopping it.

On the in-VNet runner (`RAG_RUNNER_IN_VNET=1`, below) both CLIs open no lease at all: the deploy phases reach every
data plane through its private endpoint (`leaseTargetsFor` in `infra/azure/src/access/targets.ts` returns nothing),
`status` and `close-expired` read the infra outputs without a `state` lease, and `open` refuses every target
(`InVnetLeaseError`), because a lease there would open the resource to the Container Apps environment's shared
outbound address. Any other value than `1` or unset makes the CLIs refuse to start.

On SIGINT or SIGTERM (Ctrl-C, a cancelled or timed-out job) both CLIs stop opening access, close every lease the
process still holds, print `close --lease <id>` for any they could not close, and exit 130 or 143
(`infra/azure/src/access/open-leases.ts`). The `state` lease is the exception: Terraform gets the same Ctrl-C and may
still be saving state and releasing its lock, so the CLI leaves that lease open while a Terraform process runs and
closes it once Terraform exits (or 60 s after, if the main flow has not). After 10 minutes it gives up and prints the
`close --lease` command for whatever is still open. Wait for the CLI to exit rather than pressing Ctrl-C again: a second interrupt makes Terraform quit without saving
state. After a signal the CLI starts no further Terraform run and opens no further access. It does not forward the
signal to Terraform, so a SIGTERM sent only to the CLI (some CI cancellations) lets the running Terraform command
finish, with `state` kept open for it. A hard kill (SIGKILL, a runner that dies, or a cancellation that escalates
to SIGKILL before the closes finish) skips that: the lease then stays open until it expires and the hourly sweep
closes it. A Terraform state lock left by such a kill needs `force-unlock` (section 9).

### Recipes

Open only what you need and close it afterwards. Find names with `az keyvault list -g <rg>`, `az acr list -g <rg>`,
`az postgres flexible-server list -g <rg>` and `az storage account list -g <rg>`.

- **Read or set a Key Vault secret.** `open keyvault`, then
  `az keyvault secret show --vault-name <kv> --name <name> --query value -o tsv`, or
  `az keyvault secret set --vault-name <kv> --name <name> --file <path>`. Always set from a file, never on the command
  line. The portal's secret blade needs a lease for the browser's IP too.
- **Push an image by hand.** `open acr`, `az acr login --name <acr>`, `docker push <acr>.azurecr.io/<image>:<sha>`,
  `close acr`. The images must be `linux/amd64`.
- **`psql`.** `open postgres` prints the command. With `postgres.auth: "entra"`, sign in as a member of the server's
  Entra administrators (or as a role the migrate job created) and use a token as the password:

  ```bash
  export PGPASSWORD=$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv)
  psql "host=<fqdn> port=5432 dbname=rag user=<your Entra principal name> sslmode=verify-full"
  ```

  The token lasts about an hour; fetch a new one for a long `pg_dump`. While password login is still on
  (`postgres.passwordAuth: true`), the `ragadmin` password is in Key Vault (`open keyvault postgres`):

  ```bash
  psql "host=<fqdn> port=5432 dbname=rag user=ragadmin sslmode=verify-full"
  az keyvault secret show --vault-name <kv> --name postgres-admin-password --query value -o tsv
  ```

  `verify-full` needs the CA bundle (`PGSSLROOTCERT=system` on libpq 16 or newer, or the Azure CA file). Use
  `sslmode=require` for `pg_dump` and `pg_restore`.

- **Browse blobs.** `open blob`, then
  `az storage blob list --account-name <blob account> --container-name originals --auth-mode login`. The portal's blob
  browser needs the lease too.
- **Azure OpenAI from a laptop.** `open openai`. The account has key auth disabled, so every call needs an Entra
  token. The repo's `AZURE_OPENAI_AUTH=managed-identity` mode uses `ManagedIdentityCredential`
  (`packages/rag/src/azure-identity.ts`), which does not work outside Azure, so `pnpm eval:real` and the repo's own
  embedder cannot authenticate from a laptop. A smoke call can use your own token (you need Cognitive Services OpenAI
  User on the account):

  ```bash
  TOKEN=$(az account get-access-token --resource https://cognitiveservices.azure.com --query accessToken -o tsv)
  curl -sS -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d '{"input":"hello","dimensions":768}' \
    "https://<account>.openai.azure.com/openai/deployments/text-embedding-3-large/embeddings?api-version=2024-10-21"
  ```

### DNS

The `privatelink.*` zones resolve only inside the VNet. From outside, the resource's public name resolves to its
public address, and that address answers only while a lease is open and only to the leased IP.

### In-VNet CI runner (D-43)

With `ci.runner: "vnet"` the infra phase creates the Container Apps job `rag-ci-runner` (event-triggered, no
ingress), the identity `id-rag-<name>-ci` and the state account's private endpoint
(`infra/azure/terraform/modules/ci-runner/`). The KEDA `github-runner` scaler watches the repository's queue and
starts one ephemeral runner, labelled `self-hosted, rag-vnet-<name>` (the settings `name`), per queued job. The scaler and the runner's
registration both sign in as a GitHub App; there is no PAT. The runner sets `RAG_RUNNER_IN_VNET=1` and
`AZURE_CLIENT_ID` (the `ci` identity). The image is `infra/azure/runner/Dockerfile`.

The `ci` identity holds what the deployer holds (section 2), narrowed:

- Contributor on the resource group, and Role Based Access Control Administrator there with a condition that allows
  adding and removing only the roles Terraform assigns (AcrPull, AcrPush, Key Vault Secrets User and Officer,
  Cognitive Services OpenAI User, Storage Blob Data Contributor, Storage Blob Delegator). It cannot grant Owner,
  User Access Administrator, Role Based Access Control Administrator or Contributor, so it cannot change its own
  roles; that takes the bootstrap deployer.
- Key Vault Secrets Officer, AcrPull and AcrPush, each on its resource (the registry, not the group). The in-VNet
  build (below) queues ACR Tasks runs, which its Contributor already allows; AcrPush is its explicit push grant.
- On the state account, only Reader on the account and Storage Blob Data Contributor on the state container
  (step 5). Reader serves the CLI's preflight (`az storage account show`) and `status`; Storage Account Contributor
  and Tag Contributor serve leases, which an in-VNet run does not open.

Setting it up, in order:

1. **GitHub App.** Create one owned by the repository's owner, with repository permissions Actions: read,
   Administration: read and write (runner registration) and Metadata: read, and no webhook. Install it on this
   repository only. Note the App ID and the installation id (the number at the end of the installation's settings
   URL), and generate a private key (`.pem`).
2. **Key Vault.** Inside a `keyvault` lease, set the key, then delete the local file. The job reads it with its own
   identity, and the apps phase lists it as a missing operator secret until it is set.

   ```bash
   az keyvault secret set --vault-name <kv> --name github-app-key --file <app>.pem
   ```

3. **Image.** Inside an `acr` lease:
   `docker build --platform linux/amd64 -t <acr>.azurecr.io/rag-ci-runner:<tag> infra/azure/runner`,
   `az acr login --name <acr>`, `docker push <acr>.azurecr.io/rag-ci-runner:<tag>`.
4. **Settings and infra phase.** Set
   `"ci": { "runner": "vnet", "repo": "<owner>/<name>", "githubAppId": <id>, "githubInstallationId": <id>, "imageTag": "<tag>" }`
   and run `--phase infra` from outside the VNet (leases), as the deployer or an operator. That first run needs the
   deployer's Storage Account Contributor on the state account, which approves the private endpoint.
5. **State roles.** Grant the `ci` identity Reader on the state account and the state container (`tfstate`, or the
   name in `terraformState.container`):

   ```bash
   CI=$(az identity show -g <rg> -n id-rag-<name>-ci --query principalId -o tsv)
   SA=$(az storage account show -n <sa> -g <state rg> --query id -o tsv)
   az role assignment create --assignee-object-id "$CI" --assignee-principal-type ServicePrincipal \
     --role "Reader" --scope "$SA"
   az role assignment create --assignee-object-id "$CI" --assignee-principal-type ServicePrincipal \
     --role "Storage Blob Data Contributor" --scope "$SA/blobServices/default/containers/tfstate"
   ```

6. **Switch the workflows.** In the GitHub Environment, set the variable `AZURE_CI_CLIENT_ID` to the infra output
   `ci_identity_client_id` (the `ci` identity's client id). The Environment's name must be the settings `name`: the jobs
   request the label `rag-vnet-<Environment name>`, and a job whose label no runner carries waits in the queue. Then set
   the repository variable `RAG_RUNNER` to `vnet` (repository Settings, Secrets and
   variables, Actions, Variables). Leave it unset until steps 1 to 5 are done: the first infra run, which creates the
   runner and the build agent pool, must run GitHub-hosted with leases. Then dispatch **Azure deploy** once and check
   that the `infra`, `build` and `apps` jobs ran on a `rag-vnet-<name>` runner, that each build row's log shows an `az acr build`
   run on the `ragbuild` pool, and that `status` reports no lease. To go back, delete the variable; the
   jobs return to `ubuntu-latest` with leases.

With `RAG_RUNNER` = `vnet` (Task F2):

- The `infra` and `apps` jobs of `.github/workflows/azure-deploy.yml` run on
  `runs-on: ${{ vars.RAG_RUNNER == 'vnet' && fromJSON(format('["self-hosted","rag-vnet-{0}"]', inputs.environment)) || 'ubuntu-latest' }}`
  (one label per deployment, so a staging job never lands on production's runner; `inputs.environment` because
  the Environment's own variables are not reliably available when `runs-on` is evaluated) and pass `runner: vnet` and
  `ci-client-id: ${{ vars.AZURE_CI_CLIENT_ID }}` to `.github/actions/azure-cli-setup`. The action first checks that the mode matches the machine
  (`RAG_RUNNER_IN_VNET=1` on the runner, unset elsewhere) and fails otherwise, fails unless the runner's
  `AZURE_CLIENT_ID` equals `AZURE_CI_CLIENT_ID`, then signs in with
  `az login --identity --client-id "$AZURE_CLIENT_ID"` (the `ci` identity) and checks the tenant against
  `AZURE_TENANT_ID`, instead of the GitHub OIDC login. The deploy CLI points Terraform at the same identity
  (`ARM_USE_MSI`, `ARM_CLIENT_ID`, `ARM_MSI_ENDPOINT=$IDENTITY_ENDPOINT`, `ARM_MSI_API_VERSION=2019-08-01`,
  `ARM_USE_OIDC=false`; `infra/azure/src/runner.ts`) for the providers and the state backend.
- The `build` job runs there too (D-44, Task F3). The runner has no Docker, so each matrix row runs
  `az acr build --agent-pool ragbuild` as the `ci` identity: ACR Tasks builds the image on the registry's agent
  pool, which Terraform creates with `ci.runner: "vnet"` in its own subnet `snet-acr-tasks`
  (`infra/azure/terraform/infra/build-pool.tf`, tier S2, one instance). The pool reaches the registry over its
  private endpoint and pulls public base images through the subnet's NAT gateway. The image names and tags are the
  GitHub-hosted path's (`<acr>/<image>:<sha>`), so the apps phase finds them. The Docker steps and the `acr` lease
  are skipped.
- No lease is opened by those jobs, so the deploy creates no `rag-jit-*` tag.
- Still GitHub-hosted with leases: the hourly sweep (it closes operators' leases, which takes the deployer's Tag
  Contributor and Storage Account Contributor) and every operator lease from a laptop. Without `RAG_RUNNER` the
  `build` job is unchanged: Docker on `ubuntu-latest` inside an `acr` lease.

The agent pool (one S2 instance) and the NAT gateway are billed while they exist, between deploys too: a pool with
zero instances cannot run a task. To pause them, `az acr agentpool update --registry <acr> --name ragbuild --count 0`,
and set it back to 1 before the next deploy; the next infra run also sets it back to 1. Agent pools are a preview
feature, Linux only, available in the regions the
[agent pool page](https://learn.microsoft.com/azure/container-registry/tasks-agent-pools) lists (it includes USGov
Arizona, Texas and Virginia), with a default quota of 16 vCPU per registry.

The pool's builds pull `node`, `python` and `ollama/ollama` from Docker Hub (anonymous, so its rate limits apply to
the NAT IP), the warm base from GHCR and the scan model from the Ollama registry. `az acr build` passes no
base-image credentials, so the GHCR warm-base package must be public for the in-VNet build (section 2, step 7).

`snet-acr-tasks` carries a network security group (`nsg-rag-<name>-acr-tasks`): inside the VNet the pool may reach
only Azure DNS (168.63.129.16, port 53) and the private-endpoint subnet on 443 (the registry); the rest of the VNet,
including the Container Apps subnet and Postgres on 5432, is denied. Internet egress stays open on purpose, because
builds fetch from public sources (Docker Hub, GHCR, npm, OS mirrors, model hosts) on 80 and 443 that no service tag
lists; the residual risk is a build step reaching any public host. If a build needs another private path, add an
allow rule ahead of `deny-rest-of-vnet`. First apply after upgrading adds the NSG to the existing subnet; the pool is
not replaced. Unverified until a sandbox deploy: that agent-pool builds still run with these rules.

The `ci` identity can read `github-app-key`: it holds Key Vault Secrets Officer on the vault, is the job's secret
identity, and, through resource-group Contributor, can read the job's secrets and grant itself Secrets User. Scoping
the vault role away from that one secret would not be a boundary, so it is not done; the job-started hook below and
the one-label-per-environment rule are the controls, and the key only registers runners for this repository.

Any job that runs on this runner can read the `ci` identity's token from the job's identity endpoint, whichever
workflow, branch or GitHub Environment it comes from: Environment protection rules gate the OIDC deployer, not this
identity. So the image carries a job-started hook, `/opt/rag-runner/job-started.sh`
(`infra/azure/runner/job-started.sh`), and Terraform sets `ACTIONS_RUNNER_HOOK_JOB_STARTED` to that path in the
job's environment; no workflow sets it, and the entrypoint refuses to start a runner without it. The runner runs the
hook after a job is assigned and before any step, with the job's default variables, and a non-zero exit fails the
job without running it ([GitHub: Running scripts before or after a job](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/run-scripts)).
The hook refuses every job unless `GITHUB_EVENT_NAME` is `workflow_dispatch` (the deploy workflow's only trigger) and
`GITHUB_WORKFLOW_REF` is `<owner>/<name>/.github/workflows/azure-deploy.yml@refs/heads/main`. Do not set `RAG_RUNNER`
to `vnet` with a runner image built before this hook. Pushing to `main` remains the trust boundary: keep it behind
branch protection and CODEOWNERS on `.github/workflows/`, and for a public repository require approval before
workflows from forks run. Stronger still, on an organization: register the runner in a runner group restricted to
selected workflows (`azure-deploy.yml@refs/heads/main`), so GitHub never assigns another job to it; this repository
registers a repository-scoped runner, which cannot use runner groups.

Unverified until a sandbox deploy: that the scaler accepts a secret that is a Key Vault reference, that the
platform's KEDA version reads these metadata keys (`owner`, `repos`, `runnerScope`, `labels`,
`targetWorkflowQueueLength`, `applicationID`, `installationID`, from the KEDA 2.22 docs), and both in Azure
Government (section 13). Also unverified: the job-started hook refusing a job on a live runner (tested offline
only), `az login --identity` inside a Container Apps job, and Terraform's
managed-identity sign-in through `IDENTITY_ENDPOINT` with API version `2019-08-01` (the azurerm guide's Container Apps
value) for the azurerm backend as well as the providers. For the build (D-44): an agent-pool `az acr build` end to
end with the registry's public access off (the runner uploads the context to, and streams the log from,
Microsoft-managed storage), the Dockerfiles under ACR Tasks' `docker build`, a warm base pulled without
credentials, and agent pools and NAT gateways in the target Government subscription.

### Not adopted

A point-to-site VPN and Azure Bastion. The owner chose leases. Revisit if the minutes of public exposure during a
lease are unacceptable.

## 6. First deploy

1. Write the settings file (section 4) and sign in: `az login`, `az account set --subscription <id>`. The first
   infra phase can be run by the workflow (step 5 runs it) or by you. If you run it, your object id (or a group you
   are in) must be in `operatorPrincipalIds`; otherwise Terraform grants you no Key Vault role and the CLI cannot seed
   the secrets.
2. Roll out the infrastructure. This creates every Azure resource, then writes the generated Key Vault secrets
   (`postgres-admin-password`, `parser-secret`, `api-tokens`, the two scope secrets, `auth-secret`) and derives
   `database-url` and `internal-scope-jwt-secrets`:

   ```bash
   pnpm azure:deploy --settings <file> --phase infra --plan   # terraform plan only
   pnpm azure:deploy --settings <file> --phase infra
   ```

   `--plan` plans without applying and writes no secret. On an empty resource group it should list only creates.

   On the first run the Key Vault and your Secrets Officer assignment are created by the same apply, and the
   assignment may not have propagated when the CLI opens its `keyvault` lease. If that ends in `AccessNotReadyError`,
   run `--phase infra` again. That is safe: it seeds only the generated secrets that are missing, and the Postgres
   password is re-versioned as described under secret rotation (section 9).

3. The Container Apps domain now exists. Read it with
   `az containerapp env show -n cae-rag-<name> -g <rg> --query properties.defaultDomain -o tsv`. Register the web
   redirect URI from section 3 and create the bot OAuth connection.
4. Set the operator secrets inside a `keyvault` lease: `auth-entra-client-secret` always, `ms-client-secret`
   with `features.msGraph`, `microsoft-app-password` with `features.teamsBot` and `auth.bot.authType: "ClientSecret"`, the two compliance files under strict
   mode, and every Key Vault name you referenced in `settings.secretEnv`. The apps phase stops before changing
   anything, naming every secret an app references that is missing (`MissingSecretsError`): operator secrets with the
   command to set each, and generated or derived ones (`database-url`, `parser-secret`, `api-tokens`, the scope
   secrets) with a pointer to `--phase infra`, which seeds them.
5. Run the **Azure deploy** workflow (`.github/workflows/azure-deploy.yml`, `workflow_dispatch`, input
   `environment`). Per GitHub Environment, set the variables `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`,
   `AZURE_SUBSCRIPTION_ID` and `AZURE_DEPLOY_SETTINGS`; set the one repo-level variable `AZURE_ENVIRONMENTS` (a JSON array of
   environment names) for the sweep. There are no secrets. The workflow runs three jobs:
   - `infra`: the infra phase again (a no-op when nothing changed).
   - `build`: one image per matrix row, one at a time (`max-parallel: 1`, because `close acr` closes every lease the
     identity holds on the registry), each pushed inside an `acr` lease as `<acr>/<image>:<git sha>`. The scanner image
     (`docker/ollama-scanner/Dockerfile`, about 3.4 GB plus the baked model) is skipped when
     `features.contentScanner` is off and is slow to push. It bakes `contentScanner.model` from the settings (the
     `SCAN_MODEL` build argument), so the model the worker asks for (`CONTENT_SCAN_MODEL`) is the one in the image.
     Each row's `acr` lease is 90 minutes, as is the job timeout.
   - `apps`: `--phase apps --tag <git sha>`, then `status`, which fails on drift.

   The apps phase rolls out in stages (sidecars, `rag-migrate`, worker, backends, frontends), waits for each revision
   to become ready, runs the migrate job and waits for it, and finally checks `/health` on every externally exposed app.

6. Set up sensitivity labels before ingesting anything. A new environment has no label and no label policy, so the
   worker quarantines every document (`label gate refused (no-policy)` in the worker log) and nothing is indexed.
   Label writes need an admin principal with `canManageLabels`; plain `API_TOKENS` never have it. Put one in a Key
   Vault secret (inside a `keyvault` lease) and map it with `secretEnv`, then re-run the apps phase:

   ```json
   [
     {
       "token": "<random>",
       "allowedSourceIds": [],
       "isAdmin": true,
       "canManageLabels": true
     }
   ]
   ```

   with `"secretEnv": { "api": { "API_PRINCIPALS": "<secret name>" } }`. With that token, create a label
   (`POST /admin/labels`), publish a policy that allows it (`POST /admin/label-policy`) and label each source
   (`PUT /admin/sources/:id/label`). The routes are listed in `apps/api/src/routes/labels.ts`.

7. Verify: `https://rag-web.<domain>/api/health` answers 200; sign in; ask a question. Then
   `pnpm azure:access --settings <file> status` reports no lease and no drift, and
   `az resource list -g <rg> --query "[?properties.publicNetworkAccess=='Enabled'].name"` is empty.

Re-running with no changes writes no new Key Vault secret version (the CLI rewrites a secret only when its value
differs) and leaves Terraform with no changes.

## 7. Strict mode

`complianceMode: "strict"` adds:

- **Compliance files.** `compliance-vendor-dpa-azure-openai` (the DPA, markdown) and
  `compliance-vendor-azure-openai` (the approval record, JSON) are Key Vault secrets, at most 25 KB each. Set them from
  files:

  ```bash
  az keyvault secret set --vault-name <kv> --name compliance-vendor-dpa-azure-openai --file <dpa.md>
  az keyvault secret set --vault-name <kv> --name compliance-vendor-azure-openai --file <record.json>
  ```

  api, mcp and worker mount each secret as one file under `/app/docs/compliance` by `sub_path`. _Proven at the first
  sandbox deploy._ The fallback is an `azapi_update_resource` for the volume (see `terraform/apps/main.tf`).

- **Approval record fields.** `region` must be the settings `location`, and `deploymentType` the settings
  `openai.deploymentType`. The record format and checks are in
  [AZURE-OPENAI-EMBEDDINGS.md](AZURE-OPENAI-EMBEDDINGS.md#7-client-data).
- **Content scanner.** Required. Settings validation refuses strict without `features.contentScanner`.
- **Application Insights.** The ingestion host receives telemetry. Whether your data processing agreement with
  Microsoft covers Application Insights for this data is for you to confirm against your own agreement before turning
  it on under strict; this runbook does not establish it. If it does not, set `features.appInsights: false`.
- **What the egress check covers.** At boot, `initMonitoring` (`packages/runtime/src/monitoring.ts`) asserts that the
  configured ingestion host is on `EGRESS_ALLOWED_HOSTS`. The exporter's own HTTP calls do not pass through
  `EgressPolicy`, so the allow-list does not constrain them. Statsbeat is switched off in code
  (`APPLICATION_INSIGHTS_NO_STATSBEAT`). The OneSettings poll cannot be switched off. A strict deployment that cannot
  accept it must turn Application Insights off (`features.appInsights: false`).

## 8. Moving an existing corpus

From a dump of the old database, into the new server:

1. `pnpm azure:access --settings <file> open postgres keyvault --minutes 240`.
2. Restore with libpq spelling (`sslmode=require`), without ownership, as the admin role:

   ```bash
   pg_restore --no-owner --role=ragadmin -d "host=<fqdn> port=5432 dbname=rag user=ragadmin sslmode=require" <dump>
   ```

   Do this after the infra phase and before the first apps rollout, so no app is writing while you restore.

3. `pnpm azure:access --settings <file> close postgres keyvault`.
4. Re-embed only if the old corpus used a different model or dimension
   ([AZURE-OPENAI-EMBEDDINGS.md section 6](AZURE-OPENAI-EMBEDDINGS.md#6-switch-an-existing-corpus)). The script calls
   Azure OpenAI with managed identity, which cannot authenticate from a laptop (section 5), and this deployment ships no
   in-Azure place to run it. Prefer a dump from the same model so no re-embed is needed.
5. Original files reach Blob on the next sync of each source.

## 9. Routine deploys and rollback

**Routine deploy.** Run the workflow. The image tag is the git SHA, so every deploy is reproducible and no `latest`
tag exists (`--tag` must be a 7 to 40 character hex SHA).

**Rollback.** Images stay in ACR. Redeploy the previous SHA: re-run the workflow from that commit, or
`pnpm azure:deploy --settings <file> --phase apps --tag <old sha>`. The apps use single-revision mode, so
`az containerapp revision list -n <app> -g <rg> -o table` is for inspection; `revision activate` on an older revision
does not move traffic in that mode (not verified on this deployment). Migrations are forward-only, so rolling back
across one means a point-in-time restore of Postgres (35-day retention), not an older image.

**Migrations that lock.** Drizzle runs each migration in a transaction, so an index is built without `CONCURRENTLY`
and blocks writes to its table for the build. `0030_document_acl_refresh_index` (a partial index on `documents`) reads
only the table's main pages, so it takes seconds even for a large corpus; ingestion writes wait for it, reads do not.

**Terraform state.** One state file per root and per rollout stage under `<name>/` in the `tfstate` container
(`<name>/infra.tfstate`, `<name>/apps-<stage>.tfstate`). Blob versioning is the state backup. After an interrupted run,
a stale lock shows as `Error acquiring the state lock`. Unlock inside a `state` lease:

The backend is configured by the `-backend-config` pairs built in `backendConfigArgs` (`infra/azure/src/tf.ts`). Fill
in `terraformState` and `subscriptionId` from your settings file, and the state key: `<name>/infra.tfstate` for the
infra root, or `<name>/apps-<stage>.tfstate` for the apps root (stages: `sidecars`, `migrate`, `worker`, `backends`,
`frontends`):

```bash
pnpm azure:access --settings <file> open state
cd infra/azure/terraform/<infra|apps>
terraform init \
  -backend-config=resource_group_name=<terraformState.resourceGroup> \
  -backend-config=storage_account_name=<terraformState.storageAccount> \
  -backend-config=container_name=<terraformState.container> \
  -backend-config=key=<name>/infra.tfstate \
  -backend-config=subscription_id=<subscriptionId> \
  -backend-config=use_azuread_auth=true
terraform force-unlock <lock id>
pnpm azure:access --settings <file> close state
```

**Secret rotation.** Container Apps read secret values when a revision starts, so after setting a new Key Vault
version you must restart the apps that use it:

```bash
az containerapp show -n <app> -g <rg> --query properties.latestRevisionName -o tsv
az containerapp revision restart -n <app> -g <rg> --revision <revision>
```

- Operator secrets and `api-tokens`, `parser-secret`, `auth-secret`: set a new version, restart the consumers listed
  in the secret catalogue (`infra/azure/src/app-specs/`).
- Scope secrets: set a new version of `scope-secret-web` and `scope-secret-teams-bot`, then run
  `pnpm azure:deploy --settings <file> --phase infra`. The CLI re-derives `internal-scope-jwt-secrets` from the two
  and rewrites it. Restart api, mcp, web and the bot together. The CLI never overwrites a generated secret itself.
- Postgres admin password: inside a `keyvault` lease, set the new value with a fresh version tag, then run the infra
  phase. The CLI reads the secret and its `pwver` tag, passes the tag as `postgres_admin_password_version` (so
  Terraform's write-only password attribute is re-sent and the server password changes), and rewrites `database-url`.
  Running apps keep the old `DATABASE_URL` until restarted, and new connections with it fail once the server password
  has changed, so restart every app that has `DATABASE_URL` (or run the apps phase) right after the infra phase.

  ```bash
  az keyvault secret set --vault-name <kv> --name postgres-admin-password --file <new password file> \
    --tags pwver=$(date +%s)
  pnpm azure:deploy --settings <file> --phase infra
  ```

  Always add the tag. An untagged secret reads back as version 1, which differs from a prior epoch version and so is
  still re-sent, but the tag stays absent and a later rotation to an equal version would not be. The password must meet
  Postgres complexity rules.

**Revision overlap.** During a revision switch the single-replica MCP server briefly runs as two instances, and
in-flight MCP sessions are dropped on every deploy. The Teams bot's sign-ins and history survive a deploy: they are in
the shared `teams-bot-state` container, not in a replica's memory.

**Tearing down and recreating.** Delete the resource group: `az group delete -n <rg>`. This is the supported path.
`terraform destroy` per root would need the var files the CLI builds in a temporary directory (including the ephemeral
password file) and deletes afterwards, so it cannot be repeated by hand. Then:

1. Open a `state` lease (the state account is reachable only inside one) and delete the environment's state blobs:
   `az storage blob delete-batch --account-name <sa> --source tfstate --pattern "<name>/*" --auth-mode login`, then
   close the lease. Blob versioning keeps old versions; delete them too if you want the state gone.
2. Purge the soft-deleted Azure OpenAI account
   (`az cognitiveservices account purge -l <location> -g <rg> -n <account>`).
3. The Key Vault has purge protection and cannot be purged for its 90-day retention, so set a new `nameSalt` before
   redeploying.

## 10. Troubleshooting

- **A Key Vault reference fails when an app starts.** The CLI retries each stage's apply once after 60 s, which covers
  role propagation. A second failure is a missing role or a missing secret: check the secret exists
  (`az keyvault secret list`, inside a lease) and that the identity has Key Vault Secrets User (Terraform grants it).
- **`AccessNotReadyError`, or a lease left open.** The data plane did not answer within 180 s. Check the probe roles in
  section 2. Then `pnpm azure:access --settings <file> status` and `close --all`; the error message names the exact
  `close --lease <id>` command for a lease that did not close.
- **`status` says a target is unreadable.** The infra outputs could not be read (state lease failed, or infra was
  never applied). It exits 1 on purpose. Fix the state access first.
- **Database TLS.** The apps set `DATABASE_SSL=require`, which the Node `pg` stack treats as `verify-full`
  (see `env.example`). Whether the Flexible Server certificate verifies through the private endpoint is _proven at the
  first sandbox deploy_: the `rag-migrate` execution reaching `Succeeded` proves it. If it fails with a certificate
  error, the fallback is `no-verify` (encrypted, not verified), a code change in `infra/azure/src/app-specs/` and its
  test, recorded here when made. Do not switch silently. libpq tools (`psql`, `pg_dump`) take `sslmode=require` or
  `verify-full`, never `no-verify`.
- **`MCP_ALLOWED_ORIGINS` is empty.** `mcpAllowedOrigins: []` emits no variable, so the allow-list is empty and
  `apps/mcp/src/transports/http.ts` answers 403 `Forbidden: Origin not allowed` to every request that carries an
  `Origin` header. Non-browser MCP clients (no `Origin`) are unaffected. Add the browser origins you expect to
  `mcpAllowedOrigins`.
- **A 301 on an internal call.** An app with `allowInsecure` false redirects plain HTTP to HTTPS. Internal apps allow
  HTTP, external ones do not. The deployment already points web and the bot at `https://rag-api.<domain>` when
  `apiExternal` is on; a hand-set `http://` URL to an external app gets the 301.
- **The migrate job failed.** `MigrationFailedError` names the execution. Console logs reach Log Analytics through the
  environment's diagnostic setting, in the `AzureDiagnostics` table with `Category == "ContainerAppConsoleLogs"` (not `ContainerAppConsoleLogs_CL`).
  That is expected from the Terraform defaults (`logs_destination = "azure-monitor"`, no destination type) but unverified:

  ```kusto
  AzureDiagnostics
  | where Category == "ContainerAppConsoleLogs"
  | where ContainerJobName_s == "rag-migrate" or ContainerAppName_s == "rag-migrate"
  | project TimeGenerated, ContainerGroupName_s, Log_s
  | order by TimeGenerated desc
  ```

  The table, category and column names are _proven at the first sandbox deploy_; if empty, run `AzureDiagnostics | take 20` and adjust.
  Also list executions: `az containerapp job execution list -n rag-migrate -g <rg> -o table`.

- **The migrate job refuses to grant roles** (Entra auth). It checks before granting and names the fix:
  - _Tables owned by another role_ (typically the first migration ran as the password admin): connect as that owner
    and run `REASSIGN OWNED BY "<owner>" TO "<entra admin role>"`, then re-run the migration.
  - _A role maps to a different Entra object id_ (the managed identity was recreated): in the `postgres` database run
    `DROP OWNED BY "<role>"` and `DROP ROLE "<role>"`, then re-run; the migration creates it again.
  - _A role is not a Microsoft Entra principal_: drop it or rename the identity, then re-run.

- **Egress refused at boot.** A service names the host it refused. `EGRESS_ALLOWED_HOSTS` is built in
  `infra/azure/src/egress.ts` (OpenAI, Blob, the Application Insights hosts, and `rag-ollama-scanner` when the content
  scanner is on); add others with `extraEgressHosts`.
- **An admin is refused admin pages** and web logs `admin check denied`: the user has groups overage and web has no
  Graph credentials. See section 3.

## 11. Cost

Estimate for `infra/azure/environments/example.json` in `eastus2`, one environment, running all month (730 hours).
Priced on 2026-12-18 from the Azure retail prices API (`https://prices.azure.com/api/retail/prices`): USD list prices,
pay-as-you-go, no discounts, no free grants applied. Re-query before budgeting; prices move.

| Resource                                                    | Basis                                                                                                           | Monthly (USD)          |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------- |
| Container Apps compute, all apps at one replica             | 10 vCPU, 20 GiB at $0.000003/s idle or $0.000024/s active per vCPU and $0.000003/GiB-s memory                   | 237 idle to 788 active |
| of which `rag-ollama-scanner` (4 vCPU / 8 GiB)              | same rates                                                                                                      | 95 idle to 315 active  |
| Postgres Flexible Server `Standard_D2ds_v5`                 | General Purpose Ddsv5, 2 vCore at $0.178/h                                                                      | 130                    |
| Postgres storage, 128 GB                                    | $0.115 per GB-month                                                                                             | 15                     |
| Postgres backup storage                                     | $0.095 per GB-month above the included amount (the included amount is not in the API)                           | 0 if within it         |
| Container Registry Premium                                  | $1.6666 per day; storage over the included amount is $0.10 per GB-month (the included amount is not in the API) | 51                     |
| Private endpoints, 6                                        | $0.01 per hour each; data processed is billed per GB in each direction (about $0.01 per GB)                     | 44 plus data           |
| Private DNS zones, 9                                        | $0.50 per zone-month; queries $0.40 per million                                                                 | 5                      |
| Log Analytics ingestion                                     | $2.76 per GB ingested, 30-day retention; depends entirely on log volume (10 GB would be $27.60)                 | not estimated          |
| Blob storage, ZRS                                           | $0.023 per GB-month hot; 100 GB would be $2.30                                                                  | volume dependent       |
| Key Vault                                                   | $0.03 per 10,000 operations                                                                                     | under 1                |
| Azure OpenAI                                                | per token, no standing charge; the `gpt-5-mini` and embedding meters are in the API under Foundry Models        | not estimated          |
| Azure Bot (F0), Application Insights, VNet                  | F0 is the free SKU; Application Insights bills as Log Analytics ingestion; the VNet has no charge               | 0                      |
| **Fixed total (above, excluding the "not estimated" rows)** |                                                                                                                 | **about 480 to 1,030** |

The retail API also lists "Environment Management Hour" at $0.10 for Container Apps. I could not tell whether it
applies to a Consumption-only workload-profiles environment, so it is excluded; if it applies it adds about $73.
Container Apps' monthly free grant is not applied.

The largest lines are the always-on scanner, the Flexible Server, Container Registry Premium and the private
endpoints. **Why the scanner keeps one minimum replica:** its image is multi-GB, and a cold start takes longer than the
120 s `CONTENT_SCAN_TIMEOUT_MS` the worker allows per scan, so a scale-from-zero scan would time out and the document
would be quarantined. To cut cost, turn the scanner off only outside strict mode (`features.contentScanner: false`),
or shrink Postgres.

## 12. Not in this deployment

Deliberately not adopted, each with its reason (D-38 and the notes in the plan):

- **Azure AI Search.** D-06 keeps vectors in Postgres.
- **Document Intelligence.** D-09 parses locally; it would also send document bytes to another service.
- **Azure AI Content Safety as the Layer 1.5 scan.** It is a hosted API, which `content-safety.ts` refuses by design.
- **Service Bus.** D-07 keeps pg-boss.
- **Cohere Rerank on Foundry.** D-29 keeps the reranker off, and strict refuses hosted rerankers.
- **Front Door, WAF, custom domains and IP restrictions on external apps.** The owner kept Container Apps public
  ingress for web, the bot and MCP.
- **A VPN or Bastion.** See section 5. (Self-hosted VNet runners were on this list; D-43 reverses that, and with
  `RAG_RUNNER` = `vnet` the `infra`, `build` and `apps` jobs run there without leases, the build on an ACR Tasks
  agent pool in the VNet (D-44), section 5. The sweep stays GitHub-hosted.)
- **Per-app identities.** Two shared identities (`core`: api, mcp, worker, migrate; `edge`: parser, web, bot, scanner)
  keep role assignments few. Split them if a compromise of one app must not reach the others' roles.

Follow-up for the operator before go-live:

- **Switch Postgres to Entra auth** ([D-41](../architecture/DECISIONS.md)). Until then every app, the edge ones
  included, connects as the password administrator; the least-privilege `rag_edge` role exists only under Entra. Set `postgres.auth: "entra"` and run
  `--phase infra` then `--phase apps`: the core identity becomes the server's Entra administrator, the migrate job
  creates the edge identity's role as a member of `rag_edge`, and `database-url` / `database-url-edge` carry no
  password. `rag_edge` can read the nine tables web and the bot use and insert or update only
  `access_group_members` and `staff_source_assignments` (the access admin's writes); it cannot touch documents, ACL
  entries or the audit log, reads only the id, kind, name and label columns of `sources` (never `config` or `cursor`,
  so a tool connecting as the edge login must name columns rather than `SELECT *`), and gets nothing on tables added
  later (`EDGE_READ_TABLES` and
  `EDGE_WRITE_TABLES` in `packages/db/src/entra-roles.ts`). A deployment whose edge role is already in `rag_app` is
  moved to `rag_edge` by the next migrate run. Once every app is healthy, set `postgres.passwordAuth: false` and run
  `--phase infra` again to turn password login off. A server created with password auth already off has no
  administrator login; the `postgres_admin_user` output is then empty, and `postgres.auth: "password"` is refused. The core apps still connect as the Entra administrator, so a
  least-privilege role for api, mcp and worker remains a go-live decision.

A first sandbox deploy ran on 2026-12-18 (eastus2, `complianceMode: "none"`, scanner, Teams bot and Graph off) and was
then deleted. It confirmed:

- The infra apply with only the `state` and `keyvault` leases open (no Blob, OpenAI or Postgres data-plane access).
- The staged apps rollout: revision readiness and migrate-job status matching, `/health` on web and MCP, apps
  reaching Flexible Server through the private endpoint with `DATABASE_SSL=require`, and the Application Insights
  loader starting in the real images.
- An end-to-end answer: a custom-source upload parsed, embedded (`text-embedding-3-large`, `Standard`), indexed and
  answered with a citation by `gpt-5.4-mini` (`DataZoneStandard`), through managed identity and private endpoints.

It also found four bugs, now fixed: `blobServices/default` was created rather than updated (Azure creates it with the
account); the worker lacked `API_TOKENS` and could not start; the smoke check gave up after one 15 s request; and on
ACR a closed lease's tag could come back, after which a lease from the same IP failed on a duplicate IP rule.

Assumptions still _to prove at a sandbox deploy_:

- `verify-full` TLS to Flexible Server through the private endpoint (fallback `no-verify`, section 10).
- Secret-volume `sub_path` mounts for the compliance files (fallback `azapi_update_resource`).
- The `allLogs` category group on a managed environment, no perpetual diff from the azapi workspace id casing, and
  `infrastructure_resource_group_name` not forcing a recreate.
- Live Azure behaviour of tag deletion by name, ACR and Cognitive Services exact-string IP rule removal,
  `az resource update` on Cognitive Services, `az ... -o tsv` returning a null `latestReadyRevisionName`, and the
  job-execution status strings the CLI matches.
- That console logs land in `AzureDiagnostics` with category `ContainerAppConsoleLogs`.
- That a security group id works in `deployerPrincipalId` or `operatorPrincipalIds`.
- RBAC propagation of the Key Vault Secrets Officer assignment created in the same apply as the vault, against the
  CLI's 180 s `keyvault` probe. If the first infra run ends in `AccessNotReadyError`, re-running `--phase infra` is
  safe (section 6).
- That leased IP rules on the state account (and the Blob account) match GitHub-hosted runners. Azure Storage
  firewall IP rules do not apply to requests from Azure services in the same region as the account, and
  GitHub-hosted runners run in Azure. If a runner shares the state account's region, its leased IP rule never matches
  and CI fails closed at the `state` probe (`AccessNotReadyError`). Test it with the first CI run. The fallbacks are a
  self-hosted runner outside Azure, or a state account in a region the runners do not use. With `RAG_RUNNER` =
  `vnet` only the `build` job (its `acr` lease reads the outputs inside a `state` lease) and the sweep still depend
  on this.
- That a cancelled or timed-out job's signal reaches the CLI through `pnpm` and `tsx`, and that the runner's grace
  period before SIGKILL is long enough to close the open leases. Anything left is closed by the hourly sweep.
- That the exporter tolerates a blocked OneSettings host (not verified).

## 13. Deploying to Azure Government

Set `cloud` in the settings file ([D-40](../architecture/DECISIONS.md)):

```json
"location": "usgovvirginia",
"cloud": { "azure": "usgovernment", "m365": "gcchigh" }
```

- `cloud.azure` becomes the Terraform `environment` (both providers and the state backend) and every app's
  `AZURE_CLOUD`; `cloud.m365` becomes `M365_CLOUD` (Graph and sign-in: `gcc` stays on commercial Graph, `gcchigh`
  and `dod` are sovereign).
- Settings refuse a Government `location` outside `usgovvirginia` and `usgovarizona`, and refuse
  `openai.deploymentType` (or the generation override) `global`: Azure Government offers `Standard`,
  `DataZoneStandard` and the provisioned types only. `text-embedding-3-large` is `DataZoneStandard` there.
- The nine private DNS zones switch to their Government names (`infra/azure/terraform/infra/network.tf`), and the Blob
  URL uses `core.usgovcloudapi.net`. The Blob token scope stays `https://storage.azure.com/.default`, which is the
  storage resource ID in every cloud.
- Under strict mode, `AZURE_OPENAI_ENDPOINT` must be a host of the configured cloud, so a Government deployment cannot
  send data to a commercial resource.
- Run `az cloud set --name AzureUSGovernment` before `az login`, and log in to the Government tenant.
- In CI the setup action reads `cloud.azure` from `AZURE_DEPLOY_SETTINGS`: the runner's managed-identity login runs
  `az cloud set` first, and `azure/login` gets `environment: AzureUSGovernment` and the OIDC audience
  `api://AzureADTokenExchangeUSGov`. Give the deploy identity's GitHub federated credential that audience.

Unverified until a Government sandbox deploy, with what to do if wrong:

- **Terraform's GitHub OIDC on GitHub-hosted runners.** The jobs set `ARM_USE_OIDC`, and the azurerm provider and
  backend request the GitHub token themselves through go-azure-sdk, which asks for `api://AzureADTokenExchange` unless
  the request URL already names an audience. In Government the setup action therefore exports `ARM_OIDC_REQUEST_URL`
  with `audience=api://AzureADTokenExchangeUSGov` appended. This relies on that SDK behaviour; if `terraform init`
  fails to sign in after a provider upgrade, check it first.

- **The Azure OpenAI private DNS zone.** Microsoft lists no `privatelink.openai.azure.us`; the endpoint uses
  `privatelink.cognitiveservices.azure.us`. If the private endpoint does not resolve, add the zone Azure reports for
  the endpoint's DNS configuration.
- **The Application Insights settings host.** It is left out of `EGRESS_ALLOWED_HOSTS` in Government. Once confirmed,
  add it through `extraEgressHosts`.
- **The Teams bot.** Refused unless acknowledged; see "Teams bot in GCC High" below.
- **Container Apps jobs and the KEDA `github-runner` scaler in Government** (needed only for the in-VNet CI runner,
  D-43, section 5). If either is missing there, keep `ci.runner: "github-hosted"` and the leases.

### Teams bot in GCC High (Task E3)

The bot has never run in GCC High. The Microsoft 365 Agents SDK's support there and the Government token service
host are unverified, so the settings, Terraform and the bot itself refuse a Government bot until you acknowledge
that and commit to the acceptance check below.

**Settings.** A Government bot needs all of:

```json
"cloud": { "azure": "usgovernment", "m365": "gcchigh" },
"features": { "teamsBot": true },
"auth": { "bot": { "authType": "ClientSecret", "govAcceptance": true, "...": "..." } }
```

- `cloud.m365` must be `gcchigh`. Teams in GCC High reaches only an Azure Government bot, and DoD is not wired: its
  token service (`apiDoD.botframework.azure.us` in Microsoft's Bot Framework docs) is not in the cloud profile. A
  commercial deployment (`cloud.azure: "public"`) refuses `gcchigh` and `dod` for the same reason.
- `authType` must be `"ClientSecret"`, so Key Vault needs `microsoft-app-password` (section 3). Agents SDK 1.10.2
  requests the managed-identity assertion for `api://AzureADTokenExchange` in every cloud, and an Entra US
  Government app registration trusts only `api://AzureADTokenExchangeUSGov`, so `FederatedCredentials` cannot sign
  in there ([D-42](../architecture/DECISIONS.md)).
- `govAcceptance: true` is the acknowledgement. It becomes the Terraform variable `bot_gov_acceptance` (the Azure Bot
  has a precondition on it) and the bot's `BOT_GOV_ACCEPTANCE=true` (the bot refuses to start without it and logs a
  warning when it starts with it). It is refused outside `usgovernment`.

**What the deploy wires.** `AZURE_CLOUD=usgovernment` gives the bot, from the cloud profile
(`packages/core/src/cloud.ts`): the authority `https://login.microsoftonline.us/<tenant>`, the Bot Framework scope
`https://api.botframework.us` for its own replies, and the token service `https://tokengcch.botframework.azure.us`
for user sign-in. Inbound requests are verified against the Government issuers (`https://api.botframework.us`,
keys from `login.botframework.azure.us`). `TOKEN_SERVICE_ENDPOINT` is not read; the bot refuses a value that
differs from the profile.

**Registrations, in the Government clouds.** Create the bot app registration in the GCC High tenant (Entra admin
center for US Government), and the Azure Bot in the Azure Government portal (`portal.azure.us`); the deploy creates
the Azure Bot. On the bot's OAuth connection, use the GCC High redirect URL
`https://tokengcch.botframework.azure.us/.auth/web/redirect` on the app registration, and log in with
`az cloud set --name AzureUSGovernment` before `az bot authsetting create` (section 3).

**Acceptance check (manual, before anyone relies on the bot).** In the GCC High tenant, with the app package
uploaded to Teams (`gov.teams.microsoft.us`):

1. Open a 1:1 chat with the bot and ask a question about a document the test user may read. The bot should sign
   the user in without a prompt (Teams SSO) and answer with citations.
2. If a sign-in card appears instead, complete it; the bot should then answer the original question.
3. Ask the same question as a second user with no access to that source. The answer must not use or cite it.
4. Check the `rag-teams-bot` logs: the startup warning names `usgovernment`/`gcchigh`; there are no 401s on
   `/api/messages`, no `AADSTS` errors and no token-service errors.

Record the date, tenant, result and the token-service host the Azure Bot's OAuth connection actually uses (the host
in the sign-in card's URL) here, under "Recorded acceptance runs". If the host is not
`tokengcch.botframework.azure.us`, correct `botFramework.tokenService` for `usgovernment` in
`packages/core/src/cloud.ts` and its test, and redeploy.

What to look at when a step fails:

| Symptom                                   | Likely cause                                                                            |
| ----------------------------------------- | --------------------------------------------------------------------------------------- |
| `/api/messages` answers 401               | Issuer or audience: the bot app id or tenant, or Teams is not sending Government tokens |
| Replies fail with `AADSTS500011`/`700016` | The app registration is in the commercial tenant, or `microsoft-app-password` is wrong  |
| Sign-in card loops or token errors        | The OAuth connection, its redirect URL, or the token service host                       |

**Recorded acceptance runs.** None yet. Until one passes, treat a Government bot as a test deployment.
