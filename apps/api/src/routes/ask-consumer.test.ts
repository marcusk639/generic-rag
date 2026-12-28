import { beforeEach, describe, expect, it, vi } from "vitest";
import pino from "pino";
import type { ComposedSystemPrompt, Config, RetrievalResult } from "@rag/core";
import type { NewAuditLog } from "@rag/db";
import type { FastifyInstance } from "fastify";
import type { CoreDeps } from "@rag/runtime";

const active = vi.hoisted(() => ({
  rows: new Map<string, unknown>(),
  get: vi.fn(),
}));

vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  getActiveConsumerPrompt: active.get,
}));

const { buildServer } = await import("../server.js");
const { NATIVE_SYSTEM_PROMPT } = await import("@rag/rag");

/**
 * /ask and /ask/stream answer with the VERIFIED principal's consumer prompt.
 * A consumer named in the body or a header has no effect, and the answer's
 * provenance reaches the audit row but never the client.
 */
const ADMIN = "admin-token-aaaaaaaa";
const WEB = "web-consumer-token-bbbbbbbb";

const config = {
  api: {
    tokens: [ADMIN],
    principals: [
      { token: WEB, allowedSourceIds: [], isAdmin: true, consumerId: "web" },
    ],
  },
  auth: { provider: "static-token" },
  retrieval: { defaultTopK: 4 },
  auditLogContent: "hash",
} as unknown as Config;

const CORPUS = [
  {
    text: "Open a ticket.",
    score: 1,
    denseScore: 0.9,
    sparseScore: 0,
    document: { id: "d1", title: "SOP", sourceId: "s1", metadata: {} },
    chunk: { id: "c1", ordinal: 0, headingPath: [] },
  },
] as unknown as RetrievalResult[];

function harness() {
  const rows: NewAuditLog[] = [];
  const prompts: ComposedSystemPrompt[] = [];
  const db = {
    select: () => ({ from: () => ({ where: async () => [] }) }),
    insert: () => ({
      values: (row: NewAuditLog) => {
        rows.push(row);
        return Promise.resolve();
      },
    }),
  } as unknown as CoreDeps["db"];
  const generator = {
    screen: async (_q: string, c: RetrievalResult[]) => c,
    answer: vi.fn(
      async (_q: string, _c: RetrievalResult[], p: ComposedSystemPrompt) => {
        prompts.push(p);
        return { answer: "Open a ticket [1].", citations: [] };
      },
    ),
    answerStream: vi.fn(async function* (
      _q: string,
      _c: RetrievalResult[],
      p: ComposedSystemPrompt,
    ) {
      prompts.push(p);
      yield "Open a ticket [1].";
    }),
  };
  const deps: CoreDeps = {
    db,
    queue: {} as CoreDeps["queue"],
    retriever: {
      search: async () => CORPUS,
    } as unknown as CoreDeps["retriever"],
    embedder: { name: "e", model: "m" } as CoreDeps["embedder"],
    generator: generator as unknown as CoreDeps["generator"],
    objectStore: null,
    logger: pino({ level: "silent" }),
    close: async () => {},
  };
  return { deps, rows, prompts, generator };
}

async function app(deps: CoreDeps): Promise<FastifyInstance> {
  const a = await buildServer({
    config,
    logger: pino({ level: "silent" }),
    deps,
  });
  await a.ready();
  return a;
}

beforeEach(() => {
  active.rows.clear();
  active.rows.set("web", {
    id: "prompt-row-web",
    consumerId: "web",
    promptName: "generation-system",
    mode: "combine",
    content: "Answer cheerfully.",
    contentSha256: "x",
    screening: {},
    screeningVersion: "1",
    createdBy: "admin",
    createdAt: new Date(),
  });
  active.get.mockReset();
  active.get.mockImplementation(
    async (_db: unknown, consumerId: string) =>
      active.rows.get(consumerId) ?? null,
  );
});

