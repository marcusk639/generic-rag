---
title: generic-rag in the AI Factory — private deployment and CI/CD
status: current
last_verified: 2026-12-24
answers: How generic-rag is deployed into the AI.Factory subscription with nothing reachable from the internet, which Factory resources it uses, and how GitHub Actions deploys it without opening anything.
read_when: Planning or building the AI Factory deployment, the in-network deploy job, or the deploy workflows.
---

# generic-rag in the AI Factory: private deployment and CI/CD

**Date:** 2026-12-24 · **Status:** Draft, awaiting approval · **Base:** `main` at `61aca6d`

## 1. Intent

generic-rag runs in CGI Federal's **AI.Factory** subscription (East US 2) as a private retrieval service. The first
content source is **SharePoint**. The callers are **AI Factory agents**: Python Bot Framework bots on Azure Functions,
whose tools call generic-rag's **MCP server** over the private network (see the object-storage design,
[2026-12-12-generic-object-storage-design.md](2026-12-12-generic-object-storage-design.md) §5.5).

Owner rule (2026-12-24): **everything stays behind private endpoints.** Nothing generic-rag owns is reachable from the
internet, at any time, including while a deploy runs.

The second half of the request: **GitHub Actions deploys it automatically.** Today `azure-deploy.yml` is a manual
dispatch that briefly opens public access through just-in-time leases. That model breaks the owner rule, so CI/CD is
redesigned here.

The existing standalone Azure deployment ([D-38](../../architecture/DECISIONS.md), runbook
[AZURE-DEPLOYMENT.md](../../operations/AZURE-DEPLOYMENT.md)) stays. It is the generic product's own-network option for
other tenants (D-05). This design adds a second placement: **attach to an existing landing zone**, used for AI.Factory.

## 2. Goals, non-goals, anti-goals

**Goals**

- No public network access on any generic-rag resource, and no step in any workflow that turns it on.
- Factory bots in `vnet-aod-prod` (East US) and Foundry-injected agents in `vnet-core-az1-01` reach MCP privately.
- Embeddings and answers come from the Factory's Foundry account `cog-aif-az1-01`. generic-rag owns no AI account.
- A merge to `main` deploys with no person at the keyboard. Production deploys the same commit after an approval.
- generic-rag follows Factory conventions: East US 2 `az1` naming, the Factory tag set, default-deny outbound NSGs, the
  shared private DNS zones, and the Factory's Azure Monitor Private Link Scope.
- Rights generic-rag needs on Factory-owned resources are few, named, and granted by Factory admins.

**Non-goals**

- Reachability from the corporate or on-premises network. AI.Factory has no routed path there today
  (`Use remote gateways = No` on the hub peering). Changing that is a Factory network decision.
- The Teams channel. Azure Bot Service calls the bot from the internet, which the owner rule forbids. The Factory's own
  bots are the Teams front end.
- Moving the Railway pilot or its corpus. That is a separate decision.
- Fixing the Factory's own missing CI/CD (finding F-13) or its open Terraform state account (F-01).

**Anti-goals** (failures even if everything else works)

- Any change that sets `publicNetworkAccess` to anything but `Disabled`, or adds an IP rule, on a generic-rag resource.
- A deploy that edits a Factory-owned resource beyond the additions listed in §6.
- A long-lived credential stored in GitHub.
- A generic-rag deploy that can break another Factory workload, for example by replacing shared DNS records or the
  Factory's monitor scope.
- Code that only works in AI.Factory: the attach mode must stay a settings choice, and the standalone mode must keep
  passing its tests.

## 3. Constraints (facts this design rests on)

From the AI.Factory audit (`ai-factory-infra`, 2026-12) and Microsoft's documentation.

**Network**

- `vnet-core-az1-01` (`rg-network-az1`) is 10.201.0.0/16. 10.201.7.0 and above is unallocated. It uses Azure-provided
  DNS and has no route tables.
- It is peered with `vnet-aod-prod` (10.200.0.0/16, East US), without forwarded traffic or gateway transit. The Factory
  bots' Function Apps integrate into `snet-bot` 10.200.5.0/26. HR Assist, Agent Q and Help Desk tickets route all
  traffic through the VNet; agent-t1 and agent-t5 route only private ranges. Either way, a 10.201.x address goes over
  the peering.
- The East US NSGs on `snet-bot` have no custom rules, so Azure's default outbound rules apply, and those allow traffic
  to the peered 10.201.0.0/16 range. Bots need no Factory network change to reach generic-rag.
- Every East US 2 subnet NSG ends with `DenyUnapprovedInternet` (priority 4000, outbound). Above it are 443 allows to
  `AzureActiveDirectory`, `AzureResourceManager` and `AzureMonitor`. Pointy's subnet also allows `AzureBotService`, App
  Service, the GCC Teams ranges and the SharePoint Online ranges.
- A workload-profiles Container Apps environment behind an NSG also needs outbound 443 to `MicrosoftContainerRegistry`
  and `AzureFrontDoor.FirstParty`, traffic within its own subnet, and DNS to 168.63.129.16. It needs no registry rule
  when the registry has a private endpoint (Microsoft Learn, "NSGs for Container Apps").

**Private DNS**

- **Shared zones** live in `rg-aod-platform-prod` and are linked to both VNets: `privatelink.blob.core.windows.net`,
  `privatelink.vaultcore.azure.net`, `privatelink.openai.azure.com`, `privatelink.cognitiveservices.azure.com`,
  `privatelink.services.ai.azure.com`, and the queue, table, Cosmos and Service Bus zones.
- **Regional zones** are linked to `vnet-core-az1-01` only. `privatelink.azurecr.io` and the four Azure Monitor zones
  are in `rg-shared-az1`. The AI Gateway zone and a second, broken `privatelink.search.windows.net` (F-18) are in
  `rg-network-az1`.
- **There is no `privatelink.postgres.database.azure.com` zone** in AI.Factory.
- A VNet resolves each zone name through one linked zone. generic-rag therefore **must not create its own copies** of
  these zones, as the standalone mode does: Factory bots would resolve through the shared zones and miss generic-rag's
  records.
- Azure Monitor private link works per DNS namespace, not per resource. A second Private Link Scope in the same VNet's
  DNS would overwrite the Factory's monitor records. generic-rag joins **`ampls-aif-az1-01`** instead of creating one.

