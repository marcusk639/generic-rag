import { describe, expect, it } from "vitest";
import type { AppSpec } from "../app-spec.js";
import { exampleOutputs, exampleSettings } from "../test-fixtures.js";
import { buildAppSpecs } from "./index.js";
import { SECRET_ENV_KEYS } from "./shared.js";

const TAG = "abc1234";
const allOff = {
  appInsights: false,
  teamsBot: false,
  msGraph: false,
  contentScanner: false,
  signedUrls: false,
};

function specs(
  overrides: Parameters<typeof exampleSettings>[0] = {},
  outputs = exampleOutputs(),
): AppSpec[] {
  return buildAppSpecs(exampleSettings(overrides), outputs, TAG);
}

function get(list: AppSpec[], name: string): AppSpec {
  const found = list.find((s) => s.name === name);
  if (!found) throw new Error(`no spec ${name}`);
  return found;
}

function envOf(spec: AppSpec): Record<string, string | undefined> {
  return Object.fromEntries(spec.env.map((e) => [e.name, e.value]));
}

const strict = {
  complianceMode: "strict",
  features: { contentScanner: true },
} as const;

describe("cloud profile env", () => {
  const BOT = {
    appId: "00000000-0000-0000-0000-000000000009",
    appIdUri: "api://bot",
    ssoScope: "access_as_user",
    oauthConnectionName: "sso",
  };

  it("app specs set AZURE_CLOUD and M365_CLOUD on every core and edge app", () => {
    const list = specs({
      cloud: { azure: "usgovernment", m365: "gcchigh" },
      location: "usgovvirginia",
      features: { teamsBot: true },
      auth: { bot: { ...BOT, authType: "ClientSecret", govAcceptance: true } },
    });
    for (const name of [
      "rag-api",
      "rag-mcp",
      "rag-worker",
      "rag-migrate",
      "rag-web",
      "rag-teams-bot",
    ]) {
      const env = envOf(get(list, name));
      expect(env.AZURE_CLOUD, name).toBe("usgovernment");
      expect(env.M365_CLOUD, name).toBe("gcchigh");
    }
  });

  it("OIDC_ISSUER follows the Microsoft 365 cloud's sign-in authority", () => {
    const issuerFor = (m365: "commercial" | "gcc" | "gcchigh" | "dod") => {
      const government = m365 === "gcchigh" || m365 === "dod";
      return envOf(
        get(
          specs({
            cloud: { azure: government ? "usgovernment" : "public", m365 },
            ...(government ? { location: "usgovvirginia" } : {}),
            features: { teamsBot: false },
            auth: { oidcAudience: "api://rag" },
          }),
          "rag-api",
        ),
      ).OIDC_ISSUER;
    };
    const tenant = exampleSettings().auth.tenantId;
    expect(issuerFor("commercial")).toBe(
      `https://login.microsoftonline.com/${tenant}/v2.0`,
    );
    expect(issuerFor("gcc")).toBe(
      `https://login.microsoftonline.com/${tenant}/v2.0`,
    );
    expect(issuerFor("gcchigh")).toBe(
      `https://login.microsoftonline.us/${tenant}/v2.0`,
    );
    expect(issuerFor("dod")).toBe(
      `https://login.microsoftonline.us/${tenant}/v2.0`,
    );
  });

  it("the parser and the scanner, which never read them, get neither", () => {
    const list = specs({ features: { contentScanner: true } });
    for (const name of ["rag-parser", "rag-ollama-scanner"]) {
      const env = envOf(get(list, name));
      expect(env.AZURE_CLOUD, name).toBeUndefined();
    }
  });
});

