import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { closeAccess, closeExpired, openAccess } from "./access/jit.js";
import {
  accessStatus,
  type Lease,
  type TargetStatus,
} from "./access/leases.js";

import { installLeaseSignalHandlers } from "./access/open-leases.js";
import { ALL_TARGETS, type AccessTarget } from "./access/targets.js";
import { readInfraOutputs, type DeployDeps } from "./deploy-infra.js";
import { terraformRunning } from "./tf.js";
import { createDeployDeps, resolveSettingsPath } from "./deps.js";
import type { InfraOutputs } from "./infra-outputs.js";
import { loadSettings, type DeploySettings } from "./settings.js";

const COMMANDS = ["open", "close", "status", "close-expired"] as const;
type Command = (typeof COMMANDS)[number];

export interface AccessArgs {
  settings: string;
  command: Command;
  targets: AccessTarget[];
  ip?: string;
  minutes: number;
  all: boolean;
  lease?: string;
}

type Write = (text: string) => void;
type LiveLease = Lease & { expired: boolean };

const DEFAULT_MINUTES = 60;

function isTarget(v: string): v is AccessTarget {
  return (ALL_TARGETS as readonly string[]).includes(v);
}

export function parseAccessArgs(argv: readonly string[]): AccessArgs {
  const { values, positionals } = parseArgs({
    args: argv.filter((a) => a !== "--"),
    allowPositionals: true,
    strict: true,
    options: {
      settings: { type: "string" },
      ip: { type: "string" },
      minutes: { type: "string" },
      all: { type: "boolean", default: false },
      lease: { type: "string" },
    },
  });
  if (!values.settings) throw new Error("--settings <path> is required");
  const [command, ...rest] = positionals;
  if (!command || !(COMMANDS as readonly string[]).includes(command)) {
    throw new Error(`command must be one of: ${COMMANDS.join(", ")}`);
  }
  const targets = rest.map((t) => {
    if (!isTarget(t)) {
      throw new Error(
        `unknown target "${t}"; targets: ${ALL_TARGETS.join(", ")}`,
      );
    }
    return t;
  });
  const minutes = values.minutes ? Number(values.minutes) : DEFAULT_MINUTES;
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error("--minutes must be a positive number");
  }
  const args: AccessArgs = {
    settings: values.settings,
    command: command as Command,
    targets,
    ip: values.ip,
    minutes,
    all: values.all ?? false,
    lease: values.lease,
  };
  if (args.command === "open" && targets.length === 0) {
    throw new Error("open needs at least one target");
  }
  if (
    args.command === "close" &&
    targets.length === 0 &&
    !args.all &&
    !args.lease
  ) {
    throw new Error("close needs <target...>, --all or --lease <id>");
  }
  return args;
}

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** Outputs for targets other than `state`; the state lease is opened and closed inside. */
async function outputsFor(
  s: DeploySettings,
  deps: DeployDeps,
): Promise<InfraOutputs> {
  return readInfraOutputs(s, deps);
}

/**
 * Every target's status. Without readable outputs only `state` can be
 * inspected, so each other target is reported as unreadable (never as clean):
 * the caller then fails instead of claiming success.
 */
async function inspect(
  s: DeploySettings,
  deps: DeployDeps,
): Promise<TargetStatus[]> {
  let o: InfraOutputs | null = null;
  let reason = "";
  try {
    o = await outputsFor(s, deps);
  } catch (e) {
    reason = message(e);
    deps.log(
      `azure:access: could not read the infra outputs (${reason}); only the state target can be inspected`,
    );
  }
  const statuses = await accessStatus(s, o, deps);
  if (o) return statuses;
  const unknown = { name: "", resourceGroup: "", resourceId: "" };
  return [
    ...statuses,
    ...ALL_TARGETS.filter((target) => target !== "state").map(
      (target): TargetStatus => ({
        target,
        resource: unknown,
        publicAccess: false,
        leases: [],
        invalidTags: [],
        drift: false,
        error: `infra outputs unreadable: ${reason}`,
      }),
    ),
  ];
}

