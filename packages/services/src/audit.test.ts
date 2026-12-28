import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  ADMIN_SCOPE,
  ComplianceError,
  EgressError,
  GenerationIncompleteError,
  EmbeddingError,
  type Principal,
  type RetrievalResult,
} from "@rag/core";
import type { NewAuditLog } from "@rag/db";
import { askQuestion, askQuestionStream, EMPTY_ANSWER } from "./ask.js";
import {
  recordRetrievalAudit,
  type AuditCaller,
  type RetrievalAuditEvent,
} from "./audit.js";
import { NO_MODEL_PROVENANCE } from "./consumer-prompts.js";
import type { ServiceDeps } from "./deps.js";
import { searchDocuments } from "./search.js";

const SRC_A = "11111111-1111-1111-1111-111111111111";
const SRC_B = "22222222-2222-2222-2222-222222222222";
const QUESTION = "what does client 123-45-6789 owe";
const ANSWER = "They owe nothing [1].";
const SUBJECT = "aad-oid-audit-test";

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const SCOPED: Principal = {
  kind: "scoped",
  allowedSourceIds: [SRC_A],
  subject: SUBJECT,
};
const CALLER: AuditCaller = { principal: SCOPED, channel: "web" };

const passage = (chunk: string, doc: string, sourceId: string, dense: number) =>
  ({
    text: `text ${chunk}`,
    score: 1,
    denseScore: dense,
    sparseScore: 0,
    document: { id: doc, title: doc, sourceId, metadata: {} },
    chunk: { id: chunk, ordinal: 0, headingPath: [] },
  }) as unknown as RetrievalResult;

const CORPUS = [
  passage("c1", "d1", SRC_A, 0.9),
  passage("c2", "d1", SRC_A, 0.5),
  passage("c3", "d2", SRC_B, 0.4),
];
const CORPUS_FIELDS = {
  sourceIds: [SRC_A, SRC_B],
  chunkIds: ["c1", "c2", "c3"],
  docIds: ["d1", "d2"],
  retrievedCount: 3,
  topScore: 0.9,
};
const NOTHING_RETRIEVED = {
  sourceIds: [],
  chunkIds: [],
  docIds: [],
  retrievedCount: 0,
  topScore: null,
};

function harness(
  over: {
    policy?: "none" | "full";
    generator?: unknown;
    search?: (...args: unknown[]) => Promise<RetrievalResult[]>;
    values?: (row: NewAuditLog) => Promise<void>;
    sensitivePolicy?: "block" | "warn" | "off";
  } = {},
) {
  const rows: NewAuditLog[] = [];
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  const generator =
    "generator" in over
      ? over.generator
      : {
          screen: async (_q: string, context: RetrievalResult[]) => context,
          answer: async () => ({ answer: ANSWER, citations: [] }),
          answerStream: async function* () {
            yield "They owe ";
            yield "nothing [1].";
          },
        };
  const deps = {
    db: {
      select: () => ({ from: () => ({ where: async () => [] }) }),
      insert: () => ({
        values:
          over.values ??
          (async (row: NewAuditLog) => {
            rows.push(row);
          }),
      }),
    },
    queue: {},
    retriever: { search: over.search ?? (async () => CORPUS) },
    generator,
    logger,
    embedder: { name: "test-provider", model: "test-model" },
    auditLogContent: over.policy ?? "full",
    generationModel: "test-generation-model",
    protectedTermHasher: null,
    // QUESTION carries an identifier on purpose (the rows must never store
    // it), so search's own query screen is off unless a test turns it on.
    sensitivePolicy: over.sensitivePolicy ?? "off",
  } as unknown as ServiceDeps;
  return { deps, rows, logger };
}

const flush = () => new Promise((r) => setImmediate(r));

/** An explicit `undefined` must reach the service, so no default parameter. */
const callerFrom = (args: unknown[]) =>
  (args.length > 0 ? args[0] : CALLER) as AuditCaller;

const ask = (deps: ServiceDeps, ...caller: unknown[]) =>
  askQuestion(
    deps,
    { question: QUESTION },
    8,
    ADMIN_SCOPE,
    null,
    callerFrom(caller),
  );

const stream = (deps: ServiceDeps, ...caller: unknown[]) =>
  askQuestionStream(
    deps,
    { question: QUESTION },
    8,
    ADMIN_SCOPE,
    null,
    callerFrom(caller),
  );

