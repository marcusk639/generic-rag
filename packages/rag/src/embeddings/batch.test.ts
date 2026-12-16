import { describe, expect, it, vi } from "vitest";
import { EgressError, EgressPolicy, EmbeddingError } from "@rag/core";
import { embedInBatches, type IndexedVector } from "./batch.js";
import { isRateLimitError, isTransientServerError } from "./retry.js";

const HOST = "https://embed.example.com/v1";
const ALLOW = new EgressPolicy(["embed.example.com"]);
const PROVIDER = { name: "fake", model: "fake-model", dimensions: 2 };

/** A `call` that answers every slice in order with width-2 vectors. */
function inOrder(slice: string[]): Promise<IndexedVector[]> {
  return Promise.resolve(
    slice.map((t, index) => ({ index, vector: [Number(t), 0] })),
  );
}

function run(over: Partial<Parameters<typeof embedInBatches>[0]> = {}) {
  const throttle = vi.fn(<T>(fn: () => Promise<T>) => fn());
  const call = vi.fn(over.call ?? inOrder);
  const result = embedInBatches({
    texts: ["1", "2"],
    batchSize: 10,
    host: HOST,
    egressPolicy: ALLOW,
    throttle,
    retry: { maxRetries: 0, sleep: async () => {} },
    label: "Fake",
    provider: PROVIDER,
    ...over,
    call,
  });
  return { result, throttle, call };
}

async function failure(over: Partial<Parameters<typeof embedInBatches>[0]>) {
  return run(over).result.catch((e: unknown) => e);
}

describe("embedInBatches", () => {
  it("returns [] for no texts without checking egress or calling out", async () => {
    const policy = new EgressPolicy([]);
    const assertAllowed = vi.spyOn(policy, "assertAllowed");
    const { result, throttle, call } = run({ texts: [], egressPolicy: policy });

    await expect(result).resolves.toEqual([]);
    expect(assertAllowed).not.toHaveBeenCalled();
    expect(throttle).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it("refuses a blocked host before any call, with the EgressError unwrapped", async () => {
    const { result, call } = run({ egressPolicy: new EgressPolicy([]) });

    await expect(result).rejects.toBeInstanceOf(EgressError);
    expect(call).not.toHaveBeenCalled();
  });

  it("slices in order and admits each slice through the throttle once", async () => {
    const { result, throttle, call } = run({
      texts: ["1", "2", "3", "4", "5"],
      batchSize: 2,
    });

    const out = await result;
    expect(call.mock.calls.map(([slice]) => slice)).toEqual([
      ["1", "2"],
      ["3", "4"],
      ["5"],
    ]);
    expect(throttle).toHaveBeenCalledTimes(3);
    expect(out.map((e) => e.vector[0])).toEqual([1, 2, 3, 4, 5]);
  });

  it("retries a rate-limited call inside one throttle admission", async () => {
    let attempts = 0;
    const { result, throttle, call } = run({
      retry: { maxRetries: 1, sleep: async () => {} },
      call: (slice) => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(
            Object.assign(new Error("slow"), { status: 429 }),
          );
        }
        return inOrder(slice);
      },
    });

    await expect(result).resolves.toHaveLength(2);
    expect(call).toHaveBeenCalledTimes(2);
    expect(throttle).toHaveBeenCalledTimes(1);
  });

  it("builds each Embedding from the provider identity", async () => {
    await expect(run().result).resolves.toEqual([
      { vector: [1, 0], provider: "fake", model: "fake-model", dimensions: 2 },
      { vector: [2, 0], provider: "fake", model: "fake-model", dimensions: 2 },
    ]);
  });

  it("returns vectors in input order whatever order the response used", async () => {
    const { result } = run({
      texts: ["1", "2", "3"],
      call: () =>
        Promise.resolve([
          { index: 2, vector: [3, 0] },
          { index: 0, vector: [1, 0] },
          { index: 1, vector: [2, 0] },
        ]),
    });

    expect((await result).map((e) => e.vector[0])).toEqual([1, 2, 3]);
  });

  describe("rejects a response that does not match its slice", () => {
    const cases: [string, IndexedVector[], RegExp][] = [
      [
        "too few vectors",
        [{ index: 0, vector: [7, 7] }],
        /^Fake returned 1 embeddings for 2 inputs$/,
      ],
      [
        "a non-integer index",
        [
          { index: 0, vector: [7, 7] },
          { index: 0.5, vector: [7, 7] },
        ],
        /^Fake returned an invalid index$/,
      ],
      [
        "an index out of range",
        [
          { index: 0, vector: [7, 7] },
          { index: 2, vector: [7, 7] },
        ],
        /^Fake returned an invalid index$/,
      ],
      [
        "a duplicate index",
        [
          { index: 0, vector: [7, 7] },
          { index: 0, vector: [7, 7] },
        ],
        /^Fake returned an invalid index$/,
      ],
      [
        "a vector of the wrong width",
        [
          { index: 0, vector: [7, 7] },
          { index: 1, vector: [7, 7, 7] },
        ],
        /^Fake returned a 3-dimension vector, expected 2$/,
      ],
    ];

    it.each(cases)("%s", async (_name, response, message) => {
      const err = await failure({ call: () => Promise.resolve(response) });

      expect(err).toBeInstanceOf(EmbeddingError);
      expect((err as Error).message).toMatch(message);
      expect((err as Error).message).not.toContain("7");
    });

    it("checks width before index within an item", async () => {
      const err = await failure({
        call: () =>
          Promise.resolve([
            { index: 0, vector: [7, 7] },
            { index: 5, vector: [7] },
          ]),
      });

      expect((err as Error).message).toMatch(/1-dimension vector/);
    });

    it("never words a rejection so the retry loop would retry it", async () => {
      // `retryOnRateLimit` classifies on message text as well as status, so a
      // validation message that happened to contain "UNAVAILABLE" or
      // "status 429" would be re-sent instead of failing.
      for (const [, response] of cases) {
        const err = await failure({ call: () => Promise.resolve(response) });
        expect(isRateLimitError(err)).toBe(false);
        expect(isTransientServerError(err)).toBe(false);
      }
    });
  });

  it("passes an EmbeddingError from the call through unchanged", async () => {
    const own = new EmbeddingError("Fake response model did not match");
    const err = await failure({ call: () => Promise.reject(own) });

    expect(err).toBe(own);
  });

  it("wraps any other error with the label, keeping the cause", async () => {
    const boom = new Error("boom");
    const err = await failure({ call: () => Promise.reject(boom) });

    expect(err).toBeInstanceOf(EmbeddingError);
    expect((err as Error).message).toBe("Fake embedding failed: boom");
    expect((err as EmbeddingError).cause).toBe(boom);
  });
});
