import type { Readable } from "node:stream";
import type { AclReading } from "./acl.js";
import type {
  Chunk,
  Embedding,
  ParsedDocument,
  RetrievalResult,
  SourceDocument,
} from "./types.js";

// ============================================================================
// EmbeddingProvider — converts text to vectors. Swap providers by implementing this.
// ============================================================================

export interface EmbeddingProvider {
  readonly name: string;
  readonly model: string;
  readonly dimensions: number;

  /** Embed one text. Throws on transient failures so retries surface as job retries. */
  embed(text: string): Promise<Embedding>;

  /**
   * Batch-embed. Implementations should pack as many texts per request as the
   * provider allows. Order of results must match order of inputs.
   *
   * NOTE: `embed`/`embedBatch` are the CORPUS/document side. For providers with
   * asymmetric retrieval embeddings, these use the document task type.
   */
  embedBatch(texts: string[]): Promise<Embedding[]>;

  /**
   * Embed a search QUERY. Optional. Providers with asymmetric retrieval
   * embeddings (e.g. Gemini `RETRIEVAL_QUERY` vs `RETRIEVAL_DOCUMENT`) implement
   * this so queries are projected with the query task type. Providers without
   * the distinction (e.g. OpenAI) may omit it; callers fall back to `embed`.
   */
  embedQuery?(text: string): Promise<Embedding>;
}

// ============================================================================
// Generator — answers a question grounded in retrieved chunks. Swap providers
// (Gemini, OpenAI, etc.) by implementing this. Concrete implementations and the
// `createGenerator` factory live in `@rag/rag`; only the contract lives here.
// ============================================================================

declare const COMPOSED_SYSTEM_PROMPT: unique symbol;

/**
 * The generation system prompt, as composed by `composeSystemPrompt`
 * (`@rag/rag`): persona, the fixed safety floor, native guidance, and — for a
 * consumer with a custom prompt — the consumer block and the closing
 * precedence line.
 *
 * Branded so a raw string cannot be passed where a composed prompt is
 * required: the only way to obtain one is the composer, so every answer path
 * carries the safety floor by construction. The brand is type-level only.
 */
export interface ComposedSystemPrompt {
  readonly text: string;
  /** True when a consumer prompt contributed (combine or replace mode). */
  readonly custom: boolean;
  /** SHA-256 (hex) of `text`, recorded in the audit log. */
  readonly sha256: string;
  /**
   * Sources with a `<knowledge_base_instructions source="…">` block, in block
   * order. Non-empty means the user prompt must tag each `<document>` with
   * its `source=`, or the model cannot tell which block governs which
   * passage. Empty for the native prompt and consumer-only prompts.
   */
  readonly knowledgeBaseSourceIds: readonly string[];
  readonly [COMPOSED_SYSTEM_PROMPT]: true;
}

export interface Generator {
  /**
   * Pre-generation screening. Returns the subset of `context` that may be sent
   * to the model (e.g. chunks carrying sensitive data removed), or throws when the request
   * must not proceed. Required: a generator without it would silently lose
   * per-chunk screening. Callers must use the returned context for BOTH
   * generation and citations, so `[N]` indices stay aligned.
   */
  screen(
    question: string,
    context: RetrievalResult[],
  ): Promise<RetrievalResult[]>;
  /**
   * Optional bare completion (prompt in, text out, no QA system prompt) under
   * the generator's own egress and sensitive-data policy. Used for auxiliary calls such
   * as follow-up question condensation. It never receives the composed
   * system prompt: consumer customization applies to answers only.
   */
  complete?(prompt: string): Promise<string>;
  /**
   * `systemPrompt` is REQUIRED — there is no default, so no call site can
   * silently fall back to a prompt other than the one resolved for the
   * request. When `systemPrompt.custom`, the sensitive-data pre-flight scans
   * it along with the user prompt.
   */
  answer(
    question: string,
    context: RetrievalResult[],
    systemPrompt: ComposedSystemPrompt,
  ): Promise<GenerationResult>;
  /**
   * Streaming counterpart of `answer`. Yields answer text incrementally as the
   * model produces it. Neither method returns citations: the caller builds
   * them once, from `context` (`verifyCitations` in `@rag/services`).
   */
  answerStream(
    question: string,
    context: RetrievalResult[],
    systemPrompt: ComposedSystemPrompt,
  ): AsyncIterable<string>;
}

/** Result of scanning a document's text for client-identifying context that
 * pattern redaction cannot see (a name in prose, not a formatted SSN/EIN). */
