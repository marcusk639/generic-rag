import { existsSync, readdirSync } from "fs";
import { join } from "path";
import { z } from "zod";
import { parsePrincipalsConfig } from "./access-control.js";
import { aclFromEnv, assertAclConfig } from "./acl-env.js";
import {
  assertKnowledgeBaseConsumers,
  parseClaimList,
  parseInternalScopeSigners,
  parseConsumerKnowledgeBases,
  parseOidcConsumerMap,
} from "./auth-env.js";
import { OidcConfig } from "./oidc-auth.js";
import { Config } from "./config-schema.js";
import {
  assertContentScreenConfig,
  assertNoDeprecatedScreenEnv,
  contentScreenFromEnv,
} from "./config-screen.js";
import {
  assertAzureOpenAIHostInCloud,
  assertGenerationHostGated,
  loadMicrosoftConfig,
  azureGenerationApiKey,
  defaultGenerationCeiling,
  generationModel,
  loadAzureConfig,
  loadAzureGenerationConfig,
} from "./config-providers.js";
import {
  assertObjectStoreConfig,
  objectStoreFromEnv,
} from "./object-store-config.js";
import { ValidationError } from "./errors.js";
import { parseNeverAllowLabels } from "./labels.js";

/**
 * Validated environment-derived configuration — schema lives in
 * `config-schema.ts` (split out to stay under the 800-line file cap).
 * Re-exported here so every existing `import { Config } from "./config.js"`
 * keeps working unchanged.
 */
export * from "./config-schema.js";

/**
 * Parse the `OIDC_SCOPE_MAP` env (a JSON array of
 * `{ claim, allowedSourceIds }`) into a typed list. Fails LOUD on malformed
 * JSON so a misconfigured security mapping is a startup error, not a silent
 * "everyone sees nothing". An absent/blank value yields `[]`.
 */
function parseOidcScopeMap(
  raw: string | undefined,
): { claim: string; allowedSourceIds: string[] }[] {
  if (!raw || raw.trim().length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `OIDC_SCOPE_MAP is not valid JSON: ${(err as Error).message}. ` +
        `Expected a JSON array of {"claim": string, "allowedSourceIds": string[]}.`,
    );
  }
  // Shape is validated by OidcConfig (Zod) downstream; here we only guarantee
  // it's an array so the Zod error points at the right field.
  if (!Array.isArray(parsed)) {
    throw new Error(
      `OIDC_SCOPE_MAP must be a JSON array of ` +
        `{"claim": string, "allowedSourceIds": string[]}.`,
    );
  }
  return parsed as { claim: string; allowedSourceIds: string[] }[];
}

/**
 * Parse `OIDC_ADMIN_CLAIMS` — accepts either a JSON array of strings or a
 * comma-separated list. Returns undefined when absent (no admin claims).
 */
function parseOidcAdminClaims(raw: string | undefined): string[] | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((v) => String(v));
    } catch (err) {
      throw new Error(
        `OIDC_ADMIN_CLAIMS looks like JSON but is invalid: ${(err as Error).message}. ` +
          `Use a JSON array of strings or a comma-separated list.`,
      );
    }
  }
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Parses a multi-value secret/token env var. Accepts either a JSON array of
 * strings (`["secret-one","secret-two"]`) — required when a value might
 * legitimately contain a comma — or falls back to comma-split for backward
 * compatibility with already-deployed plain comma-separated values.
 * Mirrors parseOidcAdminClaims's JSON-or-CSV pattern above.
 */
function parseMultiValueSecret(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(
        "Expected a JSON array of strings (value starts with '[') but failed to parse as JSON",
      );
    }
    if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) {
      throw new Error("Expected a JSON array of strings");
    }
    return parsed.map((s) => s.trim()).filter(Boolean);
  }
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * `OIDC_CONSUMER_PROMPT_ADMIN_CLAIMS`. Only a token whose client maps to a
 * consumer can be a client admin, so the setting without `OIDC_CONSUMER_MAP`
 * would grant nothing — refused rather than silently ignored.
 */
