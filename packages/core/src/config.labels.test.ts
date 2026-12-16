import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const BASE_ENV = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  EMBEDDING_PROVIDER: "gemini",
  API_TOKENS: "tok1",
} as NodeJS.ProcessEnv;

describe("loadConfig — LABELS_NEVER_ALLOW", () => {
  it("defaults to no ceiling", () => {
    expect(loadConfig({ ...BASE_ENV }).labels).toEqual({ neverAllow: [] });
  });

  it("parses a comma-separated, case-insensitive list", () => {
    expect(
      loadConfig({ ...BASE_ENV, LABELS_NEVER_ALLOW: "Secret, Restricted" })
        .labels,
    ).toEqual({ neverAllow: ["secret", "restricted"] });
  });

  it("fails boot on an impossible label name", () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, LABELS_NEVER_ALLOW: "x".repeat(300) }),
    ).toThrow(/LABELS_NEVER_ALLOW/);
  });
});
