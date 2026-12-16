import { ConnectorTransientError } from "@rag/core";
import { describe, expect, it } from "vitest";

import { getRetryAfterSeconds, mapApiError } from "./errors.js";

describe("getRetryAfterSeconds", () => {
  it("reads a plain-object header map (gaxios 6)", () => {
    expect(
      getRetryAfterSeconds({ response: { headers: { "retry-after": "7" } } }),
    ).toBe(7);
  });

  it("reads a fetch Headers instance (gaxios 7+)", () => {
    const headers = new Headers({ "Retry-After": "12" });
    expect(getRetryAfterSeconds({ response: { headers } })).toBe(12);
  });

  it("returns undefined when no header is present", () => {
    expect(
      getRetryAfterSeconds({ response: { headers: new Headers() } }),
    ).toBeUndefined();
  });
});

describe("mapApiError", () => {
  it("keeps the retry-after hint when headers are a Headers instance", () => {
    const err = {
      status: 429,
      response: { status: 429, headers: new Headers({ "retry-after": "30" }) },
    };
    expect(() => mapApiError(err, "gdrive list")).toThrow(
      new ConnectorTransientError(
        "gdrive list: transient HTTP 429 (retry-after 30s)",
        err,
      ),
    );
  });
});
