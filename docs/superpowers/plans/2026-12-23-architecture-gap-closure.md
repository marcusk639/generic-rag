---
title: Architecture gap closure — implementation plan
status: current
last_verified: 2026-12-23
answers: The task-by-task plan that closes the gaps between rag-system (generic-rag) and the enterprise AI platform architecture — per-document SharePoint permissions, Azure Government, Teams bot on the Agents SDK, secretless Graph and Postgres auth, in-VNet CI runners, and filtered HNSW scans.
read_when: Executing or reviewing any of the six workstreams below.
---

# Architecture Gap Closure Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for
> tracking.

> **Location.** Written in the `research` repo (`enterprise-ai-platform/generic-rag-gap-closure-plan.md`) and moved
> here for execution. Every path below is relative to the generic-rag root unless it starts with `research/`.

**Goal:** Make rag-system meet the retrieval-service, identity and federal-boundary requirements of the enterprise AI
platform architecture, so it can run as the retrieval service inside a FedRAMP High or IL5 data plane.

**Architecture:** Six workstreams, each shippable on its own. Results are trimmed per document by a copy of each
SharePoint item's access list, matched against the caller's Entra object id and transitive groups (resolved
server-side, never from token claims). A single cloud table in `@rag/core` replaces every hardcoded commercial
endpoint. Graph and Postgres stop using shared secrets. The Teams bot moves to the Microsoft 365 Agents SDK with
durable state. CI gains an in-VNet runner so no private resource opens a public IP rule.

**Tech Stack:** TypeScript (Node 22), Drizzle + pgvector 0.8.7, pg 8.23.1, pg-boss 12.41.0, `@azure/identity`
4.14.1, `@azure/msal-node` 7.2.4, Microsoft 365 Agents SDK for JS 1.10.2, Terraform (`azurerm ~> 5.16`,
`azapi ~> 2.14`), vitest.

**Spec:** No standalone spec. The gap register below is the spec. Its sources are the enterprise AI platform
architecture (`research/enterprise-ai-platform/ARCHITECTURE.md` §6.3, §6.4, §8.1 and `brief/PLAN.md` Phase 2) and the
Azure learning guide (`research/learning-azure/guide/`, modules 2–7). Repo contracts that bind every task are root
`AGENTS.md`, `packages/db/AGENTS.md`, `packages/connectors/AGENTS.md`, `infra/azure/AGENTS.md` and
`docs/operations/AZURE-DEPLOYMENT.md`.

## Gap register (the spec)

| #   | Gap                                                                                                                                                     | Architecture requirement                                                                                | Workstream |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------- |
| G1  | Access is per source only (`AuthorizationScope.enforcedSourceIds`); SharePoint item permissions are never read                                          | Retrieval filters chunks by copied access lists with the user's identity (§6.3); Phase 2 fidelity tests | B          |
| G2  | Commercial endpoints are hardcoded (Graph, Entra authority, Cognitive Services scope, Blob URL, DNS zones, Bot Framework); `usgov*` regions are refused | One data plane per boundary, including FedRAMP High and IL5 in Azure Government (§8.1)                  | C          |
| G3  | Graph uses `MS_CLIENT_SECRET`; Postgres uses a password (`ragadmin`)                                                                                    | Workload identities, not shared secrets (guide modules 1 and 4)                                         | D          |
| G4  | Teams bot uses archived `botbuilder` 4.23 and `MemoryStorage` (one replica)                                                                             | Teams surface on a supported SDK (guide module 7)                                                       | E          |
| G5  | CI is GitHub-hosted and reaches private resources by opening public IP rules (JIT leases)                                                               | Private endpoints for everything; private runners                                                       | F          |
| G6  | A filtered dense query can drop the HNSW index or truncate results (`hybrid-search.ts:176`)                                                             | Permission filters must not cost recall (G1 makes filters far more selective)                           | A          |

Already closed, so not in this plan: OpenTelemetry to Application Insights (`packages/runtime/src/monitoring.ts`)
and Azure IaC on Container Apps with private endpoints (`infra/azure`, D-38).

## Decisions this plan makes

Each one becomes a decision record in `docs/architecture/DECISIONS.md` in the task named.

- **D-39 Per-document ACLs (Task B1).**
  - A document is in one of two ACL modes. `source` keeps today's behavior. `document` is served only to callers
    whose principals intersect the document's ACL entries.
  - Principal strings are `user:<oid>`, `group:<oid>` and `tenant:<tenantId>`. `tenant:` stands for "everyone
    except external users".
  - SharePoint site groups are expanded at ingestion. They are never stored.
  - Sharing links with scope `anonymous` or `organization` are ignored, so they never widen access.
  - Anything unreadable fails closed: the document gets `document` mode with zero entries.
- **D-40 Cloud profile (Task C1).**
  - `AZURE_CLOUD` (`public` | `usgovernment`) chooses the Azure endpoints.
  - `M365_CLOUD` (`commercial` | `gcc` | `gcchigh` | `dod`) chooses Graph and SharePoint.
  - Managed-identity federation is refused when the two belong to different clouds. Microsoft documents that
    cross-cloud federation is not supported.
- **D-41 Entra auth to Postgres (Task D2).** This reverses the "Entra authentication to Postgres" item in
  `AZURE-DEPLOYMENT.md` §12. Every pool connects with discrete fields and an async token password, because pg 8.23.1
  discards a `password` function whenever `connectionString` is also passed.
- **D-42 Agents SDK bot (Task E1).** The bot moves to `@microsoft/agents-hosting` with `FederatedCredentials` auth (no
  app password) and `BlobsStorageV2` state.
- **D-43 In-VNet runner (Task F1).** CI runs on a Container Apps job with the KEDA `github-runner` scaler. This
  reverses "self-hosted VNet runners" in §12. Leases remain for operators and for the image build, until Task F3
  settles how to build images inside the VNet.
- **Iterative scan default.** `strict_order`, because the dense CTE ranks rows in the same query as the index scan.
  `relaxed_order` could hand RRF misordered ranks.

## Global Constraints

- 800-line hard cap per source file; `packages/db/src/queries.ts` must not grow.
- Tests first, colocated as `foo.test.ts`. DB behavior that needs Postgres goes in `*.live.test.ts`, gated on
  `TEST_DATABASE_URL`, each test creating and dropping its own database (pattern: `labels.live.test.ts`).
- Every "CAN see" test is paired with an identity asserted to see nothing (`packages/db/AGENTS.md`).
- Migrations are hand-authored, forward-only, and each journal `when` is strictly greater than the one before. Use
  the next free index on the base branch. `feat/per-source-prompts` ends at `0028_source_prompts`
  (`when: 1805000000000`). Rebase onto `main` after it merges, so this plan's first migration is `0029`
  with `when: 1806000000000`.
- Every new env var is validated in `loadConfig` (`packages/core/src/config.ts`) or the schema
  (`config-schema.ts`), and documented in `env.example`. Strict-mode refusals are hard failures, never degraded
  modes.
- Auth providers and authorization paths fail closed: return `null` or an empty set, never throw open.
- Validate external input with zod; log with pino; no `console.*`.
- Retrieval-affecting changes (A1, B2, B4) run `pnpm eval` before merge.
- After adding any dependency, re-run the `catalog:` leak check from root `AGENTS.md` and
  `pnpm --filter <app> deploy --prod <empty-dir>`.
- Node 22; Agents SDK packages pinned at `1.10.2`.
- Never edit `.env` or `pnpm-lock.yaml` by hand.

## Review Focus

1. **A user in more than 200 groups.** Group ids come from Graph `transitiveMemberOf` with paging, never from the
   token's `groups` claim, which is omitted past 200. Test: B3 `resolves 250 groups across three pages`.
2. **A grant revoked in SharePoint.** The document disappears for that user after the next ACL refresh, and the
   group cache never extends a revoked grant past `ACL_GROUP_CACHE_SECONDS`. Test: B7
   `revoked grant hides the document after refresh-acls`.
