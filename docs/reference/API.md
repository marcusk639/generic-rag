---
title: HTTP API reference
status: current
last_verified: 2026-12-18
verified_against: f29cf6f
answers: Every route the @rag/api Fastify server exposes, with auth, rate limits, request and response shapes, and the error-code to HTTP-status map.
read_when: Calling the HTTP API, changing a route, or debugging a status code or error envelope.
supersedes: [API.md]
code:
  [
    apps/api/src/server.ts,
    apps/api/src/auth.ts,
    apps/api/src/error-handler.ts,
    apps/api/src/routes/,
    packages/core/src/validation.ts,
    packages/services/src/,
  ]
---

# HTTP API reference

The `@rag/api` server (Fastify, default port 3000) exposes 44 routes: two unauthenticated probes, source management, document fetch and download, retrieval (`/search`), grounded answers (`/ask`, `/ask/stream`), answer feedback, the admin API for per-consumer and per-source generation prompts, access groups, sensitivity labels and protected-term lists. Every route except `/health` and `/ready` needs `Authorization: Bearer <credential>`. A global rate limit of 60 requests per minute applies per credential, with tighter per-route limits on `/ask`, `/ask/stream`, sync, purge and the admin write routes. Every error uses the envelope `{ "error": { "code", "message" } }`.

Each route is a thin adapter over `@rag/services`. The MCP server calls the same service functions; see [MCP.md](./MCP.md). How to run the server is in the root [`AGENTS.md`](../../AGENTS.md) (`pnpm dev:api`).

## Endpoint summary

| Method | Path                                                             | Auth         | Rate limit | Purpose                                                  |
| ------ | ---------------------------------------------------------------- | ------------ | ---------- | -------------------------------------------------------- |
| GET    | `/health`                                                        | none         | exempt     | Liveness probe                                           |
| GET    | `/ready`                                                         | none         | exempt     | Readiness: the database answers a ping                   |
| POST   | `/sources`                                                       | admin only   | 60/min     | Register a source                                        |
| GET    | `/sources`                                                       | any          | 60/min     | List the sources the caller can see                      |
| GET    | `/sources/:id`                                                   | in scope     | 60/min     | Get one source                                           |
| DELETE | `/sources/:id`                                                   | in scope     | **6/min**  | Purge a source and everything ingested from it           |
| POST   | `/sources/:id/sync`                                              | in scope     | **6/min**  | Enqueue an ingestion job                                 |
| POST   | `/sources/:id/permission-enforcement`                            | admin only   | **6/min**  | Turn per-document permission trimming on or off          |
| POST   | `/sources/:id/documents`                                         | in scope     | 60/min     | Upload one file into a `custom` source                   |
| GET    | `/documents/:id`                                                 | in scope     | 60/min     | Full parsed document (markdown and allowlisted metadata) |
| GET    | `/documents/:id/download`                                        | in scope     | 60/min     | Original file bytes as an attachment                     |
| POST   | `/search`                                                        | any (scoped) | 60/min     | Hybrid retrieval, no LLM call                            |
| POST   | `/ask`                                                           | any (scoped) | **10/min** | Retrieval and grounded generation                        |
| POST   | `/ask/stream`                                                    | any (scoped) | **10/min** | Same as `/ask`, streamed as server-sent events           |
| POST   | `/feedback`                                                      | any          | 60/min     | Record a helpful or not-helpful vote on an answer        |
| GET    | `/admin/consumers/:consumerId/prompts/generation-system`         | prompt admin | 60/min     | Read a consumer's active generation prompt               |
| PUT    | `/admin/consumers/:consumerId/prompts/generation-system`         | prompt admin | **20/min** | Screen and store (or replace) it                         |
| POST   | `/admin/consumers/:consumerId/prompts/generation-system/preview` | prompt admin | **20/min** | Screen and compose without saving                        |
| DELETE | `/admin/consumers/:consumerId/prompts/generation-system`         | prompt admin | **20/min** | Revoke it; the consumer falls back to native             |
| GET    | `/admin/sources/:sourceId/prompts/generation-system`             | prompt admin | 60/min     | Read a source's active generation prompt                 |
| PUT    | `/admin/sources/:sourceId/prompts/generation-system`             | prompt admin | **20/min** | Screen and store (or replace) it                         |
| POST   | `/admin/sources/:sourceId/prompts/generation-system/preview`     | prompt admin | **20/min** | Screen and compose without saving                        |
| DELETE | `/admin/sources/:sourceId/prompts/generation-system`             | prompt admin | **20/min** | Revoke it; the source adds no instructions               |
| GET    | `/admin/access-groups`                                           | admin only   | 60/min     | List access groups with active member and source counts  |
| POST   | `/admin/access-groups`                                           | admin only   | **30/min** | Create an access group                                   |
| GET    | `/admin/access-groups/:groupId`                                  | admin only   | 60/min     | Get one access group                                     |
| GET    | `/admin/access-groups/:groupId/members`                          | admin only   | 60/min     | List a group's members (`?includeRevoked=true` for all)  |
| POST   | `/admin/access-groups/:groupId/members`                          | admin only   | **30/min** | Add a member (re-activates a revoked membership)         |
| DELETE | `/admin/access-groups/:groupId/members/:userId`                  | admin only   | **30/min** | Revoke a membership (soft; the row is kept)              |
| GET    | `/admin/access-groups/:groupId/sources`                          | admin only   | 60/min     | List a group's source grants (`?includeRevoked=true`)    |
| POST   | `/admin/access-groups/:groupId/sources`                          | admin only   | **30/min** | Grant the group a source                                 |
| DELETE | `/admin/access-groups/:groupId/sources/:sourceId`                | admin only   | **30/min** | Revoke the group's grant (soft; the row is kept)         |
| GET    | `/admin/labels`                                                  | admin only   | 60/min     | List sensitivity labels (`?includeRetired=true` for all) |
| POST   | `/admin/labels`                                                  | label admin  | **30/min** | Create a sensitivity label                               |
| PATCH  | `/admin/labels/:labelId`                                         | label admin  | **30/min** | Edit a label                                             |
| DELETE | `/admin/labels/:labelId`                                         | label admin  | **30/min** | Retire a label (soft; the row is kept)                   |
| GET    | `/admin/label-policy`                                            | admin only   | 60/min     | Current label policy and the labels it actually serves   |
| GET    | `/admin/label-policy/versions`                                   | admin only   | 60/min     | Policy history, newest first                             |
| POST   | `/admin/label-policy`                                            | label admin  | **30/min** | Append a policy version                                  |
| PUT    | `/admin/sources/:sourceId/label`                                 | label admin  | **30/min** | Set a source's declared label and label source           |
| GET    | `/admin/protected-term-lists`                                    | admin only   | 60/min     | List protected-term lists                                |
| GET    | `/admin/protected-term-lists/:listId/changes`                    | admin only   | 60/min     | A list's change history                                  |
| POST   | `/admin/protected-term-lists`                                    | terms admin  | **30/min** | Create an empty list                                     |
| POST   | `/admin/protected-term-lists/:listId/import`                     | terms admin  | **30/min** | Import terms from a CSV (append or replace)              |
| POST   | `/admin/protected-term-lists/:listId/retire`                     | terms admin  | **30/min** | Retire a list (soft; it stops screening)                 |

