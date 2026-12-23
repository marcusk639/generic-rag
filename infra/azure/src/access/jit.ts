import { randomBytes } from "node:crypto";
import type { InfraOutputs } from "../infra-outputs.js";
import { isPublicUnicastIPv4 } from "../public-ip.js";
import type { DeploySettings } from "../settings.js";
import {
  encodeLeaseTag,
  isExpired,
  LEASE_TAG_PREFIX,
  accessStatus,
  leasesOf,
  readResourceState,
  type AccessDeps,
  type Lease,
} from "./leases.js";
import {
  assertNotShuttingDown,
  beginOpen,
  closeCommand,
  closeOnce,
  registerOpenLease,
  ShutdownError,
  unregisterOpenLease,
} from "./open-leases.js";
import {
  ignoringNotFound,
  reconcileTarget,
  removeUnbackedRules,
} from "./rules.js";
import {
  allowIpArgs,
  disableArgs,
  enableArgs,
  parseResourceId,
  probeArgs,
  removeIpArgs,
  targetResource,
  type AccessTarget,
  type TargetResource,
} from "./targets.js";

export type { AccessDeps, Lease } from "./leases.js";
export { accessStatus, listLeases } from "./leases.js";
export { closeCommand } from "./open-leases.js";
export type { AccessTarget } from "./targets.js";
export { targetResource } from "./targets.js";

const DEFAULT_MINUTES = 60;
const MAX_MINUTES = 480;
const PROBE_INTERVAL_MS = 10_000;
const PROBE_TIMEOUT_MS = 180_000;
const QUIET = ["--only-show-errors", "-o", "none"] as const;

export class AccessNotReadyError extends Error {
  readonly target: AccessTarget;

  constructor(target: AccessTarget, detail: string) {
    super(
      `${target} data plane did not answer within ${PROBE_TIMEOUT_MS / 1000} s after opening access: ${detail}`,
    );
    this.name = "AccessNotReadyError";
    this.target = target;
  }
}

export class InVnetLeaseError extends Error {
  readonly target: AccessTarget;

  constructor(target: AccessTarget) {
    super(
      `refusing to open ${target} access on the in-VNet runner (RAG_RUNNER_IN_VNET=1): it reaches the private endpoint directly`,
    );
    this.name = "InVnetLeaseError";
    this.target = target;
  }
}

/**
 * ACR rejects an IP rule it already has ("Found duplicate IP address or range"), which
 * happens when another live lease from the same address added it. The rule is what
 * this open needs, so that refusal counts as done.
 */
async function ignoringDuplicateRule(
  run: () => Promise<unknown>,
): Promise<void> {
  try {
    await run();
  } catch (e) {
    if (/duplicate IP address/i.test(errorText(e))) return;
    throw e;
  }
}

const TAG_GONE_TIMEOUT_MS = 60_000;
const TAG_GONE_POLL_MS = 5_000;

/**
 * Deletes the lease's tag and waits until a read no longer shows it. Seen on ACR: a
 * tag delete followed seconds later by another lease's open came back, because the
 * open's read-modify-write of the registry read the old tags and wrote them back.
 * Returning only once the delete reads back narrows that window; a tag that still
 * survives is an unexpired lease to `status` and is closed at expiry by the sweep.
 */
