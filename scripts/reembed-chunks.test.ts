import { beforeAll, describe, expect, it, vi } from "vitest";
import { ComplianceError, EgressPolicy, loadConfig } from "@rag/core";
import type { Config } from "@rag/core";

const BASE_ENV = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  EMBEDDING_PROVIDER: "gemini",
  API_TOKENS: "tok1",
} as NodeJS.ProcessEnv;

const AZURE_ENV = {
  ...BASE_ENV,
  EMBEDDING_PROVIDER: "azure-openai",
  AZURE_OPENAI_ENDPOINT: "https://example-tenant.openai.azure.com",
  AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "emb-large",
  AZURE_OPENAI_API_VERSION: "2024-10-21",
  AZURE_OPENAI_API_KEY: "k",
  AZURE_OPENAI_REGION: "eastus2",
  AZURE_OPENAI_DEPLOYMENT_TYPE: "standard",
} as NodeJS.ProcessEnv;

describe("buildReembedEmbedder", () => {
  // Load the module (and its @rag/rag graph) once, outside any test's 5s
  // budget: a cold import under a full-workspace test run can exceed it.
  beforeAll(async () => {
    await import("./reembed-chunks.js");
  }, 60_000);

  it("refuses gemini under strict mode", async () => {
    const { buildReembedEmbedder } = await import("./reembed-chunks.js");
    // Built directly: loadConfig(strict) would need compliance files.
    const config: Config = {
      ...loadConfig({ ...BASE_ENV, GEMINI_API_KEY: "k" }),
      complianceMode: "strict",
    };
    expect(() =>
      buildReembedEmbedder(config, { egressPolicy: new EgressPolicy([]) }),
    ).toThrow(ComplianceError);
  });

  it("builds azure-openai outside strict mode", async () => {
    const { buildReembedEmbedder } = await import("./reembed-chunks.js");
    const config = loadConfig({ ...AZURE_ENV });
    const embedder = buildReembedEmbedder(config, {
      egressPolicy: new EgressPolicy(["example-tenant.openai.azure.com"]),
    });
    expect(typeof embedder.embed).toBe("function");
  });

  // A fresh evaluation, not the copy beforeAll cached: without resetModules
  // this import would return the cached module and prove nothing. If main
  // ran, loadConfig would fail on the missing DATABASE_URL and main's catch
  // would call process.exit, which the spy records.
  it("importing the module does not run main", async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      vi.resetModules();
      const fresh = await import("./reembed-chunks.js");
      expect(typeof fresh.buildReembedEmbedder).toBe("function");
      // Let a rejected main() reach its catch before asserting.
      await new Promise((resolve) => setImmediate(resolve));
      expect(exit).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
      error.mockRestore();
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
  }, 60_000);
});