function parseConsumerPromptAdminClaims(
  env: NodeJS.ProcessEnv,
): string[] | undefined {
  const name = "OIDC_CONSUMER_PROMPT_ADMIN_CLAIMS";
  const claims = parseClaimList(env[name], name);
  if (claims !== undefined && !env.OIDC_CONSUMER_MAP?.trim()) {
    throw new Error(
      `${name} requires OIDC_CONSUMER_MAP: a client admin manages its own ` +
        `consumer's prompt, and only a mapped OIDC client has a consumer.`,
    );
  }
  return claims;
}

/**
 * Assemble the `auth` config block from env. The provider defaults to
 * "composite". OIDC is built only when `OIDC_ISSUER` is present; if the
 * selected provider REQUIRES OIDC (provider === "oidc") but the env is
 * incomplete, we fail loud. A "composite" without OIDC env degrades to
 * static-token-only (so existing deployments don't crash).
 */
function buildAuthConfig(env: NodeJS.ProcessEnv): {
  provider: "static-token" | "oidc" | "composite";
  oidc?: z.input<typeof OidcConfig>;
} {
  const provider = (env.AUTH_PROVIDER ?? "composite") as
    "static-token" | "oidc" | "composite";

  // OIDC is "present" when at least an issuer is configured. We require issuer
  // AND audience together — having one without the other is a misconfig.
  const hasOidcEnv = Boolean(env.OIDC_ISSUER || env.OIDC_AUDIENCE);

  if (!hasOidcEnv) {
    // The consumer settings only mean something on OIDC principals; set
    // without OIDC they would be silently ignored.
    for (const name of [
      "OIDC_CONSUMER_MAP",
      "OIDC_PROMPT_ADMIN_CLAIMS",
      "OIDC_LABEL_ADMIN_CLAIMS",
      "OIDC_PROTECTED_TERMS_ADMIN_CLAIMS",
      "OIDC_CONSUMER_PROMPT_ADMIN_CLAIMS",
    ] as const) {
      if (env[name]?.trim()) {
        throw new Error(
          `${name} is set but OIDC is not configured (OIDC_ISSUER and OIDC_AUDIENCE are unset).`,
        );
      }
    }
    if (provider === "oidc") {
      throw new Error(
        "AUTH_PROVIDER=oidc requires OIDC_ISSUER and OIDC_AUDIENCE to be set.",
      );
    }
    // static-token, or composite-without-oidc => no oidc block.
    return { provider };
  }

  // OIDC env present: issuer + audience are mandatory. Zod (OidcConfig) does
  // the final url/shape validation; we surface the missing-pair case clearly.
  if (!env.OIDC_ISSUER || !env.OIDC_AUDIENCE) {
    throw new Error(
      "Incomplete OIDC config: both OIDC_ISSUER and OIDC_AUDIENCE are required.",
    );
  }
  if (provider === "static-token") {
    // OIDC env set but provider explicitly excludes it — honor the explicit
    // choice but don't silently ignore a half-configured IdP.
    throw new Error(
      "OIDC env is set but AUTH_PROVIDER=static-token. Use 'oidc' or 'composite', " +
        "or remove the OIDC_* env vars.",
    );
  }

  return {
    provider,
    oidc: {
      issuer: env.OIDC_ISSUER,
      audience: env.OIDC_AUDIENCE,
      jwksUri: env.OIDC_JWKS_URI || undefined,
      claim: env.OIDC_CLAIM || "groups",
      scopeMap: parseOidcScopeMap(env.OIDC_SCOPE_MAP),
      adminClaims: parseOidcAdminClaims(env.OIDC_ADMIN_CLAIMS),
      promptAdminClaims: parseClaimList(
        env.OIDC_PROMPT_ADMIN_CLAIMS,
        "OIDC_PROMPT_ADMIN_CLAIMS",
      ),
      labelAdminClaims: parseClaimList(
        env.OIDC_LABEL_ADMIN_CLAIMS,
        "OIDC_LABEL_ADMIN_CLAIMS",
      ),
      protectedTermsAdminClaims: parseClaimList(
        env.OIDC_PROTECTED_TERMS_ADMIN_CLAIMS,
        "OIDC_PROTECTED_TERMS_ADMIN_CLAIMS",
      ),
      consumerPromptAdminClaims: parseConsumerPromptAdminClaims(env),
      consumerMap: parseOidcConsumerMap(env.OIDC_CONSUMER_MAP),
    },
  };
}

/**
 * `OIDC_USER_GRANTS`: only an OIDC caller carries the directory identity the
 * grants are keyed by, so turning it on without OIDC is a misconfiguration.
 */