function recipe(o: InfraOutputs, write: Write): void {
  // A server created with password auth off has no administrator login.
  if (!o.postgresAdminUser) {
    write(
      [
        "",
        "Connect with psql (public access is open only for your IP). The server takes Microsoft Entra sign-in only;",
        "sign in with az as a Postgres Entra administrator, then use an access token as the password:",
        "  export PGPASSWORD=$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv)",
        `  psql "host=${o.postgresFqdn} port=5432 dbname=${o.postgresDatabase} user=<your Entra admin name> sslmode=verify-full"`,
        "verify-full needs the CA bundle: set PGSSLROOTCERT=system (libpq 16+) or point it at the Azure CA file.",
        "",
      ].join("\n"),
    );
    return;
  }
  write(
    [
      "",
      "Connect with psql (public access is open only for your IP):",
      `  psql "host=${o.postgresFqdn} port=5432 dbname=${o.postgresDatabase} user=${o.postgresAdminUser} sslmode=verify-full"`,
      "The password is in Key Vault; open keyvault too, then run:",
      `  az keyvault secret show --vault-name ${o.keyVaultName} --name postgres-admin-password --query value -o tsv`,
      "verify-full needs the CA bundle: set PGSSLROOTCERT=system (libpq 16+) or point it at the Azure CA file.",
      "",
    ].join("\n"),
  );
}

async function open(
  args: AccessArgs,
  s: DeploySettings,
  deps: DeployDeps,
  write: Write,
): Promise<number> {
  const o = args.targets.some((t) => t !== "state")
    ? await outputsFor(s, deps)
    : null;
  const opened: Lease[] = [];
  try {
    for (const t of args.targets) {
      const lease = await openAccess(t, s, o, deps, {
        ip: args.ip,
        minutes: args.minutes,
      });
      opened.push(lease);
      write(
        `${t}: lease ${lease.id} for ${lease.ip} expires ${lease.expiresAt}\n`,
      );
    }
  } catch (e) {
    // All or nothing: do not leave half of the requested targets open.
    for (const lease of [...opened].reverse()) {
      try {
        await closeAccess(lease, s, deps);
      } catch (closeError) {
        deps.log(
          `azure:access: could not roll back ${lease.target} lease ${lease.id}: ${message(closeError)}`,
        );
      }
    }
    throw e;
  }
  if (o && args.targets.includes("postgres")) recipe(o, write);
  return 0;
}

function describeUnreadable(statuses: TargetStatus[]): string {
  return statuses
    .filter((st) => st.error)
    .map((st) => `${st.target} (${st.error})`)
    .join(", ");
}

async function close(
  args: AccessArgs,
  s: DeploySettings,
  deps: DeployDeps,
  write: Write,
): Promise<number> {
  const statuses = await inspect(s, deps);
  const unreadable = statuses.filter((st) => st.error);
  const all: LiveLease[] = statuses.flatMap((st) => st.leases);
  let chosen: LiveLease[];

  if (args.lease) {
    chosen = all.filter((l) => l.id === args.lease);
    if (chosen.length === 0) {
      throw new Error(
        unreadable.length > 0
          ? `lease ${args.lease} not found among the readable targets; target unreadable: ${describeUnreadable(statuses)}`
          : `lease ${args.lease} not found`,
      );
    }
  } else if (args.all) {
    chosen = all;
  } else {
    const caller = (
      await deps.az([
        "account",
        "show",
        "--query",
        "user.name",
        "-o",
        "tsv",
        "--only-show-errors",
      ])
    ).trim();
    chosen = all.filter(
      (l) => args.targets.includes(l.target) && l.openedBy === caller,
    );
  }

  const failures: string[] = [];
  for (const { expired: _expired, ...lease } of chosen) {
    try {
      await closeAccess(lease, s, deps);
      write(`${lease.target}: closed lease ${lease.id}\n`);
    } catch (e) {
      failures.push(`${lease.target} lease ${lease.id}: ${message(e)}`);
    }
  }
  if (chosen.length === 0) write("No leases to close.\n");
  const blocked = args.lease
    ? []
    : unreadable.filter((st) => args.all || args.targets.includes(st.target));
  if (blocked.length > 0) {
    failures.push(`target unreadable: ${describeUnreadable(blocked)}`);
  }
  if (failures.length > 0) {
    throw new Error(`Not everything was closed: ${failures.join("; ")}`);
  }
  return 0;
}