3. **A scoped caller with no subject** (static scoped token, OIDC token without `oid`). It sees only `source`-mode
   documents. Test: B2 `scope without subject never matches document-mode rows`.
4. **Graph is unreachable while resolving groups.** The request fails with `GroupResolutionError` (HTTP 503). It is
   never answered with a guessed principal set. Test: B3 `fails closed with GroupResolutionError on a 503`.
5. **A Teams channel whose members can read different documents.** A shared conversation never serves a
   `document`-mode row. Test: B5 `shared channel scope excludes document-mode documents`.

---

## Ordering and parallel lanes

| Lane | Tasks             | Depends on                                                                                                                      |
| ---- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 1    | A1                | none                                                                                                                            |
| 2    | C1 → C2 → C3 → C4 | none                                                                                                                            |
| 3    | D1, D2            | C1                                                                                                                              |
| 4    | B0 → B1 → … → B7  | B0 needs D1 if the spike shows SharePoint REST needs a certificate or assertion. B4 needs D1. B5 needs E1 only if E has started |
| 5    | E1 → E2 → E3      | E3 needs C1                                                                                                                     |
| 6    | F1 → F2 → F3      | F1 needs C4 for Government deployments                                                                                          |

Run at most three lanes at once. Recommended order: A1 and C1 first, then B0 (it can stop the B lane), then D,
B, E and F.

## File structure

| Path                                                        | Responsibility                                                                  |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `packages/core/src/cloud.ts` (new)                          | Endpoint table per Azure cloud and per Microsoft 365 cloud                      |
| `packages/core/src/acl.ts` (new)                            | `AclReading`, principal-string helpers, `GroupResolver` contract                |
| `packages/core/src/access-control.ts`                       | `AuthorizationScope.aclPrincipals`, `Principal.sharedScope`                     |
| `packages/db/src/acl-enforcement.ts` (new)                  | `aclPredicate`, `isDocumentReadableBy`                                          |
| `packages/db/src/document-acl.ts` (new)                     | `replaceDocumentAcl`, `setSourcePermissionEnforcement`, `listAclRefreshBatch`   |
| `packages/db/src/connection.ts` (new)                       | `resolvePgConnection`: URL to discrete fields, password or Entra token callback |
| `packages/connectors/src/microsoft/token-provider.ts` (new) | Secret, certificate or managed-identity token provider for Graph and SharePoint |
| `packages/connectors/src/microsoft/group-resolver.ts` (new) | Graph `GroupResolver` with paging and a TTL cache                               |
| `packages/connectors/src/sharepoint/permissions.ts` (new)   | Read item permissions and map them to principals                                |
| `packages/connectors/src/sharepoint/site-groups.ts` (new)   | Expand SharePoint site groups through SharePoint REST                           |
| `packages/services/src/authz.ts` (new)                      | `resolveAuthorizationScope(principal, deps)`                                    |
| `apps/worker/src/handlers/refresh-acls.ts` (new)            | Scheduled ACL refresh, without downloading content                              |
| `apps/teams-bot/src/*`                                      | Agents SDK port                                                                 |
| `infra/azure/terraform/modules/ci-runner/` (new)            | Container Apps job runner                                                       |
| `infra/azure/runner/Dockerfile` (new)                       | Runner image: Terraform 1.17.3, az, Node 22, pnpm                               |
| `scripts/spikes/sharepoint-acl-probe.ts` (new)              | Read-only live-tenant probe for B0                                              |

---

## Workstream A: filtered HNSW scans

### Task A1: Iterative HNSW scan on the dense arm

**Files:**

- Modify: `packages/db/src/hnsw.ts`, `packages/db/src/hybrid-search.ts:20-84` (options), `:251-255` (the `SET LOCAL` block)
- Modify: `packages/core/src/config-schema.ts`, `packages/core/src/config.ts`, `env.example`,
  `packages/db/src/required-indexes.ts` (startup assert)
- Test: `packages/db/src/hnsw.test.ts`, `packages/db/src/hybrid-search.iterative.live.test.ts` (new)

**Interfaces:**

- Produces: `type IterativeScanMode = "off" | "strict_order" | "relaxed_order"`; `HybridSearchOptions.iterativeScan?:
IterativeScanMode`; `iterativeScanStatements(mode: IterativeScanMode, maxScanTuples?: number): string[]` in
  `hnsw.ts`; config `retrieval.hnswIterativeScan` (env `HNSW_ITERATIVE_SCAN`, default `strict_order`) and
  `retrieval.hnswMaxScanTuples` (env `HNSW_MAX_SCAN_TUPLES`, optional, integer > 0).

- [ ] **Step 1: Write the failing unit tests** in `hnsw.test.ts`:

```ts
it("emits no statements when off", () =>
  expect(iterativeScanStatements("off")).toEqual([]));
it("sets strict_order", () =>
  expect(iterativeScanStatements("strict_order")).toEqual([
    "SET LOCAL hnsw.iterative_scan = strict_order",
  ]));
it("adds max_scan_tuples when given", () =>
  expect(iterativeScanStatements("relaxed_order", 40000)).toContain(
    "SET LOCAL hnsw.max_scan_tuples = 40000",
  ));
it("rejects a non-integer max_scan_tuples", () =>
  expect(() => iterativeScanStatements("strict_order", 1.5)).toThrow());
```

- [ ] **Step 2: Run them to verify they fail.** Run `pnpm --filter @rag/db test -- hnsw`. Expected: FAIL,
      `iterativeScanStatements` is not exported.
- [ ] **Step 3: Implement `iterativeScanStatements`.** In `hybridSearch`, execute each statement after the
      `ef_search` line inside the same transaction. The values come from a fixed enum and a validated integer, so
      `sql.raw` is safe.
- [ ] **Step 4: Write the failing live test**
      `filtered dense arm still returns topK when only 2% of chunks pass the source filter`. Seed 2,000 chunks
      across 50 sources, filter to 1 source with 40 chunks, `topK: 10`, and assert 10 dense hits. Pair it with
      `returns 0 rows for a source with no chunks`.
- [ ] **Step 5: Add the startup assert.** When the mode is not `off`, `required-indexes.ts` reads
      `SELECT extversion FROM pg_extension WHERE extname = 'vector'` and throws below `0.8.0`, with a message naming
      `HNSW_ITERATIVE_SCAN=off` as the opt-out. Test: `refuses pgvector 0.7.4 when iterative scan is on`.
- [ ] **Step 6: Run the tests.** Run `pnpm --filter @rag/db test` and, with `TEST_DATABASE_URL` set, the live file.
      Expected: PASS. Then run `pnpm eval`. Expected: recall@k no lower than the main-branch baseline.
- [ ] **Step 7: Update and commit.** Replace the follow-up comment at `hybrid-search.ts:176`, then
      `git commit -m "feat(db): iterative HNSW scan for filtered dense retrieval"`.

---

## Workstream C: cloud profile and Azure Government

### Task C1: The cloud endpoint table

**Files:**

- Create: `packages/core/src/cloud.ts`, `packages/core/src/cloud.test.ts`
- Modify: `config-schema.ts`, `config.ts`, `env.example`, `packages/core/src/index.ts` (export)

**Interfaces:**

- Produces:

```ts
export type AzureCloud = "public" | "usgovernment";
export type M365Cloud = "commercial" | "gcc" | "gcchigh" | "dod";
export interface AzureEndpoints {
  authorityHost: string;
  cognitiveServicesScope: string;
  openaiHostSuffixes: readonly string[];
  postgresScope: string;
  storageScope: string;
  tokenExchangeAudience: string;
  botFramework: {
    channelService: string | null;
    scope: string;
    tokenService: string;
  };
}
export interface GraphEndpoints {
  authorityHost: string;
  graphBaseUrl: string;
  graphScope: string;
}
export function azureEndpoints(cloud: AzureCloud): AzureEndpoints;
export function graphEndpoints(cloud: M365Cloud): GraphEndpoints;
export function cloudFamily(c: AzureCloud | M365Cloud): "public" | "government";
```

