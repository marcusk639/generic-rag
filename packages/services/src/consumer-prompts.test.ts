import { beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE } from "@rag/core";
import { NATIVE_SYSTEM_PROMPT, composeSystemPrompt } from "@rag/rag";
import type { ConsumerPromptRecord, SourcePromptRecord } from "@rag/db";

const db = vi.hoisted(() => ({
  active: new Map<string, unknown>(),
  activeSource: new Map<string, unknown>(),
  getActiveConsumerPrompt: vi.fn(),
  getActiveSourcePrompt: vi.fn(),
  getActiveSourcePrompts: vi.fn(),
}));

vi.mock("@rag/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rag/db")>()),
  getActiveConsumerPrompt: db.getActiveConsumerPrompt,
  getActiveSourcePrompt: db.getActiveSourcePrompt,
  getActiveSourcePrompts: db.getActiveSourcePrompts,
}));

const { askQuestion, askQuestionStream } = await import("./ask.js");
const { resolveSystemPrompt, MAX_KNOWLEDGE_BASE_PROMPT_CODE_POINTS } =
  await import("./consumer-prompts.js");
const { ADMIN_CALLER, auditDb, makeDeps, retrievalResult, DEFAULT_TOP_K } =
  await import("./ask.test-harness.js");
type Deps = Parameters<typeof askQuestion>[0];

function record(
  consumerId: string,
  over: Partial<ConsumerPromptRecord> = {},
): ConsumerPromptRecord {
  return {
    id: `row-${consumerId}`,
    consumerId,
    promptName: "generation-system",
    mode: "combine",
    content: `Style for ${consumerId}.`,
    contentSha256: "x",
    screening: {
      ok: true,
      screenerVersion: "1",
      findings: [],
      truncated: false,
    },
    screeningVersion: "1",
    createdBy: "admin",
    createdAt: new Date("2026-10-26T00:00:00Z"),
    ...over,
  };
}

const SRC_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SRC_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function sourceRecord(
  sourceId: string,
  over: Partial<SourcePromptRecord> = {},
): SourcePromptRecord {
  return {
    id: `src-row-${sourceId.slice(0, 1)}`,
    sourceId,
    promptName: "generation-system",
    content: `KB rules for ${sourceId.slice(0, 1)}.`,
    contentSha256: "x",
    screening: {
      ok: true,
      screenerVersion: "1",
      findings: [],
      truncated: false,
    },
    screeningVersion: "1",
    createdBy: "admin",
    createdAt: new Date("2026-12-18T00:00:00Z"),
    ...over,
  };
}

function activeSources(sourceIds: readonly string[]) {
  const found = new Map<string, unknown>();
  for (const id of sourceIds) {
    const row = db.activeSource.get(id);
    if (row) found.set(id, row);
  }
  return found;
}

/** A retrieved passage from document `docId` of source `sourceId`. */
function passage(id: string, sourceId: string, docId = `doc-${id}`) {
  const r = retrievalResult(id, docId);
  return { ...r, document: { ...r.document, sourceId } };
}

