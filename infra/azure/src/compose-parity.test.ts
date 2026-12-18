import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { NOT_ON_AZURE } from "./app-specs/shared.js";
import { buildAppSpecs } from "./app-specs/index.js";
import { exampleOutputs, exampleSettings } from "./test-fixtures.js";

const compose = parse(
  readFileSync(
    join(import.meta.dirname, "../../../docker/compose.prod.yml"),
    "utf8",
  ),
) as {
  services: Record<string, { environment?: Record<string, string> | string[] }>;
};

function composeKeys(service: string): string[] {
  const env = compose.services[service]?.environment ?? {};
  return Array.isArray(env)
    ? env.map((e) => e.split("=")[0] ?? e)
    : Object.keys(env);
}

const MAP: Record<string, string> = {
  api: "rag-api",
  mcp: "rag-mcp",
  worker: "rag-worker",
  parser: "rag-parser",
  web: "rag-web",
  "teams-bot": "rag-teams-bot",
};

const specs = buildAppSpecs(
  exampleSettings({
    features: {
      appInsights: true,
      teamsBot: true,
      msGraph: true,
      contentScanner: true,
      signedUrls: true,
    },
    auth: { oidcAudience: "api://example" },
    openai: {
      generation: {
        model: "gpt-6-astra",
        version: "2026-09-03",
        capacityK: 100,
        apiVersion: "2025-04-01-preview",
      },
    },
  }),
  exampleOutputs(),
  "tag",
);

describe("compose.prod.yml parity", () => {
  it("every compose env key reaches its Azure app unless excluded with a reason", () => {
    for (const [service, app] of Object.entries(MAP)) {
      const spec = specs.find((s) => s.name === app);
      expect(spec, app).toBeDefined();
      const emitted = new Set(spec?.env.map((e) => e.name));
      const missing = composeKeys(service).filter(
        (k) => !(k in NOT_ON_AZURE) && !emitted.has(k),
      );
      expect(missing, `${service} -> ${app}`).toEqual([]);
    }
  });

  it("excluded keys are absent from every spec", () => {
    for (const spec of specs) {
      for (const e of spec.env) {
        expect(NOT_ON_AZURE, `${spec.name}.${e.name}`).not.toHaveProperty(
          e.name,
        );
      }
    }
  });

  it("every exclusion carries a reason", () => {
    for (const [key, reason] of Object.entries(NOT_ON_AZURE)) {
      expect(reason.length, key).toBeGreaterThan(5);
    }
  });
});
