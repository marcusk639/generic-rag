import { describe, expect, it, vi } from "vitest";
import { EgressPolicy } from "@rag/core";

const calls = vi.hoisted(() => [] as [string | undefined, string][]);
vi.mock("../azure-identity.js", () => ({
  managedIdentityToken: (clientId: string | undefined, scope: string) => {
    calls.push([clientId, scope]);
    return async () => "tok";
  },
}));

const { createGenerator } = await import("./generator.js");

const azure = {
  endpoint: "https://my-resource.openai.azure.us",
  deployment: "gen-deploy",
  apiVersion: "2024-10-21",
  auth: "managed-identity" as const,
  managedIdentityClientId: "mi",
};

describe("azure-openai generator — cloud profile", () => {
  it("requests the US Government Cognitive Services scope when AZURE_CLOUD=usgovernment", () => {
    calls.length = 0;
    createGenerator({
      provider: "azure-openai",
      model: "gpt-5.4-mini",
      apiKey: "",
      azure,
      egressPolicy: new EgressPolicy(["my-resource.openai.azure.us"]),
      azureCloud: "usgovernment",
    });
    expect(calls).toEqual([
      ["mi", "https://cognitiveservices.azure.us/.default"],
    ]);
  });

  it("defaults to the public Cognitive Services scope", () => {
    calls.length = 0;
    createGenerator({
      provider: "azure-openai",
      model: "gpt-5.4-mini",
      apiKey: "",
      azure,
      egressPolicy: new EgressPolicy(["my-resource.openai.azure.us"]),
    });
    expect(calls).toEqual([
      ["mi", "https://cognitiveservices.azure.com/.default"],
    ]);
  });
});