- Config: `cloud: { azure: AzureCloud; m365: M365Cloud }`, from env `AZURE_CLOUD` (default `public`) and
  `M365_CLOUD` (default `commercial`).

- [ ] **Step 1: Write the failing tests.** Pin every value below, which the research verified on 2026-12-23:

| Key                           | `public` / `commercial` / `gcc`                                               | `usgovernment` / `gcchigh` / `dod`                                                   |
| ----------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `authorityHost`               | `https://login.microsoftonline.com`                                           | `https://login.microsoftonline.us`                                                   |
| `graphBaseUrl`                | `https://graph.microsoft.com/v1.0`                                            | gcchigh `https://graph.microsoft.us/v1.0`; dod `https://dod-graph.microsoft.us/v1.0` |
| `cognitiveServicesScope`      | `https://cognitiveservices.azure.com/.default`                                | `https://cognitiveservices.azure.us/.default`                                        |
| `openaiHostSuffixes`          | `.openai.azure.com`, `.cognitiveservices.azure.com`, `.services.ai.azure.com` | `.openai.azure.us`, `.cognitiveservices.azure.us`                                    |
| `postgresScope`               | `https://ossrdbms-aad.database.windows.net/.default`                          | `https://ossrdbms-aad.database.usgovcloudapi.net/.default`                           |
| `storageScope`                | `https://storage.azure.com/.default`                                          | `https://storage.azure.com/.default` (corrected: same resource ID in every cloud)    |
| `tokenExchangeAudience`       | `api://AzureADTokenExchange`                                                  | `api://AzureADTokenExchangeUSGov`                                                    |
| `botFramework.channelService` | `null`                                                                        | `https://botframework.azure.us`                                                      |
| `botFramework.scope`          | `https://api.botframework.com`                                                | `https://api.botframework.us`                                                        |
| `botFramework.tokenService`   | `https://api.botframework.com`                                                | `https://tokengcch.botframework.azure.us` (**unverified**; E3 confirms)              |

Also add `gcc uses commercial Graph` (GCC stays on `graph.microsoft.com`), and config tests
`refuses AZURE_CLOUD=usgov`, `defaults to public/commercial`.

- [ ] **Step 2: Run them to verify they fail.** Run `pnpm --filter @rag/core test -- cloud`. Expected: FAIL (module
      missing).
- [ ] **Step 3: Implement.** Write `cloud.ts` as two frozen lookup tables plus the config wiring. Add the D-40
      decision record.
- [ ] **Step 4: Run the tests.** Expected: PASS. Then run `pnpm typecheck`.
- [ ] **Step 5: Commit.** `git commit -m "feat(core): cloud endpoint profile for public and US Government"`

### Task C2: Thread the profile through the server packages

**Files:**

- Modify:
  - `packages/connectors/src/sharepoint/client.ts:49-51,70,197-199`
  - `packages/connectors/src/outlook/client.ts`
  - `packages/connectors/src/factory.ts:19-24`
  - `packages/rag/src/azure-identity.ts:2`
  - `packages/rag/src/storage/azure-blob-object-store.ts:302-304`
  - `packages/core/src/config-providers.ts:226-230`
  - `packages/core/src/azure-approval.ts:15-22`
  - `apps/worker/src/deps.ts:153-174`
  - `packages/runtime/src/index.ts`
- Test: the colocated `*.test.ts` of each file

**Interfaces:**

- Consumes: C1's `azureEndpoints`, `graphEndpoints`.
- Produces:
  - `managedIdentityToken(clientId: string | undefined, scope: string): () => Promise<string>`. The scope
    becomes a parameter.
  - `ConnectorEnv.microsoft.endpoints: GraphEndpoints`.
  - `US_GOV_AZURE_REGIONS = ["usgovvirginia", "usgovarizona"] as const`.

- [ ] **Step 1: Write the failing tests.**
  - `GraphClient requests https://graph.microsoft.us/.default against login.microsoftonline.us when m365 is gcchigh`
    (asserts MSAL authority and the fetched URL prefix).
  - `strict generation gate accepts *.openai.azure.us only when AZURE_CLOUD=usgovernment`.
  - `blob store requests the storage.azure.com scope in every cloud` (corrected from the usgovcloudapi scope, which
    Microsoft does not document as a storage resource ID).
  - `approval record accepts usgovvirginia when the cloud is usgovernment and refuses it for public`.
- [ ] **Step 2: Run them to verify they fail.** Run `pnpm test -- --filter @rag/connectors --filter @rag/rag --filter @rag/core`.
      Expected: FAIL.
- [ ] **Step 3: Implement.** Replace each constant with the profile value threaded from config. The blob store
      passes `audience: endpoints.storageScope` to `BlobServiceClient`; if `@azure/storage-blob` 12.34 has no
      `audience` option, wrap the credential with a fixed scope instead. Remove the hardcoded
      `graph.microsoft.com` defaults. Keep the redirect allow-list as is.
- [ ] **Step 4: Run the tests.** Run them plus `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat: route Graph, OpenAI and Blob endpoints through the cloud profile"`

### Task C3: Thread the profile through the web app

**Files:**

- Modify: `apps/web/src/lib/auth.ts:14`, `apps/web/src/lib/graph-client.ts:56,63,85,117`, `apps/web/env.example`
- Test: `apps/web/src/lib/graph-client.test.ts`, `apps/web/src/lib/auth.test.ts`

- [ ] **Step 1: Write the failing tests.** `issuer uses login.microsoftonline.us when M365_CLOUD=gcchigh`, and
      `checkMemberGroups posts to graph.microsoft.us`.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.** Read `M365_CLOUD` in the web env schema and call `graphEndpoints`.
- [ ] **Step 4: Run the tests to verify they pass.**
- [ ] **Step 5: Commit.** `git commit -m "feat(web): sovereign-cloud sign-in and Graph endpoints"`

### Task C4: Terraform and settings for Azure Government

**Files:**

- Modify:
  - `infra/azure/src/settings.ts:55,162-188`
  - `infra/azure/src/infra-vars.ts:5-20`
  - `infra/azure/terraform/infra/{versions.tf,network.tf:2-12,outputs.tf:79,openai.tf,variables.tf:63-80,postgres.tf}`
  - `infra/azure/terraform/apps/versions.tf`
  - the deploy CLI backend config, `infra/azure/src/egress.ts:7`
  - `infra/azure/src/app-specs/{core,edge}.ts` (env `AZURE_CLOUD`, `M365_CLOUD`)
- Test:
  - `infra/azure/src/settings.test.ts`
  - `infra/azure/src/app-specs/*.test.ts`
  - `infra/azure/terraform/infra/tests/gov.tftest.hcl` (new, mocked provider)

**Interfaces:**

- Produces: settings `cloud: { azure: "public" | "usgovernment"; m365: M365Cloud }`. Terraform variable
  `environment` (`public` | `usgovernment`) feeds `provider "azurerm" { environment = var.environment }`, the
  azapi provider and the backend (`-backend-config=environment=...`).

- [ ] **Step 1: Write the failing tests.**
  - TypeScript:
    - `usgovernment refuses openai.deploymentType global`. Gov offers only `Standard`, `DataZoneStandard`,
      `ProvisionedManaged` and `DataZoneProvisionedManaged`.
    - `usgovernment requires location in US_GOV_AZURE_REGIONS`.
    - `app specs set AZURE_CLOUD and M365_CLOUD on every core and edge app`.
  - Terraform test `gov_zones`: with `environment = "usgovernment"` the private DNS zone names equal:
    - `privatelink.cognitiveservices.azure.us`
    - `privatelink.blob.core.usgovcloudapi.net`
    - `privatelink.vaultcore.usgovcloudapi.net`
    - `privatelink.postgres.database.usgovcloudapi.net`
    - `privatelink.azurecr.us`
    - `privatelink.monitor.azure.us`
    - `privatelink.oms.opinsights.azure.us`
    - `privatelink.ods.opinsights.azure.us`
    - `privatelink.agentsvc.azure-automation.us`
  - Terraform test `public_zones` pins today's nine names unchanged.
