---
title: Azure OpenAI embeddings
status: current
last_verified: 2026-10-26
verified_against: 9417296
answers: How to set up EMBEDDING_PROVIDER=azure-openai (the default) end to end — the Azure resource, the env, the eval, switching an existing corpus, and the strict approval record — how the default azure-openai generator shares that resource, and what each startup or runtime error means.
read_when: Embedding with Azure OpenAI for the first time, switching a corpus to or from it, preparing a strict deployment on it, or debugging an Azure embedding error.
supersedes: []
code:
  [
    packages/core/src/config.ts,
    packages/core/src/azure-approval.ts,
    packages/rag/src/embeddings/factory.ts,
    packages/rag/src/embeddings/azure-openai.ts,
    packages/rag/src/embeddings/query-sensitive-screen.ts,
    scripts/reembed-chunks.ts,
  ]
---

# Azure OpenAI embeddings

`EMBEDDING_PROVIDER=azure-openai` embeds with `text-embedding-3-large` at 768 dimensions, deployed in your own
Azure subscription. It is the default: an unset or empty `EMBEDDING_PROVIDER` means `azure-openai`, and startup
fails naming any missing `AZURE_OPENAI_*` variable. `env.example` and `docker/compose.prod.yml` also default
generation to the same resource (`GENERATION_PROVIDER=azure-openai`, `GENERATION_MODEL=gpt-5.4-mini`). This page is
the setup procedure.

> **Breaking: upgrading a non-Azure Docker Compose deployment.** `docker/compose.prod.yml` now defaults
> `GENERATION_PROVIDER` to `azure-openai`. A Gemini, OpenAI, Claude or local deployment that sets only
> `EMBEDDING_PROVIDER` must now set `GENERATION_PROVIDER` explicitly: to its own generation provider, or to empty
> (`GENERATION_PROVIDER=`) for search-only. Otherwise api and mcp refuse to start with
> `GENERATION_PROVIDER=azure-openai requires: AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_VERSION. …` (the worker is
> unaffected). Deployments that already set `GENERATION_PROVIDER` need no change.

## 1. What you get

The provider runs in one of two modes:

- **Dev / eval (`COMPLIANCE_MODE=none`).** It needs only the env in section 3. No approval record is read and no
  question screening is applied. Use it to evaluate, and for corpora with no client data.
