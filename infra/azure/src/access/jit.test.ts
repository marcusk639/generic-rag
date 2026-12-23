import { describe, expect, it } from "vitest";
import { harness, START } from "../../test/access-deps.js";
import { azFailure } from "../../test/fake-az.js";
import { exampleOutputs, exampleSettings } from "../test-fixtures.js";
import { AccessNotReadyError, closeAccess, openAccess } from "./jit.js";
import { targetResource } from "./targets.js";

const settings = exampleSettings();
const outputs = exampleOutputs();
const kv = outputs.keyVaultName;
const rg = settings.resourceGroup;
const IP = "203.0.113.7";

const MINUTE = 60_000;

describe("openAccess", () => {
  it("opens Key Vault with Deny by default and only the caller's /32", async () => {
    const h = harness(IP);
    await openAccess("keyvault", settings, outputs, h.deps, { minutes: 30 });

    expect(h.fake.callsTo("keyvault", "update")).toEqual([
      expect.arrayContaining([
        "--name",
        kv,
        "--resource-group",
        rg,
        "--public-network-access",
        "Enabled",
        "--default-action",
        "Deny",
        "--bypass",
        "AzureServices",
      ]),
    ]);
    const rules = h.fake.callsTo("keyvault", "network-rule", "add");
    expect(rules).toHaveLength(1);
    expect(rules[0]).toEqual(
      expect.arrayContaining(["--name", kv, "--ip-address", `${IP}/32`]),
    );
    // Never opens to everyone.
    expect(h.fake.lines().join("\n")).not.toMatch(
      /0\.0\.0\.0|--default-action Allow/,
    );
  });

  it("records the lease as a rag-jit tag with ip, expiry and owner", async () => {
    const h = harness(IP);
    const lease = await openAccess("keyvault", settings, outputs, h.deps, {
      minutes: 30,
    });

    expect(lease.id).toMatch(/^jit-[0-9a-f]{8}$/);
    expect(lease.openedBy).toBe("ops@example.com");
    expect(lease.ip).toBe(IP);
    expect(lease.expiresAt).toBe(
      new Date(START.getTime() + 30 * MINUTE).toISOString(),
    );

    const tagCall = h.fake.callsTo("tag", "update")[0];
    expect(tagCall).toEqual(
      expect.arrayContaining([
        "--resource-id",
        lease.resourceId,
        "--operation",
        "Merge",
      ]),
    );
    const epoch = (START.getTime() + 30 * MINUTE) / 1000;
    expect(h.store.get(lease.resourceId)?.tags).toEqual({
      [`rag-jit-${lease.id}`]: `${IP}|${epoch}|ops@example.com`,
    });
  });

  it("uses --ip over the detected address", async () => {
    const h = harness(IP);
    const lease = await openAccess("acr", settings, outputs, h.deps, {
      minutes: 5,
      ip: "198.51.100.9",
    });
    expect(lease.ip).toBe("198.51.100.9");
    expect(h.fake.callsTo("acr", "network-rule", "add")[0]).toEqual(
      expect.arrayContaining(["--ip-address", "198.51.100.9"]),
    );
  });

  it("rejects an override that is not IPv4", async () => {
    const h = harness(IP);
    await expect(
      openAccess("acr", settings, outputs, h.deps, {
        minutes: 5,
        ip: "10.0.0.0/8",
      }),
    ).rejects.toThrow(/IPv4/);
    expect(h.fake.calls).toHaveLength(0);
  });

  it("waits until the data plane answers, then throws AccessNotReadyError after 180 s", async () => {
    const slow = harness(IP);
    let attempts = 0;
    slow.fake.on(["keyvault", "secret", "list"], () => {
      attempts += 1;
      if (attempts < 3) throw new Error("Forbidden: firewall not propagated");
      return "[]";
    });
    await openAccess("keyvault", settings, outputs, slow.deps, { minutes: 5 });
    expect(attempts).toBe(3);
    expect(slow.sleeps).toEqual([10_000, 10_000]);

    const dead = harness(IP);
    dead.probesFail.value = true;
    const err = await openAccess("keyvault", settings, outputs, dead.deps, {
      minutes: 5,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccessNotReadyError);
    expect((err as AccessNotReadyError).target).toBe("keyvault");
    expect(dead.sleeps.reduce((a, b) => a + b, 0)).toBe(180_000);
    expect(dead.sleeps.every((ms) => ms === 10_000)).toBe(true);
    // A lease that never became usable is not left open.
    expect(
      dead.fake.callsTo("keyvault", "network-rule", "remove"),
    ).toHaveLength(1);
    expect(dead.fake.callsTo("tag", "update").at(-1)).toContain("Delete");
  });

  it("probes the data plane of acr and blob, and none for postgres and openai", async () => {
    const h = harness(IP);
    await openAccess("acr", settings, outputs, h.deps, { minutes: 5 });
    await openAccess("blob", settings, outputs, h.deps, { minutes: 5 });
    await openAccess("state", settings, null, h.deps, { minutes: 5 });
    await openAccess("postgres", settings, outputs, h.deps, { minutes: 5 });
    await openAccess("openai", settings, outputs, h.deps, { minutes: 5 });

    expect(h.fake.callsTo("acr", "repository", "list")[0]).toEqual(
      expect.arrayContaining(["-n", outputs.acrName, "--top", "1"]),
    );
    const containers = h.fake.callsTo("storage", "container", "list");
    expect(containers).toHaveLength(2);
    expect(containers[0]).toEqual(
      expect.arrayContaining([
        "--account-name",
        outputs.blobAccountName,
        "--auth-mode",
        "login",
        "--num-results",
        "1",
      ]),
    );
    expect(containers[1]).toContain(settings.terraformState.storageAccount);
    expect(h.fake.callsTo("keyvault")).toHaveLength(0);
  });

  it("opens blob, state, openai and acr with Deny by default and the caller's IP", async () => {
    const h = harness(IP);
    await openAccess("blob", settings, outputs, h.deps, { minutes: 5 });
    await openAccess("state", settings, null, h.deps, { minutes: 5 });
    await openAccess("openai", settings, outputs, h.deps, { minutes: 5 });
    await openAccess("acr", settings, outputs, h.deps, { minutes: 5 });

    const storageUpdates = h.fake.callsTo("storage", "account", "update");
    expect(storageUpdates).toHaveLength(2);
    for (const c of storageUpdates) {
      expect(c).toEqual(
        expect.arrayContaining([
          "--public-network-access",
          "Enabled",
          "--default-action",
          "Deny",
        ]),
      );
    }
    const storageRules = h.fake.callsTo(
      "storage",
      "account",
      "network-rule",
      "add",
    );
    expect(storageRules.map((c) => c[c.indexOf("--account-name") + 1])).toEqual(
      [outputs.blobAccountName, settings.terraformState.storageAccount],
    );
    expect(storageRules[0]).toContain(IP);

    // The Cognitive Services CLI has no public-network flag, so the ARM property is set.
    const openaiId = targetResource("openai", settings, outputs).resourceId;
    expect(h.fake.callsTo("resource", "update")[0]).toEqual(
      expect.arrayContaining([
        "--ids",
        openaiId,
        "--set",
        "properties.publicNetworkAccess=Enabled",
        "properties.networkAcls.defaultAction=Deny",
      ]),
    );
    expect(
      h.fake.callsTo("cognitiveservices", "account", "network-rule", "add")[0],
    ).toEqual(
      expect.arrayContaining([
        "--name",
        outputs.openaiAccountName,
        "--ip-address",
        IP,
      ]),
    );

    expect(h.fake.callsTo("acr", "update")[0]).toEqual(
      expect.arrayContaining([
        "--public-network-enabled",
        "true",
        "--default-action",
        "Deny",
      ]),
    );
  });

  it("Postgres access is a firewall rule named after the lease", async () => {
    const h = harness(IP);
    const lease = await openAccess("postgres", settings, outputs, h.deps, {
      minutes: 10,
    });
    expect(h.fake.callsTo("postgres", "flexible-server", "update")[0]).toEqual(
      expect.arrayContaining([
        "--name",
        outputs.postgresServerName,
        "--public-access",
        "Enabled",
      ]),
    );
    const create = h.fake.callsTo(
      "postgres",
      "flexible-server",
      "firewall-rule",
      "create",
    );
    expect(create).toHaveLength(1);
    expect(create[0]).toEqual(
      expect.arrayContaining([
        "--server-name",
        outputs.postgresServerName,
        "--name",
        lease.id,
        "--start-ip-address",
        IP,
        "--end-ip-address",
        IP,
      ]),
    );
    expect(
      h.fake.callsTo("postgres", "flexible-server", "network-rule"),
    ).toHaveLength(0);

    await closeAccess(lease, settings, h.deps);
    expect(
      h.fake.callsTo(
        "postgres",
        "flexible-server",
        "firewall-rule",
        "delete",
      )[0],
    ).toEqual(expect.arrayContaining(["--name", lease.id, "--yes"]));
  });

  it("caps minutes at 480", async () => {
    const h = harness(IP);
    const lease = await openAccess("postgres", settings, outputs, h.deps, {
      minutes: 100_000,
    });
    expect(lease.expiresAt).toBe(
      new Date(START.getTime() + 480 * MINUTE).toISOString(),
    );
    await expect(
      openAccess("postgres", settings, outputs, h.deps, { minutes: 0 }),
    ).rejects.toThrow(/minutes/);
  });

  it("refuses a data-plane target without outputs before touching Azure", async () => {
    const h = harness(IP);
    await expect(
      openAccess("keyvault", settings, null, h.deps, { minutes: 5 }),
    ).rejects.toThrow(/outputs/);
    expect(h.fake.calls).toHaveLength(0);
  });
});

describe("openAccess with an IP rule already in place", () => {
  it("treats ACR's duplicate-rule refusal as done, since another lease from the same address added it", async () => {
    const h = harness(IP);
    h.fake.on(
      ["acr", "network-rule", "add"],
      azFailure(
        ["acr", "network-rule", "add"],
        `(BadRequest) IP rule is not valid - Found duplicate IP address or range ${IP}..`,
      ),
    );
    const lease = await openAccess("acr", settings, outputs, h.deps, {
      minutes: 30,
    });
    expect(Object.keys(h.store.get(lease.resourceId)?.tags ?? {})).toEqual([
      `rag-jit-${lease.id}`,
    ]);
  });

  it("still fails, and rolls back, on any other rule error", async () => {
    const h = harness(IP);
    h.fake.on(
      ["acr", "network-rule", "add"],
      azFailure(["acr", "network-rule", "add"], "(Forbidden) not allowed"),
    );
    await expect(
      openAccess("acr", settings, outputs, h.deps, { minutes: 30 }),
    ).rejects.toThrow(/not allowed/);
    const ids = [...h.store.keys()];
    expect(
      ids.every((id) => Object.keys(h.store.get(id)!.tags).length === 0),
    ).toBe(true);
  });
});

describe("closeAccess and the lease tag", () => {
  /** Replaces the fake's tag update so the first `misses` deletes do not take effect. */
  function deletesThatMiss(h: ReturnType<typeof harness>, misses: number) {
    let deletes = 0;
    h.fake.on(["tag", "update"], (args) => {
      const e = h.store.get(args[args.indexOf("--resource-id") + 1]!)!;
      const tag = args[args.indexOf("--tags") + 1]!;
      if (args.includes("Delete")) {
        deletes += 1;
        if (deletes > misses) delete e.tags[tag];
      } else {
        const eq = tag.indexOf("=");
        e.tags[tag.slice(0, eq)] = tag.slice(eq + 1);
      }
      return "";
    });
    return () => deletes;
  }

  it("re-sends the delete until the tag no longer reads back", async () => {
    const h = harness(IP);
    const lease = await openAccess("acr", settings, outputs, h.deps, {
      minutes: 30,
    });
    const deletes = deletesThatMiss(h, 1);
    await closeAccess(lease, settings, h.deps);
    expect(deletes()).toBe(2);
    expect(h.store.get(lease.resourceId)?.tags).toEqual({});
  });

  it("fails naming the tag when it still reads back after a minute", async () => {
    const h = harness(IP);
    const lease = await openAccess("acr", settings, outputs, h.deps, {
      minutes: 30,
    });
    deletesThatMiss(h, Number.POSITIVE_INFINITY);
    await expect(closeAccess(lease, settings, h.deps)).rejects.toThrow(
      new RegExp(`rag-jit-${lease.id} still reads back`),
    );
  });
});

describe("closeAccess", () => {
  it("closing the last lease turns public access off; closing one of two leaves it on", async () => {
    const h = harness(IP);
    const a = await openAccess("keyvault", settings, outputs, h.deps, {
      minutes: 30,
      ip: "198.51.100.1",
    });
    const b = await openAccess("keyvault", settings, outputs, h.deps, {
      minutes: 30,
      ip: "198.51.100.2",
    });
    const disables = () =>
      h.fake
        .callsTo("keyvault", "update")
        .filter((c) => c.includes("Disabled"));

    await closeAccess(a, settings, h.deps);
    expect(h.fake.callsTo("keyvault", "network-rule", "remove")[0]).toEqual(
      expect.arrayContaining(["--ip-address", "198.51.100.1/32"]),
    );
    expect(disables()).toHaveLength(0);
    expect(Object.keys(h.store.get(a.resourceId)?.tags ?? {})).toEqual([
      `rag-jit-${b.id}`,
    ]);

    await closeAccess(b, settings, h.deps);
    expect(disables()).toHaveLength(1);
    expect(disables()[0]).toEqual(
      expect.arrayContaining([
        "--name",
        kv,
        "--public-network-access",
        "Disabled",
      ]),
    );
    expect(h.store.get(a.resourceId)?.tags).toEqual({});
  });

  it("an expired lease does not keep public access on", async () => {
    const h = harness(IP);
    const old = await openAccess("acr", settings, outputs, h.deps, {
      minutes: 5,
    });
    h.advance(10 * MINUTE);
    const fresh = await openAccess("acr", settings, outputs, h.deps, {
      minutes: 30,
    });
    await closeAccess(fresh, settings, h.deps);
    const off = h.fake
      .callsTo("acr", "update")
      .filter((c) => c.includes("false"));
    expect(off).toHaveLength(1);
    expect(Object.keys(h.store.get(old.resourceId)?.tags ?? {})).toEqual([
      `rag-jit-${old.id}`,
    ]);
  });

  it("keeps a shared IP rule while another unexpired lease uses the same address", async () => {
    const h = harness(IP);
    const a = await openAccess("acr", settings, outputs, h.deps, {
      minutes: 30,
    });
    const b = await openAccess("acr", settings, outputs, h.deps, {
      minutes: 30,
    });
    await closeAccess(a, settings, h.deps);
    expect(h.fake.callsTo("acr", "network-rule", "remove")).toHaveLength(0);
    await closeAccess(b, settings, h.deps);
    expect(h.fake.callsTo("acr", "network-rule", "remove")).toHaveLength(1);
  });

  it("is safe to repeat when the rule is already gone", async () => {
    const h = harness(IP);
    const lease = await openAccess("postgres", settings, outputs, h.deps, {
      minutes: 5,
    });
    h.fake.on(
      ["postgres", "flexible-server", "firewall-rule", "delete"],
      azFailure(["postgres"], "ResourceNotFound: firewall rule does not exist"),
    );
    await expect(closeAccess(lease, settings, h.deps)).resolves.toBeUndefined();
  });
});
