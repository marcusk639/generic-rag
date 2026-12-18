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

/** Every bracket-balanced `ignore_changes = [ ... ]` list in a file (may span lines). */
function ignoreChangesLists(src: string): string[] {
  const lists: string[] = [];
  const re = /ignore_changes\s*=\s*\[/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    let depth = 1;
    let i = re.lastIndex;
    while (i < src.length && depth > 0) {
      if (src[i] === "[") depth += 1;
      if (src[i] === "]") depth -= 1;
      i += 1;
    }
    lists.push(src.slice(re.lastIndex, i - 1));
  }
  return lists;
}

// `terraform test` cannot inspect `lifecycle`, so the rule is asserted on the source.
it("JIT-managed resources ignore tags and public network access", () => {
  const word = (list: string, name: string) =>
    new RegExp(`(^|[\\s,])${name.replace(/\./g, "\\.")}(?=[\\s,]|$)`).test(
      list,
    );
  // [file, public-access attribute, network-rule block (null: firewall rules are separate resources)]
  for (const [file, publicProp, networkBlock] of [
    ["keyvault.tf", "public_network_access_enabled", "network_acls"],
    ["registry.tf", "public_network_access_enabled", "network_rule_set"],
    ["openai.tf", "public_network_access_enabled", "network_acls"],
    ["postgres.tf", "public_network_access_enabled", null],
    [
      "storage.tf",
      "body.properties.publicNetworkAccess",
      "body.properties.networkAcls",
    ],
  ] as const) {
    const lists = ignoreChangesLists(
      readFileSync(join(infraDir, file), "utf8"),
    );
    const required = [
      publicProp,
      "tags",
      ...(networkBlock ? [networkBlock] : []),
    ];
    const ok = lists.some((list) => required.every((n) => word(list, n)));
    expect(
      ok,
      `${file}: some ignore_changes list must include ${required.join(", ")}`,
    ).toBe(true);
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
