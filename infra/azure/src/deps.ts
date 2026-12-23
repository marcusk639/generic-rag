import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { createAz } from "./az.js";
import type { DeployDeps } from "./deploy-infra.js";
import { publicIp } from "./public-ip.js";
import { runnerInVnet, terraformAuthEnv } from "./runner.js";
import type { DeploySettings } from "./settings.js";
import { createTempFile } from "./temp-file.js";
import { createTf } from "./tf.js";

const PKG_DIR = resolve(import.meta.dirname, "..");
const HTTP_TIMEOUT_MS = 15_000;

/** `--settings` is relative to where the user ran `pnpm`, not to this package. */
export function resolveSettingsPath(path: string): string {
  return resolve(process.env.INIT_CWD ?? process.cwd(), path);
}

/** The real runners for both CLIs. Progress goes to stderr; results go to stdout. */
export function createDeployDeps(s: DeploySettings): DeployDeps {
  // Validated before anything runs: an unknown RAG_RUNNER_IN_VNET value throws.
  const inVnet = runnerInVnet(process.env);
  const authEnv = terraformAuthEnv(process.env);
  return {
    az: createAz(),
    log: (line) => {
      process.stderr.write(`${line}\n`);
    },
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    now: () => new Date(),
    publicIp: () => publicIp(),
    inVnet,
    tf: createTf({
      pkgDir: PKG_DIR,
      subscriptionId: s.subscriptionId,
      authEnv,
    }),
    httpStatus: async (url) => {
      const response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      return response.status;
    },
    randomBytes: (n) => randomBytes(n),
    tempFile: createTempFile,
  };
}
