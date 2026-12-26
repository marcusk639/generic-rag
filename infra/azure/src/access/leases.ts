import type { Az } from "../az.js";
import type { InfraOutputs } from "../infra-outputs.js";
import { isPublicUnicastIPv4 } from "../public-ip.js";
import type { DeploySettings } from "../settings.js";
import {
  ALL_TARGETS,
  targetResource,
  type AccessTarget,
  type TargetResource,
} from "./targets.js";

export interface Lease {
  id: string; // "jit-" + 8 hex chars
  target: AccessTarget;
  resourceId: string;
  ip: string; // IPv4
  openedBy: string; // `az account show --query user.name`
  expiresAt: string; // ISO 8601
}

export interface AccessDeps {
  az: Az;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  publicIp: () => Promise<string>;
  /** On the in-VNet runner (RAG_RUNNER_IN_VNET=1): no lease is ever opened. */
  inVnet: boolean;
}

export const LEASE_TAG_PREFIX = "rag-jit-";
export const MAX_LEASE_MINUTES = 480;
/** Tolerance for the opening machine's clock running ahead of ours. */
const CLOCK_SKEW_MS = 5 * 60_000;
const LEASE_ID = /^jit-[0-9a-f]{8}$/;

/** `rag-jit-<lease id>` = `<ip>|<expiresAt epoch seconds>|<openedBy>`. */
export function encodeLeaseTag(lease: Lease): { name: string; value: string } {
  const epoch = Math.floor(Date.parse(lease.expiresAt) / 1000);
  return {
    name: `${LEASE_TAG_PREFIX}${lease.id}`,
    value: `${lease.ip}|${epoch}|${lease.openedBy}`,
  };
}

/** Null for a tag that is not a lease record. */
export function decodeLeaseTag(
  target: AccessTarget,
  resourceId: string,
  name: string,
  value: string,
): Lease | null {
  if (!name.startsWith(LEASE_TAG_PREFIX)) return null;
  const [ip, epoch, ...owner] = value.split("|");
  const seconds = Number(epoch);
  if (
    !LEASE_ID.test(name.slice(LEASE_TAG_PREFIX.length)) ||
    !ip ||
    !isPublicUnicastIPv4(ip) ||
    !epoch ||
    !Number.isFinite(seconds) ||
    owner.length === 0
  ) {
    return null;
  }
  return {
    id: name.slice(LEASE_TAG_PREFIX.length),
    target,
    resourceId,
    ip,
    openedBy: owner.join("|"),
    expiresAt: new Date(seconds * 1000).toISOString(),
  };
}

/**
 * Not live: past its expiry, or an expiry beyond the 480 minute cap (a
 * hand-edited tag must not keep public access on forever).
 */
export function isExpired(lease: Lease, now: Date): boolean {
  const expires = Date.parse(lease.expiresAt);
  return (
    expires <= now.getTime() ||
    expires > now.getTime() + MAX_LEASE_MINUTES * 60_000 + CLOCK_SKEW_MS
  );
}

/** `rag-jit-*` tags that do not decode to a valid lease (bad id, IP or expiry). */
export function invalidLeaseTags(
  target: AccessTarget,
  tags: Record<string, string>,
): string[] {
  return Object.entries(tags)
    .filter(
      ([name, value]) =>
        name.startsWith(LEASE_TAG_PREFIX) &&
        decodeLeaseTag(target, "", name, value) === null,
    )
    .map(([name]) => name);
}

export interface ResourceState {
  tags: Record<string, string>;
  publicAccess: boolean;
}

/** Tags and public network access in one management-plane read (no data-plane access needed). */
export async function readResourceState(
  az: Az,
  resourceId: string,
): Promise<ResourceState> {
  const out = await az([
    "resource",
    "show",
    "--ids",
    resourceId,
    "--query",
    "{tags:tags,publicNetworkAccess:properties.publicNetworkAccess,pgPublicNetworkAccess:properties.network.publicNetworkAccess}",
    "-o",
    "json",
    "--only-show-errors",
  ]);
  const parsed = JSON.parse(out || "{}") as {
    tags?: Record<string, string> | null;
    publicNetworkAccess?: string | null;
    pgPublicNetworkAccess?: string | null;
  } | null;
  const access = parsed?.pgPublicNetworkAccess ?? parsed?.publicNetworkAccess;
  return {
    tags: parsed?.tags ?? {},
    publicAccess: (access ?? "").toLowerCase() === "enabled",
  };
}

export function leasesOf(
  target: AccessTarget,
  resourceId: string,
  tags: Record<string, string>,
): Lease[] {
  return Object.entries(tags).flatMap(([name, value]) => {
    const lease = decodeLeaseTag(target, resourceId, name, value);
    return lease ? [lease] : [];
  });
}

/** Without outputs only the Terraform state account can be inspected. */
export function inspectableTargets(
  o: InfraOutputs | null,
): readonly AccessTarget[] {
  return o ? ALL_TARGETS : ["state"];
}

export interface TargetStatus {
  target: AccessTarget;
  resource: TargetResource;
  publicAccess: boolean;
  leases: (Lease & { expired: boolean })[];
  /** `rag-jit-*` tags that are not a valid lease (treated as not live). */
  invalidTags: string[];
  /** Public access is on but no live lease justifies it. */
  drift: boolean;
  /** Set when this target could not be read; the other fields are then empty. */
  error?: string;
}

/** Reads every inspectable target independently; one unreadable resource does not hide the rest. */
export async function accessStatus(
  s: DeploySettings,
  o: InfraOutputs | null,
  deps: AccessDeps,
): Promise<TargetStatus[]> {
  const now = deps.now();
  const targets = inspectableTargets(o);
  const settled = await Promise.allSettled(
    targets.map(async (t): Promise<TargetStatus> => {
      const resource = targetResource(t, s, o);
      const state = await readResourceState(deps.az, resource.resourceId);
      const leases = leasesOf(t, resource.resourceId, state.tags).map((l) => ({
        ...l,
        expired: isExpired(l, now),
      }));
      return {
        target: t,
        resource,
        publicAccess: state.publicAccess,
        leases,
        invalidTags: invalidLeaseTags(t, state.tags),
        drift: state.publicAccess && !leases.some((l) => !l.expired),
      };
    }),
  );
  return settled.map((result, i) => {
    if (result.status === "fulfilled") return result.value;
    const target = targets[i] as AccessTarget;
    return {
      target,
      resource: targetResource(target, s, o),
      publicAccess: false,
      leases: [],
      invalidTags: [],
      drift: false,
      error:
        result.reason instanceof Error
          ? result.reason.message
          : String(result.reason),
    };
  });
}

/** Leases from every readable target; unreadable targets are logged, not fatal. */
export async function listLeases(
  s: DeploySettings,
  o: InfraOutputs | null,
  deps: AccessDeps,
): Promise<(Lease & { expired: boolean })[]> {
  const status = await accessStatus(s, o, deps);
  for (const st of status) {
    if (st.error) {
      deps.log(`azure:access: could not read ${st.target}: ${st.error}`);
    }
  }
  return status.flatMap((st) => st.leases);
}
