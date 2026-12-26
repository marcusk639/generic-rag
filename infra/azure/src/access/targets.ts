import type { InfraOutputs } from "../infra-outputs.js";
import type { DeploySettings } from "../settings.js";

export type AccessTarget =
  "keyvault" | "acr" | "postgres" | "blob" | "openai" | "state";

export const ALL_TARGETS: readonly AccessTarget[] = [
  "keyvault",
  "acr",
  "postgres",
  "blob",
  "openai",
  "state",
];

export type DeployPhase = "infra" | "apps";

const PHASE_TARGETS: Record<DeployPhase, readonly AccessTarget[]> = {
  infra: ["state", "keyvault"],
  apps: ["state", "keyvault", "acr"],
};

/**
 * The leases a deploy phase opens, in opening order. On the in-VNet runner
 * (Task F2) every data plane is reached through its private endpoint, so none.
 */
export function leaseTargetsFor(
  phase: DeployPhase,
  inVnet: boolean,
): AccessTarget[] {
  return inVnet ? [] : [...PHASE_TARGETS[phase]];
}

export interface TargetResource {
  name: string;
  resourceGroup: string;
  resourceId: string;
}

const NOISE = ["--only-show-errors", "-o", "none"] as const;

function armId(
  s: DeploySettings,
  resourceGroup: string,
  type: string,
  name: string,
): string {
  return `/subscriptions/${s.subscriptionId}/resourceGroups/${resourceGroup}/providers/${type}/${name}`;
}

/** The Azure resource behind a target. Only `state` works without InfraOutputs. */
export function targetResource(
  t: AccessTarget,
  s: DeploySettings,
  o: InfraOutputs | null,
): TargetResource {
  if (t === "state") {
    const { resourceGroup, storageAccount } = s.terraformState;
    return {
      name: storageAccount,
      resourceGroup,
      resourceId: armId(
        s,
        resourceGroup,
        "Microsoft.Storage/storageAccounts",
        storageAccount,
      ),
    };
  }
  if (!o) {
    throw new Error(
      `InfraOutputs are required for the ${t} target (only "state" works without outputs)`,
    );
  }
  const pick: Record<Exclude<AccessTarget, "state">, [string, string]> = {
    keyvault: ["Microsoft.KeyVault/vaults", o.keyVaultName],
    acr: ["Microsoft.ContainerRegistry/registries", o.acrName],
    postgres: [
      "Microsoft.DBforPostgreSQL/flexibleServers",
      o.postgresServerName,
    ],
    blob: ["Microsoft.Storage/storageAccounts", o.blobAccountName],
    openai: ["Microsoft.CognitiveServices/accounts", o.openaiAccountName],
  };
  const [type, name] = pick[t];
  return {
    name,
    resourceGroup: s.resourceGroup,
    resourceId: armId(s, s.resourceGroup, type, name),
  };
}

/** Name and resource group back out of an ARM resource id. */
export function parseResourceId(id: string): {
  name: string;
  resourceGroup: string;
} {
  const match = /\/resourceGroups\/([^/]+)\/providers\/.+\/([^/]+)$/i.exec(id);
  if (!match?.[1] || !match[2]) {
    throw new Error(`Not an ARM resource id: ${id}`);
  }
  return { resourceGroup: match[1], name: match[2] };
}

/** First step of opening: public network access on, default action Deny. */
export function enableArgs(t: AccessTarget, r: TargetResource): string[] {
  const id = ["--name", r.name, "--resource-group", r.resourceGroup];
  switch (t) {
    case "keyvault":
      return [
        "keyvault",
        "update",
        ...id,
        "--public-network-access",
        "Enabled",
        "--default-action",
        "Deny",
        "--bypass",
        "AzureServices",
        ...NOISE,
      ];
    case "acr":
      return [
        "acr",
        "update",
        ...id,
        "--public-network-enabled",
        "true",
        "--default-action",
        "Deny",
        ...NOISE,
      ];
    case "blob":
    case "state":
      return [
        "storage",
        "account",
        "update",
        ...id,
        "--public-network-access",
        "Enabled",
        "--default-action",
        "Deny",
        ...NOISE,
      ];
    case "openai":
      // `az cognitiveservices account update` has no public-network flag.
      return [
        "resource",
        "update",
        "--ids",
        r.resourceId,
        "--set",
        "properties.publicNetworkAccess=Enabled",
        "properties.networkAcls.defaultAction=Deny",
        ...NOISE,
      ];
    case "postgres":
      return [
        "postgres",
        "flexible-server",
        "update",
        ...id,
        "--public-access",
        "Enabled",
        "--yes",
        ...NOISE,
      ];
  }
}

