import { z } from "zod";
import { consumerIdSchema } from "./consumer-id.js";
import { screenKeyProblem } from "./config-screen.js";
import {
  DEFAULT_MCP_MAX_ORIGINAL_BYTES,
  ObjectStoreConfigSchema,
} from "./object-store-config.js";
import { OidcConfig } from "./oidc-auth.js";
import { isIanaTimeZone } from "./acl-env.js";

const MAX_ORIGINAL_BYTES_MESSAGE =
  "MCP_MAX_ORIGINAL_BYTES must be a positive whole number of bytes";

/** One HS256 scope-token secret: 256 bits, as 64+ hex characters. */
const scopeSecret = z
  .string()
  .min(
    64,
    "INTERNAL_SCOPE_JWT_SECRETS entries must be at least 64 hex characters (256 bits of entropy for HS256) — generate with: openssl rand -hex 32",
  );
import {
  DEFAULT_SENSITIVE_PATTERN_SETS,
  SENSITIVE_PATTERN_SET_NAMES,
} from "./sensitive-scanner.js";

/**
 * Validated environment-derived configuration. Each runtime (api/mcp/worker)
 * calls `loadConfig()` once at startup and passes the result into its modules
 * so nothing else reads `process.env` directly.
 */
export const Config = z
  .object({
    databaseUrl: z.string().url(),
    /**
     * Postgres schema pg-boss installs into. Defaults to `pgboss_v12`, not
     * the historical `pgboss`: pg-boss >=11 cannot migrate the v10 schema
     * (version 24) existing deployments hold there, so `start()` would throw
     * "Cannot migrate pg-boss schema from version 24". The old `pgboss`
     * schema is left untouched and can be dropped once it has no queued jobs.
     */
    pgBossSchema: z.string().default("pgboss_v12"),

    /**
     * Optional TLS mode for this process's Postgres pools (app pool and
     * pg-boss), from DATABASE_SSL: "require" (verify cert), "no-verify" (TLS,
     * skip verify), "disable"/unset (no explicit TLS). The same DATABASE_SSL
     * env var is also read directly (via `pgSslOption`) by the migration
     * entrypoint, the web BFF, the teams-bot and the TS CLIs (reembed-chunks,
     * extract-corpus, manage-access); libpq/psycopg tools (pg_dump, psql,
     * Python scripts) ignore it. An `?sslmode=` in DATABASE_URL overrides it
     * on every node-postgres connection (the driver merges the parsed URL over
     * explicit pool options).
     *
     * ⚠ Against a self-signed server cert use `no-verify`, not `require`:
     * DATABASE_SSL=require verifies the certificate, and pg-connection-string
     * >= 2.10 aliases sslmode=require to `verify-full`; either fails the
     * connection instead of encrypting it.
     */
    databaseSsl: z.enum(["disable", "require", "no-verify"]).optional(),
    /**
     * DATABASE_AUTH (D-41): `password` uses DATABASE_URL's password; `entra`
     * sends a Microsoft Entra token from the workload's managed identity
     * (AZURE_CLIENT_ID) for the cloud's Postgres scope, and DATABASE_URL
     * names the Entra role with no password.
     */
    databaseAuth: z.enum(["password", "entra"]).default("password"),
    /** AZURE_CLIENT_ID: the workload's user-assigned managed identity, if any. */
    azureClientId: z.string().min(1).optional(),

    embedding: z.object({
      provider: z.enum(["gemini", "openai", "local", "azure-openai"]),
      model: z.string(),
      dimensions: z.number().int().positive(),
      apiKey: z.string().optional(),
      /**
       * Azure OpenAI settings; present iff `provider === "azure-openai"`.
       * `global` is accepted here so a non-client deployment may use it; the
       * approval check refuses it under `COMPLIANCE_MODE=strict`.
       */
      azure: z
        .object({
          endpoint: z.string(),
          deployment: z.string(),
          apiVersion: z.string(),
          region: z.string(),
          deploymentType: z.enum(["standard", "datazone-us", "global"]),
          approvalFile: z.string().optional(),
          /**
           * How the embedder authenticates: an `api-key` header, or an Entra
           * token from the workload's managed identity (for accounts with key
           * auth disabled). Auth mode does not change the vectors, so
           * switching it needs no re-embed.
           */
          auth: z.enum(["api-key", "managed-identity"]).default("api-key"),
          /** Client id of a user-assigned identity; unset = system-assigned. */
          managedIdentityClientId: z.string().optional(),
        })
        .optional(),
      // Retries (after the first attempt) on transient 429 / RESOURCE_EXHAUSTED
      // from the embedding API, using exponential backoff + jitter. Lets bulk
      // embeds ride out rate limits (esp. the Gemini free tier) instead of
      // failing whole documents. 0 disables retrying.
      maxRetries: z.number().int().min(0).default(5),
      /**
       * Client-side pacing: cap embedding requests at N per minute.
       *
       * `maxRetries` above reacts to a 429 AFTER it happens, which does not
       * help when the burst is our own and predictable — a large document
       * chunks into several back-to-back batch calls, trips the provider's
       * per-minute limit, and every backoff lands in the same still-full
       * window. That document then fails permanently while smaller ones around
       * it succeed. This spaces the calls so the limit is never reached.
       *
       * 0 (the default) disables pacing, so nothing changes for deployments
       * that were not hitting a limit.
       */
      requestsPerMinute: z.number().int().min(0).default(0),
    }),

    parser: z.object({
      url: z.string().url(),
      timeoutMs: z.number().int().positive().default(60_000),
      // Opt-in shared secret. When set, the sidecar requires a matching
      // X-Parser-Token header and the client sends it. Undefined = no auth
      // (acceptable only for loopback-bound single-host dev).
      secret: z.string().min(1).optional(),
    }),

    api: z.object({
      host: z.string().default("0.0.0.0"),
      port: z.number().int().positive().default(3000),
      /**
       * Plain (unscoped) bearer tokens. Each resolves to an ADMIN / all-access
       * principal (unrestricted retrieval) — backward-compatible with the
       * pre-ACL behavior. Reserve these for admin/service callers; use
       * `principals` to wall off scoped staff. See @rag/core access-control.
       */
      tokens: z.array(z.string()).min(1),
      /**
       * Scoped principals (opt-in confidentiality boundary). Any token here is
       * ENFORCED to its `allowedSourceIds` in retrieval and CANNOT see anything
       * else — scoped wins over `tokens` if a string appears in both (least
       * privilege). Sourced from the `API_PRINCIPALS` JSON env. Empty by default.
       * An entry with `isAdmin: true` grants explicit all-corpus admin.
       */
      principals: z.array(
        z.object({
          token: z.string().min(1),
          allowedSourceIds: z.array(z.string()),
          isAdmin: z.boolean().optional(),
          /** Consumer-prompt write capability; requires `isAdmin`. */
          canManagePrompts: z.boolean().optional(),
          /** Sensitivity-label write capability; requires `isAdmin`. */
          canManageLabels: z.boolean().optional(),
          /** Protected-term list write capability; requires `isAdmin`. */
          canManageProtectedTerms: z.boolean().optional(),
          /** Client admin: may write its own consumer's prompt only. */
          canManageOwnPrompt: z.boolean().optional(),
          /** The consumer whose generation prompt this token's calls use. */
          consumerId: consumerIdSchema.optional(),
          /** Recorded as the write actor instead of a token fingerprint. */
          label: z.string().min(1).max(128).optional(),
        }),
      ),
      /**
       * When true (`API_ENFORCE_SCOPING=true`), plain `tokens` no longer grant
       * admin — they authenticate but resolve to deny-all. Admin must then be
       * granted explicitly via an `isAdmin` principal. Default false preserves
       * the backward-compatible "API_TOKENS = admin" behavior.
       */
      enforceScoping: z.boolean().default(false),
    }),

    mcp: z.object({
      transport: z.enum(["stdio", "http"]).default("stdio"),
      httpPort: z.number().int().positive().default(3001),
      /** Largest original the MCP tool returns inline (MCP_MAX_ORIGINAL_BYTES). */
      maxOriginalBytes: z
        .number({ error: MAX_ORIGINAL_BYTES_MESSAGE })
        .int(MAX_ORIGINAL_BYTES_MESSAGE)
        .positive(MAX_ORIGINAL_BYTES_MESSAGE)
        .default(DEFAULT_MCP_MAX_ORIGINAL_BYTES),
    }),

    /**
     * Authentication strategy. Provider-neutral: the static-token path is the
     * legacy behavior (admin/scoped tokens), and `oidc` is optional federated
     * JWT auth (e.g. Microsoft Entra ID) configured purely from env. `composite`
     * (the default) accepts both — static tokens AND OIDC JWTs — so existing
     * token deployments keep working while OIDC is layered on.
     *
     * `oidc` is undefined unless OIDC env is present. The runtime fails LOUD if
     * `provider` is "oidc"/"composite" but the OIDC env is incomplete (see
     * loadConfig); a "composite" with no OIDC env gracefully degrades to
     * static-token-only.
     */
    auth: z.object({
      provider: z
        .enum(["static-token", "oidc", "composite"])
        .default("composite"),
      oidc: OidcConfig.optional(),
      /**
       * Secrets for verifying BFF-asserted scope-assertion tokens (see
       * `InternalScopeAuthProvider`). Comma-separated to support rotation
       * without downtime. Empty by default — the provider is simply excluded
       * from `composite` until at least one secret is configured.
       * Each secret must be at least 64 hex characters (256 bits of entropy
       * for HS256). Generate with `openssl rand -hex 32`.
       */
      internalScopeSecrets: z
        .array(
          z.union([
            scopeSecret,
            // Per-signer form: tokens this secret verifies act as `consumerId`.
            z.object({
              secret: scopeSecret,
              consumerId: consumerIdSchema.optional(),
            }),
          ]),
        )
        .default([]),
      /**
       * `CONSUMER_KNOWLEDGE_BASES`: consumer id → the sources that consumer
       * answers from. Narrows every caller of that consumer, admin included;
       * never widens. See `resolveAuthorizationScope` (`@rag/services`).
       */
      knowledgeBases: z
        .record(z.string(), z.array(z.string().min(1)))
        .default({}),
      /**
       * `OIDC_USER_GRANTS`: add an OIDC user's own access grants (access
       * groups and direct assignments) to the sources its token's claims
       * map to, so an agent acting on the user's behalf reads what the user
       * may read in the web app.
       */
      userGrants: z.boolean().default(false),
    }),

    worker: z.object({
      concurrency: z.number().int().positive().default(4),
      pollIntervalMs: z.number().int().positive().default(2_000),
      /**
       * Directory holding the deployment's `pack.yaml` — the identifier
       * scanners the ingestion pipeline redacts against. Defaults to the
       * generic `packs/default`; a deployment can point it at its own pack.
       * Resolved relative to
       * `cwd`, matching how `docs/compliance` is located; the worker image
       * copies `packs/` alongside its code so the default works unchanged in
       * a container. Ingestion refuses to run without a loadable pack, so a
       * wrong path here fails the worker at startup rather than silently
       * indexing unredacted identifiers.
       */
      scannerPackDir: z.string().min(1).default("packs/default"),
    }),

    retrieval: z.object({
      chunkSize: z.number().int().positive().default(800),
      chunkOverlap: z.number().int().nonnegative().default(120),
      defaultTopK: z.number().int().positive().default(12),
      hybridDenseWeight: z.number().min(0).max(1).default(0.7),
      hybridSparseWeight: z.number().min(0).max(1).default(0.3),
      /**
       * Per-document diversity cap applied to retrieved chunks before they reach
       * the generator (and any caller of `searchDocuments`/`askQuestion`). Stops
       * one long file from crowding out other sources. `0` disables the cap.
       */
      maxChunksPerDocument: z.number().int().nonnegative().default(3),
      /**
       * "Small-to-big" expansion for /ask: for the top `documents` documents,
       * also hand the generator up to `chunksPerDocument` chunks adjacent to
       * the retrieved ones, so a multi-chunk procedure arrives whole. `0` in
       * either field disables it. Does not affect /search.
       */
      neighborExpansion: z
        .object({
          documents: z.number().int().nonnegative().default(2),
          chunksPerDocument: z.number().int().nonnegative().default(4),
        })
        .prefault({}),
      /** /ask relevance floor (RETRIEVAL_MIN_DENSE_SIMILARITY). Unset = off. */
      minDenseSimilarity: z.number().min(-1).max(1).optional(),
      /**
       * pgvector `hnsw.iterative_scan` for the dense arm (HNSW_ITERATIVE_SCAN).
       * A selective filter otherwise leaves fewer than topK rows after
       * ef_search tuples. strict_order keeps the dense ranks in distance
       * order, which RRF relies on. Needs pgvector >= 0.8.0 unless `off`.
       */
      hnswIterativeScan: z
        .enum(["off", "strict_order", "relaxed_order"])
        .default("strict_order"),
      /** pgvector `hnsw.max_scan_tuples` (HNSW_MAX_SCAN_TUPLES). Unset = pgvector default. */
      hnswMaxScanTuples: z.number().int().positive().optional(),
    }),

    /**
     * Reranking stage (Phase F). After hybrid RRF fusion, an optional reranker
     * re-orders the over-fetched candidate pool by true query relevance before
     * the top-K is handed to the caller/generator. `none` (default) is a
     * pass-through so deployments opt in; `cohere`/`jina` use a hosted
     * cross-encoder; `llm` reuses the configured generation client.
     */
    rerank: z.object({
      provider: z.enum(["none", "cohere", "jina", "llm"]).default("none"),
      model: z.string().optional(),
      apiKey: z.string().optional(),
      /**
       * How many candidates (as a multiple of the effective topK) to pull from
       * hybrid search and feed the reranker. Larger = better recall before
       * re-ranking, more rerank cost. Ignored when provider is `none`.
       */
      poolMultiplier: z.number().int().positive().default(5),
    }),
    /**
     * Layer 1.5 semantic content scanner (ingestion-time), separate from
     * generation/embeddings/rerank.
     *
     * `none` (the default) means the layer is OFF: documents are indexed
     * without a semantic scan, exactly as they were before this layer
     * existed. It is NOT a quarantine-everything setting. `loadConfig`
     * refuses `none` under `COMPLIANCE_MODE=strict`, which is what keeps
     * "off" from being a silent bypass where real client data is in scope.
     *
     * MUST be self-hosted; never a third-party API (same constraint as
     * self-hosted generation). That is enforced by `isLikelySelfHosted` in
     * `createContentScanner`, and only under `strict` mode — in the
     * default mode it is a convention the operator upholds. `EgressPolicy`
     * separately enforces an allow-list, which is not the same thing.
     *
     * `.prefault({})` (zod 4: parses `{}` through the schema, so inner
     * defaults apply) so a `Config` literal that predates this section stays
     * valid: every inner field has a default or is optional, and the whole
     * section being required would break every existing construction site
     * for no benefit.
     */
    /**
     * Retain question/answer TEXT in audit_log, or only question_hash.
     * Deployment POLICY decision (docs/launch/LAUNCH-RUNBOOK.md item 5). Governs
     * RETENTION only -- never egress; see SHIPPABLE_AUDIT_COLUMNS.
     */
    auditLogContent: z.enum(["none", "full"]).default("none"),

    contentScan: z
      .object({
        provider: z.enum(["none", "ollama"]).default("none"),
        /**
         * Validated as a URL, not merely as a string. `isLikelySelfHosted`
         * parses it with `new URL()` and returns false when that throws, so an
         * unparseable value would otherwise surface as "your host is not
         * self-hosted" — true, but not the operator's actual mistake. Stays
         * `.optional()`, so no hand-built `Config` literal gains a required
         * field.
         */
        baseUrl: z
          .string()
          .url()
          // `.url()` alone is NOT enough: it accepts anything `new URL()`
          // parses, and `new URL("ollama.corp.internal:11434")` succeeds --
          // reading the host as a SCHEME and leaving `hostname` empty. Require
          // http(s) with a real authority so the value means what the gate
          // downstream assumes it means.
          .refine(
            (value) => {
              try {
                const parsed = new URL(value);
                return (
                  (parsed.protocol === "http:" ||
                    parsed.protocol === "https:") &&
                  parsed.hostname !== ""
                );
              } catch {
                return false;
              }
            },
            {
              message:
                "CONTENT_SCAN_BASE_URL must be an http(s) URL with a hostname (e.g. http://ollama.corp.internal:11434/v1)",
            },
          )
          .optional(),
        model: z.string().optional(),
        timeoutMs: z.number().int().positive().default(30_000),
      })
      .prefault({}),

    /**
     * Deterministic content screen. Runs at ingest (after Layer 1 redaction)
     * and on every generation input and search result. Identifier screening
     * is always on; protected-term (name) screening comes from the provider
     * SCREEN_PROVIDER selects. Cross-field rules live in config-screen.ts.
     * Optional so hand-built `Config` literals in tests need no new field.
     */
    contentScreen: z
      .object({
        /**
         * SCREEN_PROVIDER. `none`: identifiers only (loud warning; refused
         * under COMPLIANCE_MODE=strict). `hashed-list`: a keyed-hash
         * term list file. `http`: an external screening service.
         * `protected-terms`: keyed-hash lists stored in the database and
         * managed through the admin API.
         */
        provider: z
          .enum(["none", "hashed-list", "http", "protected-terms"])
          .default("none"),
        /** SCREEN_LIST_PATH: a `*.term-list.json` built by `term-screen-build-list`. */
        listPath: z.string().min(1).optional(),
        /**
         * SCREEN_LIST_KEY: the HMAC key protected terms are hashed with, for
         * `hashed-list` (the file's key) and `protected-terms` (the key the
         * database lists are hashed with). Hex or base64, >= 32 random bytes.
         * A secret.
         */
        listKey: z
          .string()
          .min(1)
          .superRefine((v, ctx) => {
            const problem = screenKeyProblem(v);
            if (problem) {
              ctx.addIssue({
                code: "custom",
                message: `SCREEN_LIST_KEY ${problem}`,
              });
            }
          })
          .optional(),
        /** SCREEN_URL: base URL of the screening service (`POST /v1/screen`). */
        url: z.string().min(1).optional(),
        /** SCREEN_TOKEN: bearer token for the service; sent over https only. A secret. */
        token: z.string().min(1).optional(),
        /** SCREEN_TIMEOUT_MS: per-request limit; a timeout counts as a hit. */
        timeoutMs: z.number().int().positive().default(10_000),
        /**
         * SCREEN_INGEST_MODE. `enforce` quarantines a document the screen
         * hits (policy quarantine, audit row). `report` records a
         * `client-screen-flagged` audit event for a protected-term hit and
         * indexes the document anyway, for measuring the term screen's false
         * positives before enforcing. Identifier hits and screen failures are
         * enforced in both modes.
         */
        ingestMode: z.enum(["enforce", "report"]).default("enforce"),
      })
      .optional(),

    /**
     * Cloud profile (D-40, cloud.ts). `azure` (AZURE_CLOUD) picks the Azure
     * data-plane endpoints; `m365` (M365_CLOUD) picks Graph and SharePoint.
     */
    cloud: z
      .object({
        azure: z.enum(["public", "usgovernment"]).default("public"),
        m365: z
          .enum(["commercial", "gcc", "gcchigh", "dod"])
          .default("commercial"),
      })
      .prefault({}),

    /**
     * Per-document ACLs (D-39; `acl-env.ts`). `enabled` (ACL_ENFORCEMENT)
     * resolves callers' groups from Graph; `groupCacheSeconds`
     * (ACL_GROUP_CACHE_SECONDS) bounds how long a resolved set is reused.
     * `refreshCron`/`refreshTz` (ACL_REFRESH_CRON/_TZ) schedule the worker's
     * re-read of every enforcing source's document ACLs: a grant revoked in
     * SharePoint stays served for at most one interval.
     */
    acl: z
      .object({
        enabled: z.boolean().default(false),
        groupCacheSeconds: z.number().int().min(30).max(900).default(300),
        refreshCron: z
          .string()
          .regex(
            /^\S+( \S+){4}$/,
            "must be a 5-field crontab expression (minute hour day month weekday)",
          )
          .default("*/30 * * * *"),
        refreshTz: z
          .string()
          .min(1)
          .refine(isIanaTimeZone, "must be an IANA time zone, e.g. UTC")
          .default("UTC"),
      })
      .prefault({}),

    /**
     * Sensitivity-label settings that are infrastructure, not company data.
     * The catalogue and the allow-list policy live in the database and are
     * managed through the admin API (see labels.ts).
     */
    labels: z
      .object({
        /**
         * LABELS_NEVER_ALLOW: label names (normalized) that may never be
         * indexed or served, whatever the stored policy says. A policy write
         * that allows one is rejected. A deploy-time ceiling: the API cannot
         * change it. Required (resolved by `loadConfig`, `[]` when unset) so
         * no consumer can silently default the ceiling away.
         */
        neverAllow: z.array(z.string().min(1)),
      })
      .strict(),

    generation: z
      .object({
        provider: z
          .enum(["azure-openai", "gemini", "openai", "claude"])
          .default("azure-openai"),
        model: z.string().default("gpt-5.4-mini"),
        /**
         * Azure OpenAI connection; present iff `provider === "azure-openai"`.
         * Shares `AZURE_OPENAI_ENDPOINT` / `AZURE_OPENAI_API_VERSION` /
         * `AZURE_OPENAI_AUTH` / `AZURE_CLIENT_ID` with the embedder.
         * `deployment` is `AZURE_OPENAI_GENERATION_DEPLOYMENT`, else the model
         * name. The key (api-key mode) is `apiKey` below.
         */
        azure: z
          .object({
            endpoint: z.string(),
            deployment: z.string(),
            apiVersion: z.string(),
            auth: z.enum(["api-key", "managed-identity"]).default("api-key"),
            /**
             * Vendor approval record (`AZURE_OPENAI_APPROVAL_FILE`, default
             * docs/compliance/vendor-azure-openai.json). Under
             * COMPLIANCE_MODE=strict its `generation` block must cover
             * this deployment or the generator refuses to build.
             */
            approvalFile: z.string().optional(),
            /** Client id of a user-assigned identity; unset = system-assigned. */
            managedIdentityClientId: z.string().optional(),
          })
          .optional(),
        /**
         * Upper bound on generated answer length. Generous by default so
         * substantive, multi-source answers aren't truncated at provider
         * defaults. Tunable via `GENERATION_MAX_OUTPUT_TOKENS`.
         */
        maxOutputTokens: z.number().int().positive().default(2048),
        /**
         * Gemini only. Thinking tokens count against `maxOutputTokens`, so an
         * unset (dynamic) budget can cut a long answer short. Leave unset for
         * the provider default; set via `GENERATION_THINKING_BUDGET`.
         */
        thinkingBudget: z.number().int().nonnegative().optional(),

        /**
         * Base URL for an OpenAI-compatible generation endpoint. Set this to
         * run generation against a self-hosted model (Ollama, vLLM, LM Studio,
         * llama.cpp) instead of a third-party API; combined with
         * `EMBEDDING_PROVIDER=local` nothing leaves the client's network.
         *
         * `openai` provider only — `GENERATION_PROVIDER=gemini` with this set
         * throws at generator construction rather than ignoring it, and
         * `azure-openai` with it set throws at config load.
         *
         * The egress allow-list applies to THIS host: add it to
         * `EGRESS_ALLOWED_HOSTS` or every call throws `EgressError`.
         *
         * Set via `GENERATION_BASE_URL`.
         */
        baseURL: z.string().url().optional(),

        /**
         * API key for generation. Optional: falls back to the embedding
         * provider's key (the single-vendor case), and is unnecessary
         * altogether for a self-hosted endpoint, which ignores it. For
         * `azure-openai` it falls back to `AZURE_OPENAI_API_KEY` — the key of
         * the resource generation calls — and is unused under managed identity.
         *
         * Set via `GENERATION_API_KEY`.
         */
        apiKey: z.string().optional(),

        /**
         * What the generation-time sensitive-data pre-flight does when
         * `scanForSensitiveData` fires on the assembled prompt.
         *
         * **This governs the CONTEXTUAL patterns only.** `SSN` and `EIN` are
         * identifying and block regardless of this setting — see
         * `IDENTIFYING_LABELS` in sensitive-scanner.ts. One knob covering both
         * classes is what let a permissive default apply to a real identifier.
         *
         * Contextual patterns exist only in opt-in sets (today `us-tax`, see
         * `sensitivePatternSets`), so with the default sets this setting has
         * nothing to govern. They match any text naming a form within ~50
         * characters of a dollar figure — which is what a *procedure
         * describing how to prepare that form* looks like. Measured by a full
         * screen of a representative internal-procedure corpus (858 documents,
         * 2026-08-01): **the form-and-amount pattern matched 316 documents
         * (36.8%) and the inspected hits were procedures.** Because one prompt
         * bundles ~12 chunks, a topically-clustered question reliably pulls in
         * a tripping chunk, so blocking on these makes the assistant fail on
         * the questions it exists to answer.
         *
         * That same screen matched `SSN`/`EIN` on 24 documents — 21 of them
         * chunked and retrievable — one holding 260 distinct SSN-shaped values.
         * No corpus-level false-positive rate makes that safe to disclose, which
         * is why the identifying patterns are not tunable here.
         *
         * - `block` — throw `ComplianceError` on any match; no provider call.
         *   Correct when real restricted records are in the corpus.
         * - `warn` — proceed for contextual matches, invoking
         *   `onSensitiveDetected` so the hit is logged/audited. Identifying
         *   matches still throw.
         * - `off` — skip the scan entirely, which disables the identifier guard
         *   too. Only correct where no third-party disclosure occurs (e.g.
         *   self-hosted generation).
         *
         * Set via `GENERATION_SENSITIVE_POLICY` (`GENERATION_TRI_POLICY` is
         * still read as a deprecated alias). **`complianceMode=strict`
         * overrides this to `block` at wiring time** (packages/runtime) so a
         * strict deployment can never run permissively by omission.
         */
        // Default `block`, deliberately. The contextual patterns produce known
        // false positives on an internal-procedure corpus, so `warn` is the
        // right setting for many deployments — but it is a regulated-disclosure
        // decision and must be made explicitly, not inherited by saying
        // nothing. A deployment that never considered it gets the strict policy.
        sensitivePolicy: z.enum(["block", "warn", "off"]).default("block"),
      })
      .optional(),

    /** Microsoft Graph app credentials (MS_*); see `loadMicrosoftConfig`. */
    microsoft: z
      .object({
        tenantId: z.string(),
        clientId: z.string(),
        auth: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("secret"), clientSecret: z.string() }),
          z.object({
            kind: z.literal("certificate"),
            certificatePemPath: z.string(),
          }),
          z.object({
            kind: z.literal("managed-identity"),
            managedIdentityClientId: z.string(),
          }),
        ]),
      })
      .optional(),

    google: z
      .object({
        serviceAccountJson: z.string().optional(),
        clientId: z.string().optional(),
        clientSecret: z.string().optional(),
        refreshToken: z.string().optional(),
      })
      .optional(),

    /**
     * Optional error reporting. `sentryDsn` (Sentry-compatible) reports
     * unhandled errors and failed sync jobs to Sentry;
     * `appInsightsConnectionString` exports OpenTelemetry to Application
     * Insights. The two are mutually exclusive (loadConfig refuses both).
     * Safe to omit in dev.
     */
    monitoring: z
      .object({
        sentryDsn: z.string().url().optional(),
        appInsightsConnectionString: z.string().min(1).optional(),
      })
      .optional(),

    /** Original-document storage (none / s3 / azure-blob): object-store-config.ts. */
    objectStore: ObjectStoreConfigSchema,

    /**
     * Deployment environment, derived from NODE_ENV. Drives fail-loud production
     * gates (e.g. PARSER_SECRET is mandatory in production). `test`/`development`
     * keep the relaxed local/CI behavior.
     */
    environment: z
      .enum(["development", "test", "production"])
      .default("development"),

    /**
     * Compliance enforcement level for deployments that hold regulated data.
     *
     * `none` (default) — no additional startup checks beyond the standard gates.
     * `strict` — enforces that a DPA document is on file for every external
     *   generation vendor before the service boots. Startup aborts if no
     *   `docs/compliance/vendor-dpa-*.md` file exists. Use this mode in any
     *   environment where real client records may enter the pipeline.
     *
     * Set via `COMPLIANCE_MODE` env. Leave unset (or `none`) for dev/CI.
     */
    complianceMode: z.enum(["none", "strict"]).default("none"),

    /**
     * Which sensitive-data pattern sets the scanner applies, both at ingest
     * (the audit flag) and before generation (the pre-flight). `us-identifiers`
     * is always applied whether or not it is listed; `us-tax` is opt-in.
     *
     * Set via `SENSITIVE_PATTERN_SETS` (comma list). A tax deployment that
     * predates the split must set `us-identifiers,us-tax` to keep its previous
     * detection — see the "Upgrading" note in env.example.
     */
    sensitivePatternSets: z
      .array(z.enum(SENSITIVE_PATTERN_SET_NAMES))
      .min(1)
      .default([...DEFAULT_SENSITIVE_PATTERN_SETS]),

    /**
     * The sensitive-data policy, parsed from the same `GENERATION_SENSITIVE_POLICY`
     * (or deprecated `GENERATION_TRI_POLICY`) value as
     * `generation.sensitivePolicy`, which keeps its meaning (see there). Stored
     * here as well because `generation` exists only when generation is
     * configured, and the services need the policy on a search-only deployment
     * too. Same values and default; `complianceMode=strict` still forces
     * `block` at wiring time (packages/runtime).
     */
    sensitivePolicy: z.enum(["block", "warn", "off"]).default("block"),

    /**
     * Deprecated environment variables that were read to build this config,
     * by name. `loadConfig` warns about each one on stderr; the runtime also
     * consults the list to decide whether to log the pattern-set upgrade
     * notice. Empty for a fully migrated deployment.
     */
    deprecatedEnvAliases: z.array(z.string()).default([]),

    /**
     * The documentation-gap digest (Phase 4 of
     * docs/archive/plans/PLAN-KB-GOVERNANCE-AND-USAGE-ANALYTICS.md) — the first recurring
     * (pg-boss `schedule()`) job in this codebase. It scans `audit_log` for
     * zero-result/weak-confidence queries and logs a structured summary.
     * All three knobs are config-driven (never hardcoded in `queue.ts`).
     */
    docsGapDigest: z.object({
      /** 5-field crontab expression. Default: weekly, Monday 06:00. */
      cron: z.string().min(1).default("0 6 * * 1"),
      /** IANA timezone the cron expression is evaluated in. */
      tz: z.string().min(1).default("UTC"),
      /** Retrieval `score` below this (0-1) counts as "weak". */
      minScore: z.number().min(0).max(1).default(0.3),
    }),

    /**
     * Off-host shipping of `audit_log` rows (e.g. to Datadog/Splunk/Papertrail
     * or any generic HTTPS collector) — a scheduled, cursor-based job (see
     * apps/worker/src/handlers/ship-audit-log.ts), NOT write-time. `none`
     * (default) disables shipping entirely; `webhook` POSTs rows as JSON to
     * `webhookUrl`, gated by `EgressPolicy` since rows carry real per-user
     * identity (`principalSubject`).
     */
    auditSink: z.object({
      provider: z.enum(["none", "webhook"]).default("none"),
      webhookUrl: z.string().url().optional(),
      webhookToken: z.string().optional(),
      /** 5-field crontab expression for the shipping job. Default: hourly. */
      cron: z.string().min(1).default("0 * * * *"),
      /** IANA timezone the cron expression is evaluated in. */
      tz: z.string().min(1).default("UTC"),
    }),
  })
  .superRefine((cfg, ctx) => {
    // Production gate: the parser shared secret is mandatory in production so the
    // sidecar's /parse endpoint can't be called unauthenticated over a network.
    // Loopback-only dev/CI may omit it.
    if (cfg.environment === "production" && !cfg.parser.secret) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["parser", "secret"],
        message:
          "PARSER_SECRET is required in production (set it on every service and " +
          "the parser sidecar). Empty/unset is only allowed for loopback-bound " +
          "development.",
      });
    }
  });
export type Config = z.infer<typeof Config>;