**Models**

- `cog-aif-az1-01` (`rg-shared-az1`) is an AIServices account with subdomain `aif-prod-az1-01`.
  - Local auth is disabled.
  - Its private endpoint is `pep-cogaif-account`, which gives `aif-prod-az1-01.openai.azure.com` the address
    10.201.1.26.
  - Public access is limited to the deployer IP allowlist (marked temporary in the Factory repo).
  - It already deploys `gpt-5.4-mini` at 250K TPM, shared with other workloads. Every Factory deployment is
    DataZoneStandard, so `complianceMode: strict` accepts it.
- A Factory admin will add **`text-embedding-3-large`, version 1, DataZoneStandard** for generic-rag (owner,
  2026-12-24). generic-rag's 768-dimension index depends on exactly this model.
- The guardrails initiative `aod-ai-guardrails` denies text-embedding models, but today it is assigned only to
  `rg-aod-platform-prod` and runs in Audit. It does not cover `rg-shared-az1`. If the go-live plan widens it, the
  embedding deployment needs an exemption.
- Other workloads reach this account through a role grant made in the Factory regional Terraform (`foundry.tf`). The
  AATO application's identity is the precedent.

**Registry and CI**

- `az acr import` works on a registry with public access disabled, through the trusted-services bypass. It is an
  Azure Resource Manager (ARM) call, so the caller needs no network path to the registry. generic-rag's `registry.tf`
  already sets `network_rule_bypass_option = "AzureServices"`.
- The repository moves from the personal account (`marcusk639/generic-rag`) into a CGI GitHub Enterprise Cloud
  organization **`FSG-ISIT-SIAutomation-CGIF`** on **`cgifed.ghe.com`** (owner, 2026-12-24), so the repo becomes
  `cgifed.ghe.com/FSG-ISIT-SIAutomation-CGIF/rag` (repo name `rag`, owner 2026-12-24). The Factory documentation did not name it:
  - The Factory's own code is also on a personal account (`marcusk639/federal-agent-factory`). Its CGI move guide
    calls the destination organization unconfirmed. It names `github.com/CGIFederal` only as an unverified public
    github.com organization, not one on GHE.com.
  - That guide describes CGI's GitHub as GitHub Enterprise Server, which conflicts with `cgifed.ghe.com` (Enterprise
    Cloud with data residency). Confirm which one with CGI's GitHub admins.
  - The `GitHub.Network` resource provider is registered in `sub-cgifed-core-prod`, but no network-settings resources
    existed at the 2026-12-10 audit. Someone at CGI has prepared, but not configured, private networking for
    GitHub-hosted runners in the corporate landing zone. Enterprise brings required reviewers on private-repo Environments, organization runner groups, and
    GitHub-hosted runners with Azure private networking (§4). GHE.com facts that matter here (GitHub's Enterprise Cloud
    docs, 2026-12-24):
  - **OIDC:** the issuer is `https://token.actions.cgifed.ghe.com`, not `token.actions.githubusercontent.com`. The
    audience stays `api://AzureADTokenExchange`, and the subject is `repo:FSG-ISIT-SIAutomation-CGIF/rag:environment:<env>`. Newer
    repos may get an ID-based subject, so the federated credentials are written from a real token's `sub`.
  - **Container registry:** `containers.cgifed.ghe.com` replaces `ghcr.io`. The warm-base image the Dockerfiles pull
    from `ghcr.io` today has to be republished there.
  - **Actions:** the Marketplace is unavailable, but workflows can still use github.com actions such as
    `actions/checkout`, `docker/*` and `azure/login`. GitHub looks in the enterprise first, then falls back to
    github.com. The first use retires that namespace inside the enterprise.
  - **Private networking:** available for larger runners only, in `centralus`, `eastus2` and `westus3`. It can be set
    up at organization level once the enterprise owner allows it.
- The SharePoint connector authenticates with a client secret only (MSAL client credentials, `ms-client-secret`). Sign-in
  for the api and web needs `auth-entra-client-secret`. A person sets both in Key Vault today, inside a lease.
- A Container Apps job can run inside the VNet, but it cannot run Docker, so image builds stay on GitHub-hosted runners.
- Only tenant-level admins can grant Owner on new AI.Factory resource groups. `app-pipeline-aod` is unused and has no
  federated credentials. generic-rag gets its own identities and does not reuse it.

**generic-rag today** (`infra/azure`)

- Two Terraform roots: `infra` (network, identities, Key Vault, registry, monitoring, OpenAI, Postgres, Blob, Container
  Apps environment, bot) and `apps` (Container Apps and the migrate job, applied in stages). Both run from a TypeScript
  CLI (`pnpm azure:deploy`).
- `network.tf` creates its own VNet, two subnets, and nine private DNS zones. It creates no NSGs.
- `openai.tf` creates an OpenAI account and both model deployments.
- `containerapps-env.tf` sets `internal_load_balancer_enabled = false`, so web, teams-bot and an external MCP get public
  ingress.
- The CLI wraps every data-plane step in `withAccess` leases (state, Key Vault, registry), and an hourly sweep removes
  IP rules that no lease backs.

## 4. Approaches

### Placement (decided by the owner: option 1)

1. **Attach to the Factory's East US 2 network (chosen).**
   - generic-rag's own resource groups and subnets in `vnet-core-az1-01`.
   - It owns its Postgres, Key Vault, Blob, registry and an internal Container Apps environment.
   - It uses the Factory's network, shared DNS zones, models and monitor scope.
   - Bots in East US already reach it over the existing peering.
   - Cost: Factory admins approve the address range and grant narrow rights (§6).
2. **Own VNet, peered in.** Keeps today's Terraform closer to what it is. But its duplicate DNS zones would hide its
   records from Factory bots, so it needs option 1's DNS work anyway, plus two more peerings.
3. **Move into the Factory's shared pieces** (`cae-aif-az1-01`, `craifprodaz1001`, `kv-aif-az1-01`). It needs the
   fewest new resources. But generic-rag's deploys would edit resources the Factory's Terraform manages, and a bad
   deploy could affect other Factory workloads.

### How CI reaches a fully private deployment (two variants; the Factory's security team picks)

Terraform state, Key Vault writes, the registry check and the smoke test all need the data plane. The data plane is
reachable only from inside the network. Four ways to get there were considered and two were ruled out. The design
describes the remaining two in full (§5.8–§5.11).

