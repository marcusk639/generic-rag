import { describe, expect, it } from "vitest";
import { deployHarness, type DeployHarness } from "../test/fake-tf.js";
import { openAccess } from "./access/jit.js";
import { targetResource, type AccessTarget } from "./access/targets.js";
import { parseAccessArgs, runAccess } from "./access-cli.js";
import { buildAppSpecs } from "./app-specs/index.js";
import { deployApps } from "./deploy-apps.js";
import { deployInfra, readInfraOutputs } from "./deploy-infra.js";
import { GENERATED_SECRETS, requiredOperatorSecrets } from "./secrets.js";
import { exampleSettings } from "./test-fixtures.js";

// Task F2: on the in-VNet runner (RAG_RUNNER_IN_VNET=1) every data plane is
// reached through its private endpoint, so no path may open a lease or add a
// public IP rule. Off the runner, the leases stay exactly as they were.

const s = exampleSettings();
const TAG = "abc123";

/** A harness on (or off) the in-VNet runner that counts public-IP lookups. */
function vnetHarness(inVnet: boolean): DeployHarness & {
  ipLookups: { value: number };
} {
  const h = deployHarness();
  const ipLookups = { value: 0 };
  const publicIp = h.deps.publicIp;
  h.deps = {
    ...h.deps,
    inVnet,
    publicIp: async () => {
      ipLookups.value += 1;
      return publicIp();
    },
  };
  return Object.assign(h, { ipLookups });
}

/** Resource ids that received a lease tag (an open writes it with Merge). */
function leasedIds(h: DeployHarness): string[] {
  return h.events
    .filter(
      (e) => e.startsWith("az:tag update") && e.includes("--operation Merge"),
    )
    .map((e) => /--resource-id (\S+)/.exec(e)?.[1] ?? "");
}

/** Every az call that would expose a data plane publicly. */
function publicExposure(h: DeployHarness): string[] {
  return h.events.filter(
    (e) =>
      e.startsWith("az:") &&
      (/network-rule add|firewall-rule create/.test(e) ||
        /--public-network-access Enabled|--public-network-enabled true|--public-access Enabled|publicNetworkAccess=Enabled/.test(
          e,
        )),
  );
}

function assertNoLease(h: ReturnType<typeof vnetHarness>): void {
  expect(leasedIds(h)).toEqual([]);
  expect(publicExposure(h)).toEqual([]);
  expect(h.ipLookups.value).toBe(0);
}

function seededVault(h: DeployHarness): void {
  h.vaults.value = [h.outputs.keyVaultName];
  for (const n of GENERATED_SECRETS) h.secrets.set(n, `keep-${n}`);
}

function readyForApps(h: DeployHarness): void {
  for (const n of requiredOperatorSecrets(s)) h.secrets.set(n, "x");
  for (const app of buildAppSpecs(s, h.outputs, TAG)) {
    for (const x of app.secrets) h.secrets.set(x.name, "x");
  }
}

const id = (t: AccessTarget) => targetResource(t, s, deployHarness().outputs);

describe("deploy CLI on the in-VNet runner", () => {
  it("in-VNet infra phase opens no leases", async () => {
    const h = vnetHarness(true);
    seededVault(h);
    const o = await deployInfra(s, h.deps, { planOnly: false });
    expect(o?.keyVaultName).toBe(h.outputs.keyVaultName);
    assertNoLease(h);
    // The work itself still runs: init, apply, then the secrets.
    const tf = h.events.filter((e) => e.startsWith("tf:infra"));
    expect(tf.map((e) => e.split(" ")[1])).toEqual(["init", "apply", "output"]);
    expect(h.secrets.get("postgres-admin-password")).toBeTruthy();
  });

  it("in-VNet first infra run (no vault yet) opens no leases", async () => {
    const h = vnetHarness(true);
    await deployInfra(s, h.deps, { planOnly: false });
    assertNoLease(h);
    expect(h.secrets.size).toBeGreaterThan(0);
  });

  it("in-VNet plan-only run opens no leases", async () => {
    const h = vnetHarness(true);
    seededVault(h);
    await deployInfra(s, h.deps, { planOnly: true });
    assertNoLease(h);
  });

  it("github-hosted phase still opens state and keyvault", async () => {
    const h = vnetHarness(false);
    seededVault(h);
    await deployInfra(s, h.deps, { planOnly: false });
    expect(leasedIds(h)).toEqual([
      id("state").resourceId,
      id("keyvault").resourceId,
    ]);
    expect(h.ipLookups.value).toBe(2);
  });

  it("in-VNet readInfraOutputs reads the state without a lease", async () => {
    const h = vnetHarness(true);
    const o = await readInfraOutputs(s, h.deps);
    expect(o.postgresFqdn).toBe(h.outputs.postgresFqdn);
    assertNoLease(h);
  });

  it("in-VNet apps phase opens no leases and still checks secrets and images", async () => {
    const h = vnetHarness(true);
    readyForApps(h);
    await deployApps(s, h.outputs, TAG, h.deps);
    assertNoLease(h);
    expect(h.events.some((e) => e.startsWith("az:keyvault secret list"))).toBe(
      true,
    );
    expect(h.events.some((e) => e.startsWith("az:acr repository show"))).toBe(
      true,
    );
    expect(h.events.filter((e) => e.startsWith("tf:apps apply"))).toHaveLength(
      5,
    );
  });

  it("github-hosted apps phase still opens state, keyvault and acr", async () => {
    const h = vnetHarness(false);
    readyForApps(h);
    await deployApps(s, h.outputs, TAG, h.deps);
    expect(leasedIds(h)).toEqual(
      (["state", "keyvault", "acr"] as const).map((t) => id(t).resourceId),
    );
  });
});

describe("access CLI on the in-VNet runner", () => {
  async function run(h: DeployHarness, argv: string[]) {
    const out: string[] = [];
    const code = await runAccess(
      parseAccessArgs(["--settings", "x.json", ...argv]),
      s,
      h.deps,
      (t) => out.push(t),
    );
    return { code, out: out.join("") };
  }

  it("openAccess refuses before touching Azure", async () => {
    const h = vnetHarness(true);
    await expect(
      openAccess("keyvault", s, h.outputs, h.deps, { minutes: 30 }),
    ).rejects.toThrow(/in-VNet runner/);
    await expect(
      openAccess("state", s, null, h.deps, {
        ip: "203.0.113.50",
        minutes: 30,
      }),
    ).rejects.toThrow(/in-VNet runner/);
    expect(h.events.filter((e) => e.startsWith("az:"))).toEqual([]);
    expect(h.ipLookups.value).toBe(0);
  });

  it("open refuses every target", async () => {
    const h = vnetHarness(true);
    await expect(run(h, ["open", "postgres", "blob"])).rejects.toThrow(
      /in-VNet runner/,
    );
    assertNoLease(h);
  });

  it("status and close-expired read the state without a lease", async () => {
    for (const command of ["status", "close-expired"]) {
      const h = vnetHarness(true);
      const { code } = await run(h, [command]);
      expect(code, command).toBe(0);
      assertNoLease(h);
    }
  });

  it("off the runner, status still reads outputs inside a state lease", async () => {
    const h = vnetHarness(false);
    const { code } = await run(h, ["status"]);
    expect(code).toBe(0);
    expect(leasedIds(h)).toEqual([id("state").resourceId]);
  });
});
