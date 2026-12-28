import { beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE, type RetrievalResult } from "@rag/core";
import type { NewAuditLog } from "@rag/db";
import { askQuestion, askQuestionStream } from "./ask.js";
import type { AuditCaller } from "./audit.js";
import type { ServiceDeps } from "./deps.js";

const { getChunksByOrdinalsMock } = vi.hoisted(() => ({
  getChunksByOrdinalsMock: vi.fn(),
}));

vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  getChunksByOrdinals: getChunksByOrdinalsMock,
}));

/**
 * A row's ids are a disclosure record: they must be exactly what the generator
 * received, which is neither what retrieval returned nor what the answer cited.
 * Neighbour expansion adds passages after retrieval, and the generator's screen
 * removes them afterwards.
 */
const CALLER: AuditCaller = { principal: { kind: "admin" }, channel: "api" };
const EXPANSION = {
  neighborExpansion: { documents: 1, chunksPerDocument: 1 },
};

function passage(doc: string, ordinal: number): RetrievalResult {
  return {
    text: `${doc}#${ordinal}`,
    score: 1,
    denseScore: 0.8,
    sparseScore: 0,
    document: { id: doc, title: doc, sourceId: "s1", metadata: {} },
    chunk: { id: `${doc}-${ordinal}`, ordinal, headingPath: [] },
  } as unknown as RetrievalResult;
}

/** `screen` is what the generator keeps; `context` records what it then got. */
function harness(screen: (c: RetrievalResult[]) => RetrievalResult[]) {
  const rows: NewAuditLog[] = [];
  const context: { ids: string[] } = { ids: [] };
  const received = (c: RetrievalResult[]) => {
    context.ids = c.map((r) => r.chunk.id);
  };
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
    retriever: { search: async () => [passage("A", 0), passage("B", 0)] },
    generator: {
      screen: async (_q: string, c: RetrievalResult[]) => screen(c),
      answer: async (_q: string, c: RetrievalResult[]) => {
        received(c);
        return { answer: "answer [1]", citations: [] };
      },
      answerStream: async function* (_q: string, c: RetrievalResult[]) {
        received(c);
        yield "answer [1]";
      },
    },
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    embedder: { name: "p", model: "m" },
    auditLogContent: "none",
    generationModel: "g",
    protectedTermHasher: null,
  } as unknown as ServiceDeps;
  return { deps, rows, context };
}

const ASK_PATHS = [
  [
    "askQuestion",
    async (deps: ServiceDeps) => {
      await askQuestion(
        deps,
        { question: "q" },
        8,
        ADMIN_SCOPE,
        null,
        CALLER,
        0,
        EXPANSION,
      );
    },
  ],
  [
    "askQuestionStream",
    async (deps: ServiceDeps) => {
      for await (const _ of askQuestionStream(
        deps,
        { question: "q" },
        8,
        ADMIN_SCOPE,
        null,
        CALLER,
        0,
        EXPANSION,
      ))
        void _;
    },
  ],
] as const;

beforeEach(() => {
  getChunksByOrdinalsMock.mockReset();
  // A's neighbour, added only by expansion.
  getChunksByOrdinalsMock.mockResolvedValue([
    {
      id: "A-1",
      documentId: "A",
      ordinal: 1,
      text: "A#1",
      headingPath: [],
      page: null,
    },
  ]);
});

describe.each(ASK_PATHS)(
  "%s records what the generator received",
  (_n, ask) => {
    it("including a neighbour that retrieval never returned", async () => {
      const { deps, rows, context } = harness((c) => c);
      await ask(deps);
      expect(context.ids).toContain("A-1");
      expect(rows[0]!.chunkIds).toEqual(context.ids);
      expect(rows[0]!.retrievedCount).toBe(context.ids.length);
    });

    it("excluding a passage the screen removed", async () => {
      const { deps, rows, context } = harness((c) =>
        c.filter((r) => r.document.id !== "B"),
      );
      await ask(deps);
      expect(context.ids).not.toContain("B-0");
      expect(rows[0]!.chunkIds).toEqual(context.ids);
      expect(rows[0]!.docIds).toEqual(["A"]);
    });
  },
);
