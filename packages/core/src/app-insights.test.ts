import { describe, expect, it } from "vitest";
import { appInsightsIngestionEndpoint } from "./app-insights.js";

describe("appInsightsIngestionEndpoint", () => {
  it("returns the IngestionEndpoint value as given", () => {
    expect(
      appInsightsIngestionEndpoint(
        "InstrumentationKey=k;IngestionEndpoint=https://eastus2-3.in.applicationinsights.azure.com/;LiveEndpoint=https://eastus2.livediagnostics.monitor.azure.com/",
      ),
    ).toBe("https://eastus2-3.in.applicationinsights.azure.com/");
  });

  it("throws when IngestionEndpoint is absent", () => {
    expect(() => appInsightsIngestionEndpoint("InstrumentationKey=k")).toThrow(
      /IngestionEndpoint/,
    );
  });
});
