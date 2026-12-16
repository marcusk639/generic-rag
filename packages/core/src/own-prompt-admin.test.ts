import { SignJWT, generateKeyPair, type JWTVerifyGetKey } from "jose";
import { describe, expect, it } from "vitest";
import {
  canManagePromptsFor,
  parsePrincipalsConfig,
  resolvePrincipal,
  type Principal,
} from "./access-control.js";
import { loadConfig } from "./config.js";
import { InternalScopeAuthProvider } from "./internal-scope-auth.js";
import { OidcAuthProvider, resolveOidcPrincipal } from "./oidc-auth.js";

/**
 * A client admin may manage the generation prompt of ITS OWN consumer only.
 * The global `canManagePrompts` capability is unchanged and still reaches
 * every consumer. Both grants come from the verified principal only.
 */

describe("canManagePromptsFor", () => {
  const own = (p: Partial<Principal> = {}): Principal =>
    ({
      kind: "scoped",
      allowedSourceIds: ["s1"],
      consumerId: "acme",
      canManageOwnPrompt: true,
      actor: "acme admin",
      ...p,
    }) as Principal;

  it("allows a client admin on its own consumer", () => {
    expect(canManagePromptsFor(own(), "acme")).toBe(true);
  });

  it("refuses a client admin on another consumer", () => {
    expect(canManagePromptsFor(own(), "lng")).toBe(false);
  });

  it("matches the consumer id exactly (no case folding, no prefix match)", () => {
    expect(canManagePromptsFor(own(), "ACME")).toBe(false);
    expect(canManagePromptsFor(own(), "acme2")).toBe(false);
    expect(canManagePromptsFor(own(), "")).toBe(false);
  });

  it("refuses the flag on a principal with no consumerId", () => {
    expect(canManagePromptsFor(own({ consumerId: undefined }), "acme")).toBe(
      false,
    );
  });

  it("refuses a principal with a consumerId but no grant", () => {
    expect(
      canManagePromptsFor(own({ canManageOwnPrompt: undefined }), "acme"),
    ).toBe(false);
  });

  it("works on an admin principal too", () => {
    const admin = {
      kind: "admin",
      consumerId: "acme",
      canManageOwnPrompt: true,
    } as Principal;
    expect(canManagePromptsFor(admin, "acme")).toBe(true);
    expect(canManagePromptsFor(admin, "lng")).toBe(false);
  });

  it("a global prompt admin still reaches every consumer", () => {
    const global = { kind: "admin", canManagePrompts: true } as Principal;
    expect(canManagePromptsFor(global, "acme")).toBe(true);
    expect(canManagePromptsFor(global, "lng")).toBe(true);
  });

  it("refuses null / undefined", () => {
    expect(canManagePromptsFor(null, "acme")).toBe(false);
    expect(canManagePromptsFor(undefined, "acme")).toBe(false);
  });
});

describe("API_PRINCIPALS canManageOwnPrompt", () => {
  it("parses on a scoped entry with a consumerId (no isAdmin needed)", () => {
    const [p] = parsePrincipalsConfig(
      JSON.stringify([
        {
          token: "t",
          allowedSourceIds: ["s1"],
          consumerId: "acme",
          canManageOwnPrompt: true,
        },
      ]),
    );
    expect(p).toEqual({
      token: "t",
      allowedSourceIds: ["s1"],
      consumerId: "acme",
      canManageOwnPrompt: true,
    });
  });

  it("refuses it without a consumerId (it would grant nothing)", () => {
    expect(() =>
      parsePrincipalsConfig(
        JSON.stringify([
          { token: "t", allowedSourceIds: ["s1"], canManageOwnPrompt: true },
        ]),
      ),
    ).toThrow(/canManageOwnPrompt requires a consumerId/);
  });

  it("refuses a non-boolean value", () => {
    expect(() =>
      parsePrincipalsConfig(
        JSON.stringify([
          {
            token: "t",
            allowedSourceIds: [],
            consumerId: "acme",
            canManageOwnPrompt: "yes",
          },
        ]),
      ),
    ).toThrow(/canManageOwnPrompt must be a boolean/);
  });

  it("resolves onto a scoped principal, keeping its source scope", () => {
    const entries = parsePrincipalsConfig(
      JSON.stringify([
        {
          token: "t",
          allowedSourceIds: ["s1"],
          consumerId: "acme",
          canManageOwnPrompt: true,
          label: "acme admin",
        },
      ]),
    );
    expect(resolvePrincipal("t", [], entries)).toEqual({
      kind: "scoped",
      allowedSourceIds: ["s1"],
      consumerId: "acme",
      canManageOwnPrompt: true,
      actor: "acme admin",
    });
  });

  it("never grants the global capability", () => {
    const entries = parsePrincipalsConfig(
      JSON.stringify([
        {
          token: "t",
          allowedSourceIds: ["s1"],
          consumerId: "acme",
          canManageOwnPrompt: true,
        },
      ]),
    );
    const p = resolvePrincipal("t", [], entries);
    expect(p && "canManagePrompts" in p).toBe(false);
    expect(canManagePromptsFor(p, "lng")).toBe(false);
  });

  it("a hand-built entry without a consumerId resolves without the flag", () => {
    const p = resolvePrincipal(
      "t",
      [],
      [{ token: "t", allowedSourceIds: [], canManageOwnPrompt: true }],
    );
    expect(p).not.toHaveProperty("canManageOwnPrompt");
  });

  it("plain API_TOKENS never carry it", () => {
    expect(resolvePrincipal("plain", ["plain"], [])).not.toHaveProperty(
      "canManageOwnPrompt",
    );
  });
});

