import { isPostgresTlsActive } from "./postgres-tls.js";
import { buildContentScreen } from "./content-screen.js";
export {
  buildScopeResolverDeps,
  type ScopeResolverDeps,
} from "./scope-resolver.js";
import { buildGroupResolver } from "./group-resolver.js";
import {
  buildScopeResolverDeps,
  type ScopeResolverDeps,
} from "./scope-resolver.js";
export { initMonitoring, captureException } from "./monitoring.js";
export { buildContentScreen } from "./content-screen.js";
export {
  createProtectedTermHasher,
  createProtectedTermsScreen,
  type ProtectedTermStore,
} from "./protected-terms-screen.js";
import { createProtectedTermHasher } from "./protected-terms-screen.js";
import {
  probeManagedIdentityToken,
  type ManagedIdentityTokenSource,
} from "./azure-token-probe.js";
export {
  MANAGED_IDENTITY_PROBE_FAILURE,
  type ManagedIdentityTokenSource,
} from "./azure-token-probe.js";

import {
  EgressPolicy,
  createAuthProvider,
  resolveGenerationCredentials,
  type AuditLogContentPolicy,
  type AuditLogSink,
  type AuthProvider,
  type ContentScreen,
  type Config,
  type GroupResolver,
  type ObjectStore,
  type OidcAuthHooks,
  type ProtectedTermHasher,
  type SensitivePatternSetName,
} from "@rag/core";
import {
  assertEmbeddingDimensions,
  assertPgvectorSupportsIterativeScan,
  assertRequiredIndexes,
  createDb,
  databaseAuthFor,
  createIndexExistenceRunner,
  createPgvectorVersionReader,
  getProtectedTermCatalogueVersion,
  loadActiveProtectedTerms,
  pgSslOption,
  type Db,
} from "@rag/db";
import { createQueue } from "@rag/ingestion";
import {
  Retriever,
  createAuditLogSink,
  createEmbeddingProvider,
  createGenerator,
  createObjectStore,
  createReranker,
  type Generator,
  type SensitivePolicy,
} from "@rag/rag";
import type { Logger } from "pino";

/**
 * Queue handle (pg-boss). Derived from `createQueue`'s return type so the
 * runtime layer doesn't take a direct dependency on `pg-boss` — same pattern
 * the MCP/services layers use.
 */
export type Queue = Awaited<ReturnType<typeof createQueue>>;

export type Embedder = ReturnType<typeof createEmbeddingProvider>;

/**
 * The shared core dependency graph: DB pool, embedding provider, retriever,
 * queue, optional generator, and a single hardened `close()`. Every app
 * (api/mcp/worker) gets it once from `bootCore`; api and mcp use it as-is, and
 * the worker layers its own resources on with `buildWorkerDeps`.
 */
