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
  type SseEvent,
  serializeSse,
} from "./ask-payload.test-harness.js";

/**
 * Pins POST /ask/stream, a wire contract: the COMPLETE event
 * list and its exact text (`pumpAskStream` writes an explicit field list, so
 * `done` carries no `answer`), the single audit row, and what reached the
 * fakes. Only `answerId` is normalized. The sync half and the parity check are
 * in `ask-payload.test.ts`.
 */

const token = (data: string): SseEvent => ({ event: "token", data });
const done = (
  citations: unknown[],
  citationWarnings: unknown[] = [],
  retrieved: unknown[] = SANITIZED_RETRIEVED,
): SseEvent => ({
  event: "done",
  data: {
    citations,
    citationWarnings,
    retrieved,
    reviewStatus: REVIEW_STATUS,
    disclaimer: DISCLAIMER,
    answerId: ANSWER_ID,
  },
});
const error = (data: Record<string, string>): SseEvent => ({
  event: "error",
  data,
});
const GENERIC = error({ message: "Generation failed." });
const EMPTY_STREAM = [token(EMPTY_ANSWER), done([], [], [])];

type Expected =
  { sse: SseEvent[] } | { status: number; json: Record<string, unknown> };

const EXPECTED: Record<CaseName, Expected> = {
  answered: {
    sse: [
      token("Open the client record [1], "),
      token("then collect the 8879 [3]."),
      done([CITATION_INTAKE, CITATION_FORM]),
    ],
  },
  allowlist: {
    sse: [
      token("The memo [2] says the letter "),
      token("is on file; see [1]."),
      done([CITATION_INTAKE, CITATION_MEMO]),
    ],
  },
  emptyRetrieval: { sse: EMPTY_STREAM },
  belowFloor: { sse: EMPTY_STREAM },
  screenedOut: { sse: EMPTY_STREAM },
  badCitations: {
    sse: [
      token("See [7] "),
      token("for the rest."),
      done(
        [],
        [
          { kind: "invalid_citation", indices: [7] },
          { kind: "uncited_answer" },
        ],
      ),
    ],
  },
  refusal: {
    sse: [
      token("The available documents do not contain "),
      token("enough information to answer that."),
      done([]),
    ],
  },
  // The generator's one empty chunk is not forwarded as a token.
  emptyAnswer: { sse: [done([], [{ kind: "uncited_answer" }])] },
  compliance: {
    sse: [error({ code: "COMPLIANCE_VIOLATION", message: COMPLIANCE_MESSAGE })],
  },
  egress: { sse: [error({ code: "EGRESS_BLOCKED", message: EGRESS_MESSAGE })] },
  generic: { sse: [GENERIC] },
  // The partial tokens already reached the client; then the generic error.
  midStream: {
    sse: [token("Open the client "), token("record [1]"), GENERIC],
  },
  followUp: {
    sse: [token("Next, file the letter [1]."), done([CITATION_INTAKE])],
  },
  // Rejected before the reply is hijacked, so the central error handler
  // still answers with a JSON envelope.
  notConfigured: {
    status: 503,
    json: {
      error: {
        code: "GENERATION_NOT_CONFIGURED",
        message:
          "Generation is not configured. Set GENERATION_PROVIDER and GENERATION_MODEL to enable ask.",
      },
    },
  },
};

const doneAnswerId = (raw: string) => {
  if (!raw.startsWith("event: ")) return undefined;
  const event = parseSse(raw).find((e) => e.event === "done");
  return (event?.data as { answerId?: string } | undefined)?.answerId;
};

const NAMES = Object.keys(CASES) as CaseName[];

describe("POST /ask/stream — complete event list", () => {
  it.each(NAMES)("%s", async (name) => {
    const c = CASES[name];
    const expected = EXPECTED[name];
    const res = await run(c, "/ask/stream", doneAnswerId);

    if ("sse" in expected) {
      expect(res.status).toBe(200);
      expect(res.contentType).toBe("text/event-stream");
      expect(parseSse(res.raw)).toEqual(expected.sse);
      expect(res.raw).toBe(serializeSse(expected.sse));
    } else {
      expect(res.status).toBe(expected.status);
      expect(res.contentType).toBe("application/json; charset=utf-8");
      expect(res.raw).toBe(JSON.stringify(expected.json));
    }
    expect(res.rows).toEqual(c.row ? [expectedRow(c.row)] : []);
    expect(res.calls).toEqual(expectedCalls(c, "stream"));
  });
});
