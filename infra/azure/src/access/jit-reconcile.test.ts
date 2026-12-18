import { describe, expect, it } from "vitest";
import { harness, START } from "../../test/access-deps.js";
import { azFailure } from "../../test/fake-az.js";
import { exampleOutputs, exampleSettings } from "../test-fixtures.js";
import { accessStatus } from "./leases.js";
import { closeAccess, closeExpired, openAccess } from "./jit.js";
import { targetResource } from "./targets.js";

const settings = exampleSettings();
const outputs = exampleOutputs();
const IP = "203.0.113.7";
const HOUR = 3_600_000;

const idOf = (t: Parameters<typeof targetResource>[0]) =>
  targetResource(t, settings, outputs).resourceId;
const MUTATING = new Set(["update", "create", "delete", "add", "remove"]);
const mutations = (lines: string[][]) =>
  lines.filter((c) => c.some((w) => MUTATING.has(w)));

describe("lease record ordering", () => {
  it("writes the lease tag before anything is opened", async () => {
    const h = harness(IP);
    await openAccess("keyvault", settings, outputs, h.deps, { minutes: 5 });
    const order = mutations(h.fake.calls).map((c) => c.slice(0, 2).join(" "));
    expect(order).toEqual([
      "tag update",
      "keyvault update",
      "keyvault network-rule",
    ]);
  });

  it("a crash after the IP is allowed leaves the tag behind", async () => {
    const h = harness(IP);
    h.probesFail.value = true;
    // The rollback cannot remove the rule either (the process was killed).
    h.fake.on(
      ["keyvault", "network-rule", "remove"],
      azFailure(["keyvault", "network-rule", "remove"], "killed"),
    );
    await expect(
      openAccess("keyvault", settings, outputs, h.deps, { minutes: 5 }),
    ).rejects.toThrow();
    expect(Object.keys(h.store.get(idOf("keyvault"))?.tags ?? {})).toHaveLength(
      1,
    );
    expect(h.logs.join("\n")).toMatch(/pnpm azure:access close --lease jit-/);
  });

  it("a failed disable leaves the tag so close can retry", async () => {
    const h = harness(IP);
    const lease = await openAccess("keyvault", settings, outputs, h.deps, {
      minutes: 30,
    });
    h.fake.on(
      ["keyvault", "update"],
      azFailure(["keyvault", "update"], "throttled"),
    );
    await expect(closeAccess(lease, settings, h.deps)).rejects.toThrow(
      /throttled/,
    );
    expect(h.store.get(lease.resourceId)?.tags).toHaveProperty(
      `rag-jit-${lease.id}`,
    );
  });

  it("a successful close removes the tag last", async () => {
    const h = harness(IP);
    const lease = await openAccess("acr", settings, outputs, h.deps, {
      minutes: 30,
    });
    h.fake.calls.length = 0;
    await closeAccess(lease, settings, h.deps);
    const order = mutations(h.fake.calls).map((c) => c.slice(0, 3).join(" "));
    expect(order).toEqual([
      "acr network-rule remove",
      "acr update --name",
      "tag update --resource-id",
    ]);
    expect(h.store.get(lease.resourceId)?.tags).toEqual({});
  });
});

describe("IP validation", () => {
  it("rejects 0.0.0.0 and private or reserved --ip overrides", async () => {
    for (const ip of [
      "0.0.0.0",
      "10.1.1.1",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.1.1",
      "172.16.0.1",
      "192.168.0.1",
      "224.0.0.1",
      "255.255.255.255",
    ]) {
      const h = harness(IP);
      await expect(
        openAccess("postgres", settings, outputs, h.deps, { minutes: 5, ip }),
      ).rejects.toThrow(/public unicast/);
      expect(h.fake.calls).toHaveLength(0);
    }
  });

  it("rejects a detected address that is not public", async () => {
    const h = harness("10.0.0.5");
    await expect(
      openAccess("postgres", settings, outputs, h.deps, { minutes: 5 }),
    ).rejects.toThrow(/public unicast/);
  });
});

