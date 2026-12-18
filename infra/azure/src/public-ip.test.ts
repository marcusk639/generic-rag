import { describe, expect, it } from "vitest";
import { isIPv4, publicIp } from "./public-ip.js";

const fetchReturning = (body: string, ok = true): typeof fetch =>
  (async () => new Response(body, { status: ok ? 200 : 500 })) as typeof fetch;

describe("publicIp", () => {
  it("returns the trimmed IPv4 answer", async () => {
    await expect(publicIp(fetchReturning("198.51.100.4\n"))).resolves.toBe(
      "198.51.100.4",
    );
  });

  it("rejects a non-IPv4 answer", async () => {
    await expect(publicIp(fetchReturning("2001:db8::1"))).rejects.toThrow(
      /IPv4/,
    );
    await expect(publicIp(fetchReturning("<html>oops</html>"))).rejects.toThrow(
      /IPv4/,
    );
    await expect(publicIp(fetchReturning("999.1.1.1"))).rejects.toThrow(/IPv4/);
  });

  it("rejects an HTTP error", async () => {
    await expect(publicIp(fetchReturning("1.2.3.4", false))).rejects.toThrow(
      /500/,
    );
  });

  it("validates with isIPv4", () => {
    expect(isIPv4("10.0.0.1")).toBe(true);
    expect(isIPv4("10.0.0")).toBe(false);
    expect(isIPv4("10.0.0.1/32")).toBe(false);
  });
});