export interface ContentScanResult {
  /** True when the scanner found content implying a specific client relationship. */
  flagged: boolean;
  /** Human-readable findings for the audit log — a category/description only, never a raw identifying value lifted verbatim into logs. */
  findings: string[];
}

/** On-process or self-hosted semantic content scanner for ingestion-time
 * Layer 1.5. Deliberately separate from `Generator`: that interface's sensitive-data
 * screen/egress policy governs question-answering, not ingestion-time
 * content safety, and conflating the two would make a change to one
 * silently affect the other. */
export interface ContentScanner {
  readonly name: string;
  scan(text: string): Promise<ContentScanResult>;
}

/**
 * One cited source document. Built by `buildCitations` (`@rag/rag`); the answer
 * path builds them once, in `verifyCitations` (`@rag/services`), from the
 * context the generator was given.
 */
export interface Citation {
  index: number; // matches [N] in the answer
  documentId: string;
  title: string;
  url?: string;
  /** True when the original file can be downloaded (GET /documents/:id/download). */
  downloadable: boolean;
  /** The document's best-ranked retrieved chunk. */
  chunkId: string;
  /** Every retrieved chunk from this document, in reading order. */
  chunkIds: string[];
  score: number;
  /** Source document's last-modified date (YYYY-MM-DD), when known. */
  modifiedAt?: string;
  /**
   * The source document's sensitivity-label NAME, for display on staff
   * surfaces. OMITTED, never defaulted, when the document carries no label.
   * Only labels the current policy allows can be served, so this is a label,
   * not a new disclosure surface.
   */
  sensitivityLabel?: string;
}

export interface GenerationResult {
  answer: string;
}

// ============================================================================
// Reranker — re-orders a candidate pool by true query relevance. Swap providers
// by implementing this (hosted cross-encoder, LLM-based, etc.).
// ============================================================================

export interface Reranker {
  readonly name: string;

  /**
   * Re-order `candidates` by relevance to `query` and return the top `topK`.
   * Implementations MUST return a NEW array (no mutation of the input) and MUST
   * NOT add or fabricate results — only re-order and truncate the candidates
   * they were given. Throwing is acceptable; callers degrade to the pre-rerank
   * (RRF) order so a reranker outage never fails a query.
   */
  rerank(
    query: string,
    candidates: RetrievalResult[],
    topK: number,
  ): Promise<RetrievalResult[]>;
}

// ============================================================================
// Parser — converts raw bytes into a normalized markdown representation
// ============================================================================

export interface Parser {
  /**
   * Convert a binary document into clean markdown plus structured metadata.
   * @param input.content     Raw file bytes
   * @param input.mimeType    MIME type hint (parser may sniff/override)
   * @param input.filename    Filename hint for extension-based fallback detection
   */
  parse(input: {
    content: Buffer;
    mimeType: string;
    filename: string;
  }): Promise<ParsedDocument>;
}

// ============================================================================
// Chunker — slices a parsed document into embedding-ready chunks
// ============================================================================

export interface Chunker {
  /**
   * Split a parsed document. Chunkers MUST be deterministic — same input
   * yields the same chunks (including same hashes) so re-ingestion is idempotent.
   */
  chunk(document: ParsedDocument): Promise<Chunk[]>;
}

// ============================================================================
// Connector — pulls SourceDocuments from an external system
// ============================================================================

export interface ConnectorListOptions {
  /**
   * Opaque cursor returned by a previous call. When supplied, the connector
   * returns only changes since that cursor (delta sync).
   */
  cursor?: string | null;
  /**
   * Document budget for this call (rate-limit safety). A connector stops
   * fetching further upstream pages once it is reached, but returns a fetched
   * page whole rather than truncating it: a truncated page's remainder would be
   * skipped, because the cursor has already moved past that page. One call can
   * therefore exceed it by up to one upstream page.
   */
  maxItems?: number;
}

export interface ConnectorListResult {
  /** Documents to ingest. Implementations may return small batches and a continuation cursor. */
  documents: SourceDocument[];
  /** New cursor to persist for next call. `null` means no more pages. */
  nextCursor: string | null;
  /** True when the source has nothing more to return at this point in time */
  done: boolean;
  /**
   * External IDs of documents the source reports as deleted/removed since the
   * last cursor (delta tombstones). The pipeline removes these documents (and
   * their chunks) so the corpus stays truthful. Optional: connectors that do
   * not surface deletions simply omit it.
   */
  deletions?: string[];
  /**
   * Count of items skipped this call because they exceeded the connector's
   * file-size cap. Surfaced for observability only (not an error). Optional.
   */
  skippedOversize?: number;
}