- [ ] **Step 2: Run them to verify they fail.** Run `pnpm --filter @rag/infra-azure test` with
      `REQUIRE_TERRAFORM=1`.
- [ ] **Step 3: Implement.**
  - Put zone names in a `locals` map keyed by environment.
  - The OpenAI private endpoint uses the `cognitiveservices` zone in Gov. Microsoft lists no
    `privatelink.openai.azure.us` zone; that is **unverified** and the sandbox deploy confirms it.
  - Build the blob URL from `local.storage_suffix`.
  - The Application Insights settings host for Gov is **unverified**. Leave it out of the egress list for Gov and
    document `extraEgressHosts` as the override.
- [ ] **Step 4: Run the tests to verify they pass.** Then run `terraform fmt -recursive`.
- [ ] **Step 5: Update the runbook.** Add a "Deploying to Azure Government" section to `AZURE-DEPLOYMENT.md`
      that lists the unverified items above and the Teams bot status from E3.
- [ ] **Step 6: Commit.** `git commit -m "feat(infra): Azure Government environment, zones and SKU rules"`

---

## Workstream D: secretless identities

### Task D1: Certificate and managed-identity credentials for Graph and SharePoint

**Files:**

- Create: `packages/connectors/src/microsoft/token-provider.ts` (+ test)
- Modify: `packages/connectors/src/sharepoint/client.ts:13-17,60-100`, `outlook/client.ts:3`, `factory.ts`,
  `packages/core/src/config-schema.ts:545-551`, `config.ts:368-376`, `env.example`,
  `infra/azure/src/app-specs/{core.ts:121-127,edge.ts:39-45}`, `apps/web/src/lib/graph-client.ts:41-75`

**Interfaces:**

- Consumes: C1's `GraphEndpoints`, `AzureEndpoints.tokenExchangeAudience`.
- Produces:

```ts
export type GraphAuth =
  | { kind: "secret"; clientSecret: string }
  | { kind: "certificate"; certificatePemPath: string }
  | { kind: "managed-identity"; managedIdentityClientId: string };
export interface GraphCredentials {
  tenantId: string;
  clientId: string;
  auth: GraphAuth;
  endpoints: GraphEndpoints;
  tokenExchangeAudience: string;
}
export type TokenProvider = (scope: string) => Promise<string>;
export function createTokenProvider(creds: GraphCredentials): TokenProvider; // cached per (tenantId, clientId, auth.kind)
```

- Env:
  - `MS_AUTH` takes `secret`, `certificate` or `managed-identity`. Its default is `secret` when `MS_CLIENT_SECRET`
    is set, otherwise unset.
  - `MS_CLIENT_CERT_PATH` is a PEM file holding the private key and the certificate.
  - `MS_MANAGED_IDENTITY_CLIENT_ID` falls back to `AZURE_CLIENT_ID`.
- The `GraphClient` constructor becomes `new GraphClient(creds: GraphCredentials, deps?)`. It calls
  `createTokenProvider(creds)(endpoints.graphScope)`.

- [ ] **Step 1: Write the failing tests.**
  - `managed-identity: exchanges an MI token for audience api://AzureADTokenExchange/.default as the client assertion`.
  - `managed-identity in usgovernment uses api://AzureADTokenExchangeUSGov`.
  - `certificate: builds an MSAL clientCertificate with thumbprintSha256 from the PEM`.
  - `provider is shared across GraphClient instances so a sync job does not re-fetch an MI token`.
  - Config: `refuses MS_AUTH=managed-identity when AZURE_CLOUD and M365_CLOUD are different families`.
  - Config: `refuses MS_AUTH=secret without MS_CLIENT_SECRET`.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
  - The managed-identity branch uses msal-node 7 `clientAssertion` as a callback, which returns
    `ManagedIdentityCredential({ clientId }).getToken(\`${tokenExchangeAudience}/.default\`)`.
  - The certificate branch uses `clientCertificate`.
  - The secret branch keeps today's behavior.
  - The web graph client imports `createTokenProvider` instead of its own POST.
- [ ] **Step 4: Run the tests to verify they pass.** Run `pnpm --filter @rag/connectors --filter @rag/core --filter @rag/web test`.
- [ ] **Step 5: Update infra.** Under `features.msGraph`, a new settings field `auth.graphAuth`
      (`secret` | `managed-identity`) controls whether `ms-client-secret` is emitted. The runbook gains a step:
      add a federated credential to the Graph app registration, with issuer `<authority>/<tenant>/v2.0`, subject
      the `core` identity's principal id, and audience as in C1. Test:
      `no ms-client-secret secret when graphAuth is managed-identity`.
- [ ] **Step 6: Commit.** `git commit -m "feat(connectors): certificate and managed-identity Graph credentials"`

### Task D2: Entra authentication to PostgreSQL

**Files:**

- Create: `packages/db/src/connection.ts` (+ test)
- Modify:
  - `packages/db/src/client.ts:37-59,111-140`
  - `packages/db/src/migrate.ts:39-48,98`
  - `packages/ingestion/src/queue.ts:101-106`
  - `packages/runtime/src/index.ts:360,385,432`
  - `apps/web/src/lib/db.ts:25`
  - `apps/teams-bot/src/db.ts:30`
  - `packages/db/src/manage-access.ts:236`
  - `scripts/reembed-chunks.ts:44`, `scripts/extract-corpus.ts:238`
  - `packages/core/src/config-schema.ts:58`, `env.example`
  - `infra/azure/terraform/infra/postgres.tf`, `infra/azure/src/secrets.ts:39-45`, `infra/azure/src/app-specs/edge.ts:14-24`
  - `docs/operations/AZURE-DEPLOYMENT.md` §5, §8, §12

**Interfaces:**

- Consumes: C1's `AzureEndpoints.postgresScope`; `managedIdentityToken(clientId, scope)` from C2.
- Produces:

```ts
export type DatabaseAuth =
  | { kind: "password" }
  | { kind: "entra"; scope: string; managedIdentityClientId?: string };
export interface PgConnectionOptions {
  host: string;
  port: number;
  user: string;
  database: string;
  password: string | (() => Promise<string>);
}
export function resolvePgConnection(
  databaseUrl: string,
  auth: DatabaseAuth,
): PgConnectionOptions;
// createDb(databaseUrl, opts?: { max?; ssl?; auth?: DatabaseAuth })  — same return type as today
// applyMigrations(databaseUrl, opts: { ssl?; auth?: DatabaseAuth; entraRoles?: EntraRole[] })
export interface EntraRole {
  name: string;
  objectId: string;
  type: "service";
}
```

- Env:
  - `DATABASE_AUTH` takes `password` (the default) or `entra`.
  - `DATABASE_ENTRA_ROLES` is a JSON array of `EntraRole`, read only by the migrate entrypoint.

- [ ] **Step 1: Write the failing tests.**
  - `pg discards a password function when connectionString is also set`. This pins the pg 8.23.1 behavior that
    the design depends on: `new pg.Client({ connectionString: "postgres://u@h/db", password: async () => "t" }).password`
    is `null`.
  - `resolvePgConnection never returns connectionString and maps user/host/port/database from the URL`.
  - `entra password callback requests the configured scope on every call` (the fake credential counts calls).
  - `pg-boss receives discrete fields and the password function`. Inject a fake `PgBoss` constructor and assert
    that it gets no `connectionString`.
  - `ensureEntraRoles calls pgaadauth_create_principal_with_oid once per missing role and grants rag_app`. This is
    a live test that skips unless `TEST_ENTRA_PG_URL` is set; check the function signature against
    https://learn.microsoft.com/azure/postgresql/security/security-entra-manage-users before writing it.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
  - Every site in **Files** calls `resolvePgConnection`.
  - The migrate entrypoint runs as the Entra admin (the `core` identity) after migrations. It creates any missing
    roles from `DATABASE_ENTRA_ROLES`, then ensures a `rag_app` role with DML on schema `public` and membership for
    each Entra role.
