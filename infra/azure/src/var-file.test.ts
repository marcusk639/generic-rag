import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { describeTerraform } from "../test/terraform.js";
import { buildInfraSecretVars } from "./infra-vars.js";
import { createTempFile } from "./temp-file.js";

describeTerraform("real terraform var files", () => {
  it("parses the *.tfvars.json files the CLI writes, with a sensitive ephemeral variable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rag-tf-scratch-"));
    writeFileSync(
      join(dir, "main.tf"),
      [
        'variable "name" { type = string }',
        'variable "postgres_admin_password" {',
        "  type      = string",
        "  sensitive = true",
        "  ephemeral = true",
        "}",
      ].join("\n"),
    );
    const env = { ...process.env, TF_IN_AUTOMATION: "1" };
    const run = (args: string[]) =>
      spawnSync("terraform", [`-chdir=${dir}`, ...args], {
        env,
        encoding: "utf8",
      });
    const init = run(["init", "-input=false", "-no-color"]);
    expect(init.status, init.stdout + init.stderr).toBe(0);

    const plain = await createTempFile(
      JSON.stringify({ name: "x" }),
      ".tfvars.json",
    );
    const secret = await createTempFile(
      JSON.stringify(buildInfraSecretVars("Aa1-TOPSECRET")),
      ".tfvars.json",
    );
    try {
      const plan = run([
        "plan",
        "-input=false",
        "-no-color",
        `-var-file=${plain.path}`,
        `-var-file=${secret.path}`,
      ]);
      const output = plan.stdout + plan.stderr;
      expect(plan.status, output).toBe(0);
      expect(output).not.toContain("Aa1-TOPSECRET");
    } finally {
      await plain.remove();
      await secret.remove();
    }
  });
});
