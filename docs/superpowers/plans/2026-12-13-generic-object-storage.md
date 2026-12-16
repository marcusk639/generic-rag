---
title: Generic object storage, Azure Blob provider and MCP original files — implementation plan
status: current
last_verified: 2026-12-13
answers: The task-by-task plan that implements the generic object storage design.
read_when: Executing or reviewing the generic object storage work.
---

# Generic Object Storage, Azure Blob Provider and MCP Original Files Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for
> tracking.

**Goal:** Make original-file storage provider-neutral, add an `azure-blob` provider using managed identity, and let
MCP agents fetch originals inline or through a short-lived signed link, with every fetch audited.

**Architecture:** Harden the existing `ObjectStore` contract in `@rag/core` (neutral `location`, typed errors,
optional `createSignedReadUrl`), move its config into a discriminated union in a new core module, and keep
providers in `packages/rag/src/storage/`. One shared access helper in `@rag/services` backs the HTTP download
route, the new `getDocumentDownloadLink`, and a new MCP tool `get_original_file`; both service functions write
`audit_log` rows (`endpoint` `download` / `download_link`) without a migration.

**Tech Stack:** TypeScript, zod, vitest, `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`,
`@azure/storage-blob` + `@azure/identity`, `@modelcontextprotocol/sdk`, Fastify, drizzle.

**Spec:** `docs/superpowers/specs/2026-12-12-generic-object-storage-design.md` (approved 2026-12-13). Read it
before starting; this plan argues from it.

## Global Constraints

- Branch `feat/generic-object-storage`. Test-first: failing test, see it fail, implement, see it pass, commit.
- Tests colocate (`foo.ts` → `foo.test.ts`). Run one package with `pnpm --filter @rag/<pkg> test -- <name>`.
  Dependents load workspace packages from `dist/`: run `pnpm --filter @rag/<pkg> build` on a changed package
  before testing a package that imports it. `pnpm` must be on PATH (`corepack enable` if it is not).
- No `pg` / `drizzle-orm` imports outside `@rag/db`; no `process.env` reads outside `loadConfig` and the egress
  policy; log with pino, never `console.*`.
- 800-line hard cap per file. `packages/db/src/queries.ts` (810) is grandfathered and may only shrink.
  `packages/core/src/config.ts` (637) and `config-schema.ts` (645) must not grow by more than a few lines: new
  object-store config lives in `packages/core/src/object-store-config.ts`.
- S3 env names unchanged: `OBJECT_STORE_PROVIDER`, `OBJECT_STORE_BUCKET`, `OBJECT_STORE_ENDPOINT`,
  `OBJECT_STORE_REGION`, `OBJECT_STORE_ACCESS_KEY_ID`, `OBJECT_STORE_SECRET_ACCESS_KEY`,
  `OBJECT_STORE_FORCE_PATH_STYLE`, `OBJECT_STORE_KEY_PREFIX`.
- New env: `OBJECT_STORE_AZURE_ACCOUNT_URL`, `OBJECT_STORE_AZURE_CONTAINER`, `OBJECT_STORE_AZURE_AUTH`
  (`managed-identity` default | `connection-string`), `OBJECT_STORE_AZURE_CLIENT_ID`,
  `OBJECT_STORE_AZURE_CONNECTION_STRING`, `OBJECT_STORE_SIGNED_URLS` (default `false`),
  `OBJECT_STORE_SIGNED_URL_TTL_SECONDS` (default `300`, min `30`, max `3600`), `MCP_MAX_ORIGINAL_BYTES` (default
  `26214400`).
- Signed URLs, storage keys, account keys and connection strings never appear in logs, error messages or
  `audit_log`.
- Provider error text never reaches a client: `OBJECT_STORE_ERROR` is not echoable.
- Every storage request's host is checked with `EgressPolicy.assertAllowed`; managed-identity token requests are
  exempt.
- No Drizzle migration. `audit_log.endpoint` is free text; new values `download`, `download_link`; question hash
  for these rows is the literal `"none"`.
- Error codes (names fixed here): `OBJECT_NOT_FOUND` (404, echoable, client fault), `OBJECT_STORE_ERROR` (502,
  not echoable), `SIGNED_URL_UNAVAILABLE` (501, echoable, fixed text), `ORIGINAL_TOO_LARGE` (413, echoable,
  client fault, fixed text).
