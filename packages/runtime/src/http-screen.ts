import type { Logger } from "pino";
import { z } from "zod";
import {
  assertScreenEndpoint,
  EgressError,
  EgressPolicy,
  egressSafeFetch,
  type ContentScreen,
  type ContentScreenCategory,
  type ContentScreenHit,
} from "@rag/core";
import { createTextScreen } from "@rag/term-screen";

/**
 * The `http` content-screen provider: protected-term screening by an external
 * service (contract v1), identifier detection locally and always.
 *
 *   POST {SCREEN_URL}/v1/screen  {"texts": string[]}
 *     -> 200 {"results": [{"hits": [{"category": string, "locator": "chars:<s>-<e>"}]}]}
 *        one result per input text, same order; never the matched text.
 *   GET  {SCREEN_URL}/v1/health -> {"ok": true, "namesEnabled": boolean}
 *
 * The texts are document content, so SCREEN_URL's host must be in
 * EGRESS_ALLOWED_HOSTS like every other text-carrying provider: checked at
 * construction (boot fails before any request) and again before each request.
 *
 * Fails CLOSED: a timeout, a network error, a redirect, a non-2xx status, a
 * malformed body or a result count that does not match the batch turns every
 * text of that batch into a `screen-failed` hit. Callers withhold on any hit,
 * and ingest report mode never relaxes `screen-failed`. Logs carry the
 * failure kind and counts, never text.
 */

export interface HttpScreenOptions {
  url: string;
  token?: string;
  timeoutMs: number;
  /** Texts per request. Default 32. */
  batchSize?: number;
  /** Egress allow-list. Defaults to EGRESS_ALLOWED_HOSTS (deny-all when unset). */
  egressPolicy?: EgressPolicy;
}

export interface HttpContentScreen extends ContentScreen {
  screenMany(texts: readonly string[]): Promise<ContentScreenHit[][]>;
  /** GET /v1/health. Throws unless the service answers `ok: true`. */
  health(): Promise<{ namesEnabled: boolean }>;
}

const DEFAULT_BATCH_SIZE = 32;
const MAX_HITS_PER_TEXT = 50;
const FAILED: ContentScreenHit = {
  category: "screen-failed",
  locator: "provider:http",
};
const KNOWN = new Set<string>([
  "ssn",
  "ein",
  "itin",
  "bank",
  "protected-term",
  "image-unreadable",
  "screen-failed",
]);

const screenResponse = z.object({
  results: z.array(
    z.object({
      hits: z.array(
        z.object({
          category: z.string().min(1),
          // Position only. Anything else could be the matched text itself.
          locator: z.string().regex(/^chars:\d+-\d+$/),
        }),
      ),
    }),
  ),
});

const healthResponse = z.object({
  ok: z.literal(true),
  namesEnabled: z.boolean(),
});

/** A failure kind for logs: never a message, which could quote a body. */
class ScreenCallError extends Error {
  constructor(readonly kind: string) {
    super(kind);
  }
}

function endpoint(base: URL, path: string): string {
  const u = new URL(base.href);
  u.pathname = `${u.pathname.replace(/\/+$/, "")}${path}`;
  return u.href;
}

function failureKind(err: unknown): string {
  if (err instanceof ScreenCallError) return err.kind;
  if (err instanceof EgressError) return "egress blocked";
  if (err instanceof Error && err.name === "TimeoutError") return "timeout";
  return "network";
}

/** A remote category the contract does not define is still a hit. */
const toCategory = (c: string): ContentScreenCategory =>
  (KNOWN.has(c) ? c : "protected-term") as ContentScreenCategory;

export function createHttpScreen(
  opts: HttpScreenOptions,
  logger: Logger,
): HttpContentScreen {
  const base = assertScreenEndpoint(opts.url, opts.token);
  const egressPolicy = opts.egressPolicy ?? EgressPolicy.fromEnv();
  // Throws EgressError: a host outside the allow-list never boots.
  egressPolicy.assertAllowed(base.href);
  const fetchImpl = egressSafeFetch();
  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BATCH_SIZE);
  const identifiers = createTextScreen({});
  let namesEnabled = true;

  async function call(path: string, body?: unknown): Promise<unknown> {
    const url = endpoint(base, path);
    egressPolicy.assertAllowed(url);
    const res = await fetchImpl(url, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // egressSafeFetch refuses redirects: one could carry the token or the
      // text to a host the allow-list never saw.
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    if (!res.ok) throw new ScreenCallError(`status ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new ScreenCallError("malformed body");
    }
  }

  async function screenBatch(
    batch: readonly string[],
  ): Promise<ContentScreenHit[][]> {
    try {
      const parsed = screenResponse.safeParse(
        await call("/v1/screen", { texts: batch }),
      );
      if (!parsed.success) throw new ScreenCallError("malformed body");
      if (parsed.data.results.length !== batch.length) {
        throw new ScreenCallError("result count mismatch");
      }
      return parsed.data.results.map((r) =>
        r.hits.slice(0, MAX_HITS_PER_TEXT).map((h) => ({
          category: toCategory(h.category),
          locator: h.locator,
        })),
      );
    } catch (err) {
      logger.warn(
        {
          kind: failureKind(err),
          texts: batch.length,
          marker: "content_screen.http_failed",
        },
        "screening service gave no verdict; treating the batch as a hit",
      );
      return batch.map(() => [FAILED]);
    }
  }

  async function screenMany(
    texts: readonly string[],
  ): Promise<ContentScreenHit[][]> {
    const remote: ContentScreenHit[][] = [];
    // Sequential: a large ingest batch should not open many connections.
    for (let i = 0; i < texts.length; i += batchSize) {
      remote.push(...(await screenBatch(texts.slice(i, i + batchSize))));
    }
    return texts.map((t, i) => [...identifiers.screen(t), ...remote[i]!]);
  }

  return {
    get namesEnabled() {
      return namesEnabled;
    },
    screen: async (text) => (await screenMany([text]))[0]!,
    screenMany,
    async health() {
      let body: unknown;
      try {
        body = await call("/v1/health");
      } catch (err) {
        throw new Error(
          `screening service health check failed (${failureKind(err)})`,
        );
      }
      const parsed = healthResponse.safeParse(body);
      if (!parsed.success) {
        throw new Error(
          "screening service health check failed (not {ok: true, namesEnabled})",
        );
      }
      namesEnabled = parsed.data.namesEnabled;
      return { namesEnabled };
    },
  };
}
