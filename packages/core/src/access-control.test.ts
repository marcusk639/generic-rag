import { describe, expect, it } from "vitest";
import {
  ADMIN_SCOPE,
  computeEnforcedSourceIds,
  DENY_ALL_SCOPE,
  effectiveSourceFilter,
  enforcedAclPrincipals,
  isSourceAllowed,
  parsePrincipalsConfig,
  principalToScope,
  resolvePrincipal,
  tokenFingerprint,
  type AuthorizationScope,
  type Principal,
} from "./access-control.js";

describe("parsePrincipalsConfig", () => {
  it("returns an empty list for undefined / empty input", () => {
    expect(parsePrincipalsConfig(undefined)).toEqual([]);
    expect(parsePrincipalsConfig("")).toEqual([]);
    expect(parsePrincipalsConfig("   ")).toEqual([]);
  });

  it("parses a JSON array of scoped principals", () => {
    const json = JSON.stringify([
      { token: "tok-staff-a", allowedSourceIds: ["s1", "s2"] },
      { token: "tok-staff-b", allowedSourceIds: [] },
    ]);
    expect(parsePrincipalsConfig(json)).toEqual([
      { token: "tok-staff-a", allowedSourceIds: ["s1", "s2"] },
      { token: "tok-staff-b", allowedSourceIds: [] },
    ]);
  });

  it("rejects malformed JSON loudly (fail fast at startup)", () => {
    expect(() => parsePrincipalsConfig("{not json")).toThrow(/API_PRINCIPALS/);
  });

  it("rejects entries missing token or allowedSourceIds", () => {
    expect(() =>
      parsePrincipalsConfig(JSON.stringify([{ token: "x" }])),
    ).toThrow(/API_PRINCIPALS/);
    expect(() =>
      parsePrincipalsConfig(JSON.stringify([{ allowedSourceIds: ["s1"] }])),
    ).toThrow(/API_PRINCIPALS/);
  });

  it("rejects a non-array top level", () => {
    expect(() =>
      parsePrincipalsConfig(
        JSON.stringify({ token: "x", allowedSourceIds: [] }),
      ),
    ).toThrow(/API_PRINCIPALS/);
  });

  it("throws on a duplicate token (fail loudly — a silent dup would let only the first win)", () => {
    const json = JSON.stringify([
      { token: "tok-dup", allowedSourceIds: ["s1"] },
      { token: "tok-dup", allowedSourceIds: ["s2"] },
    ]);
    expect(() => parsePrincipalsConfig(json)).toThrow(/duplicate token/);
  });
});