- Docs: code wins; cite path + symbol, not line numbers; run `node scripts/check-docs.mjs` after doc edits.

## Review Focus

1. **A storage outage during a download** (provider 5xx, network error): caller gets a 502 with generic text, the
   audit row records `error` / `OBJECT_STORE_ERROR`, and the provider's message (which can contain account names
   or request ids) is in neither the response nor the log line. Pinned in Task 5.
2. **An agent asks for a link with `expiresInSeconds` larger than the configured TTL, zero, or negative**: the
   tool's zod schema rejects ≤ 0 and non-integers; a value above the configured TTL is clamped down, never up.
   Pinned in Tasks 5 and 7.
3. **A delegation key near expiry**: a link must never outlive the key that signed it, including the moment just
   before refresh. Pinned in Task 4 with a fake clock.
4. **Unknown or unreported object size on the inline path** (`original_size_bytes` null and no
   `contentLength`): the tool stops reading at the cap and returns `ORIGINAL_TOO_LARGE`; it never buffers the
   whole object. Pinned in Task 7.
5. **Two delivery modes disagreeing about access**: a document that is out of scope, redacted, never stored, or
   stored with storage now disabled must be refused identically by inline and link delivery. Pinned in Task 5
   (table-driven over both functions) and Task 7.

---

### Task 1: Storage contract, errors and the neutral `location`

**Files:**

- Modify: `packages/core/src/interfaces.ts` (the `ObjectStore` block), `packages/core/src/errors.ts`,
  `apps/api/src/error-handler.ts` (`STATUS_BY_CODE`), `apps/mcp/src/tool-error.ts` (`CLIENT_FAULT_CODES`),
  `packages/test-fixtures/src/fake-object-store.ts`, `packages/rag/src/storage/s3-object-store.ts` (rename only),
  `packages/ingestion/src/pipeline.ts` and `packages/services/src/sources.ts` (`.bucket` → `.location`),
  `packages/db/src/schema.ts` (doc comments on both `storageBucket` columns only)
- Test: `packages/core/src/errors.test.ts` (create if absent), `apps/api/src/error-handler.test.ts`,
  `apps/mcp/src/tool-error.test.ts`

**Interfaces:**

- Produces (all exported from `@rag/core`):
  - `ObjectStore.location: string` (replaces `bucket`)
  - `ObjectStore.createSignedReadUrl?(key: string, opts: SignedReadUrlOptions): Promise<SignedReadUrl>`
  - `interface SignedReadUrlOptions { expiresInSeconds: number; downloadFilename?: string; contentType?: string }`
  - `interface SignedReadUrl { url: string; expiresAt: Date }`
  - `class ObjectNotFoundError extends RagError` — `new ObjectNotFoundError()`, code `OBJECT_NOT_FOUND`, message
    `"object not found"`
  - `class ObjectStoreError extends RagError` — `new ObjectStoreError(cause: unknown)`, code
    `OBJECT_STORE_ERROR`, message `"object store request failed"`
  - `class SignedUrlUnavailableError extends RagError` — no args, code `SIGNED_URL_UNAVAILABLE`, message
    `"signed download links are not enabled for this deployment"`
  - `class OriginalTooLargeError extends RagError` — `new OriginalTooLargeError(maxBytes: number)`, code
    `ORIGINAL_TOO_LARGE`, message `` `original file exceeds the ${maxBytes}-byte inline limit` ``
  - `FakeObjectStore.location === "fake://test"`; its `get` of a missing key throws `ObjectNotFoundError`; it
    implements `createSignedReadUrl` returning `{ url: "https://fake.invalid/<key>?exp=<seconds>", expiresAt }`.

- [ ] **Step 1: Write failing tests**

```ts
// packages/core/src/errors.test.ts
it("ObjectStoreError keeps the cause but never its message", () => {
  const e = new ObjectStoreError(
    new Error("AccountName=secretacct;AccountKey=abc"),
  );
  expect(e.code).toBe("OBJECT_STORE_ERROR");
  expect(e.message).toBe("object store request failed");
  expect(String(e.cause)).toContain("secretacct");
});
it("echoable set includes the fixed-text storage codes and excludes OBJECT_STORE_ERROR", () => {
  for (const c of [
    "OBJECT_NOT_FOUND",
    "SIGNED_URL_UNAVAILABLE",
    "ORIGINAL_TOO_LARGE",
  ])
    expect(ECHOABLE_ERROR_CODES.has(c)).toBe(true);
  expect(ECHOABLE_ERROR_CODES.has("OBJECT_STORE_ERROR")).toBe(false);
});
```

