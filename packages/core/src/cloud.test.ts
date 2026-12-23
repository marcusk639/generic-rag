import { describe, expect, it } from "vitest";
import { azureEndpoints, cloudFamily, graphEndpoints } from "./cloud.js";
import { loadConfig } from "./config.js";

describe("azureEndpoints", () => {
  it("pins every public-cloud value", () => {
    expect(azureEndpoints("public")).toEqual({
      authorityHost: "https://login.microsoftonline.com",
      cognitiveServicesScope: "https://cognitiveservices.azure.com/.default",
      openaiHostSuffixes: [
        ".openai.azure.com",
        ".cognitiveservices.azure.com",
        ".services.ai.azure.com",
      ],
      postgresScope: "https://ossrdbms-aad.database.windows.net/.default",
      storageScope: "https://storage.azure.com/.default",
      tokenExchangeAudience: "api://AzureADTokenExchange",
      botFramework: {
        channelService: null,
        scope: "https://api.botframework.com",
        tokenService: "https://api.botframework.com",
      },
    });
  });

  it("pins every US Government value", () => {
    expect(azureEndpoints("usgovernment")).toEqual({
      authorityHost: "https://login.microsoftonline.us",
      cognitiveServicesScope: "https://cognitiveservices.azure.us/.default",
      openaiHostSuffixes: [".openai.azure.us", ".cognitiveservices.azure.us"],
      postgresScope: "https://ossrdbms-aad.database.usgovcloudapi.net/.default",
      storageScope: "https://storage.usgovcloudapi.net/.default",
      tokenExchangeAudience: "api://AzureADTokenExchangeUSGov",
      botFramework: {
        channelService: "https://botframework.azure.us",
        scope: "https://api.botframework.us",
        // Unverified: Task E3 confirms it against a GCC High tenant.
        tokenService: "https://tokengcch.botframework.azure.us",
      },
    });
  });

  it("is frozen so no caller can repoint an endpoint", () => {
    const e = azureEndpoints("public");
    expect(Object.isFrozen(e)).toBe(true);
    expect(Object.isFrozen(e.botFramework)).toBe(true);
    expect(Object.isFrozen(e.openaiHostSuffixes)).toBe(true);
  });
});

describe("graphEndpoints", () => {
  it("commercial uses graph.microsoft.com", () => {
    expect(graphEndpoints("commercial")).toEqual({
      authorityHost: "https://login.microsoftonline.com",
      graphBaseUrl: "https://graph.microsoft.com/v1.0",
      graphScope: "https://graph.microsoft.com/.default",
    });
  });

  it("gcc uses commercial Graph", () => {
    expect(graphEndpoints("gcc")).toEqual(graphEndpoints("commercial"));
  });

  it("gcchigh uses graph.microsoft.us and the .us authority", () => {
    expect(graphEndpoints("gcchigh")).toEqual({
      authorityHost: "https://login.microsoftonline.us",
      graphBaseUrl: "https://graph.microsoft.us/v1.0",
      graphScope: "https://graph.microsoft.us/.default",
    });
  });

  it("dod uses dod-graph.microsoft.us and the .us authority", () => {
    expect(graphEndpoints("dod")).toEqual({
      authorityHost: "https://login.microsoftonline.us",
      graphBaseUrl: "https://dod-graph.microsoft.us/v1.0",
      graphScope: "https://dod-graph.microsoft.us/.default",
    });
  });

  it("is frozen", () => {
    expect(Object.isFrozen(graphEndpoints("gcchigh"))).toBe(true);
  });
});

describe("cloudFamily", () => {
  it.each([
    ["public", "public"],
    ["commercial", "public"],
    ["gcc", "public"],
    ["usgovernment", "government"],
    ["gcchigh", "government"],
    ["dod", "government"],
  ] as const)("%s is %s", (cloud, family) => {
    expect(cloudFamily(cloud)).toBe(family);
  });
});

describe("loadConfig — cloud profile", () => {
  const BASE_ENV = {
    DATABASE_URL: "postgres://u:p@localhost:5432/db",
    EMBEDDING_PROVIDER: "gemini",
    API_TOKENS: "tok1",
  } as NodeJS.ProcessEnv;

  it("defaults to public/commercial", () => {
    expect(loadConfig({ ...BASE_ENV }).cloud).toEqual({
      azure: "public",
      m365: "commercial",
    });
  });

  it("reads AZURE_CLOUD and M365_CLOUD", () => {
    expect(
      loadConfig({
        ...BASE_ENV,
        AZURE_CLOUD: "usgovernment",
        M365_CLOUD: "gcchigh",
      }).cloud,
    ).toEqual({ azure: "usgovernment", m365: "gcchigh" });
  });

  it("refuses AZURE_CLOUD=usgov", () => {
    expect(() => loadConfig({ ...BASE_ENV, AZURE_CLOUD: "usgov" })).toThrow();
  });

  it("refuses an unknown M365_CLOUD", () => {
    expect(() => loadConfig({ ...BASE_ENV, M365_CLOUD: "gov" })).toThrow();
  });
});