export interface CoreDeps {
  /** The config the graph was built from. */
  config: Config;
  /** The app's logger; the graph logs only through it (stdio MCP owns stdout). */
  logger: Logger;
  db: Db;
  embedder: Embedder;
  retriever: Retriever;
  queue: Queue;
  /** Null when `config.generation` is not configured. */
  generator: Generator | null;
  /**
   * The deterministic content screen, built once (see ./content-screen.ts). The
   * generator already holds it; the worker hands it to the ingest pipeline.
   */
  contentScreen: ContentScreen;
  /**
   * Hashes imported protected terms with SCREEN_LIST_KEY for the admin API.
   * Null unless SCREEN_PROVIDER=protected-terms: there is then no key, and
   * the protected-term list endpoints refuse writes.
   */
  protectedTermHasher: ProtectedTermHasher | null;
  /**
   * The sensitive-data policy, resolved once by `resolveSensitivePolicy`
   * (`strict` forces `block`). The generator was built with this same
   * value; the services get it here so a search-only deployment has it too.
   */
  sensitivePolicy: SensitivePolicy;
  /**
   * `config.sensitivePatternSets`: the same array object the generator and the
   * embedding factory were given.
   */
  sensitivePatternSets: readonly SensitivePatternSetName[];
  /**
   * `LABELS_NEVER_ALLOW`, normalized. The retriever was built with this same
   * list; direct document reads (`getDocumentById`) apply it too.
   */
  neverAllowLabels: readonly string[];
  /**
   * Object store for original document bytes. Null when object storage is
   * disabled (`OBJECT_STORE_PROVIDER=none`) — ingestion skips uploads and the
   * download route returns 404.
   */
  objectStore: ObjectStore | null;
  /**
   * Lifetime of a signed download link, in seconds, or null when signed links
   * are disabled (`OBJECT_STORE_SIGNED_URLS` unset or false).
   */
  signedUrlTtlSeconds: number | null;
  /**
   * Off-host sink for `audit_log` rows. Null when shipping is disabled
   * (`AUDIT_SINK_PROVIDER=none`) — the ship-audit-log job then no-ops.
   */
  auditLogSink: AuditLogSink | null;
  /**
   * The one `EGRESS_ALLOWED_HOSTS` allow-list. The embedder, reranker, object
   * store, audit sink and generator were built with this instance; worker-only
   * providers (the content scanner) take it from here rather than building a
   * second one.
   */
  egressPolicy: EgressPolicy;
  /** AUDIT_LOG_CONTENT, for the row the search and ask services write. */
  auditLogContent: AuditLogContentPolicy;
  /** `config.generation.model`, or null when generation is not configured. */
  generationModel: string | null;
  /**
   * Resolves a caller's directory groups for per-document ACLs (D-39);
   * undefined while ACL_ENFORCEMENT is off. API routes and MCP sessions pass
   * it to `resolveAuthorizationScope` (`@rag/services`).
   */
  groupResolver?: GroupResolver;
  /**
   * Everything scope resolution reads beyond the principal: `groupResolver`,
   * each consumer's knowledge base and, with OIDC_USER_GRANTS, an OIDC
   * user's own access grants. API routes and MCP sessions pass it to
   * `resolveAuthorizationScope`. Always set by `buildCoreDeps`.
   */
  scopeResolver?: ScopeResolverDeps;
  /** Drain pg-boss (graceful) then the DB pool. Idempotent. */
  close: () => Promise<void>;
}

/**
 * OIDC observability hooks. An unmapped client id is a deployment fact worth
 * one warning (the OIDC provider calls this at most once per client): its
 * callers silently run on the native prompt. The client id is not a secret.
 */
export function oidcConsumerHooks(logger: Logger): OidcAuthHooks {
  return {
    onUnmappedConsumer: (clientId) =>
      logger.warn(
        { clientId, marker: "auth.oidc_unmapped_consumer" },
        "OIDC client has no OIDC_CONSUMER_MAP entry; its principals carry no consumerId",
      ),
  };
}

/**
 * Build the deployment's `AuthProvider` from config. Single source of truth so
 * the HTTP API and the MCP HTTP transport authenticate IDENTICALLY (same
 * static tokens, same OIDC settings). The provider wraps `resolvePrincipal` —
 * the downstream `Principal` → `AuthorizationScope` → retrieval contract is
 * unchanged.
 *
 * Composite errors (e.g. a thrown OIDC verification path) are routed to the
 * logger rather than swallowed silently or printed to stdout.
 */
