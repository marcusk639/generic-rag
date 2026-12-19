import { beforeEach, describe, expect, it, vi } from "vitest";
import { harness } from "../../test/access-deps.js";
import { exampleOutputs, exampleSettings } from "../test-fixtures.js";
import { closeAccess, openAccess } from "./jit.js";
import {
  createLeaseSignalHandler,
  openLeases,
  resetOpenLeases,
  ShutdownError,
} from "./open-leases.js";

const settings = exampleSettings();
const outputs = exampleOutputs();
const IP = "203.0.113.7";

const stateRemovals = (h: ReturnType<typeof harness>) =>
  h.fake.callsTo("storage", "account", "network-rule", "remove");

/** Waits (real timers) until `cond` holds; fails the test after ~2 s. */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition never held");
}

beforeEach(() => {
  resetOpenLeases();
});

describe("createLeaseSignalHandler and the terraform state lease", () => {
  it("closes other leases at once but leaves state to the main flow while terraform runs", async () => {
    const h = harness(IP);
    const state = await openAccess("state", settings, outputs, h.deps, {
      minutes: 120,
    });
    await openAccess("keyvault", settings, outputs, h.deps, { minutes: 120 });
    let terraformRunning = true;
    const exit = vi.fn();
    const out: string[] = [];
    const done = createLeaseSignalHandler({
      write: (t) => out.push(t),
      exit,
      busy: () => terraformRunning,
      stateGraceMs: 10_000,
      deadlineMs: 5_000,
      pollMs: 2,
    })("SIGINT");

    await until(() => openLeases().every((l) => l.target === "state"));
    // Several polls later, state is still untouched while terraform runs.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(openLeases().map((l) => l.target)).toEqual(["state"]);
    expect(stateRemovals(h)).toHaveLength(0);
    expect(exit).not.toHaveBeenCalled();

    // terraform saved state and exited; the main flow's finally closes `state`.
    terraformRunning = false;
    await closeAccess(state, settings, h.deps);
    await done;

    expect(stateRemovals(h)).toHaveLength(1);
    expect(openLeases()).toEqual([]);
    expect(exit).toHaveBeenCalledWith(130);
    expect(out.join("")).not.toContain("FAILED");
  });

  it("closes state itself once nothing is running and the grace period passes", async () => {
    const h = harness(IP);
    await openAccess("state", settings, outputs, h.deps, { minutes: 120 });
    const exit = vi.fn();
    await createLeaseSignalHandler({
      write: () => {},
      exit,
      busy: () => false,
      stateGraceMs: 20,
      deadlineMs: 5_000,
      pollMs: 2,
    })("SIGTERM");
    expect(stateRemovals(h)).toHaveLength(1);
    expect(openLeases()).toEqual([]);
    expect(exit).toHaveBeenCalledWith(143);
  });

  it("never closes state under a running terraform, and reports it at the deadline", async () => {
    const h = harness(IP);
    await openAccess("state", settings, outputs, h.deps, { minutes: 120 });
    const exit = vi.fn();
    const out: string[] = [];
    await createLeaseSignalHandler({
      write: (t) => out.push(t),
      exit,
      busy: () => true,
      stateGraceMs: 0,
      deadlineMs: 40,
      pollMs: 2,
    })("SIGINT");
    expect(stateRemovals(h)).toHaveLength(0);
    expect(openLeases().map((l) => l.target)).toEqual(["state"]);
    expect(out.join("")).toMatch(
      /terraform is still running.*pnpm azure:access close --lease jit-[0-9a-f]{8}/,
    );
    expect(exit).toHaveBeenCalledWith(130);
  });
});

describe("createLeaseSignalHandler and the main flow", () => {
  for (const order of ["main flow first", "handler first"] as const) {
    it(`shares one close of the same lease (${order})`, async () => {
      const h = harness(IP);
      const lease = await openAccess("keyvault", settings, outputs, h.deps, {
        minutes: 60,
      });
      const out: string[] = [];
      const exit = vi.fn();
      const handle = () =>
        createLeaseSignalHandler({ write: (t) => out.push(t), exit })("SIGINT");
      const main = () => closeAccess(lease, settings, h.deps);
      await Promise.all(
        order === "main flow first" ? [main(), handle()] : [handle(), main()],
      );
      expect(h.fake.callsTo("keyvault", "network-rule", "remove")).toHaveLength(
        1,
      );
      expect(out.join("")).not.toContain("FAILED");
      expect(exit).toHaveBeenCalledWith(130);
    });
  }

  it("turns access off again when an enable in flight lands after the handler's disable", async () => {
    const h = harness(IP);
    const exit = vi.fn();
    let handlerDone: Promise<void> | undefined;
    // The order in which updates take effect on the vault, not the order they were sent.
    const landed: string[] = [];
    let disableLanded: () => void = () => {};
    const afterDisable = new Promise<void>((resolve) => {
      disableLanded = resolve;
    });
    h.fake.on(["keyvault", "update"], async (args) => {
      if (args.includes("Enabled") && !handlerDone) {
        // The signal arrives while the enable is in flight, and the enable lands just
        // after the handler's disable, while the handler's close is still running.
        handlerDone = createLeaseSignalHandler({
          write: () => {},
          exit,
          pollMs: 2,
        })("SIGTERM");
        await afterDisable;
      }
      const state = args.includes("Enabled") ? "enabled" : "disabled";
      landed.push(state);
      if (state === "disabled") disableLanded();
      return "";
    });

    await expect(
      openAccess("keyvault", settings, outputs, h.deps, { minutes: 60 }),
    ).rejects.toBeInstanceOf(ShutdownError);
    await handlerDone;

    expect(landed).toContain("enabled");
    expect(landed.at(-1)).toBe("disabled");
    expect(openLeases()).toEqual([]);
    expect(exit).toHaveBeenCalledWith(143);
  });

  it("refuses to open new access once a signal has arrived", async () => {
    const h = harness(IP);
    await createLeaseSignalHandler({ write: () => {}, exit: () => {} })(
      "SIGINT",
    );
    await expect(
      openAccess("keyvault", settings, outputs, h.deps, { minutes: 60 }),
    ).rejects.toBeInstanceOf(ShutdownError);
    expect(h.fake.callsTo("tag", "update")).toHaveLength(0);
  });

  it("still closes leases and exits when writing to stderr throws", async () => {
    const h = harness(IP);
    await openAccess("keyvault", settings, outputs, h.deps, { minutes: 60 });
    const exit = vi.fn();
    await createLeaseSignalHandler({
      write: () => {
        throw new Error("EPIPE");
      },
      exit,
    })("SIGTERM");
    expect(openLeases()).toEqual([]);
    expect(exit).toHaveBeenCalledWith(143);
  });
});