- [ ] **Step 4: Run the tests to verify they pass.** Run `pnpm -r --filter '!@rag/*e2e' run test`.
- [ ] **Step 5: Change the infra.**
  - `authentication { active_directory_auth_enabled = true; password_auth_enabled = var.postgres_password_auth; tenant_id = ... }`.
    `postgres_password_auth` defaults to `true` for the first apply, and the runbook sets it to `false` after
    cutover.
  - Add `azurerm_postgresql_flexible_server_active_directory_administrator` for the `core` identity.
  - The `database-url` secret drops the password and uses each identity's role name.
  - `edge` apps get `AZURE_CLIENT_ID`.
  - Tests: `database-url secret contains no password when postgres.auth is entra`;
    `edge apps carry AZURE_CLIENT_ID`.
- [ ] **Step 6: Update the docs.**
  - Change the runbook psql/pg_dump lines to
    `PGPASSWORD=$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv)`.
  - Update `scripts/gate1-content-audit.mjs:78`.
  - Remove the §12 exclusion and the "non-admin Postgres role" follow-up.
  - Add D-41.
- [ ] **Step 7: Commit.** `git commit -m "feat(db): Entra token authentication to PostgreSQL"`

---

## Workstream B: per-document permission trimming

### Task B0: Live-tenant spike

This task produces evidence, not shipped code, so it has no TDD cycle. **Stop the B lane and escalate to the
security owner** if Q1 fails under `Sites.Selected`, because that would mean tenant-wide `Files.Read.All` or
`Sites.Read.All`.

**Files:**

- Create: `scripts/spikes/sharepoint-acl-probe.ts` (read-only; prints JSON; no writes to Graph or SharePoint)
- Create: `docs/architecture/spikes/2026-12-sharepoint-acl.md`

The open questions, and why each matters:

| Q   | Question                                                                                                                                                                                                | Why it matters                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | With `Sites.Selected` (role `read`) on one site, does `GET /drives/{d}/items/{i}/permissions` succeed app-only, and is the list complete?                                                               | Graph documents only `Files.Read.All` or `Sites.Read.All`, and says "for a non-owner caller, only the sharing permissions that apply to the caller are returned." |
| Q2  | Does SharePoint REST `/_api/web/sitegroups/getbyid({id})/users` accept an app-only token for `https://{siteHost}/.default` obtained with (a) a certificate and (b) a managed-identity client assertion? | Graph v1.0 cannot list classic site-group members, and SharePoint app-only REST requires a certificate.                                                           |
| Q3  | In those REST results, how do users, Entra groups and "Everyone except external users" appear (`LoginName` claim formats; is there an Entra object id field)?                                           | Decides the mapping to `user:`, `group:` and `tenant:`.                                                                                                           |
| Q4  | Does a permission-only change appear in drive delta without the `Prefer: deltashowsharingchanges` headers?                                                                                              | With the headers, Microsoft says the app needs `Sites.FullControl.All`.                                                                                           |
| Q5  | Does `GET /users/{oid}/transitiveMemberOf/microsoft.graph.group?$select=id` work app-only with `GroupMember.Read.All` plus `User.Read.All`?                                                             | Groups are resolved at query time.                                                                                                                                |

- [ ] **Step 1: Prepare the test site.** It needs 6 items:
  - inherited permissions;
  - broken inheritance with one user;
  - an Entra group grant;
  - a site Members-group grant;
  - an organization sharing link;
  - "Everyone except external users".
- [ ] **Step 2: Run the probe and compare.** Run `npx tsx scripts/spikes/sharepoint-acl-probe.ts --site <id>` and
      compare each item's result with the site's "Manage access" panel, recorded as screenshots in the spike doc.
- [ ] **Step 3: Write the spike doc** with Q1–Q5 answers and the raw (redacted) JSON. If Q2(b) fails, B4 requires
      `MS_AUTH=certificate`. If Q4 is "yes", B6 can also react to delta; otherwise B6 is the only change path.
- [ ] **Step 4: Commit.** `git commit -m "docs(spike): SharePoint ACL readability under Sites.Selected"`

### Task B1: ACL storage and the contract

**Files:**

- Create: `packages/core/src/acl.ts` (+ test), `packages/db/drizzle/0029_document_acl.sql`,
  `packages/db/src/document-acl.ts` (+ `document-acl.live.test.ts`)
- Modify: `packages/core/src/types.ts:63` (`SourceDocument.acl?`), `packages/core/src/interfaces.ts:253`
  (`Connector.readAcl?`), `packages/db/src/schema.ts:115`, `packages/db/drizzle/meta/_journal.json`,
  `packages/db/src/document-upsert.ts:31,82-101`, `docs/architecture/DECISIONS.md` (D-39)

**Interfaces:**

- Produces:

```ts
// @rag/core acl.ts
export type AclReading =
  | { kind: "resolved"; principals: string[] }
  | { kind: "unreadable"; reason: string };
export function userPrincipal(oid: string): string; // "user:<oid>" (lower-cased GUID, validated)
export function groupPrincipal(oid: string): string; // "group:<oid>"
export function tenantPrincipal(tenantId: string): string; // "tenant:<tid>"
export interface CallerDirectoryFacts {
  groupIds: string[];
  tenantMember: boolean;
  tenantId: string;
}
export interface GroupResolver {
  resolve(oid: string): Promise<CallerDirectoryFacts>;
}
export class GroupResolutionError extends Error {}
// Connector (optional): readAcl?(externalId: string): Promise<AclReading>
// @rag/db document-acl.ts
export async function replaceDocumentAcl(
  tx: Db,
  documentId: string,
  reading: AclReading,
): Promise<void>;
export async function setSourcePermissionEnforcement(
  db: Db,
  sourceId: string,
  enabled: boolean,
): Promise<void>;
export async function listAclRefreshBatch(
  db: Db,
  sourceId: string,
  afterId: string | null,
  limit: number,
): Promise<{ id: string; externalId: string }[]>;
```

- Migration `0029_document_acl.sql` (`when: 1806000000000`):

```sql
CREATE TYPE acl_mode AS ENUM ('source', 'document');
ALTER TABLE documents ADD COLUMN acl_mode acl_mode NOT NULL DEFAULT 'source',
                      ADD COLUMN acl_synced_at timestamptz;
CREATE TABLE document_acl_entries (
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  principal   text NOT NULL,
  PRIMARY KEY (document_id, principal));
CREATE INDEX document_acl_entries_principal_idx ON document_acl_entries (principal);
```

- [ ] **Step 1: Write the failing tests.**
  - Core:
    - `userPrincipal rejects a non-GUID`.
    - `principals are lower-cased`.
  - Live:
    - `replaceDocumentAcl(resolved) sets mode document, replaces entries, stamps acl_synced_at`.
    - `replaceDocumentAcl(unreadable) leaves document mode with zero entries`.
    - `setSourcePermissionEnforcement(true) hides every existing document of the source and nulls sources.cursor`.
    - `setSourcePermissionEnforcement(false) returns them to source mode and deletes entries`.
    - `upsertDocument with acl replaces entries in the same transaction as the row`.
    - `upsertDocument without acl leaves acl_mode untouched`.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.** `upsertDocument(db, row, gate)` gains `row.acl?: AclReading` and calls
      `replaceDocumentAcl` inside its existing transaction. Add the D-39 record (see "Decisions this plan makes"),
      including the B0 answers.