- **Variant J: in-network deploy job, started from GitHub-hosted runners.**
  - The deploy CLI, Terraform with its providers, and the Azure CLI are baked into a `rag-deployer` image, built per
    commit like the app images.
  - A GitHub-hosted job imports the images and starts a Container Apps job inside the network with that image. It then
    polls the execution and prints its logs. Every one of those calls goes through ARM.
  - The job reaches only ARM, Entra ID, Azure Monitor and the private endpoints, all of which the Factory's NSG pattern
    already allows. So it needs **no new internet egress and no GitHub credential in Azure.**
  - Cost: glue code to start, wait for and read an execution. Logs arrive a few minutes late. Images make an extra stop
    in GitHub's package registry.
- **Variant R: GitHub runners inside the network.**
  - Runners with Docker sit in their own subnet. Builds, Terraform and the rollout all run inside the network, and
    images go straight to the private registry without a stop in GitHub's registry or `az acr import`.
  - The normal GitHub experience: live logs, plan comments on pull requests, ordinary workflow steps, and no glue code.
  - Two ways to host the runners, both using the same workflows and identities (§5.10):
    - **R1 (preferred):** GitHub-hosted larger runners joined to the subnet through Azure private networking. GHE.com
      supports this in `eastus2`. GitHub manages the machines, and each job gets a fresh one.
    - **R2 (fallback):** a self-hosted VM scale set, if the enterprise won't enable private networking or larger
      runners. That adds a server to patch, a GitHub App key stored in Azure, and roughly $140 a month per always-on
      D4s-class instance.
    - **R3 (Container Apps):** an ephemeral runner as a Container Apps job in the ops environment. Container Apps can't
      run Docker, so images are still built on GitHub-hosted runners outside and imported, as in J. The in-network
      runner runs only Terraform, the rollout, plans and admin commands.
  - **Cost of all three:** the runners need **outbound HTTPS to GitHub**. GitHub's runner requirements say "The host
    machine must be able to make outbound HTTPS connections over port 443". GitHub offers no Private Link or private
    endpoint for GHE.com: its network page lists only public hostnames and IP ranges. So no runner inside the network
    can work with zero outbound HTTPS. What the Factory can control is where that traffic goes. The options, best
    first:
    1. **Through CGI's corporate egress firewall.** A route table on the runner subnet sends `0.0.0.0/0` to the hub's
       egress load balancer `lbi-egress-az1-01`, in front of the corporate firewalls. Those firewalls allow only the
       GHE.com hostnames. The Factory gets no direct internet path, and the traffic is logged where CGI already logs
       egress. The Factory side of the hub peering already allows forwarded traffic. The hub team adds the return
       route, the firewall rules, and an exemption from TLS decryption for GitHub's hostnames.
    2. **An NSG scoped to GitHub's published ranges:** the GHE.com US /28s, the github.com ranges and the `Storage`
       service tag. This needs no hub change, but the `Storage` tag covers every Azure storage account, and the ranges
       change without notice.
    3. **Outbound 443 to `Internet`.** This is the simplest option, and the widest.
  - In R2 and R3 the image carries everything a job needs, so the only egress is GitHub. The image is built outside the
    network and imported: Node dependencies, the Terraform providers, the Azure CLI, and the actions the workflows use.
    In R1, builds also pull base images and npm packages from public registries, so option 1 needs more allowed
    hostnames.
- **Ruled out:**
  - **Keep leases.** This breaks the owner rule.

**Which variant to build** depends on one question for the Factory's security team: will they allow one runner subnet,
with no inbound access, outbound HTTPS to GitHub only, preferably through the corporate egress firewall? If no, build
J, which needs no exception. If yes, build R:

- R1, if the GHE.com enterprise owner enables private networking and larger runners.
- Otherwise R3, which keeps everything in Container Apps.
- R2 only if neither works. Everything else in §5 is shared, so
  building can start on the shared parts before they answer. The owner chose to have the design describe both
  (2026-12-24).

## 5. Design

### 5.1 Topology

```mermaid
flowchart LR
  subgraph EUS["vnet-aod-prod (East US)"]
    BOT["Factory bots<br/>snet-bot 10.200.5.0/26"]
  end
  subgraph EUS2["vnet-core-az1-01 (East US 2)"]
    subgraph OPS["snet-rag-ops-az1-01"]
      DJ["J: caj-rag-deploy-&lt;env&gt; job<br/>R: runner VMs (own subnet)"]
    end
    subgraph APPS["snet-rag-&lt;env&gt;-aca-az1-01"]
      CAE["cae-rag-&lt;env&gt;-az1-01 (internal)<br/>mcp · api · worker · parser · scanner · web?"]
    end
    subgraph PE["snet-rag-pe-az1-01"]
      PG["Postgres"]; KV["Key Vault"]; BL["Blob"]; CR["Registry"]; ST["Terraform state"]
    end
    FOUNDRY["cog-aif-az1-01<br/>pep-cogaif-account"]
    AMPLS["ampls-aif-az1-01"]
  end
  GH["GitHub"] -- "J: ARM only (acr import, job start, poll)<br/>R: runners connect out to GitHub" --- DJ
  BOT -- "MCP over peering" --> CAE
  CAE --> PE
  CAE --> FOUNDRY
  DJ --> PE
  CAE -. "Graph + SharePoint (NSG allow)" .-> M365["Microsoft 365"]
```

### 5.2 Resource groups and naming

- **`rg-rag-ops-az1`**: the CI/CD foundation, shared by every environment.
  - The CI/CD identities (§5.11).
  - Variant J: the Container Apps environment `cae-rag-ops-az1-01` (Consumption), the deploy and plan jobs, and a Log
    Analytics workspace. Variant R: the GitHub network settings resource (R1); the runner scale set and a Key Vault for the GitHub App key (R2); or the ops environment, the runner job and that Key Vault (R3).
  - The registry `crragaz1001`. One registry for every environment, so production runs the exact image digests that
    dev ran.
  - The Terraform state account `stragtfstateaz1001`.
- **`rg-rag-<env>-az1`**: one per environment, as D-05 requires. It holds everything the `infra` and `apps` roots manage
  today, minus the VNet, the DNS zones, the OpenAI account and the registry.
