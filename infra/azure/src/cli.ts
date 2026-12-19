import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { installLeaseSignalHandlers } from "./access/open-leases.js";
import { deployApps } from "./deploy-apps.js";
import {
  deployInfra,
  readInfraOutputs,
  type DeployDeps,
} from "./deploy-infra.js";
import { createDeployDeps, resolveSettingsPath } from "./deps.js";
import type { InfraOutputs } from "./infra-outputs.js";
import { loadSettings, type DeploySettings } from "./settings.js";
import { terraformRunning } from "./tf.js";

export type Phase = "infra" | "apps" | "all";

export interface CliArgs {
  settings: string;
  tag?: string;
  phase: Phase;
  plan: boolean;
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  const { values } = parseArgs({
    args: argv.filter((a) => a !== "--"),
    options: {
      settings: { type: "string" },
      tag: { type: "string" },
      phase: { type: "string", default: "all" },
      plan: { type: "boolean", default: false },
    },
    strict: true,
  });
  if (!values.settings) throw new Error("--settings <path> is required");
  const phase = values.phase;
  if (phase !== "infra" && phase !== "apps" && phase !== "all") {
    throw new Error("--phase must be infra, apps or all");
  }
  if (phase !== "infra" && !values.tag) {
    throw new Error("--tag <git sha> is required unless --phase infra");
  }
  if (values.tag && !/^[0-9a-f]{7,40}$/.test(values.tag)) {
    throw new Error(
      "--tag must be a git SHA (7-40 hex characters), never latest",
    );
  }
  if (values.plan && phase !== "infra") {
    throw new Error("--plan only applies to --phase infra");
  }
  return {
    settings: values.settings,
    tag: values.tag,
    phase,
    plan: values.plan ?? false,
  };
}

export async function runDeploy(
  args: CliArgs,
  s: DeploySettings,
  deps: DeployDeps,
  githubOutput: string | undefined,
): Promise<void> {
  let outputs: InfraOutputs | null = null;
  if (args.phase === "infra" || args.phase === "all") {
    outputs = await deployInfra(s, deps, { planOnly: args.plan });
    if (outputs && githubOutput) {
      appendFileSync(
        githubOutput,
        `acr_login_server=${outputs.acrLoginServer}\nacr_name=${outputs.acrName}\n`,
      );
    }
  }
  if (args.phase === "apps" || args.phase === "all") {
    const o = outputs ?? (await readInfraOutputs(s, deps));
    await deployApps(s, o, args.tag ?? "", deps);
  }
}

async function main(): Promise<void> {
  // A cancelled or timed-out job closes its open leases before exiting.
  // The `state` lease stays open while terraform (which got the same Ctrl-C) saves state.
  installLeaseSignalHandlers(process, {
    write: (text) => process.stderr.write(text),
    exit: (code) => process.exit(code),
    busy: terraformRunning,
  });
  const args = parseCliArgs(process.argv.slice(2));
  const s = loadSettings(resolveSettingsPath(args.settings));
  await runDeploy(args, s, createDeployDeps(s), process.env.GITHUB_OUTPUT);
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  main().catch((e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  });
}
