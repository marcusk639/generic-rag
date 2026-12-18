import { describe, expect, it } from "vitest";
import { isIPv4, isPublicUnicastIPv4, publicIp } from "./public-ip.js";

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

  it("rejects a private or reserved answer", async () => {
    for (const bad of ["10.1.2.3", "0.0.0.0", "192.168.1.5", "169.254.1.1"]) {
      await expect(publicIp(fetchReturning(bad))).rejects.toThrow(/non-public/);
    }
  });

  it("accepts only public unicast IPv4", () => {
    for (const bad of [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "100.64.0.1",
      "100.127.255.255",
      "127.0.0.1",
      "169.254.0.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.0.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
    ]) {
      expect(isPublicUnicastIPv4(bad), bad).toBe(false);
    }
    for (const good of [
      "8.8.8.8",
      "100.63.0.1",
      "100.128.0.1",
      "172.15.0.1",
      "172.32.0.1",
      "203.0.113.7",
    ]) {
      expect(isPublicUnicastIPv4(good), good).toBe(true);
    }
  });

  it("validates with isIPv4", () => {
    expect(isIPv4("10.0.0.1")).toBe(true);
    expect(isIPv4("10.0.0")).toBe(false);
    expect(isIPv4("10.0.0.1/32")).toBe(false);
  });
});
