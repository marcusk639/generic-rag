import { withAccess, type AccessDeps } from "./access/jit.js";
import { buildInfraSecretVars, buildInfraVars } from "./infra-vars.js";
import { parseInfraOutputs, type InfraOutputs } from "./infra-outputs.js";
import {
  DATABASE_URL_SECRET,
  GENERATED_SECRETS,
  POSTGRES_PASSWORD_SECRET,
  SCOPE_BOT_SECRET,
  SCOPE_SECRETS_SECRET,
  SCOPE_WEB_SECRET,
  databaseUrl,
  generateSecret,
} from "./secrets.js";
import type { DeploySettings } from "./settings.js";
import { backendConfigArgs, type Tf } from "./tf.js";

export interface DeployDeps extends AccessDeps {
  tf: Tf;
  httpStatus: (url: string) => Promise<number>;
  randomBytes: (n: number) => Buffer;
  /** Writes `content` to a new file with mode 0600. */
  tempFile: (
    content: string,
  ) => Promise<{ path: string; remove: () => Promise<void> }>;
}

export { backendConfigArgs } from "./tf.js";

export const infraStateKey = (s: DeploySettings): string =>
  `${s.name}/infra.tfstate`;

const lines = (out: string): string[] =>
  out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

/** `az keyvault secret show` value, or null when the secret does not exist. */
async function readSecret(
  vault: string,
  name: string,
  deps: DeployDeps,
): Promise<string | null> {
  try {
    const out = await deps.az([
      "keyvault",
      "secret",
      "show",
      "--vault-name",
      vault,
      "-n",
      name,
      "--query",
      "value",
      "-o",
      "tsv",
    ]);
    return out.replace(/\r?\n$/, "");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/SecretNotFound|not found/i.test(message)) return null;
    throw e;
  }
}

async function writeSecret(
  vault: string,
  name: string,
  value: string,
  deps: DeployDeps,
): Promise<void> {
  const file = await deps.tempFile(value);
  try {
    await deps.az([
      "keyvault",
      "secret",
      "set",
      "--vault-name",
      vault,
      "--name",
      name,
      "--file",
      file.path,
      "--encoding",
      "utf-8",
      "-o",
      "none",
    ]);
  } finally {
    await file.remove();
  }
}

async function preflight(s: DeploySettings, deps: DeployDeps): Promise<void> {
  await deps.az(["account", "set", "--subscription", s.subscriptionId]);
  const failure = (what: string, e: unknown): Error =>
    new Error(`${what}: ${e instanceof Error ? e.message : String(e)}`);
  try {
    await deps.az(["group", "show", "-n", s.resourceGroup, "-o", "none"]);
  } catch (e) {
    throw failure(
      `create resource group ${s.resourceGroup} first (runbook §2)`,
      e,
    );
  }
  try {
    await deps.az([
      "storage",
      "account",
      "show",
      "-n",
      s.terraformState.storageAccount,
      "-g",
      s.terraformState.resourceGroup,
      "-o",
      "none",
    ]);
  } catch (e) {
    throw failure("create the Terraform state account first (runbook §2)", e);
  }
}

/** The environment's Key Vault name, or null before the first apply (management plane only). */
async function findVault(
  s: DeploySettings,
  deps: DeployDeps,
): Promise<string | null> {
  const names = lines(
    await deps.az([
      "keyvault",
      "list",
      "-g",
      s.resourceGroup,
      "--query",
      "[].name",
      "-o",
      "tsv",
    ]),
  );
  if (names.length > 1) {
    throw new Error(
      `expected one Key Vault in ${s.resourceGroup}, found ${names.length}: ${names.join(", ")}`,
    );
  }
  return names[0] ?? null;
}

/** Applies (or plans) the infra root with the password in its own 0600 var file. */
async function runInfraRoot(
  s: DeploySettings,
  deps: DeployDeps,
  password: string,
  planOnly: boolean,
): Promise<void> {
  const vars = await deps.tempFile(JSON.stringify(buildInfraVars(s)));
  try {
    const secretVars = await deps.tempFile(
      JSON.stringify(buildInfraSecretVars(password)),
    );
    try {
      await deps.tf("infra", [
        "init",
        ...backendConfigArgs(s, infraStateKey(s)),
      ]);
      const varFiles = [
        `-var-file=${vars.path}`,
        `-var-file=${secretVars.path}`,
      ];
      if (planOnly) {
        deps.log((await deps.tf("infra", ["plan", ...varFiles])).trimEnd());
      } else {
        await deps.tf("infra", ["apply", "-auto-approve", ...varFiles]);
      }
    } finally {
      await secretVars.remove();
    }
  } finally {
    await vars.remove();
  }
}