describe("closeExpired reconciliation", () => {
  it("corrects drift: public access on with no lease is turned off", async () => {
    const h = harness(IP);
    h.store.set(idOf("keyvault"), {
      tags: {},
      publicAccess: "Enabled",
      ipRules: [],
    });
    await closeExpired(settings, outputs, h.deps);
    expect(
      h.fake
        .callsTo("keyvault", "update")
        .filter((c) => c.includes("Disabled")),
    ).toHaveLength(1);
  });

  it("removes an orphan IP rule and keeps a live lease's rule (normalised)", async () => {
    const h = harness(IP);
    const lease = await openAccess("keyvault", settings, outputs, h.deps, {
      minutes: 60,
    });
    h.store.get(lease.resourceId)!.publicAccess = "Enabled";
    h.store.get(lease.resourceId)!.ipRules = [`${IP}/32`, "198.51.100.50/32"];
    h.fake.calls.length = 0;

    await closeExpired(settings, outputs, h.deps);

    const removes = h.fake.callsTo("keyvault", "network-rule", "remove");
    expect(removes).toHaveLength(1);
    expect(removes[0]).toContain("198.51.100.50/32");
    expect(h.fake.callsTo("keyvault", "update")).toHaveLength(0);
  });

  it("removes ACR rules by the exact stored string, even for a bare address", async () => {
    const h = harness(IP);
    h.store.set(idOf("acr"), {
      tags: {},
      publicAccess: "Enabled",
      ipRules: ["198.51.100.60", "198.51.100.61/32"],
    });
    await closeExpired(settings, outputs, h.deps);
    const removed = h.fake
      .callsTo("acr", "network-rule", "remove")
      .map((c) => c[c.indexOf("--ip-address") + 1]);
    expect(removed).toEqual(["198.51.100.60", "198.51.100.61/32"]);
  });

  it("removes orphan jit-* Postgres firewall rules only", async () => {
    const h = harness(IP);
    const lease = await openAccess("postgres", settings, outputs, h.deps, {
      minutes: 60,
    });
    h.pgRules.value = [
      lease.id,
      "jit-deadbeef",
      "AllowAllAzureServicesAndResourcesWithinAzureIps",
      "office",
    ];
    await closeExpired(settings, outputs, h.deps);
    const deleted = h.fake
      .callsTo("postgres", "flexible-server", "firewall-rule", "delete")
      .map((c) => c[c.indexOf("--name") + 1]);
    expect(deleted).toEqual(["jit-deadbeef"]);
  });

  it("treats a far-future expiry as not live and closes it", async () => {
    const h = harness(IP);
    const id = idOf("acr");
    const epoch = (START.getTime() + 10 * HOUR) / 1000;
    h.store.set(id, {
      tags: { "rag-jit-jit-0a0b0c0d": `${IP}|${epoch}|ops@example.com` },
      publicAccess: "Enabled",
      ipRules: [IP],
    });
    const closed = await closeExpired(settings, outputs, h.deps);
    expect(closed.map((l) => l.id)).toEqual(["jit-0a0b0c0d"]);
    expect(h.store.get(id)?.tags).toEqual({});
    expect(
      h.fake.callsTo("acr", "update").some((c) => c.includes("false")),
    ).toBe(true);
  });

  it("drops invalid lease tags and does not trust their IP", async () => {
    const h = harness(IP);
    const id = idOf("acr");
    const epoch = (START.getTime() + HOUR) / 1000;
    h.store.set(id, {
      tags: {
        "rag-jit-jit-0a0b0c0d": `10.0.0.1|${epoch}|ops@example.com`,
        "rag-jit-not-an-id": `${IP}|${epoch}|ops@example.com`,
      },
      publicAccess: "Enabled",
      ipRules: [],
    });
    const [status] = (await accessStatus(settings, outputs, h.deps)).filter(
      (s) => s.target === "acr",
    );
    expect(status?.invalidTags).toHaveLength(2);
    expect(status?.drift).toBe(true);

    await closeExpired(settings, outputs, h.deps);
    expect(h.store.get(id)?.tags).toEqual({});
    expect(
      h.fake.callsTo("acr", "update").some((c) => c.includes("false")),
    ).toBe(true);
  });

  it("keeps sweeping other targets when one cannot be read, then fails", async () => {
    const h = harness(IP);
    const kvId = idOf("keyvault");
    h.store.set(idOf("acr"), {
      tags: {},
      publicAccess: "Enabled",
      ipRules: [],
    });
    h.fake.on(["resource", "show", "--ids", kvId], new Error("boom"));

    await expect(closeExpired(settings, outputs, h.deps)).rejects.toThrow(
      /could not read keyvault: boom/,
    );
    expect(
      h.fake.callsTo("acr", "update").some((c) => c.includes("false")),
    ).toBe(true);
    const status = await accessStatus(settings, outputs, h.deps);
    expect(status.find((s) => s.target === "keyvault")?.error).toMatch(/boom/);
    expect(status.find((s) => s.target === "acr")?.error).toBeUndefined();
  });
});
