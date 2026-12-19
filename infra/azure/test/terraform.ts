import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe } from "vitest";

const terraformDir = join(import.meta.dirname, "../terraform");
const env = { ...process.env, TF_IN_AUTOMATION: "1" };

export function terraformAvailable(): boolean {
  return spawnSync("terraform", ["version"], { env }).status === 0;
}

/** Runs `init -backend=false` then `terraform test` in a root module. */
export function runTerraformTests(root: "infra" | "apps"): {
  code: number;
  output: string;
} {
  const chdir = `-chdir=${join(terraformDir, root)}`;
  // Its own data dir: after a deploy, the module's .terraform points at the real
  // azurerm backend, and `init -backend=false` there still tries to load that state.
  const runEnv = {
    ...env,
    TF_DATA_DIR: join(tmpdir(), "rag-infra-azure-tftest", root),
  };
  const init = spawnSync(
    "terraform",
    [chdir, "init", "-backend=false", "-input=false", "-no-color"],
    { env: runEnv, encoding: "utf8" },
  );
  if (init.status !== 0) {
    return { code: init.status ?? 1, output: `${init.stdout}${init.stderr}` };
  }
  const test = spawnSync("terraform", [chdir, "test", "-no-color"], {
    env: runEnv,
    encoding: "utf8",
  });
  return { code: test.status ?? 1, output: `${test.stdout}${test.stderr}` };
}

/**
 * Skips when Terraform is absent, except under REQUIRE_TERRAFORM=1 (CI), where
 * the suite runs and fails because the spawn cannot start.
 */
export const describeTerraform: (name: string, fn: () => void) => void =
  describe.skipIf(
    !terraformAvailable() && process.env.REQUIRE_TERRAFORM !== "1",
  );