In `apps/api/src/error-handler.test.ts` add: `STATUS_BY_CODE` maps `OBJECT_NOT_FOUND`→404,
`ORIGINAL_TOO_LARGE`→413, `SIGNED_URL_UNAVAILABLE`→501, `OBJECT_STORE_ERROR`→502, and a thrown
`ObjectStoreError` produces a body whose message is the generic 5xx text. The existing partition test (every
sub-500 code is echoable) must still pass. In `apps/mcp/src/tool-error.test.ts` add: `CLIENT_FAULT_CODES` has
`OBJECT_NOT_FOUND` and `ORIGINAL_TOO_LARGE`, not `OBJECT_STORE_ERROR` or `SIGNED_URL_UNAVAILABLE`.

- [ ] **Step 2: Run and see them fail**

Run: `pnpm --filter @rag/core test -- errors` then `pnpm --filter @rag/api test -- error-handler` and
`pnpm --filter @rag/mcp test -- tool-error`. Expected: FAIL (classes/codes undefined).

- [ ] **Step 3: Implement** the four error classes, the `ECHOABLE_ERROR_CODES` additions (with a comment that
      each message is fixed text), the `STATUS_BY_CODE` and `CLIENT_FAULT_CODES` entries, the interface change, the
      fake, the `.bucket` → `.location` renames (S3 sets `location = \`s3://${bucket}\``), and the `storageBucket`    doc comments ("storage location label, e.g.`s3://bucket`; written, never read back").

- [ ] **Step 4: Build and run** `pnpm -r build && pnpm --filter @rag/core --filter @rag/api --filter @rag/mcp --filter @rag/ingestion --filter @rag/services test`.
      Expected: PASS (typecheck catches any remaining `.bucket`).

- [ ] **Step 5: Commit** `feat(core): neutral ObjectStore contract, storage error codes, signing capability`

---

### Task 2: Object-store config module

**Files:**

- Create: `packages/core/src/object-store-config.ts`, `packages/core/src/object-store-config.test.ts`
- Modify: `packages/core/src/config-schema.ts` (replace the `objectStore` object with the imported schema; add
  `maxOriginalBytes` to `mcp`), `packages/core/src/config.ts` (call the new helpers; read `MCP_MAX_ORIGINAL_BYTES`),
  `packages/core/src/index.ts` (export the module), `env.example` (object-storage section)

**Interfaces:**

- Produces:
  - `ObjectStoreConfigSchema` — zod `discriminatedUnion("provider", …)`:
    - `{ provider: "none", signedUrls: SignedUrlConfig }`
    - `{ provider: "s3", bucket: string, endpoint?: string, region: string (default "us-east-1"), accessKeyId?, secretAccessKey?, forcePathStyle: boolean (default true), keyPrefix: string (default ""), signedUrls }`
    - `{ provider: "azure-blob", accountUrl: string (url), container: string (min 1), auth: "managed-identity" | "connection-string" (default "managed-identity"), managedIdentityClientId?: string, connectionString?: string, keyPrefix: string (default ""), signedUrls }`
    - `SignedUrlConfig = { enabled: boolean (default false), ttlSeconds: number int 30..3600 (default 300) }`
  - `type ObjectStoreConfig = z.infer<typeof ObjectStoreConfigSchema>`; `Config["objectStore"]` is this type.
  - `objectStoreFromEnv(env: NodeJS.ProcessEnv): unknown` — the raw object handed to the schema.
  - `assertObjectStoreConfig(cfg: ObjectStoreConfig, environment: Config["environment"]): void` — throws `Error`
    with an env-var-naming message for every cross-field rule.
  - `Config["mcp"]["maxOriginalBytes"]: number` (default `26214400`).

