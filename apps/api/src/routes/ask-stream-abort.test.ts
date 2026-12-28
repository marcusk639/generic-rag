import { describe, expect, it, vi } from "vitest";
import type { RetrievalResult } from "@rag/core";
import type { NewAuditLog } from "@rag/db";
import { askQuestionStream, type AskStreamEvent } from "@rag/services";
import type { CoreDeps } from "@rag/runtime";
import { pumpAskStream } from "./ask.js";

function events(): {
  iterable: AsyncGenerator<AskStreamEvent>;
  produced: string[];
  returned: () => boolean;
} {
  const produced: string[] = [];
  let returned = false;
  async function* gen(): AsyncGenerator<AskStreamEvent> {
    try {
      for (const t of ["a", "b", "c", "d"]) {
        produced.push(t);
        yield { type: "token", text: t };
      }
    } finally {
      returned = true;
    }
  }
  return { iterable: gen(), produced, returned: () => returned };
}

describe("pumpAskStream", () => {
  it("writes every event while the client is connected", async () => {
    const e = events();
    const write = vi.fn();
    await pumpAskStream(e.iterable, { write, isClosed: () => false });
    expect(write).toHaveBeenCalledTimes(4);
  });

  it("stops pulling from the generator once the client disconnects, releasing the provider stream", async () => {
    const e = events();
    let closed = false;
    const write = vi.fn(() => {
      if (write.mock.calls.length === 2) closed = true;
    });
    await pumpAskStream(e.iterable, { write, isClosed: () => closed });
    expect(write).toHaveBeenCalledTimes(2);
    // The generator was finalized (its `finally` ran) instead of being drained.
    expect(e.returned()).toBe(true);
    expect(e.produced).toEqual(["a", "b"]);
  });

  it("writes nothing once the client has closed, even the done event", async () => {
    async function* gen(): AsyncGenerator<AskStreamEvent> {
      yield {
        type: "done",
        citations: [],
        citationWarnings: [],
        retrieved: [],
        reviewStatus: "draft_requires_practitioner_review",
        disclaimer: "d",
        answerId: "a",
      };
    }
    const write = vi.fn();
    await pumpAskStream(gen(), { write, isClosed: () => true });
    expect(write).not.toHaveBeenCalled();
  });

  it("forwards citationWarnings on the SSE done event", async () => {
    async function* gen(): AsyncGenerator<AskStreamEvent> {
      yield {
        type: "done",
        citations: [],
        citationWarnings: [{ kind: "invalid_citation", indices: [7] }],
        retrieved: [],
        reviewStatus: "draft_requires_practitioner_review",
        disclaimer: "d",
        answerId: "a",
      };
    }
    const write = vi.fn();
    await pumpAskStream(gen(), { write, isClosed: () => false });
    const frame = String(write.mock.calls[0]?.[0]);
    const data = JSON.parse(frame.slice(frame.indexOf("data: ") + 6).trim());
    expect(data.citationWarnings).toEqual([
      { kind: "invalid_citation", indices: [7] },
    ]);
  });
});

/**
 * The real service under the pump: a client that leaves is what produces an
 * `aborted` row, and passages may already have reached the provider by then.
 */
describe("pumpAskStream over the real service", () => {
  function harness() {
    const rows: NewAuditLog[] = [];
    const passage = {
      text: "a passage",
      score: 1,
      denseScore: 0.8,
      sparseScore: 0,
      document: { id: "d1", title: "Doc", sourceId: "s1", metadata: {} },
      chunk: { id: "c1", ordinal: 0, headingPath: [] },
    } as unknown as RetrievalResult;
    const deps = {
      db: {
        select: () => ({ from: () => ({ where: async () => [] }) }),
        insert: () => ({
          values: async (row: NewAuditLog) => {
            rows.push(row);
          },
        }),
      },
      queue: {},
      retriever: { search: async () => [passage] },
      generator: {
        screen: async (_q: string, context: RetrievalResult[]) => context,
        answerStream: async function* () {
          yield "partial ";
          yield "answer [1]";
        },
      },
      logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
      embedder: { name: "e", model: "m" },
      auditLogContent: "full",
      generationModel: "g",
      protectedTermHasher: null,
    } as unknown as CoreDeps;
    const events = askQuestionStream(
      deps,
      { question: "the question" },
      4,
      { enforcedSourceIds: null, aclPrincipals: null },
      null,
      { principal: { kind: "admin" }, channel: "web" },
    );
    return { events, rows };
  }

  it("records an abort, with no partial answer, when the client leaves mid-stream", async () => {
    const { events, rows } = harness();
    let closed = false;
    const write = vi.fn(() => {
      closed = true;
    });
    await pumpAskStream(events, { write, isClosed: () => closed });
    expect(write).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: "aborted",
      channel: "web",
      chunkIds: ["c1"],
      questionText: null,
      answerText: null,
      answerId: null,
    });
  });

  it("records a completed answer when the client leaves as the done event arrives", async () => {
    const { events, rows } = harness();
    let closed = false;
    async function* leavingAtDone(): AsyncGenerator<AskStreamEvent> {
      for await (const event of events) {
        if (event.type === "done") closed = true;
        yield event;
      }
    }
    const write = vi.fn();
    await pumpAskStream(leavingAtDone(), { write, isClosed: () => closed });
    expect(write).toHaveBeenCalledTimes(2);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: "ok",
      questionText: "the question",
      answerText: "partial answer [1]",
    });
  });
});
