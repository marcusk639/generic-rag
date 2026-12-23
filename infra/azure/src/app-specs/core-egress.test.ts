import { appInsightsIngestionEndpoint } from "@rag/core";
import { describe, expect, it } from "vitest";
import type { AppSpec } from "../app-spec.js";
import { exampleOutputs, exampleSettings } from "../test-fixtures.js";
import { buildAppSpecs } from "./index.js";

/**
 * Env vars whose value a runtime client dials through `EgressPolicy#assertAllowed`:
 * Azure OpenAI (embeddings + generation), Azure Blob, the App Insights exporter
 * (`packages/runtime/src/monitoring.ts`), the Ollama scanner the worker builds at
 * boot (`packages/rag/src/content-scanning/ollama-scanner.ts`), the HTTP content
 * screen and the audit webhook. `PARSER_URL` is not egress-gated.
 */
const GATED_URL_KEYS = [
  "AZURE_OPENAI_ENDPOINT",
  "OBJECT_STORE_AZURE_ACCOUNT_URL",
  "CONTENT_SCAN_BASE_URL",
  "SCREEN_URL",
  "AUDIT_SINK_WEBHOOK_URL",
];

function gatedHosts(spec: AppSpec): string[] {
  const env = Object.fromEntries(spec.env.map((e) => [e.name, e.value]));
  const urls = GATED_URL_KEYS.flatMap((k) => (env[k] ? [env[k]] : []));
  const cs = env.APPLICATIONINSIGHTS_CONNECTION_STRING;
  if (cs) urls.push(appInsightsIngestionEndpoint(cs));
  return urls.map((u) => new URL(u).hostname);
}

function allowList(spec: AppSpec): string[] | null {
  const v = spec.env.find((e) => e.name === "EGRESS_ALLOWED_HOSTS")?.value;
  return v === undefined ? null : v.split(",");
}

const cases = {
  example: {},
  strict: {
    complianceMode: "strict",
    features: { contentScanner: true },
  },
  allOff: {
    features: {
      appInsights: false,
      teamsBot: false,
      msGraph: false,
      contentScanner: false,
      signedUrls: false,
    },
  },
} as const;

describe("EGRESS_ALLOWED_HOSTS covers every egress-gated URL an app dials", () => {
  for (const [label, overrides] of Object.entries(cases)) {
    it(`${label}: api, mcp and worker allow every host they are configured to dial`, () => {
      const specs = buildAppSpecs(
        exampleSettings(overrides),
        exampleOutputs(),
        "t",
      );
      const gated = specs.filter((s) => allowList(s) !== null);
      expect(gated.map((s) => s.name).sort()).toEqual([
        "rag-api",
        "rag-mcp",
        "rag-worker",
      ]);
      for (const spec of gated) {
        const allowed = allowList(spec) ?? [];
        for (const host of gatedHosts(spec)) {
          expect(allowed, `${spec.name} dials ${host}`).toContain(host);
        }
      }
    });
  }

  it("the worker's scanner host is allowed when the content scanner is on", () => {
    const worker = buildAppSpecs(exampleSettings(), exampleOutputs(), "t").find(
      (s) => s.name === "rag-worker",
    );
    expect(worker && allowList(worker)).toContain("rag-ollama-scanner");
  });
});