function parseUserGrants(env: NodeJS.ProcessEnv): boolean {
  if (env.OIDC_USER_GRANTS !== "true") return false;
  if (!env.OIDC_ISSUER || env.AUTH_PROVIDER === "static-token") {
    throw new Error(
      "OIDC_USER_GRANTS requires OIDC (OIDC_ISSUER and OIDC_AUDIENCE, " +
        "AUTH_PROVIDER oidc or composite).",
    );
  }
  return true;
}

/**
 * Default DPA presence check: returns true when at least one
 * `docs/compliance/vendor-dpa-*.md` file exists relative to `cwd`.
 * Injected as `opts.checkDpa` in tests so no real FS access is needed.
 */
function defaultCheckDpa(cwd = process.cwd()): boolean {
  const dir = join(cwd, "docs", "compliance");
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some(
    (f) => f.startsWith("vendor-dpa-") && f.endsWith(".md"),
  );
}

/**
 * Xenova/bge-base-en-v1.5 (the local embedding model — permitted under
 * COMPLIANCE_MODE=strict with no vendor approval, whereas azure-openai is
 * gated on the approval record) has a hard 512-token limit.
 * Chunks longer than this are silently truncated by the underlying ONNX
 * pipeline with no signal, degrading retrieval quality invisibly. Capping
 * CHUNK_SIZE here makes overflow rare rather than routine; the local
 * embedder's `embedBatch` (packages/rag/src/embeddings/local.ts) backstops
 * the rare remaining case with a logged, non-fatal truncation warning.
 */
const LOCAL_PROVIDER_MAX_CHUNK_SIZE = 512;

/** Read env into a typed Config. Centralizes all env access in one place. */
/**
 * The model to use when the operator sets a provider but no model. Must track
 * each provider's own default: `Xenova/bge-base-en-v1.5` is what
 * `LocalEmbeddingProvider` loads (packages/rag/src/embeddings/local.ts), and
 * both are 768-dimensional, matching the `chunks.embedding` vector(768) column.
 */
export function defaultEmbeddingModel(
  provider: "gemini" | "openai" | "local" | "azure-openai",
): string {
  switch (provider) {
    case "azure-openai":
      return "text-embedding-3-large";
    case "local":
      return "Xenova/bge-base-en-v1.5";
    case "openai":
      return "text-embedding-3-small";
    case "gemini":
      return "gemini-embedding-001";
  }
}

/**
 * `SENSITIVE_PATTERN_SETS` as a list. Unset or blank → `undefined`, so the
 * schema default applies. Unknown names are left in place for the schema's
 * enum to reject loudly — a typo must not silently drop a set.
 */
function parsePatternSets(raw: string | undefined): string[] | undefined {
  const names = (raw ?? "")
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n.length > 0);
  return names.length > 0 ? names : undefined;
}

/**
 * `COMPLIANCE_MODE`, with `client-data` (this mode's name before `strict`)
 * honoured as a deprecated alias so an upgraded deployment keeps every strict
 * gate instead of failing on an unknown value. Any other value goes to the
 * schema's enum unchanged, which rejects it: a typo never means `none`.
 */
function complianceModeFromEnv(
  raw: string | undefined,
  warn: (message: string) => void,
): string {
  if (raw === "client-data") {
    warn(
      "COMPLIANCE_MODE=client-data is deprecated; set COMPLIANCE_MODE=strict. " +
        "It is still honoured as strict.",
    );
    return "strict";
  }
  return raw ?? "none";
}

/**
 * SENTRY_DSN and APPLICATIONINSIGHTS_CONNECTION_STRING are mutually exclusive:
 * both are OpenTelemetry-based and would contend for the global tracer.
 */