- [ ] **Step 1: Write failing tests** in `object-store-config.test.ts`, each through `loadConfig(env)` with a
      minimal valid env (copy the helper used by `config.test.ts`):
  - S3 with today's env names parses to the same values as before (bucket, endpoint, region, path style, prefix).
  - `OBJECT_STORE_PROVIDER=s3` without `OBJECT_STORE_BUCKET` throws, message names `OBJECT_STORE_BUCKET`.
  - `azure-blob` with account URL + container parses; `auth` defaults to `managed-identity`.
  - `azure-blob` missing `OBJECT_STORE_AZURE_ACCOUNT_URL` or `OBJECT_STORE_AZURE_CONTAINER` throws naming it.
  - `OBJECT_STORE_AZURE_AUTH=managed-identity` with a connection string set throws; `connection-string` without
    one throws.
  - `NODE_ENV=production` + `connection-string` whose `BlobEndpoint` host is not loopback (`127.0.0.1`,
    `localhost`, `::1`) throws; with `BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1` it parses (use
    `isLoopbackHost` from `config-screen.ts`).
  - `OBJECT_STORE_SIGNED_URLS=true` with `provider=none` throws.
  - TTL `29` and `3601` throw; unset gives `300`.
  - `MCP_MAX_ORIGINAL_BYTES` unset gives `26214400`; `abc` throws.

- [ ] **Step 2: Run** `pnpm --filter @rag/core test -- object-store-config`. Expected: FAIL.

- [ ] **Step 3: Implement** the module (follow the `config-screen.ts` split: schema + `…FromEnv` +
      `assert…Config`), wire it into `config-schema.ts` and `config.ts`, export it, and rewrite the `env.example`
      object-storage block: list both providers, every new variable with its default, "signed links are bearer
      credentials, off by default", and **"BREAKING: storage hosts are now checked against `EGRESS_ALLOWED_HOSTS`;
      add your S3 or Azure Blob host there"**.

- [ ] **Step 4: Run** `pnpm --filter @rag/core test` (all config suites). Expected: PASS. Then check line counts
      of `packages/core/src/config.ts` and `packages/core/src/config-schema.ts` with `wc -l`: neither above 660.

- [ ] **Step 5: Commit** `feat(core): provider-neutral object store config with azure-blob and signed-url settings`

---

### Task 3: Factory, egress on every request, S3 errors and presigning, runtime wiring

**Files:**

- Modify: `packages/rag/src/storage/factory.ts`, `packages/rag/src/storage/s3-object-store.ts`,
  `packages/rag/package.json` (add `@aws-sdk/s3-request-presigner`, same major as `client-s3`),
  `packages/runtime/src/index.ts` (`buildCoreDeps`, `CoreDeps`), `packages/services/src/deps.ts` (`ServiceDeps`)
- Create: `packages/rag/src/storage/factory.test.ts`, `packages/rag/src/storage/s3-object-store.test.ts`
- Test: `packages/runtime/src/build-core-deps.test.ts` (extend)

**Interfaces:**

- Consumes: Task 1 contract and errors; Task 2 `ObjectStoreConfig`.
- Produces:
  - `createObjectStore(cfg: ObjectStoreConfig, deps: { egressPolicy: EgressPolicy; logger?: { warn(o: object, m: string): void } }): ObjectStore | null` — exhaustive `switch` with a `never` check.
  - `S3ObjectStoreOptions` gains `egressPolicy: EgressPolicy`.
  - `CoreDeps.signedUrlTtlSeconds: number | null` (`cfg.signedUrls.enabled ? ttlSeconds : null`) and the same
    optional field on `ServiceDeps` (`signedUrlTtlSeconds?: number | null`).

- [ ] **Step 1: Write failing tests** (mock `S3Client.send` with `vi.spyOn`, no network):
  - factory: `provider: "none"` → `null`; `s3` → `S3ObjectStore` with `location === "s3://b"`; an S3 endpoint
    host not in the policy throws `EgressError` **at construction**.
  - S3 `get`: a `NoSuchKey` error and an error with `$metadata.httpStatusCode === 404` both become
    `ObjectNotFoundError`; any other error becomes `ObjectStoreError` whose `message` does not contain the
    original message.
  - S3 per-request egress: a request whose final hostname is not allowed is refused before sending (add the
    check as client middleware at the `finalizeRequest` step; test by registering a policy that allows only the
    configured host and asserting a `send` with a mutated hostname throws `EgressError`).
  - S3 `createSignedReadUrl("k", { expiresInSeconds: 300, downloadFilename: "a.pdf", contentType: "application/pdf" })`
    returns a URL whose query has `X-Amz-Expires=300`, `response-content-disposition` containing
    `attachment; filename="a.pdf"`, `response-content-type=application/pdf`, and an object path ending in the
    prefixed key; `expiresAt` is now + 300 s (fake timers).
  - runtime: `buildCoreDeps` passes its single `EgressPolicy` to `createObjectStore`, and sets
    `signedUrlTtlSeconds` to `null` when disabled and `300` when enabled with defaults.

