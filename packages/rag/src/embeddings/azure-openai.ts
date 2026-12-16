import { AzureOpenAI } from "openai";
import type { Embedding, EmbeddingProvider } from "@rag/core";
import { EgressPolicy, EmbeddingError, egressSafeFetch } from "@rag/core";
import { embedInBatches } from "./batch.js";
import { createThrottle } from "./throttle.js";

/**
 * Azure OpenAI embedding provider. The host is the operator's own Azure resource,
 * pinned once from `endpoint`; the SDK client and the egress assertion both
 * read that one string, so they cannot disagree.
 *
 * Error messages name options and counts only — never the endpoint, key, or
 * vector contents.
 */
const BATCH_SIZE = 2048; // Azure OpenAI embeddings input-array limit

/**
 * How requests authenticate: a static `api-key` header, or an Entra bearer
 * token. `getToken` is called for every request, so it must cache and refresh
 * on its own (`@azure/identity`'s `getBearerTokenProvider` does).
 */
export type AzureOpenAIAuth =
  | { kind: "api-key"; apiKey: string }
  | { kind: "token"; getToken: () => Promise<string> };

export interface AzureOpenAIEmbeddingOptions {
  auth: AzureOpenAIAuth;
  endpoint: string;
  deployment: string;
  apiVersion: string;
  model: string;
  dimensions: number;
  /**
   * When set (strict, from the approval record), a response whose
   * `model` differs from it exactly is rejected.
   */
  expectedResponseModel?: string;
  /**
   * Without `expectedResponseModel`: receives one warning per provider when a
   * response's `model` is not `model` (or `model` plus a version suffix, see
   * {@link responseModelMatches}). The message names neither model.
   */
  warn?: (message: string) => void;
  maxRetries?: number;
  /** Pace embedding requests to at most N per minute. 0/undefined = unpaced. */
  requestsPerMinute?: number;
  egressPolicy?: EgressPolicy;
  fetch?: typeof fetch;
}

/**
 * The warning a differing response model earns outside strict mode. Names
 * neither model: both come from operator config or the vendor, and a log line
 * is not the place to compare them.
 */
export const RESPONSE_MODEL_MISMATCH_WARNING =
  "Azure OpenAI response model differs from the configured model; " +
  "chunks may be labelled with the wrong model";

/**
 * Whether a response's `model` is the configured one. Exact match, or the
 * configured name followed by one `-<version>` suffix of digits and dots that
 * starts and ends with a digit (`text-embedding-3-large-2`, `...-1.0`).
 * Deliberately narrow: `-preview`, a bare `-`, a date (`-2024-05-13`) or a
 * case change all count as different, so the rule cannot excuse a sibling
 * model such as `text-embedding-3-small`.
 */
export function responseModelMatches(
  expected: string,
  actual: string,
): boolean {
  if (actual === expected) return true;
  if (!actual.startsWith(`${expected}-`)) return false;
  return /^\d+(?:\.\d+)*$/.test(actual.slice(expected.length + 1));
}

