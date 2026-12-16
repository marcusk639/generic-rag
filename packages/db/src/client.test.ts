import { describe, expect, it } from "vitest";
import { pgSslOption } from "./client.js";

describe("pgSslOption", () => {
  it.each([undefined, "", "disable"])(
    "maps %j to no explicit TLS (a URL sslmode still applies)",
    (mode) => {
      expect(pgSslOption(mode)).toBeUndefined();
    },
  );

  it("maps require to TLS with certificate verification", () => {
    expect(pgSslOption("require")).toEqual({ rejectUnauthorized: true });
  });

  it("maps no-verify to TLS without certificate verification", () => {
    expect(pgSslOption("no-verify")).toEqual({ rejectUnauthorized: false });
  });

  // An unknown value used to fall through to "no TLS" silently, so a typo in
  // DATABASE_SSL disabled encryption without any error.
  it.each(["requre", "REQUIRE", "verify-full", "true"])(
    "throws on an invalid value %j instead of silently disabling TLS",
    (mode) => {
      expect(() => pgSslOption(mode)).toThrow(/DATABASE_SSL/);
      expect(() => pgSslOption(mode)).toThrow(/disable, require, no-verify/);
      // The hint for a server with a self-signed certificate.
      expect(() => pgSslOption(mode)).toThrow(/self-signed/);
    },
  );
});
