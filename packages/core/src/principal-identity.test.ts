import { SignJWT, generateKeyPair, type JWTVerifyGetKey } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  canManagePrompts,
  parsePrincipalsConfig,
  resolvePrincipal,
  tokenFingerprint,
} from "./access-control.js";
import { StaticTokenAuthProvider } from "./auth.js";
import {
  InternalScopeAuthProvider,
  signInternalScopeToken,
} from "./internal-scope-auth.js";
import {
  OidcAuthProvider,
  resolveOidcPrincipal,
  type OidcConfig,
} from "./oidc-auth.js";

/**
 * `consumerId` selects a per-consumer generation prompt, and `canManagePrompts`
 * gates who may write one. Both must come from the VERIFIED principal only.
 * These tests pin every derivation path and the fail-closed edges.
 */

describe("API_PRINCIPALS identity fields", () => {
  const raw = JSON.stringify([
    {
      token: "tok-admin-prompts",
      allowedSourceIds: [],
      isAdmin: true,
      canManagePrompts: true,
      consumerId: "ops-console",
      label: "ops admin",
    },
    {
      token: "tok-admin-plain",
      allowedSourceIds: [],
      isAdmin: true,
      consumerId: "batch",
    },
    { token: "tok-scoped", allowedSourceIds: ["s1"], consumerId: "web" },
  ]);

  it("parses consumerId, canManagePrompts and label", () => {
    const parsed = parsePrincipalsConfig(raw);
    expect(parsed[0]).toEqual({
      token: "tok-admin-prompts",
      allowedSourceIds: [],
      isAdmin: true,
      canManagePrompts: true,
      consumerId: "ops-console",
      label: "ops admin",
    });
    expect(parsed[2]).toEqual({
      token: "tok-scoped",
      allowedSourceIds: ["s1"],
      consumerId: "web",
    });
  });

  it("refuses canManagePrompts without isAdmin (only admins may write prompts)", () => {
    expect(() =>
      parsePrincipalsConfig(
        JSON.stringify([
          { token: "t", allowedSourceIds: ["s"], canManagePrompts: true },
        ]),
      ),
    ).toThrow(/canManagePrompts requires isAdmin/);
  });

  it("refuses a non-boolean canManagePrompts", () => {
    expect(() =>
      parsePrincipalsConfig(
        JSON.stringify([
          {
            token: "t",
            allowedSourceIds: [],
            isAdmin: true,
            canManagePrompts: "yes",
          },
        ]),
      ),
    ).toThrow(/canManagePrompts must be a boolean/);
  });

  it.each(["oidc:web", "scope:web", "", "has space", 12])(
    "refuses an invalid configured consumerId %j at startup",
    (consumerId) => {
      expect(() =>
        parsePrincipalsConfig(
          JSON.stringify([{ token: "t", allowedSourceIds: [], consumerId }]),
        ),
      ).toThrow(/API_PRINCIPALS\[0\]\.consumerId/);
    },
  );

  it("refuses a label with control characters or over 128 chars", () => {
    for (const label of ["a\nb", "x".repeat(129), ""]) {
      expect(() =>
        parsePrincipalsConfig(
          JSON.stringify([{ token: "t", allowedSourceIds: [], label }]),
        ),
      ).toThrow(/label/);
    }
  });

  it("resolves an admin entry with the capability, consumerId and label as actor", () => {
    const principals = parsePrincipalsConfig(raw);
    expect(resolvePrincipal("tok-admin-prompts", [], principals)).toEqual({
      kind: "admin",
      consumerId: "ops-console",
      canManagePrompts: true,
      actor: "ops admin",
    });
  });

  it("an isAdmin entry WITHOUT canManagePrompts cannot manage prompts", () => {
    const principals = parsePrincipalsConfig(raw);
    const p = resolvePrincipal("tok-admin-plain", [], principals);
    expect(p).toMatchObject({ kind: "admin", consumerId: "batch" });
    expect(canManagePrompts(p)).toBe(false);
    // No label → the actor is a token fingerprint, never the token itself.
    expect(p?.actor).toBe(tokenFingerprint("tok-admin-plain"));
    expect(p?.actor).not.toContain("tok-admin-plain");
  });

  it("a scoped entry carries its consumerId but never the capability", () => {
    const principals = parsePrincipalsConfig(raw);
    const p = resolvePrincipal("tok-scoped", [], principals);
    expect(p).toMatchObject({
      kind: "scoped",
      allowedSourceIds: ["s1"],
      consumerId: "web",
    });
    expect(canManagePrompts(p)).toBe(false);
  });

  it("plain API_TOKENS admins carry no consumerId and never the capability", () => {
    const p = resolvePrincipal("plain", ["plain"], []);
    expect(p).toEqual({ kind: "admin", actor: tokenFingerprint("plain") });
    expect(canManagePrompts(p)).toBe(false);
  });

  it("the static provider surfaces the same identity end to end", async () => {
    const provider = new StaticTokenAuthProvider(
      ["plain"],
      parsePrincipalsConfig(raw),
    );
    const p = await provider.authenticate("tok-admin-prompts");
    expect(canManagePrompts(p)).toBe(true);
    expect(p?.consumerId).toBe("ops-console");
  });

  it("canManagePrompts is false for a missing principal", () => {
    expect(canManagePrompts(undefined)).toBe(false);
    expect(canManagePrompts(null)).toBe(false);
  });

  it("a forged capability on a scoped object is still refused", () => {
    // Defence in depth: the capability only counts on an admin principal.
    expect(
      canManagePrompts({
        kind: "scoped",
        allowedSourceIds: [],
        canManagePrompts: true,
      } as never),
    ).toBe(false);
  });
});