- **Client data (`COMPLIANCE_MODE=strict`).** It stays locked until both compliance files pass: a
  `vendor-dpa-<vendor>.md` and the vendor approval record `vendor-azure-openai.json` (section 7). Once open, every
  search/ask question is screened for sensitive data (the deployment's `SENSITIVE_PATTERN_SETS`) before it is
  embedded, and blocked on any match. Documents are screened at ingestion.

## 2. Azure setup

1. Create an **Azure OpenAI** resource in a US region.
2. Deploy **`text-embedding-3-large`** with deployment type **Standard** (`standard`) or **Data Zone Standard**
   (`datazone-us`). **Global Standard** (`global`) is accepted for dev only; strict refuses it, because a global
   deployment may process data outside the US.
3. Note the **deployment name** you chose. It goes in `AZURE_OPENAI_EMBEDDING_DEPLOYMENT`.
4. From the resource's _Keys and Endpoint_ page, copy the **endpoint** and **Key 1**. Use the scheme and host only
   (`https://<resource>.openai.azure.com`). The provider appends `/openai` itself, so an endpoint that already ends
   in `/openai` sends calls to `/openai/openai/...`.
5. API version: tested with **`2024-10-21`**.
6. Region: use the lowercase programmatic name (`eastus2`, not `East US 2`). For client data it must be on
   `US_AZURE_REGIONS` in `packages/core/src/azure-approval.ts`, currently `eastus`, `eastus2`, `northcentralus`,
   `southcentralus`, `westus`, `westus3`. That list is maintained by hand. Check Azure's model-availability table
   for your region and deployment type before relying on it.
7. Capacity: the deployment's quota sets its requests per minute (RPM). Set `EMBEDDING_REQUESTS_PER_MINUTE` below
   that RPM so bulk ingestion paces itself instead of hitting the limit. 429 and 5xx responses are retried with
   backoff (`EMBEDDING_MAX_RETRIES`, default 5), but retries don't help against a burst you cause yourself.
8. **Client data only:** apply for modified abuse monitoring on the resource and confirm that content logging is
   off. Keep the approval reference and date; they go in the approval record.

## 3. Configure rag-system

Set the same values on **rag-api, rag-mcp and rag-worker**. Each one builds the embedder through `buildCoreDeps`
and, under strict mode, runs the approval check at startup. `web` and `teams-bot` call the HTTP API and need none
of this.

```bash
EMBEDDING_PROVIDER=azure-openai
EMBEDDING_MODEL=text-embedding-3-large      # env.example's value; any non-empty value wins over the default
EMBEDDING_DIMENSIONS=768                    # must match the vector(768) column and the approval record
AZURE_OPENAI_ENDPOINT=https://<resource>.openai.azure.com   # https only; scheme + host only
AZURE_OPENAI_EMBEDDING_DEPLOYMENT=<deployment-name>
AZURE_OPENAI_API_VERSION=2024-10-21
AZURE_OPENAI_REGION=eastus2                 # lowercase programmatic name
AZURE_OPENAI_DEPLOYMENT_TYPE=standard       # standard | datazone-us | global (global refused under strict mode)
AZURE_OPENAI_AUTH=api-key                   # api-key (default) | managed-identity
AZURE_OPENAI_API_KEY=<key>                  # secret; api-key mode only
# AZURE_CLIENT_ID=<client id>               # managed-identity mode: user-assigned identity; unset = system-assigned
EGRESS_ALLOWED_HOSTS=<host of AZURE_OPENAI_ENDPOINT>   # also covers azure-openai generation; add any other generation host
GENERATION_PROVIDER=azure-openai            # env.example default; same endpoint, API version, key and auth as above
GENERATION_MODEL=gpt-5.4-mini               # also the deployment name unless the next line is set
# AZURE_OPENAI_GENERATION_DEPLOYMENT=<deployment-name>
# GENERATION_API_KEY=<key>                  # gemini/openai/claude only; azure-openai refuses a value that differs from AZURE_OPENAI_API_KEY
# strict only:
# COMPLIANCE_MODE=strict
# CONTENT_SCAN_PROVIDER=ollama              # anything but none; see env.example
# AZURE_OPENAI_APPROVAL_FILE=<path>         # optional; default docs/compliance/vendor-azure-openai.json, relative to the working directory (/app in containers)
```

Why each non-obvious line is there:

- **`EMBEDDING_MODEL`.** When unset or empty, the model defaults to `text-embedding-3-large` for this provider, and
  `env.example` ships that value. Any non-empty value wins, so an env carried over from another provider (for
  example `EMBEDDING_MODEL=gemini-embedding-001`) must be updated. Calls still reach the right model, because Azure
  routes by deployment name. The harm is the label: chunks are stamped `gemini-embedding-001`, so search (which
  filters on the stamped model) misses correctly stamped rows. Under strict mode, the approval check also fails on
  `model`.
- **`EGRESS_ALLOWED_HOSTS`.** The embedder checks its host against this list before every call, and an empty list
  blocks everything. Add the endpoint's host, e.g. `myresource.openai.azure.com`.
- **Generation on the same resource.** `GENERATION_PROVIDER=azure-openai` uses `AZURE_OPENAI_ENDPOINT`,
  `AZURE_OPENAI_API_VERSION`, `AZURE_OPENAI_AUTH` and `AZURE_CLIENT_ID` from above. Deploy the generation model on the
  resource; its deployment name is `AZURE_OPENAI_GENERATION_DEPLOYMENT` if set, else `GENERATION_MODEL`. The key is
  `AZURE_OPENAI_API_KEY`, and in api-key mode startup fails without it; startup also refuses a
  `GENERATION_API_KEY` that differs from it (and any value under managed identity), so a leftover Gemini/OpenAI
  key never reaches Azure. The API version is
  `AZURE_OPENAI_GENERATION_API_VERSION` if set, else `AZURE_OPENAI_API_VERSION`; GPT-5-series deployments may need a
  newer version than the embedder's tested `2024-10-21`. Set `GENERATION_PROVIDER=` (empty) to run search-only. Requests send `max_completion_tokens` and no temperature, because
  GPT-5-series reasoning models reject `temperature`/`max_tokens`; `GENERATION_MAX_OUTPUT_TOKENS` defaults to 16000
  and the reasoning tokens share it. `GENERATION_BASE_URL` is refused with `azure-openai`; a self-hosted generator
  uses `GENERATION_PROVIDER=openai` with `GENERATION_BASE_URL` ([LOCAL-GENERATION.md](LOCAL-GENERATION.md)).
  Generation stays opt-in in code: with `GENERATION_PROVIDER`/`GENERATION_MODEL` unset, `/ask` is off. Under
  strict, generation must also be covered by the approval record's `generation` block (section 7).
- **Safety stops.** When a provider's safety system ends an answer (Azure/OpenAI `finish_reason: "content_filter"`,
  Gemini `SAFETY`-class finish reasons or a blocked prompt, Claude `stop_reason: "refusal"`), the answer carries a
  visible notice instead of passing as complete, and the service logs `marker: "generation.content_filtered"`. A
  prompt that Azure's content filter rejects outright (HTTP 400, error code `content_filter`) is handled the same way:
  the answer is the notice alone, not a failed request. OpenAI's API gets the same treatment when it returns that
  shape. If Azure or OpenAI reports a normal finish but returns no answer text, the request fails with
  `GENERATION_INCOMPLETE` instead of returning a blank answer (section 8).
