import { describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { loadConfig } from "@rag/core";

/**
 * Wiring, not behaviour: the one screen buildCoreDeps builds must reach the
 * generator. `GeneratorOptions.contentScreen` is optional, so dropping it would
 * compile and leave /ask unscreened while /search stayed screened.
 */
const { createGeneratorMock } = vi.hoisted(() => ({
  createGeneratorMock: vi.fn(() => ({ screen: vi.fn(), answer: vi.fn() })),
}));

vi.mock("@rag/db", () => ({
  createDb: () => ({ db: {}, close: async () => {} }),
  pgSslOption: () => undefined,
  databaseAuthFor: () => ({ kind: "password" }),
}));
vi.mock("@rag/ingestion", () => ({
  createQueue: async () => ({ stop: async () => {} }),
}));
vi.mock("@rag/rag", () => ({
  createEmbeddingProvider: () => ({
    name: "stub",
    model: "stub",
    dimensions: 768,
  }),
  createObjectStore: () => null,
  createAuditLogSink: () => null,
  createReranker: () => null,
  Retriever: class {},
  createGenerator: createGeneratorMock,
}));

const silent = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

describe("buildCoreDeps — content screen wiring", () => {
  it("hands the same content screen to the generator that it returns", async () => {
    const { buildCoreDeps } = await import("./index.js");
    const config = loadConfig({
      DATABASE_URL: "postgres://u:p@localhost:5432/db",
      EMBEDDING_PROVIDER: "gemini",
      API_TOKENS: "tok1",
      GENERATION_PROVIDER: "gemini",
      GENERATION_MODEL: "gemini-2.5-flash",
      GENERATION_API_KEY: "test-key",
    } as NodeJS.ProcessEnv);

    const deps = await buildCoreDeps(config, silent);

    expect(createGeneratorMock).toHaveBeenCalledOnce();
    const opts = (createGeneratorMock.mock.calls[0] as unknown[])[0] as {
      contentScreen?: unknown;
    };
    expect(opts.contentScreen).toBeDefined();
    expect(opts.contentScreen).toBe(deps.contentScreen);
  });
});
