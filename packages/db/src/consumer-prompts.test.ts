import { describe, expect, it } from "vitest";
import {
  ifMatchSatisfied,
  isActivePromptConflict,
} from "./consumer-prompts.js";
import { logAskEvent, type AskEventRow } from "./audit-log.js";
import type { Db } from "./client.js";

/**
 * Pure pieces of the consumer-prompt queries. The lock, the transaction and
 * the partial unique index need a real Postgres and are covered in
 * `consumer-prompts.live.test.ts` (TEST_DATABASE_URL).
 */
describe("ifMatchSatisfied", () => {
  it.each([
    [undefined, null, true],
    [undefined, "a", true],
    [{ kind: "any" } as const, null, false],
    [{ kind: "any" } as const, "a", true],
    [{ kind: "ids", ids: ["a", "b"] } as const, "b", true],
    [{ kind: "ids", ids: ["a"] } as const, "b", false],
    [{ kind: "ids", ids: ["a"] } as const, null, false],
  ])("%j against %j → %s", (pre, active, expected) => {
    expect(ifMatchSatisfied(pre, active)).toBe(expected);
  });
});

describe("isActivePromptConflict", () => {
  it("recognises a unique violation of the active-row index, wrapped or not", () => {
    const pg = { code: "23505", constraint: "consumer_prompts_active_unique" };
    expect(isActivePromptConflict(pg)).toBe(true);
    expect(isActivePromptConflict({ message: "wrapped", cause: pg })).toBe(
      true,
    );
  });

  it("does not swallow other errors", () => {
    expect(isActivePromptConflict({ code: "23505", constraint: "other" })).toBe(
      false,
    );
    expect(isActivePromptConflict({ code: "23514" })).toBe(false);
    expect(isActivePromptConflict(new Error("boom"))).toBe(false);
    expect(isActivePromptConflict(undefined)).toBe(false);
  });
});

describe("logAskEvent provenance columns", () => {
  it("writes consumerId, consumerPromptId and systemPromptSha256", async () => {
    const inserted: unknown[] = [];
    const db = {
      insert: () => ({
        values: async (v: unknown) => {
          inserted.push(v);
        },
      }),
    } as unknown as Db;
    const row: AskEventRow = {
      principalKind: "scoped",
      principalSources: ["s"],
      principalSubject: null,
      questionHash: "h",
      channel: "api",
      model: "m",
      embeddingProvider: "p",
      embeddingModel: "e",
      sourceIds: [],
      chunkIds: [],
      docIds: [],
      retrievedCount: 0,
      endpoint: "ask",
      topScore: null,
      answerId: "a",
      questionText: null,
      answerText: null,
      consumerId: "web",
      consumerPromptId: "00000000-0000-0000-0000-000000000001",
      sourcePromptId: null,
      systemPromptSha256: "f".repeat(64),
      outcome: "ok",
      errorCode: null,
      screenedOutCount: null,
    };
    await logAskEvent(db, row);
    expect(inserted[0]).toMatchObject({
      consumerId: "web",
      consumerPromptId: "00000000-0000-0000-0000-000000000001",
      sourcePromptId: null,
      systemPromptSha256: "f".repeat(64),
    });
  });
});