export function buildAuthProvider(
  config: Config,
  logger: Logger,
): AuthProvider {
  const base = {
    tokens: config.api.tokens,
    principals: config.api.principals,
    enforceScoping: config.api.enforceScoping,
  };
  switch (config.auth.provider) {
    case "static-token":
      return createAuthProvider({ provider: "static-token", ...base });
    case "oidc":
      // Schema guarantees oidc is present when provider === "oidc" (loadConfig
      // fails loud otherwise), but guard defensively for direct callers.
      if (!config.auth.oidc) {
        throw new Error("auth.provider is 'oidc' but no OIDC config was built");
      }
      return createAuthProvider({
        provider: "oidc",
        oidc: config.auth.oidc,
        oidcHooks: oidcConsumerHooks(logger),
      });
    case "composite": {
      // `composite` silently drops the verifiers it has no config for: OIDC when
      // OIDC_* is absent, and the BFF scope verifier when
      // INTERNAL_SCOPE_JWT_SECRETS is empty. A deployment can therefore believe
      // it enforces per-user scoping while running static-token-only, with
      // nothing in the log to say so. Say so.
      const hasOidc = Boolean(config.auth.oidc);
      const hasInternalScope =
        (config.auth.internalScopeSecrets?.length ?? 0) > 0;
      logger.info(
        {
          provider: "composite",
          verifiers: [
            "static-token",
            ...(hasOidc ? ["oidc"] : []),
            ...(hasInternalScope ? ["internal-scope"] : []),
          ],
          enforceScoping: config.api.enforceScoping ?? false,
          // Counts only — which verifiers can name a consumer at all.
          consumerBindings: {
            staticPrincipals: config.api.principals.filter(
              (p) => p.consumerId !== undefined,
            ).length,
            scopeSigners: (config.auth.internalScopeSecrets ?? []).filter(
              (s) => typeof s !== "string" && s.consumerId !== undefined,
            ).length,
            oidcClients: Object.keys(config.auth.oidc?.consumerMap ?? {})
              .length,
          },
        },
        "auth chain built",
      );
      if (!hasOidc && !hasInternalScope) {
        logger.warn(
          "AUTH_PROVIDER=composite resolved to static-token ONLY — no OIDC_* and " +
            "no INTERNAL_SCOPE_JWT_SECRETS. Per-user scope assertions from the web " +
            "BFF cannot be verified and will be rejected. If that is not intended, " +
            "note the name: the API reads INTERNAL_SCOPE_JWT_SECRETS (plural); the " +
            "singular INTERNAL_SCOPE_JWT_SECRET is read only by apps/web.",
        );
      }
      return createAuthProvider({
        provider: "composite",
        ...base,
        oidc: config.auth.oidc,
        oidcHooks: oidcConsumerHooks(logger),
        internalScopeSecrets: config.auth.internalScopeSecrets,
        onError: (err) =>
          logger.warn({ err }, "auth provider error (isolated)"),
      });
    }
  }
}

/**
 * Resolve the effective sensitive-data policy for generation.
 *
 * `strict` compliance mode forces the strict policy regardless of
 * GENERATION_SENSITIVE_POLICY. The permissive setting (`warn`, opt-in since the
 * default moved to `block`) is calibrated for an
 * internal-procedure corpus where the scan's contextual patterns are known false
 * positives; a deployment that has declared real client data in scope must
 * never inherit that leniency — not by omission, and not by an explicit
 * `warn`/`off` that predates the compliance declaration.
 *
 * Exported for its own sake: this one decision is what several comments
 * elsewhere point at when they argue a looser setting is safe, so it is the
 * kind of rule that should fail a test rather than a deployment.
 */
export function resolveSensitivePolicy(
  complianceMode: string | undefined,
  configured: SensitivePolicy | undefined,
): SensitivePolicy {
  return complianceMode === "strict" ? "block" : (configured ?? "block");
}

/**
 * The upgrade notice for a deployment that predates opt-in tax detection, or
 * `undefined` when there is nothing to say.
 *
 * Before `SENSITIVE_PATTERN_SETS` existed the tax-form patterns were always on.
 * They are now the opt-in `us-tax` set, so a deployment that relied on them and upgrades without
 * setting it silently loses that detection. One signal identifies such
 * a deployment: it still sets the pre-rename `GENERATION_TRI_POLICY`. A
 * second, `COMPLIANCE_MODE=strict`, marks a deployment holding regulated
 * records, where the narrower default deserves a line at every boot. Either
 * one without `us-tax` enabled earns a warning at boot.
 */
