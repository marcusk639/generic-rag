import { describe, expect, it } from "vitest";
import {
  ADMIN_SCOPE,
  ComplianceError,
  type EmbeddingProvider,
} from "@rag/core";
import { withQuerySensitiveScreen } from "@rag/rag";
import { searchDocuments } from "./search.js";
import type { ServiceDeps } from "./deps.js";
import { ADMIN_CALLER } from "./ask.test-harness.js";

describe("searchDocuments with no generator configured", () => {
  it("still screens the query before a hosted embedder", async () => {
    const calls: string[] = [];
    const inner: EmbeddingProvider = {
      name: "fake",
      model: "fake",
      dimensions: 3,
      embed: async (t) => (calls.push(t), [0, 0, 0]),
      embedBatch: async (ts) => (calls.push(...ts), ts.map(() => [0, 0, 0])),
      embedQuery: async (t) => (calls.push(t), [0, 0, 0]),
    };
    const embedder = withQuerySensitiveScreen(inner);
    const deps = {
      db: {},
      queue: {},
      generator: null,
      retriever: {
        search: async (q: { query: string }) => {
          await embedder.embedQuery!(q.query);
          return [];
        },
      },
      logger: { error: () => {}, warn: () => {}, info: () => {} },
    } as unknown as ServiceDeps;

    await expect(
      searchDocuments(
        deps,
        { query: "123-45-6789" },
        8,
        ADMIN_SCOPE,
        ADMIN_CALLER,
      ),
    ).rejects.toBeInstanceOf(ComplianceError);
    expect(calls).toEqual([]);
  });
});