describe("OIDC consumerId and prompt-admin derivation", () => {
  const ISSUER = "https://idp.example.com/";
  const AUDIENCE = "api-client-id";
  type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
  let privateKey: KeyPair["privateKey"];
  let getKey: JWTVerifyGetKey;

  beforeAll(async () => {
    const pair = await generateKeyPair("RS256");
    privateKey = pair.privateKey;
    getKey = (() => Promise.resolve(pair.publicKey)) as JWTVerifyGetKey;
  });

  const mint = (claims: Record<string, unknown>) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256" })
      .setIssuedAt()
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setExpirationTime("1h")
      .sign(privateKey);

  const config: OidcConfig = {
    issuer: ISSUER,
    audience: AUDIENCE,
    claim: "groups",
    scopeMap: [{ claim: "g-staff", allowedSourceIds: ["s1"] }],
    adminClaims: ["g-admin"],
    promptAdminClaims: ["g-prompt-admin"],
    consumerMap: { "client-web": "web", "client-legacy": "legacy" },
  };

  it("maps azp through OIDC_CONSUMER_MAP", () => {
    const p = resolveOidcPrincipal(["g-staff"], config, { azp: "client-web" });
    expect(p.consumerId).toBe("web");
  });

  it("falls back to appid when azp is absent", () => {
    const p = resolveOidcPrincipal(["g-staff"], config, {
      appid: "client-legacy",
    });
    expect(p.consumerId).toBe("legacy");
  });

  it("never uses the raw client id as a consumerId", () => {
    // `client-web` is itself a valid consumerId shape; it must still not leak
    // through when unmapped (public-client azp is spoofable).
    const p = resolveOidcPrincipal(["g-staff"], config, { azp: "web" });
    expect(p.consumerId).toBeUndefined();
  });

  it("drops an invalid mapped value instead of throwing (fail closed)", () => {
    const p = resolveOidcPrincipal(
      ["g-staff"],
      { ...config, consumerMap: { "client-web": "bad value" } },
      { azp: "client-web" },
    );
    expect(p.consumerId).toBeUndefined();
  });

  it("grants the capability only to an admin carrying a prompt-admin claim", () => {
    expect(
      canManagePrompts(
        resolveOidcPrincipal(["g-admin", "g-prompt-admin"], config, {}),
      ),
    ).toBe(true);
    // Admin without the prompt claim.
    expect(
      canManagePrompts(resolveOidcPrincipal(["g-admin"], config, {})),
    ).toBe(false);
    // Prompt claim without admin: still scoped, still no capability.
    const scoped = resolveOidcPrincipal(["g-prompt-admin"], config, {});
    expect(scoped.kind).toBe("scoped");
    expect(canManagePrompts(scoped)).toBe(false);
  });

  it("records oid (else sub) as the actor", () => {
    expect(
      resolveOidcPrincipal([], config, { oid: "o-1", sub: "s-1" }).actor,
    ).toBe("oidc:o-1");
    expect(resolveOidcPrincipal([], config, { sub: "s-1" }).actor).toBe(
      "oidc:s-1",
    );
  });

  it("the provider warns once per unmapped client and still authenticates", async () => {
    const onUnmappedConsumer = vi.fn();
    const provider = new OidcAuthProvider(config, getKey, {
      onUnmappedConsumer,
    });
    const jwt = await mint({ groups: ["g-staff"], azp: "client-unknown" });
    const p1 = await provider.authenticate(jwt);
    const p2 = await provider.authenticate(jwt);
    expect(p1?.kind).toBe("scoped");
    expect(p1?.consumerId).toBeUndefined();
    expect(p2?.consumerId).toBeUndefined();
    expect(onUnmappedConsumer).toHaveBeenCalledTimes(1);
    expect(onUnmappedConsumer).toHaveBeenCalledWith("client-unknown");
  });

  it("the provider maps a known client end to end", async () => {
    const provider = new OidcAuthProvider(config, getKey);
    const jwt = await mint({
      groups: ["g-admin", "g-prompt-admin"],
      azp: "client-web",
      oid: "o-9",
    });
    const p = await provider.authenticate(jwt);
    expect(p).toMatchObject({
      kind: "admin",
      consumerId: "web",
      canManagePrompts: true,
      actor: "oidc:o-9",
    });
  });
});

