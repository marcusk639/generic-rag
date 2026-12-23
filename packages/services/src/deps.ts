import type {
  AuditLogContentPolicy,
  ContentScreen,
  EmbeddingProvider,
  GroupResolver,
  ObjectStore,
  ProtectedTermHasher,
  SensitivePatternSetName,
} from "@rag/core";
import type { Db } from "@rag/db";
import type { createQueue } from "@rag/ingestion";
import type { Generator, Retriever, SensitivePolicy } from "@rag/rag";

/**
 * Queue handle (pg-boss). Derived from `createQueue`'s return type so the
 * service layer doesn't take a direct dependency on `pg-boss` — mirrors the
 * `Queue` type in `@rag/runtime`.
 */
export type Queue = Awaited<ReturnType<typeof createQueue>>;

/**
 * Minimal structural logger the service layer writes to. Pino's `Logger`
 * satisfies this shape, so apps pass their runtime logger straight through
 * without the service package taking a direct `pino` dependency — mirrors how
 * `Queue` avoids depending on `pg-boss` directly.
 */
export interface ServiceLogger {
  error(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
}

/**
 * The transport-agnostic dependencies the five service functions need. HTTP
 * routes and MCP tools each build their own runtime `Deps` (which is a
 * superset of this) and pass it straight through — the structural overlap
 * means no adapter object is required.
 */
export interface ServiceDeps {
  db: Db;
  retriever: Retriever;
  /** Null when generation is not configured — `askQuestion` throws in that case. */
  generator: Generator | null;
  queue: Queue;
  /**
   * Object store for original document bytes. Null/undefined when storage is
   * disabled — `getDocumentDownload` and `getDocumentDownloadLink` then treat
   * every document as not-downloadable (404).
   */
  objectStore?: ObjectStore | null;
  /**
   * Seconds a signed download link lives; null or absent = signed links
   * disabled (`getDocumentDownloadLink` then throws
   * `SignedUrlUnavailableError`). A caller may shorten a link, never extend it.
   */
  signedUrlTtlSeconds?: number | null;
  /**
   * Server-side log sink. Service functions own capturing failures that a
   * transport might otherwise reduce to a user-facing string (e.g. the
   * `trigger_sync` MCP tool returns enqueue errors as text).
   */
  logger: ServiceLogger;
  /**
   * Deterministic content screen, applied to every query before it is embedded
   * (the embedder may be an external API), whether or not a generator is
   * configured. Optional only so unit-test doubles need not supply one; every
   * app passes the one `buildCoreDeps` built.
   */
  contentScreen?: ContentScreen;
  /**
   * Hashes imported protected terms with SCREEN_LIST_KEY. Null/undefined
   * unless SCREEN_PROVIDER=protected-terms; list writes then return
   * `not_enabled`.
   */
  protectedTermHasher?: ProtectedTermHasher | null;
  /**
   * The deployment's sensitive-data policy (`GENERATION_SENSITIVE_POLICY`),
   * already resolved by the runtime: `complianceMode=strict` forces
   * `block`. The generator holds the same value; it is here so screening that
   * runs without a generator (search) applies the same rule. Every app passes
   * the one `buildCoreDeps` resolved.
   */
  sensitivePolicy: SensitivePolicy;
  /**
   * `SENSITIVE_PATTERN_SETS`: the pattern sets the generator scans with, the
   * same array `buildCoreDeps` handed it. `us-identifiers` is always applied
   * by the scanner whether or not it is listed.
   */
  sensitivePatternSets: readonly SensitivePatternSetName[];
  /**
   * `LABELS_NEVER_ALLOW` (config.labels.neverAllow): the label ceiling that
   * direct document reads apply on top of the current policy. The retriever
   * holds the same list for search and ask. Every app passes the one
   * `buildCoreDeps` resolved.
   */
  neverAllowLabels: readonly string[];
  /**
   * The rest are for the `audit_log` row the search and ask functions write.
   * Which provider and model embedded the query is regulated-disclosure
   * recordkeeping, so it is recorded on every call.
   */
  embedder: Pick<EmbeddingProvider, "name" | "model">;
  /** AUDIT_LOG_CONTENT. `resolveAuditContent` fails closed if it is missing. */
  auditLogContent: AuditLogContentPolicy;
  /** The configured generation model; `Generator` does not expose its own. */
  generationModel: string | null;
  /**
   * Caller-group resolver for per-document ACLs (`CoreDeps.groupResolver`);
   * absent while ACL_ENFORCEMENT is off. `setPermissionEnforcement` refuses
   * to enable enforcement without it.
   */
  groupResolver?: GroupResolver;
}