export class AzureOpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly name = "azure-openai";
  readonly model: string;
  readonly dimensions: number;
  private readonly client: AzureOpenAI;
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly expectedResponseModel: string | undefined;
  private readonly warn: ((message: string) => void) | undefined;
  private warnedModelMismatch = false;
  private readonly _egressPolicy: EgressPolicy;
  private readonly _throttle: <T>(fn: () => Promise<T>) => Promise<T>;

  constructor(opts: AzureOpenAIEmbeddingOptions) {
    if (opts.auth.kind === "api-key" && !opts.auth.apiKey) {
      throw new EmbeddingError("Azure OpenAI apiKey is required");
    }
    for (const key of ["endpoint", "deployment", "apiVersion"] as const) {
      if (!opts[key]) {
        throw new EmbeddingError(`Azure OpenAI ${key} is required`);
      }
    }
    let httpsEndpoint = false;
    try {
      httpsEndpoint = new URL(opts.endpoint).protocol === "https:";
    } catch {
      httpsEndpoint = false;
    }
    if (!httpsEndpoint) {
      throw new EmbeddingError("Azure OpenAI endpoint must be an https URL");
    }
    this.baseUrl = `${opts.endpoint.replace(/\/+$/, "")}/openai`;
    // `baseURL` is passed instead of `endpoint` on purpose: the SDK reads
    // OPENAI_BASE_URL when `baseURL` is absent, and that variable would then
    // override the endpoint (or throw "mutually exclusive"). With `baseURL`
    // explicit, none of AZURE_OPENAI_ENDPOINT / OPENAI_BASE_URL is consulted.
    // apiKey and apiVersion are explicit for the same reason. In token mode
    // apiKey is "" rather than absent: an absent apiKey makes the SDK read
    // AZURE_OPENAI_API_KEY, and a set one beside azureADTokenProvider throws
    // (the SDK forbids both).
    this.client = new AzureOpenAI({
      baseURL: this.baseUrl,
      ...(opts.auth.kind === "api-key"
        ? { apiKey: opts.auth.apiKey }
        : {
            apiKey: "",
            azureADTokenProvider: withoutErrorText(opts.auth.getToken),
          }),
      apiVersion: opts.apiVersion,
      deployment: opts.deployment,
      // Retries happen only via retryOnRateLimit; SDK retries would multiply.
      maxRetries: 0,
      // Explicit so the SDK never reads OPENAI_LOG (debug logs request
      // details) or OPENAI_ORG_ID / OPENAI_PROJECT_ID (extra headers).
      logLevel: "warn",
      organization: null,
      project: null,
      // Always wrapped, even when a fetch is injected, so redirects are refused.
      fetch: egressSafeFetch(
        opts.fetch ?? globalThis.fetch,
      ) as unknown as AzureOpenAI["fetch"],
    });
    this.model = opts.model;
    this.dimensions = opts.dimensions;
    this.expectedResponseModel = opts.expectedResponseModel;
    this.warn = opts.warn;
    this.maxRetries = opts.maxRetries ?? 5;
    this._egressPolicy = opts.egressPolicy ?? EgressPolicy.fromEnv();
    this._throttle = createThrottle({
      ...(opts.requestsPerMinute !== undefined
        ? { requestsPerMinute: opts.requestsPerMinute }
        : {}),
    });
  }

  async embed(text: string): Promise<Embedding> {
    const [e] = await this.embedBatch([text]);
    if (!e) throw new EmbeddingError("Azure OpenAI returned no embedding");
    return e;
  }

  embedQuery(text: string): Promise<Embedding> {
    return this.embed(text);
  }

  async embedBatch(texts: string[]): Promise<Embedding[]> {
    return embedInBatches({
      texts,
      batchSize: BATCH_SIZE,
      host: this.baseUrl,
      egressPolicy: this._egressPolicy,
      throttle: this._throttle,
      retry: { maxRetries: this.maxRetries },
      label: "Azure OpenAI",
      provider: this,
      call: async (slice) => {
        const resp = await this.client.embeddings.create({
          model: this.model,
          input: slice,
          dimensions: this.dimensions,
          encoding_format: "float",
        });
        this.checkResponseModel(resp.model);
        return resp.data.map((item) => ({
          index: item.index,
          vector: item.embedding,
        }));
      },
    });
  }

  /**
   * Strict (an approval record pins the model): exact match or throw.
   * Otherwise warn once per instance, so a wrong label on stored chunks is
   * visible without stopping ingestion.
   */
  private checkResponseModel(actual: string): void {
    if (this.expectedResponseModel !== undefined) {
      if (actual !== this.expectedResponseModel) {
        throw new EmbeddingError(
          "Azure OpenAI response model did not match the expected model",
        );
      }
      return;
    }
    if (this.warnedModelMismatch) return;
    if (responseModelMatches(this.model, actual)) return;
    this.warnedModelMismatch = true;
    this.warn?.(RESPONSE_MODEL_MISMATCH_WARNING);
  }
}

/**
 * The token source, with its failures reworded. The SDK folds the source's
 * error text into its own message, and an identity endpoint's error can carry
 * the client id, tenant or endpoint URL. No `cause` either: pino's err
 * serializer folds causes into the logged `message` (messageWithCauses).
 */
function withoutErrorText(
  getToken: () => Promise<string>,
): () => Promise<string> {
  return async () => {
    try {
      return await getToken();
    } catch {
      throw new EmbeddingError("Azure managed-identity token request failed");
    }
  };
}
