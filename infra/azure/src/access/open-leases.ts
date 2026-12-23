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
/** Closes in progress, by lease id, so the handler and the main flow share one close. */
const closing = new Map<string, Promise<void>>();
let opensInProgress = 0;
let shuttingDown = false;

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

/**
 * Runs `close` for lease `id` unless a close of that lease is already running,
 * in which case the caller joins it. Without this, a signal arriving while the
 * main flow closes a lease runs the same az calls twice and logs spurious failures.
 */
export function closeOnce(
  id: string,
  close: () => Promise<void>,
): Promise<void> {
  const running = closing.get(id);
  if (running) return running;
  const p = close().finally(() => closing.delete(id));
  closing.set(id, p);
  return p;
}

/** Marks an open as in progress; call the returned function when it settles. */
export function beginOpen(): () => void {
  opensInProgress += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    opensInProgress -= 1;
  };
}

export class ShutdownError extends Error {
  constructor() {
    super("interrupted: a signal is closing this process's access leases");
    this.name = "ShutdownError";
  }
}

/** Throws once a signal has arrived, so no new access is opened or enabled. */
export function assertNotShuttingDown(): void {
  if (shuttingDown) throw new ShutdownError();
}

/** Test isolation only: forget every registered lease without closing it. */
export function resetOpenLeases(): void {
  registry.clear();
  closing.clear();
  opensInProgress = 0;
  shuttingDown = false;
}

export interface SignalIo {
  write: (text: string) => void;
  exit: (code: number) => void;
  /** True while a child (terraform) may still be writing state; the `state` lease is left to it. */
  busy?: () => boolean;
  /** How long the main flow gets to close `state` itself once nothing is busy (default 60 s). */
  stateGraceMs?: number;
  /** Hard limit for the whole handler (default 10 min); whatever is still open is reported. */
  deadlineMs?: number;
  /** Poll interval while waiting (default 1 s). */
  pollMs?: number;
}

const EXIT_CODES: Record<string, number> = { SIGINT: 130, SIGTERM: 143 };

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));

class CloseTimeout extends Error {
  constructor() {
    super("timed out");
  }
}

async function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CloseTimeout()), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Handles the first SIGINT/SIGTERM, then exits non-zero. Later signals are
 * ignored while it runs, so a second Ctrl-C or the runner's follow-up SIGTERM
 * does not abandon the cleanup.
 *
 * 1. Stops new opens and new terraform runs, and closes every lease except
 *    `state`, newest first.
 * 2. Leaves `state` to the main flow: terraform got the same Ctrl-C and may
 *    still be saving state and releasing its lock, and closing the state
 *    account under it can orphan resources and leave a stuck lock. The main
 *    flow's `finally` closes it once terraform exits. The handler waits while
 *    `busy()` is true, and `stateGraceMs` after that, then closes it itself.
 *    The signal is not forwarded to terraform: a second interrupt makes it
 *    exit at once without saving state. A SIGTERM that reached only this
 *    process lets terraform finish its run, with `state` still open for it.
 * 3. Gives up at `deadlineMs`, reporting each lease still open with the
 *    command that finishes it.
 */
export function createLeaseSignalHandler(
  io: SignalIo,
): (signal: string) => Promise<void> {
  const busy = io.busy ?? (() => false);
  const stateGraceMs = io.stateGraceMs ?? 60_000;
  const deadlineMs = io.deadlineMs ?? 600_000;
  const pollMs = io.pollMs ?? 1_000;
  let running = false;

  return async (signal) => {
    if (running) return;
    running = true;
    shuttingDown = true;
    try {
      await drain(signal);
    } finally {
      io.exit(EXIT_CODES[signal] ?? 1);
    }
  };

  async function drain(signal: string): Promise<void> {
    // A closed stderr (EPIPE in CI) must not stop the cleanup or the exit.
    const write = (text: string) => {
      try {
        io.write(text);
      } catch {
        // nothing left to report to
      }
    };
    const deadlineAt = Date.now() + deadlineMs;
    const left = () => deadlineAt - Date.now();
    const failed = new Set<string>();

    const closeWhere = async (keep: (l: Lease) => boolean) => {
      const due = [...registry.values()]
        .reverse()
        .filter((e) => keep(e.lease) && !failed.has(e.lease.id));
      for (const { lease, close } of due) {
        if (!registry.has(lease.id)) continue; // the main flow closed it meanwhile
        try {
          await withTimeout(closeOnce(lease.id, close), left());
          write(`azure: closed ${lease.target} lease ${lease.id}\n`);
        } catch (e) {
          failed.add(lease.id);
          write(
            `azure: FAILED to close ${lease.target} lease ${lease.id}: ${e instanceof Error ? e.message : String(e)}. Finish it with: ${closeCommand(lease)}\n`,
          );
        }
      }
    };
    const notState = (l: Lease) => l.target !== "state";
    const stateOpen = () =>
      [...registry.values()].some(
        (e) => !notState(e.lease) && !failed.has(e.lease.id),
      );

    write(
      `azure: received ${signal}; closing ${registry.size} open access lease(s) before exiting\n`,
    );
    await closeWhere(notState);

    let idleSince: number | null = null;
    while (left() > 0 && (opensInProgress > 0 || stateOpen())) {
      // An open that was mid-flight when the signal came rolls itself back; close what it left.
      await closeWhere(notState);
      if (busy() || opensInProgress > 0) {
        idleSince = null;
      } else {
        idleSince ??= Date.now();
        if (Date.now() - idleSince >= stateGraceMs) break;
      }
      await sleep(Math.min(pollMs, left()));
    }

    if (left() > 0) await closeWhere((l) => notState(l) || !busy());

    for (const { lease } of registry.values()) {
      if (failed.has(lease.id)) continue;
      write(
        lease.target === "state" && busy()
          ? `azure: left ${lease.target} lease ${lease.id} open because terraform is still running; the sweep closes it at expiry. Finish it sooner with: ${closeCommand(lease)}\n`
          : `azure: ${lease.target} lease ${lease.id} is still open. Finish it with: ${closeCommand(lease)}\n`,
      );
    }
  }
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