export function sensitiveDetectionUpgradeNotice(
  config: Pick<
    Config,
    "sensitivePatternSets" | "deprecatedEnvAliases" | "complianceMode"
  >,
): string | undefined {
  if (config.sensitivePatternSets.includes("us-tax")) return undefined;
  const signals: string[] = [];
  if (config.deprecatedEnvAliases.includes("GENERATION_TRI_POLICY")) {
    signals.push("GENERATION_TRI_POLICY");
  }
  if (config.complianceMode === "strict") {
    signals.push("COMPLIANCE_MODE=strict");
  }
  if (signals.length === 0) return undefined;
  return (
    `Tax-form detection is now opt-in and is NOT enabled, but this deployment ` +
    `may rely on it (${signals.join(", ")}). Only identifiers ` +
    `(SSN, EIN) are being scanned. To keep the previous behaviour set ` +
    `SENSITIVE_PATTERN_SETS=us-identifiers,us-tax on the api, mcp and worker ` +
    `services.`
  );
}

/**
 * Build the dependency graph every app shares. Wiring copied verbatim from the
 * former per-app `deps.ts` files (api was the cleanest core-only graph); the
 * `close()` is the worker's hardened variant (re-entrancy guard + per-resource
 * try/catch with error logging) so all three surfaces shut down identically.
 *
 * The generator is always instantiated when configured — there is no opt-out
 * flag. The worker simply ignores it; the cost of the unused instance is
 * negligible and avoiding it would mean an options-bag we explicitly don't want.
 *
 * Apps boot through {@link bootCore}, which adds the startup invariants; this
 * is the bare graph without them, for test and eval harnesses.
 */