- **`GENERATION_API_KEY` for other vendors.** Generation inherits the embedding key only when both name the same
  vendor (`packages/core/src/generation-credentials.ts`). With `azure-openai` embeddings, a Gemini, OpenAI or Claude
  generator gets no key unless `GENERATION_API_KEY` is set. It is then disabled with only a startup warning, and
  `/ask` returns `503 GENERATION_NOT_CONFIGURED`. A self-hosted generator (`GENERATION_BASE_URL`) needs no key.
- **`AZURE_OPENAI_AUTH`.** `api-key` (the default; empty counts as unset) sends `AZURE_OPENAI_API_KEY` in an
  `api-key` header. `managed-identity` sends an Entra bearer token from the workload's managed identity instead, for
  resources with key auth disabled; `AZURE_OPENAI_API_KEY` must then be unset or empty, and startup refuses a
  value (as it does `GENERATION_API_KEY`) rather than silently ignoring it. The identity is the
  user-assigned one whose client id is in `AZURE_CLIENT_ID`, or the system-assigned one when that is unset, and it
  needs the **Cognitive Services OpenAI User** role on the Azure OpenAI resource. The token (scope
  `https://cognitiveservices.azure.com/.default`) is cached and refreshed before expiry; a token failure fails the
  embed with an `EmbeddingError` that omits the identity endpoint's error text. Before serving, api, mcp and
  worker request one token and refuse to start if that fails, naming `AZURE_CLIENT_ID`. This catches a wrong client id or an identity not assigned to the workload, but not a missing role: Entra issues the token regardless, and the role is checked only when it is used, so a missing role surfaces as `401`/`403` on the first embed or answer. Any other value fails startup naming `AZURE_OPENAI_AUTH`. Auth mode does not change
  the vectors, so switching it needs **no re-embed**.

**Docker Compose:** `docker/compose.prod.yml` defaults `EMBEDDING_PROVIDER` to `azure-openai` and passes the
`AZURE_OPENAI_*` variables (including `AZURE_OPENAI_AUTH`) and `AZURE_CLIENT_ID` through to api, mcp and worker,
plus `EMBEDDING_REQUESTS_PER_MINUTE`, `EMBEDDING_MAX_RETRIES` and `CONTENT_SCAN_*`. It also passes
`GENERATION_PROVIDER` (default `azure-openai`), `GENERATION_MODEL` (default `gpt-5.4-mini`),
`AZURE_OPENAI_GENERATION_DEPLOYMENT`, `GENERATION_API_KEY` and `GENERATION_BASE_URL` to api and mcp. Empty values
count as unset. For client data on compose, see the checklist in section 7.

**On another container platform:** set the same variables on the api, mcp and worker services. Keep
`AZURE_OPENAI_API_KEY` and any `GENERATION_API_KEY` as secrets. With `AZURE_OPENAI_AUTH=managed-identity`, assign the
identity to all three services and grant it the role above. On Azure Container Apps, the deploy CLI sets all of this; see
[AZURE-DEPLOYMENT.md](AZURE-DEPLOYMENT.md).

## 4. Smoke check

1. Boot the API with the env above and check that `/health` returns 200.
2. Run one search. Any search will do; the point is that it embeds a question:

   ```bash
   curl -sS -X POST "$API/search" -H "Authorization: Bearer $TOKEN" \
     -H "Content-Type: application/json" -d '{"query":"test"}'
   ```

3. **For client data,** record the `model` string Azure returns, because the approval record must match it. The
   rag-system API doesn't expose it, so ask Azure directly:

   ```bash
   curl -sS "$AZURE_OPENAI_ENDPOINT/openai/deployments/$AZURE_OPENAI_EMBEDDING_DEPLOYMENT/embeddings?api-version=$AZURE_OPENAI_API_VERSION" \
     -H "api-key: $AZURE_OPENAI_API_KEY" -H "Content-Type: application/json" \
     -d '{"input":"test","dimensions":768}' | jq '{model, length: (.data[0].embedding | length)}'
   ```

   `length` must be 768. If `model` is not exactly `text-embedding-3-large`, put the returned string in the record's
   `responseModel`.

## 5. Evaluate before switching

`pnpm eval` uses a deterministic fake embedder. It guards against regressions and says nothing about Azure.