async function deleteLeaseTag(lease: Lease, deps: AccessDeps): Promise<void> {
  const name = `${LEASE_TAG_PREFIX}${lease.id}`;
  const deadline = deps.now().getTime() + TAG_GONE_TIMEOUT_MS;
  for (;;) {
    await deps.az([
      "tag",
      "update",
      "--resource-id",
      lease.resourceId,
      "--operation",
      "Delete",
      "--tags",
      name,
      ...QUIET,
    ]);
    const { tags } = await readResourceState(deps.az, lease.resourceId);
    if (!(name in tags)) return;
    if (deps.now().getTime() >= deadline) {
      throw new Error(
        `the ${lease.target} lease tag ${name} still reads back after delete; run close again, or the sweep closes it at expiry`,
      );
    }
    await deps.sleep(TAG_GONE_POLL_MS);
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function waitUntilReady(
  t: AccessTarget,
  r: TargetResource,
  deps: AccessDeps,
): Promise<void> {
  const args = probeArgs(t, r);
  if (!args) return;
  const deadline = deps.now().getTime() + PROBE_TIMEOUT_MS;
  for (;;) {
    // After a signal the handler has turned access off, so probing on only delays the exit.
    assertNotShuttingDown();
    try {
      await deps.az(args);
      return;
    } catch (e) {
      if (deps.now().getTime() >= deadline) {
        throw new AccessNotReadyError(t, errorText(e));
      }
    }
    await deps.sleep(PROBE_INTERVAL_MS);
  }
}

export async function openAccess(
  t: AccessTarget,
  s: DeploySettings,
  o: InfraOutputs | null,
  deps: AccessDeps,
  opts: { ip?: string; minutes: number },
): Promise<Lease> {
  // Task F2: the in-VNet runner reaches every data plane privately. A lease
  // there would open the resource to the environment's shared egress address.
  if (deps.inVnet) throw new InVnetLeaseError(t);
  // A signal handler waits for opens in flight, so it never exits mid-open.
  const done = beginOpen();
  try {
    assertNotShuttingDown();
    return await openAccessNow(t, s, o, deps, opts);
  } finally {
    done();
  }
}

async function openAccessNow(
  t: AccessTarget,
  s: DeploySettings,
  o: InfraOutputs | null,
  deps: AccessDeps,
  opts: { ip?: string; minutes: number },
): Promise<Lease> {
  if (!Number.isFinite(opts.minutes) || opts.minutes <= 0) {
    throw new RangeError("minutes must be a positive number");
  }
  const minutes = Math.min(opts.minutes, MAX_MINUTES);
  if (minutes < opts.minutes) {
    deps.log(`azure:access: minutes capped at ${MAX_MINUTES}`);
  }
  const r = targetResource(t, s, o);
  const ip = opts.ip ?? (await deps.publicIp());
  if (!isPublicUnicastIPv4(ip)) {
    throw new Error(`Not a public unicast IPv4 address: ${ip}`);
  }

  const openedBy = (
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
  const lease: Lease = {
    id: `jit-${randomBytes(4).toString("hex")}`,
    target: t,
    resourceId: r.resourceId,
    ip,
    openedBy,
    expiresAt: new Date(deps.now().getTime() + minutes * 60_000).toISOString(),
  };

  try {
    // Record the lease first: anything opened after this is findable by close and the sweep.
    const tag = encodeLeaseTag(lease);
    await deps.az([
      "tag",
      "update",
      "--resource-id",
      r.resourceId,
      "--operation",
      "Merge",
      "--tags",
      `${tag.name}=${tag.value}`,
      ...QUIET,
    ]);
    // From here a signal handler can close it (see open-leases.ts).
    // The handler wraps this in closeOnce itself, so it shares a run with closeAccess.
    registerOpenLease(lease, () => closeAccessNow(lease, s, deps));
    if (t === "postgres") {
      // A lease must never re-activate a hand-made rule (0.0.0.0 means all of Azure):
      // remove every firewall rule no live lease backs before public access goes on.
      await removeUnbackedRules(t, r, deps);
    }
    // Once a signal is closing leases, turning access on would race its close.
    assertNotShuttingDown();
    await deps.az(enableArgs(t, r));
    assertNotShuttingDown();
    await ignoringDuplicateRule(() => deps.az(allowIpArgs(t, r, ip, lease.id)));
    await waitUntilReady(t, r, deps);
  } catch (e) {
    // A lease that never became usable must not leave the firewall open.
    try {
      await closeAccess(lease, s, deps);
      if (e instanceof ShutdownError) {
        // The signal handler's close may have run while this open's enable was still in
        // flight, so the enable can land after its disable. Close again now that it has.
        await closeAccessNow(lease, s, deps);
      }
    } catch (closeError) {
      deps.log(
        `azure:access: could not roll back ${t} lease ${lease.id}: ${errorText(closeError)}. Finish it with: ${closeCommand(lease)}`,
      );
    }
    throw e;
  }
  deps.log(
    `azure:access: ${t} open for ${ip} until ${lease.expiresAt} (lease ${lease.id})`,
  );
  return lease;
}

export function closeAccess(
  lease: Lease,
  s: DeploySettings,
  deps: AccessDeps,
): Promise<void> {
  // A signal handler and the main flow may close the same lease at once; they share one run.
  return closeOnce(lease.id, () => closeAccessNow(lease, s, deps));
}

async function closeAccessNow(
  lease: Lease,
  _s: DeploySettings,
  deps: AccessDeps,
): Promise<void> {
  const { name, resourceGroup } = parseResourceId(lease.resourceId);
  const r: TargetResource = {
    name,
    resourceGroup,
    resourceId: lease.resourceId,
  };
  const now = deps.now();

  // Another unexpired lease from the same address still needs the shared IP rule.
  // Postgres rules are per lease, so they are never shared.
  const before = await readResourceState(deps.az, lease.resourceId);
  const sharesIp =
    lease.target !== "postgres" &&
    leasesOf(lease.target, lease.resourceId, before.tags).some(
      (other) =>
        other.id !== lease.id &&
        other.ip === lease.ip &&
        !isExpired(other, now),
    );
  if (!sharesIp) {
    await ignoringNotFound(() =>
      deps.az(removeIpArgs(lease.target, r, lease.ip, lease.id)),
    );
  }

  // This lease's own tag is still present, so its id is excluded explicitly.
  const after = await readResourceState(deps.az, lease.resourceId);
  const stillLeased = leasesOf(lease.target, lease.resourceId, after.tags).some(
    (other) => other.id !== lease.id && !isExpired(other, now),
  );
  if (!stillLeased) {
    await deps.az(disableArgs(lease.target, r));
  }

  // The record goes last: any failure above leaves it for `close` or the sweep to retry.
  await deleteLeaseTag(lease, deps);
  unregisterOpenLease(lease.id);
  deps.log(
    stillLeased
      ? `azure:access: ${lease.target} lease ${lease.id} closed; other leases keep access on`
      : `azure:access: ${lease.target} closed; public access disabled`,
  );
}

export async function withAccess<T>(
  targets: readonly AccessTarget[],
  s: DeploySettings,
  o: InfraOutputs | null,
  deps: AccessDeps,
  fn: () => Promise<T>,
  opts?: { minutes?: number },
): Promise<T> {
  const opened: Lease[] = [];
  let result: T | undefined;
  let workFailed = false;
  let workError: unknown;

  try {
    for (const t of targets) {
      opened.push(
        await openAccess(t, s, o, deps, {
          minutes: opts?.minutes ?? DEFAULT_MINUTES,
        }),
      );
    }
    result = await fn();
  } catch (e) {
    workFailed = true;
    workError = e;
  }

  const stuck: Lease[] = [];
  for (const lease of [...opened].reverse()) {
    try {
      await closeAccess(lease, s, deps);
    } catch (e) {
      stuck.push(lease);
      deps.log(
        `azure:access: FAILED to close ${lease.target} lease ${lease.id}: ${errorText(e)}. Finish it with: ${closeCommand(lease)}`,
      );
    }
  }

  // The work's own error always wins; a stuck lease is still reported above.
  if (workFailed) throw workError;
  if (stuck.length > 0) {
    throw new Error(
      `Work finished but ${stuck.length} access lease(s) stayed open. Finish with: ${stuck.map(closeCommand).join("; ")}`,
    );
  }
  return result as T;
}

/**
 * The hourly sweep: close every expired lease, then restore the closed
 * baseline on each target (orphaned IP rules removed, public access off when
 * no live lease remains). Targets are handled independently; failures are
 * collected and thrown at the end.
 */
export async function closeExpired(
  s: DeploySettings,
  o: InfraOutputs | null,
  deps: AccessDeps,
): Promise<Lease[]> {
  const closed: Lease[] = [];
  const failures: string[] = [];

  for (const status of await accessStatus(s, o, deps)) {
    if (status.error) {
      failures.push(`could not read ${status.target}: ${status.error}`);
      continue;
    }
    let stuck = false;
    for (const { expired, ...lease } of status.leases) {
      if (!expired) continue;
      try {
        await closeAccess(lease, s, deps);
        closed.push(lease);
      } catch (e) {
        stuck = true;
        failures.push(
          `could not close ${lease.target} lease ${lease.id} (${errorText(e)}); finish with: ${closeCommand(lease)}`,
        );
      }
    }
    if (stuck) continue;
    try {
      for (const action of await reconcileTarget(
        status.target,
        status.resource,
        deps,
      )) {
        deps.log(`azure:access: reconcile: ${action}`);
      }
    } catch (e) {
      failures.push(`could not reconcile ${status.target}: ${errorText(e)}`);
    }
  }

  for (const failure of failures) deps.log(`azure:access: FAILED ${failure}`);
  if (failures.length > 0) {
    throw new Error(`Sweep incomplete: ${failures.join("; ")}`);
  }
  return closed;
}
