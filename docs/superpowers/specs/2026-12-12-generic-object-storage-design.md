---
title: Generic object storage with an Azure Blob provider, and original files over MCP
status: current
last_verified: 2026-12-12
answers: How original-file storage becomes provider-neutral, how the Azure Blob provider works, and how agents fetch originals through MCP.
read_when: Planning or building the storage-provider work, or the MCP original-file tool.
---

# Generic object storage, Azure Blob provider, originals over MCP

**Date:** 2026-12-12 · **Status:** Draft, awaiting approval · **Base:** `main` at `d3184de`

## 1. Intent

The RAG system will run in Azure as a shared service for AI Factory agents (see the Azure Terraform design,
`2026-12-12-azure-terraform-private-endpoints-design.md`, on branch `feat/azure-terraform-infra`). Two things need
stored original files there:

1. **Agents fetch cited originals.** An agent that got a cited answer pulls the actual source file (PDF,
   spreadsheet), not only the extracted markdown. Agents talk to the **MCP server**, and the MCP server cannot
   return an original today.
2. **People upload documents.** Uploads (`POST /sources/:id/documents`) stage bytes in object storage before the
   worker ingests them; without a store, uploads are refused.

Original-file storage is wired to S3 only, so neither works on Azure. The request: make storage provider-neutral,
implement Azure Blob Storage as the next provider, and let agents fetch originals through MCP.

## 2. Goals, non-goals, anti-goals

**Goals**

- A provider-neutral storage contract and config, so adding a backend is "implement the interface, add a factory
  case, add a config branch" with no changes to callers.
- An `azure-blob` provider, authenticated by managed identity, that works over a private endpoint.
- S3 keeps working, with its existing env vars unchanged.
- An MCP tool that gives an authorised agent a document's original file, either **inline** (the bytes in the tool
  result) or as a **short-lived signed link** straight to storage.
- Every provider: a missing object is a 404, never a 500; every call respects the egress allow-list.

**Non-goals**

- Signed links on the HTTP API. The service function is transport-agnostic, so a route can be added later; the
  web UI and Teams bot keep streaming through the API.
- Migrating already-stored objects between providers. Switching provider only affects documents synced or uploaded
  afterwards, as today.
- Other providers (GCS native, local filesystem). The contract must allow them; they are not built here.
- The managed-identity change to the Azure OpenAI embedder. It is tracked by the Terraform design; it will share the
  `@azure/identity` dependency but is a separate change.

**Anti-goals (failure even if it works)**

- An agent can obtain an original it could not already see through `get_document`.
- A storage error message reaches an agent or HTTP client with provider internals (account names, SAS tokens,
  request ids, keys).
- Storage keys, account keys, connection strings or **signed URLs** end up in logs or the audit log.
- A signed link outlives its configured lifetime, or grants anything but a read of one object.
- The Azure deployment depends on a storage account key.

## 3. How it works today

- Contract: `ObjectStore` in `packages/core/src/interfaces.ts` — `put(key, body, contentType?)`, `get(key)` →
  `{ body: Readable, contentType?, contentLength? }`, `delete(key)` (missing is not an error), and a
  `readonly bucket: string`.
- Factory: `createObjectStore(cfg)` in `packages/rag/src/storage/factory.ts`, called once in `buildCoreDeps`
  (`packages/runtime/src/index.ts`) → `CoreDeps.objectStore: ObjectStore | null` (`null` when
  `OBJECT_STORE_PROVIDER=none`).
- Only implementation: `S3ObjectStore` (`s3-object-store.ts`). Fake: `FakeObjectStore` in `@rag/test-fixtures`.
- Config: `objectStore` in `packages/core/src/config-schema.ts` is a flat S3 shape (`provider: none|s3`, `bucket`,
  `endpoint`, `region`, `accessKeyId`, `secretAccessKey`, `forcePathStyle`, `keyPrefix`), read from
  `OBJECT_STORE_*` in `packages/core/src/config.ts`.
- Callers (all through the interface): ingestion `put`/`delete` (`packages/ingestion/src/pipeline.ts`), upload
  staging `put` (`stageUpload`, `packages/services/src/sources.ts`), the `custom` connector `get`
  (`packages/connectors/src/custom/index.ts`), download `get` (`getDocumentDownload`,
  `packages/services/src/documents.ts`), purge `delete` (`packages/services/src/sources.ts`).
- `objectStore.bucket` is written to `documents.storage_bucket` and `pending_uploads.storage_bucket`. Nothing reads
  it back; reads use the logical `storage_key` against the currently configured store.
