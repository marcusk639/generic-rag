import { GoogleGenAI } from "@google/genai";
import type { Embedding, EmbeddingProvider } from "@rag/core";
import { EgressPolicy, EmbeddingError, egressSafeFetch } from "@rag/core";
import { embedInBatches } from "./batch.js";
import { createThrottle } from "./throttle.js";

/**
 * Gemini embedding provider.
 *
 * Default model: `gemini-embedding-001` — the current GA embedding model.
 * `text-embedding-004` was retired on the Gemini API and now 404s on
 * `embedContent`. `gemini-embedding-001` supports Matryoshka output dims via
 * `outputDimensionality`, so it still emits 768-d vectors to match the
 * `chunks.embedding` column (no index migration needed).
 *
 * Docs: https://ai.google.dev/gemini-api/docs/embeddings
 */
/**
 * The host this provider dials, pinned. See the matching constant in
 * `openai.ts` for why the client and the egress assertion must read the same
 * value rather than each deciding for itself.
 */
const GEMINI_EMBEDDINGS_BASE_URL = "https://generativelanguage.googleapis.com";

export class GeminiEmbeddingProvider implements EmbeddingProvider {
  readonly name = "gemini";
  readonly model: string;
  readonly dimensions: number;
  private client: GoogleGenAI;
  private readonly maxRetries: number;
  private readonly _egressPolicy: EgressPolicy;
  private readonly _throttle: <T>(fn: () => Promise<T>) => Promise<T>;

  constructor(opts: {
    apiKey: string;
    model?: string;
    dimensions?: number;
    maxRetries?: number;
    egressPolicy?: EgressPolicy;
    /** Pace embedding requests to at most N per minute. 0/undefined = unpaced. */
    requestsPerMinute?: number;
    /** Transport override (tests). Always wrapped so redirects are refused. */
    fetch?: typeof fetch;
  }) {
    if (!opts.apiKey) {
      throw new EmbeddingError("Gemini API key is required");
    }
    this.client = new GoogleGenAI({
      apiKey: opts.apiKey,
      // Passed explicitly, never omitted: the SDK falls back to
      // `GOOGLE_GEMINI_BASE_URL` when this key is absent, which would let an
      // environment variable redirect the client away from the host asserted
      // against the allow-list below.
      httpOptions: {
        baseUrl: GEMINI_EMBEDDINGS_BASE_URL,
        // The allow-list only ever sees the first hop; refuse to follow a 3xx
        // that would carry the batch somewhere it never validated. Wrapped
        // even when a fetch is injected. A custom fetch also drops the SDK's
        // no-timeout dispatcher, so undici's default timeouts apply — the
        // same as the OpenAI and Azure clients, which already go through
        // egressSafeFetch.
        fetch: egressSafeFetch(opts.fetch ?? globalThis.fetch),
      },
    });
    this.model = opts.model ?? "gemini-embedding-001";
    this.dimensions = opts.dimensions ?? 768;
    this.maxRetries = opts.maxRetries ?? 5;
    this._egressPolicy = opts.egressPolicy ?? EgressPolicy.fromEnv();
    this._throttle = createThrottle({
      ...(opts.requestsPerMinute !== undefined
        ? { requestsPerMinute: opts.requestsPerMinute }
        : {}),
    });
  }

  async embed(text: string): Promise<Embedding> {
    const [vec] = await this.embedBatch([text]);
    if (!vec) throw new EmbeddingError("Gemini returned no embedding");
    return vec;
  }

  /**
   * Embed a search QUERY. Gemini retrieval embeddings are asymmetric: the query
   * side must use `RETRIEVAL_QUERY` while the corpus side uses
   * `RETRIEVAL_DOCUMENT`. Embedding a query with the document task type silently
   * degrades retrieval, so the retriever calls this — not `embed`.
   */
  async embedQuery(text: string): Promise<Embedding> {
    const [vec] = await this.embedWithTaskType([text], "RETRIEVAL_QUERY");
    if (!vec) throw new EmbeddingError("Gemini returned no embedding");
    return vec;
  }

  async embedBatch(texts: string[]): Promise<Embedding[]> {
    // Corpus/document side of the asymmetric retrieval-embedding pair.
    return this.embedWithTaskType(texts, "RETRIEVAL_DOCUMENT");
  }

  private async embedWithTaskType(
    texts: string[],
    taskType: "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY",
  ): Promise<Embedding[]> {
    const embeddings = await embedInBatches({
      texts,
      batchSize: 100, // Gemini's batch endpoint accepts up to 100 inputs per call.
      host: GEMINI_EMBEDDINGS_BASE_URL,
      egressPolicy: this._egressPolicy,
      throttle: this._throttle,
      retry: { maxRetries: this.maxRetries },
      label: "Gemini",
      provider: this,
      call: async (slice) => {
        const response = await this.client.models.embedContent({
          model: this.model,
          contents: slice,
          config: {
            outputDimensionality: this.dimensions,
            taskType,
          },
        });
        // Gemini's response carries no index: embeddings come back in input
        // order, so the position is the index.
        return (response.embeddings ?? []).map((e, index) => ({
          index,
          vector: e.values ?? [],
        }));
      },
    });
    return embeddings.map((e) => ({ ...e, vector: l2Normalize(e.vector) }));
  }
}

/**
 * Gemini only returns unit-length vectors at its native 3072 dimensions; the
 * truncated (Matryoshka) 768-d vectors stored here are not normalized. Ranking
 * was correct only because the HNSW index uses cosine distance, which divides
 * the magnitude out — a later switch to inner product "for speed" would have
 * silently broken it. Normalizing here makes every operator class agree.
 * Cosine distances are unchanged, so existing stored vectors need no re-embed.
 */
function l2Normalize(values: number[]): number[] {
  const norm = Math.sqrt(values.reduce((sum, x) => sum + x * x, 0));
  if (values.length > 0 && norm === 0) {
    throw new EmbeddingError("Gemini returned an all-zero embedding");
  }
  return norm === 0 ? values : values.map((x) => x / norm);
}