/**
 * Creates missing generated secrets, then rewrites the Postgres password and
 * the derived secrets when their value differs. Existing generated values are
 * never replaced.
 */
async function seedSecrets(
  o: InfraOutputs,
  password: string,
  deps: DeployDeps,
): Promise<void> {
  const vault = o.keyVaultName;
  const present = new Set(
    lines(
      await deps.az([
        "keyvault",
        "secret",
        "list",
        "--vault-name",
        vault,
        "--query",
        "[].name",
        "-o",
        "tsv",
      ]),
    ),
  );

  const scope = new Map<string, string>();
  for (const name of GENERATED_SECRETS) {
    if (name === POSTGRES_PASSWORD_SECRET) continue;
    const isScope = name === SCOPE_WEB_SECRET || name === SCOPE_BOT_SECRET;
    if (present.has(name)) {
      const existing = isScope ? await readSecret(vault, name, deps) : null;
      if (isScope && existing !== null) scope.set(name, existing);
      continue;
    }
    const value = generateSecret(name, deps.randomBytes);
    await writeSecret(vault, name, value, deps);
    if (isScope) scope.set(name, value);
  }

  const stored = present.has(POSTGRES_PASSWORD_SECRET)
    ? await readSecret(vault, POSTGRES_PASSWORD_SECRET, deps)
    : null;
  if (stored !== password) {
    await writeSecret(vault, POSTGRES_PASSWORD_SECRET, password, deps);
  }

  const derived: [string, string][] = [
    [
      DATABASE_URL_SECRET,
      databaseUrl(o.postgresAdminUser, password, o.postgresFqdn),
    ],
    [
      SCOPE_SECRETS_SECRET,
      `${scope.get(SCOPE_WEB_SECRET) ?? ""},${scope.get(SCOPE_BOT_SECRET) ?? ""}`,
    ],
  ];
  for (const [name, value] of derived) {
    const current = present.has(name)
      ? await readSecret(vault, name, deps)
      : null;
    if (current !== value) await writeSecret(vault, name, value, deps);
  }
}

async function readOutputs(deps: DeployDeps): Promise<InfraOutputs> {
  return parseInfraOutputs(
    JSON.parse(await deps.tf("infra", ["output", "-json"])),
  );
}

async function rollout(
  s: DeploySettings,
  deps: DeployDeps,
  opts: { planOnly: boolean },
  vault: string | null,
  keyVaultOpen: boolean,
): Promise<InfraOutputs | null> {
  const stored = vault
    ? await readSecret(vault, POSTGRES_PASSWORD_SECRET, deps)
    : null;
  const password =
    stored ?? generateSecret(POSTGRES_PASSWORD_SECRET, deps.randomBytes);

  await runInfraRoot(s, deps, password, opts.planOnly);
  if (opts.planOnly) return null;

  const outputs = await readOutputs(deps);
  const seed = () => seedSecrets(outputs, password, deps);
  if (keyVaultOpen) await seed();
  else await withAccess(["keyvault"], s, outputs, deps, seed);
  return outputs;
}

/**
 * Preflight, then the infra root, then the Key Vault secrets. Returns the
 * outputs (null for `planOnly`). Every access lease is closed on the way out.
 */
export async function deployInfra(
  s: DeploySettings,
  deps: DeployDeps,
  opts: { planOnly: boolean },
): Promise<InfraOutputs | null> {
  await preflight(s, deps);
  return withAccess(["state"], s, null, deps, async () => {
    const vault = await findVault(s, deps);
    if (!vault) return rollout(s, deps, opts, null, false);
    // Only the vault name is known before the first read of the outputs.
    const known = { keyVaultName: vault } as InfraOutputs;
    return withAccess(["keyvault"], s, known, deps, () =>
      rollout(s, deps, opts, vault, true),
    );
  });
}

/** Reads `terraform output` for the infra root inside a state lease that is closed afterwards. */
export async function readInfraOutputs(
  s: DeploySettings,
  deps: DeployDeps,
): Promise<InfraOutputs> {
  return withAccess(["state"], s, null, deps, async () => {
    await deps.tf("infra", ["init", ...backendConfigArgs(s, infraStateKey(s))]);
    return readOutputs(deps);
  });
}
