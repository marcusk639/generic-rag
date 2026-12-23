import { describe, expect, it } from "vitest";
import type { AppSpec } from "../app-spec.js";
import { DeploySettingsSchema } from "../settings.js";
import { exampleOutputs, exampleSettings } from "../test-fixtures.js";
import { buildAppSpecs } from "./index.js";

/**
 * features.aclEnforcement (D-39, Task B5): api and mcp resolve each caller's
 * directory groups for per-document ACLs, so they need ACL_ENFORCEMENT and the
 * Graph app's MS_* credentials. The worker reads SharePoint permissions from
 * the source's own setting and never needs ACL_ENFORCEMENT.
 */

const SERVERS = ["rag-api", "rag-mcp"];

function get(list: AppSpec[], name: string): AppSpec {
  const found = list.find((s) => s.name === name);
  if (!found) throw new Error(`no spec ${name}`);
  return found;
}

function envOf(spec: AppSpec): Record<string, string | undefined> {
  return Object.fromEntries(spec.env.map((e) => [e.name, e.value]));
}

const on = (graphAuth: "secret" | "managed-identity" = "secret") =>
  buildAppSpecs(
    exampleSettings({
      features: { msGraph: true, aclEnforcement: true },
      auth: { graphAuth },
    }),
    exampleOutputs(),
    "tag",
  );

describe("ACL enforcement on the request-serving apps", () => {
  it("is off by default: api and mcp carry no ACL_ENFORCEMENT and no MS_*", () => {
    const list = buildAppSpecs(exampleSettings(), exampleOutputs(), "tag");
    for (const name of SERVERS) {
      const names = get(list, name).env.map((e) => e.name);
      expect(names, name).not.toContain("ACL_ENFORCEMENT");
      expect(
        names.filter((n) => n.startsWith("MS_")),
        name,
      ).toEqual([]);
    }
  });

  it("on: api and mcp get ACL_ENFORCEMENT=true and the Graph credentials", () => {
    const list = on();
    for (const name of SERVERS) {
      const spec = get(list, name);
      const env = envOf(spec);
      expect(env.ACL_ENFORCEMENT, name).toBe("true");
      expect(env.MS_TENANT_ID, name).toBe(exampleSettings().auth.tenantId);
      expect(env.MS_CLIENT_ID, name).toBe(exampleSettings().auth.graphClientId);
      expect(env.MS_AUTH, name).toBe("secret");
      expect(
        spec.secrets.map((s) => s.name),
        name,
      ).toContain("ms-client-secret");
    }
  });

  it("on with managed identity: api and mcp sign as the core identity, no client secret", () => {
    const list = on("managed-identity");
    for (const name of SERVERS) {
      const spec = get(list, name);
      expect(envOf(spec).MS_MANAGED_IDENTITY_CLIENT_ID, name).toBe(
        exampleOutputs().coreIdentityClientId,
      );
      expect(
        spec.secrets.map((s) => s.name),
        name,
      ).not.toContain("ms-client-secret");
    }
  });

  it("the worker never gets ACL_ENFORCEMENT", () => {
    expect(envOf(get(on(), "rag-worker"))).not.toHaveProperty(
      "ACL_ENFORCEMENT",
    );
  });
});

describe("settings: features.aclEnforcement", () => {
  const base = () => structuredClone(exampleSettings());

  it("defaults to false when the key is absent", () => {
    const raw = base() as unknown as { features: Record<string, unknown> };
    delete raw.features.aclEnforcement;
    expect(DeploySettingsSchema.parse(raw).features.aclEnforcement).toBe(false);
  });

  it("requires features.msGraph (the directory is read through the Graph app)", () => {
    const raw = base();
    raw.features.msGraph = false;
    raw.features.aclEnforcement = true;
    const result = DeploySettingsSchema.safeParse(raw);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path.join("."))).toContain(
      "features.aclEnforcement",
    );
  });
});
