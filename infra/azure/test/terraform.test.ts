import { expect, it } from "vitest";
import { describeTerraform, runTerraformTests } from "./terraform.js";

describeTerraform("terraform", () => {
  it("infra root terraform tests pass", () => {
    const { code, output } = runTerraformTests("infra");
    expect(code, output).toBe(0);
  }, 300_000);
});
