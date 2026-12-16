import { describe, expect, it, vi } from "vitest";
import { createRetryPolicy } from "./retry.js";

function res(status: number, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 ? null : `body ${status}`, {
    status,
    headers,
  });
}

function harness(opts: Parameters<typeof createRetryPolicy>[0] = {}) {
  const sleeps: number[] = [];
  const policy = createRetryPolicy({
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 1,
    now: () => Date.parse("2026-11-10T00:00:00Z"),
    ...opts,
  });
  return { policy, sleeps };
}

function sequence(...responses: Response[]) {
  const fn = vi.fn(async () => {
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    return next;
  });
  return fn;
}

describe("createRetryPolicy", () => {
  it("waits the Retry-After seconds on a 429, then returns the success", async () => {
    const { policy, sleeps } = harness();
    const send = sequence(res(429, { "retry-after": "2" }), res(200));
    const out = await policy.send(send);
    expect(out.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([2000]);
  });

  it("honours an HTTP-date Retry-After", async () => {
    const { policy, sleeps } = harness();
    const send = sequence(
      res(503, { "retry-after": "Tue, 10 Nov 2026 00:00:07 GMT" }),
      res(200),
    );
    await policy.send(send);
    expect(sleeps).toEqual([7000]);
  });

  it.each(["1.5", "-5", "soon"])(
    "falls back to computed backoff for a malformed Retry-After (%s)",
    async (value) => {
      const { policy, sleeps } = harness();
      await policy.send(sequence(res(429, { "retry-after": value }), res(200)));
      expect(sleeps).toEqual([1000]);
    },
  );

  it("backs off exponentially when there is no Retry-After (429, 503, 504)", async () => {
    const { policy, sleeps } = harness();
    const send = sequence(res(503), res(504), res(429), res(200));
    const out = await policy.send(send);
    expect(out.status).toBe(200);
    expect(sleeps).toEqual([1000, 2000, 4000]);
  });

  it("jitters computed backoff between half and full delay", async () => {
    const { policy, sleeps } = harness({ random: () => 0 });
    await policy.send(sequence(res(503), res(200)));
    expect(sleeps).toEqual([500]);
  });

  it("caps computed backoff at maxDelayMs", async () => {
    const { policy, sleeps } = harness({ baseDelayMs: 20_000 });
    await policy.send(sequence(res(503), res(503), res(200)));
    expect(sleeps).toEqual([20_000, 30_000]);
  });

  it("stops after maxAttempts and returns the last throttled response", async () => {
    const { policy, sleeps } = harness();
    const send = sequence(res(429), res(429), res(429), res(429), res(200));
    const out = await policy.send(send);
    expect(out.status).toBe(429);
    expect(send).toHaveBeenCalledTimes(4);
    expect(sleeps).toHaveLength(3);
  });

  it.each([200, 400, 401, 403, 404, 500, 502])(
    "does not retry a %d",
    async (status) => {
      const { policy, sleeps } = harness();
      const send = sequence(res(status), res(200));
      const out = await policy.send(send);
      expect(out.status).toBe(status);
      expect(send).toHaveBeenCalledTimes(1);
      expect(sleeps).toEqual([]);
    },
  );

  it("does not retry a thrown fetch error", async () => {
    const { policy } = harness();
    const boom = new TypeError("fetch failed");
    const send = vi.fn(async () => {
      throw boom;
    });
    await expect(policy.send(send)).rejects.toBe(boom);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("honours a Retry-After longer than maxDelayMs when it fits the budget", async () => {
    const { policy, sleeps } = harness();
    await policy.send(sequence(res(429, { "retry-after": "120" }), res(200)));
    expect(sleeps).toEqual([120_000]);
  });

  it("returns at once when a Retry-After exceeds the remaining budget", async () => {
    const { policy, sleeps } = harness({ maxTotalWaitMs: 60_000 });
    const send = sequence(res(429, { "retry-after": "61" }), res(200));
    const out = await policy.send(send);
    expect(out.status).toBe(429);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("shares one wait budget across calls on the same policy", async () => {
    const { policy, sleeps } = harness({ maxTotalWaitMs: 5_000 });
    await policy.send(sequence(res(429, { "retry-after": "4" }), res(200)));
    const second = await policy.send(
      sequence(res(429, { "retry-after": "2" }), res(200)),
    );
    expect(second.status).toBe(429);
    expect(sleeps).toEqual([4000]);
  });

  it("cancels the body of a response it retries, without throwing if cancel rejects", async () => {
    const { policy } = harness();
    const throttled = res(429, { "retry-after": "1" });
    const cancel = vi
      .spyOn(throttled.body!, "cancel")
      .mockRejectedValue(new Error("locked"));
    await policy.send(sequence(throttled, res(200)));
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("leaves the returned response's body readable", async () => {
    const { policy } = harness({ maxAttempts: 1 });
    const out = await policy.send(sequence(res(429)));
    expect(await out.text()).toBe("body 429");
  });
});