const search = (deps: ServiceDeps, ...caller: unknown[]) =>
  searchDocuments(
    deps,
    { query: QUESTION },
    8,
    ADMIN_SCOPE,
    callerFrom(caller),
  );

const refusingScreen = () => {
  throw new ComplianceError(`Sensitive data detected in: ${QUESTION}`);
};

describe("recordRetrievalAudit", () => {
  const event = (
    over: Partial<RetrievalAuditEvent> = {},
  ): RetrievalAuditEvent =>
    ({
      caller: CALLER,
      endpoint: "ask",
      question: QUESTION,
      retrieved: CORPUS,
      provenance: {
        consumerId: "web",
        consumerPromptId: "prompt-1",
        sourcePromptIds: ["source-prompt-1"],
        systemPromptSha256: "abc",
      },
      outcome: "ok",
      answer: ANSWER,
      answerId: "answer-1",
      ...over,
    }) as RetrievalAuditEvent;

  it("writes the complete row for a successful ask", () => {
    const { deps, rows } = harness();
    recordRetrievalAudit(deps, event());
    expect(rows).toEqual([
      {
        principalKind: "scoped",
        principalSources: [SRC_A],
        principalSubject: SUBJECT,
        questionHash: sha256(QUESTION),
        channel: "web",
        model: "test-generation-model",
        embeddingProvider: "test-provider",
        embeddingModel: "test-model",
        ...CORPUS_FIELDS,
        endpoint: "ask",
        answerId: "answer-1",
        questionText: QUESTION,
        answerText: ANSWER,
        consumerId: "web",
        consumerPromptId: "prompt-1",
        sourcePromptId: "source-prompt-1",
        sourcePromptIds: ["source-prompt-1"],
        systemPromptSha256: "abc",
        outcome: "ok",
        errorCode: null,
        screenedOutCount: null,
      },
    ]);
  });

  it.each<[string, Principal | null, unknown]>([
    [
      "an admin",
      { kind: "admin" },
      { principalKind: "admin", principalSources: null },
    ],
    [
      "a scoped principal with no subject",
      { kind: "scoped", allowedSourceIds: [SRC_B] },
      { principalKind: "scoped", principalSources: [SRC_B] },
    ],
    [
      "the deny-all session (no principal)",
      null,
      { principalKind: "scoped", principalSources: [] },
    ],
  ])("attributes %s", (_label, principal, identity) => {
    const { deps, rows } = harness();
    recordRetrievalAudit(
      deps,
      event({ caller: { principal, channel: "mcp" } }),
    );
    expect(rows[0]).toMatchObject({
      ...(identity as object),
      principalSubject: null,
      channel: "mcp",
    });
  });

  it("records no model on a search, even with a generator configured", () => {
    const { deps, rows } = harness();
    recordRetrievalAudit(
      deps,
      event({ endpoint: "search", answer: null, answerId: null }),
    );
    expect(rows[0]).toMatchObject({ endpoint: "search", model: null });
  });

  it("retains no text unless the policy is exactly full", () => {
    const { deps, rows } = harness({ policy: "none" });
    recordRetrievalAudit(deps, event());
    expect(rows[0]).toMatchObject({ questionText: null, answerText: null });
  });

  it("stores the sentinel instead of a reversible hash for a refused question", () => {
    const { deps, rows } = harness();
    recordRetrievalAudit(
      deps,
      event({
        outcome: "error",
        error: new ComplianceError(`Refused: ${QUESTION}`),
      }),
    );
    expect(rows[0]).toMatchObject({
      questionHash: "refused",
      outcome: "error",
      errorCode: "COMPLIANCE_VIOLATION",
      answerId: null,
      questionText: null,
      answerText: null,
    });
    expect(JSON.stringify(rows[0])).not.toContain("123-45-6789");
    expect(JSON.stringify(rows[0])).not.toContain(sha256(QUESTION));
  });

  it("keeps the real hash and only the code for any other failure", () => {
    const { deps, rows } = harness();
    recordRetrievalAudit(
      deps,
      event({
        outcome: "error",
        error: new EmbeddingError("provider said: secret-detail"),
      }),
    );
    expect(rows[0]).toMatchObject({
      questionHash: sha256(QUESTION),
      errorCode: "EMBEDDING_ERROR",
      questionText: null,
      answerText: null,
      answerId: null,
    });
    expect(JSON.stringify(rows[0])).not.toContain("secret-detail");
  });

  it("flattens an unknown failure to INTERNAL_ERROR, never its message", () => {
    const { deps, rows } = harness();
    recordRetrievalAudit(
      deps,
      event({
        outcome: "error",
        error: new Error("postgres://user:pw@host/db"),
      }),
    );
    expect(rows[0]).toMatchObject({ errorCode: "INTERNAL_ERROR" });
    expect(JSON.stringify(rows[0])).not.toContain("postgres://");
  });

  it("retains no text on an aborted request, keeping the real hash", () => {
    const { deps, rows } = harness();
    recordRetrievalAudit(deps, event({ outcome: "aborted" }));
    expect(rows[0]).toMatchObject({
      questionHash: sha256(QUESTION),
      outcome: "aborted",
      errorCode: null,
      answerId: null,
      questionText: null,
      answerText: null,
      ...CORPUS_FIELDS,
    });
  });

  it("logs and swallows a failure while building the row", () => {
    const { deps, logger } = harness();
    Object.defineProperty(deps, "embedder", {
      get() {
        throw new Error("boom");
      },
    });
    expect(() => recordRetrievalAudit(deps, event())).not.toThrow();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("logs and swallows a rejected insert", async () => {
    const { deps, logger } = harness({
      values: async () => {
        throw new Error("insert failed");
      },
    });
    expect(() => recordRetrievalAudit(deps, event())).not.toThrow();
    await flush();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("logs and swallows an insert that throws synchronously", async () => {
    const { deps, logger } = harness({
      values: () => {
        throw new Error("insert failed");
      },
    });
    expect(() => recordRetrievalAudit(deps, event())).not.toThrow();
    await flush();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

describe.each([
  ["searchDocuments", search],
  ["askQuestion", ask],
])("%s caller argument", (_name, call) => {
  it.each([
    ["a number (an old positional argument)", 3],
    ["undefined", undefined],
    ["null", null],
    ["an unknown channel", { principal: null, channel: "fax" }],
    ["a missing principal", { channel: "api" }],
  ])("refuses %s and writes no row", async (_label, caller) => {
    const { deps, rows } = harness();
    await expect(call(deps, caller)).rejects.toBeInstanceOf(TypeError);
    expect(rows).toEqual([]);
  });
});

describe("searchDocuments audit", () => {
  it("records a successful search", async () => {
    const { deps, rows } = harness();
    await search(deps);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      endpoint: "search",
      outcome: "ok",
      errorCode: null,
      model: null,
      questionText: QUESTION,
      answerText: null,
      answerId: null,
      ...NO_MODEL_PROVENANCE,
      ...CORPUS_FIELDS,
    });
  });

  it("records a refusal without the query or a reversible hash, then rethrows", async () => {
    const { deps, rows } = harness({ sensitivePolicy: "block" });
    await expect(search(deps)).rejects.toBeInstanceOf(ComplianceError);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      questionHash: "refused",
      outcome: "error",
      errorCode: "COMPLIANCE_VIOLATION",
      questionText: null,
      answerText: null,
      ...NOTHING_RETRIEVED,
    });
    expect(JSON.stringify(rows[0])).not.toContain("123-45-6789");
  });

  it("records a retrieval failure with the real hash, then rethrows", async () => {
    const { deps, rows } = harness({
      search: async () => {
        throw new EmbeddingError("provider down");
      },
    });
    await expect(search(deps)).rejects.toBeInstanceOf(EmbeddingError);
    expect(rows[0]).toMatchObject({
      questionHash: sha256(QUESTION),
      errorCode: "EMBEDDING_ERROR",
      ...NOTHING_RETRIEVED,
    });
  });

  it("returns its results even when the audit write fails", async () => {
    const { deps } = harness({
      values: async () => {
        throw new Error("insert failed");
      },
    });
    await expect(search(deps)).resolves.toHaveLength(3);
  });

  it("surfaces the original error even when the audit write fails", async () => {
    const { deps } = harness({
      search: async () => {
        throw new EmbeddingError("provider down");
      },
      values: () => {
        throw new Error("insert failed");
      },
    });
    await expect(search(deps)).rejects.toBeInstanceOf(EmbeddingError);
  });
});

describe("askQuestion audit", () => {
  it("records a successful answer under the id the client received", async () => {
    const { deps, rows } = harness();
    const result = await ask(deps);
    expect(result).not.toHaveProperty("provenance");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      endpoint: "ask",
      outcome: "ok",
      errorCode: null,
      model: "test-generation-model",
      answerId: result.answerId,
      questionText: QUESTION,
      answerText: ANSWER,
      ...CORPUS_FIELDS,
    });
  });

  it("records the fixed answer and the model on empty retrieval", async () => {
    const { deps, rows } = harness({ search: async () => [] });
    await ask(deps);
    expect(rows[0]).toMatchObject({
      outcome: "ok",
      model: "test-generation-model",
      answerText: EMPTY_ANSWER,
      ...NO_MODEL_PROVENANCE,
      ...NOTHING_RETRIEVED,
    });
  });

  it("writes no row when generation is not configured", async () => {
    const { deps, rows } = harness({ generator: null });
    await expect(ask(deps)).rejects.toThrow();
    expect(rows).toEqual([]);
  });

  it("records a question refusal with nothing retrieved, then rethrows", async () => {
    const { deps, rows } = harness({
      generator: { screen: refusingScreen, answer: vi.fn() },
    });
    await expect(ask(deps)).rejects.toBeInstanceOf(ComplianceError);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      questionHash: "refused",
      outcome: "error",
      errorCode: "COMPLIANCE_VIOLATION",
      answerId: null,
      questionText: null,
      answerText: null,
      ...NO_MODEL_PROVENANCE,
      ...NOTHING_RETRIEVED,
    });
    expect(JSON.stringify(rows[0])).not.toContain("123-45-6789");
  });

  it("keeps the passages handed to a generator that then failed", async () => {
    const { deps, rows } = harness({
      generator: {
        screen: async (_q: string, context: RetrievalResult[]) => context,
        answer: async () => {
          throw new Error("model unreachable: secret-detail");
        },
      },
    });
    await expect(ask(deps)).rejects.toThrow("secret-detail");
    expect(rows[0]).toMatchObject({
      questionHash: sha256(QUESTION),
      outcome: "error",
      errorCode: "INTERNAL_ERROR",
      answerId: null,
      questionText: null,
      answerText: null,
      ...CORPUS_FIELDS,
    });
    expect(rows[0]!.systemPromptSha256).toEqual(expect.any(String));
    expect(JSON.stringify(rows[0])).not.toContain("secret-detail");
  });

  it.each([
    [
      "the generator's own pre-flight",
      new ComplianceError("blocked"),
      "COMPLIANCE_VIOLATION",
      "refused",
    ],
    [
      "the egress policy",
      new EgressError("example.com"),
      "EGRESS_BLOCKED",
      sha256(QUESTION),
    ],
  ])(
    "tells %s apart by code, keeping the ids it was handed",
    async (_label, error, errorCode, questionHash) => {
      const { deps, rows } = harness({
        generator: {
          screen: async (_q: string, context: RetrievalResult[]) => context,
          answer: async () => {
            throw error;
          },
        },
      });
      await expect(ask(deps)).rejects.toBe(error);
      expect(rows[0]).toMatchObject({
        errorCode,
        questionHash,
        ...CORPUS_FIELDS,
      });
    },
  );

  it("returns its answer even when the audit write fails", async () => {
    const { deps } = harness({
      values: async () => {
        throw new Error("insert failed");
      },
    });
    await expect(ask(deps)).resolves.toMatchObject({ answer: ANSWER });
  });

  it("surfaces the original error even when the audit write fails", async () => {
    const original = new Error("model down");
    const { deps } = harness({
      generator: {
        screen: async (_q: string, context: RetrievalResult[]) => context,
        answer: async () => {
          throw original;
        },
      },
      values: () => {
        throw new Error("insert failed");
      },
    });
    await expect(ask(deps)).rejects.toBe(original);
  });
});

