import { AzError, type Az } from "../src/az.js";

type Answer =
  string | Error | ((args: readonly string[]) => string | Promise<string>);

export interface FakeAz {
  az: Az;
  /** Every call, in order. */
  calls: string[][];
  /** Answer calls whose arguments start with `prefix`; the longest prefix wins, then the latest. */
  on: (prefix: readonly string[], answer: Answer) => void;
  /** Calls whose arguments start with `prefix`. */
  callsTo: (...prefix: string[]) => string[][];
  /** Calls as space-joined strings, for compact assertions. */
  lines: () => string[];
}

/** Records every call and answers by argument prefix; unmatched calls answer "". */
export function fakeAz(): FakeAz {
  const calls: string[][] = [];
  const handlers: { prefix: readonly string[]; answer: Answer }[] = [];

  const az: Az = async (args) => {
    calls.push([...args]);
    let best: { prefix: readonly string[]; answer: Answer } | undefined;
    for (const h of handlers) {
      const matches = h.prefix.every((word, i) => args[i] === word);
      if (matches && (!best || h.prefix.length >= best.prefix.length)) best = h;
    }
    if (!best) return "";
    const { answer } = best;
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? answer(args) : answer;
  };

  return {
    az,
    calls,
    on: (prefix, answer) => {
      handlers.push({ prefix, answer });
    },
    callsTo: (...prefix) =>
      calls.filter((c) => prefix.every((word, i) => c[i] === word)),
    lines: () => calls.map((c) => c.join(" ")),
  };
}

export function azFailure(args: readonly string[], stderr: string): AzError {
  return new AzError(args, stderr);
}
