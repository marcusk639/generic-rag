import { describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE, ComplianceError, type RetrievalResult } from "@rag/core";
import type { NewAuditLog } from "@rag/db";
import { askQuestion, askQuestionStream } from "./ask.js";
import {
  ADMIN_CALLER,
  auditDb,
  DEFAULT_TOP_K,
  makeDeps,
  retrievalResult,
} from "./ask.test-harness.js";
import type { ServiceDeps } from "./deps.js";
import { searchDocuments } from "./search.js";

/**
 * `audit_log.screened_out_count`: how many passages screening removed when it
 * ran, `0` when it ran and removed nothing (empty retrieval included), and
 * `null` when it never ran. An ask refused because every passage was dropped
 * records the full context length.
 */

/** The SSA-voided specimen SSN; identifying, so it drops under `block`. */
const SSN = "078-05-1120";
const QUESTION = "how do I open a client record";

const passage = (id: string, text = `text ${id}`): RetrievalResult => ({
  ...retrievalResult(id),
  text,
});
const CLEAN = [passage("a"), passage("b"), passage("c")];

const flush = () => new Promise((r) => setImmediate(r));

function deps(
  over: {
    corpus?: RetrievalResult[];
    generator?: Partial<NonNullable<ServiceDeps["generator"]>> | null;
  } = {},
) {
  const { db, rows } = auditDb();
  const generator =
    over.generator === null
      ? null
      : ({
          screen: async (_q: string, context: RetrievalResult[]) => context,
          answer: async () => ({ answer: "Answer [1].", citations: [] }),
          answerStream: async function* () {
            yield "Answer [1].";
          },
          ...over.generator,
        } as unknown as ServiceDeps["generator"]);
  const d = makeDeps({
    generator,
    search: vi.fn(async () => over.corpus ?? CLEAN),
  });
  return { deps: { ...d, db }, rows };
}

async function counted(rows: NewAuditLog[]) {
  await flush();
  expect(rows).toHaveLength(1);
  return rows[0]!.screenedOutCount;
}

const ask = (d: ServiceDeps) =>
  askQuestion(
    d,
    { question: QUESTION },
    DEFAULT_TOP_K,
    ADMIN_SCOPE,
    null,
    ADMIN_CALLER,
  );

async function drain(d: ServiceDeps) {
  for await (const _ of askQuestionStream(
    d,
    { question: QUESTION },
    DEFAULT_TOP_K,
    ADMIN_SCOPE,
    null,
    ADMIN_CALLER,
  ));
}

const search = (d: ServiceDeps, query = "open a client record") =>
  searchDocuments(d, { query }, DEFAULT_TOP_K, ADMIN_SCOPE, ADMIN_CALLER);

describe("screened_out_count on search", () => {
  it("records how many results the screen removed", async () => {
    const { deps: d, rows } = deps({
      corpus: [passage("ssn", `SSN ${SSN}`), ...CLEAN],
    });
    await search(d);
    expect(await counted(rows)).toBe(1);
    expect(rows[0]!.retrievedCount).toBe(3);
  });

  it("records 0 when nothing was removed, including an empty retrieval", async () => {
    for (const corpus of [CLEAN, []]) {
      const { deps: d, rows } = deps({ corpus });
      await search(d);
      expect(await counted(rows)).toBe(0);
    }
  });

  it("records null when the query was refused before screening ran", async () => {
    const { deps: d, rows } = deps();
    await expect(search(d, `SSN ${SSN}`)).rejects.toBeInstanceOf(
      ComplianceError,
    );
    expect(await counted(rows)).toBeNull();
  });
});

describe.each([
  ["askQuestion", ask],
  ["askQuestionStream", drain],
] as const)("screened_out_count on %s", (_name, run) => {
  it("records how many passages the generator's screen removed", async () => {
    const { deps: d, rows } = deps({
      generator: { screen: async (_q, context) => context.slice(2) },
    });
    await run(d);
    expect(await counted(rows)).toBe(2);
    expect(rows[0]!.retrievedCount).toBe(1);
  });

  it("records 0 on empty retrieval, which short-circuits before the screen", async () => {
    const screen = vi.fn((_q: string, context: RetrievalResult[]) => context);
    const { deps: d, rows } = deps({ corpus: [], generator: { screen } });
    await run(d);
    // Only the question screen ran: no passage was there to screen.
    expect(screen.mock.calls.map((c) => c[1].length)).toEqual([0]);
    expect(await counted(rows)).toBe(0);
  });

  it("records the full context length when every passage was dropped", async () => {
    const { deps: d, rows } = deps({
      generator: {
        screen: async (_q, context) => {
          if (context.length === 0) return context;
          throw new ComplianceError("every retrieved passage dropped");
        },
      },
    });
    await expect(run(d)).rejects.toBeInstanceOf(ComplianceError);
    expect(await counted(rows)).toBe(3);
    expect(rows[0]).toMatchObject({
      outcome: "error",
      errorCode: "COMPLIANCE_VIOLATION",
    });
  });

  it("records null when the question was refused before retrieval (A1)", async () => {
    const { deps: d, rows } = deps({
      generator: {
        screen: async () => {
          throw new ComplianceError("question refused");
        },
      },
    });
    await expect(run(d)).rejects.toBeInstanceOf(ComplianceError);
    expect(await counted(rows)).toBeNull();
  });

  it("records null when the passage screen fails for another reason", async () => {
    const { deps: d, rows } = deps({
      generator: {
        screen: async (_q, context) => {
          if (context.length === 0) return context;
          throw new Error("scanner crashed");
        },
      },
    });
    await expect(run(d)).rejects.toThrow("scanner crashed");
    expect(await counted(rows)).toBeNull();
  });

  it("records the screen's own count, not the context length, when the generation pre-flight refuses (A5)", async () => {
    const preFlight = () => {
      throw new ComplianceError("pre-flight refused");
    };
    const { deps: d, rows } = deps({
      generator: {
        screen: async (_q, context) => context.slice(1),
        answer: preFlight,
        answerStream: async function* () {
          preFlight();
        },
      },
    });
    await expect(run(d)).rejects.toBeInstanceOf(ComplianceError);
    expect(await counted(rows)).toBe(1);
  });
});
