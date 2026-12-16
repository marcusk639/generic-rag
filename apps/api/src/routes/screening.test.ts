import { describe, expect, it } from "vitest";
import pino from "pino";
import type { Config } from "@rag/core";
import { buildServer } from "../server.js";
import type { CoreDeps } from "@rag/runtime";
import { parseSse } from "./ask-payload.test-harness.js";
import {
  ANSWER,
  CLIENT_NAME,
  CLIENT_QUERY,
  chunkIds,
  DEFAULT_TOP_K,
  MIN_DENSE_SIMILARITY,
  MIXED_CORPUS,
  P_CLEAN,
  P_CLIENT,
  P_SSN,
  P_US_TAX,
  questionRefusal,
  refusedRow,
  screeningDeps,
  searchQueryRefusal,
  SSN,
  SSN_QUERY,
  US_TAX_SETS,
  US_TAX_TEXT,
  type ScreeningSpec,
} from "../../../mcp/src/tools/screening.test-harness.js";

/**
 * Screening on POST /search, /ask and /ask/stream, through the real
 * `buildServer`, real `@rag/services`, the real content screen and the real
 * `OpenAIGenerator` (SDK stubbed). The fixture is shared with the MCP tools'
 * `screening.test.ts`.
 */

const TOKEN = "screening-token-aaaaaaaaaaaa";

async function server(spec: ScreeningSpec) {
  const fixture = screeningDeps(spec);
  const app = await buildServer({
    config: {
      api: { tokens: [TOKEN], principals: [] },
      auth: { provider: "static-token" },
      retrieval: {
        defaultTopK: DEFAULT_TOP_K,
        maxChunksPerDocument: 0,
        minDenseSimilarity: MIN_DENSE_SIMILARITY,
      },
    } as unknown as Config,
    logger: pino({ level: "silent" }),
    deps: fixture.deps as unknown as CoreDeps,
  });
  await app.ready();
  return { app, ...fixture };
}

/** One request against a fresh server; returns the response and what the fakes saw. */
async function call(
  spec: ScreeningSpec,
  url: "/search" | "/ask" | "/ask/stream",
  payload: Record<string, unknown>,
) {
  const { app, rows, sdkCalls, queries } = await server(spec);
  try {
    const res = await app.inject({
      method: "POST",
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      payload,
    });
    return { res, rows, sdkCalls, queries };
  } finally {
    await app.close();
  }
}

const errorBody = (message: string) => ({
  error: { code: "COMPLIANCE_VIOLATION", message },
});

const searchIds = (body: string) =>
  chunkIds(
    (JSON.parse(body) as { results: Array<{ chunk: { id: string } }> }).results,
  );

const QUERIES = [
  ["an SSN", SSN_QUERY, "ssn"],
  ["a protected name", CLIENT_QUERY, "protected-term"],
] as const;

describe("POST /search — query screening", () => {
  it.each(QUERIES)(
    "refuses a query carrying %s with 422 before retrieval",
    async (_label, query, category) => {
      const out = await call(
        { corpus: [P_CLEAN], generator: false },
        "/search",
        {
          query,
        },
      );
      expect(out.res.statusCode).toBe(422);
      expect(JSON.parse(out.res.body)).toEqual(
        errorBody(searchQueryRefusal(category)),
      );
      expect(out.queries).toEqual([]);
      expect(out.rows).toEqual([
        expect.objectContaining(refusedRow("search", "api")),
      ]);
    },
  );

  it("refuses a us-tax query under block on a search-only deployment", async () => {
    const out = await call(
      {
        corpus: [P_CLEAN],
        generator: false,
        sensitivePolicy: "block",
        sensitivePatternSets: US_TAX_SETS,
      },
      "/search",
      { query: US_TAX_TEXT },
    );
    expect(out.res.statusCode).toBe(422);
  });
});

describe("POST /search — result screening", () => {
  it("drops a passage carrying an SSN and one naming a client", async () => {
    const out = await call(
      { corpus: MIXED_CORPUS, generator: false },
      "/search",
      { query: "open a client record" },
    );
    expect(out.res.statusCode).toBe(200);
    expect(searchIds(out.res.body)).toEqual(["chunk-clean"]);
    expect(out.res.body).not.toContain(SSN);
    expect(out.res.body).not.toContain(CLIENT_NAME);
    expect(out.rows).toEqual([
      expect.objectContaining({
        endpoint: "search",
        outcome: "ok",
        chunkIds: ["chunk-clean"],
        screenedOutCount: 2,
      }),
    ]);
  });

  it("records every result it screened out, so an emptied search is not a docs gap", async () => {
    const out = await call(
      { corpus: [P_SSN, P_CLIENT], generator: false },
      "/search",
      { query: "open a client record" },
    );
    expect(out.res.statusCode).toBe(200);
    expect(searchIds(out.res.body)).toEqual([]);
    expect(out.rows).toEqual([
      expect.objectContaining({
        outcome: "ok",
        retrievedCount: 0,
        screenedOutCount: 2,
      }),
    ]);
  });

  it("returns a us-tax passage under warn with the us-tax pattern set", async () => {
    const out = await call(
      {
        corpus: [P_US_TAX, P_CLEAN],
        generator: false,
        sensitivePolicy: "warn",
        sensitivePatternSets: US_TAX_SETS,
      },
      "/search",
      { query: "penalty letters" },
    );
    expect(searchIds(out.res.body)).toEqual(["chunk-tax", "chunk-clean"]);
  });

  it("drops a us-tax passage under block with the us-tax pattern set", async () => {
    const out = await call(
      {
        corpus: [P_US_TAX, P_CLEAN],
        generator: false,
        sensitivePolicy: "block",
        sensitivePatternSets: US_TAX_SETS,
      },
      "/search",
      { query: "penalty letters" },
    );
    expect(searchIds(out.res.body)).toEqual(["chunk-clean"]);
  });
});