export async function buildCoreDeps(
  config: Config,
  logger: Logger,
): Promise<CoreDeps> {
  if (
    config.environment === "production" &&
    !isPostgresTlsActive(config.databaseSsl, config.databaseUrl)
  ) {
    logger.warn(
      "Postgres connection has no TLS in production: DATABASE_URL's sslmode is " +
        "absent or disable (a URL sslmode overrides DATABASE_SSL), and DATABASE_SSL " +
        "does not enable TLS. DB traffic may be unencrypted. Add ?sslmode=no-verify " +
        "to DATABASE_URL, or set DATABASE_SSL=no-verify with no sslmode in the URL; " +
        "either covers the pool and pg-boss, and migrations too when the same is set " +
        "on rag-worker, which runs them. Do NOT use require against a self-signed " +
        "server cert: DATABASE_SSL=require verifies " +
        "the certificate, and pg-connection-string treats sslmode=require as " +
        "verify-full, so either fails the connection instead of encrypting.",
    );
  }
  const upgradeNotice = sensitiveDetectionUpgradeNotice(config);
  if (upgradeNotice) {
    logger.warn(
      {
        marker: "config.sensitive_pattern_sets.upgrade",
        sensitivePatternSets: config.sensitivePatternSets,
      },
      upgradeNotice,
    );
  }
  // The one instance per process: the content screen, embedder, reranker,
  // object store, audit-log sink and generator get it here, and the worker's
  // content scanner through `CoreDeps.egressPolicy`, so they all honor the
  // SAME EGRESS_ALLOWED_HOSTS.
  const egressPolicy = EgressPolicy.fromEnv();

  // One TLS option for every pool this graph opens (app pool and pg-boss).
  const ssl = pgSslOption(config.databaseSsl);
  // And one auth (DATABASE_AUTH, D-41): with entra, every pool sends a token.
  const auth = databaseAuthFor(
    config.databaseAuth,
    config.cloud.azure,
    config.azureClientId,
  );

  // First, before any queue or generator exists: a term list that cannot
  // load or a screening service that is down stops startup before anything
  // can reach a model. Only `protected-terms` reads its lists from the
  // database, so only it opens the pool first, and closes it on failure;
  // every other provider is built before any pool exists.
  const fromDb = config.contentScreen?.provider === "protected-terms";
  let opened: ReturnType<typeof createDb> | null = fromDb
    ? createDb(config.databaseUrl, { ssl, auth })
    : null;
  let contentScreen: ContentScreen;
  try {
    contentScreen = await buildContentScreen(config.contentScreen, logger, {
      complianceMode: config.complianceMode,
      egressPolicy,
      ...(opened
        ? {
            protectedTerms: {
              version: () => getProtectedTermCatalogueVersion(opened!.db),
              load: () => loadActiveProtectedTerms(opened!.db),
            },
          }
        : {}),
    });
  } catch (err) {
    if (opened) await opened.close().catch(() => undefined);
    throw err;
  }
  const protectedTermHasher =
    fromDb && config.contentScreen?.listKey
      ? createProtectedTermHasher(config.contentScreen.listKey)
      : null;

  opened ??= createDb(config.databaseUrl, { ssl, auth });
  const { db, close: closeDb } = opened;

  const embedder = createEmbeddingProvider(config.embedding, {
    egressPolicy,
    complianceMode: config.complianceMode,
    warn: (m) => logger.warn(m),
    sensitivePatternSets: config.sensitivePatternSets,
    azureCloud: config.cloud.azure,
  });

  // Same shared policy: every storage request carries document bytes or keys.
  const objectStore = createObjectStore(config.objectStore, {
    egressPolicy,
    logger,
    azureCloud: config.cloud.azure,
  });
  const signedUrlTtlSeconds = config.objectStore.signedUrls.enabled
    ? config.objectStore.signedUrls.ttlSeconds
    : null;

  const auditLogSink = createAuditLogSink(config.auditSink, { egressPolicy });
  const groupResolver = buildGroupResolver(config);

  // Same shared policy as the embedder and audit sink above — a hosted
  // reranker ships document text to a third-party vendor, so it belongs
  // behind the one `EGRESS_ALLOWED_HOSTS` allow-list, not outside it.
  const reranker = createReranker(config.rerank, {
    egressPolicy,
    complianceMode: config.complianceMode,
  });

  const neverAllowLabels = config.labels.neverAllow;
  const retriever = new Retriever(
    db,
    embedder,
    {
      topK: config.retrieval.defaultTopK,
      denseWeight: config.retrieval.hybridDenseWeight,
      sparseWeight: config.retrieval.hybridSparseWeight,
      neverAllowLabels,
      iterativeScan: config.retrieval.hnswIterativeScan,
      maxScanTuples: config.retrieval.hnswMaxScanTuples,
    },
    {
      reranker,
      poolMultiplier: config.rerank.poolMultiplier,
      onError: (err) =>
        logger.warn({ err }, "reranker failed — falling back to RRF order"),
    },
  );

  const queue = await createQueue({
    databaseUrl: config.databaseUrl,
    schema: config.pgBossSchema,
    ssl,
    auth,
    docsGapDigestCron: config.docsGapDigest.cron,
    docsGapDigestTz: config.docsGapDigest.tz,
    shipAuditLogCron: config.auditSink.cron,
    shipAuditLogTz: config.auditSink.tz,
    aclRefreshCron: config.acl.refreshCron,
    aclRefreshTz: config.acl.refreshTz,
  });

  // Resolved once, so the generator and the services hold the same policy.
  // `config.sensitivePolicy` parses the same env value as
  // `config.generation.sensitivePolicy`, so the generator's input is unchanged.
  const sensitivePolicy = resolveSensitivePolicy(
    config.complianceMode,
    config.sensitivePolicy,
  );
  if (sensitivePolicy !== config.sensitivePolicy) {
    logger.info(
      { sensitivePolicy, complianceMode: config.complianceMode },
      "sensitive-data policy forced by compliance mode",
    );
  }
  const sensitivePatternSets = config.sensitivePatternSets;

  let generator: Generator | null = null;
  if (config.generation) {
    // Generation used to borrow the embedding provider's key outright, on the
    // assumption of a single vendor. That assumption fails for the deployment
    // this feature exists to serve: EMBEDDING_PROVIDER=local has no key, so a
    // self-hosted generation endpoint would have disabled itself here.
    const credentials = resolveGenerationCredentials({
      generationApiKey: config.generation.apiKey,
      embeddingApiKey: config.embedding.apiKey,
      baseURL: config.generation.baseURL,
      // Both supplied so key inheritance is gated on the vendors matching —
      // without them a `claude` deployment would inherit the Gemini/OpenAI
      // embedding key and mail it to Anthropic.
      generationProvider: config.generation.provider,
      embeddingProvider: config.embedding.provider,
      managedIdentity: config.generation.azure?.auth === "managed-identity",
    });
    if (credentials.kind === "disabled") {
      // gemini/openai/claude only: azure-openai without a key (in api-key
      // mode) is refused by loadConfig, since GENERATION_API_KEY cannot
      // supply it, so this warning never tells an Azure operator to set it.
      logger.warn(
        { provider: config.generation.provider, reason: credentials.reason },
        "generation configured but no usable API key — generation disabled",
      );
    } else {
      generator = createGenerator({
        provider: config.generation.provider,
        model: config.generation.model,
        // Managed identity authenticates with an Entra token; the factory
        // never reads apiKey on that path.
        apiKey: credentials.kind === "ok" ? credentials.apiKey : "",
        ...(config.generation.azure ? { azure: config.generation.azure } : {}),
        // Under strict mode, azure-openai generation must pass the vendor
        // approval record's `generation` block, as azure-openai embeddings do.
        complianceMode: config.complianceMode,
        warn: (m) => logger.warn(m),
        azureCloud: config.cloud.azure,
        ...(config.generation.baseURL
          ? { baseURL: config.generation.baseURL }
          : {}),
        maxOutputTokens: config.generation.maxOutputTokens,
        ...(config.generation.thinkingBudget !== undefined
          ? { thinkingBudget: config.generation.thinkingBudget }
          : {}),
        onTruncated: () =>
          logger.warn(
            {
              marker: "generation.truncated",
              maxOutputTokens: config.generation?.maxOutputTokens,
            },
            "generated answer hit the output-token limit and was cut off",
          ),
        onContentFiltered: () =>
          logger.warn(
            { marker: "generation.content_filtered" },
            "a provider-side safety stop (content filter or refusal) ended the generated answer",
          ),
        // The same shared policy the embedder, audit sink, and reranker use.
        // Without it the generator built its own from the environment — same
        // allow-list in practice, but nothing guaranteed it.
        egressPolicy,
        sensitivePolicy,
        sensitivePatternSets,
        contentScreen,
        // The `triPatterns` field and `generation.tri.*` markers keep their
        // pre-rename spelling: log queries and alerts already key on them.
        onSensitiveDetected: (patterns) =>
          logger.warn(
            { triPatterns: patterns, marker: "generation.tri.warned" },
            "sensitive-data patterns detected in generation prompt; proceeding under sensitivePolicy=warn",
          ),
        onContextDropped: (dropped) =>
          logger.warn(
            {
              dropped: dropped.map((d) => ({
                chunkId: d.chunkId,
                documentId: d.documentId,
                triPatterns: d.patterns,
              })),
              marker: "generation.tri.context_dropped",
            },
            "chunks carrying sensitive data removed from generation context; fix or exclude the source documents",
          ),
      });
      if (config.generation.baseURL) {
        // An operator who believes they are air-gapped needs one line in the
        // boot log confirming it — and that line must not affirm a belief we
        // have not checked. A deployment whose EGRESS_ALLOWED_HOSTS omits this
        // host boots clean and then 503s on every /ask; say so at boot instead.
        //
        // Logged, never thrown: api/mcp crash-looping on a config error is an
        // existing deployment hazard (see packages/db/AGENTS.md), and retrieval still works
        // without generation.
        try {
          egressPolicy.assertAllowed(config.generation.baseURL);
          logger.info(
            { baseURL: config.generation.baseURL },
            "generation using a self-hosted endpoint",
          );
        } catch {
          logger.error(
            {
              baseURL: config.generation.baseURL,
              allowedHosts: egressPolicy.allowedHosts,
            },
            "GENERATION_BASE_URL host is not in EGRESS_ALLOWED_HOSTS — every /ask will fail with EGRESS_BLOCKED",
          );
        }
      }
    }
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    // Stop pg-boss first so it stops handing out new jobs and lets in-flight
    // ones finish (graceful: true). Then end the DB pool.
    try {
      await queue.stop({ graceful: true });
    } catch (err) {
      logger.error({ err }, "error stopping pg-boss");
    }
    try {
      await closeDb();
    } catch (err) {
      logger.error({ err }, "error closing db pool");
    }
  };

  return {
    config,
    logger,
    db,
    embedder,
    retriever,
    queue,
    generator,
    contentScreen,
    protectedTermHasher,
    sensitivePolicy,
    sensitivePatternSets,
    neverAllowLabels,
    objectStore,
    signedUrlTtlSeconds,
    auditLogSink,
    egressPolicy,
    auditLogContent: config.auditLogContent,
    generationModel: config.generation?.model ?? null,
    ...(groupResolver ? { groupResolver } : {}),
    scopeResolver: buildScopeResolverDeps(config, db, groupResolver),
    close,
  };
}

