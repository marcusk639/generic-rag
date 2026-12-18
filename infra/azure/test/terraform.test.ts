import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { describeTerraform, runTerraformTests } from "./terraform.js";

const infraDir = join(import.meta.dirname, "../terraform/infra");

it("never declares azurerm_log_analytics_workspace (its shared keys would enter state)", () => {
  const sources = readdirSync(infraDir)
    .filter((f) => f.endsWith(".tf"))
    .map((f) => readFileSync(join(infraDir, f), "utf8"))
    .join("\n");
  expect(sources).not.toMatch(/resource\s+"azurerm_log_analytics_workspace"/);
});

it("never declares azurerm_storage_account (its keys and connection strings would enter state)", () => {
  const sources = readdirSync(infraDir)
    .filter((f) => f.endsWith(".tf"))
    .map((f) => readFileSync(join(infraDir, f), "utf8"))
    .join("\n");
  expect(sources).not.toMatch(/resource\s+"azurerm_storage_account"/);
});

// `terraform test` cannot inspect `lifecycle`, so the rule is asserted on the source.
it("JIT-managed resources ignore tags and public network access", () => {
  const ignored = (file: string): string => {
    const src = readFileSync(join(infraDir, file), "utf8");
    // The whole `ignore_changes = [ ... ]` line (each list is on one line).
    return /^\s*ignore_changes\s*=\s*(.*)$/m.exec(src)?.[1] ?? "";
  };
  for (const [file, publicProp] of [
    ["keyvault.tf", "public_network_access_enabled"],
    ["registry.tf", "public_network_access_enabled"],
    ["openai.tf", "public_network_access_enabled"],
    ["postgres.tf", "public_network_access_enabled"],
    ["storage.tf", "body.properties.publicNetworkAccess"],
  ] as const) {
    const list = ignored(file);
    expect(list, `${file} ignores ${publicProp}`).toContain(publicProp);
    expect(list, `${file} ignores tags`).toMatch(/[[\s,]tags[\],\s]/);
  }
});

describeTerraform("terraform", () => {
  it("infra root terraform tests pass", () => {
    const { code, output } = runTerraformTests("infra");
    expect(code, output).toBe(0);
  }, 300_000);

  it("apps root terraform tests pass", () => {
    const { code, output } = runTerraformTests("apps");
    expect(code, output).toBe(0);
  }, 300_000);
});
