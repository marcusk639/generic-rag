import { execFile } from "node:child_process";

/** Runs `az <args>` and resolves with stdout; rejects with `AzError` on a non-zero exit. */
export type Az = (args: readonly string[]) => Promise<string>;

export class AzError extends Error {
  readonly args: readonly string[];
  readonly stderr: string;

  constructor(args: readonly string[], stderr: string) {
    // Only the command words go in the message; later arguments may be values.
    const words = args.filter((a) => !a.startsWith("-")).slice(0, 3);
    super(`az ${words.join(" ")} failed: ${stderr.trim()}`);
    this.name = "AzError";
    this.args = args;
    this.stderr = stderr;
  }
}

/** The real runner: `execFile("az", args)` with no shell, so arguments are never interpreted. */
export function createAz(): Az {
  return (args) =>
    new Promise((resolve, reject) => {
      execFile(
        "az",
        [...args],
        { maxBuffer: 32 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            reject(new AzError(args, stderr || error.message));
            return;
          }
          resolve(stdout);
        },
      );
    });
}