const SILENT = {
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Deps["logger"];

function harness(retrieved = [retrievalResult("1")]) {
  const order: string[] = [];
  const search = vi.fn(async () => {
    order.push("search");
    return retrieved;
  });
  const answer = vi.fn(async () => ({ answer: "ok [1]", citations: [] }));
  const answerStream = vi.fn(async function* () {
    yield "ok [1]";
  });
  db.getActiveConsumerPrompt.mockImplementation(
    async (_db: unknown, consumerId: string) => {
      order.push(`resolve:${consumerId}`);
      return db.active.get(consumerId) ?? null;
    },
  );
  db.getActiveSourcePrompts.mockImplementation(
    async (_db: unknown, sourceIds: string[]) => {
      order.push(`resolve-sources:${sourceIds.join(",")}`);
      return activeSources(sourceIds);
    },
  );
  const { db: auditing, rows } = auditDb();
  const deps = {
    ...makeDeps({
      generator: { answer, answerStream } as unknown as Deps["generator"],
      search,
    }),
    db: auditing,
  };
  return { deps, rows, search, answer, answerStream, order };
}

beforeEach(() => {
  db.active.clear();
  db.activeSource.clear();
  vi.clearAllMocks();
});

describe("resolveSystemPrompt", () => {
  const deps = () => ({ db: {} as Deps["db"], logger: SILENT });
  beforeEach(() => {
    db.getActiveSourcePrompts.mockImplementation(
      async (_db: unknown, ids: string[]) => activeSources(ids),
    );
  });

  it("no consumer and no context → native prompt, without touching the database", async () => {
    const r = await resolveSystemPrompt(deps(), null, []);
    expect(r.systemPrompt).toBe(NATIVE_SYSTEM_PROMPT);
    expect(r.provenance).toEqual({
      consumerId: null,
      consumerPromptId: null,
      sourcePromptIds: [],
      systemPromptSha256: NATIVE_SYSTEM_PROMPT.sha256,
    });
    expect(db.getActiveConsumerPrompt).not.toHaveBeenCalled();
    expect(db.getActiveSourcePrompts).not.toHaveBeenCalled();
  });

  it("reads the prompts of the context's sources in ONE call, in first-appearance order", async () => {
    await resolveSystemPrompt(deps(), null, [
      passage("1", SRC_B),
      passage("2", SRC_A),
      passage("3", SRC_B),
    ]);
    expect(db.getActiveSourcePrompts).toHaveBeenCalledTimes(1);
    expect(db.getActiveSourcePrompts.mock.calls[0]![1]).toEqual([SRC_B, SRC_A]);
  });

  it("consumer without a row → native prompt, consumer still attributed", async () => {
    db.getActiveConsumerPrompt.mockResolvedValue(null);
    const r = await resolveSystemPrompt(deps(), "web", [passage("1", SRC_A)]);
    expect(r.systemPrompt.text).toBe(NATIVE_SYSTEM_PROMPT.text);
    expect(r.provenance).toMatchObject({
      consumerId: "web",
      consumerPromptId: null,
      sourcePromptIds: [],
    });
  });

  it("consumer with a row → that row composed, with its id", async () => {
    db.getActiveConsumerPrompt.mockResolvedValue(
      record("web", { mode: "replace", content: "Be brief." }),
    );
    const r = await resolveSystemPrompt(deps(), "web", [passage("1", SRC_A)]);
    const expected = composeSystemPrompt({
      mode: "replace",
      content: "Be brief.",
    });
    expect(r.systemPrompt.text).toBe(expected.text);
    expect(r.provenance).toEqual({
      consumerId: "web",
      consumerPromptId: "row-web",
      sourcePromptIds: [],
      systemPromptSha256: expected.sha256,
    });
  });

  it("every retrieved source with a row gets its own block, most relevant first", async () => {
    db.activeSource.set(SRC_A, sourceRecord(SRC_A));
    db.activeSource.set(SRC_B, sourceRecord(SRC_B));
    const context = [passage("1", SRC_B), passage("2", SRC_A)];
    const r = await resolveSystemPrompt(deps(), null, context);
    const expected = composeSystemPrompt(null, [
      { sourceId: SRC_B, content: "KB rules for b." },
      { sourceId: SRC_A, content: "KB rules for a." },
    ]);
    expect(r.systemPrompt.text).toBe(expected.text);
    expect(r.systemPrompt.knowledgeBaseSourceIds).toEqual([SRC_B, SRC_A]);
    expect(r.provenance).toEqual({
      consumerId: null,
      consumerPromptId: null,
      sourcePromptIds: ["src-row-b", "src-row-a"],
      systemPromptSha256: expected.sha256,
    });
    expect(r.context).toEqual(context);
  });

  it("a knowledge base mixing sources: only sources with a row get a block, every passage stays", async () => {
    db.activeSource.set(SRC_A, sourceRecord(SRC_A)); // e.g. the SharePoint site
    const context = [passage("1", SRC_A), passage("2", SRC_B)]; // B: the Drive folder
    const r = await resolveSystemPrompt(deps(), "hr-agent", context);
    expect(r.systemPrompt.knowledgeBaseSourceIds).toEqual([SRC_A]);
    expect(r.systemPrompt.text).toContain(
      `<knowledge_base_instructions source="${SRC_A}">\nKB rules for a.\n`,
    );
    expect(r.systemPrompt.text).not.toContain(`source="${SRC_B}"`);
    expect(r.context).toEqual(context);
  });

  it("over the size budget, drops the least relevant source's passages rather than send them without their instructions", async () => {
    const SRC_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const big = (id: string) =>
      sourceRecord(id, { content: `${id.slice(0, 1)}`.repeat(9_000) });
    for (const id of [SRC_A, SRC_B, SRC_C]) db.activeSource.set(id, big(id));
    const warn = vi.fn();
    const r = await resolveSystemPrompt(
      { db: {} as Deps["db"], logger: { ...SILENT, warn } as Deps["logger"] },
      null,
      [passage("1", SRC_A), passage("2", SRC_B), passage("3", SRC_C)],
    );
    expect(MAX_KNOWLEDGE_BASE_PROMPT_CODE_POINTS).toBeLessThan(27_000);
    expect(r.systemPrompt.knowledgeBaseSourceIds).toEqual([SRC_A, SRC_B]);
    expect(r.context.map((c) => c.document.sourceId)).toEqual([SRC_A, SRC_B]);
    expect(r.provenance.sourcePromptIds).toEqual(["src-row-a", "src-row-b"]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        marker: "source_prompt.over_budget",
        droppedSourceIds: [SRC_C],
      }),
      expect.any(String),
    );
  });

  it("a smaller, less relevant source still fits after a larger one is dropped", async () => {
    const SRC_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    db.activeSource.set(
      SRC_A,
      sourceRecord(SRC_A, { content: "a".repeat(8_000) }),
    );
    db.activeSource.set(
      SRC_B,
      sourceRecord(SRC_B, { content: "b".repeat(20_000) }),
    );
    db.activeSource.set(
      SRC_C,
      sourceRecord(SRC_C, { content: "c".repeat(100) }),
    );
    const r = await resolveSystemPrompt(deps(), null, [
      passage("1", SRC_A),
      passage("2", SRC_B),
      passage("3", SRC_C),
    ]);
    expect(r.systemPrompt.knowledgeBaseSourceIds).toEqual([SRC_A, SRC_C]);
    expect(r.context.map((c) => c.document.sourceId)).toEqual([SRC_A, SRC_C]);
  });

  it("refuses when the budget would drop every passage, rather than record a false 'no answer'", async () => {
    db.activeSource.set(
      SRC_A,
      sourceRecord(SRC_A, { content: "a".repeat(25_000) }),
    );
    await expect(
      resolveSystemPrompt(deps(), null, [passage("1", SRC_A)]),
    ).rejects.toThrow(/knowledge-base instructions/);
  });

  it("a DB error reading source prompts propagates", async () => {
    db.getActiveSourcePrompts.mockRejectedValueOnce(new Error("db down"));
    await expect(
      resolveSystemPrompt(deps(), null, [passage("1", SRC_A)]),
    ).rejects.toThrow("db down");
  });
});