async function status(
  s: DeploySettings,
  deps: DeployDeps,
  write: Write,
): Promise<number> {
  let problems = 0;
  for (const st of await inspect(s, deps)) {
    if (st.error) {
      write(`UNREADABLE ${st.target}: ${st.error}\n`);
      problems++;
      continue;
    }
    write(
      `${st.target}: public access ${st.publicAccess ? "on" : "off"}, ${st.leases.length} lease(s)\n`,
    );
    for (const l of st.leases) {
      write(
        `  ${l.id} ${l.ip} owner=${l.openedBy} expires ${l.expiresAt}${l.expired ? " (expired)" : ""}\n`,
      );
    }
    for (const tag of st.invalidTags) {
      write(`  invalid lease tag ${tag} (ignored)\n`);
    }
    if (st.drift) {
      write(
        `DRIFT ${st.target}: public access is on with no live lease; run close-expired\n`,
      );
      problems++;
    }
  }
  return problems > 0 ? 1 : 0;
}

/**
 * The hourly sweep. The state lease is opened and closed inside
 * readInfraOutputs, before the sweep reads anything, so the sweep never races
 * its own lease. Without readable outputs it still sweeps `state`, then fails
 * naming every target it could not reach.
 */
async function sweep(
  s: DeploySettings,
  deps: DeployDeps,
  write: Write,
): Promise<number> {
  let o: InfraOutputs | null = null;
  let reason = "";
  try {
    o = await outputsFor(s, deps);
  } catch (e) {
    reason = message(e);
    deps.log(
      `azure:access: could not read the infra outputs (${reason}); sweeping the state target only`,
    );
  }
  let sweepError: unknown = null;
  try {
    const closed = await closeExpired(s, o, deps);
    write(`Closed ${closed.length} expired lease(s).\n`);
  } catch (e) {
    sweepError = e;
  }
  if (o) {
    if (sweepError) throw sweepError;
    return 0;
  }
  const unswept = ALL_TARGETS.filter((t) => t !== "state");
  throw new Error(
    [
      `Sweep incomplete: infra outputs unreadable (${reason}); not swept: ${unswept.join(", ")}`,
      ...(sweepError ? [message(sweepError)] : []),
    ].join("; "),
  );
}

/** Runs one access command; resolves with the process exit code. */
export async function runAccess(
  args: AccessArgs,
  s: DeploySettings,
  deps: DeployDeps,
  write: Write,
): Promise<number> {
  switch (args.command) {
    case "open":
      return open(args, s, deps, write);
    case "close":
      return close(args, s, deps, write);
    case "status":
      return status(s, deps, write);
    case "close-expired":
      return sweep(s, deps, write);
  }
}

async function main(): Promise<void> {
  // A cancelled or timed-out job closes its open leases before exiting.
  installLeaseSignalHandlers(process, {
    write: (text) => process.stderr.write(text),
    exit: (code) => process.exit(code),
    busy: terraformRunning,
  });
  const args = parseAccessArgs(process.argv.slice(2));
  const s = loadSettings(resolveSettingsPath(args.settings));
  process.exitCode = await runAccess(args, s, createDeployDeps(s), (text) => {
    process.stdout.write(text);
  });
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  main().catch((e: unknown) => {
    process.stderr.write(`${message(e)}\n`);
    process.exitCode = 1;
  });
}
