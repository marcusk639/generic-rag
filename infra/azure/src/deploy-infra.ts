import { withAccess, type AccessDeps } from "./access/jit.js";
import { leaseTargetsFor, type AccessTarget } from "./access/targets.js";
import { buildInfraSecretVars, buildInfraVars } from "./infra-vars.js";
import { parseInfraOutputs, type InfraOutputs } from "./infra-outputs.js";
import {
  DATABASE_URL_EDGE_SECRET,
  DATABASE_URL_SECRET,
  GENERATED_SECRETS,
  POSTGRES_PASSWORD_SECRET,
  SCOPE_BOT_SECRET,
  SCOPE_SECRETS_SECRET,
  SCOPE_WEB_SECRET,
  databaseUrl,
  entraDatabaseUrl,
  generateSecret,
  identityName,
} from "./secrets.js";
import type { DeploySettings } from "./settings.js";
import { backendConfigArgs, type Tf } from "./tf.js";
import { redact, type Redactions } from "./redact.js";

export interface DeployDeps extends AccessDeps {
  tf: Tf;
  httpStatus: (url: string) => Promise<number>;
  randomBytes: (n: number) => Buffer;
  /** Writes `content` to a new file with mode 0600, its name ending in `suffix`. */
  tempFile: (
    content: string,
    suffix?: string,
  ) => Promise<{ path: string; remove: () => Promise<void> }>;
}

/** Terraform reads a var file as JSON only when its name ends in `.json`. */
export const VAR_FILE_SUFFIX = ".tfvars.json";
/** Deploy leases outlive the longest rollout; the access cap is 480. */
export const INFRA_LEASE_MINUTES = 120;

export { backendConfigArgs } from "./tf.js";

export const infraStateKey = (s: DeploySettings): string =>
  `${s.name}/infra.tfstate`;

/** The subset of `wanted` the infra phase leases: all of it, or none on the in-VNet runner. */
const infraLeases = (
  deps: AccessDeps,
  wanted: readonly AccessTarget[],
): AccessTarget[] => {
  const allowed = leaseTargetsFor("infra", deps.inVnet);
  return wanted.filter((t) => allowed.includes(t));
};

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
    if (message.includes("SecretNotFound")) return null;
    throw e;
  }
}

interface StoredPassword {
  value: string;
  version: number;
}

/** The stored Postgres password and the `pwver` tag Terraform last received it under. */
async function readPassword(
  vault: string,
  deps: DeployDeps,
): Promise<StoredPassword | null> {
  try {
    const out = await deps.az([
      "keyvault",
      "secret",
      "show",
      "--vault-name",
      vault,
      "-n",
      POSTGRES_PASSWORD_SECRET,
      "--query",
      "{value:value,version:tags.pwver}",
      "-o",
      "json",
    ]);
    const parsed = JSON.parse(out) as { value: string; version?: string };
    const version = Number(parsed.version);
    return {
      value: parsed.value,
      version: Number.isInteger(version) && version > 0 ? version : 1,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.includes("SecretNotFound")) return null;
    throw e;
  }
}

