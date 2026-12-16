import { describe, expect, it, vi } from "vitest";
import { EgressPolicy, EmbeddingError } from "@rag/core";
import { OpenAIEmbeddingProvider } from "./openai.js";

type Item = { index: number; embedding: number[] };

function embedder(data: Item[]) {
  const e = new OpenAIEmbeddingProvider({
    apiKey: "k",
    dimensions: 2,
    maxRetries: 0,
    egressPolicy: new EgressPolicy(["api.openai.com"]),
  });
  (
    e as unknown as { client: { embeddings: { create: unknown } } }
  ).client.embeddings.create = vi
    .fn()
    .mockResolvedValue({ data, model: "text-embedding-3-small" });
  return e;
}

describe("OpenAIEmbeddingProvider response checks", () => {
  it("returns vectors in input order when the response is shuffled", async () => {
    const out = await embedder([
      { index: 1, embedding: [2, 0] },
      { index: 0, embedding: [1, 0] },
    ]).embedBatch(["a", "b"]);

    expect(out.map((e) => e.vector[0])).toEqual([1, 2]);
  });

  it("rejects a response with fewer vectors than inputs", async () => {
    await expect(
      embedder([{ index: 0, embedding: [1, 0] }]).embedBatch(["a", "b"]),
    ).rejects.toThrow(/^OpenAI returned 1 embeddings for 2 inputs$/);
  });

  it("rejects a duplicated index", async () => {
    await expect(
      embedder([
        { index: 0, embedding: [1, 0] },
        { index: 0, embedding: [2, 0] },
      ]).embedBatch(["a", "b"]),
    ).rejects.toThrow(/^OpenAI returned an invalid index$/);
  });

  it("rejects a vector of the wrong width", async () => {
    const err = await embedder([{ index: 0, embedding: [1, 0, 0] }])
      .embedBatch(["a"])
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(EmbeddingError);
    expect((err as Error).message).toBe(
      "OpenAI returned a 3-dimension vector, expected 2",
    );
  });
});
