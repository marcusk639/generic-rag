import { withAccess } from "./access/jit.js";
import { leaseTargetsFor } from "./access/targets.js";
import type { AppSpec } from "./app-spec.js";
import { buildAppSpecs } from "./app-specs/index.js";
import { buildAppsVars } from "./apps-vars.js";
import { VAR_FILE_SUFFIX, type DeployDeps } from "./deploy-infra.js";
import type { InfraOutputs } from "./infra-outputs.js";
import { requiredOperatorSecrets } from "./secrets.js";
import type { DeploySettings } from "./settings.js";
import { backendConfigArgs } from "./tf.js";

export class MissingSecretsError extends Error {
  readonly names: string[];

  /** `operator`: the subset of `names` a person must set; the rest the infra phase seeds. */
  constructor(vault: string, names: string[], operator: readonly string[]) {
    const manual = names.filter((n) => operator.includes(n));
    const seeded = names.filter((n) => !operator.includes(n));
    const lines = [
      `Key Vault ${vault} is missing ${names.length} secret(s): ${names.join(", ")}.`,
    ];
    if (manual.length > 0) {
      lines.push(
        "Operator secrets: open access, then set each one from a file (never on the command line):",
        "  pnpm azure:access --settings <file> open keyvault",
        ...manual.map(
          (n) =>
            `  az keyvault secret set --vault-name ${vault} --name ${n} --file <path>`,
        ),
      );
    }
    if (seeded.length > 0) {
      lines.push(
        `Generated and derived secrets (${seeded.join(", ")}) are seeded by the infra phase; run it first:`,
        "  pnpm azure:deploy --settings <file> --phase infra",
      );
    }
    super(lines.join("\n"));
    this.name = "MissingSecretsError";
    this.names = names;
  }
}

export class MigrationFailedError extends Error {
  readonly execution: string;

  constructor(execution: string, status: string) {
    super(`rag-migrate execution ${execution} ended as ${status}`);
    this.name = "MigrationFailedError";
    this.execution = execution;
  }
}

/** Rollout order. Each stage has its own Terraform state, and is applied even when empty. */
export const STAGES: readonly { name: string; apps: readonly string[] }[] = [
  { name: "sidecars", apps: ["rag-parser", "rag-ollama-scanner"] },
  { name: "migrate", apps: ["rag-migrate"] },
  { name: "worker", apps: ["rag-worker"] },
  { name: "backends", apps: ["rag-api", "rag-mcp"] },
  { name: "frontends", apps: ["rag-web", "rag-teams-bot"] },
];

export const APPS_LEASE_MINUTES = 240;
const POLL_MS = 10_000;
const REVISION_TIMEOUT_MS = 10 * 60_000;
const SMOKE_TIMEOUT_MS = 3 * 60_000;
const MIGRATION_TIMEOUT_MS = 30 * 60_000;
const APPLY_RETRY_MS = 60_000;
const MIGRATE_JOB = "rag-migrate";

const tokens = (out: string): string[] =>
  out.split(/[\t\r\n]+/).filter(Boolean);

/** Runs `check` every 10 s until it returns a value; throws `timeoutMessage` after `timeoutMs`. */
async function pollUntil<T>(
  deps: DeployDeps,
  timeoutMs: number,
  timeoutMessage: string,
  check: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = deps.now().getTime() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result !== undefined) return result;
    if (deps.now().getTime() >= deadline) throw new Error(timeoutMessage);
    await deps.sleep(POLL_MS);
  }
}

async function waitForRevision(
  s: DeploySettings,
  app: string,
  deps: DeployDeps,
): Promise<void> {
  await pollUntil(
    deps,
    REVISION_TIMEOUT_MS,
    `${app} did not reach a ready latest revision within 10 min`,
    async () => {
      const [latest, ready] = tokens(
        await deps.az([
          "containerapp",
          "show",
          "-n",
          app,
          "-g",
          s.resourceGroup,
          "--query",
          "[properties.latestRevisionName,properties.latestReadyRevisionName]",
          "-o",
          "tsv",
        ]),
      );
      return latest && latest !== "None" && latest === ready ? true : undefined;
    },
  );
}

async function runMigration(
  s: DeploySettings,
  deps: DeployDeps,
): Promise<void> {
  const execution = (
    await deps.az([
      "containerapp",
      "job",
      "start",
      "-n",
      MIGRATE_JOB,
      "-g",
      s.resourceGroup,
      "--query",
      "name",
      "-o",
      "tsv",
    ])
  ).trim();
  await pollUntil(
    deps,
    MIGRATION_TIMEOUT_MS,
    `${MIGRATE_JOB} execution ${execution} did not finish within 30 min`,
    async () => {
      const status = (
        await deps.az([
          "containerapp",
          "job",
          "execution",
          "show",
          "-n",
          MIGRATE_JOB,
          "-g",
          s.resourceGroup,
          "--job-execution-name",
          execution,
          "--query",
          "properties.status",
          "-o",
          "tsv",
        ])
      ).trim();
      if (status === "Succeeded") return true;
      if (["Failed", "Stopped", "Degraded"].includes(status)) {
        throw new MigrationFailedError(execution, status);
      }
      return undefined;
    },
  );
}

