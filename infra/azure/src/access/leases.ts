import type { Az } from "../az.js";
import type { InfraOutputs } from "../infra-outputs.js";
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
}

export const LEASE_TAG_PREFIX = "rag-jit-";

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
  if (!ip || !epoch || !Number.isFinite(seconds) || owner.length === 0) {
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

export function isExpired(lease: Lease, now: Date): boolean {
  return Date.parse(lease.expiresAt) <= now.getTime();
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

export async function listLeases(
  s: DeploySettings,
  o: InfraOutputs | null,
  deps: AccessDeps,
): Promise<(Lease & { expired: boolean })[]> {
  const now = deps.now();
  const perTarget = await Promise.all(
    inspectableTargets(o).map(async (t) => {
      const r = targetResource(t, s, o);
      const state = await readResourceState(deps.az, r.resourceId);
      return leasesOf(t, r.resourceId, state.tags);
    }),
  );
  return perTarget
    .flat()
    .map((lease) => ({ ...lease, expired: isExpired(lease, now) }));
}

export interface TargetStatus {
  target: AccessTarget;
  resource: TargetResource;
  publicAccess: boolean;
  leases: (Lease & { expired: boolean })[];
  /** Public access is on but no unexpired lease justifies it. */
  drift: boolean;
}

export async function accessStatus(
  s: DeploySettings,
  o: InfraOutputs | null,
  deps: AccessDeps,
): Promise<TargetStatus[]> {
  const now = deps.now();
  return Promise.all(
    inspectableTargets(o).map(async (t) => {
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
        drift: state.publicAccess && !leases.some((l) => !l.expired),
      };
    }),
  );
}
