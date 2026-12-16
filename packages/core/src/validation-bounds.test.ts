import { describe, expect, it } from "vitest";
import {
  conversationHistorySchema,
  filterSchema,
  MAX_FILTER_KEYS,
  MAX_FILTER_VALUES_PER_KEY,
  MAX_HISTORY_TURNS,
  MAX_SOURCE_IDS,
  sourceIdsSchema,
} from "./validation.js";

// zod <4.6.6 validates every element of an array (and every entry of a record)
// before a .max()/.refine() bound rejects it, collecting one issue per failing
// element, so an oversized request body cost memory proportional to its length
// (GHSA-mrhx-c7xc-m3w5). These tests pin that a rejected oversized input yields
// a small, bounded issue list rather than one issue per element, on any zod.
const HUGE = 200_000;
const UUID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

function issueCount(result: {
  success: boolean;
  error?: { issues: unknown[] };
}): number {
  expect(result.success).toBe(false);
  return result.error?.issues.length ?? 0;
}

describe("sourceIdsSchema", () => {
  it("accepts up to MAX_SOURCE_IDS uuids", () => {
    const ids = Array.from({ length: MAX_SOURCE_IDS }, () => UUID);
    expect(sourceIdsSchema.parse(ids)).toEqual(ids);
  });

  it("rejects MAX_SOURCE_IDS + 1 ids", () => {
    const ids = Array.from({ length: MAX_SOURCE_IDS + 1 }, () => UUID);
    expect(sourceIdsSchema.safeParse(ids).success).toBe(false);
  });

  it("rejects a non-uuid and a non-array", () => {
    expect(sourceIdsSchema.safeParse(["not-a-uuid"]).success).toBe(false);
    expect(sourceIdsSchema.safeParse(UUID).success).toBe(false);
  });

  it("bounds the issue list for a huge array of invalid ids", () => {
    const n = issueCount(sourceIdsSchema.safeParse(new Array(HUGE).fill(1)));
    expect(n).toBeLessThanOrEqual(MAX_SOURCE_IDS + 2);
  });
});

describe("filterSchema bounds", () => {
  it("bounds the issue list for a huge number of keys", () => {
    const filter = Object.fromEntries(
      Array.from({ length: HUGE }, (_, i) => [`k${i}`, 1]),
    );
    const n = issueCount(filterSchema.safeParse(filter));
    expect(n).toBeLessThanOrEqual(MAX_FILTER_KEYS + 2);
  });

  it("bounds the issue list for a huge value array under one key", () => {
    const n = issueCount(
      filterSchema.safeParse({ tag: new Array(HUGE).fill(1) }),
    );
    // union: string branch (1 issue) + bounded array branch
    expect(n).toBeLessThanOrEqual(MAX_FILTER_VALUES_PER_KEY + 4);
  });

  it("still accepts exactly MAX_FILTER_KEYS keys", () => {
    const filter = Object.fromEntries(
      Array.from({ length: MAX_FILTER_KEYS }, (_, i) => [`k${i}`, "v"]),
    );
    expect(filterSchema.parse(filter)).toEqual(filter);
  });
});

describe("conversationHistorySchema bounds", () => {
  it("bounds the issue list for a huge history of invalid turns", () => {
    const n = issueCount(
      conversationHistorySchema.safeParse(new Array(HUGE).fill(1)),
    );
    expect(n).toBeLessThanOrEqual(MAX_HISTORY_TURNS + 2);
  });
});

// Truncation must never turn rejection into acceptance: a huge input made
// entirely of VALID elements is still rejected, with the one bound issue.
describe("huge valid inputs are rejected, not truncated and accepted", () => {
  it("sourceIds: HUGE valid uuids give a single too_big issue", () => {
    const result = sourceIdsSchema.safeParse(
      Array.from({ length: HUGE }, () => UUID),
    );
    expect(issueCount(result)).toBe(1);
    expect(result.error?.issues[0]).toMatchObject({
      code: "too_big",
      path: [],
    });
  });

  it("filter: HUGE valid values under one key are rejected", () => {
    const result = filterSchema.safeParse({
      k: Array.from({ length: HUGE }, () => "v"),
    });
    expect(issueCount(result)).toBe(1);
    // The value is a union (string | bounded array). zod 3 surfaces the array
    // branch's too_big directly; zod 4 reports one invalid_union issue with
    // the branch errors nested. Either way a too_big must be among them.
    expect(JSON.stringify(result.error?.issues)).toContain('"too_big"');
  });

  it("history: HUGE valid turns give a single too_big issue", () => {
    const result = conversationHistorySchema.safeParse(
      Array.from({ length: HUGE }, () => ({ role: "user", content: "x" })),
    );
    expect(issueCount(result)).toBe(1);
    expect(result.error?.issues[0]).toMatchObject({ code: "too_big" });
  });

  it("filter: a HUGE array or null is rejected with one issue", () => {
    expect(issueCount(filterSchema.safeParse(new Array(HUGE).fill(1)))).toBe(1);
    expect(filterSchema.safeParse(null).success).toBe(false);
  });
});
