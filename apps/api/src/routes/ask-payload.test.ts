import { describe, expect, it } from "vitest";
import {
  ANSWER_ID,
  CASES,
  type CaseName,
  CITATION_FORM,
  CITATION_INTAKE,
  CITATION_MEMO,
  COMPLIANCE_MESSAGE,
  DISCLAIMER,
  EGRESS_MESSAGE,
  EMPTY_ANSWER,
  expectedCalls,
  expectedRow,
  parseSse,
  REVIEW_STATUS,
  run,
  SANITIZED_RETRIEVED,
} from "./ask-payload.test-harness.js";

/**
 * Pins POST /ask, a wire contract: the COMPLETE JSON body, its
 * raw text (the route has no response schema, so key order is on the wire),
 * the single audit row, and what reached the fakes. Only `answerId` is
 * normalized. The stream half is `ask-stream-payload.test.ts`; both share the
 * cases in `ask-payload.test-harness.ts`.
 */

const answerBody = (
  answer: string,
  citations: unknown[],
  citationWarnings: unknown[] = [],
  retrieved: unknown[] = SANITIZED_RETRIEVED,
) => ({
  answer,
  citations,
  citationWarnings,
  retrieved,
  reviewStatus: REVIEW_STATUS,
  disclaimer: DISCLAIMER,
  answerId: ANSWER_ID,
});
const EMPTY_BODY = answerBody(EMPTY_ANSWER, [], [], []);
const errorBody = (code: string, message: string) => ({
  error: { code, message },
});

const EXPECTED: Record<CaseName, { status: number; body: unknown }> = {
  answered: {
    status: 200,
    body: answerBody("Open the client record [1], then collect the 8879 [3].", [
      CITATION_INTAKE,
      CITATION_FORM,
    ]),
  },
  allowlist: {
    status: 200,
    body: answerBody("The memo [2] says the letter is on file; see [1].", [
      CITATION_INTAKE,
      CITATION_MEMO,
    ]),
  },
  emptyRetrieval: { status: 200, body: EMPTY_BODY },
  belowFloor: { status: 200, body: EMPTY_BODY },
  screenedOut: { status: 200, body: EMPTY_BODY },
  badCitations: {
    status: 200,
    body: answerBody(
      "See [7] for the rest.",
      [],
      [{ kind: "invalid_citation", indices: [7] }, { kind: "uncited_answer" }],
    ),
  },
  refusal: { status: 200, body: answerBody(EMPTY_ANSWER, []) },
  emptyAnswer: {
    status: 200,
    body: answerBody("", [], [{ kind: "uncited_answer" }]),
  },
  compliance: {
    status: 422,
    body: errorBody("COMPLIANCE_VIOLATION", COMPLIANCE_MESSAGE),
  },
  egress: { status: 503, body: errorBody("EGRESS_BLOCKED", EGRESS_MESSAGE) },
  generic: {
    status: 500,
    body: errorBody("INTERNAL_ERROR", "Internal server error"),
  },
  midStream: {
    status: 500,
    body: errorBody("GENERATION_INCOMPLETE", "Internal server error"),
  },
  followUp: {
    status: 200,
    body: answerBody("Next, file the letter [1].", [CITATION_INTAKE]),
  },
  notConfigured: {
    status: 503,
    body: errorBody(
      "GENERATION_NOT_CONFIGURED",
      "Generation is not configured. Set GENERATION_PROVIDER and GENERATION_MODEL to enable ask.",
    ),
  },
};

const syncAnswerId = (raw: string) =>
  (JSON.parse(raw) as { answerId?: string }).answerId;

const doneAnswerId = (raw: string) => {
  const done = parseSse(raw).find((e) => e.event === "done");
  return (done?.data as { answerId?: string } | undefined)?.answerId;
};

const NAMES = Object.keys(CASES) as CaseName[];

describe("POST /ask — complete payload", () => {
  it.each(NAMES)("%s", async (name) => {
    const c = CASES[name];
    const expected = EXPECTED[name];
    const res = await run(c, "/ask", syncAnswerId);

    expect(res.status).toBe(expected.status);
    expect(res.contentType).toBe("application/json; charset=utf-8");
    expect(JSON.parse(res.raw)).toEqual(expected.body);
    expect(res.raw).toBe(JSON.stringify(expected.body));
    expect(res.rows).toEqual(c.row ? [expectedRow(c.row)] : []);
    expect(res.calls).toEqual(expectedCalls(c, "sync"));
  });
});

/**
 * For a generator whose `answer()` and `answerStream()` agree, the sync body
 * equals the stream's `done` fields plus its concatenated tokens as `answer`,
 * and both write the same audit row. Run over every case `/ask` answers with 200.
 */
describe("POST /ask equals POST /ask/stream drained", () => {
  const answeredNames = NAMES.filter((n) => EXPECTED[n].status === 200);

  it.each(answeredNames)("%s", async (name) => {
    const c = CASES[name];
    const sync = await run(c, "/ask", syncAnswerId);
    const stream = await run(c, "/ask/stream", doneAnswerId);

    const events = parseSse(stream.raw);
    const tokens = events
      .filter((e) => e.event === "token")
      .map((e) => e.data as string)
      .join("");
    const done = events.find((e) => e.event === "done");
    expect(events.at(-1)).toBe(done);
    const drained = { answer: tokens, ...(done!.data as object) };

    expect(JSON.parse(sync.raw)).toEqual(drained);
    expect(sync.raw).toBe(JSON.stringify(drained));
    expect(sync.rows).toEqual(stream.rows);
  });
});
