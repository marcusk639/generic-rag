import { describe, expect, it } from "vitest";
import { egressHosts } from "./egress.js";
import { exampleOutputs, exampleSettings } from "./test-fixtures.js";

describe("egressHosts", () => {
  it("includes the Azure OpenAI and blob hosts", () => {
    const hosts = egressHosts(
      exampleSettings({ features: { appInsights: false } }),
      exampleOutputs({ appInsightsConnectionString: "" }),
    );
    expect(hosts).toEqual([
      "oai-rag-example-abc123.openai.azure.com",
      "stragexampleabcdef12.blob.core.windows.net",
    ]);
  });

  it("adds the App Insights ingestion host when enabled", () => {
    const hosts = egressHosts(
      exampleSettings({ features: { appInsights: true } }),
      exampleOutputs(),
    );
    expect(hosts).toContain("eastus2-3.in.applicationinsights.azure.com");
    expect(hosts).toContain("settings.sdk.monitor.azure.com");
  });

  it("appends extraEgressHosts and dedupes", () => {
    const hosts = egressHosts(
      exampleSettings({
        features: { appInsights: false },
        extraEgressHosts: [
          "example.org",
          "stragexampleabcdef12.blob.core.windows.net",
        ],
      }),
      exampleOutputs({ appInsightsConnectionString: "" }),
    );
    expect(hosts.filter((h) => h.includes("blob.core"))).toHaveLength(1);
    expect(hosts.at(-1)).toBe("example.org");
  });
});
