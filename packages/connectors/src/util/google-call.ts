import { mapApiError } from "./errors.js";

/**
 * The one error boundary for googleapis calls in the Drive and Gmail
 * connectors: run `fn` and map any failure to a typed connector error, with
 * `context` naming the call.
 *
 * Deliberately no retry. googleapis retries on its own (gaxios, 3 attempts),
 * so another layer here would multiply attempts.
 */
export async function googleCall<T>(
  context: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    mapApiError(err, context);
  }
}