- Gaps: a missing object throws the raw SDK error (a download becomes a 500); storage calls bypass
  `EgressPolicy`; downloads are not audited.

## 4. Approaches considered

**MCP delivery of the file**

| Option                                                            | Trade-off                                                                                                                                      | Decision                             |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| **A. Inline: a tool returns the bytes**                           | Same scope check and error handling as every tool; nothing new reachable on the network. Base64 adds ~33%; needs a size cap.                   | **Chosen** (default)                 |
| **B. Signed link (S3 presigned URL / Azure user-delegation SAS)** | Any size, efficient. Agents must reach storage directly; the link is a bearer credential until it expires; only the issuance is audited by us. | **Chosen** (in addition, on request) |
| C. Link to the HTTP download route                                | Agents would need API credentials as well as MCP ones.                                                                                         | Rejected                             |

A was picked first; B was added on request so large originals are reachable and agents can hand a file to a
downstream consumer without relaying the bytes.

**Making storage generic**

| Option                                                        | Trade-off                                                                                                                | Decision   |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------- |
| **Harden the existing interface; per-provider config branch** | Matches how embedders and rerankers plug in; callers barely change.                                                      | **Chosen** |
| Third-party storage abstraction library                       | Auth (managed identity) and egress checks sit outside our control; cuts against D-17 (prefer deletion over abstraction). | Rejected   |
| S3-compatible gateway in front of Blob                        | Extra service to run; not actually generic.                                                                              | Rejected   |

## 5. Design

### 5.1 The contract (`@rag/core`)

- Replace `readonly bucket: string` with **`readonly location: string`**: a provider-qualified, non-secret label of
  where objects go, e.g. `s3://my-bucket`, `azure-blob://myaccount/originals`. Callers that wrote `.bucket` into
  `storage_bucket` write `.location` instead. **No migration**: the column keeps its name; its doc comment changes
  to "storage location label". Existing rows keep their bare bucket names; nothing reads them.
- Add **`ObjectNotFoundError`** to `packages/core/src/errors.ts`. Every provider's `get` throws it for a missing
  key; `delete` of a missing key stays a no-op. Its message carries no key (keys embed source ids; harmless, but
  keep messages fixed text).
- Add **`ObjectStoreError`** for every other provider failure, wrapping the cause without copying its message into
  the public message. It must **not** be in `ECHOABLE_ERROR_CODES`. Map it in `STATUS_BY_CODE`
  (`apps/api/src/error-handler.ts`) to 502 and keep `CLIENT_FAULT_CODES` in the MCP guard aligned (it is not a
  client fault).
- Add an **optional signing capability**, so a provider that cannot sign (a future filesystem store) still
  satisfies `ObjectStore`:

  ```ts
  interface SignedReadUrlOptions {
    expiresInSeconds: number;
    /** Sets Content-Disposition: attachment; filename="…" on the response. */
    downloadFilename?: string;
    contentType?: string;
  }
  interface SignedReadUrl { url: string; expiresAt: Date }
  // on ObjectStore:
  createSignedReadUrl?(key: string, opts: SignedReadUrlOptions): Promise<SignedReadUrl>;
  ```

  The URL grants **read of that one object only**, for at most `expiresInSeconds`. It is a secret: it must never be
  logged, put in an error message or written to `audit_log`. Signing does not check the object exists (S3 presigning
  is local); a link to a vanished object fails when fetched, which is acceptable.

- Keep the rest of the contract: logical keys, prefix applied inside the provider, `get` returns a Node `Readable`.

### 5.2 Config

`objectStore` in `config-schema.ts` becomes a **discriminated union on `provider`**:

| `provider`   | Fields                                                                                                                                                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`       | —                                                                                                                                                                                                                         |
| `s3`         | `bucket` (required), `endpoint?`, `region`, `accessKeyId?`, `secretAccessKey?`, `forcePathStyle`, `keyPrefix` — unchanged                                                                                                 |
| `azure-blob` | `accountUrl` (required, `https://<account>.blob.core.windows.net` or an Azurite URL), `container` (required), `auth: managed-identity \| connection-string`, `managedIdentityClientId?`, `connectionString?`, `keyPrefix` |

Env (in `config.ts`, documented in `env.example`):

