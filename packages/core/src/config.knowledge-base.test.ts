import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const BASE_ENV = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  EMBEDDING_PROVIDER: "gemini",
  API_TOKENS: "tok1",
} as NodeJS.ProcessEnv;

const OIDC_ENV = {
  OIDC_ISSUER: "https://idp.example.com/",
  OIDC_AUDIENCE: "api",
} as NodeJS.ProcessEnv;

const PRINCIPALS = JSON.stringify([
  { token: "t-hr", allowedSourceIds: [], consumerId: "hr-agent" },
  { token: "t-pay", allowedSourceIds: [], consumerId: "payroll-agent" },
]);

describe("loadConfig — CONSUMER_KNOWLEDGE_BASES", () => {
  it("refuses a key that names no configured consumer", () => {
    // A knowledge base only narrows: a mistyped key would leave the real
    // consumer unnarrowed with no signal.
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        API_PRINCIPALS: PRINCIPALS,
        CONSUMER_KNOWLEDGE_BASES: JSON.stringify({ "hr-agnet": ["a"] }),
      }),
    ).toThrow(/"hr-agnet" names no configured consumer/);
  });

  it("accepts consumers from OIDC_CONSUMER_MAP and per-signer scope secrets", () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      ...OIDC_ENV,
      AUTH_PROVIDER: "composite",
      OIDC_CONSUMER_MAP: JSON.stringify({ "client-1": "oidc-agent" }),
      INTERNAL_SCOPE_JWT_SECRETS: JSON.stringify([
        { secret: "a".repeat(64), consumerId: "web-app" },
      ]),
      CONSUMER_KNOWLEDGE_BASES: JSON.stringify({
        "oidc-agent": ["a"],
        "web-app": ["b"],
      }),
    });
    expect(Object.keys(cfg.auth.knowledgeBases).sort()).toEqual([
      "oidc-agent",
      "web-app",
    ]);
  });

  it("defaults to no knowledge bases", () => {
    expect(loadConfig(BASE_ENV).auth.knowledgeBases).toEqual({});
  });

  it("maps each consumer to its sources, deduplicated in order", () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      API_PRINCIPALS: PRINCIPALS,
      CONSUMER_KNOWLEDGE_BASES: JSON.stringify({
        "hr-agent": ["sp-hr", "drive-hr", "sp-hr"],
        "payroll-agent": [],
      }),
    });
    expect(cfg.auth.knowledgeBases).toEqual({
      "hr-agent": ["sp-hr", "drive-hr"],
      "payroll-agent": [],
    });
  });

  it.each([
    ["not JSON", "{", /not valid JSON/],
    ["an array", "[]", /JSON object/],
    ["a bad consumer id", '{"oidc:x":["a"]}', /consumerId must match/],
    ["a non-array value", '{"hr":"a"}', /array of source ids/],
    ["an empty source id", '{"hr":[""]}', /array of source ids/],
  ])("refuses %s", (_label, raw, message) => {
    expect(() =>
      loadConfig({ ...BASE_ENV, CONSUMER_KNOWLEDGE_BASES: raw }),
    ).toThrow(message);
  });
});

describe("loadConfig — OIDC_USER_GRANTS", () => {
  it("is off by default", () => {
    expect(loadConfig({ ...BASE_ENV, ...OIDC_ENV }).auth.userGrants).toBe(
      false,
    );
  });

  it("turns on with an OIDC provider", () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      ...OIDC_ENV,
      OIDC_USER_GRANTS: "true",
    });
    expect(cfg.auth.userGrants).toBe(true);
  });

  it("refuses to turn on without OIDC, where no caller could use it", () => {
    expect(() => loadConfig({ ...BASE_ENV, OIDC_USER_GRANTS: "true" })).toThrow(
      /OIDC_USER_GRANTS requires OIDC/,
    );
  });
});