describe("resolvePrincipal", () => {
  const scoped = [
    { token: "tok-staff-a", allowedSourceIds: ["s1", "s2"] },
    { token: "tok-empty", allowedSourceIds: [] },
  ];
  const adminTokens = ["tok-admin"];

  it("maps a plain (unscoped) admin token to an admin principal", () => {
    const p = resolvePrincipal("tok-admin", adminTokens, scoped);
    expect(p).toEqual({ kind: "admin", actor: tokenFingerprint("tok-admin") });
  });

  it("maps a scoped token to a scoped principal with its source ids", () => {
    const p = resolvePrincipal("tok-staff-a", adminTokens, scoped);
    expect(p).toEqual({
      kind: "scoped",
      allowedSourceIds: ["s1", "s2"],
      actor: tokenFingerprint("tok-staff-a"),
    });
  });

  it("maps a scoped token with an empty allow-list to an empty scoped principal", () => {
    const p = resolvePrincipal("tok-empty", adminTokens, scoped);
    expect(p).toEqual({
      kind: "scoped",
      allowedSourceIds: [],
      actor: tokenFingerprint("tok-empty"),
    });
  });

  it("returns null for an unknown token (caller treats as 401)", () => {
    expect(resolvePrincipal("nope", adminTokens, scoped)).toBeNull();
  });

  it("prefers the scoped mapping when a token appears in BOTH lists (least privilege)", () => {
    const p = resolvePrincipal(
      "dual",
      ["dual"],
      [{ token: "dual", allowedSourceIds: ["s9"] }],
    );
    expect(p).toEqual({
      kind: "scoped",
      allowedSourceIds: ["s9"],
      actor: tokenFingerprint("dual"),
    });
  });

  it("resolves an isAdmin principal to admin regardless of allowedSourceIds", () => {
    const p = resolvePrincipal(
      "tok-x",
      [],
      [{ token: "tok-x", allowedSourceIds: [], isAdmin: true }],
    );
    expect(p).toEqual({ kind: "admin", actor: tokenFingerprint("tok-x") });
  });

  it("with enforceScoping, a plain API_TOKENS token resolves to deny-all (not admin)", () => {
    const p = resolvePrincipal("tok-admin", adminTokens, scoped, {
      enforceScoping: true,
    });
    expect(p).toEqual({
      kind: "scoped",
      allowedSourceIds: [],
      actor: tokenFingerprint("tok-admin"),
    });
  });

  it("with enforceScoping, an explicit isAdmin principal still resolves to admin", () => {
    const p = resolvePrincipal(
      "tok-x",
      [],
      [{ token: "tok-x", allowedSourceIds: [], isAdmin: true }],
      { enforceScoping: true },
    );
    expect(p).toEqual({ kind: "admin", actor: tokenFingerprint("tok-x") });
  });

  it("resolves two distinct tokens to two DISTINCT scopes (multi-tenant guarantee)", () => {
    const principals = [
      { token: "tokenA", allowedSourceIds: ["s1"] },
      { token: "tokenB", allowedSourceIds: ["s2"] },
    ];
    const pA = resolvePrincipal("tokenA", [], principals);
    const pB = resolvePrincipal("tokenB", [], principals);
    expect(pA && principalToScope(pA)).toEqual({
      enforcedSourceIds: ["s1"],
      aclPrincipals: [],
    });
    expect(pB && principalToScope(pB)).toEqual({
      enforcedSourceIds: ["s2"],
      aclPrincipals: [],
    });
    // Distinct tokens must never collapse to the same scope.
    expect(principalToScope(pA!)).not.toEqual(principalToScope(pB!));
  });
});

describe("computeEnforcedSourceIds / principalToScope", () => {
  it("admin principal => null (unrestricted)", () => {
    expect(computeEnforcedSourceIds({ kind: "admin" })).toBeNull();
    expect(principalToScope({ kind: "admin" })).toEqual({
      enforcedSourceIds: null,
      aclPrincipals: null,
    });
  });

  it("scoped principal => its source ids", () => {
    const p: Principal = { kind: "scoped", allowedSourceIds: ["s1", "s2"] };
    expect(computeEnforcedSourceIds(p)).toEqual(["s1", "s2"]);
    expect(principalToScope(p)).toEqual({
      enforcedSourceIds: ["s1", "s2"],
      aclPrincipals: [],
    });
  });

  it("empty scoped principal => empty array (fail closed, NOT null)", () => {
    const p: Principal = { kind: "scoped", allowedSourceIds: [] };
    expect(computeEnforcedSourceIds(p)).toEqual([]);
    expect(principalToScope(p)).toEqual({
      enforcedSourceIds: [],
      aclPrincipals: [],
    });
  });

  it("ADMIN_SCOPE is the unrestricted scope", () => {
    expect(ADMIN_SCOPE).toEqual({
      enforcedSourceIds: null,
      aclPrincipals: null,
    });
  });
});