- **S3 keeps every existing `OBJECT_STORE_*` name.** No rename, no breaking change.
- Shared: `OBJECT_STORE_PROVIDER` (`none` / `s3` / `azure-blob`), `OBJECT_STORE_KEY_PREFIX`.
- Azure: `OBJECT_STORE_AZURE_ACCOUNT_URL`, `OBJECT_STORE_AZURE_CONTAINER`, `OBJECT_STORE_AZURE_AUTH`
  (default `managed-identity`), `OBJECT_STORE_AZURE_CLIENT_ID` (user-assigned identity; blank = system-assigned or
  the default chain), `OBJECT_STORE_AZURE_CONNECTION_STRING` (only with `auth=connection-string`; meant for
  Azurite in local dev and tests).
- Signed links (shared by every provider): `OBJECT_STORE_SIGNED_URLS` (`true`/`false`, **default `false`**; the
  Azure deployment sets `true`) and `OBJECT_STORE_SIGNED_URL_TTL_SECONDS` (default **300**, minimum 30, maximum
  **3600**). Default-off is my call: a link is a bearer credential, so an operator opts in rather than inheriting it.
  `OBJECT_STORE_SIGNED_URLS=true` with a provider that cannot sign, or with `provider=none`, fails startup.
- Fail loud at startup (existing `loadConfig` style): missing required fields for the chosen provider; a connection
  string with `auth=managed-identity` or vice versa; `auth=connection-string` when `NODE_ENV=production` unless
  the connection string points at an Azurite/loopback endpoint (production uses identity, never keys); a TTL out
  of range.

`config.ts` is at 637 lines and `config-schema.ts` at 645, close to the 800-line cap. Put the object-store env
parsing and schema in a new `packages/core/src/object-store-config.ts` (the `auth-env.ts` split is the precedent).

### 5.3 Providers (`@rag/rag`, `packages/rag/src/storage/`)

- **Factory:** `createObjectStore(cfg, { egressPolicy, logger })` with an exhaustive `switch` on `provider` (a
  `never` check, like the connector factory). `buildCoreDeps` passes its single `EgressPolicy`.
- **Egress:** each provider resolves its endpoint host at construction and calls `egressPolicy.assertAllowed()`
  there, so a store whose host is not allowed **stops startup** instead of failing every upload later. Provider
  endpoints: S3 → the configured `endpoint`, else `https://s3.<region>.amazonaws.com` and the virtual-hosted
  `https://<bucket>.s3.<region>.amazonaws.com` (whichever the client will use given `forcePathStyle`); Azure →
  `accountUrl`. **Scope of the egress check (builder-check call):** `EgressPolicy` exists to stop document data
  leaving for an unapproved host. Every storage request carries document bytes or keys, so **every request** is
  checked, not only the first: for Azure, a per-request pipeline policy on the `BlobServiceClient` asserts the
  request URL's host (this also covers SDK-followed redirects); for S3, the equivalent client middleware. Managed
  identity **token** requests (the platform identity endpoint, `login.microsoftonline.com`) carry no document data
  and are **exempt**; they are not added to `EGRESS_ALLOWED_HOSTS`. The same rule should apply to the planned
  embedder managed-identity change. **This is a behaviour change for existing S3 deployments**: they must add their S3 host to
  `EGRESS_ALLOWED_HOSTS`. Call it out in `env.example` and the PR description.
- **`S3ObjectStore`:** adopt `location`, map `NoSuchKey` / HTTP 404 to `ObjectNotFoundError` and everything else to
  `ObjectStoreError`. Signing: `@aws-sdk/s3-request-presigner` `getSignedUrl` over a `GetObjectCommand` with
  `ResponseContentDisposition` / `ResponseContentType` and `expiresIn`. Presigning is local (no network call). Note
  that a presigned URL built from temporary credentials (instance role, default chain) stops working when those
  credentials expire, even inside its TTL; acceptable given the short TTL, but document it.
- **`AzureBlobObjectStore` (new):** `@azure/storage-blob` `BlobServiceClient` with `@azure/identity`
  `ManagedIdentityCredential` (when a client id is set) or `DefaultAzureCredential`; `fromConnectionString` for the
  connection-string mode. `put` → block-blob upload with `blobHTTPHeaders.blobContentType`; `get` →
  `download()`, returning `readableStreamBody` as the `Readable`, with `contentType` and `contentLength`; a 404 /
  `BlobNotFound` → `ObjectNotFoundError`; `delete` → `deleteIfExists`. Keys get `keyPrefix` exactly as S3 does.
  The container is **not** created by the app; it must exist (Terraform creates it). Startup does **not** probe
  the store (consistent with S3 today).
