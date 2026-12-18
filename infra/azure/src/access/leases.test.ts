import { describe, expect, it } from "vitest";
import { harness } from "../../test/access-deps.js";
import { exampleOutputs, exampleSettings } from "../test-fixtures.js";
import { closeExpired, openAccess } from "./jit.js";
import {
  accessStatus,
  decodeLeaseTag,
  encodeLeaseTag,
  listLeases,
} from "./leases.js";
import { targetResource } from "./targets.js";

const settings = exampleSettings();
const outputs = exampleOutputs();
const MINUTE = 60_000;

describe("lease tags", () => {
  it("round-trips ip, expiry epoch and owner", () => {
    const tag = encodeLeaseTag({
      id: "jit-0a1b2c3d",
      target: "acr",
      resourceId: "/x",
      ip: "198.51.100.1",
      openedBy: "ops@example.com",
      expiresAt: "2026-12-18T13:00:00.000Z",
    });
    expect(tag).toEqual({
      name: "rag-jit-jit-0a1b2c3d",
      value: "198.51.100.1|1797598800|ops@example.com",
    });
    expect(decodeLeaseTag("acr", "/x", tag.name, tag.value)).toEqual({
      id: "jit-0a1b2c3d",
      target: "acr",
      resourceId: "/x",
      ip: "198.51.100.1",
      openedBy: "ops@example.com",
      expiresAt: "2026-12-18T13:00:00.000Z",
    });
  });

  it("ignores tags that are not leases or are malformed", () => {
    expect(decodeLeaseTag("acr", "/x", "env", "prod")).toBeNull();
    expect(
      decodeLeaseTag("acr", "/x", "rag-jit-jit-0a1b2c3d", "garbage"),
    ).toBeNull();
  });
});

describe("closeExpired", () => {
  it("closeExpired closes only expired leases", async () => {
    const h = harness();
    const short = await openAccess("keyvault", settings, outputs, h.deps, {
      minutes: 10,
      ip: "198.51.100.1",
    });
    const long = await openAccess("acr", settings, outputs, h.deps, {
      minutes: 120,
    });
    const shortPg = await openAccess("postgres", settings, outputs, h.deps, {
      minutes: 15,
    });
    h.advance(30 * MINUTE);

    const closed = await closeExpired(settings, outputs, h.deps);

    expect(closed.map((l) => l.id).sort()).toEqual(
      [short.id, shortPg.id].sort(),
    );
    expect(h.store.get(short.resourceId)?.tags).toEqual({});
    expect(Object.keys(h.store.get(long.resourceId)?.tags ?? {})).toEqual([
      `rag-jit-${long.id}`,
    ]);
    expect(h.fake.callsTo("acr", "network-rule", "remove")).toHaveLength(0);
    expect(h.fake.callsTo("keyvault", "network-rule", "remove")).toHaveLength(
      1,
    );
    // The closed key vault had no other lease, so its public access went off.
    expect(
      h.fake
        .callsTo("keyvault", "update")
        .filter((c) => c.includes("Disabled")),
    ).toHaveLength(1);
  });

  it("keeps closing the rest and then fails when one close fails", async () => {
    const h = harness();
    await openAccess("keyvault", settings, outputs, h.deps, { minutes: 1 });
    await openAccess("acr", settings, outputs, h.deps, { minutes: 1 });
    h.advance(5 * MINUTE);
    h.fake.on(["keyvault", "network-rule", "remove"], new Error("throttled"));
    await expect(closeExpired(settings, outputs, h.deps)).rejects.toThrow(
      /pnpm azure:access close --lease jit-/,
    );
    expect(h.fake.callsTo("acr", "network-rule", "remove")).toHaveLength(1);
  });
});

describe("listLeases and accessStatus", () => {
  it("lists leases with an expired flag, state account included", async () => {
    const h = harness();
    await openAccess("state", settings, null, h.deps, { minutes: 5 });
    await openAccess("blob", settings, outputs, h.deps, { minutes: 60 });
    h.advance(10 * MINUTE);
    const leases = await listLeases(settings, outputs, h.deps);
    expect(leases.map((l) => [l.target, l.expired]).sort()).toEqual([
      ["blob", false],
      ["state", true],
    ]);
  });

  it("without outputs only the state account is inspected", async () => {
    const h = harness();
    await listLeases(settings, null, h.deps);
    expect(h.fake.callsTo("resource", "show")).toHaveLength(1);
  });

  it("status reports drift when public access is on without a lease", async () => {
    const h = harness();
    const kvId = targetResource("keyvault", settings, outputs).resourceId;
    const acrId = targetResource("acr", settings, outputs).resourceId;
    h.store.set(kvId, { tags: {}, publicAccess: "Enabled", ipRules: [] });
    // ACR is open with a live lease.
    const lease = await openAccess("acr", settings, outputs, h.deps, {
      minutes: 30,
    });
    h.store.get(acrId)!.publicAccess = "Enabled";
    expect(lease.resourceId).toBe(acrId);

    const status = await accessStatus(settings, outputs, h.deps);
    const byTarget = Object.fromEntries(status.map((s) => [s.target, s]));
    expect(byTarget.keyvault).toMatchObject({
      publicAccess: true,
      drift: true,
    });
    expect(byTarget.acr).toMatchObject({ publicAccess: true, drift: false });
    expect(byTarget.acr?.leases).toHaveLength(1);
    expect(byTarget.postgres).toMatchObject({
      publicAccess: false,
      drift: false,
    });
  });

  it("an expired lease on an open resource is drift", async () => {
    const h = harness();
    const lease = await openAccess("acr", settings, outputs, h.deps, {
      minutes: 5,
    });
    h.store.get(lease.resourceId)!.publicAccess = "Enabled";
    h.advance(10 * MINUTE);
    const [acr] = (await accessStatus(settings, outputs, h.deps)).filter(
      (s) => s.target === "acr",
    );
    expect(acr?.drift).toBe(true);
  });
});
