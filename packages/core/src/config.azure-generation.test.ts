import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { ValidationError } from "./errors.js";

/**
 * Azure OpenAI is the default for both embeddings and generation. Every
 * deployment runs on Azure; Gemini/OpenAI/Claude/local stay selectable.
 */

const BASE = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  API_TOKENS: "tok1",
} as NodeJS.ProcessEnv;

const AZURE = {
  ...BASE,
  AZURE_OPENAI_ENDPOINT: "https://example-tenant.openai.azure.com",
  AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "emb-large",
  AZURE_OPENAI_API_VERSION: "2024-10-21",
  AZURE_OPENAI_REGION: "eastus2",
  AZURE_OPENAI_DEPLOYMENT_TYPE: "standard",
  AZURE_OPENAI_API_KEY: "azure-key",
} as NodeJS.ProcessEnv;

const AZURE_GEN = {
  ...AZURE,
  GENERATION_PROVIDER: "azure-openai",
  GENERATION_MODEL: "gpt-5.4-mini",
} as NodeJS.ProcessEnv;

function thrown(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected a throw");
}

describe("default embedding provider", () => {
  it("is azure-openai when EMBEDDING_PROVIDER is unset", () => {
    const cfg = loadConfig(AZURE);
    expect(cfg.embedding.provider).toBe("azure-openai");
    expect(cfg.embedding.model).toBe("text-embedding-3-large");
    expect(cfg.embedding.apiKey).toBe("azure-key");
  });

  it("fails loud, naming the missing Azure variables, when nothing is configured", () => {
    const err = thrown(() => loadConfig(BASE));
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain("EMBEDDING_PROVIDER=azure-openai requires");
    expect(err.message).toContain("AZURE_OPENAI_ENDPOINT");
  });

  it("still honours an explicit non-Azure provider", () => {
    const cfg = loadConfig({
      ...BASE,
      EMBEDDING_PROVIDER: "gemini",
      GEMINI_API_KEY: "g",
    });
    expect(cfg.embedding.provider).toBe("gemini");
    expect(cfg.embedding.azure).toBeUndefined();
  });
});