describe("askQuestionStream audit", () => {
  /** A generator yielding tokens, reporting when its stream was released. */
  function streaming(opts: { failAfterTokens?: Error } = {}) {
    const state = { released: false };
    const generator = {
      screen: async (_q: string, context: RetrievalResult[]) => context,
      answerStream: async function* () {
        try {
          yield "They owe ";
          yield "nothing [1].";
          if (opts.failAfterTokens) throw opts.failAfterTokens;
        } finally {
          state.released = true;
        }
      },
    };
    return { generator, state };
  }

  it("records the reassembled answer when the stream completes", async () => {
    const { generator } = streaming();
    const { deps, rows } = harness({ generator });
    const events = [];
    for await (const e of stream(deps)) events.push(e);
    const done = events.at(-1) as { type: "done"; answerId: string };
    expect(done).not.toHaveProperty("provenance");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: "ok",
      errorCode: null,
      answerId: done.answerId,
      questionText: QUESTION,
      answerText: ANSWER,
      ...CORPUS_FIELDS,
    });
  });

  it("records the fixed answer and the model on empty retrieval", async () => {
    const { deps, rows } = harness({ search: async () => [] });
    for await (const _ of stream(deps)) void _;
    expect(rows[0]).toMatchObject({
      outcome: "ok",
      model: "test-generation-model",
      answerText: EMPTY_ANSWER,
      ...NO_MODEL_PROVENANCE,
      ...NOTHING_RETRIEVED,
    });
  });

  it("records aborted, with no text, when the client leaves before done", async () => {
    const { generator, state } = streaming();
    const { deps, rows } = harness({ generator });
    const events = stream(deps);
    await events.next();
    await events.return(undefined);
    expect(state.released).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      questionHash: sha256(QUESTION),
      outcome: "aborted",
      errorCode: null,
      answerId: null,
      questionText: null,
      answerText: null,
      ...CORPUS_FIELDS,
    });
    expect(JSON.stringify(rows[0])).not.toContain("They owe");
  });

  it("records ok when the client leaves at the done event", async () => {
    const { generator } = streaming();
    const { deps, rows } = harness({ generator });
    const events = stream(deps);
    let current = await events.next();
    while (!current.done && current.value.type !== "done") {
      current = await events.next();
    }
    await events.return(undefined);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: "ok", answerText: ANSWER });
  });

  it("records error, with no partial answer, when the stream fails after tokens", async () => {
    const failure = new EgressError("example.com");
    const { generator } = streaming({ failAfterTokens: failure });
    const { deps, rows } = harness({ generator });
    const consume = async () => {
      for await (const _ of stream(deps)) void _;
    };
    await expect(consume()).rejects.toBe(failure);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: "error",
      errorCode: "EGRESS_BLOCKED",
      answerId: null,
      answerText: null,
      questionText: null,
      ...CORPUS_FIELDS,
    });
  });

  it("sends no done event and records GENERATION_INCOMPLETE for a stream with no finish reason", async () => {
    const failure = new GenerationIncompleteError();
    const { generator } = streaming({ failAfterTokens: failure });
    const { deps, rows } = harness({ generator });
    const types: string[] = [];
    const consume = async () => {
      for await (const event of stream(deps)) types.push(event.type);
    };
    await expect(consume()).rejects.toBe(failure);
    expect(types).not.toContain("done");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: "error",
      errorCode: "GENERATION_INCOMPLETE",
      answerText: null,
    });
  });

  it("records a refusal before any token, then rethrows", async () => {
    const { deps, rows } = harness({
      generator: { screen: refusingScreen, answerStream: vi.fn() },
    });
    await expect(stream(deps).next()).rejects.toBeInstanceOf(ComplianceError);
    expect(rows[0]).toMatchObject({
      questionHash: "refused",
      errorCode: "COMPLIANCE_VIOLATION",
      ...NOTHING_RETRIEVED,
    });
    expect(JSON.stringify(rows[0])).not.toContain("123-45-6789");
  });

  it("writes no row when generation is not configured", async () => {
    const { deps, rows } = harness({ generator: null });
    await expect(stream(deps).next()).rejects.toThrow();
    expect(rows).toEqual([]);
  });

  it.each([
    ["a number (an old positional argument)", 3],
    ["undefined", undefined],
  ])("refuses %s as the caller and writes no row", async (_label, caller) => {
    const { deps, rows } = harness();
    await expect(stream(deps, caller).next()).rejects.toBeInstanceOf(TypeError);
    expect(rows).toEqual([]);
  });

  it("surfaces the original error even when the audit write fails", async () => {
    const failure = new Error("model down");
    const { generator } = streaming({ failAfterTokens: failure });
    const { deps } = harness({
      generator,
      values: () => {
        throw new Error("insert failed");
      },
    });
    const consume = async () => {
      for await (const _ of stream(deps)) void _;
    };
    await expect(consume()).rejects.toBe(failure);
  });
});