- Names follow the Factory pattern `<type>-rag-<env>-az1-<nn>`. The CLI's current `<type>-rag-<name>` stays for the
  standalone mode, so the naming moves into one function chosen by placement.
- Tags: the Factory regional root's tag set (`managed_by`, `cloud = gcc-moderate` and the rest), plus
  `workload = generic-rag` and `environment = <env>`. Factory admins supply the exact set.

### 5.3 Network

Factory admins create generic-rag's subnets and NSGs in their own regional Terraform (§6). generic-rag receives the
subnet IDs and only joins them. The Factory keeps ownership of the VNet's shape, and generic-rag never needs write
rights on `vnet-core-az1-01`.

| Subnet                     | CIDR             | Delegation                   | Holds                                                                   |
| -------------------------- | ---------------- | ---------------------------- | ----------------------------------------------------------------------- |
| `snet-rag-prod-aca-az1-01` | 10.201.8.0/23    | `Microsoft.App/environments` | Production Container Apps environment                                   |
| `snet-rag-dev-aca-az1-01`  | 10.201.10.0/23   | `Microsoft.App/environments` | Dev Container Apps environment, reserved until `dev` is added (§5.15)   |
| `snet-rag-pe-az1-01`       | 10.201.12.0/26   | none                         | generic-rag's private endpoints (every environment, plus ops)           |
| `snet-rag-ops-az1-01`      | 10.201.12.64/27  | `Microsoft.App/environments` | J and R3: the ops environment (deploy and plan jobs, or the runner job) |
| `snet-rag-runner-az1-01`   | 10.201.12.96/27  | none                         | R1 and R2: the runners                                                  |
| reserved                   | to 10.201.15.255 |                              | Growth (another environment, larger subnets)                            |

The reservation is 10.201.8.0/21 in total. The address plan is my call; Factory admins can move it.

**NSGs** follow the Factory pattern (`DenyUnapprovedInternet` at 4000). The allows above it:

- **All generic-rag subnets:** traffic within the subnet, DNS to 168.63.129.16, and TCP 443 to `AzureActiveDirectory`
  and `AzureMonitor`.
- **Container Apps subnets (apps and ops):** add `MicrosoftContainerRegistry` and `AzureFrontDoor.FirstParty` for the
  platform's system images.
- **Ops subnet (J):** add `AzureResourceManager`.
- **Runner subnet (R1, R2) or ops subnet (R3):** outbound TCP 443 to GitHub, by one of the three paths in §4. With the
  corporate firewall path, the NSG allows 443 to `Internet` only because the route table sends that traffic to the
  firewall, which does the filtering. R2 also needs TCP 80 to the Ubuntu package mirrors, unless the image switches
  them to HTTPS. No inbound at all. This is the exception the Factory's security team decides on (§4).
- **Apps subnets:** add Microsoft Graph and the SharePoint Online ranges, for the SharePoint connector. The SharePoint
  ranges match Pointy's rule. The builder takes the Graph ranges from the Microsoft 365 endpoint service. Graph file
  downloads redirect to the tenant's SharePoint host, so both are needed.
- **Inbound to the apps subnets:** 443 from `snet-bot` (10.200.5.0/26), from the Foundry agent subnet `snet-aif-az1-01`
  and from the ops or runner subnet. Everything else is denied, so the MCP surface is limited to known callers.

On top of the NSG, the app-level egress allow-list (`EGRESS_ALLOWED_HOSTS`, `egress.ts`) keeps enforcing host names. It
adds `graph.microsoft.com`, the tenant's SharePoint host, and the Foundry endpoint host.

### 5.4 Private DNS

| Need                                  | Zone                                                        | Who creates it                                                  | generic-rag's right                                                                              |
| ------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Blob, Key Vault (env and ops)         | Shared zones in `rg-aod-platform-prod`                      | Exists                                                          | Write records in these two zones                                                                 |
| Registry                              | `privatelink.azurecr.io` in `rg-shared-az1`                 | Exists                                                          | Write records in this zone                                                                       |
| Postgres                              | `privatelink.postgres.database.azure.com`                   | **New**: Factory, beside the shared zones, linked to both VNets | Write records in this zone                                                                       |
| Foundry                               | openai, cognitiveservices and services.ai zones             | Exists, with records                                            | None (resolution only)                                                                           |
| App Insights and Log Analytics        | Monitor zones, through `ampls-aif-az1-01`                   | Exists                                                          | Add generic-rag's App Insights and the environment's Log Analytics workspace as scoped resources |
| The internal environment's own domain | `<env default domain>` with a `*` A record to its static IP | generic-rag (`infra` root, its own RG)                          | Link that zone to both VNets                                                                     |

The last row is how bots resolve MCP. An internal Container Apps environment gives every app the name
`<app>.<default domain>`, which nothing resolves until a private zone of that name exists. generic-rag creates the zone
in its own resource group and links it to `vnet-core-az1-01` and `vnet-aod-prod`. Linking needs the VNet "join" action
on both VNets, which is a Factory grant (§6).

### 5.5 Models

- The `infra` root stops creating an OpenAI account in attach mode. Settings name the existing account (resource ID and
  endpoint `https://aif-prod-az1-01.openai.azure.com`) and its deployment names: `text-embedding-3-large`, and
  `gpt-5.4-mini` for answers.
- The `core` identity of each environment gets **Cognitive Services OpenAI User** on `cog-aif-az1-01`. The grant is made
  in the Factory's `foundry.tf`, like AATO's, not by generic-rag.
- Startup already checks the declared embedding width. The builder adds a post-deploy check that embeds one string
  through the real deployment and asserts 768 dimensions. That closes cheat-sheet gap #17 for this deployment.
- `gpt-5.4-mini` capacity is shared. generic-rag's generation traffic counts against the same 250K TPM as other
  workloads. See §8.

### 5.6 Ingress and services

- `internal_load_balancer_enabled = true` in attach mode. "External" on an app now means reachable from the VNet and its
  peers, never from the internet.
- **mcp**: on the environment's internal ingress. This is the service the Factory bots call.
- **api**: internal ingress only within the environment, as today (`apiExternal = false`).
- **worker, parser, scanner**: no ingress change.
- **teams-bot**: not deployed. In attach mode, settings refuse `features.teamsBot = true` with a clear message: Bot
  Service needs a public endpoint.