/**
 * The one boot path for api, mcp and worker: the shared graph plus the two
 * startup invariants, so each refuses to start rather than serve degraded.
 *
 * 1. The configured embedding width must match the `chunks.embedding` column,
 *    checked before any pool opens; otherwise a mismatch surfaces only at the
 *    first INSERT or query.
 * 2. The HNSW + GIN search indexes and the `tsv` trigger (owned by
 *    `0000_init.sql`, invisible to Drizzle's model) must exist. Without them
 *    retrieval silently degrades to sequential scans, and the worker would
 *    write chunks with a NULL `tsv`. On a failure the graph is closed (for at
 *    most `BOOT_FAILURE_CLOSE_TIMEOUT_MS`) before the error is rethrown.
 * 3. Under `AZURE_OPENAI_AUTH=managed-identity` (azure-openai embeddings or
 *    generation), one token from the managed identity, before any pool opens.
 *    A wrong `AZURE_CLIENT_ID` or an unassigned identity then stops startup
 *    instead of failing every request after the app reports healthy. A
 *    missing RBAC role is not caught here: it surfaces as 401/403 on use.
 *
 * `packages/db/src/migrate.ts` must never call this: migrations run pre-deploy,
 * before the indexes this asserts can exist.
 *
 * Nothing here writes to stdout; it logs only through `logger`, because the
 * stdio MCP transport owns stdout. The app keeps `loadConfig`,
 * `initMonitoring` and its logger, which differ per app.
 */
