import { describe, expect, it } from "vitest";
import { buildAppsVars } from "./apps-vars.js";
import { buildAppSpecs } from "./app-specs/index.js";
import { exampleOutputs, exampleSettings } from "./test-fixtures.js";

const settings = exampleSettings({ complianceMode: "strict" });
const outputs = exampleOutputs();
const specs = buildAppSpecs(settings, outputs, "tag");

describe("buildAppsVars", () => {
  it("carries every spec field into the apps variable under its snake_case name", () => {
    const vars = buildAppsVars(specs, outputs, "eastus2", "public");
    const apps = vars.apps as Record<string, unknown>[];
    expect(apps).toHaveLength(specs.length);
    const api = apps.find((a) => a.name === "rag-api");
    const spec = specs.find((s) => s.name === "rag-api");
    expect(api).toMatchObject({
      kind: "app",
      name: "rag-api",
      image: spec?.image,
      identity: "core",
      cpu: "1",
      memory: "2Gi",
      min_replicas: 1,
      max_replicas: 3,
      ingress: { external: false, target_port: 3000, allow_insecure: true },
      probe_path: "/health",
      command: null,
      replica_timeout_seconds: null,
    });
    expect(api?.env).toContainEqual({
      name: "DATABASE_URL",
      value: null,
      secret_ref: "database-url",
    });
    expect(api?.volumes).toEqual([
      {
        name: "compliance",
        mount_path: "/app/docs/compliance",
        files: [
          {
            secret_ref: "compliance-vendor-dpa-azure-openai",
            path: "vendor-dpa-azure-openai.md",
          },
          {
            secret_ref: "compliance-vendor-azure-openai",
            path: "vendor-azure-openai.json",
          },
        ],
      },
    ]);
    const job = apps.find((a) => a.name === "rag-migrate");
    expect(job).toMatchObject({
      kind: "job",
      ingress: null,
      replica_timeout_seconds: 1800,
      command: ["node", "node_modules/@rag/db/dist/migrate.js"],
    });
  });

  it("passes the infra outputs the apps root needs and nothing secret", () => {
    const vars = buildAppsVars(specs, outputs, "eastus2", "public");
    expect(Object.keys(vars).sort()).toEqual([
      "acr_login_server",
      "apps",
      "container_apps_environment_id",
      "core_identity_id",
      "edge_identity_id",
      "environment",
      "key_vault_uri",
      "location",
    ]);
    expect(vars.location).toBe("eastus2");
    expect(vars.key_vault_uri).toBe(outputs.keyVaultUri);
    expect(vars.core_identity_id).toBe(outputs.coreIdentityId);
    for (const app of vars.apps as {
      name: string;
      env: { name: string; value: string | null; secret_ref: string | null }[];
    }[]) {
      for (const e of app.env) {
        expect(
          (e.secret_ref === null) !== (e.value === null),
          `${app.name}.${e.name} has exactly one of value / secret_ref`,
        ).toBe(true);
        if (e.secret_ref !== null) expect(e.value).toBeNull();
      }
    }
  });

  it("accepts an empty spec list", () => {
    expect(buildAppsVars([], outputs, "eastus2", "public").apps).toEqual([]);
  });

  it("passes the Azure cloud as the Terraform environment", () => {
    expect(
      buildAppsVars([], outputs, "usgovvirginia", "usgovernment").environment,
    ).toBe("usgovernment");
  });
});