- **Azure signing: user-delegation SAS** (works with managed identity and with shared-key access disabled).
  `getUserDelegationKey(start, expiry)` is one call to the blob host (already egress-allowed). Cache the key in the
  store instance and refresh it before it expires; never hand out a link whose expiry is later than the key's
  (e.g. key lifetime 1 hour, refreshed when less than TTL + 5 minutes remain). Per link,
  `generateBlobSASQueryParameters` with permission `r` only, `protocol: https`, `startsOn` now − 5 minutes (clock
  skew), `expiresOn` now + TTL, `contentDisposition` and `contentType`, scoped to the single blob. In
  connection-string mode (Azurite/dev) use an account-key blob SAS with the same constraints.
- Required Azure roles for the identity: **Storage Blob Data Contributor** on the container (api: put for uploads,
  get for downloads; mcp: get, delete via purge; worker: get, put, delete), plus **Storage Blob Delegator** on the
  storage account for the mcp identity (needed to request a user delegation key).

### 5.4 Callers

- `pipeline.ts`, `sources.ts` (`stageUpload`): `storageBucket: objectStore.location`.
- `getDocumentDownload` (`documents.ts`): catch `ObjectNotFoundError` → `NotFoundError` with the existing fixed
  message, so a row whose object is gone is a 404 on every provider. Let `ObjectStoreError` propagate.
- **`getDocumentDownloadLink` (new, `documents.ts`)**: `(deps, id, scope, caller, opts?: { expiresInSeconds })`.
  Shares one helper with `getDocumentDownload` for the access decision (`readableDocument`, the redacted-original
  refusal, "not stored", storage disabled), so the two can never disagree about who may have a file. Throws a
  `RagError` (new code, e.g. `SIGNED_URL_UNAVAILABLE`, 501/fixed text) when signed links are disabled or the store
  cannot sign. TTL defaults to the configured value and may only be shortened by the caller. Writes its own audit
  row (§5.6). Exported from `src/index.ts`.
- `custom` connector (**builder-check call**): `list()` today reads every claimed upload in one `Promise.all`, and
  `claim` has already marked the batch, so one missing object fails the sync and silently drops the rest of the
  batch. Change it to read each upload independently: an upload whose object raises `ObjectNotFoundError` is
  skipped with a warning log (`sourceId`, upload id; no filename) and the rest of the batch is ingested. Treat it as
  terminal, not retryable: the bytes are gone, and a retry would fail identically. Any other error still fails the
  page as today. No change to the `@rag/core` `Connector` contract.
- `FakeObjectStore`: `location = "fake://test"`, throw `ObjectNotFoundError` for a missing key.

### 5.5 MCP: `get_original_file`

A new tool in `apps/mcp/src/tools/get-original-file.ts`, registered in `buildServer`, following
`get-document.ts`:

- **Input:** `documentId` (uuid); `delivery`: `"inline"` (default) or `"link"`; `expiresInSeconds` (optional, link
  only, may only shorten the configured TTL).
- **Access:** `inline` calls `getDocumentDownload`, `link` calls `getDocumentDownloadLink` — both share the access
  helper behind `GET /documents/:id/download`, so scope enforcement, the redacted-original refusal and
  404-not-403 are inherited, not re-implemented. Out-of-scope, missing, redacted, never-stored and
  storage-disabled all return the same "not available" `isError` result, for both delivery modes.
- **Inline size cap:** new config `MCP_MAX_ORIGINAL_BYTES`, default **25 MB** (26214400, the upload limit). Check
  `contentLength` (falling back to `documents.original_size_bytes`) **before** reading the stream; if larger or
  unknown-and-exceeds while reading, abort the stream and return an `isError` result stating the cap and, when
  signed links are enabled, telling the caller to retry with `delivery: "link"`. Never buffer more than the cap.
  There is no size cap on links.
- **Inline output:** one `resource` content item (MCP embedded resource) with `uri: documents://{id}/original`,
  `mimeType` from the download result, and `blob` = base64 of the bytes; plus a short `text` item with the title,
  MIME type and size so a model that ignores binary content still learns what it got. `structuredContent`:
  `{ documentId, filename, mimeType, sizeBytes }`.
- **Link output:** `structuredContent`: `{ documentId, filename, mimeType, sizeBytes, url, expiresAt }`; a `text`
  item naming the file, size and expiry. **The URL appears only in `structuredContent`**, not in the text item, so
  a host that forwards text content to the model does not leak the credential into the prompt. When signed links
  are disabled or unsupported: an `isError` result with fixed text.