1. **Real retrieval eval.** Run against the local docker database. The runner **truncates** its target database
   (`E2E_DATABASE_URL`, else `DATABASE_URL`, else `postgres://rag:rag@localhost:5432/rag`), and
   `tests/e2e/src/helpers/db.ts` refuses any non-local host unless `E2E_ALLOW_REMOTE_TRUNCATE=1` is set. It
   wipes your local dev corpus, so don't point it at a database you want to keep.

   ```bash
   pnpm docker:up
   EMBEDDING_PROVIDER=azure-openai EMBEDDING_MODEL=text-embedding-3-large EMBEDDING_DIMENSIONS=768 \
     AZURE_OPENAI_ENDPOINT=... AZURE_OPENAI_EMBEDDING_DEPLOYMENT=... AZURE_OPENAI_API_VERSION=2024-10-21 \
     AZURE_OPENAI_REGION=eastus2 AZURE_OPENAI_DEPLOYMENT_TYPE=standard AZURE_OPENAI_API_KEY=... \
     EGRESS_ALLOWED_HOSTS=<resource>.openai.azure.com API_TOKENS=placeholder pnpm eval:real
   ```

   `API_TOKENS` can be any non-empty value. `loadConfig` validates the API settings even for scripts, and without
   it the run fails with a `ZodError` on `api.tokens`.

   Run it the same way with `EMBEDDING_PROVIDER=gemini` (and `local`) to get the baseline.

2. **Gold set.** Run `pnpm eval:gold` against an API serving an Azure-embedded **copy** of the real corpus
   (section 6 on a copy, never the live database). It reads `GOLD_API_URL` and `GOLD_API_TOKEN`, calls `/ask`, so
   generation must be working, and refuses to run while the gold set is empty
   ([EVAL-GOLD-SET-GUIDE.md](../evaluation/EVAL-GOLD-SET-GUIDE.md)).

**Acceptance bar:**

- On `eval:real`, recall@5 within 2 percentage points of Gemini. The runner prints recall as a percentage.
- On `eval:real`, MRR within 0.02 of Gemini.
- On `eval:gold`, no worse than local.

## 6. Switch an existing corpus

Embeddings are immutable per (provider, model, dimensions). A query vector from one model is meaningless against
document vectors from another, so the switch is a full re-embed. Never serve a corpus with mixed providers.

**Plan for downtime.** Dense search only considers chunks stamped with the running embedder's provider and model
(`packages/db/src/hybrid-search.ts`). Between the start of the re-embed and the redeploy, results thin out:

- The old services lose each chunk as it is rewritten.
- The new services miss each chunk not yet rewritten.

Use a maintenance window and stop api and mcp too, or accept degraded search until the redeploy.

1. **Back up** the database (see BACKUP-AND-RECOVERY.md if you have it).
2. **Pause ingestion.** Stop the worker so no new chunks are written with the old provider mid-switch.
3. **Re-embed from the repo root**, with the Azure env (section 3), `DATABASE_URL`, `API_TOKENS` and the same
   `COMPLIANCE_MODE` the services will run with. `API_TOKENS` can be any non-empty value, because `loadConfig`
   validates the API settings even for scripts.

   ```bash
   API_TOKENS=placeholder node_modules/.bin/tsx scripts/reembed-chunks.ts
   ```

   Prerequisites:
   - Packages are built (`pnpm install && pnpm -r build`).
   - `EGRESS_ALLOWED_HOSTS` contains the Azure endpoint host.
   - Under strict mode, two more:
     - `CONTENT_SCAN_PROVIDER` is not `none`. The script only checks the setting; it never builds or contacts the
       scanner.
     - Both compliance files are in `<repo-root>/docs/compliance/`.

   Don't use `pnpm --filter @rag/scripts exec`. It runs in `scripts/`, and the strict checks (the DPA file
   and the default approval-record path) resolve against the working directory. The script sends one request per
   chunk and rewrites rows in place. It isn't atomic: if it stops partway, the corpus is mixed until you re-run it.
   It is idempotent, so re-running is safe.

   `scripts/reembed-and-stream.sh` wraps this step plus a local `/ask/stream` smoke test, for **dev only**:
   - It defaults both providers to `azure-openai` (generation `gpt-5.4-mini`), so the Azure endpoint host in
     `EGRESS_ALLOWED_HOSTS` covers both steps. With `GENERATION_PROVIDER=gemini` the smoke step also needs
     `generativelanguage.googleapis.com` there.
   - Its smoke step can't pass under strict mode, because the API it boots runs from `apps/api`, where the
     compliance paths don't resolve.

   **On a hosted deployment:**
   - Pause the worker (scale it to zero replicas or stop its service).
   - Run the re-embed from a local checkout, against the production database's URL. The worker image
     carries neither `scripts/` nor `tsx`.
   - Set the TLS mode with `DATABASE_SSL=no-verify` or `?sslmode=no-verify` in the URL; `reembed-chunks.ts` honours
     either, and the URL wins if both are set. Against a self-signed certificate use `no-verify`;
     `require` fails the connection (see the Database notes in `env.example`). `no-verify` encrypts the connection but does not authenticate the server, and the re-embed
     reads every chunk's text over it. Once client data is in the corpus, run it only from a trusted network,
     and never over a public network you don't control.