describe("Entra auth to Postgres (postgres.auth entra)", () => {
  it("api, mcp, worker and migrate send DATABASE_AUTH=entra", () => {
    const list = specs({ postgres: { auth: "entra" } });
    for (const name of ["rag-api", "rag-mcp", "rag-worker", "rag-migrate"]) {
      expect(envOf(get(list, name)).DATABASE_AUTH, name).toBe("entra");
    }
    expect(envOf(get(specs(), "rag-api")).DATABASE_AUTH).toBeUndefined();
  });

  it("migrate runs as the core identity and creates the edge identity's role", () => {
    const env = envOf(
      get(specs({ postgres: { auth: "entra" } }), "rag-migrate"),
    );
    expect(env.AZURE_CLIENT_ID).toBe(exampleOutputs().coreIdentityClientId);
    expect(JSON.parse(env.DATABASE_ENTRA_ROLES ?? "[]")).toEqual([
      {
        name: "id-rag-example-edge",
        objectId: exampleOutputs().edgeIdentityPrincipalId,
        type: "service",
        access: "edge",
      },
    ]);
  });
});

describe("Graph credentials on the worker (the core app that runs connectors)", () => {
  it("managed-identity uses the core identity and emits no client secret", () => {
    const worker = get(
      specs({ auth: { graphAuth: "managed-identity" } }),
      "rag-worker",
    );
    const env = envOf(worker);
    expect(env.MS_AUTH).toBe("managed-identity");
    expect(env.MS_MANAGED_IDENTITY_CLIENT_ID).toBe(
      exampleOutputs().coreIdentityClientId,
    );
    expect(worker.env.map((e) => e.name)).not.toContain("MS_CLIENT_SECRET");
    expect(worker.secrets.map((s) => s.name)).not.toContain("ms-client-secret");
  });

  it("secret mode (the default) keeps the Key Vault client secret", () => {
    const worker = get(specs(), "rag-worker");
    expect(envOf(worker).MS_AUTH).toBe("secret");
    expect(worker.secrets.map((s) => s.name)).toContain("ms-client-secret");
  });
});