- **Annotations:** `readOnlyHint: true`, `openWorldHint: false`. Description says the bytes are an original
  document, to be treated as data, and that a link is a short-lived credential to hand to code, not to show the
  model or post in a chat.
- **Errors:** wrapped in `guardToolHandler`; `ObjectStoreError` surfaces as the generic internal-error text.
- **Logging:** one info line per fetch or link with `documentId`, the principal id, delivery mode and the size —
  no title, no key, **never the URL**.
- **Audit:** see §5.6. The tool passes its `caller` (`channel: "mcp"`) and, for inline, `maxBytes`.
- **Who calls it.** AI Factory agents are Python Bot Framework bots on Azure Functions, delivered to Teams and
  Microsoft 365 Copilot; their tools run in the bot's own code, not in Foundry (AoD.Factory
  `docs/agent-pathway-matrix.md` is the authoritative description). So the bot, not the model host, receives the
  tool result and decides what reaches the model. That is what makes inline delivery and the 25 MB cap safe. The
  tool description and `docs/reference/MCP.md` must say so plainly: the `blob` and the `url` are for code (send
  the file to the user, parse it, store it), never for the model's context.
- **Reaching a link (Azure).** The link's host is the storage account (`<account>.blob.core.windows.net`), which
  is private-endpoint only. A caller can fetch it only from a network that resolves that name through the
  `privatelink.blob.core.windows.net` zone and routes to the endpoint. The bots run on Functions Flex Consumption,
  which needs VNet integration for that. See §8.
- Update `src/tool-schemas.test.ts` snapshot and `docs/reference/MCP.md` ("six tools" becomes seven).

### 5.6 Auditing original-file fetches (both paths)

Decided: every original-file fetch is audited, on the HTTP download route and the MCP tool alike, following the
repo rule that the service function writes the row.

- **Signature:** `getDocumentDownload(deps, id, scope, caller, opts?)` takes the caller's `AuditCaller`
  (positional, guarded by `assertAuditCallerArgument`, as `searchDocuments` does) and optional `{ maxBytes }`.
  Callers: `apps/api/src/routes/documents.ts` (channel from the request, so web BFF downloads record `web`) and
  the new MCP tool (`mcp`).
- **Storage: the existing `audit_log` table, no migration.** `endpoint` is free text with no check constraint; the
  new value is `"download"`. Column values for a download row:

  | Column                                                                            | Value                                                                                                                                                                                                    |
  | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `endpoint`                                                                        | `"download"`                                                                                                                                                                                             |
  | `principal_*`, `channel`, `consumer_id`                                           | from the caller, exactly as search/ask                                                                                                                                                                   |
  | `doc_ids`                                                                         | `[documentId]` (the requested id, also on refusals)                                                                                                                                                      |
  | `source_ids`                                                                      | `[sourceId]` when the document was readable, else `[]`                                                                                                                                                   |
  | `chunk_ids`                                                                       | `[]`                                                                                                                                                                                                     |
  | `retrieved_count`                                                                 | `1` when the object was opened, else `0`                                                                                                                                                                 |
  | `question_hash`                                                                   | the fixed literal `"none"` (a named constant beside `REFUSED_QUESTION_HASH`); the column is NOT NULL and there is no question                                                                            |
  | `model`, `embedding_*`, `top_score`, `answer_id`, prompt columns, content columns | null                                                                                                                                                                                                     |
  | `outcome` / `error_code`                                                          | `ok` once the object stream is opened; `error` + the `RagError` code otherwise (`NOT_FOUND` for missing, out-of-scope, redacted or not stored; the over-cap code; `INTERNAL_ERROR` for storage failures) |

- **Every attempt is recorded**, including refusals, like search/ask. A row records that the fetch was authorised
  and started; a client that disconnects mid-stream is not tracked (`aborted` is not used for downloads).
- **Link issuance** (`getDocumentDownloadLink`) writes the same row shape with `endpoint: "download_link"`;
  `retrieved_count` is `1` when a link was issued; the error code for "links disabled/unsupported" is the new
  signing code. **The URL is never stored.** Fetches made with the link go straight to storage and are not in
  `audit_log`; in Azure they are visible only in the storage account's diagnostic (`StorageRead`) logs, which the
  Terraform design should send to the deployment's Log Analytics workspace.
