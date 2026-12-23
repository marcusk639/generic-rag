import { describe, expect, it } from "vitest";
import { AzError } from "./az.js";
import { redact } from "./redact.js";
import { TfError } from "./tf.js";

const PW = "Aa1-s3cr3t-value-xyz";

describe("redact", () => {
  it("scrubs message, stderr and stack of a TfError", () => {
    const e = new TfError(["apply"], `Error: bad value "${PW}"`);
    const out = redact(e, new Set([PW])) as TfError;
    expect(out).toBe(e);
    expect(out.message).not.toContain(PW);
    expect(out.message).toContain("***");
    expect(out.stderr).not.toContain(PW);
    expect(out.stderr).toContain("***");
    expect(out.stack ?? "").not.toContain(PW);
  });

  it("scrubs message, stderr, args and stack of an AzError", () => {
    const e = new AzError(
      ["keyvault", "secret", "set", "--value", PW],
      `rejected ${PW}`,
    );
    const out = redact(e, new Set([PW])) as AzError;
    expect(out.message).not.toContain(PW);
    expect(out.stderr).not.toContain(PW);
    expect(out.args).not.toContain(PW);
    expect(out.args).toContain("***");
    expect(out.stack ?? "").not.toContain(PW);
  });

  it("ignores values shorter than 8 characters and non-errors", () => {
    const e = new Error("short abc");
    expect((redact(e, new Set(["abc"])) as Error).message).toBe("short abc");
    expect(redact("plain", new Set([PW]))).toBe("plain");
  });
});
