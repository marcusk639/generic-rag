import type { EgressPolicy, Embedding, EmbeddingProvider } from "@rag/core";
import { EmbeddingError } from "@rag/core";
import { retryOnRateLimit, type RetryOptions } from "./retry.js";
import type { createThrottle } from "./throttle.js";

/** One vector from a provider response, with the input position it answers. */
export interface IndexedVector {
  index: number;
  vector: number[];
}

/**
 * The batch loop every hosted embedder runs: the egress check, slicing, pacing,
 * retry, and the response checks. Each provider supplies only `call`, which
 * sends one slice and maps the response to `IndexedVector`s.
 *
 * The checks are not optional. A response with the right count but shuffled
 * or repeated indexes would otherwise store every vector of that slice on the
 * wrong chunk, and nothing downstream can tell.
 *
 * `call` must throw only `EmbeddingError` for a bad response, worded so that
 * `retryOnRateLimit` does not classify it as retryable — it matches on message
 * text as well as status.
 */
export async function embedInBatches(args: {
  texts: readonly string[];
  batchSize: number;
  /** The base URL the client dials; asserted once, before any request. */
  host: string;
  egressPolicy: EgressPolicy;
  throttle: ReturnType<typeof createThrottle>;
  retry: RetryOptions;
  /** Provider name as it appears in error messages, e.g. "Azure OpenAI". */
  label: string;
  provider: Pick<EmbeddingProvider, "name" | "model" | "dimensions">;
  call: (slice: string[]) => Promise<IndexedVector[]>;
}): Promise<Embedding[]> {
  const { texts, batchSize, throttle, retry, label, provider, call } = args;
  if (texts.length === 0) return [];

  // Outside the try, so an EgressError reaches the caller as itself.
  args.egressPolicy.assertAllowed(args.host);

  try {
    const results: Embedding[] = [];
    for (let i = 0; i < texts.length; i += batchSize) {
      const slice = texts.slice(i, i + batchSize);
      const vectors = await throttle(() =>
        retryOnRateLimit(() => call(slice), retry),
      );
      results.push(...inInputOrder(vectors, slice.length, label, provider));
    }
    return results;
  } catch (err) {
    if (err instanceof EmbeddingError) throw err;
    throw new EmbeddingError(
      `${label} embedding failed: ${(err as Error).message}`,
      err,
    );
  }
}

/**
 * Check one slice's response and put it in input order. Messages name counts
 * only — never vector values, the host, or the key.
 */
function inInputOrder(
  vectors: IndexedVector[],
  expected: number,
  label: string,
  provider: Pick<EmbeddingProvider, "name" | "model" | "dimensions">,
): Embedding[] {
  if (vectors.length !== expected) {
    throw new EmbeddingError(
      `${label} returned ${vectors.length} embeddings for ${expected} inputs`,
    );
  }
  const ordered = new Array<Embedding | undefined>(expected);
  for (const { index, vector } of vectors) {
    if (vector.length !== provider.dimensions) {
      throw new EmbeddingError(
        `${label} returned a ${vector.length}-dimension vector, expected ${provider.dimensions}`,
      );
    }
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= expected ||
      ordered[index] !== undefined
    ) {
      throw new EmbeddingError(`${label} returned an invalid index`);
    }
    ordered[index] = {
      vector,
      provider: provider.name,
      model: provider.model,
      dimensions: provider.dimensions,
    };
  }
  // Every slot is filled: `expected` distinct in-range indexes were written.
  return ordered as Embedding[];
}
