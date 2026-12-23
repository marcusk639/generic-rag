import { AzError, type Az } from "../az.js";
import {
  invalidLeaseTags,
  isExpired,
  leasesOf,
  readResourceState,
  type AccessDeps,
} from "./leases.js";
import {
  disableArgs,
  removeIpArgs,
  type AccessTarget,
  type TargetResource,
} from "./targets.js";

export function isNotFound(e: unknown): boolean {
  return (
    e instanceof AzError &&
    /not\s?found|does not exist|ResourceNotFound/i.test(e.stderr)
  );
}

export async function ignoringNotFound(
  run: () => Promise<unknown>,
): Promise<void> {
  try {
    await run();
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }
}

const IP_RULE_PATH: Record<Exclude<AccessTarget, "postgres">, string> = {
  keyvault: "properties.networkAcls.ipRules[].value",
  acr: "properties.networkRuleSet.ipRules[].value",
  blob: "properties.networkAcls.ipRules[].value",
  state: "properties.networkAcls.ipRules[].value",
  openai: "properties.networkAcls.ipRules[].value",
};

/** `1.2.3.4` and `1.2.3.4/32` are the same rule. */
export function normalizeIp(value: string): string {
  return value.replace(/\/32$/, "");
}

/** IP rules exactly as stored (removal matches the stored string). Postgres: firewall rule names. */
export async function listRules(
  az: Az,
  t: AccessTarget,
  r: TargetResource,
): Promise<string[]> {
  const args =
    t === "postgres"
      ? [
          "postgres",
          "flexible-server",
          "firewall-rule",
          "list",
          "--resource-group",
          r.resourceGroup,
          "--server-name",
          r.name,
          "--query",
          "[].name",
          "-o",
          "json",
          "--only-show-errors",
        ]
      : [
          "resource",
          "show",
          "--ids",
          r.resourceId,
          "--query",
          IP_RULE_PATH[t],
          "-o",
          "json",
          "--only-show-errors",
        ];
  const parsed = JSON.parse((await az(args)) || "null") as string[] | null;
  return parsed ?? [];
}

/**
 * Remove every rule no live lease backs. Rules are listed BEFORE the lease
 * tags are read: an open tags its lease before adding its rule, so any rule
 * seen in the list already has its tag by the time the tags are read.
 * Postgres is treated like the other targets: only live `jit-*` lease rules
 * survive (a hand-made or 0.0.0.0 rule would otherwise go live with a lease).
 */
export async function removeUnbackedRules(
  t: AccessTarget,
  r: TargetResource,
  deps: AccessDeps,
): Promise<string[]> {
  const rules = await listRules(deps.az, t, r);
  const state = await readResourceState(deps.az, r.resourceId);
  const now = deps.now();
  const live = leasesOf(t, r.resourceId, state.tags).filter(
    (l) => !isExpired(l, now),
  );
  const backedIps = new Set(live.map((l) => normalizeIp(l.ip)));
  const backedIds = new Set(live.map((l) => l.id));
  const done: string[] = [];
  for (const rule of rules) {
    const backed =
      t === "postgres" ? backedIds.has(rule) : backedIps.has(normalizeIp(rule));
    if (backed) continue;
    await ignoringNotFound(() => deps.az(removeIpArgs(t, r, rule, rule, true)));
    done.push(`removed orphan rule ${rule} from ${t}`);
  }
  return done;
}

/**
 * Restore the closed baseline: remove every rule no live lease backs, turn
 * public access off when no live lease remains, and drop unreadable
 * `rag-jit-*` tags. Returns what it changed.
 */
export async function reconcileTarget(
  t: AccessTarget,
  r: TargetResource,
  deps: AccessDeps,
): Promise<string[]> {
  const done = await removeUnbackedRules(t, r, deps);

  // Re-read just before acting: a lease may have been opened meanwhile.
  const state = await readResourceState(deps.az, r.resourceId);
  const now = deps.now();
  const live = leasesOf(t, r.resourceId, state.tags).filter(
    (l) => !isExpired(l, now),
  );
  if (live.length === 0 && state.publicAccess) {
    await deps.az(disableArgs(t, r));
    done.push(`disabled public access on ${t} (no live lease)`);
  }

  for (const name of invalidLeaseTags(t, state.tags)) {
    await deps.az([
      "tag",
      "update",
      "--resource-id",
      r.resourceId,
      "--operation",
      "Delete",
      "--tags",
      name,
      "--only-show-errors",
      "-o",
      "none",
    ]);
    done.push(`removed invalid lease tag ${name} from ${t}`);
  }
  return done;
}
