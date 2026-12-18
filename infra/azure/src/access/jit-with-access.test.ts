import { describe, expect, it } from "vitest";
import { harness, START } from "../../test/access-deps.js";
import { azFailure } from "../../test/fake-az.js";
import { exampleOutputs, exampleSettings } from "../test-fixtures.js";
import { withAccess } from "./jit.js";

const settings = exampleSettings();
const outputs = exampleOutputs();
const IP = "203.0.113.7";
const MINUTE = 60_000;

describe("withAccess", () => {
  it("returns the work's result and closes in reverse order", async () => {
    const h = harness(IP);
    const result = await withAccess(
      ["keyvault", "acr"],
      settings,
      outputs,
      h.deps,
      async () => 42,
    );
    expect(result).toBe(42);
    const removes = h.fake.calls
      .filter((c) => c[1] === "network-rule" && c[2] === "remove")
      .map((c) => c[0]);
    expect(removes).toEqual(["acr", "keyvault"]);
  });

  it("withAccess closes every lease even when the work throws, and rethrows the work's error", async () => {
    const h = harness(IP);
    const boom = new Error("deploy exploded");
    await expect(
      withAccess(
        ["keyvault", "postgres"],
        settings,
        outputs,
        h.deps,
        async () => {
          throw boom;
        },
      ),
    ).rejects.toBe(boom);
    expect(h.fake.callsTo("keyvault", "network-rule", "remove")).toHaveLength(
      1,
    );
    expect(
      h.fake.callsTo("postgres", "flexible-server", "firewall-rule", "delete"),
    ).toHaveLength(1);
    for (const e of h.store.values()) expect(e.tags).toEqual({});
  });

  it("closes already-opened leases when a later target fails to open", async () => {
    const h = harness(IP);
    h.fake.on(["acr", "update"], azFailure(["acr", "update"], "Forbidden"));
    await expect(
      withAccess(["keyvault", "acr"], settings, outputs, h.deps, async () => 1),
    ).rejects.toThrow(/Forbidden/);
    expect(h.fake.callsTo("keyvault", "network-rule", "remove")).toHaveLength(
      1,
    );
  });

  it("withAccess reports a failed close with the command to finish it", async () => {
    const h = harness(IP);
    h.fake.on(
      ["keyvault", "network-rule", "remove"],
      azFailure(["keyvault", "network-rule", "remove"], "throttled"),
    );
    const boom = new Error("work failed");
    await expect(
      withAccess(["keyvault"], settings, outputs, h.deps, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    const logged = h.logs.join("\n");
    expect(logged).toMatch(/pnpm azure:access close --lease jit-[0-9a-f]{8}/);
    expect(logged).toMatch(/throttled/);

    // With successful work, a stuck lease is still loud.
    const h2 = harness(IP);
    h2.fake.on(
      ["keyvault", "network-rule", "remove"],
      azFailure(["keyvault", "network-rule", "remove"], "throttled"),
    );
    await expect(
      withAccess(["keyvault"], settings, outputs, h2.deps, async () => "ok"),
    ).rejects.toThrow(/pnpm azure:access close --lease jit-/);
  });

  it("defaults to a 60 minute lease", async () => {
    const h = harness(IP);
    await withAccess(["postgres"], settings, outputs, h.deps, async () => {
      const tag = Object.values([...h.store.values()][0]?.tags ?? {})[0] ?? "";
      expect(Number(tag.split("|")[1])).toBe(
        (START.getTime() + 60 * MINUTE) / 1000,
      );
    });
  });
});
