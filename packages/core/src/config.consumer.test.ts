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

const S1 = "a".repeat(64);
const S2 = "b".repeat(64);

describe("loadConfig — per-signer INTERNAL_SCOPE_JWT_SECRETS", () => {
  it("parses { consumerId, secret } objects, mixed with legacy strings", () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      INTERNAL_SCOPE_JWT_SECRETS: JSON.stringify([
        { consumerId: "web", secret: S1 },
        S2,
      ]),
    });
    expect(cfg.auth.internalScopeSecrets).toEqual([
      { consumerId: "web", secret: S1 },
      S2,
    ]);
  });

  it("an object without consumerId is a plain signer", () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      INTERNAL_SCOPE_JWT_SECRETS: JSON.stringify([{ secret: S1 }]),
    });
    expect(cfg.auth.internalScopeSecrets).toEqual([{ secret: S1 }]);
  });

  it("the legacy single-secret and comma forms still parse unchanged", () => {
    expect(
      loadConfig({ ...BASE_ENV, INTERNAL_SCOPE_JWT_SECRETS: S1 }).auth
        .internalScopeSecrets,
    ).toEqual([S1]);
    expect(
      loadConfig({ ...BASE_ENV, INTERNAL_SCOPE_JWT_SECRETS: `${S1},${S2}` })
        .auth.internalScopeSecrets,
    ).toEqual([S1, S2]);
  });

  it("refuses an invalid signer consumerId at startup", () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        INTERNAL_SCOPE_JWT_SECRETS: JSON.stringify([
          { consumerId: "scope:web", secret: S1 },
        ]),
      }),
    ).toThrow(/INTERNAL_SCOPE_JWT_SECRETS\[0\]\.consumerId/);
  });

  it("refuses a short secret in object form", () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        INTERNAL_SCOPE_JWT_SECRETS: JSON.stringify([
          { consumerId: "web", secret: "short" },
        ]),
      }),
    ).toThrow(/64/);
  });

  it("refuses an object without a string secret, or with unknown keys", () => {
    for (const entry of [{ consumerId: "web" }, { secret: S1, cid: "web" }]) {
      expect(() =>
        loadConfig({
          ...BASE_ENV,
          INTERNAL_SCOPE_JWT_SECRETS: JSON.stringify([entry]),
        }),
      ).toThrow(/INTERNAL_SCOPE_JWT_SECRETS\[0\]/);
    }
  });

  it("refuses two signers bound to different consumers sharing one secret", () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        INTERNAL_SCOPE_JWT_SECRETS: JSON.stringify([
          { consumerId: "web", secret: S1 },
          { consumerId: "teams-bot", secret: S1 },
        ]),
      }),
    ).toThrow(/duplicate/);
  });
});

describe("loadConfig — OIDC_CONSUMER_MAP and OIDC_PROMPT_ADMIN_CLAIMS", () => {
  it("parses the consumer map and prompt-admin claims onto the OIDC config", () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      ...OIDC_ENV,
      OIDC_CONSUMER_MAP: JSON.stringify({ "client-a": "web" }),
      OIDC_PROMPT_ADMIN_CLAIMS: "g-prompts, g-other",
    });
    expect(cfg.auth.oidc?.consumerMap).toEqual({ "client-a": "web" });
    expect(cfg.auth.oidc?.promptAdminClaims).toEqual(["g-prompts", "g-other"]);
  });

  it("accepts the JSON-array form for prompt-admin claims", () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      ...OIDC_ENV,
      OIDC_PROMPT_ADMIN_CLAIMS: JSON.stringify(["g,with-comma"]),
    });
    expect(cfg.auth.oidc?.promptAdminClaims).toEqual(["g,with-comma"]);
  });

  it("leaves both unset when absent", () => {
    const cfg = loadConfig({ ...BASE_ENV, ...OIDC_ENV });
    expect(cfg.auth.oidc?.consumerMap).toBeUndefined();
    expect(cfg.auth.oidc?.promptAdminClaims).toBeUndefined();
  });

  it.each([
    ["not json", /OIDC_CONSUMER_MAP is not valid JSON/],
    ["[]", /JSON object/],
    [JSON.stringify({ "client-a": 5 }), /OIDC_CONSUMER_MAP\["client-a"\]/],
    [
      JSON.stringify({ "client-a": "oidc:web" }),
      /OIDC_CONSUMER_MAP\["client-a"\]/,
    ],
  ])("refuses a malformed consumer map %j", (raw, error) => {
    expect(() =>
      loadConfig({ ...BASE_ENV, ...OIDC_ENV, OIDC_CONSUMER_MAP: raw }),
    ).toThrow(error);
  });

  it("refuses consumer settings when OIDC is not configured", () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        OIDC_CONSUMER_MAP: JSON.stringify({ a: "web" }),
      }),
    ).toThrow(/OIDC_CONSUMER_MAP.*OIDC_ISSUER/);
    expect(() =>
      loadConfig({ ...BASE_ENV, OIDC_PROMPT_ADMIN_CLAIMS: "g" }),
    ).toThrow(/OIDC_PROMPT_ADMIN_CLAIMS.*OIDC_ISSUER/);
  });
});

describe("loadConfig — API_PRINCIPALS identity fields survive the schema", () => {
  it("keeps consumerId, canManagePrompts and label", () => {
    const cfg = loadConfig({
      ...BASE_ENV,
      API_PRINCIPALS: JSON.stringify([
        {
          token: "p",
          allowedSourceIds: [],
          isAdmin: true,
          canManagePrompts: true,
          consumerId: "ops",
          label: "ops admin",
        },
      ]),
    });
    expect(cfg.api.principals[0]).toEqual({
      token: "p",
      allowedSourceIds: [],
      isAdmin: true,
      canManagePrompts: true,
      consumerId: "ops",
      label: "ops admin",
    });
  });
});
