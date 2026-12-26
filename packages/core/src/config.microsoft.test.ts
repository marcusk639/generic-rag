import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const BASE_ENV = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  EMBEDDING_PROVIDER: "gemini",
  API_TOKENS: "tok1",
  MS_TENANT_ID: "tenant",
  MS_CLIENT_ID: "graph-app",
} as NodeJS.ProcessEnv;

describe("loadConfig — DATABASE_AUTH", () => {
  it("defaults to password", () => {
    expect(loadConfig({ ...BASE_ENV }).databaseAuth).toBe("password");
  });

  it("reads entra", () => {
    expect(
      loadConfig({ ...BASE_ENV, DATABASE_AUTH: "entra" }).databaseAuth,
    ).toBe("entra");
  });

  it("refuses an unknown value", () => {
    expect(() => loadConfig({ ...BASE_ENV, DATABASE_AUTH: "aad" })).toThrow();
  });

  it("carries AZURE_CLIENT_ID as the workload identity", () => {
    expect(
      loadConfig({ ...BASE_ENV, AZURE_CLIENT_ID: "core-mi" }).azureClientId,
    ).toBe("core-mi");
    expect(loadConfig({ ...BASE_ENV }).azureClientId).toBeUndefined();
  });
});

describe("loadConfig — Microsoft Graph credentials (MS_AUTH)", () => {
  it("defaults to secret when MS_CLIENT_SECRET is set", () => {
    expect(
      loadConfig({ ...BASE_ENV, MS_CLIENT_SECRET: "s" }).microsoft,
    ).toEqual({
      tenantId: "tenant",
      clientId: "graph-app",
      auth: { kind: "secret", clientSecret: "s" },
    });
  });

  it("has no Microsoft credentials when MS_AUTH and MS_CLIENT_SECRET are both unset", () => {
    expect(loadConfig({ ...BASE_ENV }).microsoft).toBeUndefined();
  });

  it("refuses MS_AUTH=secret without MS_CLIENT_SECRET", () => {
    expect(() => loadConfig({ ...BASE_ENV, MS_AUTH: "secret" })).toThrow(
      /MS_AUTH=secret requires MS_CLIENT_SECRET/,
    );
  });

  it("reads a certificate path", () => {
    expect(
      loadConfig({
        ...BASE_ENV,
        MS_AUTH: "certificate",
        MS_CLIENT_CERT_PATH: "/secrets/graph.pem",
      }).microsoft?.auth,
    ).toEqual({
      kind: "certificate",
      certificatePemPath: "/secrets/graph.pem",
    });
  });

  it("refuses MS_AUTH=certificate without MS_CLIENT_CERT_PATH", () => {
    expect(() => loadConfig({ ...BASE_ENV, MS_AUTH: "certificate" })).toThrow(
      /MS_CLIENT_CERT_PATH/,
    );
  });

  it("managed identity falls back to AZURE_CLIENT_ID", () => {
    expect(
      loadConfig({
        ...BASE_ENV,
        MS_AUTH: "managed-identity",
        AZURE_CLIENT_ID: "core-mi",
      }).microsoft?.auth,
    ).toEqual({ kind: "managed-identity", managedIdentityClientId: "core-mi" });
  });

  it("MS_MANAGED_IDENTITY_CLIENT_ID wins over AZURE_CLIENT_ID", () => {
    expect(
      loadConfig({
        ...BASE_ENV,
        MS_AUTH: "managed-identity",
        MS_MANAGED_IDENTITY_CLIENT_ID: "graph-mi",
        AZURE_CLIENT_ID: "core-mi",
      }).microsoft?.auth,
    ).toEqual({
      kind: "managed-identity",
      managedIdentityClientId: "graph-mi",
    });
  });

  it("refuses MS_AUTH=managed-identity without a client id", () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, MS_AUTH: "managed-identity" }),
    ).toThrow(/MS_MANAGED_IDENTITY_CLIENT_ID/);
  });

  it("refuses MS_AUTH=managed-identity when AZURE_CLOUD and M365_CLOUD are different families", () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        MS_AUTH: "managed-identity",
        AZURE_CLIENT_ID: "core-mi",
        AZURE_CLOUD: "public",
        M365_CLOUD: "gcchigh",
      }),
    ).toThrow(/different cloud families/);
  });

  it("accepts managed identity across GCC on Azure public (same family)", () => {
    expect(
      loadConfig({
        ...BASE_ENV,
        MS_AUTH: "managed-identity",
        AZURE_CLIENT_ID: "core-mi",
        M365_CLOUD: "gcc",
      }).microsoft?.auth.kind,
    ).toBe("managed-identity");
  });

  it("refuses an unknown MS_AUTH", () => {
    expect(() => loadConfig({ ...BASE_ENV, MS_AUTH: "password" })).toThrow(
      /MS_AUTH/,
    );
  });
});
