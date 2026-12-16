import { describe, expect, it, vi } from "vitest";
import type { NewAuditLog } from "@rag/db";
import { recordRetrievalAudit, type RetrievalAuditEvent } from "./audit.js";
import { NO_MODEL_PROVENANCE } from "./consumer-prompts.js";
import type { ServiceDeps } from "./deps.js";

/**
 * What a failed write may log. Under AUDIT_LOG_CONTENT=full the row holds the
 * question and answer, and every text field of the driver's error can echo them.
 */
const QUESTION = "what does client 123-45-6789 owe";
const ANSWER = "They owe nothing [1].";

const EVENT: RetrievalAuditEvent = {
  caller: { principal: { kind: "admin" }, channel: "web" },
  endpoint: "ask",
  question: QUESTION,
  retrieved: [],
  provenance: NO_MODEL_PROVENANCE,
  outcome: "ok",
  answer: ANSWER,
  answerId: "answer-1",
};

/** The shape of drizzle's DrizzleQueryError, wrapping the driver's error. */
function queryError(cause: object) {
  return Object.assign(
    new Error(`Failed query: insert\nparams: ${QUESTION},${ANSWER}`),
    { query: "insert", params: [QUESTION, ANSWER], cause },
  );
}

async function logged(failure: unknown, event = EVENT) {
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  const deps = {
    db: {
      insert: () => ({
        values: async (_row: NewAuditLog) => {
          throw failure;
        },
      }),
    },
    logger,
    embedder: { name: "p", model: "m" },
    auditLogContent: "full",
    generationModel: "g",
    protectedTermHasher: null,
  } as unknown as ServiceDeps;
  recordRetrievalAudit(deps, event);
  await new Promise((r) => setImmediate(r));
  expect(logger.error).toHaveBeenCalledTimes(1);
  const [fields, message] = logger.error.mock.calls[0]!;
  expect(JSON.stringify([fields, message])).not.toContain("123-45-6789");
  expect(JSON.stringify([fields, message])).not.toContain("owe nothing");
  return { fields, message };
}

describe("a failed audit write", () => {
  it("names the Postgres error and the lost row, and no row values", async () => {
    const { fields, message } = await logged(
      queryError(
        Object.assign(new Error(`bad value: ${QUESTION}`), {
          code: "42703",
          detail: `Failing row contains (${QUESTION})`,
        }),
      ),
    );
    expect(message).toBe("audit log failed");
    expect(fields).toMatchObject({
      code: "42703",
      endpoint: "ask",
      outcome: "ok",
      channel: "web",
      errorCode: null,
      answerId: "answer-1",
    });
  });

  it("identifies a failed row by the code it was recording", async () => {
    const { fields } = await logged(
      queryError(Object.assign(new Error("x"), { code: "23505" })),
      {
        ...EVENT,
        outcome: "error",
        error: new Error("hidden"),
      } as RetrievalAuditEvent,
    );
    expect(fields).toMatchObject({
      outcome: "error",
      errorCode: "INTERNAL_ERROR",
      answerId: null,
    });
  });

  it("keeps Postgres's identifiers, which name the schema and not the row", async () => {
    const { fields } = await logged(
      queryError(
        Object.assign(new Error("x"), {
          code: "23502",
          table: "audit_log",
          column: "question_hash",
          constraint: "audit_log_pkey",
        }),
      ),
    );
    expect(fields).toMatchObject({
      table: "audit_log",
      column: "question_hash",
      constraint: "audit_log_pkey",
    });
  });

  it.each([
    "timeout exceeded when trying to connect",
    "Cannot use a pool after calling end on the pool",
    "Connection terminated",
    "Connection terminated unexpectedly",
  ])("reports %s, which has no code to log", async (reason) => {
    const { fields } = await logged(queryError(new Error(reason)));
    expect(fields).toMatchObject({ reason });
  });

  it("keeps an unknown driver message out of the log", async () => {
    const { fields } = await logged(
      queryError(new Error(`value too long for ${QUESTION}`)),
    );
    expect(fields).not.toHaveProperty("reason");
  });

  it("survives a thrown value that is not an Error", async () => {
    const { fields } = await logged(`rejected: ${QUESTION}`);
    expect(fields).toMatchObject({ endpoint: "ask" });
  });
});

describe("a failure while building the row", () => {
  function building(failure: Error) {
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
    const deps = {
      db: {},
      logger,
      auditLogContent: "full",
      get embedder(): never {
        throw failure;
      },
    } as unknown as ServiceDeps;
    expect(() => recordRetrievalAudit(deps, EVENT)).not.toThrow();
    expect(logger.error).toHaveBeenCalledTimes(1);
    return logger.error.mock.calls[0]!;
  }

  it("does not read as a database outage, and says where it broke", () => {
    const [fields, message] = building(new TypeError("no embedder"));
    expect(message).toBe("audit row could not be built");
    expect(fields).toMatchObject({ errorName: "TypeError", endpoint: "ask" });
    expect(fields.frames[0]).toContain("audit");
  });

  it("logs the stack's frames but not its message", () => {
    const [fields, message] = building(new Error(`bad row: ${QUESTION}`));
    expect(JSON.stringify([fields, message])).not.toContain("123-45-6789");
  });
});