- [ ] **Step 2: Run** `pnpm --filter @rag/rag test -- storage` and `pnpm --filter @rag/runtime test -- build-core-deps`. Expected: FAIL.

- [ ] **Step 3: Implement.** The S3 egress host is `new URL(endpoint).hostname` when an endpoint is set, else
      `s3.<region>.amazonaws.com` (path style) or `<bucket>.s3.<region>.amazonaws.com` (virtual-hosted); check it at
      construction and in the middleware. Presign with `getSignedUrl(client, new GetObjectCommand({ Bucket, Key, ResponseContentDisposition, ResponseContentType }), { expiresIn })`.
      Add a one-line doc comment that temporary-credential presigned URLs stop working when those credentials
      expire.

- [ ] **Step 4: Build `@rag/core`, `@rag/rag`; run** both suites again. Expected: PASS.

- [ ] **Step 5: Commit** `feat(rag): storage factory with egress checks, S3 error mapping and presigned links`

---

### Task 4: Azure Blob provider

**Files:**

- Create: `packages/rag/src/storage/azure-blob-object-store.ts`, `azure-blob-object-store.test.ts`,
  `azure-blob-object-store.integration.test.ts`
- Modify: `packages/rag/src/storage/factory.ts` (`azure-blob` case), `packages/rag/src/index.ts` (export the
  class), `packages/rag/package.json` (add `@azure/storage-blob`, `@azure/identity`, current majors)

**Interfaces:**

- Consumes: Task 1 contract; Task 2 azure-blob config branch; Task 3 factory signature.
- Produces: `class AzureBlobObjectStore implements ObjectStore` with
  `constructor(opts: { accountUrl: string; container: string; auth: "managed-identity" | "connection-string"; managedIdentityClientId?: string; connectionString?: string; keyPrefix: string; egressPolicy: EgressPolicy; now?: () => Date; serviceClient?: BlobServiceClient })`
  (`now` and `serviceClient` are test seams). `location === \`azure-blob://<accountName>/<container>\``.

- [ ] **Step 1: Write failing unit tests** with an injected fake `BlobServiceClient` (or a fake `httpClient` in
      the pipeline options) — no network:
  - `put` uploads to `<prefix><key>` with `blobContentType`; `get` returns `readableStreamBody`, `contentType`,
    `contentLength`; `get` of a 404 / `BlobNotFound` throws `ObjectNotFoundError`; `delete` calls
    `deleteIfExists`; any other `RestError` becomes `ObjectStoreError` without its message.
  - Credential: with `managedIdentityClientId` the client uses `ManagedIdentityCredential` for that id; without,
    `DefaultAzureCredential`.
  - Egress: a non-allowed account host throws `EgressError` at construction; a request redirected (302) to
    another host is refused by the per-request pipeline policy (fake `httpClient` returns the redirect).
  - SAS (fake clock `now`): `createSignedReadUrl("k", { expiresInSeconds: 300, downloadFilename: "a.pdf", contentType: "application/pdf" })`
    produces query params `sp=r`, `spr=https`, `sr=b`, `st` = now − 5 min, `se` = now + 300 s,
    `rscd` = `attachment; filename="a.pdf"`, `rsct=application/pdf`; the URL path is the single prefixed blob.
  - Delegation key: two links within the key's life make one `getUserDelegationKey` call; the key is requested
    for 1 hour; when less than `ttl + 300` s of key life remains, the next link refreshes it first; **no link's
    `se` is ever later than its key's expiry** (advance the clock to 1 s before the refresh threshold and assert).
  - Connection-string mode signs with the account key; `spr` is `https,http` only when the account URL host is
    loopback, otherwise `https`.

- [ ] **Step 2: Run** `pnpm --filter @rag/rag test -- azure-blob`. Expected: FAIL.