async function applyStage(
  s: DeploySettings,
  o: InfraOutputs,
  stage: string,
  specs: AppSpec[],
  deps: DeployDeps,
): Promise<void> {
  const vars = await deps.tempFile(
    JSON.stringify(buildAppsVars(specs, o, s.location, s.cloud.azure)),
    VAR_FILE_SUFFIX,
  );
  try {
    await deps.tf("apps", [
      "init",
      ...backendConfigArgs(s, `${s.name}/apps-${stage}.tfstate`),
    ]);
    const apply = ["apply", "-auto-approve", `-var-file=${vars.path}`];
    try {
      await deps.tf("apps", apply);
    } catch (e) {
      // A role assignment from an earlier stage may not have propagated yet.
      deps.log(
        `azure:deploy: ${stage} apply failed (${e instanceof Error ? e.message.split("\n")[0] : String(e)}); retrying once in 60 s`,
      );
      await deps.sleep(APPLY_RETRY_MS);
      await deps.tf("apps", apply);
    }
  } finally {
    await vars.remove();
  }
}

/** Applies every stage in order, waiting for revisions and the migration before moving on. */
export async function applyStages(
  s: DeploySettings,
  o: InfraOutputs,
  specs: AppSpec[],
  deps: DeployDeps,
): Promise<void> {
  const staged = new Set(STAGES.flatMap((st) => st.apps));
  const unassigned = specs.filter((a) => !staged.has(a.name));
  if (unassigned.length > 0) {
    throw new Error(
      `no rollout stage for: ${unassigned.map((a) => a.name).join(", ")}`,
    );
  }
  for (const stage of STAGES) {
    const inStage = specs.filter((a) => stage.apps.includes(a.name));
    await applyStage(s, o, stage.name, inStage, deps);
    for (const app of inStage) {
      if (app.kind === "app") await waitForRevision(s, app.name, deps);
    }
    if (inStage.some((a) => a.name === MIGRATE_JOB)) {
      await runMigration(s, deps);
    }
  }
}

/** Every secret the rollout needs: the operator rows plus every secretRef any spec uses. */
async function checkSecrets(
  s: DeploySettings,
  o: InfraOutputs,
  specs: AppSpec[],
  deps: DeployDeps,
): Promise<void> {
  const present = new Set(
    tokens(
      await deps.az([
        "keyvault",
        "secret",
        "list",
        "--vault-name",
        o.keyVaultName,
        "--query",
        "[].name",
        "-o",
        "tsv",
      ]),
    ),
  );
  const operator = requiredOperatorSecrets(s);
  const required = new Set([
    ...operator,
    ...specs.flatMap((a) => a.secrets.map((x) => x.name)),
  ]);
  const missing = [...required].filter((n) => !present.has(n));
  if (missing.length > 0) {
    throw new MissingSecretsError(o.keyVaultName, missing, operator);
  }
}

async function checkImages(
  o: InfraOutputs,
  specs: AppSpec[],
  deps: DeployDeps,
): Promise<void> {
  const prefix = `${o.acrLoginServer}/`;
  const images = new Set(specs.map((a) => a.image.replace(prefix, "")));
  for (const image of images) {
    try {
      await deps.az([
        "acr",
        "repository",
        "show",
        "-n",
        o.acrName,
        "--image",
        image,
        "-o",
        "none",
      ]);
    } catch (e) {
      throw new Error(
        `image ${image} is not in registry ${o.acrName}; build and push it first: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

async function smokeCheck(
  o: InfraOutputs,
  specs: AppSpec[],
  deps: DeployDeps,
): Promise<void> {
  const failures: string[] = [];
  for (const app of specs) {
    if (!app.ingress?.external || !app.probePath) continue;
    const url = `https://${app.name}.${o.containerAppsDefaultDomain}${app.probePath}`;
    // A just-ready revision can take longer than one request timeout to answer
    // through ingress, so each URL is retried until SMOKE_TIMEOUT_MS.
    let last = "";
    try {
      await pollUntil(deps, SMOKE_TIMEOUT_MS, "", async () => {
        try {
          const status = await deps.httpStatus(url);
          if (status === 200) return true;
          last = `${app.name}: ${url} answered ${status}`;
        } catch (e) {
          last = `${app.name}: ${url} failed: ${e instanceof Error ? e.message : String(e)}`;
        }
        return undefined;
      });
    } catch {
      failures.push(last);
    }
  }
  if (failures.length > 0) {
    throw new Error(`Smoke check failed:\n  ${failures.join("\n  ")}`);
  }
}

/**
 * Preflight (every referenced secret, images), the staged Terraform rollout, then an
 * HTTP smoke check of every external app. Access leases are closed before the
 * smoke check starts.
 */
export async function deployApps(
  s: DeploySettings,
  o: InfraOutputs,
  imageTag: string,
  deps: DeployDeps,
): Promise<void> {
  const specs = buildAppSpecs(s, o, imageTag);
  await withAccess(
    leaseTargetsFor("apps", deps.inVnet),
    s,
    o,
    deps,
    async () => {
      await deps.az(["account", "set", "--subscription", s.subscriptionId]);
      await checkSecrets(s, o, specs, deps);
      await checkImages(o, specs, deps);
      await applyStages(s, o, specs, deps);
    },
    // Longer than the worst-case rollout, so the hourly sweep cannot close access mid-apply.
    { minutes: APPS_LEASE_MINUTES },
  );
  await smokeCheck(o, specs, deps);
}