export interface Connector {
  readonly kind: string;
  /**
   * Validate credentials and configuration. Should be cheap (a single API call).
   * Throws if the connector cannot operate (bad token, missing scopes, etc).
   */
  validate(): Promise<void>;

  /**
   * Enumerate documents. With no cursor, this is a full sync. With a cursor,
   * it returns deltas. Implementations should use server-side delta APIs where
   * available (Microsoft Graph delta, Drive changes feed, Gmail history).
   */
  list(options?: ConnectorListOptions): Promise<ConnectorListResult>;

  /**
   * Fetch a single document by external ID. Used for retry/reprocess flows.
   */
  fetch(externalId: string): Promise<SourceDocument>;

  /**
   * Read one item's access list without downloading its content (D-39), for
   * the scheduled ACL refresh. Optional: only connectors that can read
   * permissions implement it. Must return `unreadable` on any failure, never
   * an empty `resolved` list it did not actually read.
   */
  readAcl?(externalId: string): Promise<AclReading>;
}

// ============================================================================
// ObjectStore — persists original document bytes (S3, Azure Blob, …) so cited
// documents can be downloaded later. Swap backends by implementing this.
// ============================================================================

/** The bytes + content metadata returned when fetching a stored object. */
export interface ObjectStoreGetResult {
  /** The object's bytes as a Node Readable stream (suitable for HTTP streaming). */
  body: Readable;
  /** The stored content type, if the backend recorded one. */
  contentType?: string;
  /** The object's size in bytes, if known. */
  contentLength?: number;
}

/** Options for {@link ObjectStore.createSignedReadUrl}. */
export interface SignedReadUrlOptions {
  /** Link lifetime in seconds; implementations may shorten it, never extend it. */
  expiresInSeconds: number;
  /** Filename the browser should save the download as (Content-Disposition). */
  downloadFilename?: string;
  /** Content type the download should be served with. */
  contentType?: string;
}

/** A time-limited, read-only link to one stored object. */
export interface SignedReadUrl {
  /** The signed URL. A bearer credential: never log it or write it to audit. */
  url: string;
  /** When the link stops working. */
  expiresAt: Date;
}

export interface ObjectStore {
  /**
   * Provider-neutral label for where originals are written (e.g.
   * `s3://bucket`), recorded alongside each document. A label, not an address:
   * it is written to the DB and never read back to locate an object.
   */
  readonly location: string;
  /**
   * Store bytes under a logical key. Implementations may transparently prefix
   * the key (e.g. a configured key prefix); callers pass and later read back
   * the SAME logical key. Overwriting an existing key is allowed (idempotent
   * re-ingest of changed content).
   */
  put(key: string, body: Buffer, contentType?: string): Promise<void>;
  /**
   * Fetch the object stored under the logical key. Throws
   * `ObjectNotFoundError` if absent and `ObjectStoreError` for any other
   * provider failure.
   */
  get(key: string): Promise<ObjectStoreGetResult>;
  /** Remove the object under the logical key. A missing key is not an error. */
  delete(key: string): Promise<void>;
  /**
   * Optional capability: mint a time-limited read-only URL for the object
   * under the logical key. Stores that cannot sign omit it.
   */
  createSignedReadUrl?(
    key: string,
    opts: SignedReadUrlOptions,
  ): Promise<SignedReadUrl>;
}

// ============================================================================
// AuditLogSink — ships audit_log rows off-host to an external log/SIEM
// collector (Datadog, Splunk, Papertrail, any generic HTTPS collector). Swap
// destinations by implementing this.
// ============================================================================

/**
 * The shape of an `audit_log` row a sink ships. Redeclared here (mirroring
 * `DocsGapDigestSourceGroup`'s precedent in @rag/db) rather than imported,
 * since @rag/core does not depend on @rag/db.
 */
export interface AuditLogRecord {
  id: string;
  principalKind: string;
  principalSources: string[] | null;
  /** Real AAD object id when authenticated via a per-user scope-assertion JWT. */
  principalSubject: string | null;
  questionHash: string;
  channel: string;
  model: string | null;
  sourceIds: string[];
  chunkIds: string[];
  docIds: string[];
  retrievedCount: number;
  endpoint: string;
  topScore: number | null;
  createdAt: Date;
}

export interface AuditLogSink {
  /**
   * Ship a batch of audit_log rows to the external destination.
   * Implementations MUST throw (never silently swallow) on failure so the
   * caller's watermark is not advanced past unshipped rows.
   */
  ship(rows: AuditLogRecord[]): Promise<void>;
}
