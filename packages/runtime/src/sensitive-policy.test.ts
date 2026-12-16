import { describe, expect, it } from "vitest";
import { resolveSensitivePolicy } from "./index.js";

/**
 * The `strict` override is the control that five separate doc comments in
 * this codebase discharge their safety argument onto — including the decision
 * to let `sensitivePolicy=off` disable the SSN/EIN guard at all. It had no test.
 *
 * It is a pure decision, so it is tested as one: `buildCoreDeps` around it
 * wires a Postgres pool and a pg-boss queue, and mocking those to reach one
 * ternary would test the mocks.
 */
describe("resolveSensitivePolicy", () => {
  it("forces block under strict mode, overriding a permissive setting", () => {
    // The whole point: a deployment that has declared real client data in scope
    // must not inherit the internal-corpus leniency by omission OR by explicit
    // misconfiguration.
    expect(resolveSensitivePolicy("strict", "warn")).toBe("block");
  });

  it("forces block under strict mode even when sensitive-data scanning was turned off", () => {
    // `off` skips the scan entirely, which disables the SSN/EIN identifying
    // guard too. That is the most dangerous setting to inherit silently.
    expect(resolveSensitivePolicy("strict", "off")).toBe("block");
  });

  it("forces block under strict mode when nothing is configured", () => {
    expect(resolveSensitivePolicy("strict", undefined)).toBe("block");
  });

  it("leaves an explicit policy alone outside strict mode", () => {
    expect(resolveSensitivePolicy("none", "warn")).toBe("warn");
    expect(resolveSensitivePolicy("none", "off")).toBe("off");
    expect(resolveSensitivePolicy("none", "block")).toBe("block");
  });

  it("defaults to block outside strict mode when nothing is configured", () => {
    // Matches the zod default in @rag/core and the generators' own fallback.
    // All three have to agree, or the effective default depends on which
    // construction path a caller happens to take.
    expect(resolveSensitivePolicy("none", undefined)).toBe("block");
    expect(resolveSensitivePolicy(undefined, undefined)).toBe("block");
  });

  // Fail-safe direction. An unrecognised compliance mode must not be treated as
  // strict (that would break every ordinary deployment), but it also must
  // not silently unlock anything — it simply is not the override.
  it("treats an unknown compliance mode as not-strict", () => {
    expect(resolveSensitivePolicy("something-else", "warn")).toBe("warn");
  });
});