export async function bootCore(
  config: Config,
  logger: Logger,
  opts?: {
    /** Token source for the startup probe; tests inject a double. */
    managedIdentityTokenSource?: ManagedIdentityTokenSource;
  },
): Promise<CoreDeps> {
  assertEmbeddingDimensions(config.embedding.dimensions);
  await probeManagedIdentityToken(config, opts?.managedIdentityTokenSource);
  const deps = await buildCoreDeps(config, logger);
  try {
    await assertRequiredIndexes(createIndexExistenceRunner(deps.db));
    await assertPgvectorSupportsIterativeScan(
      createPgvectorVersionReader(deps.db),
      config.retrieval.hnswIterativeScan,
    );
  } catch (err) {
    // `close()` logs and swallows its own failures, so `err` survives.
    await closeWithin(deps.close(), BOOT_FAILURE_CLOSE_TIMEOUT_MS, logger);
    throw err;
  }
  return deps;
}

/**
 * How long a failed boot waits for the graph to close before crashing anyway.
 * The pool's `end()` has no timeout of its own, so a half-open DB link would
 * otherwise leave the process hanging instead of exiting.
 */
const BOOT_FAILURE_CLOSE_TIMEOUT_MS = 10_000;

async function closeWithin(
  closing: Promise<void>,
  timeoutMs: number,
  logger: Logger,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    timer.unref?.();
  });
  try {
    const outcome = await Promise.race([
      closing.then(() => "closed" as const),
      timedOut,
    ]);
    if (outcome === "timeout") {
      logger.error(
        { timeoutMs },
        "gave up closing the graph after a failed boot",
      );
    }
  } finally {
    clearTimeout(timer);
  }
}