describe("askQuestion with source prompts", () => {
  const ask = (
    h: ReturnType<typeof harness>,
    input: { sourceIds?: string[] } = {},
  ) =>
    askQuestion(
      h.deps,
      { question: "q", ...input },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
    );

  it("hands the generator one block per retrieved source and audits every id", async () => {
    db.activeSource.set(SRC_A, sourceRecord(SRC_A));
    db.activeSource.set(SRC_B, sourceRecord(SRC_B));
    const h = harness([passage("1", SRC_A), passage("2", SRC_B)]);
    await ask(h);
    expect(h.order).toEqual(["search", `resolve-sources:${SRC_A},${SRC_B}`]);
    const sent = h.answer.mock.calls[0]![2];
    expect(sent.knowledgeBaseSourceIds).toEqual([SRC_A, SRC_B]);
    expect(h.rows[0]).toMatchObject({
      consumerId: null,
      consumerPromptId: null,
      sourcePromptIds: ["src-row-a", "src-row-b"],
      systemPromptSha256: sent.sha256,
    });
  });

  it("applies a source's prompt without the caller naming the source", async () => {
    db.activeSource.set(SRC_A, sourceRecord(SRC_A));
    const h = harness([passage("1", SRC_A)]);
    await ask(h);
    expect(h.answer.mock.calls[0]![2].knowledgeBaseSourceIds).toEqual([SRC_A]);
  });

  it("never applies the prompt of a source that retrieved nothing", async () => {
    db.activeSource.set(SRC_A, sourceRecord(SRC_A));
    const h = harness([passage("1", SRC_B)]);
    await ask(h, { sourceIds: [SRC_A, SRC_B] });
    expect(h.answer.mock.calls[0]![2]).toBe(NATIVE_SYSTEM_PROMPT);
    expect(h.rows[0]).toMatchObject({ sourcePromptIds: [] });
  });

  it("empty retrieval reads no prompt and records no provenance", async () => {
    db.activeSource.set(SRC_A, sourceRecord(SRC_A));
    const h = harness([]);
    await ask(h);
    expect(db.getActiveSourcePrompts).not.toHaveBeenCalled();
    expect(db.getActiveConsumerPrompt).not.toHaveBeenCalled();
    expect(h.rows[0]).toMatchObject({ sourcePromptIds: null });
  });

  it("a DB error reading source prompts fails the request before any model call", async () => {
    const h = harness([passage("1", SRC_A)]);
    db.getActiveSourcePrompts.mockRejectedValueOnce(new Error("db down"));
    await expect(ask(h)).rejects.toThrow("db down");
    expect(h.answer).not.toHaveBeenCalled();
  });
});