4. **Redeploy api, mcp and worker together** with the new env.
5. **Verify** that every chunk carries the new provider and model:

   ```sql
   select embedding_provider, embedding_model, count(*) from chunks group by 1, 2;
   ```

   Expect exactly one row: `azure-openai | text-embedding-3-large`.

**Rollback:** restore the backup, or re-embed again with the previous provider's env and redeploy.

## 7. Client data

1. **Write both files.** Keep them out of git: `docs/compliance/*` is gitignored except `README.md`.
   - `vendor-dpa-<vendor>.md` (e.g. `vendor-dpa-microsoft.md`). Startup checks only that a file with this name
     exists; its content is your record of the signed DPA.
   - `vendor-azure-openai.json`, from the template below. It covers `azure-openai` embeddings (the top-level
     `deployment`, `model`, `dimensions`, `deploymentType` fields), `azure-openai` generation (the `generation`
     block), or both. Each provider set to `azure-openai` needs its part; with `local` embeddings and Azure
     generation, omit the embedding fields.
2. **Deliver both into every api, mcp and worker container** through a volume mounted at `/app/docs/compliance`.
   The services run with `WORKDIR /app` (`apps/{api,mcp,worker}/Dockerfile`), so the default paths resolve and
   `AZURE_OPENAI_APPROVAL_FILE` can stay unset. If you set it, a relative path resolves against the working
   directory. The volume replaces the image's own `docs/compliance`.
3. Set `COMPLIANCE_MODE=strict` and a `CONTENT_SCAN_PROVIDER` other than `none`.
4. **Egress.** Under strict mode, `EGRESS_ALLOWED_HOSTS` holds exactly these hosts:
   - **The Azure endpoint host.** It must be covered by the DPA on file.
   - **The self-hosted content scanner's host** (`CONTENT_SCAN_BASE_URL`). It is required on the worker, which
     checks it at boot. It needs no DPA, because strict refuses a scanner that is not self-hosted.
   - **Generation, one of three options.** `azure-openai` generation on the same resource (the default) needs no
     further host. Otherwise either the hosted generation vendor's host, which needs its own `vendor-dpa-*.md`, or
     a self-hosted generator's host ([LOCAL-GENERATION.md](LOCAL-GENERATION.md)).
   - **The object store's host**, when `OBJECT_STORE_PROVIDER` is not `none`. Every app checks it at boot and
     refuses to start without it; which host to list is in the object-storage section of `env.example`.

   `env.example` ships `EGRESS_ALLOWED_HOSTS` empty; add nothing beyond these cases.

5. **Re-certify by `reviewDue`.** The date is checked only at startup:
   - A warning appears from 30 days before.
   - Once the date has passed, a service that is already running keeps running.
   - The next restart or redeploy is refused.

**Strict on compose** (`docker/compose.prod.yml`):

- Set `CONTENT_SCAN_PROVIDER` (passed to api, mcp and worker). `loadConfig` refuses `none` on all three.
- Point the worker's `CONTENT_SCAN_BASE_URL` and `CONTENT_SCAN_MODEL` at a self-hosted scanner. Compose defines
  no scanner service, so add one or point at an existing host on your network.
- Add the scanner host to `EGRESS_ALLOWED_HOSTS`. The worker checks it at boot.
- Uncomment the commented `/app/docs/compliance` volume on api, mcp and worker.
- The images run as `USER node`, so the files must be readable by that uid.
- For self-hosted generation, set `GENERATION_BASE_URL` (passed to api and mcp).

**On another container platform:**

- Attach one volume per service (api, mcp, worker), mounted at `/app/docs/compliance`.
- Populate each volume with both files.
- A git-built image can't carry the files: `docs/compliance/*` is gitignored, and `.dockerignore` drops the JSON.
- If the platform mounts volumes as root, make the files world-readable (`chmod 644`) for uid `node` rather
  than running the whole service as root to read two files.

Approval record template (placeholders only):