- **Size cap in the service.** When `maxBytes` is given and the known size (`original_size_bytes`, else the
  store's `contentLength`) exceeds it, the service throws a `RagError` (new code, builder names it; add it to
  `STATUS_BY_CODE` as 413 and to `ECHOABLE_ERROR_CODES` only if its message is fixed text) and audits it. The tool's
  read-time guard stays as a backstop for objects whose size is unknown.
- **Downstream readers must not misread download rows:**
  - `getWeakResultAuditEvents` (`packages/db/src/queries.ts`, feeds the docs-gap digest) counts rows with empty
    `chunk_ids` as weak results. Restrict it to `endpoint IN ('ask', 'search')`, which excludes both `download`
    and `download_link`.
  - `getAuditLogRowsSince` (audit shipping) should ship download and download-link rows: no change, but its test
    should cover one of each.
  - Check every other `audit_log` reader for the same assumption.
- A failed audit write is logged without echoing the driver error, as `recordRetrievalAudit` does, and does not
  fail the download (match its existing behaviour).

### 5.7 Azure deployment (Terraform design update)

Amend the Terraform design (separate branch) to replace the "object store stays `none`" non-goal with: a
StorageV2 account, public network access disabled, shared-key access disabled, a private endpoint for `blob` in the
existing `privatelink.blob.core.windows.net` zone, one container (name an input), a Storage Blob Data Contributor
role assignment for the app identity, a **Storage Blob Delegator** assignment on the account for the mcp identity,
and storage diagnostic logs (`StorageRead`, `StorageWrite`, `StorageDelete`) sent to Log Analytics. Env for the
apps: `OBJECT_STORE_PROVIDER=azure-blob`, `OBJECT_STORE_AZURE_ACCOUNT_URL`, `OBJECT_STORE_AZURE_CONTAINER`,
`OBJECT_STORE_AZURE_CLIENT_ID`, `OBJECT_STORE_SIGNED_URLS=true`, and the account host in `EGRESS_ALLOWED_HOSTS`.

## 6. Testing

Test-first per the repo rules, colocated:

- Config: each provider branch parses; each fail-loud case throws (including signed links on with a non-signing
  provider and a TTL out of range); S3 env names unchanged (in the new module's test).
- Providers: S3 and Azure with mocked SDK clients — key prefixing, content type round-trip, not-found mapping,
  other-error wrapping without message leakage, egress refusal at construction and per request.
- Signing: S3 presigned URL carries the expiry, disposition and content type; Azure SAS has permission `r` only,
  `https` only, the single-blob scope, `startsOn`/`expiresOn` as specified; the delegation key is cached and
  refreshed so no link outlives its key; a requested TTL above the configured one is clamped down.
- Services: `getDocumentDownload` maps `ObjectNotFoundError` to `NotFoundError`; `getDocumentDownloadLink` refuses
  exactly the cases `getDocumentDownload` refuses; both write the audit rows in §5.6, and no audit row or log line
  contains the URL (assert on captured logs).
- One **opt-in Azurite integration test** for `AzureBlobObjectStore` (skipped unless an Azurite URL env var is set),
  like `ocr.integration.test.ts`, including fetching a generated SAS link.
- MCP: `get_original_file` — inline returns the blob; link returns `url` only in `structuredContent`; out-of-scope
  / missing / redacted / storage-disabled are indistinguishable in both modes; over-cap inline refuses without
  reading past the cap and points to `delivery: "link"`; links-disabled is a fixed-text error; error sanitisation
  (extend `error-sanitization.test.ts`); schema snapshot.
- Run `pnpm eval` is not required (no retrieval change).

## 7. Left to the builder

- Exact names of internal helpers, file split inside `storage/`, and how the S3 host list for the egress check is
  computed, within §5.3's rule.
- Whether the base64 encoding streams or buffers (it must respect the cap either way).
- The new error codes' names, within §5.4 and §5.6.
- Azurite in `docker-compose.yml` for local dev: optional, builder's call.

## 8. Open questions and assumptions

- **Assumption to confirm: the bots can reach the private blob endpoint.** Signed links only work for a caller
  whose network resolves `<account>.blob.core.windows.net` through the `privatelink.blob.core.windows.net` zone
  (the AI Factory network already has this zone) and routes to the private endpoint. For bots on Functions Flex
  Consumption that means VNet integration into a subnet that can reach it. If a bot is not VNet-integrated, inline
  delivery still works for it; links will not.
- **Teams and Microsoft 365 Copilot users cannot open these links.** A signed link to a private endpoint is only
  usable from inside the network. A bot that wants to give a file to a person must fetch it (inline or via the
  link) and deliver it through Teams, not paste the link.