- **web**: see §8. Nobody can reach it until the corporate network routes to AI.Factory.
- MCP callers authenticate as they do today: an Entra token for the API audience. Each Factory bot's managed identity
  maps to source scopes through `OIDC_SCOPE_MAP`.

### 5.7 Access model in the CLI

- A new setting, `access: "jit" | "in-network"`. Attach mode requires `in-network`.
- With `in-network`, `withAccess` becomes a pass-through. No lease is opened, no tag is written, and the sweep finds
  nothing to do.
- The standalone mode keeps `jit` and every existing lease test.
- The `ignore_changes` on network properties stays (harmless). A new Terraform check asserts that public network access
  is `Disabled` on every generic-rag resource in attach mode.

### 5.8 What both variants share

- **Location of the CI/CD pieces.** The registry `crragaz1001` and the Terraform state account `stragtfstateaz1001`
  live in `rg-rag-ops-az1`, with private endpoints, in both variants.
- **Azure rights come only from GitHub's OIDC token**, through environment-scoped managed identities (§5.11). The
  machine a job runs on, whether a Container Apps job or a runner VM, holds no rights over the environments.
- **The in-network step is the existing CLI.** `pnpm azure:deploy` runs inside the network with `access: in-network`.
  The migrate job, staged rollout and smoke check work unchanged, because the code runs where it can reach every
  private endpoint and the internal apps.
- **The same triggers and gates.**
  - **Now (prod only, owner 2026-12-24):** a push to `main` deploys to `prod` after the required reviewer approves.
  - **Once `dev` exists (§5.15):** a push to `main` deploys to `dev` automatically, then to `prod` after approval.
  - `workflow_dispatch` takes an environment and an optional commit.
  - Concurrency is one deploy per environment, never cancelled.
  - With `dev`, `prod` rolls out the same image digests `dev` ran.
  - Pull requests that touch `infra/azure/**` get a plan for each environment.
- **GitHub Environments** hold only variables (client ID, tenant, subscription, settings JSON).
- **The `prod` gate:** required reviewers on the `prod` Environment, with **"prevent self-review" on** (owner,
  2026-12-24), and a deployment rule that allows only `main`. With self-review prevented, the person whose push
  started a deploy can't approve it. So the Environment lists at least two reviewers, and a deploy waits until someone
  other than its author approves.
- **Plans need no secret values.** The plan identity gets Key Vault Reader (metadata only), not Secrets User. The plan
  passes the stored Postgres password's version and a placeholder value. The password is a write-only attribute, so an
  unchanged version produces no diff. The builder confirms this with a test.
- **`ci.yml`** gains the Terraform tests for attach mode, and in variant J a build of `rag-deployer` without pushing.
- **`azure-access-sweep.yml`** stays for standalone environments. AI.Factory environments are left out of
  `AZURE_ENVIRONMENTS`.

### 5.9 Variant J: the in-network deploy job

- **Image `rag-deployer`**, from a new Dockerfile under `infra/azure/`:
  - Node 22 and the `@rag/infra-azure` package with its dependencies (it runs from source through tsx).
  - Terraform 1.17.3, with the providers pinned by both lock files installed in a filesystem mirror. `init` then needs
    no internet.
  - The Azure CLI.
- **Ops resources:** the Container Apps environment `cae-rag-ops-az1-01` (Consumption) in `snet-rag-ops-az1-01`, with a
  Log Analytics workspace. Per environment there are two manual-trigger jobs, each with a 4-hour limit and no retries:
  - `caj-rag-deploy-<env>`, running as `id-rag-deploy-<env>`.
  - `caj-rag-plan-<env>`, running as `id-rag-plan-<env>`.
- **Starting an execution.** Each one is started with an image override (`rag-deployer@<digest>`), a command (`infra`,
  `apps`, `plan` or `status`), the image tag to roll out, and the settings JSON in an environment variable.
- **New CLI command `pnpm azure:remote`**, which runs on GitHub-hosted runners using ARM only:
  1. Start an execution.
  2. Poll it until it finishes.
  3. Stream its console logs, falling back to a Log Analytics query (see §8).
  4. Exit with the execution's result.
- **Workflows.**
  - **`azure-deploy.yml`:** `build` is a matrix on GitHub-hosted runners, in parallel now that no leases conflict. It
    pushes each image, including `rag-deployer`, to the repo's private packages on `containers.cgifed.ghe.com`, tagged with the commit.
  - Next, `import` logs in with OIDC and runs `az acr import` for each image from `containers.cgifed.ghe.com` into `crragaz1001`, using the
    job's `GITHUB_TOKEN`. It records each digest.
  - Then `deploy-<env>` runs `azure:remote` with `infra`, then `apps`.
  - **`azure-plan.yml`:** imports `rag-deployer` under a `pr-<number>` tag, runs `azure:remote plan` for each
    environment, and writes the plans to the job summary.
- **Who can start a job holds that job's rights.** An execution can choose its own image, so the right to start
  `caj-rag-deploy-prod` amounts to the deploy identity's Owner on `rg-rag-prod-az1`. Start rights therefore go only to
  the environment-scoped GitHub identity. For `prod`, that identity is usable only after the `prod` gate above has passed.

### 5.10 Variant R: runners in the network

**R1: GitHub-hosted larger runners with Azure private networking (preferred)**

- **One-time GitHub setup:**
  - The enterprise owner allows organizations to create network configurations, and gives larger runners a spending
    limit above zero.
  - An organization owner then creates a network configuration bound to a runner group `rag-az1`. The group is limited
    to this repository and to the deploy, plan and admin workflows.
- **One-time Azure setup** (Factory admin, who needs Subscription Contributor and Network Contributor):
  - Register the `GitHub.Network` resource provider in AI.Factory.
  - Create the `GitHub.Network/networkSettings` resource in `rg-rag-ops-az1`, pointing at `snet-rag-runner-az1-01`.
    That delegates the subnet to GitHub.
- **Runners:** a 4-vCPU Ubuntu larger runner. Each job gets a fresh one in `eastus2`, the subnet's region. The /27
  allows about 20 concurrent jobs, which is above the expected maximum plus GitHub's 30% buffer.
