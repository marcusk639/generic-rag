import { execFile } from "node:child_process";
import { join } from "node:path";
import { assertNotShuttingDown } from "./access/open-leases.js";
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
    // The state account's cloud, matching the providers' `environment`.
    `environment=${s.cloud.azure}`,
  ].map((pair) => `-backend-config=${pair}`);
}

let running = 0;

/** True while a terraform child is alive; it may be saving state or releasing its lock. */
export function terraformRunning(): boolean {
  return running > 0;
}

export const execTerraform: Exec = (file, args, env) =>
  new Promise((resolve, reject) => {
    running += 1;
    try {
      execFile(
        file,
        [...args],
        { env, maxBuffer: 64 * 1024 * 1024 },
        (error, stdout, stderr) => {
          running -= 1;
          if (error) {
            reject(new Error(stderr || error.message));
            return;
          }
          resolve(stdout);
        },
      );
    } catch (e) {
      // execFile throws synchronously on invalid arguments; the callback never runs.
      running -= 1;
      reject(e instanceof Error ? e : new Error(String(e)));
    }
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
  opts: {
    pkgDir: string;
    subscriptionId: string;
    /** Overrides the inherited Azure auth variables (the in-VNet runner's managed identity). */
    authEnv?: Readonly<Record<string, string>>;
  },
  exec: Exec = execTerraform,
): Tf {
  return async (root, args) => {
    // After a signal no new terraform run starts: the handler is closing the leases it would need.
    assertNotShuttingDown();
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
        ...opts.authEnv,
        TF_IN_AUTOMATION: "1",
        ARM_SUBSCRIPTION_ID: opts.subscriptionId,
      });
    } catch (e) {
      throw new TfError(args, e instanceof Error ? e.message : String(e));
    }
  };
}
