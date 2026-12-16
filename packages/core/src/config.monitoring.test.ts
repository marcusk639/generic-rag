import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const BASE = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  API_TOKENS: "tok1",
  EMBEDDING_PROVIDER: "gemini",
  GEMINI_API_KEY: "gemini-secret",
  GENERATION_PROVIDER: "gemini",
} as NodeJS.ProcessEnv;

const CS =
  "InstrumentationKey=k;IngestionEndpoint=https://eastus2-3.in.applicationinsights.azure.com/";

describe("monitoring config", () => {
  it("carries only the App Insights connection string when only it is set", () => {
    const config = loadConfig({
      ...BASE,
      APPLICATIONINSIGHTS_CONNECTION_STRING: CS,
    });
    expect(config.monitoring).toEqual({ appInsightsConnectionString: CS });
    expect(config.monitoring).not.toHaveProperty("sentryDsn");
  });

  it("is undefined when neither is set", () => {
    expect(loadConfig({ ...BASE }).monitoring).toBeUndefined();
  });

  it("keeps the Sentry DSN when only it is set", () => {
    const config = loadConfig({
      ...BASE,
      SENTRY_DSN: "https://key@o1.ingest.sentry.io/1",
    });
    expect(config.monitoring).toEqual({
      sentryDsn: "https://key@o1.ingest.sentry.io/1",
    });
  });

  it("refuses SENTRY_DSN and APPLICATIONINSIGHTS_CONNECTION_STRING together", () => {
    let message = "";
    try {
      loadConfig({
        ...BASE,
        SENTRY_DSN: "https://key@o1.ingest.sentry.io/1",
        APPLICATIONINSIGHTS_CONNECTION_STRING: CS,
      });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("SENTRY_DSN");
    expect(message).toContain("APPLICATIONINSIGHTS_CONNECTION_STRING");
  });
});