- **Required outbound access:**
  - GitHub's documented list for GHE.com: `*.cgifed.ghe.com`, `cgifed.ghe.com`, `github.com`, `*.githubusercontent.com`
    and `*.blob.core.windows.net` / `*.web.core.windows.net`.
  - The US GHE.com ranges, the github.com ranges, and the `Storage` tag.
  - No TLS interception.
  - The NSG in §5.3 is written from that list. Where a range isn't published, it falls back to 443 to `Internet`.

**R2: self-hosted VM scale set (fallback)**

- **Ops resources:** a VM scale set `vmss-rag-runner-az1-01` in `snet-rag-runner-az1-01`.
  - Ubuntu 24.04 LTS, D4s_v5, no public IP, with Docker, Node 22, Terraform 1.17.3 and the Azure CLI installed by
    cloud-init.
  - It runs one instance. The builder may add a second if build times call for it.
  - Plus a Key Vault `kv-rag-ops-az1-01` that holds the GitHub App's private key.
- **Registration.** A GitHub App, installed only on this repo, registers the runners into the `rag-az1` group. On boot
  and after each job, the VM's managed identity reads the App key and mints a registration token. The runner registers
  with `--ephemeral` and runs exactly one job.
- **Between jobs**, the work directory and Docker state are wiped. A weekly reimage from the scale set's model limits
  what can persist across jobs.
- **The VM's own identity** has only Key Vault Secrets User on that one secret.
- **Patching** uses automatic OS image upgrades on the scale set. Defender for Servers is on the Free tier in AI.Factory
  today.
- **Admin access** uses Run Command through ARM. There is no SSH from outside.

**R3: runner as a Container Apps job**

- **Ops resources:** the ops environment `cae-rag-ops-az1-01` in `snet-rag-ops-az1-01`, as in J. Plus an
  event-triggered job `caj-rag-runner` that runs one ephemeral runner per execution and exits.
- **Scaling and registration:** the job uses Container Apps' GitHub runner scaler (KEDA `github-runner`), which watches
  the organization's queued jobs for the `rag-az1` group. A GitHub App, installed only on this repo, provides the
  scaler's and the runner's credentials. Its key is in `kv-rag-ops-az1-01`, read through the job's managed identity
  as a Key Vault secret reference.
- **The runner image** `rag-runner` contains everything a job needs: the runner, Node 22 and the pinned dependencies,
  Terraform with its providers in a plugin cache, the Azure CLI, and the actions the workflows use, vendored. It is
  built on a GitHub-hosted runner and imported into `crragaz1001`, like the app images.
- **Workflows:** `build` stays on GitHub-hosted runners (Docker build, push to `containers.cgifed.ghe.com`, then
  `az acr import`). `deploy-<env>`, `azure-plan.yml` and `azure-admin.yml` run on `{ group: rag-az1 }` and call
  `pnpm azure:deploy` directly, with live logs.
- **Verify early:**
  - The scaler accepts GHE.com's API URL (`api.cgifed.ghe.com`).
  - The path the scaler's own polling takes. It runs in the Container Apps platform, so it may not use the
    environment's subnet route.
  - A job runs end to end with only the GitHub egress path open.

**All three**

- Jobs get their Azure rights only from OIDC, as in §5.8.
- **Workflows** (`runs-on: { group: rag-az1 }`):
  - **`azure-deploy.yml`:** `build` runs `docker build` and pushes straight to `crragaz1001` through its private
    endpoint, as `id-rag-gh-<env>` with AcrPush. Then `deploy-<env>` runs `pnpm azure:deploy --phase infra` and
    `--phase apps` directly.
  - **`azure-plan.yml`:** runs `pnpm azure:deploy --plan` as `id-rag-gh-plan` and posts the plan to the pull request.
- **Exposure.** The runners sit in an organization runner group limited to this repository and to the deploy, plan and
  admin workflows on `main`. A workflow that does reach them gets the network position and internet egress, but no Azure
  rights, because those come only through environment-scoped OIDC. Pull requests come only from branches in this
  private repo.

### 5.11 Identities and roles

All identities are user-assigned managed identities in `rg-rag-ops-az1`. GitHub logs in to them through federated
credentials, which managed identities support, so creating them needs no Entra app-registration rights. Each federated
credential uses issuer `https://token.actions.cgifed.ghe.com` and audience `api://AzureADTokenExchange`.