- [ ] **Step 4: Run the tests to verify they pass.** Run the live tests with `TEST_DATABASE_URL`.
- [ ] **Step 5: Commit.** `git commit -m "feat(db): document ACL storage and enforcement modes"`

### Task B2: Enforce document ACLs on every read path

**Files:**

- Create: `packages/db/src/acl-enforcement.ts` (+ `acl-enforcement.live.test.ts`)
- Modify:
  - `packages/core/src/access-control.ts:51,168,447`
  - `packages/db/src/hybrid-search.ts:20,111,189-196`
  - `packages/db/src/label-enforcement.ts:99`
  - `packages/services/src/documents.ts:65`
  - `packages/rag/src/retrieval/retriever.ts:71`
  - `packages/db/src/queries.access-control.test.ts`

**Interfaces:**

- Consumes: B1's principal strings.
- Produces:
  - `AuthorizationScope` becomes `{ enforcedSourceIds: string[] | null; aclPrincipals: string[] | null }`. `null`
    means admin and no document-level filter. `[]` means only `source`-mode documents.
  - `ADMIN_SCOPE` is `{ enforcedSourceIds: null, aclPrincipals: null }`.
  - `principalToScope` returns `aclPrincipals: []` for every scoped principal. B3's async resolver fills it in.
  - `HybridSearchOptions.aclPrincipals: readonly string[] | null` is required.
  - `aclPredicate(principals: readonly string[] | null): SQL`.
  - `isDocumentReadableBy(db: Db, documentId: string, principals: readonly string[] | null): Promise<boolean>`.

- [ ] **Step 1: Write the failing live tests.**
  - `user principal sees the document granted to it`, paired with `another user sees nothing`.
  - `group principal sees a group-granted document`.
  - `scope without subject never matches document-mode rows`. This is Review Focus 3.
  - `admin (null) sees document-mode rows`.
  - `zero-entry document is visible to no scoped caller`.
  - `getDocumentById / download / download link refuse a document the caller cannot read` (services level).
  - `dense and sparse pools are filtered before LIMIT`. Seed 20 hidden chunks closer to the query than 5 visible
    ones; with `topK: 5`, assert 5 visible results.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement the predicate.** `aclPredicate` emits nothing for `null`, and otherwise
      `AND (doc.acl_mode = 'source' OR EXISTS (SELECT 1 FROM document_acl_entries e WHERE e.document_id = doc.id AND e.principal = ANY(${principals})))`.
      Append it to `mandatoryPreFilter` so it reaches both CTEs and the final SELECT. Keep `getChunksByOrdinals`
      reachable only from `hybridSearch` output, and add a comment saying so at `chunk-queries.ts:21`.
- [ ] **Step 4: Run the tests to verify they pass.** Then run `pnpm eval`. Expected: unchanged metrics for admin
      scope.
- [ ] **Step 5: Commit.** `git commit -m "feat(db): enforce per-document ACLs in search and document reads"`

### Task B3: Resolve caller groups server-side

**Files:**

- Create: `packages/connectors/src/microsoft/group-resolver.ts` (+ test), `packages/services/src/authz.ts` (+ test)
- Modify:
  - `packages/runtime/src/index.ts` (`CoreDeps.groupResolver?`)
  - `apps/api/src/routes/authz.ts:16`, `apps/mcp/src/transports/http.ts:77`
  - `packages/core/src/oidc-auth.ts:131` (set `subject` from the `oid` claim)
  - `apps/api/src/error-handler.ts` (map `GroupResolutionError` to 503)
  - config: `acl.enabled` (env `ACL_ENFORCEMENT`, default `false`), `acl.groupCacheSeconds`
    (env `ACL_GROUP_CACHE_SECONDS`, default `300`, max `900`)

**Interfaces:**

- Consumes: D1's `createTokenProvider`; B1's `GroupResolver`, `CallerDirectoryFacts`; B2's `AuthorizationScope`.
- Produces:
  - `createGraphGroupResolver(provider: TokenProvider, endpoints: GraphEndpoints, opts: { cacheSeconds: number }): GroupResolver`.
  - `resolveAuthorizationScope(principal: Principal, deps: { groupResolver?: GroupResolver }): Promise<AuthorizationScope>`.
    - Admin gives `ADMIN_SCOPE`.
    - A scoped principal without `subject`, or with `sharedScope`, gets `aclPrincipals: []`.
    - Otherwise the result is `[user:<oid>, ...group:<id>, tenant:<tid> if tenantMember]`.

- [ ] **Step 1: Write the failing tests.**
  - `resolves 250 groups across three pages` (fake Graph with `@odata.nextLink`). This is Review Focus 1.
  - `fails closed with GroupResolutionError on a 503`. This is Review Focus 4.
  - `serves from cache within cacheSeconds and refetches after`.
  - `guest users get no tenant principal`.
  - `OIDC principal carries subject from the oid claim`.
  - `API returns 503 with code group_resolution_failed`.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
  - Graph calls: `GET {graphBaseUrl}/users/{oid}/transitiveMemberOf/microsoft.graph.group?$select=id&$top=999`,
    following `@odata.nextLink`, and `GET {graphBaseUrl}/users/{oid}?$select=userType`.
  - The cache is an in-process `Map` with expiry.
  - Routes call `resolveAuthorizationScope` in place of `principalToScope`.
  - The runbook adds `GroupMember.Read.All` and `User.Read.All` (application) to the Graph app.
- [ ] **Step 4: Run the tests to verify they pass.**
- [ ] **Step 5: Commit.** `git commit -m "feat(services): resolve caller groups for document ACLs"`

### Task B4: Read SharePoint permissions at ingestion

**Files:**

- Create:
  - `packages/connectors/src/sharepoint/permissions.ts` (+ test)
  - `packages/connectors/src/sharepoint/site-groups.ts` (+ test)
- Modify:
  - `packages/connectors/src/sharepoint/index.ts:22,376-458` (option `readPermissions`, `toSourceDocument`, `readAcl`)
  - `packages/connectors/src/sharepoint/client.ts:24` (`GraphReader.getJson(urlOrPath, opts?: { headers?: Record<string, string> })`)
  - `packages/connectors/src/factory.ts`
  - `packages/core/src` SharePoint source-config schema (`enforcePermissions: boolean`, default `false`)

**Interfaces:**

- Consumes: D1's `TokenProvider`; B1's `AclReading` and principal helpers; B0's mapping table (Q3).
- Produces:
  - `readItemAcl(graph: GraphReader, siteGroups: SiteGroupExpander, driveId: string, itemId: string, opts: { tenantId: string; log? }): Promise<AclReading>`.
  - `parsePermissions(body: unknown, tenantId: string): { principals: string[]; siteGroupIds: string[] } | null`.
    It is pure and returns `null` on a malformed body.
  - `interface SiteGroupExpander { expand(siteWebUrl: string, groupId: number): Promise<string[] | null> }`.
    `null` means unresolvable. The production version is `createSiteGroupExpander(provider: TokenProvider)`, which
    requests the scope `https://{siteHost}/.default` and caches results per sync job.

- [ ] **Step 1: Write the failing tests.** The fixtures are B0's redacted JSON.
  - `maps grantedToV2.user to user:<oid> and grantedToV2.group to group:<oid>`.
  - `ignores sharing links with scope anonymous and organization`.
  - `maps link scope users via grantedToIdentitiesV2`.
  - `expands a siteGroup grant through the expander`.
  - `unresolvable siteGroup makes the whole reading unreadable`.
  - `HTTP 403 on permissions is unreadable, never resolved-empty`.
  - `timeout is unreadable`.
  - `readPermissions off leaves acl undefined`.
  - `readAcl fetches permissions without downloading content`. This asserts that `getBytes` is never called.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
  - Copy the `file-label.ts` pattern: 30 s timeout, and every failure becomes `unreadable`.
  - `toSourceDocument` sets `acl` when the source's `enforcePermissions` is true.
  - The principal mapping follows the B0 Q3 table.
