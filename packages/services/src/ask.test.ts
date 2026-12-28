import { NATIVE_SYSTEM_PROMPT } from "@rag/rag";
import { describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE, type RetrievalResult } from "@rag/core";
import { askQuestion, askQuestionStream } from "./ask.js";
import { GenerationNotConfiguredError } from "./errors.js";
import {
  ADMIN_CALLER,
  retrievalResult,
  makeDeps,
  DEFAULT_TOP_K,
} from "./ask.test-harness.js";

// A single-source ask reads source_prompts; the harness db is not a real one.
vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  getActiveSourcePrompt: vi.fn().mockResolvedValue(null),
  getActiveSourcePrompts: vi.fn().mockResolvedValue(new Map()),
}));

describe("askQuestion", () => {
  it("throws GenerationNotConfiguredError and never touches the retriever when no generator", async () => {
    const search = vi.fn();
    const deps = makeDeps({ generator: null, search });

    await expect(
      askQuestion(
        deps,
        { question: "q" },
        DEFAULT_TOP_K,
        ADMIN_SCOPE,
        null,
        ADMIN_CALLER,
      ),
    ).rejects.toBeInstanceOf(GenerationNotConfiguredError);
    expect(search).not.toHaveBeenCalled();
  });

  it("short-circuits to the fixed EMPTY_ANSWER without invoking the generator on empty retrieval", async () => {
    const search = vi.fn().mockResolvedValue([]);
    const answer = vi.fn();
    const deps = makeDeps({
      generator: { answer } as unknown as ServiceDeps["generator"],
      search,
    });

    const result = await askQuestion(
      deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
    );

    expect(result.answer).toMatch(/do not contain enough information/i);
    expect(result.citations).toEqual([]);
    expect(result.retrieved).toEqual([]);
    expect(answer).not.toHaveBeenCalled();
  });

  it("threads the generator output through and falls back to defaultTopK", async () => {
    const retrieved = [retrievalResult("1")];
    const search = vi.fn().mockResolvedValue(retrieved);
    const citations = [
      {
        index: 1,
        documentId: "doc-1",
        title: "Doc doc-1",
        chunkId: "chunk-1",
        score: 1,
      },
    ];
    // Answer text must actually reference [1] — citations are now filtered to
    // only the indices the answer cites (see filterCitationsToAnswer).
    const answer = vi
      .fn()
      .mockResolvedValue({ answer: "grounded [1]", citations });
    const deps = makeDeps({
      generator: { answer } as unknown as ServiceDeps["generator"],
      search,
    });

    const result = await askQuestion(
      deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
    );

    // topK omitted → falls back to defaultTopK at the retriever; scope is the
    // mandatory second argument. The retriever is over-fetched (×3) so
    // duplicate collapse and the per-document cap can backfill to topK.
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({ query: "q", topK: DEFAULT_TOP_K * 3 }),
      ADMIN_SCOPE,
    );
    expect(answer).toHaveBeenCalledWith("q", retrieved, NATIVE_SYSTEM_PROMPT);
    expect(result).toEqual({
      answer: "grounded [1]",
      // Citations are built by the service from `retrieved` (not threaded from
      // the generator) so /ask and /ask/stream cannot drift apart.
      citations: [expect.objectContaining(citations[0])],
      retrieved,
      reviewStatus: "draft_requires_practitioner_review",
      disclaimer: expect.any(String),
      answerId: expect.any(String),
      citationWarnings: [],
    });
  });

  it("drops citations the answer text doesn't actually reference via [N]", async () => {
    const retrieved = [retrievalResult("1"), retrievalResult("2")];
    const search = vi.fn().mockResolvedValue(retrieved);
    const citations = [
      {
        index: 1,
        documentId: "doc-1",
        title: "Doc doc-1",
        chunkId: "chunk-1",
        score: 1,
      },
      {
        index: 2,
        documentId: "doc-2",
        title: "Doc doc-2",
        chunkId: "chunk-2",
        score: 0.9,
      },
    ];
    // Only cites [1] — [2] was retrieved but never referenced in the answer.
    const answer = vi
      .fn()
      .mockResolvedValue({ answer: "grounded, per [1]", citations });
    const deps = makeDeps({
      generator: { answer } as unknown as ServiceDeps["generator"],
      search,
    });

    const result = await askQuestion(
      deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
    );

    expect(result.citations).toEqual([expect.objectContaining(citations[0])]);
  });

  it("ignores citations a generator returns that do not match what was retrieved", async () => {
    const retrieved = [retrievalResult("1")];
    const search = vi.fn().mockResolvedValue(retrieved);
    const answer = vi.fn().mockResolvedValue({
      answer: "grounded [1]",
      citations: [
        {
          index: 1,
          documentId: "not-retrieved",
          title: "X",
          chunkId: "x",
          score: 1,
        },
      ],
    });
    const deps = makeDeps({
      generator: { answer } as unknown as ServiceDeps["generator"],
      search,
    });

    const result = await askQuestion(
      deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
    );

    expect(result.citations.map((c) => c.documentId)).toEqual(["doc-1"]);
    expect(result.citations[0]?.chunkIds).toEqual(["chunk-1"]);
  });

  it("uses an explicit topK over the default and forwards sourceIds/filter", async () => {
    const search = vi.fn().mockResolvedValue([retrievalResult("1")]);
    const answer = vi.fn().mockResolvedValue({ answer: "a", citations: [] });
    const deps = makeDeps({
      generator: { answer } as unknown as ServiceDeps["generator"],
      search,
    });

    await askQuestion(
      deps,
      { question: "q", topK: 3, sourceIds: ["s1"], filter: { tag: ["x"] } },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
    );

    expect(search).toHaveBeenCalledWith(
      {
        query: "q",
        topK: 9, // explicit topK 3, over-fetched ×3
        sourceIds: ["s1"],
        filter: { tag: ["x"] },
      },
      ADMIN_SCOPE,
    );
  });

  it("caps per-document chunks before generation when maxChunksPerDocument is set", async () => {
    // Six chunks, all from the same document → should be capped to 3.
    const retrieved = [1, 2, 3, 4, 5, 6].map((n) =>
      retrievalResult(`${n}`, "doc-A"),
    );
    const search = vi.fn().mockResolvedValue(retrieved);
    const answer = vi.fn().mockResolvedValue({ answer: "a", citations: [] });
    const deps = makeDeps({
      generator: { answer } as unknown as ServiceDeps["generator"],
      search,
    });

    const result = await askQuestion(
      deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
      3, // maxChunksPerDocument
    );

    // The generator and the returned `retrieved` only ever see the capped set.
    const passedToGenerator = answer.mock.calls[0][1] as RetrievalResult[];
    expect(passedToGenerator).toHaveLength(3);
    expect(result.retrieved).toHaveLength(3);
  });

  it("askQuestion returns a non-empty answerId (uuid) on a normal answer", async () => {
    const retrieved = [retrievalResult("1")];
    const search = vi.fn().mockResolvedValue(retrieved);
    const citations = [
      {
        index: 1,
        documentId: "doc-1",
        title: "Doc doc-1",
        chunkId: "chunk-1",
        score: 1,
      },
    ];
    const answer = vi
      .fn()
      .mockResolvedValue({ answer: "grounded [1]", citations });
    const deps = makeDeps({
      generator: { answer } as unknown as ServiceDeps["generator"],
      search,
    });

    const result = await askQuestion(
      deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
    );

    expect(result.answerId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  it("askQuestion returns an answerId even on the empty-retrieval short-circuit", async () => {
    const search = vi.fn().mockResolvedValue([]);
    const answer = vi.fn();
    const deps = makeDeps({
      generator: { answer } as unknown as ServiceDeps["generator"],
      search,
    });

    const result = await askQuestion(
      deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
    );

    expect(result.answer).toMatch(/do not contain enough information/i);
    expect(result.answerId).toBeTruthy();
  });
});

describe("askQuestionStream", () => {
  it("accumulates streamed tokens and filters the terminal citations to what the answer actually references", async () => {
    const retrieved = [retrievalResult("1"), retrievalResult("2")];
    const search = vi.fn().mockResolvedValue(retrieved);

    async function* answerStream(): AsyncIterable<string> {
      yield "grounded, ";
      yield "per [1]";
    }
    const deps = makeDeps({
      generator: { answerStream } as unknown as ServiceDeps["generator"],
      search,
    });

    const events = [];
    for await (const event of askQuestionStream(
      deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
    )) {
      events.push(event);
    }

    const tokenEvents = events.filter((e) => e.type === "token");
    expect(tokenEvents.map((e) => e.text).join("")).toBe("grounded, per [1]");

    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent?.citations).toHaveLength(1);
    expect(doneEvent?.citations[0]?.documentId).toBe("doc-1");
  });

  it("askQuestionStream's done event carries an answerId", async () => {
    const retrieved = [retrievalResult("1")];
    const search = vi.fn().mockResolvedValue(retrieved);

    async function* answerStream(): AsyncIterable<string> {
      yield "grounded [1]";
    }
    const deps = makeDeps({
      generator: { answerStream } as unknown as ServiceDeps["generator"],
      search,
    });

    const events = [];
    for await (const e of askQuestionStream(
      deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
    ))
      events.push(e);
    const done = events.find((e) => e.type === "done");
    expect(done?.answerId).toBeTruthy();
  });
});

describe("review follow-ups", () => {
  it("backfills to topK after collapsing duplicates even with the per-document cap disabled", async () => {
    const dup = (id: string) =>
      ({
        ...retrievalResult(id, `doc-${id}`),
        text: "# T\n\nSame body.",
      }) as RetrievalResult;
    const unique = (id: string) =>
      ({
        ...retrievalResult(id, `doc-${id}`),
        text: `# T\n\nBody ${id}.`,
      }) as RetrievalResult;
    const search = vi
      .fn()
      .mockResolvedValue([
        dup("1"),
        dup("2"),
        dup("3"),
        unique("4"),
        unique("5"),
      ]);
    const answer = vi.fn().mockResolvedValue({ answer: "a", citations: [] });
    const deps = makeDeps({
      generator: { answer } as unknown as ServiceDeps["generator"],
      search,
    });

    await askQuestion(
      deps,
      { question: "q", topK: 3 },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
      0,
    );

    expect(search.mock.calls[0]?.[0].topK).toBeGreaterThan(3);
    const context = answer.mock.calls[0]?.[1] as RetrievalResult[];
    expect(context.map((r) => r.chunk.id)).toEqual([
      "chunk-1",
      "chunk-4",
      "chunk-5",
    ]);
  });
});

/**
 * The both-gates-at-once seam. The pipeline (`askEvents`) builds `citations`
 * from the RAW `retrieved` and sanitizes the `retrieved` payload separately, in
 * its final `done` event. Two independent gates, one object literal.
 *
 * Neither was exercised before: the shared `retrievalResult` fixture is blank
 * (`url: undefined`, `metadata: {}`), so
 * every other test here runs against an untagged document with no link. That
 * made `sanitizeRetrievalResults` deletable with NO test in the repo failing —
 * verified by mutation, the whole services and non-e2e suites still
 * green with the call removed. A shared predicate change is caught by the core
 * and rag suites; removing a CALL SITE was caught by nothing.
 *
 * Do not move this url/label onto the `retrievalResult` factory: `ask.test.ts`'s
 * `toEqual` against the raw `retrieved` array (above) would start failing,
 * because sanitization would then have something to strip.
 */
describe("askQuestion — source URL label gate at the service seam", () => {
  const SHAREPOINT_WEBURL =
    "https://example.sharepoint.com/sites/Ops/Shared%20Documents/Clients/Smith%20Family/2024/return.pdf";
  const CLIENT_PATH_SEGMENT = "Smith%20Family";

  async function askTagged(exposeSourceUrl: boolean) {
    const r = retrievalResult("1");
    r.document.url = SHAREPOINT_WEBURL;
    r.document.metadata = { url: SHAREPOINT_WEBURL } as never;
    r.document.label = {
      id: "l1",
      name: exposeSourceUrl ? "Open" : "Internal",
      exposeSourceUrl,
    };
    const search = vi.fn().mockResolvedValue([r]);
    // The answer MUST cite `[1]`: `filterCitationsToAnswer` drops uncited
    // citations, and an empty citation list would make every assertion below
    // vacuously true.
    const answer = vi
      .fn()
      .mockResolvedValue({ answer: "grounded [1]", citations: [] });
    const deps = makeDeps({
      generator: { answer } as unknown as ServiceDeps["generator"],
      search,
    });
    return askQuestion(
      deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
    );
  }

  it("withholds the source URL from both payloads for a non-exposing label", async () => {
    const result = await askTagged(false);

    // Citation survives — only the link is withheld. Asserting length first
    // keeps the `in` check below from passing against an empty list.
    expect(result.citations).toHaveLength(1);
    expect(result.citations[0]).toMatchObject({
      index: 1,
      documentId: "doc-1",
    });
    expect("url" in result.citations[0]!).toBe(false);
    expect(result.retrieved[0]!.document.url).toBeUndefined();

    // Key-name-independent, and the assertion that actually fails if EITHER
    // gate is removed — it covers `citations[].url`, `retrieved[].document.url`
    // and `retrieved[].document.metadata.url` at once.
    expect(JSON.stringify(result)).not.toContain(CLIENT_PATH_SEGMENT);
  });

  it("keeps the source URL on both payloads for an exposing label, and names the label on both", async () => {
    const result = await askTagged(true);

    expect(result.citations[0]?.url).toBe(SHAREPOINT_WEBURL);
    expect(result.retrieved[0]?.document.url).toBe(SHAREPOINT_WEBURL);
    expect(result.citations[0]?.sensitivityLabel).toBe("Open");
    expect(result.retrieved[0]?.document.sensitivityLabel).toBe("Open");
  });
});

// `/ask` and MCP take their text from the non-streaming `answer()`, never the
// stream: the two calls are not proven equivalent (see `wholeText` in ask.ts).
describe("text source per entry point", () => {
  function splitGenerator() {
    return {
      screen: async (_q: string, context: RetrievalResult[]) => context,
      answer: vi.fn().mockRejectedValue(new Error("non-streaming call failed")),
      answerStream: vi.fn(async function* () {
        yield "Streamed [1].";
      }),
    };
  }
  const args = [
    { question: "q" },
    DEFAULT_TOP_K,
    ADMIN_SCOPE,
    null,
    ADMIN_CALLER,
  ] as const;

  it("askQuestion fails when answer() fails, even though answerStream() would succeed", async () => {
    const generator = splitGenerator();
    const deps = makeDeps({
      generator: generator as unknown as ServiceDeps["generator"],
      search: vi.fn().mockResolvedValue([retrievalResult("1")]),
    });
    await expect(askQuestion(deps, ...args)).rejects.toThrow(
      "non-streaming call failed",
    );
    expect(generator.answerStream).not.toHaveBeenCalled();
  });

  it("askQuestionStream takes its text from answerStream() and never calls answer()", async () => {
    const generator = splitGenerator();
    const deps = makeDeps({
      generator: generator as unknown as ServiceDeps["generator"],
      search: vi.fn().mockResolvedValue([retrievalResult("1")]),
    });
    const tokens: string[] = [];
    for await (const event of askQuestionStream(deps, ...args)) {
      if (event.type === "token") tokens.push(event.text);
    }
    expect(tokens).toEqual(["Streamed [1]."]);
    expect(generator.answer).not.toHaveBeenCalled();
  });
});

// Argument errors surface on the first `next()`, inside the route's stream
// handling, as they did when `askQuestionStream` was an `async function*`.
describe("askQuestionStream argument checks", () => {
  it("throws on the first next(), not on the call", async () => {
    const deps = makeDeps({ generator: null, search: vi.fn() });
    const stream = askQuestionStream(
      deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      5 as unknown as string,
      ADMIN_CALLER,
    );
    await expect(stream.next()).rejects.toThrow(/consumerId/);
  });
});
