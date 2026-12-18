import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deployHarness } from "../test/fake-tf.js";
import { parseCliArgs, runDeploy } from "./cli.js";
import { exampleSettings } from "./test-fixtures.js";

describe("deploy CLI", () => {
  it("requires --tag unless the phase is infra", () => {
    expect(() => parseCliArgs(["--settings", "x.json"])).toThrow("--tag");
    expect(
      parseCliArgs(["--settings", "x.json", "--phase", "infra"]).phase,
    ).toBe("infra");
    expect(parseCliArgs(["--settings", "x.json", "--tag", "abc"]).phase).toBe(
      "all",
    );
  });

  it("allows --plan only for the infra phase", () => {
    expect(() =>
      parseCliArgs(["--settings", "x.json", "--tag", "abc", "--plan"]),
    ).toThrow("--plan");
    expect(
      parseCliArgs(["--settings", "x.json", "--phase", "infra", "--plan"]).plan,
    ).toBe(true);
  });

  it("writes the registry to GITHUB_OUTPUT after the infra phase", async () => {
    const h = deployHarness();
    const out = join(mkdtempSync(join(tmpdir(), "gh-out-")), "out");
    await runDeploy(
      { settings: "x", phase: "infra", plan: false },
      exampleSettings(),
      h.deps,
      out,
    );
    expect(readFileSync(out, "utf8")).toBe(
      `acr_login_server=${h.outputs.acrLoginServer}\nacr_name=${h.outputs.acrName}\n`,
    );
  });
});