describe("POST /ask — consumer prompt", () => {
  it("answers with the principal's consumer prompt and audits its provenance", async () => {
    const h = harness();
    const a = await app(h.deps);
    try {
      const res = await a.inject({
        method: "POST",
        url: "/ask",
        headers: { authorization: `Bearer ${WEB}` },
        payload: { question: "how do I get a laptop?" },
      });
      expect(res.statusCode).toBe(200);
      expect(h.prompts[0]?.custom).toBe(true);
      expect(h.prompts[0]?.text).toContain("Answer cheerfully.");
      expect(h.rows[0]).toMatchObject({
        consumerId: "web",
        consumerPromptId: "prompt-row-web",
        sourcePromptId: null,
        sourcePromptIds: [],
        systemPromptSha256: h.prompts[0]?.sha256,
      });
      // Provenance never reaches the client.
      expect(res.json()).not.toHaveProperty("provenance");
      expect(res.body).not.toContain("prompt-row-web");
      expect(res.body).not.toContain(h.prompts[0]!.sha256);
    } finally {
      await a.close();
    }
  });

  it("ignores a consumerId in the body or a header (no consumer → native)", async () => {
    const h = harness();
    const a = await app(h.deps);
    try {
      const res = await a.inject({
        method: "POST",
        url: "/ask",
        headers: {
          authorization: `Bearer ${ADMIN}`,
          "x-consumer-id": "web",
          "x-rag-consumer": "web",
        },
        payload: { question: "q", consumerId: "web" },
      });
      expect(res.statusCode).toBe(200);
      expect(active.get).not.toHaveBeenCalled();
      expect(h.prompts[0]).toBe(NATIVE_SYSTEM_PROMPT);
      expect(h.rows[0]).toMatchObject({
        consumerId: null,
        consumerPromptId: null,
        sourcePromptId: null,
        sourcePromptIds: [],
        systemPromptSha256: NATIVE_SYSTEM_PROMPT.sha256,
      });
    } finally {
      await a.close();
    }
  });

  it("a database error fails the request instead of falling back to native", async () => {
    const h = harness();
    active.get.mockRejectedValueOnce(new Error("db down"));
    const a = await app(h.deps);
    try {
      const res = await a.inject({
        method: "POST",
        url: "/ask",
        headers: { authorization: `Bearer ${WEB}` },
        payload: { question: "q" },
      });
      expect(res.statusCode).toBe(500);
      expect(h.generator.answer).not.toHaveBeenCalled();
      // The failed request is on record, attributing no prompt: none was used.
      expect(h.rows).toHaveLength(1);
      expect(h.rows[0]).toMatchObject({
        outcome: "error",
        errorCode: "INTERNAL_ERROR",
        retrievedCount: 0,
        consumerId: null,
        consumerPromptId: null,
        sourcePromptId: null,
        sourcePromptIds: null,
        systemPromptSha256: null,
      });
    } finally {
      await a.close();
    }
  });
});

describe("POST /ask/stream — consumer prompt", () => {
  it("streams with the consumer prompt; the done event carries no provenance", async () => {
    const h = harness();
    const a = await app(h.deps);
    try {
      const res = await a.inject({
        method: "POST",
        url: "/ask/stream",
        headers: { authorization: `Bearer ${WEB}` },
        payload: { question: "q" },
      });
      expect(res.statusCode).toBe(200);
      expect(h.prompts[0]?.custom).toBe(true);
      const done = res.body
        .split("\n\n")
        .find((block) => block.startsWith("event: done"));
      expect(done).toBeDefined();
      const payload = JSON.parse(done!.split("data: ")[1]!);
      expect(payload).not.toHaveProperty("provenance");
      expect(res.body).not.toContain("prompt-row-web");
      expect(h.rows[0]).toMatchObject({
        consumerId: "web",
        consumerPromptId: "prompt-row-web",
        sourcePromptId: null,
        sourcePromptIds: [],
      });
    } finally {
      await a.close();
    }
  });
});
