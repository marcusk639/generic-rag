/**
 * Bounded retry for connectors that call `fetch` directly (the Graph client and
 * eCFR). googleapis retries on its own, so the Google connectors never use this.
 *
 * Only throttling and "temporarily unavailable" responses are retried: 429,
 * 503 and 504, the same set the Graph SDK's RetryHandler uses. A thrown fetch
 * error, an auth failure or any other status is returned to the caller on the
 * first attempt, and the caller's existing error mapping takes over.
 *
 * Every wait is bounded twice. Per call: `maxAttempts`, and computed backoff is
 * capped at `maxDelayMs`. Per policy: `maxTotalWaitMs`. One policy lives on one
 * connector instance, and the worker builds a connector per sync job, so this
 * is a per-job budget that keeps a throttled tenant from eating the job's
 * 30-minute pg-boss expiry. A server `Retry-After` is honoured in full or not
 * at all: retrying earlier than asked only prolongs the throttling, so a wait
 * that does not fit the remaining budget returns the response instead, and the
 * job fails to pg-boss's own retry.
 */
const RETRYABLE_STATUSES = new Set([429, 503, 504]);

export interface RetryPolicyOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxTotalWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface RetryPolicy {
  /** Issue `request`, retrying throttled responses; returns the final response. */
  send(request: () => Promise<Response>): Promise<Response>;
}

export function createRetryPolicy(opts: RetryPolicyOptions = {}): RetryPolicy {
  const maxAttempts = opts.maxAttempts ?? 4;
  const baseDelayMs = opts.baseDelayMs ?? 1000;
  const maxDelayMs = opts.maxDelayMs ?? 30_000;
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = opts.random ?? Math.random;
  const now = opts.now ?? Date.now;
  let remainingWaitMs = opts.maxTotalWaitMs ?? 300_000;

  const delayFor = (res: Response, attempt: number): number => {
    const fromServer = parseRetryAfterMs(res.headers.get("retry-after"), now());
    if (fromServer !== undefined) return fromServer;
    const capped = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
    return Math.round(capped * (0.5 + 0.5 * random()));
  };

  return {
    async send(request) {
      for (let attempt = 1; ; attempt++) {
        const res = await request();
        if (!RETRYABLE_STATUSES.has(res.status) || attempt >= maxAttempts) {
          return res;
        }
        const delayMs = delayFor(res, attempt);
        if (delayMs > remainingWaitMs) return res;
        remainingWaitMs -= delayMs;
        await res.body?.cancel().catch(() => {});
        await sleep(delayMs);
      }
    },
  };
}

/** `Retry-After` as milliseconds: delta-seconds or an HTTP-date. */
function parseRetryAfterMs(
  value: string | null,
  nowMs: number,
): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  // An HTTP-date always names a weekday or month; V8's lenient Date.parse
  // would otherwise read junk like "1.5" as a past date and retry at once.
  if (!/[a-z]/i.test(trimmed)) return undefined;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - nowMs);
}