describe("core app specs", () => {
  it("parser is internal-only on 8000 with allowInsecure and the parser-secret reference", () => {
    const p = get(specs(), "rag-parser");
    expect(p.ingress).toEqual({
      external: false,
      targetPort: 8000,
      allowInsecure: true,
    });
    expect(p.probePath).toBe("/health");
    expect(p.identity).toBe("edge");
    expect(p.env).toEqual([
      { name: "PARSER_SECRET", secretRef: "parser-secret" },
    ]);
    expect(p.image).toBe(`acrragexample.azurecr.io/rag-parser:${TAG}`);
    expect([p.cpu, p.memory, p.minReplicas, p.maxReplicas]).toEqual([
      "2",
      "4Gi",
      1,
      2,
    ]);
  });

  it("worker has no ingress and one replica", () => {
    const w = get(specs(), "rag-worker");
    expect(w.ingress).toBeNull();
    expect(w.probePath).toBeNull();
    expect([w.minReplicas, w.maxReplicas]).toEqual([1, 1]);
  });

  it("worker gets API_TOKENS from Key Vault, which loadConfig requires at startup", () => {
    expect(get(specs(), "rag-worker").env).toContainEqual({
      name: "API_TOKENS",
      secretRef: "api-tokens",
    });
  });

  it.each([true, false])(
    "api ingress external follows settings.apiExternal (%s)",
    (v) => {
      const a = get(specs({ apiExternal: v }), "rag-api");
      expect(a.ingress).toEqual({
        external: v,
        targetPort: 3000,
        allowInsecure: !v,
      });
      expect(a.probePath).toBe("/health");
      expect([a.minReplicas, a.maxReplicas]).toEqual([1, 3]);
    },
  );

  it("mcp runs the http transport with exactly one replica", () => {
    const m = get(specs(), "rag-mcp");
    expect([m.minReplicas, m.maxReplicas]).toEqual([1, 1]);
    const env = envOf(m);
    expect(env.MCP_TRANSPORT).toBe("http");
    expect(env.MCP_HTTP_PORT).toBe("3001");
    expect(env.MCP_MAX_ORIGINAL_BYTES).toBe("26214400");
    expect(env.MCP_ALLOWED_ORIGINS).toBeUndefined();
  });

  it("mcp emits MCP_ALLOWED_ORIGINS only from a non-empty list", () => {
    const m = get(
      specs({ mcpAllowedOrigins: ["https://a.example", "https://b.example"] }),
      "rag-mcp",
    );
    expect(envOf(m).MCP_ALLOWED_ORIGINS).toBe(
      "https://a.example,https://b.example",
    );
  });

  it.each([true, false])(
    "mcp ingress external follows settings.mcpExternal (%s)",
    (v) => {
      const m = get(specs({ mcpExternal: v }), "rag-mcp");
      expect(m.ingress).toEqual({
        external: v,
        targetPort: 3001,
        allowInsecure: !v,
      });
    },
  );

  it("no env var is emitted with an empty value", () => {
    const on = specs({
      features: {
        appInsights: true,
        teamsBot: true,
        msGraph: true,
        contentScanner: true,
        signedUrls: true,
      },
    });
    const off = specs(
      { features: allOff, openai: { generation: null } },
      exampleOutputs({
        appInsightsConnectionString: "",
        openaiGenerationDeployment: "",
      }),
    );
    for (const spec of [...on, ...off]) {
      for (const e of spec.env) {
        expect(e.value === undefined, `${spec.name}.${e.name}`).toBe(
          e.secretRef !== undefined,
        );
        if (e.value !== undefined) {
          expect(e.value.length, `${spec.name}.${e.name}`).toBeGreaterThan(0);
        }
      }
    }
  });

  it("internal ingress allows insecure and external never does", () => {
    for (const apiExternal of [true, false]) {
      for (const spec of specs({ apiExternal, mcpExternal: apiExternal })) {
        if (!spec.ingress) continue;
        expect(spec.ingress.allowInsecure, spec.name).toBe(
          !spec.ingress.external,
        );
      }
    }
  });

  it("api, mcp and worker reference every secret through Key Vault, never a literal", () => {
    const secrets = new Set<string>(SECRET_ENV_KEYS);
    for (const spec of specs(strict)) {
      for (const e of spec.env) {
        if (secrets.has(e.name)) {
          expect(e.value, `${spec.name}.${e.name}`).toBeUndefined();
          expect(e.secretRef, `${spec.name}.${e.name}`).toBeTruthy();
        }
      }
    }
    const api = get(specs(), "rag-api");
    expect(api.env).toContainEqual({
      name: "DATABASE_URL",
      secretRef: "database-url",
    });
    expect(api.env).toContainEqual({
      name: "API_TOKENS",
      secretRef: "api-tokens",
    });
    expect(api.env).toContainEqual({
      name: "INTERNAL_SCOPE_JWT_SECRETS",
      secretRef: "internal-scope-jwt-secrets",
    });
    expect(api.env).toContainEqual({
      name: "PARSER_SECRET",
      secretRef: "parser-secret",
    });
    const worker = get(specs(), "rag-worker");
    expect(worker.env).toContainEqual({
      name: "MS_CLIENT_SECRET",
      secretRef: "ms-client-secret",
    });
  });

  it("strict mounts both compliance files at /app/docs/compliance on api, mcp and worker", () => {
    const list = specs(strict);
    for (const name of ["rag-api", "rag-mcp", "rag-worker"]) {
      expect(get(list, name).volumes, name).toEqual([
        {
          name: "compliance",
          mountPath: "/app/docs/compliance",
          files: [
            {
              secretRef: "compliance-vendor-dpa-azure-openai",
              path: "vendor-dpa-azure-openai.md",
            },
            {
              secretRef: "compliance-vendor-azure-openai",
              path: "vendor-azure-openai.json",
            },
          ],
        },
      ]);
      const names = get(list, name).secrets.map((s) => s.name);
      expect(names).toContain("compliance-vendor-dpa-azure-openai");
      expect(names).toContain("compliance-vendor-azure-openai");
    }
    expect(get(list, "rag-parser").volumes).toEqual([]);
  });

  it("no compliance volume when complianceMode is none", () => {
    for (const spec of specs({ complianceMode: "none" })) {
      expect(spec.volumes, spec.name).toEqual([]);
    }
  });

  it("Application Insights env appears only when enabled", () => {
    const on = envOf(get(specs(), "rag-api"));
    expect(on.NODE_OPTIONS).toBe(
      "--import @azure/monitor-opentelemetry/loader",
    );
    expect(
      get(specs(), "rag-api").env.find(
        (e) => e.name === "APPLICATIONINSIGHTS_CONNECTION_STRING",
      ),
    ).toBeDefined();
    const off = envOf(
      get(
        specs(
          { features: { appInsights: false } },
          exampleOutputs({ appInsightsConnectionString: "" }),
        ),
        "rag-api",
      ),
    );
    expect("NODE_OPTIONS" in off).toBe(false);
    expect("APPLICATIONINSIGHTS_CONNECTION_STRING" in off).toBe(false);
  });

  it("EMBEDDING_REQUESTS_PER_MINUTE is 80% of the deployment's RPM", () => {
    const env = envOf(
      get(specs({ openai: { embeddingCapacityK: 120 } }), "rag-api"),
    );
    expect(env.EMBEDDING_REQUESTS_PER_MINUTE).toBe("576");
  });

  it("search-only settings omit GENERATION_PROVIDER", () => {
    const list = specs(
      { openai: { generation: null } },
      exampleOutputs({ openaiGenerationDeployment: "" }),
    );
    for (const name of ["rag-api", "rag-mcp"]) {
      const names = get(list, name).env.map((e) => e.name);
      expect(names).not.toContain("GENERATION_PROVIDER");
      expect(names).not.toContain("GENERATION_MODEL");
      expect(names).not.toContain("AZURE_OPENAI_GENERATION_DEPLOYMENT");
      expect(names).not.toContain("AZURE_OPENAI_GENERATION_API_VERSION");
    }
    const withGen = envOf(get(specs(), "rag-api"));
    expect(withGen.GENERATION_PROVIDER).toBe("azure-openai");
    expect(withGen.GENERATION_MODEL).toBe("gpt-5-mini");
    expect(withGen.AZURE_OPENAI_GENERATION_DEPLOYMENT).toBe("gpt-5-mini");
    expect("AZURE_OPENAI_GENERATION_API_VERSION" in withGen).toBe(false);
    const pinned = envOf(
      get(
        specs({
          openai: {
            generation: {
              model: "gpt-5-mini",
              version: "2025-08-07",
              capacityK: 100,
              apiVersion: "2025-04-01-preview",
            },
          },
        }),
        "rag-api",
      ),
    );
    expect(pinned.AZURE_OPENAI_GENERATION_API_VERSION).toBe(
      "2025-04-01-preview",
    );
  });

  it("migrate job runs the worker image's migrate entrypoint with only database and cloud env", () => {
    const m = get(specs(), "rag-migrate");
    expect(m.kind).toBe("job");
    expect(m.image).toBe(`acrragexample.azurecr.io/rag-worker:${TAG}`);
    expect(m.command).toEqual(["node", "node_modules/@rag/db/dist/migrate.js"]);
    expect(m.env.map((e) => e.name).sort()).toEqual([
      "AZURE_CLOUD",
      "DATABASE_SSL",
      "DATABASE_URL",
      "LOG_LEVEL",
      "M365_CLOUD",
      "NODE_ENV",
    ]);
    expect(m.replicaTimeoutSeconds).toBe(1800);
    expect(m.ingress).toBeNull();
    expect(m.identity).toBe("core");
    expect([m.cpu, m.memory]).toEqual(["0.5", "1Gi"]);
  });

  it("settings.env cannot override a managed key", () => {
    expect(() =>
      specs({ env: { shared: { EGRESS_ALLOWED_HOSTS: "evil.example" } } }),
    ).toThrow(/settings\.env.*EGRESS_ALLOWED_HOSTS/);
  });

  it("settings.env appends plain values and secretEnv adds Key Vault references", () => {
    const list = specs({
      env: { shared: { FOO: "bar" }, worker: { ONLY_WORKER: "1" } },
      secretEnv: { api: { GOOGLE_CLIENT_SECRET: "google-client-secret" } },
    });
    expect(get(list, "rag-api").env).toContainEqual({
      name: "FOO",
      value: "bar",
    });
    expect(get(list, "rag-mcp").env).toContainEqual({
      name: "FOO",
      value: "bar",
    });
    expect(get(list, "rag-worker").env).toContainEqual({
      name: "ONLY_WORKER",
      value: "1",
    });
    expect(get(list, "rag-api").env).toContainEqual({
      name: "GOOGLE_CLIENT_SECRET",
      secretRef: "google-client-secret",
    });
    expect(get(list, "rag-api").secrets.map((s) => s.name)).toContain(
      "google-client-secret",
    );
    expect(get(list, "rag-mcp").env.map((e) => e.name)).not.toContain(
      "GOOGLE_CLIENT_SECRET",
    );
  });

  it("secretEnv cannot override a managed key", () => {
    expect(() =>
      specs({ secretEnv: { shared: { DATABASE_URL: "x" } } }),
    ).toThrow(/settings\.secretEnv.*DATABASE_URL/);
  });

  it("core apps use the core identity", () => {
    const list = specs();
    for (const name of ["rag-api", "rag-mcp", "rag-worker", "rag-migrate"]) {
      expect(get(list, name).identity, name).toBe("core");
    }
  });

  it("secrets lists every referenced secret exactly once", () => {
    for (const spec of specs(strict)) {
      const referenced = new Set([
        ...spec.env.flatMap((e) => (e.secretRef ? [e.secretRef] : [])),
        ...spec.volumes.flatMap((v) => v.files.map((f) => f.secretRef)),
      ]);
      const listed = spec.secrets.map((s) => s.name);
      expect(new Set(listed).size, spec.name).toBe(listed.length);
      expect(new Set(listed), spec.name).toEqual(referenced);
    }
  });

  it("the worker points at the scanner only when the content scanner is on", () => {
    const on = envOf(get(specs(), "rag-worker"));
    expect(on.CONTENT_SCAN_PROVIDER).toBe("ollama");
    expect(on.CONTENT_SCAN_BASE_URL).toBe("http://rag-ollama-scanner/v1");
    expect(on.CONTENT_SCAN_MODEL).toBe("llama3.2:3b");
    expect(on.CONTENT_SCAN_TIMEOUT_MS).toBe("120000");
    const off = envOf(get(specs({ features: allOff }), "rag-worker"));
    expect(off.CONTENT_SCAN_PROVIDER).toBe("none");
    expect("CONTENT_SCAN_BASE_URL" in off).toBe(false);
  });

  it("settings.env refuses a secret key and points at secretEnv", () => {
    expect(() =>
      specs({ env: { worker: { MS_CLIENT_SECRET: "literal" } } }),
    ).toThrow(/settings\.env.*MS_CLIENT_SECRET.*secretEnv/);
    expect(() =>
      specs({ env: { api: { AUTH_ENTRA_CLIENT_SECRET: "literal" } } }),
    ).toThrow(/settings\.env.*AUTH_ENTRA_CLIENT_SECRET/);
  });

  it("throws instead of emitting an empty value when an enabled feature has a blank output", () => {
    expect(() =>
      specs({}, exampleOutputs({ appInsightsConnectionString: "" })),
    ).toThrow(/APPLICATIONINSIGHTS_CONNECTION_STRING|Application Insights/);
    expect(() =>
      specs({}, exampleOutputs({ openaiGenerationDeployment: "" })),
    ).toThrow(/generation deployment/);
  });
});