/** Last step of closing: public network access off again. */
export function disableArgs(t: AccessTarget, r: TargetResource): string[] {
  const id = ["--name", r.name, "--resource-group", r.resourceGroup];
  switch (t) {
    case "keyvault":
      return [
        "keyvault",
        "update",
        ...id,
        "--public-network-access",
        "Disabled",
        ...NOISE,
      ];
    case "acr":
      return [
        "acr",
        "update",
        ...id,
        "--public-network-enabled",
        "false",
        ...NOISE,
      ];
    case "blob":
    case "state":
      return [
        "storage",
        "account",
        "update",
        ...id,
        "--public-network-access",
        "Disabled",
        ...NOISE,
      ];
    case "openai":
      return [
        "resource",
        "update",
        "--ids",
        r.resourceId,
        "--set",
        "properties.publicNetworkAccess=Disabled",
        ...NOISE,
      ];
    case "postgres":
      return [
        "postgres",
        "flexible-server",
        "update",
        ...id,
        "--public-access",
        "Disabled",
        "--yes",
        ...NOISE,
      ];
  }
}

/** Allow one caller IP. Postgres uses a firewall rule named after the lease. */
export function allowIpArgs(
  t: AccessTarget,
  r: TargetResource,
  ip: string,
  leaseId: string,
  raw = false,
): string[] {
  const id = ["--name", r.name, "--resource-group", r.resourceGroup];
  switch (t) {
    case "keyvault":
      return [
        "keyvault",
        "network-rule",
        "add",
        ...id,
        "--ip-address",
        raw || ip.includes("/") ? ip : `${ip}/32`,
        ...NOISE,
      ];
    case "acr":
      return [
        "acr",
        "network-rule",
        "add",
        ...id,
        "--ip-address",
        ip,
        ...NOISE,
      ];
    case "blob":
    case "state":
      return [
        "storage",
        "account",
        "network-rule",
        "add",
        "--account-name",
        r.name,
        "--resource-group",
        r.resourceGroup,
        "--ip-address",
        ip,
        ...NOISE,
      ];
    case "openai":
      return [
        "cognitiveservices",
        "account",
        "network-rule",
        "add",
        ...id,
        "--ip-address",
        ip,
        ...NOISE,
      ];
    case "postgres":
      return [
        "postgres",
        "flexible-server",
        "firewall-rule",
        "create",
        "--resource-group",
        r.resourceGroup,
        "--server-name",
        r.name,
        "--name",
        leaseId,
        "--start-ip-address",
        ip,
        "--end-ip-address",
        ip,
        ...NOISE,
      ];
  }
}

/** Remove what `allowIpArgs` added. */
export function removeIpArgs(
  t: AccessTarget,
  r: TargetResource,
  ip: string,
  leaseId: string,
  raw = false,
): string[] {
  if (t === "postgres") {
    return [
      "postgres",
      "flexible-server",
      "firewall-rule",
      "delete",
      "--resource-group",
      r.resourceGroup,
      "--server-name",
      r.name,
      "--name",
      leaseId,
      "--yes",
      ...NOISE,
    ];
  }
  const add = allowIpArgs(t, r, ip, leaseId, raw);
  // Same command shape with `remove` in place of `add`.
  return add.map((word, i) =>
    i > 0 && add[i - 1] === "network-rule" && word === "add" ? "remove" : word,
  );
}

/** A cheap data-plane read that only works once the firewall rule has propagated. */
export function probeArgs(t: AccessTarget, r: TargetResource): string[] | null {
  switch (t) {
    case "keyvault":
      return [
        "keyvault",
        "secret",
        "list",
        "--vault-name",
        r.name,
        "--maxresults",
        "1",
        ...NOISE,
      ];
    case "acr":
      return [
        "acr",
        "repository",
        "list",
        "-n",
        r.name,
        "--top",
        "1",
        ...NOISE,
      ];
    case "blob":
    case "state":
      return [
        "storage",
        "container",
        "list",
        "--account-name",
        r.name,
        "--auth-mode",
        "login",
        "--num-results",
        "1",
        ...NOISE,
      ];
    case "postgres":
    case "openai":
      return null;
  }
}