describe("GENERATION_PROVIDER=azure-openai", () => {
  it("builds azure generation settings from the shared AZURE_OPENAI_* variables", () => {
    const cfg = loadConfig(AZURE_GEN);
    expect(cfg.generation?.provider).toBe("azure-openai");
    expect(cfg.generation?.model).toBe("gpt-5.4-mini");
    expect(cfg.generation?.azure).toEqual({
      endpoint: "https://example-tenant.openai.azure.com",
      // Deployment defaults to the model name.
      deployment: "gpt-5.4-mini",
      apiVersion: "2024-10-21",
      auth: "api-key",
    });
  });

  it("carries AZURE_OPENAI_APPROVAL_FILE for the strict generation gate", () => {
    const cfg = loadConfig({
      ...AZURE_GEN,
      AZURE_OPENAI_APPROVAL_FILE: "records/azure.json",
    });
    expect(cfg.generation?.azure?.approvalFile).toBe("records/azure.json");
    expect(loadConfig(AZURE_GEN).generation?.azure).not.toHaveProperty(
      "approvalFile",
    );
  });

  it("uses AZURE_OPENAI_GENERATION_DEPLOYMENT when set", () => {
    const cfg = loadConfig({
      ...AZURE_GEN,
      AZURE_OPENAI_GENERATION_DEPLOYMENT: "chat-prod",
    });
    expect(cfg.generation?.azure?.deployment).toBe("chat-prod");
  });

  it("falls back to AZURE_OPENAI_API_KEY — the key of the host generation calls", () => {
    expect(loadConfig(AZURE_GEN).generation?.apiKey).toBe("azure-key");
  });

  it("accepts GENERATION_API_KEY equal to AZURE_OPENAI_API_KEY", () => {
    const cfg = loadConfig({ ...AZURE_GEN, GENERATION_API_KEY: "azure-key" });
    expect(cfg.generation?.apiKey).toBe("azure-key");
  });

  it("refuses a GENERATION_API_KEY that differs from AZURE_OPENAI_API_KEY", () => {
    // A leftover Gemini/OpenAI key would otherwise be sent to the Azure host.
    const err = thrown(() =>
      loadConfig({ ...AZURE_GEN, GENERATION_API_KEY: "gemini-key" }),
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain("GENERATION_API_KEY");
    expect(err.message).not.toContain("gemini-key");
    expect(err.message).not.toContain("azure-key");
  });

  it("refuses any GENERATION_API_KEY under managed identity", () => {
    const err = thrown(() =>
      loadConfig({
        ...AZURE_GEN,
        AZURE_OPENAI_API_KEY: "",
        AZURE_OPENAI_AUTH: "managed-identity",
        GENERATION_API_KEY: "stray-key",
      }),
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain("managed-identity");
    expect(err.message).not.toContain("stray-key");
  });

  it("does not read AZURE_OPENAI_API_KEY for a non-Azure generation provider", () => {
    const cfg = loadConfig({
      ...AZURE,
      GENERATION_PROVIDER: "claude",
      GENERATION_MODEL: "claude-sonnet-5-5",
    });
    expect(cfg.generation?.apiKey).toBeUndefined();
    expect(cfg.generation?.azure).toBeUndefined();
  });

  it("carries managed-identity auth and the user-assigned client id", () => {
    const cfg = loadConfig({
      ...AZURE_GEN,
      AZURE_OPENAI_API_KEY: "",
      AZURE_OPENAI_AUTH: "managed-identity",
      AZURE_CLIENT_ID: "client-guid",
    });
    expect(cfg.generation?.azure?.auth).toBe("managed-identity");
    expect(cfg.generation?.azure?.managedIdentityClientId).toBe("client-guid");
  });

  it("defaults the output ceiling to 16000 — reasoning tokens share it", () => {
    expect(loadConfig(AZURE_GEN).generation?.maxOutputTokens).toBe(16_000);
    expect(
      loadConfig({ ...AZURE_GEN, GENERATION_MAX_OUTPUT_TOKENS: "4096" })
        .generation?.maxOutputTokens,
    ).toBe(4096);
  });

  it("works beside a non-Azure embedding provider", () => {
    const cfg = loadConfig({
      ...AZURE_GEN,
      EMBEDDING_PROVIDER: "local",
      HF_CACHE_DIR: "/models",
    });
    expect(cfg.embedding.provider).toBe("local");
    expect(cfg.generation?.azure?.endpoint).toBe(
      "https://example-tenant.openai.azure.com",
    );
  });

  it.each([
    ["AZURE_OPENAI_ENDPOINT", { AZURE_OPENAI_ENDPOINT: "" }],
    ["AZURE_OPENAI_API_VERSION", { AZURE_OPENAI_API_VERSION: "" }],
  ])("requires %s, naming it but no value", (name, override) => {
    const err = thrown(() =>
      loadConfig({
        ...AZURE_GEN,
        EMBEDDING_PROVIDER: "local",
        HF_CACHE_DIR: "/models",
        ...override,
      }),
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain(name);
    expect(err.message).not.toContain("azure-key");
  });

  it("rejects an http endpoint", () => {
    const err = thrown(() =>
      loadConfig({
        ...AZURE_GEN,
        EMBEDDING_PROVIDER: "local",
        HF_CACHE_DIR: "/models",
        AZURE_OPENAI_ENDPOINT: "http://example-tenant.openai.azure.com",
      }),
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain("https");
  });

  it("rejects GENERATION_BASE_URL — the Azure endpoint is the host", () => {
    const err = thrown(() =>
      loadConfig({
        ...AZURE_GEN,
        GENERATION_BASE_URL: "http://localhost:1/v1",
      }),
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain("GENERATION_BASE_URL");
  });

  it("leaves generation off when GENERATION_PROVIDER is unset or empty", () => {
    expect(loadConfig(AZURE).generation).toBeUndefined();
    expect(
      loadConfig({ ...AZURE, GENERATION_PROVIDER: "", GENERATION_MODEL: "" })
        .generation,
    ).toBeUndefined();
  });

  it("uses AZURE_OPENAI_GENERATION_API_VERSION for generation only", () => {
    const cfg = loadConfig({
      ...AZURE_GEN,
      AZURE_OPENAI_GENERATION_API_VERSION: "2025-04-01-preview",
    });
    expect(cfg.generation?.azure?.apiVersion).toBe("2025-04-01-preview");
    expect(cfg.embedding.azure?.apiVersion).toBe("2024-10-21");
  });
});

describe("provider-aware generation model default", () => {
  it.each([
    ["azure-openai", "gpt-5.4-mini"],
    ["gemini", "gemini-2.5-flash"],
  ])("GENERATION_PROVIDER=%s with no model uses %s", (provider, model) => {
    const cfg = loadConfig({
      ...AZURE,
      GENERATION_PROVIDER: provider,
      GEMINI_API_KEY: "g",
    });
    expect(cfg.generation?.model).toBe(model);
  });

  it.each(["openai", "claude"])(
    "GENERATION_PROVIDER=%s still needs an explicit model (generation off without one)",
    (provider) => {
      expect(
        loadConfig({ ...AZURE, GENERATION_PROVIDER: provider }).generation,
      ).toBeUndefined();
    },
  );
});

describe("OPENAI_CUSTOM_HEADERS", () => {
  it("refuses to boot: the OpenAI SDK would add those headers to every provider request", () => {
    const err = thrown(() =>
      loadConfig({
        ...AZURE,
        OPENAI_CUSTOM_HEADERS: "Authorization: Bearer x",
      }),
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.message).toContain("OPENAI_CUSTOM_HEADERS");
    expect(err.message).not.toContain("Bearer");
  });
});