describe("askQuestion with a consumer", () => {
  it("resolves the prompt ONCE, after retrieval, and hands that prompt to the generator", async () => {
    db.active.set("web", record("web"));
    const h = harness();
    await askQuestion(
      h.deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      "web",
      ADMIN_CALLER,
    );
    expect(h.order).toEqual(["search", "resolve:web", "resolve-sources:src"]);
    const sent = h.answer.mock.calls[0]![2];
    expect(sent.text).toContain("<consumer_instructions>\nStyle for web.\n");
    expect(h.rows[0]).toMatchObject({
      consumerId: "web",
      consumerPromptId: "row-web",
      systemPromptSha256: sent.sha256,
    });
  });

  it("isolates consumers: one consumer's prompt never reaches another", async () => {
    db.active.set("web", record("web"));
    const h = harness();
    await askQuestion(
      h.deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      "teams-bot",
      ADMIN_CALLER,
    );
    await askQuestion(
      h.deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
    );
    for (const call of h.answer.mock.calls) {
      expect(call[2].text).toBe(NATIVE_SYSTEM_PROMPT.text);
      expect(call[2].text).not.toContain("Style for web.");
    }
  });

  it("a revoke takes effect on the very next request", async () => {
    db.active.set("web", record("web"));
    const h = harness();
    await askQuestion(
      h.deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      "web",
      ADMIN_CALLER,
    );
    db.active.delete("web");
    await askQuestion(
      h.deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      "web",
      ADMIN_CALLER,
    );
    expect(h.answer.mock.calls[0]![2].custom).toBe(true);
    expect(h.answer.mock.calls[1]![2]).toBe(NATIVE_SYSTEM_PROMPT);
  });

  it("a database error fails the request — no fallback to native, no model call", async () => {
    const h = harness();
    db.getActiveConsumerPrompt.mockRejectedValueOnce(new Error("db down"));
    await expect(
      askQuestion(
        h.deps,
        { question: "q" },
        DEFAULT_TOP_K,
        ADMIN_SCOPE,
        "web",
        ADMIN_CALLER,
      ),
    ).rejects.toThrow("db down");
    expect(h.answer).not.toHaveBeenCalled();
  });

  it("records no provenance when no model was called (empty retrieval)", async () => {
    db.active.set("web", record("web"));
    const h = harness([]);
    await askQuestion(
      h.deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      "web",
      ADMIN_CALLER,
    );
    expect(h.rows[0]).toMatchObject({
      consumerId: null,
      consumerPromptId: null,
      systemPromptSha256: null,
    });
  });

  it("refuses a non-string consumerId (catches an old positional maxChunks)", async () => {
    const h = harness();
    await expect(
      askQuestion(
        h.deps,
        { question: "q" },
        DEFAULT_TOP_K,
        ADMIN_SCOPE,
        3 as unknown as string,
        ADMIN_CALLER,
      ),
    ).rejects.toBeInstanceOf(TypeError);
  });
});

describe("askQuestionStream with a consumer", () => {
  it("streams with the consumer's prompt and audits its provenance, keeping it off the done event", async () => {
    db.active.set("web", record("web"));
    const h = harness();
    const events = [];
    for await (const e of askQuestionStream(
      h.deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      "web",
      ADMIN_CALLER,
    )) {
      events.push(e);
    }
    expect(h.order).toEqual(["search", "resolve:web", "resolve-sources:src"]);
    expect(h.answerStream.mock.calls[0]![2].custom).toBe(true);
    expect(events.find((e) => e.type === "done")).not.toHaveProperty(
      "provenance",
    );
    expect(h.rows[0]).toMatchObject({
      consumerId: "web",
      consumerPromptId: "row-web",
      systemPromptSha256: h.answerStream.mock.calls[0]![2].sha256,
    });
  });
});

describe("askQuestionStream with source prompts", () => {
  it("streams with every retrieved source's prompt and audits the ids", async () => {
    db.activeSource.set(SRC_A, sourceRecord(SRC_A));
    db.activeSource.set(SRC_B, sourceRecord(SRC_B));
    const h = harness([passage("1", SRC_A), passage("2", SRC_B)]);
    for await (const _ of askQuestionStream(
      h.deps,
      { question: "q" },
      DEFAULT_TOP_K,
      ADMIN_SCOPE,
      null,
      ADMIN_CALLER,
    )) {
      void _;
    }
    const sent = h.answerStream.mock.calls[0]![2];
    expect(sent.knowledgeBaseSourceIds).toEqual([SRC_A, SRC_B]);
    expect(h.rows[0]).toMatchObject({
      sourcePromptIds: ["src-row-a", "src-row-b"],
      systemPromptSha256: sent.sha256,
    });
  });
});
