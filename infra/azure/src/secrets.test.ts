import { describe, expect, it } from "vitest";
import {
  GENERATED_SECRETS,
  databaseUrl,
  generateSecret,
  requiredOperatorSecrets,
} from "./secrets.js";
import { exampleSettings } from "./test-fixtures.js";

const bytes = (n: number): Buffer => Buffer.alloc(n, 0xfb);

describe("secrets", () => {
  it("database-url URL-encodes the password", () => {
    expect(databaseUrl("ragadmin", "p@ss:w/rd", "h")).toBe(
      "postgresql://ragadmin:p%40ss%3Aw%2Frd@h:5432/rag",
    );
  });

  it("the generated Postgres password has upper, lower, digit and symbol", () => {
    const p = generateSecret("postgres-admin-password", bytes);
    expect(p).toMatch(/[A-Z]/);
    expect(p).toMatch(/[a-z]/);
    expect(p).toMatch(/\d/);
    expect(p).toMatch(/[^A-Za-z0-9]/);
    expect(p.startsWith("Aa1-")).toBe(true);
  });

  it("generates the catalogue formats", () => {
    expect(GENERATED_SECRETS).toHaveLength(6);
    expect(generateSecret("parser-secret", bytes)).toMatch(/^[0-9a-f]{64}$/);
    expect(generateSecret("auth-secret", bytes)).toHaveLength(44);
    expect(() => generateSecret("nope", bytes)).toThrow();
  });

  it("strict requires both compliance secrets", () => {
    const strict = requiredOperatorSecrets(
      exampleSettings({ complianceMode: "strict" }),
    );
    expect(strict).toContain("compliance-vendor-dpa-azure-openai");
    expect(strict).toContain("compliance-vendor-azure-openai");
    const none = requiredOperatorSecrets(exampleSettings());
    expect(none).not.toContain("compliance-vendor-azure-openai");
    expect(none).toContain("auth-entra-client-secret");
  });

  it("teamsBot under ClientSecret requires microsoft-app-password and msGraph requires ms-client-secret", () => {
    const on = requiredOperatorSecrets(
      exampleSettings({ auth: { bot: { authType: "ClientSecret" } } }),
    );
    expect(on).toContain("microsoft-app-password");
    expect(on).toContain("ms-client-secret");
    const off = requiredOperatorSecrets(
      exampleSettings({ features: { teamsBot: false, msGraph: false } }),
    );
    expect(off).not.toContain("microsoft-app-password");
    expect(off).not.toContain("ms-client-secret");
  });

  it("the in-VNet runner requires github-app-key; the GitHub-hosted runner does not", () => {
    expect(
      requiredOperatorSecrets(
        exampleSettings({
          ci: {
            runner: "vnet",
            githubAppId: "1",
            githubInstallationId: "2",
            imageTag: "t",
          },
        }),
      ),
    ).toContain("github-app-key");
    expect(requiredOperatorSecrets(exampleSettings())).not.toContain(
      "github-app-key",
    );
  });

  it("no microsoft-app-password under the default FederatedCredentials bot auth", () => {
    expect(requiredOperatorSecrets(exampleSettings())).not.toContain(
      "microsoft-app-password",
    );
  });

  it("no ms-client-secret secret when graphAuth is managed-identity", () => {
    expect(
      requiredOperatorSecrets(
        exampleSettings({ auth: { graphAuth: "managed-identity" } }),
      ),
    ).not.toContain("ms-client-secret");
  });

  it("secretEnv values are required", () => {
    const names = requiredOperatorSecrets(
      exampleSettings({
        secretEnv: { shared: { A: "secret-a" }, web: { B: "secret-b" } },
      }),
    );
    expect(names).toEqual(expect.arrayContaining(["secret-a", "secret-b"]));
  });
});
