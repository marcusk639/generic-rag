import { describe, expect, it, vi } from "vitest";
import { ConnectorAuthError, ConnectorTransientError } from "@rag/core";
import { googleCall } from "./google-call.js";

const failWith = (status: number) =>
  Object.assign(new Error(`status ${status}`), { status });

describe("googleCall", () => {
  it("returns the call's value", async () => {
    await expect(googleCall("gmail x", async () => 42)).resolves.toBe(42);
  });

  it("maps a 429 to ConnectorTransientError with the context", async () => {
    const err = await googleCall("gmail history.list", async () => {
      throw failWith(429);
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorTransientError);
    expect((err as Error).message).toContain("gmail history.list");
  });

  it("maps a 401 to ConnectorAuthError", async () => {
    await expect(
      googleCall("gdrive validate", async () => {
        throw failWith(401);
      }),
    ).rejects.toBeInstanceOf(ConnectorAuthError);
  });

  it("rethrows a 404 unchanged", async () => {
    const notFound = failWith(404);
    await expect(
      googleCall("gdrive fetch f1", async () => {
        throw notFound;
      }),
    ).rejects.toBe(notFound);
  });

  // googleapis already retries; a second layer here would multiply attempts.
  it("calls fn exactly once, even on a transient failure", async () => {
    const fn = vi.fn(async () => {
      throw failWith(503);
    });
    await expect(googleCall("gmail x", fn)).rejects.toBeInstanceOf(
      ConnectorTransientError,
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
