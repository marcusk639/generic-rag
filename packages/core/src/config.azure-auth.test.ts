import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { ValidationError } from "./errors.js";

const AZURE_ENV = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  API_TOKENS: "tok1",
  EMBEDDING_PROVIDER: "azure-openai",
  AZURE_OPENAI_ENDPOINT: "https://example-tenant.openai.azure.com",
  AZURE_OPENAI_EMBEDDING_DEPLOYMENT: "emb-large",
  AZURE_OPENAI_API_VERSION: "2024-10-21",
  AZURE_OPENAI_REGION: "eastus2",
  AZURE_OPENAI_DEPLOYMENT_TYPE: "standard",
} as NodeJS.ProcessEnv;

describe("azure-openai embedding auth mode", () => {
  it("loads managed-identity mode with no AZURE_OPENAI_API_KEY", () => {
    const cfg = loadConfig({
      ...AZURE_ENV,
      AZURE_OPENAI_AUTH: "managed-identity",
    });
    expect(cfg.embedding.azure?.auth).toBe("managed-identity");
    expect(cfg.embedding.apiKey).toBeUndefined();
    expect(cfg.embedding.azure?.managedIdentityClientId).toBeUndefined();
  });

  it.each([undefined, ""])(
    "defaults to api-key when AZURE_OPENAI_AUTH is %j",
    (value) => {
      const cfg = loadConfig({
        ...AZURE_ENV,
        AZURE_OPENAI_API_KEY: "k",
        AZURE_OPENAI_AUTH: value,
      });
      expect(cfg.embedding.azure?.auth).toBe("api-key");
    },
  );

  it("rejects an unknown AZURE_OPENAI_AUTH, naming the variable but not its value", () => {
    let err: unknown;
    try {
      loadConfig({ ...AZURE_ENV, AZURE_OPENAI_AUTH: "bogus-mode" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ValidationError);
    const message = (err as Error).message;
    expect(message).toMatch(/AZURE_OPENAI_AUTH/);
    expect(message).not.toContain("bogus-mode");
  });

  it("reads AZURE_CLIENT_ID as the user-assigned identity client id", () => {
    const cfg = loadConfig({
      ...AZURE_ENV,
      AZURE_OPENAI_AUTH: "managed-identity",
      AZURE_CLIENT_ID: "abc",
    });
    expect(cfg.embedding.azure?.managedIdentityClientId).toBe("abc");
  });

  it("refuses a non-empty AZURE_OPENAI_API_KEY under managed identity, naming it but not its value", () => {
    let err: unknown;
    try {
      loadConfig({
        ...AZURE_ENV,
        AZURE_OPENAI_AUTH: "managed-identity",
        AZURE_OPENAI_API_KEY: "stray-azure-key",
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ValidationError);
    const message = (err as Error).message;
    expect(message).toContain("AZURE_OPENAI_API_KEY");
    expect(message).toContain("AZURE_OPENAI_AUTH=managed-identity");
    expect(message).not.toContain("stray-azure-key");
  });

  it("refuses the key under managed identity for azure-openai generation alone", () => {
    expect(() =>
      loadConfig({
        DATABASE_URL: AZURE_ENV.DATABASE_URL,
        API_TOKENS: "tok1",
        EMBEDDING_PROVIDER: "local",
        HF_CACHE_DIR: "/models",
        AZURE_OPENAI_ENDPOINT: AZURE_ENV.AZURE_OPENAI_ENDPOINT,
        AZURE_OPENAI_API_VERSION: "2024-10-21",
        GENERATION_PROVIDER: "azure-openai",
        AZURE_OPENAI_AUTH: "managed-identity",
        AZURE_OPENAI_API_KEY: "stray-azure-key",
      }),
    ).toThrow(ValidationError);
  });

  it("treats an empty AZURE_OPENAI_API_KEY as unset under managed identity (compose passes ${AZURE_OPENAI_API_KEY:-})", () => {
    const cfg = loadConfig({
      ...AZURE_ENV,
      AZURE_OPENAI_AUTH: "managed-identity",
      AZURE_OPENAI_API_KEY: "",
    });
    expect(cfg.embedding.azure?.auth).toBe("managed-identity");
  });

  it("treats an empty AZURE_CLIENT_ID as unset", () => {
    const cfg = loadConfig({
      ...AZURE_ENV,
      AZURE_OPENAI_AUTH: "managed-identity",
      AZURE_CLIENT_ID: "",
    });
    expect(cfg.embedding.azure?.managedIdentityClientId).toBeUndefined();
  });
});