- [ ] **Step 3: Implement** with `BlobServiceClient` (`fromConnectionString` in connection-string mode),
      `getUserDelegationKey(startsOn, expiresOn)`, `generateBlobSASQueryParameters` with
      `BlobSASPermissions.parse("r")`. Add the egress check as a pipeline policy that asserts every outgoing
      request's URL; managed-identity token requests go through `@azure/identity`'s own client and are not checked.
      The container is never created by the app. Add the factory case.

- [ ] **Step 4: Write the opt-in integration test**, skipped unless `AZURITE_BLOB_URL` is set (pattern:
      `packages/term-screen/src/ocr.integration.test.ts`): create the container in setup, then put → get → signed
      link fetched with `fetch` returns the same bytes → delete → get throws `ObjectNotFoundError`.

- [ ] **Step 5: Run** unit tests (PASS) and, if Docker is available,
      `docker run -d -p 10000:10000 mcr.microsoft.com/azure-storage/azurite azurite-blob --blobHost 0.0.0.0` then
      `AZURITE_BLOB_URL=http://127.0.0.1:10000/devstoreaccount1 pnpm --filter @rag/rag test -- azure-blob.integration`
      (PASS). Record in the commit message whether the integration test ran.

- [ ] **Step 6: Commit** `feat(rag): azure-blob object store with managed identity and user-delegation SAS`

---

### Task 5: Audit rows for downloads, the shared access helper, link issuance, HTTP route

**Files:**

- Modify: `packages/db/src/audit-log.ts` (widen `AskEventRow`; move `getWeakResultAuditEvents` +
  `WeakResultAuditQuery` + `WeakResultAuditEvent` here from `queries.ts` and add the endpoint filter),
  `packages/db/src/queries.ts` (delete the moved code), `packages/db/src/audit-log.test.ts` (import path),
  `packages/services/src/documents.ts`, `packages/services/src/index.ts`, `apps/api/src/routes/documents.ts`,
  `docs/reference/API.md` (download section)
- Create: `packages/services/src/download-audit.ts`, `packages/services/src/documents.download.test.ts`
- Test: `apps/api/src/routes/audit-row.test.ts` (extend)

**Interfaces:**

- Consumes: Task 1 errors; Task 3 `ServiceDeps.signedUrlTtlSeconds`.
- Produces:
  - `AskEventRow.endpoint: "ask" | "search" | "download" | "download_link"`; `embeddingProvider` and
    `embeddingModel` become `string | null`.
  - `recordDownloadAudit(deps: ServiceDeps, event: { caller: AuditCaller; endpoint: "download" | "download_link"; documentId: string; sourceId: string | null; outcome: "ok" | "error"; error?: unknown }): void`
    — fire-and-forget, never throws, uses the same lost-row logging as `recordRetrievalAudit` (export the two
    private helpers `describeWriteFailure` and the KNOWN_DRIVER_MESSAGES check from `audit.ts` if needed, do not
    copy them). Row values exactly as the spec §5.6 table; `questionHash: "none"` via an exported constant
    `NO_QUESTION_HASH`.
  - `getDocumentDownload(deps, id, scope, caller: AuditCaller, opts?: { maxBytes?: number }): Promise<DocumentDownload>`
  - `getDocumentDownloadLink(deps, id, scope, caller: AuditCaller, opts?: { expiresInSeconds?: number }): Promise<DocumentDownloadLink>`
  - `interface DocumentDownloadLink { url: string; expiresAt: Date; filename: string; contentType: string; sizeBytes: number | null }`
  - Private helper `resolveStoredOriginal(deps, id, scope): Promise<{ row; store: ObjectStore }>` used by both,
    throwing the existing `NotFoundError` text for every refusal case.