- [ ] **Step 4: Run the tests to verify they pass.** Run `pnpm --filter @rag/connectors test`.
- [ ] **Step 5: Commit.** `git commit -m "feat(connectors): read SharePoint item permissions into ACL readings"`

### Task B5: Turning enforcement on, and shared conversations

**Files:**

- Modify:
  - `packages/services/src/sources.ts` (new `setPermissionEnforcement`)
  - `apps/api/src/routes/` (new `POST /sources/:id/permission-enforcement`, admin only)
  - `packages/core/src/internal-scope-auth.ts:12,28,77` (payload `shared?: true`; principal `sharedScope`)
  - `apps/teams-bot/src/scope.ts:80`, `apps/web/src/lib/scope-token.ts:15`
  - `docs/reference/API.md`

**Interfaces:**

- Consumes: B1's `setSourcePermissionEnforcement`; B3's `resolveAuthorizationScope`.
- Produces:
  - `setPermissionEnforcement(scope: AuthorizationScope, sourceId: string, enabled: boolean, deps): Promise<void>`.
    It is admin-only and enqueues a full sync.
  - `InternalScopeTokenPayload.shared?: true`.
  - `Principal` (scoped) gains `sharedScope?: true`.

- [ ] **Step 1: Write the failing tests.**
  - `shared channel scope excludes document-mode documents`. This is Review Focus 5.
  - `DM scope carries subject and no shared flag`.
  - `non-admin cannot toggle enforcement (403)`.
  - `enabling enforcement hides existing documents until the resync writes ACLs`.
  - `refuses enforcePermissions on a non-SharePoint source`.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.** In `mintScope`, set `shared: true` for any conversation kind other than `personal`,
      and for the unknown-kind fallback.
- [ ] **Step 4: Run the tests to verify they pass.**
- [ ] **Step 5: Commit.** `git commit -m "feat: enable per-source permission enforcement; shared scopes fail closed"`

### Task B6: Scheduled ACL refresh

**Files:**

- Create: `apps/worker/src/handlers/refresh-acls.ts` (+ test)
- Modify: worker job registration, config `acl.refreshCron` (env `ACL_REFRESH_CRON`, default `*/30 * * * *`),
  `env.example`

**Interfaces:**

- Consumes: B1's `listAclRefreshBatch` and `replaceDocumentAcl`; B4's `Connector.readAcl`.
- Produces: pg-boss job `refresh-acls` with payload `{ sourceId: string }`, scheduled for every source with
  `enforcePermissions`.

- [ ] **Step 1: Write the failing tests.**
  - `pages through document-mode documents 200 at a time`.
  - `writes unreadable on a Graph failure`. This fails closed: the document is hidden until the next refresh.
  - `skips a source whose enforcement was turned off mid-run`.
  - `logs one summary line with counts (marker acl.refresh.summary)`.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.** Register the job the same way as the docs-gap digest (an idempotent schedule upsert).
- [ ] **Step 4: Run the tests to verify they pass.**
- [ ] **Step 5: Commit.** `git commit -m "feat(worker): scheduled SharePoint ACL refresh"`

### Task B7: Access-list fidelity suite (Phase 2 gate)

**Files:**

- Create: `tests/e2e/src/specs/document-acl.spec.ts`
- Modify: `packages/test-fixtures` `FakeConnector` (per-document `acl` and `readAcl`), a fake `GroupResolver`,
  `docs/architecture/ARCHITECTURE.md`, `docs/reference/CONNECTORS.md`, `env.example`

**Interfaces:**

- Consumes: everything from B1–B6.

- [ ] **Step 1: Write the end-to-end specs.**
  - `user sees only documents granted to them or their groups across /search, /ask, get_document and download`.
  - `unassigned user sees nothing`.
  - `revoked grant hides the document after refresh-acls`. This is Review Focus 2.
  - `group membership removal takes effect after ACL_GROUP_CACHE_SECONDS`.
  - `answers never cite a document the asker cannot read` (asserts on `/ask` citations).
