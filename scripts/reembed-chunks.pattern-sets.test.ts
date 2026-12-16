import { beforeAll, describe, expect, it, vi } from "vitest";
import { EgressPolicy, loadConfig } from "@rag/core";

// Separate file: the module mock below would otherwise replace the real
// factory for the behavioural tests in reembed-chunks.test.ts.
const createEmbeddingProvider = vi.hoisted(() => vi.fn(() => ({})));
vi.mock("@rag/rag", () => ({ createEmbeddingProvider }));

describe("buildReembedEmbedder pattern sets", () => {
  // Cold import outside the 5s test budget; see reembed-chunks.test.ts.
  beforeAll(async () => {
    await import("./reembed-chunks.js");
  }, 60_000);

  it("passes the deployment's sensitivePatternSets to the embedding factory", async () => {
    const { buildReembedEmbedder } = await import("./reembed-chunks.js");
    const config = loadConfig({
      DATABASE_URL: "postgres://u:p@localhost:5432/db",
      EMBEDDING_PROVIDER: "gemini",
      API_TOKENS: "tok1",
      GEMINI_API_KEY: "k",
      SENSITIVE_PATTERN_SETS: "us-identifiers,us-tax",
    } as NodeJS.ProcessEnv);
    buildReembedEmbedder(config, { egressPolicy: new EgressPolicy([]) });
    expect(createEmbeddingProvider).toHaveBeenCalledTimes(1);
    const opts = (
      createEmbeddingProvider.mock.calls[0] as unknown as [
        unknown,
        { sensitivePatternSets?: string[] },
      ]
    )[1];
    expect(opts.sensitivePatternSets).toEqual(["us-identifiers", "us-tax"]);
  });
});