- [ ] **Step 1: Write failing tests.**
  - `packages/db/src/audit-log.test.ts`: `getWeakResultAuditEvents` SQL includes `endpoint in ('ask', 'search')`
    at the top level (same mocked-db style as the existing outcome test); `getAuditLogRowsSince` has **no**
    endpoint filter, so `download` and `download_link` rows ship (assert the generated SQL does not mention
    `endpoint`).
  - `documents.download.test.ts` (use `ask.test-harness.ts`'s `auditDb` and `ADMIN_CALLER`; `FakeObjectStore`):
    - table-driven over both functions: missing id, out-of-scope source, redacted original, no `storageKey`,
      `objectStore: null` → each throws `NotFoundError` with the identical message, and each writes one row with
      `outcome: "error"`, `errorCode: "NOT_FOUND"`, `docIds: [id]`, `sourceIds: []`, `retrievedCount: 0`.
    - store `get` throws `ObjectNotFoundError` → `NotFoundError`; throws `ObjectStoreError` → propagates, row has
      `errorCode: "OBJECT_STORE_ERROR"`.
    - `maxBytes: 10` with `original_size_bytes: 11` → `OriginalTooLargeError`, row `errorCode: "ORIGINAL_TOO_LARGE"`.
    - success rows: `endpoint` `download` / `download_link`, `questionHash: "none"`, `sourceIds: [sourceId]`,
      `retrievedCount: 1`, `embeddingProvider: null`, `model: null`, `channel` from the caller.
    - link: `signedUrlTtlSeconds: null` → `SignedUrlUnavailableError` (audited); requested 9999 s with configured
      300 → store called with 300; requested 60 → 60; the returned URL string appears in no audit row field and no
      captured log line.
  - `apps/api/src/routes/audit-row.test.ts`: `GET /documents/:id/download` writes a `download` row whose channel
    comes from `X-RAG-Channel` (`web`).

- [ ] **Step 2: Run** `pnpm --filter @rag/db test -- audit-log`, `pnpm --filter @rag/services test -- documents.download`,
      `pnpm --filter @rag/api test -- audit-row`. Expected: FAIL.

- [ ] **Step 3: Implement** the db changes, `download-audit.ts`, the helper and both service functions (export
      `getDocumentDownloadLink`, `DocumentDownloadLink`, `NO_QUESTION_HASH` from `src/index.ts`), and pass
      `callerFromRequest(request)` in the API route. Then `grep -rn "auditLog\b\|audit_log" packages apps --include=*.ts`
      (excluding tests and `dist`) and confirm every other reader either filters by `endpoint` or is correct with
      download rows present; fix any that assume every row is a search or ask. Update `docs/reference/API.md`:
      downloads are audited (`endpoint: "download"`), and a store failure is a 502.

- [ ] **Step 4: Build `@rag/db`, `@rag/services`; run** the three suites plus `pnpm --filter @rag/worker test -- docs-gap-digest`.
      Expected: PASS. `wc -l packages/db/src/queries.ts` is lower than 810.

- [ ] **Step 5: Commit** `feat(services): audited original downloads and signed-link issuance`

---

### Task 6: `custom` connector skips a missing staged upload

**Files:**

- Modify: `packages/connectors/src/custom/index.ts` (`list`, `toDocument`)
- Test: `packages/connectors/src/custom/index.test.ts`

**Interfaces:**

- Consumes: Task 1 `ObjectNotFoundError`. No contract change.

- [ ] **Step 1: Write failing tests**: with three claimed uploads where the middle object is missing,
      `list()` resolves with the other two documents in order and logs one `warn` with `{ sourceId, uploadId }` and
      no filename; with a middle object whose `get` throws `ObjectStoreError`, `list()` rejects (page fails as
      today).

- [ ] **Step 2: Run** `pnpm --filter @rag/connectors test -- custom`. Expected: FAIL.

- [ ] **Step 3: Implement**: read uploads with `Promise.allSettled`; drop `ObjectNotFoundError` results with the
      warning; rethrow the first other rejection. Keep the existing `done` / cursor logic on `claimed`, not on the
      surviving documents.

- [ ] **Step 4: Run** the suite. Expected: PASS.

- [ ] **Step 5: Commit** `fix(connectors): one missing staged upload no longer fails and drops its batch`

---

### Task 7: MCP tool `get_original_file`

**Files:**

- Create: `apps/mcp/src/tools/get-original-file.ts`, `apps/mcp/src/tools/get-original-file.test.ts`
- Modify: `apps/mcp/src/server.ts` (register; add to the logged tool list),
  `apps/mcp/src/tools/error-sanitization.test.ts`, `apps/mcp/src/tool-schemas.test.ts` (snapshot),
  `docs/reference/MCP.md`, `docs/architecture/ARCHITECTURE.md` ("six tools" → "seven tools", two places)

**Interfaces:**

- Consumes: Task 5 `getDocumentDownload`, `getDocumentDownloadLink`, `DocumentDownloadLink`; Task 2
  `deps.config.mcp.maxOriginalBytes`; Task 1 errors.
- Produces: `registerGetOriginalFile(server: McpServer, deps: CoreDeps, scope: AuthorizationScope, caller: AuditCaller): void`.
  Input schema: `documentId: z.string().guid()`, `delivery: z.enum(["inline", "link"]).default("inline")`,
  `expiresInSeconds: z.number().int().positive().optional()`.

- [ ] **Step 1: Write failing tests** (real `@rag/services`, fake db/store as in `trigger-sync.test.ts`):
  - inline success: result `content` has one `{ type: "resource", resource: { uri: "documents://<id>/original", mimeType, blob } }`
    whose base64 decodes to the stored bytes, plus one `text` item with title, MIME type and size;
    `structuredContent` is `{ documentId, filename, mimeType, sizeBytes }`.
  - link success: `structuredContent` has `url` and ISO `expiresAt`; **no `text` item contains the URL**;
    `expiresInSeconds: 60` reaches the store as 60.
  - out-of-scope, missing, redacted and storage-disabled each return the same `isError` text in both modes.
  - inline over cap with known size: `isError` naming `ORIGINAL_TOO_LARGE`; with links enabled the text says to
    retry with `delivery: "link"`, with links disabled it does not.
  - inline over cap with **unknown** size (no `original_size_bytes`, no `contentLength`, a stream longer than the
    cap): `isError` `ORIGINAL_TOO_LARGE`, and the fake stream reports it was read no further than cap + one chunk
    and was destroyed.
  - link with signing disabled: `isError` with the `SIGNED_URL_UNAVAILABLE` fixed text.
  - `expiresInSeconds: 0` and `-5` fail input validation.
  - error-sanitization: a store failure returns the generic text and code `OBJECT_STORE_ERROR`.
  - the info log line has `documentId`, principal id, `delivery`, size, and no `url`, title or key.

- [ ] **Step 2: Run** `pnpm --filter @rag/mcp test -- get-original-file error-sanitization`. Expected: FAIL.

- [ ] **Step 3: Implement** following `tools/get-document.ts`, wrapped in `guardToolHandler`, annotations
      `readOnlyHint: true, openWorldHint: false`. Read the inline stream into a buffer with a running byte count and
      `destroy()` it past the cap. Tool description (exact meaning, wording free): returns a document's original
      file; `inline` gives the bytes as base64, `link` gives a short-lived URL; both are for the calling code to
      deliver, parse or store and must never be placed in the model's context or posted in a chat; the link only
      works from inside the deployment's network.

- [ ] **Step 4: Run** the tests, then `pnpm --filter @rag/mcp test -- tool-schemas -u`, review the snapshot diff
      (one new tool, nothing else changed), and the full `pnpm --filter @rag/mcp test`. Expected: PASS.

- [ ] **Step 5: Docs.** `docs/reference/MCP.md`: add the tool (inputs, both outputs, cap, links off by default,
      bearer-credential warning, private-network reachability, audited as `download` / `download_link`), update
      the front matter and intro counts. `ARCHITECTURE.md`: seven tools. Run `node scripts/check-docs.mjs` — no new
      findings.

- [ ] **Step 6: Commit** `feat(mcp): get_original_file tool with inline and signed-link delivery`

---

### Task 8: Whole-branch verification

- [ ] **Step 1:** `pnpm -r build && pnpm typecheck && pnpm lint && pnpm format:check && pnpm test` — all PASS.
- [ ] **Step 2:** `pnpm e2e` (needs Docker) — PASS; if Docker is unavailable, say so in the PR instead of
      claiming it.
- [ ] **Step 3:** `node scripts/check-file-sizes.mjs --all` and `node scripts/check-secrets.mjs --all` — PASS.
- [ ] **Step 4:** grep the diff for `console.`, `process.env` outside the allowed files, and any log call that
      includes `url` — none.
- [ ] **Step 5:** Commit any fixes. The PR description must carry the **BREAKING** egress note for S3 deployments
      and say the Terraform design needs the storage amendment from spec §5.7 (separate branch, not this plan).