- [ ] **Step 2: Run them.** Run `pnpm e2e -- document-acl`. Expected: PASS.
- [ ] **Step 3: Update the docs.** Add the ACL section to `ARCHITECTURE.md` (it replaces "Not a permission/ACL
      system"), and the SharePoint permission setup to `CONNECTORS.md`.
- [ ] **Step 4: Commit.** `git commit -m "test(e2e): access-list fidelity suite for SharePoint ACLs"`

---

## Workstream E: Teams bot on the Microsoft 365 Agents SDK

### Task E1: Port to the Agents SDK

**Files:**

- Modify:
  - `apps/teams-bot/package.json` (remove `botbuilder`; add `@microsoft/agents-hosting`,
    `@microsoft/agents-activity`, `@microsoft/agents-hosting-express` and
    `@microsoft/agents-hosting-extensions-teams`, all at `1.10.2`)
  - `src/index.ts`, `src/bot.ts`, `src/auth.ts`, `src/cards.ts`, `src/config.ts`
  - every `*.test.ts` under `apps/teams-bot/src`, `apps/teams-bot/AGENTS.md`, `docs/architecture/DECISIONS.md` (D-42)

**Interfaces:**

- Produces:
  - `KbAgent extends AgentApplication<TurnState>`, constructed as
    `new KbAgent(deps: BotDeps, opts: { storage: Storage; authorization: ... })`.
  - `createServer(agent, authConfig): express.Express`, which mounts `authorizeJWT(authConfig)` before
    `POST /api/messages` and leaves `GET /health` unauthenticated.
  - `BotDeps` keeps its fields, including `storage`.
  - Config env:
    - `MICROSOFT_APP_ID` → `connections__serviceConnection__settings__clientId`
    - `MICROSOFT_APP_TENANT_ID` → `__tenantId`
    - `MICROSOFT_APP_PASSWORD` → `__clientSecret`, used only when `__authType=ClientSecret`
    - The default `authType` is `FederatedCredentials` with `__FICClientId` set to the `edge` identity's client id.
  - Use the exact casing from https://learn.microsoft.com/microsoft-365/agents-sdk/configure-authentication-msal.

- [ ] **Step 1: Port the tests first.** Keep every existing `bot.test.ts` behavior as a test, using the Agents SDK
      test harness. If the SDK ships no test adapter, build a minimal fake `TurnContext` in `src/test-support.ts`.
      Add these:
  - `POST /api/messages without a valid bearer token returns 401`.
  - `GET /health needs no token`.
  - `the stored original activity is resumed after signin/tokenExchange`. This replaces the pending-question
    stash; keep the stash only if this test shows the SDK does not resume the activity.
  - `TeamsInfo.getPagedMembers is called with (context, pageSize, continuationToken)`.
- [ ] **Step 2: Run them to verify they fail.** Run `pnpm --filter @rag/teams-bot test`.
- [ ] **Step 3: Implement.**
  - The SSO handler is `AgentApplication` user authorization, with `azureBotOAuthConnectionName` set to
    `BOT_OAUTH_CONNECTION_NAME` and `enableSso: true`.
  - Cards are built as `{ contentType: "application/vnd.microsoft.card.adaptive", content }` attachments, so they
    don't depend on a card factory.
  - `TurnContext.removeRecipientMention` becomes `activity.removeRecipientMention()`.
- [ ] **Step 4: Run the tests to verify they pass.** Then build the image:
      `pnpm --filter @rag/teams-bot deploy --prod <empty-dir>`, followed by the `catalog:` leak check.
- [ ] **Step 5: Update the infra.** The bot app registration gains a federated credential for the `edge`
      identity. `microsoft-app-password` is no longer emitted when `auth.bot.authType` is `FederatedCredentials`.
      Test: `no microsoft-app-password secret under FederatedCredentials`.
- [ ] **Step 6: Commit.** `git commit -m "feat(teams-bot): migrate to the Microsoft 365 Agents SDK"`

### Task E2: Durable state and more than one replica

**Files:**

- Modify: `apps/teams-bot/src/index.ts` (storage), `src/bot.ts:171,195,350-375` (history writes),
  `package.json` (`@microsoft/agents-hosting-storage-blob@1.10.2`), `infra/azure/src/app-specs/edge.ts:86-107`,
  `edge.test.ts:91`, the Terraform blob container `teams-bot-state`, and `docs/operations/AZURE-DEPLOYMENT.md:491-492`

**Interfaces:**

- Produces: `BlobsStorageV2("teams-bot-state", undefined, options, blobUrl, credential)` with
  `ManagedIdentityCredential({ clientId: AZURE_CLIENT_ID })` and the cloud profile's storage scope. History writes use
  expected-version conditions and retry up to 3 times on a conflict.

- [ ] **Step 1: Write the failing tests.**
  - `two agents sharing one storage keep both turns when they write history concurrently`.
  - `a duplicate signin/tokenExchange invoke delivered to a second instance answers once`.
  - Infra: `teams bot runs minReplicas 1, maxReplicas 3`.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.** Use the in-memory V2 storage for tests if the SDK provides one; otherwise write a
      versioned fake. Grant the `edge` identity Storage Blob Data Contributor on the container.
- [ ] **Step 4: Run the tests to verify they pass.**
- [ ] **Step 5: Commit.** `git commit -m "feat(teams-bot): durable versioned state; allow three replicas"`

### Task E3: Government (GCC High) configuration

**Files:**

- Modify: `apps/teams-bot/src/config.ts`, `infra/azure/src/app-specs/edge.ts` (`teamsBotEnv`),
  `infra/azure/terraform/infra/bot.tf`, `docs/operations/AZURE-DEPLOYMENT.md`

**Interfaces:**

- Consumes: C1's `azureEndpoints(...).botFramework` and `authorityHost`.

- [ ] **Step 1: Write the failing test.**
      `usgovernment sets AUTHORITY=https://login.microsoftonline.us/<tenant>, SCOPE=https://api.botframework.us and TOKEN_SERVICE_ENDPOINT from the profile`.
- [ ] **Step 2: Run it to verify it fails.**
- [ ] **Step 3: Implement.** Bot resources in GCC High are **unverified**. Under `usgovernment`, the settings refuse
      `features.teamsBot` unless `auth.bot.govAcceptance: true` is set.
- [ ] **Step 4: Run the test to verify it passes.**
- [ ] **Step 5: Run the acceptance check** in a GCC High tenant: sign in from Teams, ask, get an answer. Record the
      result and the confirmed token-service host in the runbook, then fix C1's `tokenService` value if it differs.
- [ ] **Step 6: Commit.** `git commit -m "feat(teams-bot): GCC High endpoints"`

---

## Workstream F: CI inside the VNet

### Task F1: Container Apps job runner

**Files:**

- Create:
  - `infra/azure/terraform/modules/ci-runner/{main.tf,variables.tf,outputs.tf}`
  - `infra/azure/terraform/infra/tests/ci_runner.tftest.hcl`
  - `infra/azure/runner/Dockerfile`
- Modify:
  - `infra/azure/src/settings.ts` (`ci: { runner: "github-hosted" | "vnet"; githubAppId?; githubInstallationId?; repo }`)
  - `infra/azure/terraform/infra/main.tf`
  - the `terraform_state_account_id` variable, plus a private endpoint for the state account (blob)
  - `docs/architecture/DECISIONS.md` (D-43)

**Interfaces:**

- Produces:
  - An event-triggered Container Apps job `rag-ci-runner` in the apps subnet, using a KEDA `github-runner` scale
    rule with labels `self-hosted,rag-vnet`.
  - A user-assigned identity `ci` holding the roles the deployer principal holds today.
  - GitHub App credentials (`github-app-key` in Key Vault) in place of a PAT.

- [ ] **Step 1: Write the failing Terraform tests.**
  - `runner job has no ingress`.
  - `scale rule type is github-runner with labels rag-vnet`.
  - `state account gets a private endpoint when ci.runner is vnet`.
  - TypeScript: `vnet runner requires githubAppId and githubInstallationId`.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
  - Check the scale rule's GitHub App metadata names against the KEDA `github-runner` scaler docs before writing
    them.
  - The image pins Terraform `1.17.3`, Node 22 and pnpm 9.12, and installs `az`.
  - Container Apps jobs and the scaler are **unverified** in Azure Government; the C4 sandbox deploy confirms them.
- [ ] **Step 4: Run the tests to verify they pass.**
- [ ] **Step 5: Commit.** `git commit -m "feat(infra): in-VNet GitHub Actions runner on Container Apps jobs"`

### Task F2: Workflows use the in-VNet runner without leases

**Files:**

- Modify:
  - `.github/workflows/azure-deploy.yml:27,149` (the `infra` and `apps` jobs)
  - `.github/workflows/azure-access-sweep.yml`
  - `infra/azure/src/deploy-infra.ts:334,386-415`, `infra/azure/src/deploy-apps.ts:333` (skip leases in the VNet)
  - `docs/operations/AZURE-DEPLOYMENT.md` §5, §12

**Interfaces:**

- Produces:
  - `leaseTargetsFor(phase: "infra" | "apps", inVnet: boolean): LeaseTarget[]` returns `[]` when `inVnet` is true.
  - The runner sets `RAG_RUNNER_IN_VNET=1`.
  - `runs-on: ${{ vars.RAG_RUNNER == 'vnet' && fromJSON('["self-hosted","rag-vnet"]') || 'ubuntu-latest' }}`.

- [ ] **Step 1: Write the failing tests.** `in-VNet infra phase opens no leases`, and
      `github-hosted phase still opens state and keyvault`.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
  - The `build` job stays on `ubuntu-latest` with its ACR lease until F3.
  - Bootstrap order goes in the runbook: the first infra apply uses leases, then switch `vars.RAG_RUNNER` to `vnet`.
- [ ] **Step 4: Run the tests to verify they pass.**
- [ ] **Step 5: Commit.** `git commit -m "ci: deploy from the in-VNet runner without opening leases"`

### Task F3: Image build inside the VNet (spike, then implement)

- [ ] **Step 1: Compare two options in a sandbox.**
  - (a) An ACR Tasks dedicated agent pool on the VNet subnet (`az acr agentpool create --subnet-id`, ACR Premium).
  - (b) Rootless BuildKit or Kaniko inside the runner job.
  - Record which works with ACR public access off, and whether it is available in Azure Government. Write the
    result into D-43.
- [ ] **Step 2: Move the build job.** Write a test that the `build` job opens no ACR lease, then move the job to the
      chosen option.
- [ ] **Step 3: Remove the leases.** Delete the ACR lease from the workflow. Leases remain only for operators.
- [ ] **Step 4: Commit.** `git commit -m "ci: build images inside the VNet"`

---

## Acceptance (after all tasks, against real tenants and subscriptions)

1. **Commercial sandbox** (`complianceMode: strict`, `cloud.azure: public`):
   - The B7 suite passes against a real SharePoint site with six permission patterns.
   - Revoking a user's access hides the document within one `ACL_REFRESH_CRON` interval.
   - No `ms-client-secret`, `microsoft-app-password` or Postgres password exists in Key Vault.
   - The deploy workflow runs with zero lease tags created.
2. **Azure Government sandbox** (`usgovvirginia`, `m365: gcchigh`):
   - Infra applies with the Gov zones.
   - An upload is embedded with `text-embedding-3-large` (`DataZoneStandard`) and answered.
   - The C4 and E3 items marked unverified are recorded as confirmed or corrected.
3. **Architecture record:** update `research/enterprise-ai-platform/ARCHITECTURE.md` §6.2. The retrieval-service row
   records pgvector with document ACLs as the decision, with the reason: AI Search's SharePoint ACL indexer is not
   supported in tenants with Conditional Access. This edit is in the research repo and outside this plan's commits.