describe("POST /ask and /ask/stream — question screening", () => {
  it.each(QUERIES)(
    "/ask refuses a question carrying %s with 422 before retrieval",
    async (_label, question, category) => {
      const out = await call({ corpus: [P_CLEAN], generator: true }, "/ask", {
        question,
      });
      expect(out.res.statusCode).toBe(422);
      expect(JSON.parse(out.res.body)).toEqual(
        errorBody(questionRefusal(category)),
      );
      expect(out.queries).toEqual([]);
      expect(out.sdkCalls).toEqual([]);
      expect(out.rows).toEqual([
        expect.objectContaining(refusedRow("ask", "api")),
      ]);
    },
  );

  it.each(QUERIES)(
    "/ask/stream refuses a question carrying %s with an SSE error before retrieval",
    async (_label, question, category) => {
      const out = await call(
        { corpus: [P_CLEAN], generator: true },
        "/ask/stream",
        { question },
      );
      expect(out.res.statusCode).toBe(200);
      expect(parseSse(out.res.body)).toEqual([
        {
          event: "error",
          data: {
            code: "COMPLIANCE_VIOLATION",
            message: questionRefusal(category),
          },
        },
      ]);
      expect(out.queries).toEqual([]);
      expect(out.sdkCalls).toEqual([]);
      expect(out.rows).toEqual([
        expect.objectContaining(refusedRow("ask", "api")),
      ]);
    },
  );
});

describe("POST /ask and /ask/stream — passage screening", () => {
  const QUESTION = "how do I open a client record";

  /** What reached the model, and the single ok row, for either transport. */
  function expectAnsweredFromCleanOnly(out: Awaited<ReturnType<typeof call>>) {
    expect(out.sdkCalls).toHaveLength(1);
    expect(out.sdkCalls[0]!.prompt).toContain(P_CLEAN.text);
    expect(out.sdkCalls[0]!.prompt).not.toContain(SSN);
    expect(out.sdkCalls[0]!.prompt).not.toContain(CLIENT_NAME);
    expect(out.rows).toEqual([
      expect.objectContaining({
        endpoint: "ask",
        outcome: "ok",
        chunkIds: ["chunk-clean"],
        screenedOutCount: 2,
      }),
    ]);
  }

  const CITATION = {
    index: 1,
    documentId: "doc-clean",
    chunkId: "chunk-clean",
  };

  it("/ask drops an SSN passage and a protected-term passage before the model call", async () => {
    const out = await call({ corpus: MIXED_CORPUS, generator: true }, "/ask", {
      question: QUESTION,
    });
    expect(out.res.statusCode).toBe(200);
    expect(JSON.parse(out.res.body)).toMatchObject({
      answer: ANSWER,
      citations: [CITATION],
    });
    expect(out.sdkCalls[0]!.stream).toBe(false);
    expectAnsweredFromCleanOnly(out);
  });

  it("/ask/stream drops an SSN passage and a protected-term passage before the model call", async () => {
    const out = await call(
      { corpus: MIXED_CORPUS, generator: true },
      "/ask/stream",
      { question: QUESTION },
    );
    const events = parseSse(out.res.body);
    expect(events.filter((e) => e.event === "token")).toEqual([
      { event: "token", data: ANSWER },
    ]);
    expect(events.at(-1)).toMatchObject({
      event: "done",
      data: { citations: [CITATION] },
    });
    expect(out.sdkCalls[0]!.stream).toBe(true);
    expectAnsweredFromCleanOnly(out);
  });

  // The question passes; the real generator then drops every passage and
  // refuses. The row records the whole context as screened out.
  it.each(["/ask", "/ask/stream"] as const)(
    "%s refused because every passage was dropped records the full context length",
    async (url) => {
      const out = await call(
        { corpus: [P_SSN, P_CLIENT], generator: true },
        url,
        {
          question: QUESTION,
        },
      );
      expect(out.res.body).toContain("COMPLIANCE_VIOLATION");
      expect(out.queries).toEqual([QUESTION]);
      expect(out.sdkCalls).toEqual([]);
      expect(out.rows).toEqual([
        expect.objectContaining({
          endpoint: "ask",
          outcome: "error",
          errorCode: "COMPLIANCE_VIOLATION",
          retrievedCount: 0,
          screenedOutCount: 2,
        }),
      ]);
    },
  );
});
