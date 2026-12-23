import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { harness } from "../../test/access-deps.js";
import { azFailure } from "../../test/fake-az.js";
import { exampleOutputs, exampleSettings } from "../test-fixtures.js";
import { openAccess, withAccess } from "./jit.js";
import {
  createLeaseSignalHandler,
  installLeaseSignalHandlers,
  openLeases,
  resetOpenLeases,
} from "./open-leases.js";

const settings = exampleSettings();
const outputs = exampleOutputs();
const IP = "203.0.113.7";

beforeEach(() => {
  resetOpenLeases();
});

describe("open lease registry", () => {
  it("withAccess registers each lease while the work runs and unregisters it on close", async () => {
    const h = harness(IP);
    let during: string[] = [];
    await withAccess(
      ["keyvault", "acr"],
      settings,
      outputs,
      h.deps,
      async () => {
        during = openLeases().map((l) => l.target);
      },
    );
    expect(during).toEqual(["keyvault", "acr"]);
    expect(openLeases()).toEqual([]);
  });

  it("a lease whose open is rolled back is not left registered", async () => {
    const h = harness(IP);
    h.probesFail.value = true;
    await expect(
      openAccess("keyvault", settings, outputs, h.deps, { minutes: 30 }),
    ).rejects.toThrow(/did not answer/);
    expect(openLeases()).toEqual([]);
  });

  it("a lease whose rollback also fails stays registered so a signal can retry it", async () => {
    const h = harness(IP);
    h.fake.on(["acr", "update"], azFailure(["acr", "update"], "Forbidden"));
    await expect(
      openAccess("acr", settings, outputs, h.deps, { minutes: 30 }),
    ).rejects.toThrow(/Forbidden/);
    expect(openLeases().map((l) => l.target)).toEqual(["acr"]);
  });
});

describe("createLeaseSignalHandler", () => {
  it("closes every open lease, then exits 130 on SIGINT and 143 on SIGTERM", async () => {
    for (const [signal, code] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const) {
      resetOpenLeases();
      const h = harness(IP);
      await openAccess("keyvault", settings, outputs, h.deps, { minutes: 60 });
      await openAccess("acr", settings, outputs, h.deps, { minutes: 60 });
      const out: string[] = [];
      const exit = vi.fn();
      await createLeaseSignalHandler({
        write: (t) => out.push(t),
        exit,
      })(signal);
      expect(h.fake.callsTo("keyvault", "network-rule", "remove")).toHaveLength(
        1,
      );
      expect(h.fake.callsTo("acr", "network-rule", "remove")).toHaveLength(1);
      for (const e of h.store.values()) expect(e.tags).toEqual({});
      expect(openLeases()).toEqual([]);
      expect(exit).toHaveBeenCalledWith(code);
      expect(out.join("")).toContain(signal);
    }
  });

  it("reports a lease it could not close with the command to finish it, and still exits non-zero", async () => {
    const h = harness(IP);
    h.fake.on(
      ["keyvault", "network-rule", "remove"],
      azFailure(["keyvault", "network-rule", "remove"], "throttled"),
    );
    await openAccess("keyvault", settings, outputs, h.deps, { minutes: 60 });
    const out: string[] = [];
    const exit = vi.fn();
    await createLeaseSignalHandler({ write: (t) => out.push(t), exit })(
      "SIGTERM",
    );
    expect(out.join("")).toMatch(
      /pnpm azure:access close --lease jit-[0-9a-f]{8}/,
    );
    expect(exit).toHaveBeenCalledWith(143);
  });

  it("ignores a second signal while the first is still closing leases", async () => {
    const h = harness(IP);
    await openAccess("keyvault", settings, outputs, h.deps, { minutes: 60 });
    const exit = vi.fn();
    const handler = createLeaseSignalHandler({ write: () => {}, exit });
    await Promise.all([handler("SIGINT"), handler("SIGTERM")]);
    expect(h.fake.callsTo("keyvault", "network-rule", "remove")).toHaveLength(
      1,
    );
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(130);
  });

  it("exits non-zero even with nothing open", async () => {
    const exit = vi.fn();
    await createLeaseSignalHandler({ write: () => {}, exit })("SIGINT");
    expect(exit).toHaveBeenCalledWith(130);
  });
});

describe("installLeaseSignalHandlers", () => {
  it("listens for SIGINT and SIGTERM", () => {
    const proc = new EventEmitter();
    installLeaseSignalHandlers(proc, { write: () => {}, exit: () => {} });
    expect(proc.listenerCount("SIGINT")).toBe(1);
    expect(proc.listenerCount("SIGTERM")).toBe(1);
  });
});

it("both CLIs install the lease signal handlers in main()", () => {
  for (const file of ["cli.ts", "access-cli.ts"]) {
    const src = readFileSync(join(import.meta.dirname, "..", file), "utf8");
    const main = src.slice(src.indexOf("async function main()"));
    expect(main, file).toMatch(/installLeaseSignalHandlers\(process,/);
  }
});
