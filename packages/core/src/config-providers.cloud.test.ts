import { describe, expect, it } from "vitest";
import {
  assertAzureOpenAIHostInCloud,
  assertGenerationHostGated,
} from "./config-providers.js";
import { loadConfig } from "./config.js";

describe("assertAzureOpenAIHostInCloud (strict boundary)", () => {
  it("strict generation gate accepts *.openai.azure.us only when AZURE_CLOUD=usgovernment", () => {
    expect(() =>
      assertAzureOpenAIHostInCloud(
        "https://res.openai.azure.us",
        "usgovernment",
        "AZURE_OPENAI_ENDPOINT",
      ),
    ).not.toThrow();
    expect(() =>
      assertAzureOpenAIHostInCloud(
        "https://res.openai.azure.us",
        "public",
        "AZURE_OPENAI_ENDPOINT",
      ),
    ).toThrow(/AZURE_OPENAI_ENDPOINT.*AZURE_CLOUD=public/);
  });

  it("refuses a commercial Azure OpenAI host from a Government deployment", () => {
    expect(() =>
      assertAzureOpenAIHostInCloud(
        "https://res.openai.azure.com",
        "usgovernment",
        "AZURE_OPENAI_ENDPOINT",
      ),
    ).toThrow(/AZURE_CLOUD=usgovernment/);
  });

  it("accepts every public suffix in the public cloud", () => {
    for (const host of [
      "https://a.openai.azure.com",
      "https://a.cognitiveservices.azure.com",
      "https://a.services.ai.azure.com",
    ]) {
      expect(() =>
        assertAzureOpenAIHostInCloud(host, "public", "AZURE_OPENAI_ENDPOINT"),
      ).not.toThrow();
    }
  });

  it("names the variable but never the URL", () => {
    try {
      assertAzureOpenAIHostInCloud(
        "https://secret-resource.openai.azure.us",
        "public",
        "AZURE_OPENAI_ENDPOINT",
      );
      expect.unreachable();
    } catch (err) {
      expect(String(err)).not.toContain("secret-resource");
    }
  });
});

describe("assertGenerationHostGated across clouds", () => {
  it.each([
    "https://res.openai.azure.us/openai/v1",
    "https://res.cognitiveservices.azure.us/openai/v1",
    "https://res.openai.azure.com/openai/v1",
  ])("refuses an openai generator pointed at %s", (baseURL) => {
    expect(() =>
      assertGenerationHostGated({
        provider: "openai",
        baseURL,
      } as never),
    ).toThrow(/GENERATION_PROVIDER=azure-openai/);
  });
});

describe("loadConfig — strict cloud boundary", () => {
  const STRICT_READY = {
    DATABASE_URL: "postgres://u:p@localhost:5432/db",
    EMBEDDING_PROVIDER: "gemini",
    API_TOKENS: "tok1",
    COMPLIANCE_MODE: "strict",
    CONTENT_SCAN_PROVIDER: "ollama",
    CONTENT_SCAN_BASE_URL: "http://ollama.corp.internal:11434/v1",
    CONTENT_SCAN_MODEL: "llama3.2:3b",
    SCREEN_PROVIDER: "hashed-list",
    SCREEN_LIST_PATH: "/secrets/terms.term-list.json",
    SCREEN_LIST_KEY:
      "5f0e8a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071829304a5b6c7",
    SENSITIVE_PATTERN_SETS: "us-identifiers",
  } as NodeJS.ProcessEnv;

  const AZURE_EMBEDDING = {
    EMBEDDING_PROVIDER: "azure-openai",
    AZURE_OPENAI_API_KEY: "k",
    AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "embed",
    AZURE_OPENAI_API_VERSION: "2024-10-21",
    AZURE_OPENAI_REGION: "eastus2",
    AZURE_OPENAI_DEPLOYMENT_TYPE: "standard",
  };

  it("refuses a commercial AZURE_OPENAI_ENDPOINT when AZURE_CLOUD=usgovernment", () => {
    expect(() =>
      loadConfig(
        {
          ...STRICT_READY,
          ...AZURE_EMBEDDING,
          AZURE_CLOUD: "usgovernment",
          AZURE_OPENAI_ENDPOINT: "https://res.openai.azure.com",
        },
        { checkDpa: () => true },
      ),
    ).toThrow(/AZURE_OPENAI_ENDPOINT.*AZURE_CLOUD=usgovernment/);
  });

  it("refuses a Government AZURE_OPENAI_ENDPOINT when AZURE_CLOUD=public", () => {
    expect(() =>
      loadConfig(
        {
          ...STRICT_READY,
          ...AZURE_EMBEDDING,
          AZURE_OPENAI_ENDPOINT: "https://res.openai.azure.us",
        },
        { checkDpa: () => true },
      ),
    ).toThrow(/AZURE_OPENAI_ENDPOINT.*AZURE_CLOUD=public/);
  });

  it("refuses an openai generator on a Government Azure host in the Government cloud", () => {
    expect(() =>
      loadConfig(
        {
          ...STRICT_READY,
          AZURE_CLOUD: "usgovernment",
          GENERATION_PROVIDER: "openai",
          GENERATION_API_KEY: "k",
          GENERATION_MODEL: "gpt-5.4-mini",
          GENERATION_BASE_URL: "https://res.openai.azure.us/openai/v1",
        },
        { checkDpa: () => true },
      ),
    ).toThrow(/GENERATION_PROVIDER=azure-openai/);
  });
});
