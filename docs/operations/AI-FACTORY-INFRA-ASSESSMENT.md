---
title: generic-rag's Azure Terraform measured against the AI Factory
status: current
last_verified: 2026-12-24
answers: Whether the repo's current Azure Terraform and deploy flow fit the AI.Factory subscription, where they conflict, how serious each conflict is, and which planned work closes it.
read_when: Deciding whether generic-rag can be placed in AI.Factory, reviewing the AI Factory deployment design, or prioritizing the attach-mode work.
---

# generic-rag's Azure Terraform measured against the AI Factory

**Date:** 2026-12-24 · **Code assessed:** `infra/azure` and `.github/workflows` at `61aca6d`, identical to
`origin/main` (`git diff --quiet origin/main HEAD -- infra/azure .github/workflows`) · **Factory facts as of:** the
read-only audit generated 2026-12-10 (`~/dev/ai-factory-infra/README.md`)

**Contents:** [1. Summary](#1-summary) · [2. Scope and sources](#2-scope-and-sources) ·
[3. What the AI Factory expects](#3-what-the-ai-factory-expects-of-a-workload) ·
[4. Comparison](#4-requirement-by-requirement-comparison) ·
[5. What applying it today would produce](#5-what-applying-it-today-would-produce) ·
[6. Factory findings](#6-factory-findings-that-affect-generic-rag) ·
[7. Planned work](#7-how-planned-work-closes-the-gaps) · [8. Open decisions](#8-decisions-this-assessment-depends-on)

## 1. Summary

**The current Terraform cannot be deployed into AI.Factory as it is.** It builds a self-contained landing zone: its own
VNet, its own private DNS zones, its own Azure OpenAI account and its own monitoring scope, with public ingress for the
web app, the MCP server and the Teams bot. The AI Factory expects the opposite. Workloads join its networks, its shared
DNS zones, its Foundry models and its monitor scope, and the regional stack denies outbound internet by default.

The data services themselves are a good fit. Every one has public access disabled and a private endpoint, apps use
managed identities, models are DataZoneStandard and the region is East US 2. In several places the repo is ahead of
the Factory: its Terraform state is private, its deployer signs in through OIDC instead of a stored secret, and it has
CI/CD.

| Area                                                           | Verdict       | In one line                                                                                  |
| -------------------------------------------------------------- | ------------- | -------------------------------------------------------------------------------------------- |
| [Placement and ownership](#41-placement-and-ownership)         | **Conflicts** | Builds a network, DNS, AI account and monitor scope that the Factory already provides        |
| [Network and reachability](#42-network-and-reachability)       | **Blocker**   | Its own unpeered 10.40.0.0/16 VNet: Factory agents cannot reach MCP privately                |
| [Outbound (egress) control](#43-outbound-egress-control)       | **Missing**   | No NSGs. The Factory's East US 2 subnets deny the internet by default                        |
| [Private DNS](#44-private-dns)                                 | **Blocker**   | Creates nine zones; eight duplicate Factory zones, and the Factory has no Postgres zone      |
| [Inbound exposure](#45-inbound-exposure)                       | **Conflicts** | External environment: web, MCP and the Teams bot are on the internet                         |
| [Data services](#46-data-services)                             | **Meets**     | Public access off and a private endpoint on each (Postgres auth is counted under Identity)   |
| [AI models](#47-ai-models)                                     | **Conflicts** | Its own OpenAI account, with an embedding model the Factory's guardrails deny                |
| [Identity and authentication](#48-identity-and-authentication) | **Partial**   | Managed identities and OIDC, but Postgres still uses password authentication                 |
| [Encryption](#49-encryption)                                   | **Missing**   | Platform-managed keys everywhere. The Factory encrypts its East US 2 stores with its own key |
| [Monitoring and SIEM](#410-monitoring-and-siem)                | **Partial**   | Its own workspace and monitor scope, public log ingestion, no SIEM export                    |
| [Naming, tags and governance](#411-naming-tags-and-governance) | **Missing**   | No Factory naming, no tags                                                                   |
| [CI/CD and Terraform state](#412-cicd-and-terraform-state)     | **Partial**   | Ahead of the Factory, but each deploy briefly opens public access                            |

Verdicts: **Blocker** means the Factory use case cannot work until it changes. **Conflicts** means it works but breaks a
Factory principle, go-live target or the owner rule. **Missing** means the Factory expects something the repo doesn't
do. **Partial** means some of it is met. **Meets** means no change is needed.

**Bottom line.** Applied as it is, the code would run as a standalone service but not as a private service for Factory
agents, which is the reason to place it there. The two blockers, network and DNS, must change before agents can call
generic-rag privately.

**What to do next.** Don't deploy the standalone mode into AI.Factory. Finish the attach mode in the AI Factory
deployment design
([2026-12-24-ai-factory-deployment-design.md](../superpowers/specs/2026-12-24-ai-factory-deployment-design.md)), which
already covers most gaps (§7). Get the Factory's answers on the six open decisions in §8 first, because two of them
(address range and customer-managed keys) can't be changed after the first apply. The two gaps no plan covers yet are
Postgres password authentication and SIEM export.

### Terms used in this document

| Term                    | Meaning                                                                                                                       |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **AI.Factory**          | The Azure subscription that hosts CGI Federal's shared AI platform ("the Factory")                                            |
| **Foundry**             | Azure AI Foundry, the Factory's model hosting accounts (`cog-aif-az1-01` in East US 2)                                        |
| **AMPLS**               | Azure Monitor Private Link Scope: the resource that lets a VNet send logs and metrics to Azure Monitor privately              |
| **Pointy**              | The first workload on the Factory's East US 2 stack, a Teams agent                                                            |
| **Standalone / attach** | generic-rag's two placements: standalone builds its own network and services (today's code); attach joins the Factory's (§7)  |
| **Owner rule**          | The generic-rag owner's rule that nothing generic-rag owns is reachable from the internet, at any time (from the design spec) |
| **R1–R13**              | The Factory requirements this document compares against, listed in §3                                                         |
| **F-01–F-18**           | Findings in the Factory audit's findings chapter (`10-findings.md`); the relevant ones are in §6                              |
| **[04 §8]**             | A Factory chapter and section: `04-networking.md`, section 8                                                                  |

## 2. Scope and sources

**Compared:**

- **generic-rag:** the two Terraform roots (`infra/azure/terraform/infra`, `infra/azure/terraform/apps`), the private
  endpoint module, the deploy CLI's settings schema, app specs, egress list and access leases (`infra/azure/src`), the
  workflows `azure-deploy.yml` and `azure-access-sweep.yml`, and the runbook
  [AZURE-DEPLOYMENT.md](AZURE-DEPLOYMENT.md).
- **AI Factory:** the documentation set in `~/dev/ai-factory-infra/ai-factory-infrastructure/` (README, chapters 01–10,
  appendices A and B). Its raw audit pages in `~/dev/ai-factory-infra/resources/` were used only to check single facts.
  Chapter references below look like **[04 §8]**, meaning `04-networking.md` section 8.

**"Resulting deployment"** means what applying this code would create. No live Azure environment was inspected.

**What counts as a Factory requirement.** The Factory documents describe its own estate. They don't publish a
workload contract. The requirements in §3 are therefore taken from four kinds of statement, and each one is labelled:

| Label          | Meaning                                                                  | Example                                |
| -------------- | ------------------------------------------------------------------------ | -------------------------------------- |
| **Principle**  | Stated as something every Factory stack follows                          | Entra-only authentication [README §3]  |
| **Go-live**    | A setting the Factory marks TEMPORARY and plans to remove before go-live | The public deployer allowlist [07 §10] |
| **Convention** | What the regional East US 2 stack does everywhere                        | Default-deny outbound NSGs [04 §8]     |
| **Topology**   | A consequence of how the Factory's network and DNS are built             | One linked zone per DNS name [04 §7]   |

The owner rule (see Terms) comes from the design spec, not from the Factory documents. Verdicts say so where it decides
them.

**Out of scope:** application code, other than where it decides network behavior (ingress and egress); the Factory's
East US platform, except where its bots are callers; and a review of the in-progress branch in §7.

## 3. What the AI Factory expects of a workload

These are the requirements the comparison in §4 uses. The AI Factory in brief: one subscription, **AI.Factory**, with
an older East US stack (`rg-aod-platform-prod`, `vnet-aod-prod` 10.200.0.0/16, where most Teams bots run) and a newer,
stricter East US 2 stack (`*-aif-az1-*`, `vnet-core-az1-01` 10.201.0.0/16) [README §3]. generic-rag would sit in East US 2
and be called by bots in East US.

| #   | Requirement                                                                                                                                                                | Kind       | Source                |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------------- |
| R1  | Authenticate with Entra only and managed identities; keep local (key) auth off                                                                                             | Principle  | README §3, 03 §9      |
| R2  | Put a private endpoint on every data service                                                                                                                               | Principle  | README §3             |
| R3  | Remove public access from data services: private endpoints only                                                                                                            | Go-live    | 07 §10, 04 §9         |
| R4  | Use DataZoneStandard model deployments only                                                                                                                                | Principle  | README §3, 06 §6      |
| R5  | Encrypt stores with customer-managed keys. East US 2 uses `cmk-aif-az1-01-software` in `kv-aif-az1-01`                                                                     | Principle  | README §3, 07 §7      |
| R6  | Send logs to Log Analytics, and security-relevant logs to the SIEM through Event Hubs and Cribl                                                                            | Principle  | README §3, 07 §5      |
| R7  | Deny outbound internet by default (`DenyUnapprovedInternet`, priority 4000) and allow only named service tags above it                                                     | Convention | 04 §8                 |
| R8  | Name resources `<type>-<workload>-az1-<nn>` and tag them `environment`, `workload`, `managed_by`, `team`, `cloud=gcc-moderate`                                             | Convention | 01 §5, 03 §9          |
| R9  | Keep monitoring private through the Factory's Azure Monitor Private Link Scope `ampls-aif-az1-01`                                                                          | Convention | 03 §5, 04 §6          |
| R10 | Run models in the Factory's Foundry accounts, with each deployment declared in Terraform. Text-embedding models are denied by the `aod-ai-guardrails` initiative           | Principle  | 06 §3, 06 §6, 10 F-05 |
| R11 | Reach a service in `vnet-core-az1-01` privately from East US bots over the existing peering. Peering is not transitive, and there is no routed path to on-premises         | Topology   | 04 §5                 |
| R12 | Resolve private endpoints through the shared zones in `rg-aod-platform-prod` (or the regional zones in `rg-shared-az1`). A VNet resolves each name through one linked zone | Topology   | 04 §7                 |
| R13 | Deploy from a reviewed commit, with a federated identity scoped to the Factory, and keep state private                                                                     | Go-live    | 10 F-01, F-02, F-13   |

R13 is written as a requirement because the Factory's own findings name these as the fixes it needs. The Factory does
not meet R13 itself today.

## 4. Requirement-by-requirement comparison

Each subsection gives the verdict, then what the Factory expects, what the repo does, and what follows.

### 4.1 Placement and ownership

**Verdict: Conflicts.**

- **Factory:** a workload joins shared pieces (network, DNS zones, Foundry, monitor scope) and owns only what is its own
  (R9–R12). Factory admins own the VNet and its subnets [03 §4].
- **Repo:** the `infra` root takes one existing resource group (`resource_group_name`, "never created here") and creates
  everything inside it, including the VNet (`network.tf`), nine DNS zones, an OpenAI account (`openai.tf`) and, when App Insights
  is on, an AMPLS (`monitoring.tf`). There is no input for an existing subnet, zone, AI account or monitor scope.
- **What follows:** placing it in AI.Factory duplicates four Factory services. Each duplicate causes a separate conflict
  below (§4.2, §4.4, §4.7, §4.10).

### 4.2 Network and reachability

**Verdict: Blocker.**

- **Factory:** bots in `snet-bot` (10.200.5.0/26, East US) reach `vnet-core-az1-01` over the peering, and Foundry agents
  run injected into `snet-aif-az1-01` (R11). 10.201.7.0 and above is unallocated in `vnet-core-az1-01` [04 §4].
- **Repo:** `network.tf` creates `vnet-rag-<name>` with the default `10.40.0.0/16` (`settings.ts`), `snet-aca` (10.40.0.0/23,
  delegated to Container Apps) and `snet-pe` (10.40.2.0/24). It creates no peering. The settings schema accepts only a
  /16 (`network.addressSpace`).
- **What follows:** the new VNet is an island. No Factory caller has a private path to it. Joining it would take new
  peerings to both Factory VNets, which are Factory network changes, and the DNS problem in §4.4 would still remain.
  A /16 is also far more space than generic-rag needs from a shared address plan.

### 4.3 Outbound (egress) control

**Verdict: Missing.**

- **Factory:** every East US 2 subnet NSG ends with `DenyUnapprovedInternet` at priority 4000, with 443 allowed above it
  only to `AzureActiveDirectory`, `AzureResourceManager` and `AzureMonitor`. The subnet of Pointy (the first East US 2
  workload, a Teams agent) adds Bot Service, the GCC
  Teams ranges and the SharePoint Online ranges (R7).
- **Repo:** no NSG and no route table on either subnet. Egress is limited only inside the apps, by the
  `EGRESS_ALLOWED_HOSTS` list that `egress.ts` builds: the OpenAI host, the Blob host, App Insights hosts when enabled,
  the scanner, and `extraEgressHosts` from settings. Graph and SharePoint hosts are not added automatically.
- **What follows:** a Factory placement needs NSGs written for generic-rag: the Factory baseline, the platform tags a
  Container Apps environment needs, and Graph plus SharePoint for the connector. The design spec lists them (§5.3). The
  app-level list stays as a second layer.

### 4.4 Private DNS

**Verdict: Blocker.**

- **Factory:** the shared `privatelink.*` zones for Blob, Key Vault, OpenAI and the rest live in `rg-aod-platform-prod`
  and are linked to both VNets. The registry and Azure Monitor zones live in `rg-shared-az1`. AI.Factory has **no**
  `privatelink.postgres.database.azure.com` zone. The only one in the tenant is in the corporate hub subscription,
  linked to the hub VNet (R12; checked in `resources/dns.md`).
- **Repo:** `network.tf` creates nine zones in its own resource group (`openai`, `blob`, `vault`, `postgres`,
  `registry` and four Azure Monitor zones) and links them only to its own VNet. Every private endpoint registers its
  record there.
- **What follows:** Azure won't link a VNet to two zones with the same name. It rejects the link with "A virtual network
  cannot be linked to multiple zones with overlapping namespaces"
  ([Microsoft Q&A](https://learn.microsoft.com/answers/a/12740232); see also
  [Private Endpoint DNS integration](https://learn.microsoft.com/azure/private-link/private-endpoint-dns-integration)).
  So the eight overlapping zones can never be linked to the Factory VNets, and without the link Factory callers can't
  resolve generic-rag's endpoints. generic-rag has to write those records into the Factory's zones. The Postgres zone
  has no Factory twin, so it could technically be linked, but any later Factory workload with Postgres would then
  depend on a zone generic-rag owns. The design spec asks the Factory to create and own it instead (§6).

### 4.5 Inbound exposure

**Verdict: Conflicts** with the owner rule and the Factory's go-live target.

- **Factory:** data services move to private endpoints only at go-live (R3). Bot Function Apps are public "by necessity",
  because Bot Service calls them from the internet [04 §9].
- **Repo:** `containerapps-env.tf` sets `internal_load_balancer_enabled = false`. With an external environment, an app
  with external ingress is reachable from the internet. The defaults make three apps external (table below).
- **What follows:** the MCP server, which is the surface Factory agents call, is public by default. The Teams bot
  follows the same public pattern as the Factory's own bots, so it fits the Factory but breaks the owner rule. An
  internal environment fixes the first two. The bot has to be dropped in AI.Factory, as the design spec decides (§5.6).

| App             | Ingress by default | Setting                        |
| --------------- | ------------------ | ------------------------------ |
| `rag-web`       | **External**       | Always (`edge.ts`)             |
| `rag-mcp`       | **External**       | `mcpExternal`, default `true`  |
| `rag-teams-bot` | **External**       | When `features.teamsBot` is on |
| `rag-api`       | Internal           | `apiExternal`, default `false` |
| parser, scanner | Internal           | Fixed                          |
| worker          | None               | Fixed                          |

### 4.6 Data services

**Verdict: Meets** R2 (private endpoints). It meets R1 (no key auth) everywhere except Postgres password
authentication, which is counted in §4.8. Public access is off except during deploys (§4.12).

| Resource           | Public access | Private endpoint | Local or key auth                                        |
| ------------------ | ------------- | ---------------- | -------------------------------------------------------- |
| Key Vault          | Disabled      | Yes              | RBAC authorization, purge protection, 90-day soft delete |
| Registry           | Disabled      | Yes              | Admin user off                                           |
| OpenAI account     | Disabled      | Yes              | `local_auth_enabled = false`                             |
| Postgres           | Disabled      | Yes              | **Password auth on** (see §4.8)                          |
| Blob (`originals`) | Disabled      | Yes              | Shared key off; versioning and 30-day soft delete        |

This is stricter than the Factory today. Most Factory data services still keep a public allowlist for deployers, which
the Factory marks TEMPORARY [04 §9, 07 §10]. Each of these resources also sets `ignore_changes` on its network
properties, so a lease can open it without Terraform reverting the change (§4.12).

### 4.7 AI models

**Verdict: Conflicts.**

- **Factory:** models run in the Factory's Foundry accounts. The East US 2 account `cog-aif-az1-01` already serves
  `gpt-5.4-mini` at 250K TPM to several workloads. The East US 2 allowed list (`config.aif-az1-01.json`) is
  `gpt-5.4-mini`, `gpt-5.5` and `gpt-4.1`. The `aod-ai-guardrails` initiative denies text-embedding models. Today it
  runs in Audit and is assigned only to `rg-aod-platform-prod` (R10) [06 §3, 06 §6, 06 §9].
- **Repo:** `openai.tf` creates its own account (`kind = "OpenAI"`, S0) with two deployments:
  `text-embedding-3-large` version 1, and a generation model from settings (the example uses `gpt-5-mini`
  `2025-08-07`). Both default to DataZoneStandard (`openai.deploymentType: "datazone-us"`), so **R4 is met**. Both pin
  `NoAutoUpgrade`, which is tighter than the Factory's auto-upgrading deployments [06 §3].
- **What follows:**
  - A second, ungoverned model account in the subscription, outside the Foundry accounts the Factory governs.
  - An embedding model the Factory's guardrails deny. In a generic-rag resource group the initiative would not apply,
    because of its scope, so the conflict is with the Factory's stated policy rather than with an enforced control.
  - A generation model that is not on the Factory's East US 2 list.
  - generic-rag's index depends on `text-embedding-3-large` at 768 dimensions, so the model can't simply be swapped.
    The Factory has to approve the embedding deployment on `cog-aif-az1-01`. Per the design spec, the owner reports that
    a Factory admin will add it (§3, "Models"). That approval is not recorded in the Factory documents.

### 4.8 Identity and authentication

**Verdict: Partial.**

- **Meets R1:** the apps run as two user-assigned identities (`core`, `edge`) and pull images, read secrets and call
  OpenAI and Blob through RBAC. The workflows sign in with GitHub OIDC and store no Azure credential.
- **Conflicts with R1:** Postgres keeps `password_auth_enabled = true` with the administrator `ragadmin`. The password is
  write-only (never in state), but it is still a password-based login on a data service.
- **Note:** the deployer needs Owner on the resource group, or Contributor plus User Access Administrator, because
  Terraform creates role assignments ([AZURE-DEPLOYMENT.md](AZURE-DEPLOYMENT.md) §2). In AI.Factory those grants come
  from Factory or tenant admins. `SG-Azure-AI-Admin` has no role on the East US 2 resource groups today [05 §3].

### 4.9 Encryption

**Verdict: Missing.**

- **Factory:** Foundry, all East US 2 storage, Cosmos DB and the registry use `cmk-aif-az1-01-software`. Regional storage
  also uses infrastructure (double) encryption (R5) [07 §7].
- **Repo:** no customer-managed key on Postgres, Blob, the registry, the OpenAI account or the state account.
- **What follows:** Postgres and registry encryption can only be chosen when the resource is created
  ([Postgres](https://learn.microsoft.com/azure/postgresql/security/security-data-encryption#limitations-of-customer-managed-keys-cmk),
  [ACR](https://learn.microsoft.com/azure/container-registry/tutorial-customer-managed-keys#before-you-enable-a-customer-managed-key)).
  If customer-managed keys are wanted, they have to be set from the first apply in AI.Factory. Retrofitting them means
  recreating those resources (for Postgres, restoring into a new server).

### 4.10 Monitoring and SIEM

**Verdict: Partial.**

| Item                | Factory (East US 2)                                                    | Repo                                                                                                 |
| ------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Workspace           | `log-aif-az1-01`, 30 days, local auth off                              | `log-rag-<name>`, 30 days, local auth off                                                            |
| Private monitoring  | Shared scope `ampls-aif-az1-01`, ingestion and query PrivateOnly       | With App Insights on, its own `ampls-rag-<name>`: ingestion PrivateOnly, query **Open**              |
| Public ingestion    | Still on, flagged as a gap (F-17)                                      | On by design: the Container Apps platform ships console logs from outside the VNet (`monitoring.tf`) |
| App Insights        | `appi-pointy-az1-01` still accepts public ingestion and query [04 §9]  | Internet ingestion off, internet query on                                                            |
| Diagnostic settings | Foundry, Key Vault, Cosmos DB, storage and Event Hubs to the workspace | Only the Container Apps environment                                                                  |
| SIEM export         | None in East US 2 (F-07)                                               | None                                                                                                 |

- **What follows:** a second Private Link Scope in VNets that use the Factory's monitor zones would overwrite the
  Factory's records, because Azure Monitor private link works per DNS namespace. generic-rag has to join
  `ampls-aif-az1-01` instead (R9). The SIEM gap is shared with the Factory, so generic-rag is no worse than Pointy here,
  but its Key Vault, Postgres and OpenAI diagnostics aren't sent anywhere.

### 4.11 Naming, tags and governance

**Verdict: Missing.**

- **Naming (R8):** the repo uses `<type>-rag-<name>` with a hash suffix (for example `kv-rag-<name>-<hash>`,
  `acrrag<name><hash>`). The Factory's regional pattern is `<type>-<workload>-az1-<nn>`.
- **Tags (R8):** the repo sets no tags, and the five data resources ignore tag changes. The Factory's inventory identifies a
  resource's owner by its tags [Appendix A], so untagged generic-rag resources would be listed as manual or
  script-created.
- **Policy, locks and budgets:** no Factory policy is assigned outside `rg-aod-platform-prod`, so none would apply to a
  generic-rag resource group [07 §3]. Neither side has resource locks or budgets [07 §8, §9].

### 4.12 CI/CD and Terraform state

**Verdict: Partial.** The repo is ahead of the Factory here, but its access model conflicts with the go-live target.

| Item                       | Factory today                                                                    | Repo                                                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Pipeline                   | None. Terraform runs from workstations (F-13)                                    | `azure-deploy.yml`, manual dispatch per GitHub Environment                                                                               |
| Deployer identity          | `_ISIT-TenantMgmt`, tenant-root Owner, client secret in `.env` files (F-02)      | GitHub OIDC, scoped to one resource group, no stored secret                                                                              |
| State                      | `staodfoundrytfstate`: open to the internet, shared key on, holds secrets (F-01) | A dedicated account with public access disabled, shared key off, versioning on                                                           |
| Reaching private resources | A standing public allowlist of CGI Zscaler ranges (TEMPORARY)                    | Just-in-time leases: public access on plus one runner IP, up to 120 minutes (infra) or 240 (apps), closed by the CLI and an hourly sweep |

- **What follows:** the leases are tighter than the Factory's standing allowlist. But a deploy still turns on public
  access, limited to one IP, on whichever lease targets each step needs. The targets are Key Vault, the registry,
  Postgres, Blob, the OpenAI account and the state account (`access/targets.ts`). That fails the
  owner rule and the Factory's go-live target (R3). In AI.Factory, the deploy steps that touch the data plane have to
  run inside the network.

## 5. What applying it today would produce

If the current code were applied into a new resource group in AI.Factory, with settings like `environments/example.json`:

```mermaid
flowchart LR
  subgraph EUS["vnet-aod-prod (East US)"]
    BOT["Factory bots<br/>snet-bot"]
  end
  subgraph EUS2["vnet-core-az1-01 (East US 2)"]
    FAG["Foundry agents<br/>snet-aif-az1-01<br/>(default-deny egress)"]
    COG["cog-aif-az1-01"]
  end
  subgraph RAG["vnet-rag-&lt;name&gt; 10.40.0.0/16 (no peering)"]
    CAE["cae-rag-&lt;name&gt; (external)<br/>web · mcp · teams-bot public"]
    PE["Private endpoints + 9 own DNS zones<br/>Postgres · Key Vault · Blob · ACR · OpenAI"]
    OAI["oai-rag-&lt;name&gt;<br/>own OpenAI account"]
  end
  INET(("Internet"))
  BOT <-->|"peering"| EUS2
  BOT -. "only over the internet" .-> INET
  INET --> CAE
  FAG -. "blocked by NSG" .-x INET
  CAE --> PE
  CAE --> OAI
  OAI -. "duplicates" .- COG
```

The diagram shows the result of the gaps in §4. Three effects aren't obvious from the gaps alone:

- **Callers split.** Bots in `snet-bot` could still reach the public MCP server, but only over the internet, because
  East US has no egress filtering [04 §8]. Foundry-injected agents couldn't reach it at all, because their subnet denies
  the internet.
- **An alert fires.** Creating the OpenAI deployments would fire the Factory's `alert-unapproved-ai-model`, which today
  matches every deployment write [07 §4].
- **Admins come first.** A Factory or tenant admin has to create the resource group and grant the deployer Owner before
  anything runs, and someone has to create a state account ([AZURE-DEPLOYMENT.md](AZURE-DEPLOYMENT.md) §2).

## 6. Factory findings that affect generic-rag

Some of the Factory's own open findings [10] shape what generic-rag should and should not reuse:

| Finding                                           | Effect on generic-rag                                                                                                            |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| F-01: Factory Terraform state is public           | Don't keep generic-rag's state in `staodfoundrytfstate`. Keep a private, dedicated account                                       |
| F-02: tenant-root Owner deployer with a secret    | Don't deploy as `_ISIT-TenantMgmt`. Use generic-rag's own federated identities, scoped to its resource groups                    |
| F-05: guardrails audit-only, models added by hand | The embedding deployment must be added in the Factory's Terraform. Exempt it if the guardrails are widened and switched to Deny  |
| F-07: East US 2 logs miss the SIEM                | generic-rag's logs will miss the SIEM too until the Factory adds Event Hub export                                                |
| F-12: no resource locks                           | Consider `CanNotDelete` locks on generic-rag's Postgres and Key Vault; nothing in the Factory would add them                     |
| F-13: no Factory CI/CD                            | Factory-side grants and subnets (§7) land as manual applies, which sets the lead time                                            |
| F-17: public ingestion on the Factory workspace   | Joining `ampls-aif-az1-01` doesn't make monitoring private on its own. generic-rag's own workspace must disable public ingestion |

## 7. How planned work closes the gaps

The design spec
([2026-12-24-ai-factory-deployment-design.md](../superpowers/specs/2026-12-24-ai-factory-deployment-design.md), status
Draft) adds an **attach** placement that keeps standalone mode as it is. Implementation has started on a local branch,
`docs/ai-factory-deployment`, which was unpushed on 2026-12-24. **This assessment did not review or test that branch.**
The right-hand column says only whether the branch's commit messages claim the gap; it is unverified.

| Gap                           | Design spec                                                 | Started on the branch? (unverified, per commit messages) |
| ----------------------------- | ----------------------------------------------------------- | -------------------------------------------------------- |
| Own VNet (§4.2)               | §5.3: join Factory subnets, 10.201.8.0/21 proposed          | Yes                                                      |
| Own DNS zones (§4.4)          | §5.4: write into shared zones; Factory adds a Postgres zone | Yes                                                      |
| No NSGs (§4.3)                | §5.3: Factory-owned NSGs with generic-rag's allows          | Not applicable: a Factory-side change                    |
| Public ingress (§4.5)         | §5.6: internal environment; no Teams bot                    | Yes                                                      |
| Own OpenAI account (§4.7)     | §5.5: use `cog-aif-az1-01`                                  | Yes                                                      |
| Embedding width check         | §5.5: post-deploy 768-dimension check                       | Yes                                                      |
| Encryption (§4.9)             | §5.16: Factory key on Postgres, Blob, registry, state       | Yes                                                      |
| Monitor scope (§4.10)         | §5.4: join `ampls-aif-az1-01`; no public ingestion          | Yes                                                      |
| Naming and tags (§4.11)       | §5.2                                                        | Yes                                                      |
| Leases (§4.12)                | §5.7: `access: in-network`; §5.8–5.11: in-network CI        | Yes, for the CLI side                                    |
| Postgres password auth (§4.8) | Not covered                                                 | No. Draft PR #14 adds Entra Postgres auth (not reviewed) |
| SIEM export (§4.10)           | Not covered                                                 | No. Depends on the Factory fixing F-07                   |

Two gaps have no owner yet: **Postgres password authentication** outside PR #14, and **SIEM export**.

## 8. Decisions this assessment depends on

These are not settled by the Factory documents. The design spec tracks them (§6, §8). They are listed here because each
one changes a verdict above.

1. **The address range** for generic-rag's subnets in `vnet-core-az1-01`. The design proposes 10.201.8.0/21.
2. **A Postgres private DNS zone** in AI.Factory, linked to both VNets. None exists today.
3. **Approval of `text-embedding-3-large`** on `cog-aif-az1-01`, against the guardrail that denies embedding models.
4. **Customer-managed keys or not.** This must be decided before the first apply, because Postgres and registry
   encryption can't be changed later.
5. **Who grants Owner** on the new resource groups, and the narrow Factory-side grants (subnet join, zone record
   writes, AMPLS, OpenAI User).
6. **How CI reaches the private data plane** without public access: the in-network job or in-network runners in the
   design spec §4.
