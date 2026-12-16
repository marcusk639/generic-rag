import { describe, expect, it } from "vitest";
import {
  CONSUMER_ID_PATTERN,
  consumerIdSchema,
  normalizeConsumerId,
  parseConfiguredConsumerId,
} from "./consumer-id.js";

describe("consumerId format", () => {
  it.each(["web", "teams-bot", "a", "Acme.Support_2", "0abc", "x".repeat(128)])(
    "accepts %s",
    (id) => {
      expect(CONSUMER_ID_PATTERN.test(id)).toBe(true);
      expect(normalizeConsumerId(id)).toBe(id);
      expect(consumerIdSchema.safeParse(id).success).toBe(true);
    },
  );

  it.each([
    "",
    "-leading-dash",
    ".leading-dot",
    "has space",
    "x".repeat(129),
    "a/b",
    "café",
    "a\nb",
    // The reserved derived-id prefixes contain ':' which the format excludes,
    // so a configured value can never collide with a derived one.
    "oidc:web",
    "scope:web",
  ])("rejects %j", (id) => {
    expect(CONSUMER_ID_PATTERN.test(id)).toBe(false);
    expect(normalizeConsumerId(id)).toBeUndefined();
    expect(consumerIdSchema.safeParse(id).success).toBe(false);
  });

  it("normalizeConsumerId never throws on a non-string", () => {
    for (const v of [undefined, null, 42, {}, [], true]) {
      expect(normalizeConsumerId(v)).toBeUndefined();
    }
  });
});

describe("parseConfiguredConsumerId", () => {
  it("returns undefined when absent", () => {
    expect(parseConfiguredConsumerId(undefined, "X")).toBeUndefined();
  });

  it("returns a valid id", () => {
    expect(parseConfiguredConsumerId("web", "X")).toBe("web");
  });

  it("fails loud at startup on an invalid configured value, naming the field", () => {
    expect(() =>
      parseConfiguredConsumerId("oidc:web", "API_PRINCIPALS[0]"),
    ).toThrow(/API_PRINCIPALS\[0\]\.consumerId/);
    expect(() => parseConfiguredConsumerId(7, "F")).toThrow(/consumerId/);
  });
});