function monitoringFromEnv(env: NodeJS.ProcessEnv): Config["monitoring"] {
  const sentryDsn = env.SENTRY_DSN || undefined;
  const appInsightsConnectionString =
    env.APPLICATIONINSIGHTS_CONNECTION_STRING || undefined;
  if (sentryDsn && appInsightsConnectionString) {
    throw new ValidationError(
      "SENTRY_DSN and APPLICATIONINSIGHTS_CONNECTION_STRING are mutually " +
        "exclusive: both install an OpenTelemetry tracer provider. Unset one.",
    );
  }
  if (sentryDsn) return { sentryDsn };
  if (appInsightsConnectionString) return { appInsightsConnectionString };
  return undefined;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  opts?: {
    /** Override the DPA presence check for tests. Defaults to `defaultCheckDpa`. */
    checkDpa?: () => boolean;
    /**
     * Sink for startup warnings (e.g. the local-provider chunk-size cap).
     * Defaults to stderr — pino isn't constructed yet at loadConfig time
     * (every app's main.ts calls loadConfig() before building its logger).
     */
    warn?: (message: string) => void;
  },
): Config {
  const warn =
    opts?.warn ?? ((message: string) => process.stderr.write(`${message}\n`));
  assertNoDeprecatedScreenEnv(env);
  // The openai SDK (used by the openai, azure-openai embedding and generation
  // clients) merges OPENAI_CUSTOM_HEADERS into every request it sends, so a
  // value meant for other tooling — an Authorization header, say — would
  // reach the provider beside our own credentials.
  if (env.OPENAI_CUSTOM_HEADERS) {
    throw new ValidationError(
      "OPENAI_CUSTOM_HEADERS must be unset: the OpenAI SDK would add those " +
        "headers to every embedding and generation request",
    );
  }

  // Azure OpenAI is the default. `||`: an empty value (Compose/PaaS) counts
  // as unset, like every AZURE_OPENAI_* variable.
  const provider = (env.EMBEDDING_PROVIDER || "azure-openai") as
    "gemini" | "openai" | "local" | "azure-openai";
  const apiKey =
    provider === "gemini"
      ? env.GEMINI_API_KEY
      : provider === "openai"
        ? env.OPENAI_API_KEY
        : provider === "azure-openai"
          ? env.AZURE_OPENAI_API_KEY
          : undefined;
  const azure = provider === "azure-openai" ? loadAzureConfig(env) : undefined;

  const microsoft = loadMicrosoftConfig(env);

  const google =
    env.GOOGLE_SERVICE_ACCOUNT_JSON ||
    (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET)
      ? {
          serviceAccountJson: env.GOOGLE_SERVICE_ACCOUNT_JSON,
          clientId: env.GOOGLE_CLIENT_ID,
          clientSecret: env.GOOGLE_CLIENT_SECRET,
          refreshToken: env.GOOGLE_REFRESH_TOKEN,
        }
      : undefined;

  const requestedChunkSize = Number(env.CHUNK_SIZE ?? 800);
  let effectiveChunkSize = requestedChunkSize;
  if (provider === "local") {
    const userSetChunkSize = env.CHUNK_SIZE !== undefined;
    if (
      userSetChunkSize &&
      requestedChunkSize > LOCAL_PROVIDER_MAX_CHUNK_SIZE
    ) {
      warn(
        `CHUNK_SIZE=${requestedChunkSize} exceeds the local embedding model's ` +
          `${LOCAL_PROVIDER_MAX_CHUNK_SIZE}-token limit (Xenova/bge-base-en-v1.5). ` +
          `Capping effective chunkSize to ${LOCAL_PROVIDER_MAX_CHUNK_SIZE} to avoid ` +
          `systematic silent truncation of every full-size chunk's embedding.`,
      );
    }
    effectiveChunkSize = Math.min(
      requestedChunkSize,
      LOCAL_PROVIDER_MAX_CHUNK_SIZE,
    );
  }

  // GENERATION_TRI_POLICY is the pre-rename name of
  // GENERATION_SENSITIVE_POLICY. Still honoured so an existing deployment keeps
  // its policy; the new name wins when both are set.
  const deprecatedEnvAliases: string[] = [];
  let sensitivePolicyEnv = env.GENERATION_SENSITIVE_POLICY || undefined;
  if (env.GENERATION_TRI_POLICY) {
    deprecatedEnvAliases.push("GENERATION_TRI_POLICY");
    if (sensitivePolicyEnv === undefined) {
      sensitivePolicyEnv = env.GENERATION_TRI_POLICY;
      warn(
        "GENERATION_TRI_POLICY is deprecated; rename it to " +
          "GENERATION_SENSITIVE_POLICY. Its value is still honoured.",
      );
    } else {
      warn(
        "GENERATION_TRI_POLICY is deprecated and is ignored because " +
          "GENERATION_SENSITIVE_POLICY is also set. Remove it.",
      );
    }
  }

  const cfg = Config.parse({
    databaseUrl: env.DATABASE_URL,
    pgBossSchema: env.PG_BOSS_SCHEMA,
    environment:
      env.NODE_ENV === "production"
        ? "production"
        : env.NODE_ENV === "test"
          ? "test"
          : "development",
    databaseSsl: env.DATABASE_SSL || undefined,
    azureClientId: env.AZURE_CLIENT_ID || undefined,
    databaseAuth: (env.DATABASE_AUTH || undefined) as
      "password" | "entra" | undefined,
    embedding: {
      provider,
      // Provider-aware, and `||` not `??`.
      //
      // A single hardcoded default handed "gemini-embedding-001" to the LOCAL
      // ONNX embedder whenever EMBEDDING_PROVIDER=local and the operator left
      // the model unset -- it would then try to download a HuggingFace repo by
      // that name. `||` rather than `??` because Compose and PaaS hosts commonly
      // inject an always-present but EMPTY variable instead of omitting it
      // (see docker/compose.prod.yml's `${EMBEDDING_MODEL:-}`), and an empty
      // string would otherwise pass through as the literal model id.
      model: env.EMBEDDING_MODEL || defaultEmbeddingModel(provider),
      dimensions: Number(env.EMBEDDING_DIMENSIONS ?? 768),
      apiKey,
      azure,
      maxRetries:
        env.EMBEDDING_MAX_RETRIES !== undefined
          ? Number(env.EMBEDDING_MAX_RETRIES)
          : undefined,
      requestsPerMinute: Number(env.EMBEDDING_REQUESTS_PER_MINUTE ?? 0),
    },
    parser: {
      url: env.PARSER_URL ?? "http://localhost:8000",
      timeoutMs: Number(env.PARSER_TIMEOUT_MS ?? 60_000),
      secret: env.PARSER_SECRET || undefined,
    },
    api: {
      host: env.API_HOST,
      port: Number(env.API_PORT ?? env.PORT ?? 3000),
      tokens: parseMultiValueSecret(env.API_TOKENS ?? ""),
      // Throws loudly on malformed API_PRINCIPALS so a misconfig is caught at
      // startup rather than silently re-opening the corpus-wide read.
      principals: parsePrincipalsConfig(env.API_PRINCIPALS),
      enforceScoping: env.API_ENFORCE_SCOPING === "true",
    },
    mcp: {
      transport: env.MCP_TRANSPORT,
      httpPort: Number(env.MCP_HTTP_PORT ?? env.PORT ?? 3001),
      maxOriginalBytes: env.MCP_MAX_ORIGINAL_BYTES
        ? Number(env.MCP_MAX_ORIGINAL_BYTES)
        : undefined,
    },
    auth: {
      ...buildAuthConfig(env),
      knowledgeBases: parseConsumerKnowledgeBases(env.CONSUMER_KNOWLEDGE_BASES),
      userGrants: parseUserGrants(env),
      // Legacy single/comma/JSON-string forms parse unchanged; the
      // per-signer object form binds a consumerId to each secret.
      internalScopeSecrets: parseInternalScopeSigners(
        env.INTERNAL_SCOPE_JWT_SECRETS ?? "",
      ),
    },
    worker: {
      concurrency: Number(env.WORKER_CONCURRENCY ?? 4),
      pollIntervalMs: Number(env.WORKER_POLL_INTERVAL_MS ?? 2000),
      scannerPackDir: env.WORKER_SCANNER_PACK_DIR ?? "packs/default",
    },
    retrieval: {
      chunkSize: effectiveChunkSize,
      chunkOverlap: Number(env.CHUNK_OVERLAP ?? 120),
      defaultTopK: env.DEFAULT_TOP_K ? Number(env.DEFAULT_TOP_K) : undefined,
      hybridDenseWeight: Number(env.HYBRID_DENSE_WEIGHT ?? 0.7),
      hybridSparseWeight: Number(env.HYBRID_SPARSE_WEIGHT ?? 0.3),
      maxChunksPerDocument:
        env.MAX_CHUNKS_PER_DOCUMENT !== undefined
          ? Number(env.MAX_CHUNKS_PER_DOCUMENT)
          : undefined,
      neighborExpansion: {
        documents:
          env.NEIGHBOR_EXPANSION_DOCUMENTS !== undefined
            ? Number(env.NEIGHBOR_EXPANSION_DOCUMENTS)
            : undefined,
        chunksPerDocument:
          env.NEIGHBOR_EXPANSION_CHUNKS !== undefined
            ? Number(env.NEIGHBOR_EXPANSION_CHUNKS)
            : undefined,
      },
      minDenseSimilarity: env.RETRIEVAL_MIN_DENSE_SIMILARITY
        ? Number(env.RETRIEVAL_MIN_DENSE_SIMILARITY)
        : undefined,
      hnswIterativeScan: env.HNSW_ITERATIVE_SCAN as
        "off" | "strict_order" | "relaxed_order" | undefined,
      hnswMaxScanTuples:
        env.HNSW_MAX_SCAN_TUPLES !== undefined
          ? Number(env.HNSW_MAX_SCAN_TUPLES)
          : undefined,
    },
    rerank: {
      provider: (env.RERANK_PROVIDER ?? "none") as
        "none" | "cohere" | "jina" | "llm",
      model: env.RERANK_MODEL || undefined,
      apiKey: env.RERANK_API_KEY || undefined,
      poolMultiplier: env.RERANK_POOL_MULTIPLIER
        ? Number(env.RERANK_POOL_MULTIPLIER)
        : undefined,
    },
    // Retention of question/answer text. Policy decision, not tuning --
    // see the schema field in config-schema.ts and env.example. Without this
    // mapping the schema's `.default("none")` would make AUDIT_LOG_CONTENT=full
    // silently ineffective.
    auditLogContent: (env.AUDIT_LOG_CONTENT ?? "none") as "none" | "full",

    contentScan: {
      provider: (env.CONTENT_SCAN_PROVIDER ?? "none") as "none" | "ollama",
      baseUrl: env.CONTENT_SCAN_BASE_URL || undefined,
      model: env.CONTENT_SCAN_MODEL || undefined,
      timeoutMs: env.CONTENT_SCAN_TIMEOUT_MS
        ? Number(env.CONTENT_SCAN_TIMEOUT_MS)
        : undefined,
    },

    contentScreen: contentScreenFromEnv(env),

    cloud: {
      azure: env.AZURE_CLOUD as "public" | "usgovernment" | undefined,
      m365: env.M365_CLOUD as
        "commercial" | "gcc" | "gcchigh" | "dod" | undefined,
    },

    acl: aclFromEnv(env),

    labels: { neverAllow: parseNeverAllowLabels(env.LABELS_NEVER_ALLOW) },

    generation:
      env.GENERATION_PROVIDER && generationModel(env)
        ? {
            provider: env.GENERATION_PROVIDER as
              "azure-openai" | "gemini" | "openai" | "claude",
            model: generationModel(env)!,
            azure:
              env.GENERATION_PROVIDER === "azure-openai"
                ? loadAzureGenerationConfig(env)
                : undefined,
            maxOutputTokens: env.GENERATION_MAX_OUTPUT_TOKENS
              ? Number(env.GENERATION_MAX_OUTPUT_TOKENS)
              : defaultGenerationCeiling(env.GENERATION_PROVIDER),
            thinkingBudget: env.GENERATION_THINKING_BUDGET
              ? Number(env.GENERATION_THINKING_BUDGET)
              : undefined,
            baseURL: env.GENERATION_BASE_URL || undefined,
            apiKey:
              env.GENERATION_PROVIDER === "azure-openai"
                ? azureGenerationApiKey(env)
                : env.GENERATION_API_KEY || undefined,
            sensitivePolicy: sensitivePolicyEnv as
              "block" | "warn" | "off" | undefined,
          }
        : undefined,
    monitoring: monitoringFromEnv(env),
    microsoft,
    google,
    objectStore: objectStoreFromEnv(env),
    complianceMode: complianceModeFromEnv(env.COMPLIANCE_MODE, warn),
    sensitivePatternSets: parsePatternSets(env.SENSITIVE_PATTERN_SETS),
    // The same parsed value as `generation.sensitivePolicy`, kept at top level
    // so it exists without generation configured.
    sensitivePolicy: sensitivePolicyEnv as "block" | "warn" | "off" | undefined,
    deprecatedEnvAliases,
    docsGapDigest: {
      cron: env.DOCS_GAP_DIGEST_CRON || undefined,
      tz: env.DOCS_GAP_DIGEST_TZ || undefined,
      minScore:
        env.DOCS_GAP_DIGEST_MIN_SCORE !== undefined
          ? Number(env.DOCS_GAP_DIGEST_MIN_SCORE)
          : undefined,
    },
    auditSink: {
      provider: (env.AUDIT_SINK_PROVIDER ?? "none") as "none" | "webhook",
      webhookUrl: env.AUDIT_SINK_WEBHOOK_URL || undefined,
      webhookToken: env.AUDIT_SINK_WEBHOOK_TOKEN || undefined,
      cron: env.AUDIT_SINK_CRON || undefined,
      tz: env.AUDIT_SINK_TZ || undefined,
    },
  });

  // Compliance gate: in strict mode a signed DPA must be on file before
  // any service boots. Fail loud so the operator can't accidentally run the
  // pipeline against real client records without a recorded legal agreement.
  if (cfg.complianceMode === "strict") {
    const hasDpa = opts?.checkDpa ? opts.checkDpa() : defaultCheckDpa();
    if (!hasDpa) {
      throw new Error(
        "COMPLIANCE_MODE=strict requires a signed DPA document at " +
          "docs/compliance/vendor-dpa-<vendor>.md. " +
          "Create the file (see docs/compliance/README.md) or set " +
          "COMPLIANCE_MODE=none to run without the gate.",
      );
    }
    // Layer 1.5 is opt-in and defaults to `none`, which means "off". That is
    // a defensible default for a corpus of general material, but not once the
    // operator has declared that real client data is in scope: "off" would
    // then be a silent bypass of the one layer that catches a client named in
    // prose, which pattern redaction structurally cannot see. Refuse the
    // combination rather than boot with the check quietly absent.
    if (cfg.contentScan.provider === "none") {
      throw new Error(
        "COMPLIANCE_MODE=strict requires CONTENT_SCAN_PROVIDER to be " +
          "configured (Layer 1.5 semantic client-context detection). " +
          "CONTENT_SCAN_PROVIDER=none disables it entirely, which is not a " +
          "valid configuration when client data is in scope. Point it at a " +
          "self-hosted scanner (see env.example) or set COMPLIANCE_MODE=none.",
      );
    }
    // The default pattern set is identifiers only. A deployment that declared
    // client data in scope must choose its sets explicitly: otherwise an
    // upgrade that changes the default (as making `us-tax` opt-in did) would
    // silently narrow detection. Checked on the raw variable, because the
    // schema default has already filled `cfg.sensitivePatternSets`.
    if (parsePatternSets(env.SENSITIVE_PATTERN_SETS) === undefined) {
      throw new ValidationError(
        "COMPLIANCE_MODE=strict requires SENSITIVE_PATTERN_SETS to be " +
          "set explicitly on every service (api, mcp and worker), e.g. " +
          "SENSITIVE_PATTERN_SETS=us-identifiers, or " +
          "SENSITIVE_PATTERN_SETS=us-identifiers,us-tax to also detect " +
          "tax-return information. See env.example.",
      );
    }
    assertGenerationHostGated(cfg.generation);
    // Both share AZURE_OPENAI_ENDPOINT; each is checked when it is in use.
    if (cfg.embedding.azure) {
      assertAzureOpenAIHostInCloud(
        cfg.embedding.azure.endpoint,
        cfg.cloud.azure,
        "AZURE_OPENAI_ENDPOINT",
      );
    }
    if (cfg.generation?.azure) {
      assertAzureOpenAIHostInCloud(
        cfg.generation.azure.endpoint,
        cfg.cloud.azure,
        "AZURE_OPENAI_ENDPOINT",
      );
    }
  }

  assertContentScreenConfig(cfg.contentScreen, cfg.complianceMode);
  assertObjectStoreConfig(cfg.objectStore, cfg.environment);
  assertAclConfig(cfg);
  assertKnowledgeBaseConsumers(cfg.auth.knowledgeBases, [
    ...cfg.api.principals.map((p) => p.consumerId),
    ...cfg.auth.internalScopeSecrets.map((s) =>
      typeof s === "string" ? undefined : s.consumerId,
    ),
    ...Object.values(cfg.auth.oidc?.consumerMap ?? {}),
  ]);

  return cfg;
}