| Identity                  | Variant | Used by                 | Federated subject (GitHub)                              | Roles                                                                                                                                                                                                  |
| ------------------------- | ------- | ----------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id-rag-gh-<env>`         | J and R | Deploy jobs for `<env>` | `repo:FSG-ISIT-SIAutomation-CGIF/rag:environment:<env>` | J: import into `crragaz1001`; start and read `caj-rag-deploy-<env>` executions (custom role); Log Analytics Reader on the ops workspace. R: everything `id-rag-deploy-<env>` holds below, plus AcrPush |
| `id-rag-gh-plan`          | J and R | PR plan jobs            | `repo:FSG-ISIT-SIAutomation-CGIF/rag:pull_request`      | J: import `pr-*` tags; start and read `caj-rag-plan-*` executions; Log Analytics Reader. R: everything `id-rag-plan-<env>` holds below, for each environment                                           |
| `id-rag-deploy-<env>`     | J       | `caj-rag-deploy-<env>`  | none                                                    | Owner on `rg-rag-<env>-az1`; Blob Data Contributor on its own state container `tfstate-<env>`; AcrPull on `crragaz1001`; the Factory grants in §6                                                      |
| `id-rag-plan-<env>`       | J       | `caj-rag-plan-<env>`    | none                                                    | Reader on `rg-rag-<env>-az1`; Blob Data Reader on `tfstate-<env>` (plans run with `-lock=false`); Key Vault Reader on the environment vault                                                            |
| `id-rag-runner`           | R       | The runner VMs          | none                                                    | Key Vault Secrets User on the GitHub App key secret only                                                                                                                                               |
| `core`, `edge` (existing) | both    | The apps                | none                                                    | As today, minus OpenAI rights; plus OpenAI User on `cog-aif-az1-01` (Factory grant)                                                                                                                    |

In variant R, the environment identity holds Owner directly, so an environment's rights exist only inside a job that
passed that GitHub Environment's protection rules. In variant J, the identity holds only the right to start the job, and
the job's own identity holds Owner. Either way, only an approved job can use the rights.

### 5.12 Bootstrap (one time, by a Factory admin)

- A new command, `pnpm azure:bootstrap --settings <ops settings file>`. It is idempotent and uses only ARM, so a Factory
  admin can run it from a workstation without opening anything.
- **What it creates in both variants:**
  - `rg-rag-ops-az1` and `rg-rag-<env>-az1`.
  - The state account and the registry, with public access disabled, private endpoints in `snet-rag-pe-az1-01`, and
    records in the zones from §5.4.
  - One state container per environment, `tfstate-<env>`, created through ARM. Each applier's blob rights cover its
    own container only, so one environment's deploy cannot rewrite another's state.
  - The identities, their federated credentials and their roles.
- **Variant J also creates** the ops Container Apps environment, its Log Analytics workspace, and the jobs. The jobs
  start with a placeholder image from MCR; the first workflow run imports `rag-deployer` and starts them with it.
- **Variant R also creates:**
  - For R1: the `GitHub.Network/networkSettings` resource, from the organization's database ID.
  - For R3: the ops environment, the runner job, the ops Key Vault and the runner identity, plus the same GitHub App
    key step as R2.
  - For R2: the scale set, the ops Key Vault and the runner identity. The admin creates the GitHub App and stores its
    private key in the vault, a step the runbook covers. It is the one manual credential in the design.
- After bootstrap, every change to `rg-rag-<env>-az1` goes through the workflows. Changes to the ops resources rerun
  bootstrap, which stays outside CI on purpose: its identity needs rights to create identities and grant roles.
- Bootstrap is code in `@rag/infra-azure`, with unit tests against a mocked `az` like the rest of the CLI. It is not a
  third Terraform root, because that root's state would have nowhere private to live before the state account exists.

### 5.13 Operator secrets without network access

- Operator secrets are the Entra client secrets and, under strict mode, the compliance records.
- A person sets them with a new command, `pnpm azure:secret set <name>`. It reads the value from the terminal without
  echoing it, and writes it through ARM (`PUT .../vaults/<vault>/secrets/<name>`).
- ARM writes Key Vault secrets without a network path to the vault, so this works with public access disabled. It needs
  the Key Vault Contributor-level action `Microsoft.KeyVault/vaults/secrets/write`, granted to the operators listed in
  settings.
- The value never passes through a job's environment variables or GitHub.
- Reading a secret back stays a data-plane action, so it is possible only from inside the network.

### 5.14 Settings changes

`DeploySettingsSchema` gains a `placement` discriminator. `"standalone"` (the default) keeps today's shape. `"attach"`
adds the following and makes the listed changes:

- `network.appsSubnetId`, `network.peSubnetId`, and the VNet IDs to link the environment's zone to.
- `privateDns`: zone resource IDs keyed like `network.tf`'s locals (`blob`, `vault`, `postgres`, `registry`).
- `openai.existing`: `accountId`, `endpoint`, `embeddingDeployment` and `generationDeployment`. These replace the
  capacity and model fields.
- `monitor.privateLinkScopeId`.
- `registry`: the shared ops registry's ID and login server. The environment root creates no registry.
- `tags`.
- `access` is forced to `in-network`, and `features.teamsBot` is refused.
- The `network.addressSpace` /16 rule applies only to standalone.

The settings tests cover both placements and each refusal.

### 5.15 Adding `dev` later

Only `prod` is built now (owner, 2026-12-24). The design keeps `dev` a settings-and-bootstrap change, not a code change:

- The subnet `snet-rag-dev-aca-az1-01` (10.201.10.0/23) is reserved and created when `dev` is added. Its private
  endpoints share `snet-rag-pe-az1-01`.
- Adding `dev` takes four steps:
  1. A second settings file (`name: dev`).
  2. A bootstrap rerun, which creates `rg-rag-dev-az1`, the `dev` identities and their federated credentials.
  3. The Factory grants in §6 repeated for `dev`'s identities.
  4. A GitHub Environment `dev` with no reviewer.
- The deploy workflow reads which environments exist from a repository variable (`AZURE_ENVIRONMENTS`). Once `dev` is
  listed, a push to `main` deploys to `dev` first, and `prod` waits for `dev` to succeed. The builder writes the workflow
  for that ordering from the start and tests both shapes.
- `dev` costs roughly as much fixed spend as `prod` (§8).

### 5.16 Encryption with the Factory key

Owner decision (2026-12-24): generic-rag uses the Factory's East US 2 key `cmk-aif-az1-01-software` in `kv-aif-az1-01`.

- **Encrypted with it:**
  - The Postgres Flexible Server.
  - The Blob account (originals).
  - The registry `crragaz1001`.
  - The Terraform state account `stragtfstateaz1001`.
- **Identity:** each of those resources uses one encryption identity, `id-rag-cmk-<env>`, with one more in the ops
  group for the registry and the state account. It holds Key Vault Crypto Service Encryption User on that key only,
  which is a Factory grant (§6).
- **Set at creation:** Postgres and registry encryption can only be chosen when the resource is created. The registry's
  can never be removed. Bootstrap and the `infra` root therefore set it from the first apply.
- **Geo-redundant Postgres backup with a customer key** needs a second key in the paired region. `prod` keeps
  `postgres.geoRedundantBackup: false` unless the Factory provides one.
- **Not covered:**
  - Key Vault, the Container Apps environment and Log Analytics keep platform-managed keys. Log Analytics would need a
    dedicated cluster.
  - The Factory's own Log Analytics and Event Hubs use Microsoft-managed keys today too.
- **Verify early:** `kv-aif-az1-01` must allow the trusted-services bypass for these services to reach the key.

### 5.17 Admin tasks before corporate routing

An admin has to create the SharePoint source, set the label policy and grant scopes before ingest starts. The API and
web app can't be reached from the corporate network yet. The owner's answer was that SharePoint sources need API access
enabled. That covers the Graph permission (§6) but not this, so this section is my call:

- A new workflow, `azure-admin.yml`, uses `workflow_dispatch` in the `prod` Environment, behind the same reviewer.
- It runs `pnpm azure:admin <command>` inside the network: on the in-network runner, or as a command of the deploy
  job.
- The commands call the existing admin API over the internal ingress, as the deploy identity, using an admin-capable
  Entra token: create or update a source, set the label policy, grant scopes, and list them.
- Inputs are a small JSON document checked into `infra/azure/admin/` (for example the SharePoint `siteId`, `driveId`
  and exclusions). So every admin change is reviewed in a pull request and replayable.
- Once the corporate network routes to AI.Factory, the web app's admin pages work too, and this workflow stays as the
  audited path.

## 6. Factory-side changes

These are changes in the Factory's own Terraform (`AoD.Factory/regions/eastus2/terraform` and the platform root), made
by Factory admins. The Factory has no CI (F-13), so each lands as a reviewed manual apply.

1. **Embedding deployment** on `cog-aif-az1-01`: `text-embedding-3-large`, version 1, DataZoneStandard. Capacity is set
   by the expected corpus size (§8). Exempt it if `aod-ai-guardrails` is widened.
2. **OpenAI User** on `cog-aif-az1-01` for each environment's `core` identity, in `foundry.tf`.
3. **Subnets and NSGs** from §5.3 in `vnet-core-az1-01`.
4. **The Postgres private DNS zone**, linked to both VNets.
5. **Grants to `id-rag-deploy-<env>` and the bootstrap principal:**
   - Join on the generic-rag subnets.
   - Record writes on the blob, vault, registry and Postgres zones (a Private DNS Zone Contributor role on each zone).
   - The VNet join action on both VNets (for the environment zone's links).
   - The right to add a scoped resource to `ampls-aif-az1-01`.
6. **Entra (tenant admin):** the app registrations the runbook already lists (web sign-in, API audience, Graph
   connector) and admin consent for the connector's Graph permission. The tenant allows client secrets, and the SharePoint content is in
   the same tenant (owner, 2026-12-24). The permission is `Sites.Selected`, with a read grant on each SharePoint site
   that is a source. That is my call, and it matches the owner's "enable API access for the SharePoint sources".
   `Sites.Read.All` would be broader than needed. Bot Service is not used.
7. **Encryption:** Key Vault Crypto Service Encryption User on `cmk-aif-az1-01-software` for the generic-rag encryption
   identities, and the trusted-services bypass on `kv-aif-az1-01` if it is not already on.
8. **The Factory bots' own code:** each bot's tools fetch a token for generic-rag's API audience and call MCP at the
   internal environment's address. Each bot identity is then mapped to its sources in `OIDC_SCOPE_MAP`.
9. **GitHub (CGI enterprise and organization owners):**
   - Move the repo to the organization on `cgifed.ghe.com`.
   - Allow GitHub-hosted runners with private networking for the organization (variant R1), and give larger runners a
     spending limit above zero.
   - Create the `prod` Environment with at least two reviewers and "prevent self-review" on.
10. **CGI hub network team (variant R, egress option 1):**
    - Accept forwarded traffic from the AI.Factory peering.
    - Add a return route to the runner subnet.
    - Allow the GHE.com hostnames on the egress firewalls, exempt from TLS decryption.
    - The Factory side then adds the route table to `lbi-egress-az1-01` on the runner subnet.
11. **Resource groups and Owner:** create `rg-rag-ops-az1` and `rg-rag-<env>-az1` and give the bootstrap principal Owner
    on them. Then run bootstrap.

## 7. Left to the builder

- File layout inside `infra/azure/src` and `terraform/`, and whether attach mode is a separate set of `.tf` files or
  counts inside the existing ones.
- The custom role definitions (start/read job executions; import images), within the least privilege above.
- How `azure:remote` streams logs, within §8's assumption.
- How the Graph ranges are kept current: a pinned list with a test, or refreshed at bootstrap.
- The deployer image's base and size.
- Whether the post-deploy embedding check is a smoke-check step or a separate command.

## 8. Open questions and assumptions

**Decided by the owner (2026-12-24)**

- **Repo home:** a CGI GitHub Enterprise Cloud organization on `cgifed.ghe.com`. The `prod` gate is a required
  reviewer, with "prevent self-review" on (§5.8).
- **Tenant and Entra:** the SharePoint content is in the same tenant as AI.Factory, and client secrets are allowed. The
  owner, or an admin with the rights, creates the app registrations and enables API access for the SharePoint sources.
- **Environments:** `prod` only for now. `dev` is planned (§5.15).
- **Compliance mode:** `none`. The content scanner stays an optional feature.
- **Deploy logs:** reading them through the ops Log Analytics workspace's Entra-authenticated query endpoint is
  acceptable.
- **Encryption:** use the Factory key (§5.16).

**Still open**

- **The CI variant.** It depends on two decisions (§4):
  - The Factory security team's runner egress decision, preferably GitHub-only egress through the corporate firewall.
  - Whether the GHE.com enterprise owner enables private networking for larger runners (R1).
- **The second `prod` reviewer.** "Prevent self-review" needs someone besides the author of each deploy who can
  approve it. Until a second reviewer is named, no `prod` deploy can be approved.
- **Whether CGI's GitHub is in fact GHE.com** rather than GitHub Enterprise Server, as the Factory's move guide says
  (§3).

**Assumptions to verify early in the build**

- A private zone named after the environment's default domain, linked to `vnet-aod-prod`, resolves MCP for bots in
  `snet-bot`, and the peering carries the traffic.
- Microsoft Graph and SharePoint downloads work through the NSG allows on the apps subnets.
- The GHE.com OIDC subject format, read from a real token before the federated credentials are created. Entra matches
  the subject exactly, including the case of `FSG-ISIT-SIAutomation-CGIF`.
- `az acr import` from `containers.cgifed.ghe.com` into `crragaz1001` with the workflow's `GITHUB_TOKEN` (variant J).
- Required reviewers work on the private repo's `prod` Environment on GHE.com. Enterprise Cloud supports them, but the
  GHE.com pages don't say so explicitly.
- R3: the Container Apps GitHub runner scaler works against GHE.com, and its polling works with only the GitHub egress
  path open (§5.10).
- The github.com actions the workflows use (`actions/checkout`, `docker/*`, `azure/login`) resolve on GHE.com.
- ARM writes of Key Vault secrets (§5.13) succeed against a vault with public access disabled.
- A Terraform plan with a placeholder Postgres password and an unchanged password version shows no diff (§5.8).
- Embedding capacity: the corpus size and re-embed plans determine the TPM to request. Generation shares 250K TPM of
  `gpt-5.4-mini` with other workloads.