async function writeSecret(
  vault: string,
  name: string,
  value: string,
  deps: DeployDeps,
  tags: string[] = [],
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
      ...(tags.length > 0 ? ["--tags", ...tags] : []),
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
  version: number,
  planOnly: boolean,
): Promise<void> {
  const vars = await deps.tempFile(
    JSON.stringify(buildInfraVars(s, version)),
    VAR_FILE_SUFFIX,
  );
  try {
    const secretVars = await deps.tempFile(
      JSON.stringify(buildInfraSecretVars(password)),
      VAR_FILE_SUFFIX,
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
  s: DeploySettings,
  o: InfraOutputs,
  password: string,
  version: number,
  stored: StoredPassword | null,
  deps: DeployDeps,
): Promise<void> {
  const vault = o.keyVaultName;
  // First: a later failure must not lose the password the server was given.
  if (!stored || stored.value !== password || stored.version !== version) {
    await writeSecret(vault, POSTGRES_PASSWORD_SECRET, password, deps, [
      `pwver=${version}`,
    ]);
  }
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

  const derived: [string, string][] = [
    ...(s.postgres.auth === "entra"
      ? ([
          [
            DATABASE_URL_SECRET,
            entraDatabaseUrl(identityName(s, "core"), o.postgresFqdn),
          ],
          [
            DATABASE_URL_EDGE_SECRET,
            entraDatabaseUrl(identityName(s, "edge"), o.postgresFqdn),
          ],
        ] as [string, string][])
      : ([
          [
            DATABASE_URL_SECRET,
            databaseUrl(passwordLogin(o), password, o.postgresFqdn),
          ],
        ] as [string, string][])),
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
  secrets: Redactions,
): Promise<InfraOutputs | null> {
  const stored = vault ? await readPassword(vault, deps) : null;
  // A fresh password always travels with a fresh version, or Terraform would
  // never send it to a server that already exists.
  const password =
    stored?.value ?? generateSecret(POSTGRES_PASSWORD_SECRET, deps.randomBytes);
  const version = stored?.version ?? Math.floor(deps.now().getTime() / 1000);
  secrets.add(password);

  await runInfraRoot(s, deps, password, version, opts.planOnly);
  if (opts.planOnly) return null;

  const outputs = await readOutputs(deps);
  if (vault && outputs.keyVaultName !== vault) {
    throw new Error(
      `Key Vault ${vault} was opened, but the infra outputs name ${outputs.keyVaultName}`,
    );
  }
  const seed = () => seedSecrets(s, outputs, password, version, stored, deps);
  if (keyVaultOpen) await seed();
  else {
    await withAccess(infraLeases(deps, ["keyvault"]), s, outputs, deps, seed, {
      minutes: INFRA_LEASE_MINUTES,
    });
  }
  return outputs;
}

const TARGET_NAME_FIELDS = new Set([
  "acrName",
  "postgresServerName",
  "blobAccountName",
  "openaiAccountName",
]);

/** Only `keyVaultName` is known before the outputs are read; any other read throws. */
function vaultOnlyOutputs(keyVaultName: string): InfraOutputs {
  const known: Record<string, unknown> = { keyVaultName };
  return new Proxy(known, {
    get(target, key) {
      if (typeof key === "string" && key in target) return target[key];
      // targetResource builds a lookup of every target name before picking one.
      if (typeof key === "string" && TARGET_NAME_FIELDS.has(key)) {
        return undefined;
      }
      throw new Error(
        `infra outputs are not available yet (read ${String(key)})`,
      );
    },
  }) as unknown as InfraOutputs;
}

/**
 * Preflight, then the infra root, then the Key Vault secrets. Returns the
 * outputs (null for `planOnly`). Every access lease is closed on the way out,
 * and no secret written during the run appears in a thrown error.
 */
export async function deployInfra(
  s: DeploySettings,
  deps: DeployDeps,
  opts: { planOnly: boolean },
): Promise<InfraOutputs | null> {
  const secrets: Redactions = new Set();
  const tracked: DeployDeps = {
    ...deps,
    tempFile: (content, suffix) => {
      if (!suffix) secrets.add(content);
      return deps.tempFile(content, suffix);
    },
  };
  const lease = { minutes: INFRA_LEASE_MINUTES };
  try {
    await preflight(s, tracked);
    return await withAccess(
      infraLeases(tracked, ["state"]),
      s,
      null,
      tracked,
      async () => {
        const vault = await findVault(s, tracked);
        if (!vault) return rollout(s, tracked, opts, null, false, secrets);
        return withAccess(
          infraLeases(tracked, ["keyvault"]),
          s,
          vaultOnlyOutputs(vault),
          tracked,
          () => rollout(s, tracked, opts, vault, true, secrets),
          lease,
        );
      },
      lease,
    );
  } catch (e) {
    throw redact(e, secrets);
  }
}

/**
 * Reads `terraform output` for the infra root inside a state lease that is
 * closed afterwards (no lease on the in-VNet runner).
 */
export async function readInfraOutputs(
  s: DeploySettings,
  deps: DeployDeps,
): Promise<InfraOutputs> {
  return withAccess(infraLeases(deps, ["state"]), s, null, deps, async () => {
    await deps.tf("infra", ["init", ...backendConfigArgs(s, infraStateKey(s))]);
    return readOutputs(deps);
  });
}

/** The admin login for password auth; a server created Entra-only has none. */
function passwordLogin(o: InfraOutputs): string {
  if (!o.postgresAdminUser) {
    throw new Error(
      'postgres.auth is "password", but the Postgres server has no administrator login ' +
        '(it was created with password auth off). Set postgres.auth to "entra".',
    );
  }
  return o.postgresAdminUser;
}