describe("aclPrincipals in the scope (D-39)", () => {
  it("a scoped principal WITH a subject still gets aclPrincipals [] (B3 fills it)", () => {
    const p: Principal = {
      kind: "scoped",
      allowedSourceIds: ["s1"],
      subject: "11111111-1111-1111-1111-111111111111",
    };
    expect(principalToScope(p).aclPrincipals).toEqual([]);
  });

  it("DENY_ALL_SCOPE denies documents too", () => {
    expect(DENY_ALL_SCOPE).toEqual({
      enforcedSourceIds: [],
      aclPrincipals: [],
    });
  });

  it("enforcedAclPrincipals: admin scope => null; scoped => its principals", () => {
    expect(enforcedAclPrincipals(ADMIN_SCOPE)).toBeNull();
    expect(
      enforcedAclPrincipals({
        enforcedSourceIds: ["s1"],
        aclPrincipals: ["user:a"],
      }),
    ).toEqual(["user:a"]);
  });

  it("enforcedAclPrincipals fails closed on a source-scoped scope with a null ACL", () => {
    // Incoherent (never built by principalToScope): a scoped caller must never
    // inherit the admin's "no document filter".
    expect(
      enforcedAclPrincipals({ enforcedSourceIds: ["s1"], aclPrincipals: null }),
    ).toEqual([]);
    expect(
      enforcedAclPrincipals({ enforcedSourceIds: [], aclPrincipals: null }),
    ).toEqual([]);
  });
});

describe("effectiveSourceFilter (caller filter ∩ enforced set)", () => {
  it("admin (null enforced) + no caller filter => no restriction (null)", () => {
    expect(effectiveSourceFilter(undefined, null)).toBeNull();
  });

  it("admin (null enforced) + caller filter => the caller filter passes through", () => {
    expect(effectiveSourceFilter(["s1", "s2"], null)).toEqual(["s1", "s2"]);
  });

  it("scoped, no caller filter => the enforced set", () => {
    expect(effectiveSourceFilter(undefined, ["s1", "s2"])).toEqual([
      "s1",
      "s2",
    ]);
  });

  it("scoped + caller filter => intersection (caller narrows within scope)", () => {
    expect(effectiveSourceFilter(["s2", "s3"], ["s1", "s2"])).toEqual(["s2"]);
  });

  it("caller filter disjoint from enforced set => empty (fail closed, zero rows)", () => {
    expect(effectiveSourceFilter(["s9"], ["s1", "s2"])).toEqual([]);
  });

  it("empty enforced set => empty regardless of caller filter (fail closed)", () => {
    expect(effectiveSourceFilter(undefined, [])).toEqual([]);
    expect(effectiveSourceFilter(["s1"], [])).toEqual([]);
  });

  it("does not let a caller widen beyond the enforced set", () => {
    // caller asks for s1+s2+s3, but only s1 is in scope
    expect(effectiveSourceFilter(["s1", "s2", "s3"], ["s1"])).toEqual(["s1"]);
  });
});

describe("isSourceAllowed", () => {
  it("admin (null scope) allows any source", () => {
    expect(isSourceAllowed(ADMIN_SCOPE, "s1")).toBe(true);
    expect(isSourceAllowed(ADMIN_SCOPE, "anything-at-all")).toBe(true);
  });

  it("scoped allows a source within the enforced set", () => {
    const scope: AuthorizationScope = {
      enforcedSourceIds: ["s1", "s2"],
      aclPrincipals: [],
    };
    expect(isSourceAllowed(scope, "s1")).toBe(true);
    expect(isSourceAllowed(scope, "s2")).toBe(true);
  });

  it("scoped denies a source outside the enforced set", () => {
    const scope: AuthorizationScope = {
      enforcedSourceIds: ["s1", "s2"],
      aclPrincipals: [],
    };
    expect(isSourceAllowed(scope, "s3")).toBe(false);
  });

  it("empty enforced set (deny-all / fail closed) denies everything", () => {
    expect(isSourceAllowed(DENY_ALL_SCOPE, "s1")).toBe(false);
    expect(
      isSourceAllowed({ enforcedSourceIds: [], aclPrincipals: [] }, "anything"),
    ).toBe(false);
  });
});