describe("OIDC consumerPromptAdminClaims", () => {
  const config = {
    scopeMap: [{ claim: "staff", allowedSourceIds: ["s1"] }],
    adminClaims: ["admins"],
    consumerMap: { "client-acme": "acme" },
    consumerPromptAdminClaims: ["acme-prompt-admins"],
  };

  it("grants it on a mapped scoped principal carrying the claim", () => {
    const p = resolveOidcPrincipal(["staff", "acme-prompt-admins"], config, {
      azp: "client-acme",
      sub: "u1",
    });
    expect(p).toEqual({
      kind: "scoped",
      allowedSourceIds: ["s1"],
      consumerId: "acme",
      actor: "oidc:u1",
      canManageOwnPrompt: true,
    });
  });

  it("grants it on a mapped admin principal carrying the claim", () => {
    const p = resolveOidcPrincipal(["admins", "acme-prompt-admins"], config, {
      azp: "client-acme",
      sub: "u1",
    });
    expect(p).toMatchObject({ kind: "admin", canManageOwnPrompt: true });
    expect(p).not.toHaveProperty("canManagePrompts");
  });

  it("never grants it to an unmapped client (no consumer to own)", () => {
    const p = resolveOidcPrincipal(["staff", "acme-prompt-admins"], config, {
      azp: "client-unknown",
      sub: "u1",
    });
    expect(p).not.toHaveProperty("canManageOwnPrompt");
  });

  it("never grants it without the claim", () => {
    const p = resolveOidcPrincipal(["staff"], config, {
      azp: "client-acme",
      sub: "u1",
    });
    expect(p).not.toHaveProperty("canManageOwnPrompt");
  });
});

describe("OidcAuthProvider carries canManageOwnPrompt", () => {
  it("survives config validation end to end", async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const getKey = (() => Promise.resolve(publicKey)) as JWTVerifyGetKey;
    const provider = new OidcAuthProvider(
      {
        issuer: "https://idp.example.com/",
        audience: "api",
        claim: "groups",
        scopeMap: [{ claim: "staff", allowedSourceIds: ["s1"] }],
        consumerMap: { "client-acme": "acme" },
        consumerPromptAdminClaims: ["acme-prompt-admins"],
      },
      getKey,
    );
    const jwt = await new SignJWT({
      groups: ["staff", "acme-prompt-admins"],
      azp: "client-acme",
    })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuedAt()
      .setIssuer("https://idp.example.com/")
      .setAudience("api")
      .setSubject("u1")
      .setExpirationTime("5m")
      .sign(privateKey);
    const p = await provider.authenticate(jwt);
    expect(p).toMatchObject({ consumerId: "acme", canManageOwnPrompt: true });
    expect(canManagePromptsFor(p, "acme")).toBe(true);
    expect(canManagePromptsFor(p, "lng")).toBe(false);
  });
});

describe("scope tokens (web BFF / Teams bot)", () => {
  it("never carry canManageOwnPrompt, even when a claim asks for it", async () => {
    const secret = "w".repeat(64);
    const provider = new InternalScopeAuthProvider([
      { consumerId: "web", secret },
    ]);
    const forged = await new SignJWT({
      allowedSourceIds: ["s1"],
      canManageOwnPrompt: true,
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("u1")
      .setIssuedAt()
      .setExpirationTime("60s")
      .sign(new TextEncoder().encode(secret));
    const p = await provider.authenticate(forged);
    expect(p?.consumerId).toBe("web");
    expect(p).not.toHaveProperty("canManageOwnPrompt");
    expect(canManagePromptsFor(p, "web")).toBe(false);
  });
});

describe("loadConfig OIDC_CONSUMER_PROMPT_ADMIN_CLAIMS", () => {
  const BASE = {
    DATABASE_URL: "postgres://u:p@localhost:5432/db",
    EMBEDDING_PROVIDER: "gemini",
    API_TOKENS: "tok1",
  } as NodeJS.ProcessEnv;
  const OIDC = {
    OIDC_ISSUER: "https://idp.example.com/",
    OIDC_AUDIENCE: "api",
  } as NodeJS.ProcessEnv;

  it("parses a CSV or JSON list into consumerPromptAdminClaims", () => {
    for (const raw of ["g1, g2", '["g1","g2"]']) {
      const cfg = loadConfig({
        ...BASE,
        ...OIDC,
        OIDC_CONSUMER_MAP: '{"client-acme":"acme"}',
        OIDC_CONSUMER_PROMPT_ADMIN_CLAIMS: raw,
      });
      expect(cfg.auth.oidc?.consumerPromptAdminClaims).toEqual(["g1", "g2"]);
    }
  });

  it("refuses it without OIDC configured", () => {
    expect(() =>
      loadConfig({ ...BASE, OIDC_CONSUMER_PROMPT_ADMIN_CLAIMS: "g1" }),
    ).toThrow(/OIDC_CONSUMER_PROMPT_ADMIN_CLAIMS is set but OIDC/);
  });

  it("refuses it without OIDC_CONSUMER_MAP (it would grant nothing)", () => {
    expect(() =>
      loadConfig({ ...BASE, ...OIDC, OIDC_CONSUMER_PROMPT_ADMIN_CLAIMS: "g1" }),
    ).toThrow(/OIDC_CONSUMER_PROMPT_ADMIN_CLAIMS requires OIDC_CONSUMER_MAP/);
  });

  it("carries canManageOwnPrompt through API_PRINCIPALS", () => {
    const cfg = loadConfig({
      ...BASE,
      API_PRINCIPALS: JSON.stringify([
        {
          token: "t",
          allowedSourceIds: ["s1"],
          consumerId: "acme",
          canManageOwnPrompt: true,
        },
      ]),
    });
    expect(cfg.api.principals[0]).toMatchObject({
      consumerId: "acme",
      canManageOwnPrompt: true,
    });
  });
});