"Prompt admin" means the principal may manage the prompt in the path. On a consumer route that is a global prompt admin for any consumer, or a client admin for its own consumer only (see [Consumer prompts](#consumer-prompts-admin)). On a source route it is a global prompt admin only (see [Source prompts](#source-prompts-admin)). Every other caller gets 403. "In scope" means the caller is admin or the source is in its allowed set. Otherwise the route returns 404, never 403, so the caller can't learn that the source exists. "Any (scoped)" means retrieval is confined to the caller's allowed sources.

## Conventions

- Bodies are JSON, except the multipart upload and the file download.
- The request body limit is 25 MB (`bodyLimit` in `apps/api/src/server.ts`).
- Timestamps are ISO 8601 strings with a timezone.
- Validation uses zod (`fastify-type-provider-zod`). A schema failure returns 400 `VALIDATION_ERROR`, with the field path in the message.
- No route ever returns a source's `config` blob. It can hold site, folder and mailbox identifiers and credential-like values, so `toPublicSource` (`packages/db/src/queries.ts`) strips it on create, list and get.

## Authentication and scoping

`createAuthHook` (`apps/api/src/auth.ts`) reads the bearer credential and passes it to the `AuthProvider` built by `buildAuthProvider` (`packages/runtime/src/index.ts`). Under `AUTH_PROVIDER=composite`, the default, the verifiers are tried in this order:

| Verifier       | Credential                                                                                          | Resolves to                                                                                                                                                                    |
| -------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| static-token   | A value from `API_TOKENS` or a `token` in `API_PRINCIPALS`                                          | `API_TOKENS` give admin (deny-all when `API_ENFORCE_SCOPING=true`); `API_PRINCIPALS` entries give their `allowedSourceIds`, or admin with `isAdmin`                            |
| oidc           | An IdP JWT (only when `OIDC_ISSUER` and `OIDC_AUDIENCE` are set)                                    | Admin if a claim value is in `OIDC_ADMIN_CLAIMS`; otherwise the union of `OIDC_SCOPE_MAP` entries                                                                              |
| internal-scope | An HS256 JWT signed by the web BFF or the Teams bot (only when `INTERNAL_SCOPE_JWT_SECRETS` is set) | Its `sub` and `allowedSourceIds` claims, plus `shared: true` for a Teams channel or group chat (such a caller sees only `source`-mode documents); the token expires after 60 s |

Each verifier can also attach a `consumerId` — the consumer whose generation prompt `/ask` uses — and only from configuration bound to the credential: an `API_PRINCIPALS` entry's `consumerId`, an `OIDC_CONSUMER_MAP` entry for the token's `azp`/`appid`, or the `consumerId` bound to the `INTERNAL_SCOPE_JWT_SECRETS` signer that verified the token. No request body field or header can set it. The global prompt-management capability (any consumer) comes only from an `API_PRINCIPALS` entry with `isAdmin` and `canManagePrompts`, or an OIDC admin carrying an `OIDC_PROMPT_ADMIN_CLAIMS` value. The client-admin capability (own consumer only) comes only from an `API_PRINCIPALS` entry with a `consumerId` and `canManageOwnPrompt`, or an OIDC token whose client is mapped in `OIDC_CONSUMER_MAP` and that carries an `OIDC_CONSUMER_PROMPT_ADMIN_CLAIMS` value. Scope tokens (web BFF, Teams bot) never carry either.

A credential that no verifier accepts gets 401 `UNAUTHORIZED` ("Missing bearer token" or "Invalid bearer token"). Retrieval routes then turn the principal into an `AuthorizationScope` (`scopeFromRequest` in `apps/api/src/routes/authz.ts`). A caller's `sourceIds` filter can only narrow inside that scope, never widen it. A scoped principal with an empty set sees nothing. The principal model, the DB-backed grants the web app uses, and how to issue tokens are in [ACCESS-CONTROL.md](../operations/ACCESS-CONTROL.md). The env vars are annotated in `env.example`.

Two settings shape that scope further:

- **Knowledge bases** (`CONSUMER_KNOWLEDGE_BASES`). A knowledge base is the set of sources one consumer answers from, and it may mix source kinds, such as a SharePoint site and a Google Drive folder. When the principal's `consumerId` has an entry, the scope is narrowed to the entry's sources intersected with what the caller may read. An admin calling through that consumer is narrowed too, and then sees only `source`-mode documents. An entry never widens a scope, and an empty entry reads nothing. Two agents with different consumer ids therefore retrieve from disjoint sets on the same deployment.
- **On-behalf-of users** (`OIDC_USER_GRANTS=true`). An agent that calls with an OIDC on-behalf-of token (`azp` names the agent, `oid` names the user) reads what that user may read: the sources the token's claims map to, plus the user's access-group and direct grants, the same grants the web app reads. Grants apply only to a client mapped in `OIDC_CONSUMER_MAP` and only to a GUID `oid` (matched lower-cased), so an agent registered under an unmapped client id gets its claims alone. The knowledge base of the agent's consumer then narrows that set. The user's directory groups apply per-document ACLs as for any OIDC caller. A failed grant lookup fails the request with 503 `GROUP_RESOLUTION_FAILED`. An MCP session bound this way is retired after `ACL_GROUP_CACHE_SECONDS`, so a revoked grant stops applying.

## Rate limits

Rate limiting uses `@fastify/rate-limit`, registered in `buildServer` (`apps/api/src/server.ts`).

| Scope                                                                                       | Limit         | Where set                                             |
| ------------------------------------------------------------------------------------------- | ------------- | ----------------------------------------------------- |
| Every route except `/health`, `/ready`                                                      | 60 per minute | `server.ts`                                           |
| `POST /ask`, `POST /ask/stream`                                                             | 10 per minute | `routes/ask.ts` route `config.rateLimit`              |
| `POST /sources/:id/sync`, `POST /sources/:id/permission-enforcement`, `DELETE /sources/:id` | 6 per minute  | `routes/sources.ts` route `config.rateLimit`          |
| Consumer-prompt PUT, preview and DELETE                                                     | 20 per minute | `routes/consumer-prompts.ts` route `config.rateLimit` |

The bucket key is the JWT `sub` claim when the bearer is a JWT, then the first 48 characters of a non-JWT token, then the client IP. The `sub` is read before verification. That is acceptable for bucketing, because a forged `sub` only escapes the forger's own limit. When a limit is exceeded, the server returns 429 with code `CLIENT_ERROR`.

## Request limits

| Limit                                | Value                                                                           | Source                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `topK` default                       | `DEFAULT_TOP_K`, 12 unless configured                                           | `packages/core/src/config-schema.ts` `defaultTopK`                    |
| `/search` `topK` max; `query` length | 100; 1–1000 chars                                                               | `routes/search.ts` `SearchBody`                                       |
| `/ask` `topK` max; `question` length | 30 (`MAX_ASK_TOP_K`); 1–2000 chars                                              | `packages/core/src/validation.ts`, `routes/ask.ts` `AskBody`          |
| `history`                            | at most 12 turns, each at most 4000 chars                                       | `validation.ts` `MAX_HISTORY_TURNS`, `MAX_HISTORY_TURN_CHARS`         |
| `filter`                             | at most 20 keys (key ≤ 64 chars); at most 50 values per key (value ≤ 256 chars) | `validation.ts` `filterSchema`                                        |
| Source `name`                        | 1–120 chars                                                                     | `routes/sources.ts` `CreateSourceBody`                                |
| Upload                               | one file, at most 25 MB                                                         | `server.ts` multipart `limits`                                        |
| Feedback `comment`                   | at most 1000 chars                                                              | `routes/feedback.ts` `FeedbackBody`                                   |
| Consumer prompt body; `content`      | 64 KB; 1–8000 code points after NFC                                             | `routes/consumer-prompts.ts`, `packages/core/src/prompt-screening.ts` |
| `:consumerId`                        | `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`                                            | `packages/core/src/consumer-id.ts`                                    |

## Error codes

`STATUS_BY_CODE` (`apps/api/src/error-handler.ts`) maps each `RagError.code` to a status. Any code not in the map returns 500.

| Code                        | Status | Raised by                                                                                                                                                                                                                                        |
| --------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `VALIDATION_ERROR`          | 400    | Schema failure, malformed JSON, bad upload (wrong kind, MIME type, empty file)                                                                                                                                                                   |
| `UNAUTHORIZED`              | 401    | Auth hook (missing or rejected credential)                                                                                                                                                                                                       |
| `FORBIDDEN`                 | 403    | `POST /sources`, `POST /sources/:id/permission-enforcement` or any access-group route from a non-admin principal; a consumer-prompt route without the prompt-management capability for that consumer                                             |
| `CONFLICT`                  | 409    | A consumer-prompt write lost a race; an access-group name is taken (sent by the route, not a `RagError`)                                                                                                                                         |
| `PRECONDITION_FAILED`       | 412    | Consumer-prompt `If-Match` does not match the active prompt (route)                                                                                                                                                                              |
| `PROMPT_REJECTED`           | 422    | Consumer-prompt screening found a problem; the body carries the report (route)                                                                                                                                                                   |
| `NOT_FOUND`                 | 404    | Unknown or out-of-scope id; unknown route                                                                                                                                                                                                        |
| `OBJECT_NOT_FOUND`          | 404    | The object store has no object under the key. `GET /documents/:id/download` turns it into `NOT_FOUND` (`getDocumentDownload`), so it reaches a client only as a backstop                                                                         |
| `SYNC_ALREADY_RUNNING`      | 409    | pg-boss declined the sync insert (see [sync](#post-sourcesidsync))                                                                                                                                                                               |
| `ACL_ENFORCEMENT_DISABLED`  | 409    | `POST /sources/:id/permission-enforcement` enabling while `ACL_ENFORCEMENT` is off (no caller-group resolver)                                                                                                                                    |
| `COMPLIANCE_VIOLATION`      | 422    | The sensitive-data or content screen refused the question, search query or prompt                                                                                                                                                                |
| `CLIENT_ERROR`              | 4xx    | Other Fastify client errors, e.g. 413 oversized upload, 429 rate limit                                                                                                                                                                           |
| `ORIGINAL_TOO_LARGE`        | 413    | An original file is over the caller's byte cap (`getDocumentDownload` with `maxBytes`; the MCP `get_original_file` tool's `MCP_MAX_ORIGINAL_BYTES`). The HTTP route sets no cap                                                                  |
| `INTERNAL_ERROR`            | 500    | Anything unrecognised                                                                                                                                                                                                                            |
| `SIGNED_URL_UNAVAILABLE`    | 501    | A signed download link was asked for but `OBJECT_STORE_SIGNED_URLS` is off or the store cannot sign (`getDocumentDownloadLink`; fixed text)                                                                                                      |
| `CONNECTOR_AUTH_ERROR`      | 502    | Connector credentials rejected                                                                                                                                                                                                                   |
| `PARSER_ERROR`              | 502    | Parser sidecar failure                                                                                                                                                                                                                           |
| `EMBEDDING_ERROR`           | 502    | Embedding provider failure, including its 429s                                                                                                                                                                                                   |
| `OBJECT_STORE_ERROR`        | 502    | Object-store failure, e.g. during `GET /documents/:id/download`. Not echoable: the client gets generic text and the provider's message is never logged (only the code, the cause's class name, HTTP status and identifier-shaped SDK error code) |
| `GENERATION_NOT_CONFIGURED` | 503    | `/ask` or `/ask/stream` with no generation provider                                                                                                                                                                                              |
| `STORAGE_NOT_CONFIGURED`    | 503    | Upload with no object store configured                                                                                                                                                                                                           |
| `EGRESS_BLOCKED`            | 503    | The egress allow-list refused the provider host (`EGRESS_ALLOWED_HOSTS`)                                                                                                                                                                         |
| `CONNECTOR_TRANSIENT_ERROR` | 503    | Connector source throttled or unavailable                                                                                                                                                                                                        |

The code is always returned. The message is echoed only for the audited codes in `ECHOABLE_ERROR_CODES` (`packages/core/src/errors.ts`): `VALIDATION_ERROR`, `FORBIDDEN`, `NOT_FOUND`, `SYNC_ALREADY_RUNNING`, `ACL_ENFORCEMENT_DISABLED`, `COMPLIANCE_VIOLATION`, `EGRESS_BLOCKED`, `GENERATION_NOT_CONFIGURED` and `STORAGE_NOT_CONFIGURED`. Other codes get fixed text: "Upstream service error" for 502, "Service temporarily unavailable" for 503 and "Internal server error" otherwise. The real message is logged, and 5xx errors are sent to Sentry. The MCP server applies the same echo rule.

## Endpoints

### GET /health and GET /ready

`/health` returns `200 {"status":"ok"}` while the process is up. `/ready` pings the database. It returns `200 {"status":"ready"}`, or `503 {"status":"not-ready","error":"database unavailable"}`. The error text is fixed and does not carry the driver error.

### POST /sources

Admin only. Registers a source. The API doesn't inspect `config`; the connector validates it with its zod schema when a sync runs.

```json
{
  "kind": "sharepoint",
  "name": "Staff knowledge base",
  "config": { "siteId": "<host>,<site-guid>,<web-guid>", "driveId": "b!..." }
}
```

`kind` is one of `sharepoint`, `gdrive`, `gmail`, `outlook`, `custom`, `git-markdown`, `ecfr-part4` (`SourceKind` in `packages/core/src/types.ts`). The `config` shape for each kind is in [CONNECTORS.md](./CONNECTORS.md).

Returns **201** with the source row minus `config`: `id`, `kind`, `name`, `cursor`, `lastSyncedAt`, `createdAt`, `updatedAt`, `labelId`, `labelSource`, and the deprecated, unread `dataClass`. A new source has no label (`labelId: null`), so every document it syncs is refused until a label admin gives it one with `PUT /admin/sources/:sourceId/label` (see [Sensitivity labels](#sensitivity-labels-admin)).

### GET /sources

Returns **200** `{ "sources": [ <source row minus config>, ... ] }`. An admin sees every source. A scoped caller sees only the sources in its allowed set, and an empty scope gets `[]`.

### GET /sources/:id

Returns **200** with one source row minus `config`. Returns 404 if the source doesn't exist or is outside the caller's scope. `:id` must be a UUID, otherwise the route returns 400.

### DELETE /sources/:id

Permanently deletes the source. The database cascade removes its documents, chunks, ingestion jobs and pending uploads. Then `purgeSource` (`packages/services/src/sources.ts`) deletes each stored original from the object store. If an object delete fails, it is logged with marker `purge.object_orphaned` and the request still succeeds. Returns **204** with no body, or 404 if the source is unknown or out of scope.

### POST /sources/:id/sync

Enqueues a background sync and returns at once. The worker does the work (see [ARCHITECTURE.md](../architecture/ARCHITECTURE.md) for the queue). A JSON body is required, and `{}` is valid.

| Field  | Type                        | Default         | Notes                                                                     |
| ------ | --------------------------- | --------------- | ------------------------------------------------------------------------- |
| `mode` | `"full"` \| `"incremental"` | `"incremental"` | `full` ignores the stored cursor and re-enumerates; `incremental` uses it |

Returns **202** with `{ "jobId": "<pg-boss id>", "ingestionId": "<ingestion_jobs id>", "mode": "full" }`. `triggerSync` is the only code that creates `ingestion_jobs` rows.

A second sync for the same source does **not** return an error. The `rag.sync_source` queue runs under pg-boss's `singleton` policy, which allows one _active_ job per `singletonKey` (`sync:<sourceId>`). A new trigger is queued behind the active job and returns 202. The route returns 409 `SYNC_ALREADY_RUNNING` only when pg-boss returns no job id for the insert (`enqueueSync` in `packages/ingestion/src/queue.ts`). In that case the `ingestion_jobs` row it just created is deleted. Returns 404 if the source is unknown or out of scope.

### POST /sources/:id/permission-enforcement

Admin only. Turns per-document permission trimming (D-39) on or off for one source. A non-admin principal gets 403 `FORBIDDEN` before any database read. `:id` must be a UUID. The body is required and has exactly one field:

```json
{ "enabled": true }
```

**Enabling** works only on a `sharepoint` source (any other kind gets 400 `VALIDATION_ERROR`). It also needs a caller-group resolver: while `ACL_ENFORCEMENT` is off, enabling gets 409 `ACL_ENFORCEMENT_DISABLED` and changes nothing, because every scoped caller would resolve to no principals and the whole source would vanish without an error. Disabling works either way. In one transaction (`setSourcePermissionEnforcement`, `packages/db/src/document-acl.ts`) it sets the source's `enforcePermissions`, puts every existing document of the source in `document` mode with no access entries, and clears the source's cursor. Only after that commits, `setPermissionEnforcement` (`packages/services/src/sources.ts`) enqueues a **full** sync through `triggerSync`. Returns **202**:

```json
{
  "sourceId": "<uuid>",
  "enforcePermissions": true,
  "sync": {
    "jobId": "<pg-boss id>",
    "ingestionId": "<ingestion_jobs id>",
    "mode": "full"
  }
}
```

Until that sync reaches a document, the document is hidden from every scoped caller. Admins still see it. As the sync re-reads each item, it writes the item's SharePoint permissions as the document's access list, and the document is then served only to callers whose principals match it. A sync already running when enforcement is turned on cannot cancel the resync: the full job queues behind it (`singleton` policy) and starts from a null cursor whatever cursor the running sync writes when it finishes. Enabling a source that already enforces does not hide its documents again. It only enqueues another full sync, which is how to recover when the enqueue failed (the request then returned an error, and the documents stay hidden).

**Disabling** works on any source. It returns every document of the source to `source` mode, deletes their access entries, keeps the cursor and enqueues nothing. Returns **200** with `"sync": null`.

Returns 404 if the source does not exist. `enforcePermissions` cannot be set in `POST /sources`' `config` (400): this endpoint is its only writer.

The API serves document-level access only when it can read callers' groups: set `ACL_ENFORCEMENT=true` with the `MS_*` Graph credentials on api and mcp (on Azure, `features.aclEnforcement`). Without it, every scoped caller sees only `source`-mode documents, so an enforcing source is hidden from all of them. A shared scope token (a Teams channel or group chat, `shared: true`) never gets document-level principals.

**Use `MS_AUTH=certificate` (or managed identity once it is confirmed) for an enforcing source.** SharePoint's app-only REST API is expected to refuse client-secret tokens, and the connector reads site-group members through it. With `MS_AUTH=secret`, every item shared through a SharePoint site group would then be stored with an unreadable access list, hidden from everyone (it fails closed). This is not yet verified against a live tenant (spike Q2, [`2026-12-sharepoint-acl.md`](../architecture/spikes/2026-12-sharepoint-acl.md)).

### POST /sources/:id/documents

Uploads one file into a `custom` source (`multipart/form-data`, one file part).

1. The route checks the source's kind, that an object store is configured, the MIME type, the size, and that the file isn't empty.
2. It writes the bytes to the object store at `uploads/<sourceId>/<uuid>` and records a `pending_uploads` row.
3. It enqueues an incremental sync. On the worker, the `custom` connector claims the staged file and ingests it like any other document.

Accepted MIME types (`ALLOWED_UPLOAD_MIME`): PDF, `.docx`, `.doc`, `.xlsx`, `.xls`, `.pptx`, `.ppt`, `text/plain`, `text/markdown`, `text/csv`, `text/html`.

Returns **202** with the sync result plus `documentId` (the new `externalId`) and `filename`. Errors:

- 400 for a non-`custom` source, an unsupported type, an empty file, or a request with no file
- 413 `CLIENT_ERROR` for a file over 25 MB
- 503 `STORAGE_NOT_CONFIGURED` when no object store is configured
- 404 when the source is unknown or out of scope

### GET /documents/:id

Returns **200** with the stored document row. It includes `markdown`, `title`, `sourceId`, `externalId`, `mimeType`, `sourceModifiedAt` and `sizeBytes`. `metadata` has passed through the allowlist (`sanitizeMetadata` in `packages/core/src/metadata-policy.ts`). Only these fields survive: `title`, `url`, `mimeType`, `sizeBytes`, `createdAt`, `modifiedAt`. `url` survives only when the document's sensitivity label, and every label the ingest gate applied to it, has `exposeSourceUrl`. `sensitivityLabel` is the label's name, omitted when the document has none. A missing document, an out-of-scope one, and one the current label policy does not serve (label not allowed, retired, in `LABELS_NEVER_ALLOW`, or quarantined) all return the same 404, so a caller can't probe for existence.

### GET /documents/:id/download

Streams the original bytes with `Content-Type` and `Content-Disposition: attachment; filename="<sanitised title>"`. A title with characters outside printable ASCII gets an ASCII `filename` (each such character becomes `_`) plus `filename*=UTF-8''<percent-encoded title>` (RFC 6266), which browsers prefer. Returns 404, with the same scope rule as above, when:

- the document has no stored original
- no object store is configured
- identifiers were redacted from it at ingest (`metadata.redactedIdentifierCount > 0`)
- the object store no longer holds the object (`ObjectNotFoundError` from the store)

A storage failure (provider 5xx, network error, rejected credentials) returns **502** `OBJECT_STORE_ERROR` with the fixed text "Upstream service error"; the provider's message never reaches the client.

Every download attempt is audited, refusals included: `getDocumentDownload` (`packages/services/src/documents.ts`) writes one `audit_log` row with `endpoint: "download"`, `question_hash` `"none"`, `doc_ids` the requested id and the channel from `X-RAG-Channel` (see `recordDownloadAudit` in `packages/services/src/download-audit.ts`). The row is `ok` once the object is opened; a client that disconnects mid-stream is not tracked. If the row cannot be written the file is still served, and the lost row is logged with the document id (never the driver's error text).

### POST /search

Hybrid dense and sparse retrieval with no LLM call. The design is in [ARCHITECTURE.md](../architecture/ARCHITECTURE.md).

```json
{
  "query": "vacation policy",
  "topK": 6,
  "sourceIds": ["<uuid>"],
  "filter": { "category": ["hr", "policy"] }
}
```

`filter` matches `documents.metadata->>key`. Values for one key are OR-ed and separate keys are AND-ed. The query is screened before it is embedded, with or without a generator configured: the content screen, then the sensitive-data scan under `GENERATION_SENSITIVE_POLICY` and `SENSITIVE_PATTERN_SETS`. A blocking match returns 422 `COMPLIANCE_VIOLATION` with a message such as `Sensitive data detected in the search query (patterns: …). Remove personal identifiers from the query and search again.` The service fetches twice `topK` candidates, removes near-identical copies of the same passage, screens each remaining passage the same way and drops any that would block, and then truncates to `topK`. So `/search` can return fewer than `topK` results, or none, even when the index holds more matches. The pipeline is in [RETRIEVAL.md](../architecture/RETRIEVAL.md#search).

Returns **200** `{ "results": [ ... ] }`. Each result looks like this:

```json
{
  "text": "...chunk text...",
  "score": 1.0,
  "denseScore": 0.84,
  "sparseScore": 0.12,
  "keywordCoverage": 0.5,
  "document": {
    "id": "<uuid>",
    "title": "Employee Handbook",
    "sourceId": "<uuid>",
    "sourceKind": "sharepoint",
    "hasOriginal": true,
    "metadata": { "mimeType": "application/pdf" },
    "sensitivityLabel": "Internal"
  },
  "chunk": {
    "id": "<uuid>",
    "ordinal": 12,
    "headingPath": ["Time Off", "Vacation"],
    "page": 14
  }
}
```

- `score` is the RRF score divided by the top score in this result set, so the top hit is always 1.0. It ranks results within one response; it is not an absolute relevance measure.
- `denseScore` and `sparseScore` are the raw scores from each retriever, which show which arm surfaced a result.
- `keywordCoverage` is the fraction of the query's lexemes present in the chunk.
- `rerankScore` appears only when a reranker ran.
- `document.url` (and `metadata.url`) appear only when the document's label, and every label the ingest gate applied to it (escalations included), has `exposeSourceUrl`.
- `document.sensitivityLabel` is the label's name, omitted when the document has none.
- Only documents the current label policy serves are returned (see [Sensitivity labels](#sensitivity-labels-admin)); this applies to admin callers too.

### POST /ask

Retrieval followed by grounded generation. It requires `GENERATION_PROVIDER` and `GENERATION_MODEL`; without them it returns 503 with this body:

```json
{
  "error": {
    "code": "GENERATION_NOT_CONFIGURED",
    "message": "Generation is not configured. Set GENERATION_PROVIDER and GENERATION_MODEL to enable /ask."
  }
}
```

The body takes `question`, plus `topK`, `sourceIds` and `filter` as on `/search`, plus an optional `history`. `history` is an array of `{ "role": "user" | "assistant", "content": string }`. It is used only to rewrite a follow-up into a standalone retrieval query; the answer is always generated from `question`.

Response **200**:

```json
{
  "answer": "Full-time staff accrue 15 days per year [1].",
  "citations": [
    {
      "index": 1,
      "documentId": "<uuid>",
      "title": "Employee Handbook",
      "downloadable": true,
      "chunkId": "<uuid>",
      "chunkIds": ["<uuid>", "<uuid>"],
      "score": 1.0,
      "modifiedAt": "2026-01-15",
      "sensitivityLabel": "Open",
      "url": "https://..."
    }
  ],
  "retrieved": [],
  "reviewStatus": "draft_requires_practitioner_review",
  "disclaimer": "Draft — AI-generated and may be inaccurate. Requires review by a qualified practitioner before use.",
  "answerId": "<uuid>"
}
```

| Citation field     | Notes                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------- |
| `index`            | Matches an `[N]` marker in `answer`. Only citations the answer actually uses are returned |
| `chunkId`          | Best-ranked chunk from that document                                                      |
| `chunkIds`         | Every chunk from that document that went into the prompt, in order                        |
| `score`            | Normalised score of the best chunk (relative, 0–1)                                        |
| `downloadable`     | True when the original is stored; fetch it with `GET /documents/:id/download`             |
| `modifiedAt`       | `YYYY-MM-DD`, present only when the document metadata has a date                          |
| `sensitivityLabel` | The document's label name; present only when it has one                                   |
| `url`              | Present only when the document's label and every gate label have `exposeSourceUrl`        |

`retrieved` has the same shape as the `/search` results. `reviewStatus` and `disclaimer` are set by the server on every answer (`REVIEW_STATUS` and `ANSWER_DISCLAIMER` in `packages/services/src/ask.ts`). AI output is a draft that a qualified practitioner must review, so clients must not drop these fields. `answerId` is the key that `/feedback` takes.

If nothing is left after retrieval and the relevance floor, no LLM call is made. The response is then `answer: "The available documents do not contain enough information to answer that."` with empty `citations` and `retrieved`, the same `reviewStatus` and `disclaimer`, and an `answerId`.

The question is screened for personal identifiers (and, when `SENSITIVE_PATTERN_SETS` enables them, other sensitive patterns) before retrieval, and the assembled prompt is screened before it goes to an external provider. Under `sensitivePolicy=block`, either screen returns 422 `COMPLIANCE_VIOLATION`. See [CONTENT-SAFETY-DESIGN.md](../compliance/CONTENT-SAFETY-DESIGN.md).

### POST /ask/stream

`/ask/stream` takes the same body, runs the same pipeline, and has the same 10/min limit as `/ask`. The answer arrives as `text/event-stream`.

- A request with no generator returns the JSON 503 before streaming starts. So do validation, auth and rate-limit failures.
- Once streaming has started, the status is already 200, so any later failure arrives as an `error` event.
- Only `done` marks a finished answer. Tokens followed by `error` are incomplete. That includes a model stream that ends without reporting a finish reason, such as a dropped connection: it is an `error`, and its audit row has `error_code` `GENERATION_INCOMPLETE`.

| Event   | `data`                                                                                                                                        |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `token` | A JSON-encoded string chunk of the answer                                                                                                     |
| `done`  | `{ citations, citationWarnings, retrieved, reviewStatus, disclaimer, answerId }`                                                              |
| `error` | `{ "message": "Generation failed." }`, or `{ code, message }` for `EGRESS_BLOCKED` and `COMPLIANCE_VIOLATION` only (`STREAMABLE_ERROR_CODES`) |

When retrieval finds nothing, the stream sends the fixed refusal string as one `token` event, followed by `done`. If the client disconnects, the server stops pulling from the model. The audit log records an `aborted` row, which keeps no question or answer text. `apps/web` (`src/lib/stream-chat.ts`) is the consumer of this stream.

### POST /feedback

```json
{
  "answerId": "<uuid>",
  "rating": "helpful",
  "comment": "optional, at most 1000 chars"
}
```

`rating` is `helpful` or `not_helpful`. Returns **204**.

- The voter's identity comes from the authenticated principal's `subject`, never from the body. Admin and static-token callers have no subject, so their identity is recorded as null.
- Votes are upserted on `(answer_id, principal_subject)` with `NULLS NOT DISTINCT` (migration `0018_answer_feedback.sql`). A repeat vote replaces the earlier one, and all null-subject votes on an answer share one row.
- `answerId` isn't checked against any stored answer.

### Consumer prompts (admin)

A consumer is an application that calls `/ask` (the web BFF, the Teams bot, an integration), identified by the `consumerId` its credential carries (see [Authentication and scoping](#authentication-and-scoping)). An admin can customize the generation system prompt for one consumer; every other consumer keeps the native prompt. The prompt is composed deterministically (`packages/rag/src/prompts/compose.ts`):

| Mode      | Composition                                                                   |
| --------- | ----------------------------------------------------------------------------- |
| `combine` | persona → safety floor → native guidance → consumer block → closing line      |
| `replace` | safety floor → consumer block → closing line (persona and native guidance go) |

The safety floor (untrusted-data rule, grounding, `[N]` citations, exact identifiers, the coverage A/B/C rules with the exact refusal sentence, and never revealing the instructions) is in every composition. The closing line states that the floor outranks the consumer text, which outranks the native guidance, so consumer text never ends the prompt. A consumer prompt is not an access control: retrieval scope and the code-level guards apply regardless.

All four routes take `:consumerId` in the path and require the prompt-management capability for that consumer (403 `FORBIDDEN`, checked before any validation or read, so a 403 never reveals whether another consumer has a prompt). A global prompt admin may manage any consumer; a client admin only the consumer its own credential carries, compared exactly. Client admins may use both modes: the safety floor is kept in each. The routes log the consumer id and screening rule ids only, never prompt content. Writes record the principal's actor (an `API_PRINCIPALS` `label`, a token fingerprint, or `oidc:<oid|sub>`) as `created_by`/`revoked_by`.

**PUT** stores a prompt, revoking the previous one. The body is exactly `{ "mode": "combine" | "replace", "content": string }` (unknown keys are rejected). The content is canonicalized (line endings to LF, Unicode NFC) and screened. Any finding rejects it with 422:

```json
{
  "error": {
    "code": "PROMPT_REJECTED",
    "message": "consumer prompt rejected by screening",
    "report": {
      "ok": false,
      "screenerVersion": "1",
      "findings": [
        {
          "ruleId": "intent.override",
          "category": "override",
          "span": { "start": 0, "end": 34 }
        }
      ],
      "truncated": false
    }
  }
}
```

Spans are UTF-16 offsets into the canonical content; the report never repeats the matched text. Rules cover size, disallowed code points (controls, format characters including bidi and tag characters, private use, unassigned, variation selectors), mixed-script words, template placeholders, composition delimiters and chat role markers, HTML comments, instruction-override and reveal-the-instructions phrasing (negated forms such as "never reveal your instructions" pass), disabling grounding, citations or refusal, base64-like runs over 200 characters, credential-shaped strings, and sensitive data under the deployment's active `SENSITIVE_PATTERN_SETS`. URLs and email addresses are allowed. Screening is a lint for a privileged upload, not the security boundary.

Example:

```http
PUT /admin/consumers/intranet/prompts/generation-system
Authorization: Bearer <prompt-admin token>
Content-Type: application/json

{ "mode": "combine", "content": "Answer in a friendly tone and use British spelling." }
```

Response **200**, with header `ETag: "<prompt id>"`:

```json
{
  "consumerId": "intranet",
  "promptName": "generation-system",
  "id": "<uuid>",
  "mode": "combine",
  "content": "Answer in a friendly tone and use British spelling.",
  "contentSha256": "<hex>",
  "screening": {
    "ok": true,
    "screenerVersion": "1",
    "findings": [],
    "truncated": false
  },
  "createdBy": "ops admin",
  "createdAt": "2026-10-26T12:00:00.000Z",
  "composedSystemPrompt": "You are the knowledge-base assistant … <consumer_instructions>\nAnswer in a friendly tone and use British spelling.\n</consumer_instructions>\n\n## Precedence\n…",
  "composedSystemPromptSha256": "<hex>",
  "promptBundleVersion": "2026-12-18.1"
}
```

`If-Match` makes PUT and DELETE a compare-and-swap: send the ETag you read (`If-Match: "<id>"`), or `If-Match: *` to require that a prompt exists. A mismatch returns 412 `PRECONDITION_FAILED` with the current ETag. Writes for one consumer are serialized under a database advisory lock; a write that still loses a race returns 409 `CONFLICT`.

**GET** returns the same shape for the active prompt (with its ETag), or 404 `NOT_FOUND`. **POST …/preview** screens and composes the body without saving (`id`, `createdBy` and `createdAt` are null), returning 200 or 422. **DELETE** revokes the active prompt and returns 204, or 404 when there is none; the consumer's next request uses the native prompt.

`/ask` resolves the system prompt once per request, after retrieval and screening, from the consumer and the sources the final passages come from. A database error fails the request rather than falling back to the native prompt. The audit row records `consumer_id`, `consumer_prompt_id`, `source_prompt_ids` (every source prompt composed, in block order; `[]` when none applied) and `system_prompt_sha256`, all null when no model was called. `source_prompt_id` is also filled when exactly one source prompt applied. None of them appear in the `/ask` response or the stream's `done` event. A composed prompt is reproducible from `PROMPT_BUNDLE_VERSION` + `consumer_prompt_id` + `source_prompt_ids`.

### Source prompts (admin)

A source can carry its own generation instructions, such as "cite the policy section number". They add to the prompt and never replace it, so there is no `mode`. The text goes in a `<knowledge_base_instructions source="<sourceId>">` block placed before the consumer block, which means the consumer wins on style. The closing line states that the safety floor outranks the consumer text, which outranks the knowledge-base text, which outranks the native guidance. Like a consumer prompt, a source prompt is not an access control.

| Composition | Order                                                                       |
| ----------- | --------------------------------------------------------------------------- |
| `combine`   | persona → floor → native → knowledge-base blocks → consumer block → closing |
| `replace`   | floor → knowledge-base blocks → consumer block → closing                    |
| source only | persona → floor → native → knowledge-base blocks → closing                  |

On `/ask`, `/ask/stream` and the MCP ask tool, every source whose passages reach the generator and that has an active prompt gets its own block, most relevant source first. A source that retrieved nothing contributes nothing, so a source the caller can't read never pulls its instructions. When blocks are present, each `<document>` in the user prompt carries `source="<sourceId>"`, and the closing tells the model to apply each block only to documents from its source. The blocks share a budget of 24,000 code points (three prompts at the upload limit). A source whose prompt does not fit is dropped together with its passages, so a passage is never sent without its instructions; the service logs `source_prompt.over_budget` with the dropped source ids. If that would drop every passage, which only a prompt row over the budget on its own can cause, the request fails instead of recording an empty answer.

All four routes take `:sourceId` (a UUID) in the path and need a **global** prompt admin (`canManagePrompts`). A source is shared across consumers, so a client admin (`canManageOwnPrompt`) is refused: one client must not change another client's answers. The 403 is checked before schema validation and before any read, so a malformed `sourceId` still gets 403 from a caller without the capability. Only then is `sourceId` validated (400). The routes log the source id, row ids and screening rule ids only, never prompt content.

| Route                                      | Body                    | Success                        | Errors                                                                                |
| ------------------------------------------ | ----------------------- | ------------------------------ | ------------------------------------------------------------------------------------- |
| `GET …/prompts/generation-system`          |                         | 200 view with `ETag: "<id>"`   | 404 `SOURCE_NOT_FOUND` (unknown source); 404 `NOT_FOUND` (no active source prompt)    |
| `PUT …/prompts/generation-system`          | `{ "content": string }` | 200 view with `ETag: "<id>"`   | 400 (unknown keys such as `mode` are rejected); 404 `SOURCE_NOT_FOUND`; 412; 422; 409 |
| `POST …/prompts/generation-system/preview` | `{ "content": string }` | 200 view (`id` is null)        | 404 `SOURCE_NOT_FOUND`; 422                                                           |
| `DELETE …/prompts/generation-system`       |                         | 200 `{ "id": "<revoked id>" }` | 404 `NOT_FOUND` (nothing active); 412                                                 |

Screening, canonicalization, the 8,000 code point limit, `If-Match` compare-and-swap and the 422 `PROMPT_REJECTED` envelope are the same as for consumer prompts, with `source prompt rejected by screening` as the message. The view has the consumer shape without `mode` and with `sourceId` in place of `consumerId`; its `composedSystemPrompt` is the source-only composition, which shows what this knowledge base adds.

`/ask` resolves the source's prompt once per request, before retrieval, together with the consumer's. A database error fails the request rather than falling back to a prompt without the source's instructions. See the note under [Consumer prompts](#consumer-prompts-admin) for the audit columns and reproducibility.

### Access groups (admin)

An access group is a named set of users that may read a set of sources. A user's retrieval scope is every source granted to a group they are an active member of, plus their direct per-source grants (`resolveSourceIdsForUser`, `packages/db/src/access-scope.ts`). That is the scope the web BFF and the Teams bot resolve for each user. A user with no active grant resolves to an empty scope and retrieves nothing.

Every route requires an admin principal (403 `FORBIDDEN` otherwise, checked before any validation or read). Scoped API principals and web scope tokens are always refused. Writes record the principal's actor (an `API_PRINCIPALS` `label`, a token fingerprint, or `oidc:<oid|sub>`) as `created_by`, `granted_by` or `revoked_by`. Nothing is hard-deleted: DELETE sets `revoked_at` and `revoked_by` and keeps the row, and groups cannot be deleted. Request bodies reject unknown keys.

| Route                                                    | Body                                         | Success                                                            | Errors                                     |
| -------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------ |
| `GET /admin/access-groups`                               |                                              | 200 `{ "groups": [group + activeMemberCount, activeSourceCount] }` |                                            |
| `POST /admin/access-groups`                              | `{ "name": string, "description"?: string }` | 201 group                                                          | 409 `CONFLICT` when the name is taken      |
| `GET /admin/access-groups/:groupId`                      |                                              | 200 group                                                          | 404                                        |
| `GET /admin/access-groups/:groupId/members`              |                                              | 200 `{ "members": [...] }`, active only by default                 | 404 unknown group                          |
| `POST /admin/access-groups/:groupId/members`             | `{ "userId": string }`                       | 200 member                                                         | 404 unknown group                          |
| `DELETE /admin/access-groups/:groupId/members/:userId`   |                                              | 204                                                                | 404 unknown group, or no active membership |
| `GET /admin/access-groups/:groupId/sources`              |                                              | 200 `{ "sources": [...] }`, each with `sourceName`                 | 404 unknown group                          |
| `POST /admin/access-groups/:groupId/sources`             | `{ "sourceId": uuid }`                       | 201 new grant, or 200 when already active                          | 404 unknown group or source                |
| `DELETE /admin/access-groups/:groupId/sources/:sourceId` |                                              | 204                                                                | 404 unknown group, or no active grant      |

A group is `{ id, name, description, createdAt, createdBy }`. Ids are text: new groups get a generated uuid, and groups carried over from the former client assignments (migration `0025_access_groups`) keep their old client id as both id and name. `userId` is the identity the BFF resolves scope for, the Entra object id (`oid`) for the web app and Teams. A member is `{ id, userId, groupId, grantedAt, grantedBy, revokedAt, revokedBy }`. Re-adding a revoked member re-activates the same row. A source grant is `{ id, groupId, sourceId, grantedAt, grantedBy, revokedAt, revokedBy }`. Re-granting after a revoke appends a new row, so the grant history is kept. `?includeRevoked=true` on either listing returns revoked rows too.

Example:

```http
POST /admin/access-groups/3f0c…/sources
Authorization: Bearer <admin token>
Content-Type: application/json

{ "sourceId": "9b2e…" }
```

Response **201**: `{ "id": "<uuid>", "groupId": "3f0c…", "sourceId": "9b2e…", "grantedAt": "2026-12-11T12:00:00.000Z", "grantedBy": "ops admin", "revokedAt": null, "revokedBy": null }`.

Changes take effect on the next scope resolution: the web BFF resolves per request, and its scope token lives at most 60 seconds. The web admin page (`/admin/access`) manages memberships of existing groups and direct grants. Group creation and source grants go through this API.

### Sensitivity labels (admin)

Which documents may be indexed and served is decided by sensitivity labels. The label names are your organisation's own: the catalogue and the policy are data, configured through these routes, never in code. A fresh install has no labels and no policy and therefore indexes and serves **nothing** until they are configured. The model is in [ARCHITECTURE.md](../architecture/ARCHITECTURE.md#sensitivity-labels).

- **Catalogue.** A label is `{ id, name, rank, externalId, exposeSourceUrl, description, createdAt, createdBy, updatedAt, updatedBy, retiredAt, retiredBy, neverAllow }`. `name` is unique case-insensitively. `rank` only orders labels for escalation. `externalId` maps a file's own label (for example a Microsoft Purview label GUID) to this label; unique case-insensitively. `exposeSourceUrl` (default `false`) lets a document with this label return its source URL/path. `neverAllow` reports whether `LABELS_NEVER_ALLOW` names the label. A retired label is never allowed, cannot be edited and cannot be un-retired.
- **Policy.** Append-only versions `{ version, allowedLabelIds, identifierEscalationLabelId, termEscalationLabelId, actor, reason, createdAt }`; the current policy is the highest version. A document is indexed and served only if its label is in the current allow-list, is not retired and is not in `LABELS_NEVER_ALLOW`. An identifier hit escalates a document to `identifierEscalationLabelId`, a protected-term or semantic hit to `termEscalationLabelId`; the document is admitted only if its starting label and every escalation label are allowed, and an unset escalation label refuses the document. A content screen that could not reach a verdict always refuses.
- **Sources.** Each source has a declared `labelId` and a `labelSource`: `declared` (every document gets the declared label), `file` (the file's own label, mapped by `externalId`; an unlabelled file falls back to the declared label), or `file-required` (an unlabelled file is refused). Only the SharePoint connector reads file labels; for any other connector `file`/`file-required` refuses every document. A source label change applies from its next sync.

Reads need an admin principal; every write needs the separate **label-admin capability**: an `API_PRINCIPALS` entry with `isAdmin` and `canManageLabels`, or an OIDC admin carrying an `OIDC_LABEL_ADMIN_CLAIMS` value. Plain `API_TOKENS` admins, prompt admins and scope tokens never have it (403 `FORBIDDEN`, checked before any validation or read). Writes record the principal's actor. Request bodies reject unknown keys.

| Route                                | Body                                                                                                                                                           | Success                                                              | Errors                                                                                                                                            |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/labels`                  |                                                                                                                                                                | 200 `{ "labels": [...] }`, live labels unless `?includeRetired=true` |                                                                                                                                                   |
| `POST /admin/labels`                 | `{ "name", "rank": int, "externalId"?: string \| null, "exposeSourceUrl"?: bool, "description"?: string \| null }`                                             | 201 label                                                            | 409 `CONFLICT` when the name or external id is taken                                                                                              |
| `PATCH /admin/labels/:labelId`       | any of the create fields (at least one)                                                                                                                        | 200 label + `sweepEnqueued`                                          | 404; 409 when retired, on a name/external-id clash, or when renaming / re-identifying a `LABELS_NEVER_ALLOW` label                                |
| `DELETE /admin/labels/:labelId`      |                                                                                                                                                                | 200 retired label + `sweepEnqueued`                                  | 404; 409 when already retired                                                                                                                     |
| `GET /admin/label-policy`            |                                                                                                                                                                | 200 `{ "policy": version \| null, "servableLabelIds": [...] }`       |                                                                                                                                                   |
| `GET /admin/label-policy/versions`   |                                                                                                                                                                | 200 `{ "versions": [...] }`, newest first (`?limit=`, default 100)   |                                                                                                                                                   |
| `POST /admin/label-policy`           | `{ "allowedLabelIds": uuid[], "identifierEscalationLabelId": uuid \| null, "termEscalationLabelId": uuid \| null, "reason": string, "expectedVersion"?: int }` | 201 `{ "policy", "tightened", "sweepEnqueued" }`                     | 400 `VALIDATION_ERROR` with `violations` (unknown, retired, or `LABELS_NEVER_ALLOW`); 409 when `expectedVersion` is stale (with `currentVersion`) |
| `PUT /admin/sources/:sourceId/label` | `{ "labelId": uuid \| null, "labelSource": "declared" \| "file" \| "file-required" }`                                                                          | 200 `{ sourceId, labelId, labelSource }`                             | 404 unknown source or label; 409 when the label is retired                                                                                        |

`LABELS_NEVER_ALLOW` is a deploy-time ceiling: a policy that allows such a label is rejected, a document carrying one is refused at ingest and withheld from search, ask and document reads whatever the stored policy says, and such a label cannot be renamed or given a different `externalId` (either would move it out from under the ceiling). An escalation label may be a never-allow label; that is how a deployment refuses every hit of that detector.

A change that narrows what is served takes effect on the next query: retrieval reads the current policy in the same statement. It also enqueues the `rag.label_sweep` worker job (`sweepEnqueued`), which marks the documents no longer served as quarantined and writes an `ingest_log` row (`action = 'quarantined'`) for each. A quarantined document stays withdrawn even if the policy is loosened again, until a sync re-ingests it through the gate (a full sync, or a change to the file). Loosening the policy never re-ingests anything by itself. The worker also sweeps once at every start, which is how a changed `LABELS_NEVER_ALLOW` reaches documents already indexed.

Example — the first policy for a new deployment, after creating two labels:

```http
POST /admin/label-policy
Authorization: Bearer <label-admin token>
Content-Type: application/json

{
  "allowedLabelIds": ["<open-label-id>", "<internal-label-id>"],
  "identifierEscalationLabelId": "<restricted-label-id>",
  "termEscalationLabelId": "<restricted-label-id>",
  "reason": "Initial policy: index open and internal material",
  "expectedVersion": 0
}
```

### Protected-term lists (admin)

With `SCREEN_PROVIDER=protected-terms` the content screen's protected terms (names, project code names, anything that must not be indexed or served) come from lists stored in the database and managed here. Choosing a provider is covered in [ARCHITECTURE.md](../architecture/ARCHITECTURE.md#content-screen-providers).

- **No plaintext is kept.** An import is a CSV upload; the server reads the named columns, hashes every name with `SCREEN_LIST_KEY` and stores keyed hashes only. No response, log line or error carries a term.
- **A list** is `{ id, name, keyId, entryCount, variantCount, droppedCount, createdAt, createdBy, updatedAt, updatedBy, retiredAt, retiredBy, keyMatchesConfigured }`. `keyId` is the fingerprint of the key the list was hashed with, returned (here and in the change history) only to a holder of the protected-terms capability; `keyMatchesConfigured` is `false` for a list hashed with another key (startup refuses an active one) and `null` when no key is configured. Active list names are unique case-insensitively. A retired list stops screening at once, cannot be changed and cannot be un-retired.
- **Changes take effect on the next screen** in every process (API, MCP and worker). A protected-term hit escalates a document to the label policy's `termEscalationLabelId` (see [Sensitivity labels](#sensitivity-labels-admin)).

Reads need an admin principal; every write needs the **protected-terms capability**: an `API_PRINCIPALS` entry with `isAdmin` and `canManageProtectedTerms`, or an OIDC admin carrying an `OIDC_PROTECTED_TERMS_ADMIN_CLAIMS` value (403 `FORBIDDEN`, checked before the body is read). Every write takes a `reason` and records it with the actor in the list's change history.

| Route                                             | Body                                                                                                                                                                | Success                                                                                                | Errors                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/protected-term-lists`                 |                                                                                                                                                                     | 200 `{ "lists": [...] }`, active lists unless `?includeRetired=true`                                   |                                                                                                                                                                                                                                                                                                                        |
| `GET /admin/protected-term-lists/:listId/changes` |                                                                                                                                                                     | 200 `{ "list", "changes": [{ action, keyId, entries, dropped, variants, actor, reason, createdAt }] }` | 404                                                                                                                                                                                                                                                                                                                    |
| `POST /admin/protected-term-lists`                | `{ "name", "reason" }`                                                                                                                                              | 201 list (empty)                                                                                       | 409 when an active list has the name, or when `SCREEN_PROVIDER` is not `protected-terms`                                                                                                                                                                                                                               |
| `POST /admin/protected-term-lists/:listId/import` | `multipart/form-data`: `file` (the CSV, UTF-8, header row first, at most 10 MB), `columns` (comma-separated header names), `mode` (`append` or `replace`), `reason` | 200 `{ "list", "entries", "dropped", "added" }`                                                        | 400 when a field is missing, the CSV is not UTF-8, a named column is not in the CSV header (the message names it; nothing is imported or replaced), or no term was read from the named columns; 404; 409 when retired, when `append` meets a list hashed with another key, or without the provider; 413 too many terms |
| `POST /admin/protected-term-lists/:listId/retire` | `{ "reason" }`                                                                                                                                                      | 200 retired list                                                                                       | 404; 409 when already retired                                                                                                                                                                                                                                                                                          |

Names are read like the `term-screen-build-list` CLI reads them: `Last, First` (or `Last, First & Spouse`) is a person, anything without a comma (or with a business suffix after it) is an organisation or term. A name longer than 64 words is not stored and counts in `dropped`. `append` adds to the list (a variant already listed is not stored twice); `replace` supersedes the whole list and re-hashes it under the configured key, which is also how a list is moved to a rotated `SCREEN_LIST_KEY`.

```bash
curl -X POST "$API/admin/protected-term-lists/$LIST/import" \
  -H "Authorization: Bearer $TOKEN" \
  -F file=@export.csv -F columns="Display Name" -F mode=replace -F reason="monthly refresh"
```

## X-RAG-Channel header

This header is for audit attribution, not authentication. Callers that present the same BFF-minted token can't be told apart, so the value is whatever the caller asserts.

| Route                            | Accepted values                     | Default | Recorded in               |
| -------------------------------- | ----------------------------------- | ------- | ------------------------- |
| `/ask`, `/ask/stream`, `/search` | `api`, `teams`, `web`               | `api`   | `audit_log.channel`       |
| `/feedback`                      | `teams` (anything else means `web`) | `web`   | `answer_feedback.channel` |

`mcp` is rejected on HTTP. Only the MCP server writes that channel, so an HTTP caller can't spoof it.

Every `/search`, `/ask` and `/ask/stream` call that reaches the service writes an `audit_log` row. A request rejected before then (validation, authentication, rate limit) writes none, and neither do `/ask` and `/ask/stream` when no generation provider is configured. The row holds the question hash, the retrieved source, document and chunk ids, and the model. `screened_out_count` is the number of retrieved passages the screens removed (null when the request failed before screening ran); it is never shipped to `AUDIT_SINK_WEBHOOK_URL`. `outcome` says how the request ended:

- `ok`: it succeeded. `AUDIT_LOG_CONTENT` decides whether the row also keeps the question and answer text.
- `error`: it was refused or failed, and `error_code` holds the error's code. The row never keeps text. A compliance refusal stores `refused` instead of the question hash.
- `aborted`: the client left `/ask/stream` before the answer finished. The row never keeps text.

On a row that isn't `ok`, the ids are the passages handed to the generator, which the generation provider may not have received. `COMPLIANCE_VIOLATION` and `EGRESS_BLOCKED` mean it didn't; any other code, or `aborted`, means it may have. That covers this generation call only: earlier steps may already have sent data, because the embedder has usually received the question, a hosted reranker receives passage text, and rewriting a follow-up sends the question and history to the provider. Only `ok` rows reach the docs-gap digest and `AUDIT_SINK_WEBHOOK_URL`, and the digest also skips rows where screening removed passages. The audit write never blocks the response.

## CORS

CORS isn't enabled. The browser surface is `apps/web`, which calls this API server-side through its BFF routes; see [`apps/web/AGENTS.md`](../../apps/web/AGENTS.md).