```json
{
  "vendor": "Microsoft",
  "service": "Azure OpenAI",
  "dpa": { "reference": "<DPA reference>", "date": "YYYY-MM-DD" },
  "endpoint": "https://<resource>.openai.azure.com",
  "deployment": "<deployment-name>",
  "model": "text-embedding-3-large",
  "dimensions": 768,
  "region": "eastus2",
  "deploymentType": "standard",
  "responseModel": "<optional: exact model string Azure returns>",
  "generation": {
    "deployment": "<generation deployment name>",
    "model": "gpt-5.4-mini",
    "deploymentType": "datazone-us"
  },
  "modifiedAbuseMonitoring": {
    "reference": "<approval reference>",
    "date": "YYYY-MM-DD",
    "contentLogging": false
  },
  "disclosureBasis": {
    "kind": "exception",
    "citation": "<regulation cited>",
    "opinion": "<opinion reference>"
  },
  "approvals": [
    { "role": "partner", "name": "<name>", "date": "YYYY-MM-DD" },
    { "role": "counsel", "name": "<name>", "date": "YYYY-MM-DD" },
    { "role": "qualified-individual", "name": "<name>", "date": "YYYY-MM-DD" }
  ],
  "reviewDue": "YYYY-MM-DD"
}
```

Rules the check enforces (`checkAzureApproval` in `packages/core/src/azure-approval.ts`):

- `disclosureBasis` is either the exception form above or `{ "kind": "consent", "procedure": "<procedure reference>" }`.
- `approvals` holds exactly one entry for each of `partner`, `counsel` and `qualified-individual`. No other role
  is accepted.
- Every date is a real `YYYY-MM-DD` calendar date, and `reviewDue` is not in the past.
- `endpoint` is compared by host. `deployment`, `region`, `deploymentType`, `model` and `dimensions` must equal the
  env exactly.
- `region` must be on `US_AZURE_REGIONS`, and `deploymentType` must not be `global`.
- `responseModel` is optional and defaults to `model`. Every Azure response's `model` must equal it. A mismatch
  fails at the first embed, not at startup.
- Omit `responseModel` rather than leaving the placeholder in place.

Generation (`checkAzureGenerationApproval`, same file) runs when `GENERATION_PROVIDER=azure-openai`. It applies the
same `endpoint`, `modifiedAbuseMonitoring`, `disclosureBasis`, `approvals` and `reviewDue` rules, plus:

- `region` must be on `US_AZURE_REGIONS`. Generation has no region setting, so it is not compared to
  `AZURE_OPENAI_REGION`; with `local` embeddings nothing else checks it, so record the resource's real region.
- `generation.deployment` must equal the generation deployment (`AZURE_OPENAI_GENERATION_DEPLOYMENT`, else the
  generation model), and `generation.model` must equal the generation model (`GENERATION_MODEL`, default
  `gpt-5.4-mini`).
- `generation.deploymentType` must not be `global`. Like `region`, it has no live setting to compare against.
- The record has one `endpoint`, so generation and embeddings must use the same Azure OpenAI resource.
- The check runs when a service builds its generator at startup. A failure stops startup; it does not disable
  generation.
- Under strict mode, startup also refuses any other generation provider whose `GENERATION_BASE_URL` is an Azure
  OpenAI host (`*.openai.azure.com`, `*.cognitiveservices.azure.com`, `*.services.ai.azure.com`). Reaching the
  resource through `openai` would skip this check.

## 8. Troubleshooting

Messages are quoted from the code. The API returns most embedding failures as `502 EMBEDDING_ERROR` with a generic
body, and the full message is in the service log. Egress blocks are the exception: they return
`503 EGRESS_BLOCKED` with the message.

