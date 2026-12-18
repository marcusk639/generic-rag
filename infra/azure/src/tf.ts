import { execFile } from "node:child_process";
import { join } from "node:path";
import type { DeploySettings } from "./settings.js";

/** Runs `terraform -chdir=<pkg>/terraform/<root> <args>`; rejects with `TfError`. */
export type Tf = (
  root: "infra" | "apps",
  args: readonly string[],
) => Promise<string>;

/** The process runner: resolves stdout, rejects with an Error whose message is stderr. */
export type Exec = (
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<string>;

export class TfError extends Error {
  readonly stderr: string;

  constructor(args: readonly string[], stderr: string) {
    // Only the command word goes in the message; later arguments may be paths to secret files.
    super(`terraform ${args[0] ?? ""} failed: ${stderr.trim()}`);
    this.name = "TfError";
    this.stderr = stderr;
  }
}

/** `-backend-config` pairs for the `azurerm` backend (Entra auth, no keys). */
export function backendConfigArgs(s: DeploySettings, key: string): string[] {
  const { resourceGroup, storageAccount, container } = s.terraformState;
  return [
    `resource_group_name=${resourceGroup}`,
    `storage_account_name=${storageAccount}`,
    `container_name=${container}`,
    `key=${key}`,
    `subscription_id=${s.subscriptionId}`,
    "use_azuread_auth=true",
  ].map((pair) => `-backend-config=${pair}`);
}

const execTerraform: Exec = (file, args, env) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { env, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr || error.message));
          return;
        }
        resolve(stdout);
      },
    );
  });

/** Flags every subcommand gets right after its name. */
function flagsFor(command: string | undefined): string[] {
  switch (command) {
    case "init":
      return ["-input=false", "-no-color", "-reconfigure"];
    case "plan":
    case "apply":
      return ["-input=false", "-no-color"];
    default:
      return ["-no-color"];
  }
}

export function createTf(
  opts: { pkgDir: string; subscriptionId: string },
  exec: Exec = execTerraform,
): Tf {
  return async (root, args) => {
    const [command, ...rest] = args;
    const full = [
      `-chdir=${join(opts.pkgDir, "terraform", root)}`,
      ...(command ? [command] : []),
      ...flagsFor(command),
      ...rest,
    ];
    try {
      return await exec("terraform", full, {
        ...process.env,
        TF_IN_AUTOMATION: "1",
        ARM_SUBSCRIPTION_ID: opts.subscriptionId,
      });
    } catch (e) {
      throw new TfError(args, e instanceof Error ? e.message : String(e));
    }
  };
}
