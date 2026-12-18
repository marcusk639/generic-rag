import type { Lease } from "./leases.js";

/**
 * Leases this process has opened and not yet closed, so a SIGINT or SIGTERM
 * (a cancelled or timed-out CI job, Ctrl-C) can close them before exiting
 * instead of leaving the firewall open until expiry and the hourly sweep.
 * A hard kill (SIGKILL) still relies on the sweep.
 */
interface OpenLease {
  lease: Lease;
  close: () => Promise<void>;
}

const registry = new Map<string, OpenLease>();

/** The exact command that finishes closing a lease by hand. */
export function closeCommand(lease: Lease): string {
  return `pnpm azure:access close --lease ${lease.id}`;
}

export function registerOpenLease(
  lease: Lease,
  close: () => Promise<void>,
): void {
  registry.set(lease.id, { lease, close });
}

export function unregisterOpenLease(id: string): void {
  registry.delete(id);
}

/** Open leases, oldest first. */
export function openLeases(): Lease[] {
  return [...registry.values()].map((e) => e.lease);
}

/** Test isolation only: forget every registered lease without closing it. */
export function resetOpenLeases(): void {
  registry.clear();
}

export interface SignalIo {
  write: (text: string) => void;
  exit: (code: number) => void;
}

const EXIT_CODES: Record<string, number> = { SIGINT: 130, SIGTERM: 143 };

/**
 * Handles the first SIGINT/SIGTERM: closes every open lease (newest first),
 * reports any it could not close with the command to finish it, then exits
 * non-zero. Later signals are ignored while it runs, so a second Ctrl-C or the
 * runner's follow-up SIGTERM does not abandon the cleanup.
 */
export function createLeaseSignalHandler(
  io: SignalIo,
): (signal: string) => Promise<void> {
  let running = false;
  return async (signal) => {
    if (running) return;
    running = true;
    const open = [...registry.values()].reverse();
    io.write(
      `azure: received ${signal}; closing ${open.length} open access lease(s) before exiting\n`,
    );
    for (const { lease, close } of open) {
      try {
        await close();
        io.write(`azure: closed ${lease.target} lease ${lease.id}\n`);
      } catch (e) {
        io.write(
          `azure: FAILED to close ${lease.target} lease ${lease.id}: ${e instanceof Error ? e.message : String(e)}. Finish it with: ${closeCommand(lease)}\n`,
        );
      }
    }
    io.exit(EXIT_CODES[signal] ?? 1);
  };
}

/** Installs the handler for SIGINT and SIGTERM on `proc` (normally `process`). */
export function installLeaseSignalHandlers(
  proc: { on: (event: "SIGINT" | "SIGTERM", fn: () => void) => unknown },
  io: SignalIo,
): void {
  const handler = createLeaseSignalHandler(io);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    proc.on(signal, () => {
      void handler(signal);
    });
  }
}
