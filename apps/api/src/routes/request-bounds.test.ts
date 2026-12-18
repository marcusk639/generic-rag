import { describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { Config, RetrievalQuery, RetrievalResult } from "@rag/core";
import { MAX_FILTER_KEYS, MAX_SOURCE_IDS } from "@rag/core";
import { buildServer } from "../server.js";
import type { CoreDeps } from "@rag/runtime";

/**
 * Pins the request-size bounds (GHSA-mrhx-c7xc-m3w5 mitigation) at the routes
 * that use them: reverting a route to an unbounded schema must fail here, and
 * an oversized request must be rejected before retrieval runs.
 */
const TOKEN = "test-token-bounds";
const UUID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

const config = {
  api: { tokens: [TOKEN], principals: [] },
  auth: { provider: "static-token" },
  retrieval: { defaultTopK: 8, maxChunksPerDocument: 0 },
} as unknown as Config;

function harness() {
  const queries: string[] = [];
  const retriever = {
    search: async (q: RetrievalQuery): Promise<RetrievalResult[]> => {
      queries.push(q.query);
      return [];
    },
  };
  const generator = {
    complete: vi.fn(async () => "rewrite"),
    answer: async () => ({ answer: "ok", citations: [] }),
    answerStream: async function* () {
      yield "ok";
    },
  };
  const deps = {
    db: {} as CoreDeps["db"],
    queue: {} as CoreDeps["queue"],
    retriever: retriever as unknown as CoreDeps["retriever"],
    embedder: { name: "p", model: "m" } as CoreDeps["embedder"],
    generator: generator as unknown as CoreDeps["generator"],
    objectStore: null,
    logger: pino({ level: "silent" }),
    close: async () => {},
  } as CoreDeps;
  return { deps, queries };
}

async function post(deps: CoreDeps, url: string, payload: unknown) {
  const app = await buildServer({
    config,
    logger: pino({ level: "silent" }),
    deps,
  });
  await app.ready();
  const res = await app.inject({
    method: "POST",
    url,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${TOKEN}`,
    },
    payload,
  });
  await app.close();
  return res;
}

// Distinct ids: duplicates dedupe to one source, and a single-source ask reads
// source_prompts, which this harness's empty db does not support.
const ids = (n: number) =>
  Array.from(
    { length: n },
    (_, i) => `${UUID.slice(0, 24)}${String(i).padStart(12, "0")}`,
  );
const filterWithKeys = (n: number) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, "v"]));

describe.each(["/search", "/ask"])("POST %s request bounds", (url) => {
  const body = (extra: Record<string, unknown>) =>
    url === "/search" ? { query: "q", ...extra } : { question: "q", ...extra };

  it(`rejects ${MAX_SOURCE_IDS + 1} sourceIds with 400 before retrieval`, async () => {
    const h = harness();
    const res = await post(
      h.deps,
      url,
      body({ sourceIds: ids(MAX_SOURCE_IDS + 1) }),
    );
    expect(res.statusCode).toBe(400);
    expect(h.queries).toEqual([]);
  });

  it(`accepts exactly ${MAX_SOURCE_IDS} sourceIds`, async () => {
    const h = harness();
    const res = await post(
      h.deps,
      url,
      body({ sourceIds: ids(MAX_SOURCE_IDS) }),
    );
    expect(res.statusCode).toBe(200);
  });

  it(`rejects a filter with ${MAX_FILTER_KEYS + 1} keys with 400 before retrieval`, async () => {
    const h = harness();
    const res = await post(
      h.deps,
      url,
      body({ filter: filterWithKeys(MAX_FILTER_KEYS + 1) }),
    );
    expect(res.statusCode).toBe(400);
    expect(h.queries).toEqual([]);
  });
});