| Message                                                                                                                                      | Cause                                                                                                                                                                                                       | Fix                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EMBEDDING_PROVIDER=azure-openai requires: <names>`                                                                                          | Startup: the listed variables are unset or empty on this service.                                                                                                                                           | Set them on api, mcp and worker alike.                                                                                                                                                                                |
| `AZURE_OPENAI_ENDPOINT must be an https:// URL`                                                                                              | Startup: the endpoint is not a parseable `https://` URL.                                                                                                                                                    | Use `https://<resource>.openai.azure.com`.                                                                                                                                                                            |
| `AZURE_OPENAI_DEPLOYMENT_TYPE must be one of: standard, datazone-us, global`                                                                 | Startup: any other value, including capitalised ones.                                                                                                                                                       | Use one of the three lowercase values.                                                                                                                                                                                |
| `AZURE_OPENAI_API_KEY required for azure-openai provider`                                                                                    | Startup: no key on this service.                                                                                                                                                                            | Set `AZURE_OPENAI_API_KEY`.                                                                                                                                                                                           |
| `Embedding dimension mismatch: … vector(768) …`                                                                                              | Startup: `EMBEDDING_DIMENSIONS` is not 768.                                                                                                                                                                 | Set `EMBEDDING_DIMENSIONS=768`.                                                                                                                                                                                       |
| `COMPLIANCE_MODE=strict requires a signed DPA document at docs/compliance/vendor-dpa-<vendor>.md. …`                                         | Startup, strict: no `vendor-dpa-*.md` in `docs/compliance/` under the working directory.                                                                                                                    | Mount the compliance volume at `/app/docs/compliance` (section 7). Locally, run from the repo root.                                                                                                                   |
| `COMPLIANCE_MODE=strict requires CONTENT_SCAN_PROVIDER to be configured …`                                                                   | Startup, strict: `CONTENT_SCAN_PROVIDER` is `none` or unset.                                                                                                                                                | Configure the content scanner (`env.example`). On compose, add `CONTENT_SCAN_*` to the services.                                                                                                                      |
| `COMPLIANCE_MODE=strict requires EMBEDDING_PROVIDER=local or azure-openai (with a passing approval record), but provider is "<provider>". …` | Startup, strict: `gemini` or `openai` selected.                                                                                                                                                             | Switch to `azure-openai` (or `local`).                                                                                                                                                                                |
| `Azure OpenAI vendor approval record is missing or unreadable`                                                                               | Startup, strict: no file at `AZURE_OPENAI_APPROVAL_FILE` or the default path, or no read access.                                                                                                            | Check the volume mount and the path; a relative path resolves against the working directory.                                                                                                                          |
| `Azure OpenAI vendor approval record is not valid JSON`                                                                                      | Startup, strict: the file does not parse.                                                                                                                                                                   | Fix the JSON (trailing commas, comments).                                                                                                                                                                             |
| `Azure OpenAI vendor approval record failed validation: <fields>`                                                                            | Startup, strict: each listed field is missing, malformed or doesn't match the env.                                                                                                                          | See below. Field names only, never values.                                                                                                                                                                            |
| `Azure OpenAI vendor approval record does not cover generation: <fields>`                                                                    | Startup, strict, `GENERATION_PROVIDER=azure-openai`: the record has no `generation` block, or a listed field doesn't match.                                                                                 | Add or fix the `generation` block (section 7). `generation` alone means the block is missing.                                                                                                                         |
| `Azure OpenAI approval record reviewDue is within 30 days; schedule the review.`                                                             | Startup warning, strict.                                                                                                                                                                                    | Re-certify and update `reviewDue` before it passes.                                                                                                                                                                   |
| `Outbound call to "<host>" blocked — not in EGRESS_ALLOWED_HOSTS. …`                                                                         | First embed (`503 EGRESS_BLOCKED` from the API): the endpoint host is not on the allow-list, or the list is empty.                                                                                          | Add the host. Under strict mode, only with a DPA on file.                                                                                                                                                             |
| `Outbound call to "<scanner host>" blocked — not in EGRESS_ALLOWED_HOSTS. …`                                                                 | Worker startup: the scanner host is not on the allow-list. The worker checks it when it builds the scanner.                                                                                                 | Add the `CONTENT_SCAN_BASE_URL` host.                                                                                                                                                                                 |
| `CONTENT_SCAN_BASE_URL is required for CONTENT_SCAN_PROVIDER=<provider>`                                                                     | Worker startup: scanner enabled without a base URL.                                                                                                                                                         | Set `CONTENT_SCAN_BASE_URL` on the worker.                                                                                                                                                                            |
| `CONTENT_SCAN_MODEL is required for CONTENT_SCAN_PROVIDER=<provider>`                                                                        | Worker startup: scanner enabled without a model.                                                                                                                                                            | Set `CONTENT_SCAN_MODEL` on the worker.                                                                                                                                                                               |
| `COMPLIANCE_MODE=strict requires CONTENT_SCAN_BASE_URL to be self-hosted infrastructure (got "<url>"). …`                                    | Worker startup, strict: the scanner URL is not loopback, a private network, `*.internal` or a service name.                                                                                                 | Point it at a self-hosted scanner.                                                                                                                                                                                    |
| `ZodError` with path `["api","tokens"]`, `Too small: expected array to have >=1 items`                                                       | Startup of a script (re-embed, `eval:real`): `API_TOKENS` is unset. `loadConfig` validates it even for scripts.                                                                                             | Set `API_TOKENS` to any non-empty value.                                                                                                                                                                              |
| `ZodError` with path `["embedding","dimensions"]`, `Too small: expected number to be >0`                                                     | Startup: `EMBEDDING_DIMENSIONS` is set but empty (it parses to 0).                                                                                                                                          | Set `EMBEDDING_DIMENSIONS=768`, or remove the variable.                                                                                                                                                               |
| `Azure OpenAI response model did not match the expected model`                                                                               | First embed, strict: Azure's response `model` differs from `responseModel` (or `model`).                                                                                                                    | Check the string (section 4, step 3) and set `responseModel` in the record.                                                                                                                                           |
| `Azure OpenAI returned a <N>-dimension vector, expected 768`                                                                                 | First embed: the deployment ignored or rejected the `dimensions` parameter.                                                                                                                                 | Make sure the deployment is `text-embedding-3-large` (or another model that supports `dimensions`).                                                                                                                   |
| `Azure OpenAI embedding failed: …`                                                                                                           | Any call: the Azure SDK error, wrapped.                                                                                                                                                                     | 401: wrong key. 404: wrong deployment name, wrong API version, or an endpoint with a path. 429: quota; lower RPM (sec. 2).                                                                                            |
| `the provider reported a finished answer but returned no answer text`                                                                        | `/ask` (`500` with a generic body; the audit row records `GENERATION_INCOMPLETE`): the chat deployment returned `finish_reason: "stop"` with empty content, or no choices.                                  | Retry. If it repeats, check the deployment in the Azure portal; a reasoning model with a low `GENERATION_MAX_OUTPUT_TOKENS` reports `length` instead and gets the truncation notice.                                  |
| `Sensitive data detected in the question (patterns: …). Remove personal identifiers from the question and ask again.`                        | User-facing (`422 COMPLIANCE_VIOLATION`), strict: the question matched a pattern in `SENSITIVE_PATTERN_SETS`. On `/search` the service screens first, so it reads `…in the search query… search again.`     | Expected behaviour. Rephrase without personal identifiers.                                                                                                                                                            |
| `generation configured but no usable API key — generation disabled`                                                                          | Startup warning: a gemini/openai/claude generator has no key of its own and can't inherit the embedding one. `azure-openai` never reaches this; a missing key is a startup error (next rows).               | Set `GENERATION_API_KEY` (section 3).                                                                                                                                                                                 |
| `GENERATION_PROVIDER=azure-openai requires: AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_VERSION. …`                                              | Startup (api, mcp): generation defaults to `azure-openai` (compose and `env.example`) but the resource is not configured, typically a non-Azure deployment that set only `EMBEDDING_PROVIDER`.              | Set the named variables, or set `GENERATION_PROVIDER` to another provider, or to empty (`GENERATION_PROVIDER=`) for search-only.                                                                                      |
| `GENERATION_PROVIDER=azure-openai requires AZURE_OPENAI_API_KEY, or AZURE_OPENAI_AUTH=managed-identity; …`                                   | Startup: `azure-openai` generation in api-key mode with no `AZURE_OPENAI_API_KEY`. `GENERATION_API_KEY` cannot stand in for it.                                                                             | Set `AZURE_OPENAI_API_KEY`, or switch to managed identity, or change `GENERATION_PROVIDER`.                                                                                                                           |
| `AZURE_OPENAI_API_KEY must be unset or empty with AZURE_OPENAI_AUTH=managed-identity: …`                                                     | Startup: a key is set beside managed identity, where it would never be sent.                                                                                                                                | Remove the key (an empty value is fine).                                                                                                                                                                              |
| `Azure managed-identity token request failed at startup. …`                                                                                  | Startup (api, mcp, worker) under `AZURE_OPENAI_AUTH=managed-identity`: the one token requested before serving failed or came back empty. The identity endpoint's own error text is deliberately not shown.  | Check `AZURE_CLIENT_ID` (the user-assigned identity's client id, or unset for system-assigned) and that the identity is assigned to the workload. A missing role does not cause this; it shows as `401`/`403` on use. |
| `Azure OpenAI response model differs from the configured model; chunks may be labelled with the wrong model`                                 | Warning, once per embedder, outside strict mode: Azure's response `model` is neither `EMBEDDING_MODEL` nor `EMBEDDING_MODEL` plus a numeric version suffix (`-2`, `-1.0`). Chunks record `EMBEDDING_MODEL`. | Check the deployment's model (section 4, step 3) and set `EMBEDDING_MODEL` to match; re-embed if it was wrong.                                                                                                        |

Field names in `failed validation`:

- `endpoint`, `deployment`, `region`, `deploymentType`, `model`, `dimensions`: missing, malformed, or different from
  the env. `region` also fails when it is not on `US_AZURE_REGIONS`, and `deploymentType` also fails when it is
  `global`.
- Nested names such as `dpa.date`, `modifiedAbuseMonitoring.contentLogging` (must be `false`),
  `disclosureBasis.kind` or `approvals.role` (a role outside the three): that field is missing or malformed.
- `approvals (role: <role>)`: that role appears zero times or more than once.
- `reviewDue`: missing, not a real date, or in the past.
- `record`: the file is not a JSON object.
- `config.azure`: the Azure env did not load. With `loadConfig` this can't happen without an earlier startup error.
