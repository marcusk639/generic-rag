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