describe("scope-token consumerId binding", () => {
  const SECRET_WEB = "a".repeat(64);
  const SECRET_BOT = "b".repeat(64);

  it("binds the consumerId of whichever signer verified the token", async () => {
    const provider = new InternalScopeAuthProvider([
      { consumerId: "web", secret: SECRET_WEB },
      { consumerId: "teams-bot", secret: SECRET_BOT },
    ]);
    const fromBot = await signInternalScopeToken(
      { sub: "u1", allowedSourceIds: ["s1"] },
      SECRET_BOT,
    );
    const fromWeb = await signInternalScopeToken(
      { sub: "u1", allowedSourceIds: ["s1"] },
      SECRET_WEB,
    );
    expect((await provider.authenticate(fromBot))?.consumerId).toBe(
      "teams-bot",
    );
    expect((await provider.authenticate(fromWeb))?.consumerId).toBe("web");
  });

  it("ignores a cid claim that disagrees with the verifying signer", async () => {
    const provider = new InternalScopeAuthProvider([
      { consumerId: "web", secret: SECRET_WEB },
    ]);
    const forged = await new SignJWT({
      allowedSourceIds: ["s1"],
      cid: "admin-ui",
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("u1")
      .setIssuedAt()
      .setExpirationTime("60s")
      .sign(new TextEncoder().encode(SECRET_WEB));
    const p = await provider.authenticate(forged);
    expect(p?.consumerId).toBe("web");
  });

  it("a cid claim cannot create a consumerId for a legacy (unbound) secret", async () => {
    const provider = new InternalScopeAuthProvider([SECRET_WEB]);
    const token = await new SignJWT({ allowedSourceIds: [], cid: "web" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("u1")
      .setIssuedAt()
      .setExpirationTime("60s")
      .sign(new TextEncoder().encode(SECRET_WEB));
    const p = await provider.authenticate(token);
    expect(p).not.toBeNull();
    expect(p?.consumerId).toBeUndefined();
  });

  it("an invalid signer consumerId yields none rather than throwing", async () => {
    const provider = new InternalScopeAuthProvider([
      { consumerId: "scope:web", secret: SECRET_WEB },
    ]);
    const token = await signInternalScopeToken(
      { sub: "u1", allowedSourceIds: [] },
      SECRET_WEB,
    );
    const p = await provider.authenticate(token);
    expect(p).not.toBeNull();
    expect(p?.consumerId).toBeUndefined();
  });

  it("scope tokens never carry the prompt-management capability", async () => {
    const provider = new InternalScopeAuthProvider([
      { consumerId: "web", secret: SECRET_WEB },
    ]);
    const token = await signInternalScopeToken(
      { sub: "u1", allowedSourceIds: [] },
      SECRET_WEB,
    );
    expect(canManagePrompts(await provider.authenticate(token))).toBe(false);
  });
});
