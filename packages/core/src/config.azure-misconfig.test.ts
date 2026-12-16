import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { ValidationError } from "./errors.js";

/**
 * Azure OpenAI misconfigurations that must stop startup with an actionable
 * message: one that names the variables to set and the ways out, and never a
 * value.
 */

const BASE = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  API_TOKENS: "tok1",
} as NodeJS.ProcessEnv;

/** A non-Azure deployment that set only its embedding provider. */
const GEMINI = {
  ...BASE,
  EMBEDDING_PROVIDER: "gemini",
  GEMINI_API_KEY: "gemini-secret",
} as NodeJS.ProcessEnv;

const AZURE_CONNECTION = {
  AZURE_OPENAI_ENDPOINT: "https://example-tenant.openai.azure.com",
  AZURE_OPENAI_API_VERSION: "2024-10-21",
} as NodeJS.ProcessEnv;

function thrown(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected a throw");
}

describe("EMBEDDING_PROVIDER empty", () => {
  it("resolves to azure-openai and fails loudly without the AZURE_* variables", () => {
    const err = thrown(() => loadConfig({ ...BASE, EMBEDDING_PROVIDER: "" }));
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain("EMBEDDING_PROVIDER=azure-openai requires");
    for (const name of [
      "AZURE_OPENAI_ENDPOINT",
      "AZURE_OPENAI_EMBEDDING_DEPLOYMENT",
      "AZURE_OPENAI_API_VERSION",
      "AZURE_OPENAI_REGION",
      "AZURE_OPENAI_DEPLOYMENT_TYPE",
    ]) {
      expect(err.message).toContain(name);
    }
  });
});

describe("GENERATION_PROVIDER=azure-openai without its Azure settings", () => {
  // compose.prod.yml defaults GENERATION_PROVIDER to azure-openai, so a
  // gemini/local deployment that sets only EMBEDDING_PROVIDER lands here.
  it("names the missing variables and every way out", () => {
    const err = thrown(() =>
      loadConfig({ ...GEMINI, GENERATION_PROVIDER: "azure-openai" }),
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain("GENERATION_PROVIDER=azure-openai requires");
    expect(err.message).toContain("AZURE_OPENAI_ENDPOINT");
    expect(err.message).toContain("AZURE_OPENAI_API_VERSION");
    // The alternatives: another provider, or empty for search-only.
    expect(err.message).toMatch(/set GENERATION_PROVIDER to another provider/);
    expect(err.message).toContain("GENERATION_PROVIDER= (empty)");
    expect(err.message).toContain("search-only");
    expect(err.message).not.toContain("gemini-secret");
  });

  it("names only the variable that is actually missing", () => {
    const err = thrown(() =>
      loadConfig({
        ...GEMINI,
        GENERATION_PROVIDER: "azure-openai",
        AZURE_OPENAI_ENDPOINT: "https://example-tenant.openai.azure.com",
      }),
    );
    expect(err.message).toContain("AZURE_OPENAI_API_VERSION");
    expect(err.message).not.toMatch(/requires:[^.]*AZURE_OPENAI_ENDPOINT/);
    expect(err.message).not.toContain("example-tenant");
  });
});

describe("GENERATION_PROVIDER=azure-openai in api-key mode without a key", () => {
  const env = {
    ...GEMINI,
    ...AZURE_CONNECTION,
    GENERATION_PROVIDER: "azure-openai",
  } as NodeJS.ProcessEnv;

  it.each([
    ["unset", {}],
    ["empty", { AZURE_OPENAI_API_KEY: "" }],
    ["explicit api-key auth", { AZURE_OPENAI_AUTH: "api-key" }],
  ])(
    "refuses to start (AZURE_OPENAI_API_KEY %s) instead of disabling generation",
    (_label, over) => {
      const err = thrown(() => loadConfig({ ...env, ...over }));
      expect(err).toBeInstanceOf(ValidationError);
      expect(err.message).toContain(
        "GENERATION_PROVIDER=azure-openai requires AZURE_OPENAI_API_KEY, " +
          "or AZURE_OPENAI_AUTH=managed-identity",
      );
      expect(err.message).not.toContain("gemini-secret");
    },
  );

  it("says the same when GENERATION_API_KEY is set but AZURE_OPENAI_API_KEY is not", () => {
    // The old warning said to set GENERATION_API_KEY; doing so must not lead
    // to a second, different error.
    const err = thrown(() =>
      loadConfig({ ...env, GENERATION_API_KEY: "some-generation-key" }),
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain("requires AZURE_OPENAI_API_KEY");
    expect(err.message).not.toContain("some-generation-key");
  });

  it("starts with AZURE_OPENAI_API_KEY", () => {
    const cfg = loadConfig({ ...env, AZURE_OPENAI_API_KEY: "azure-key" });
    expect(cfg.generation?.apiKey).toBe("azure-key");
  });

  it("starts under managed identity with no key", () => {
    const cfg = loadConfig({ ...env, AZURE_OPENAI_AUTH: "managed-identity" });
    expect(cfg.generation?.azure?.auth).toBe("managed-identity");
    expect(cfg.generation?.apiKey).toBeUndefined();
  });
});
