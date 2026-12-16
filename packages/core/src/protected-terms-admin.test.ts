import { describe, expect, it } from "vitest";
import {
  canManageProtectedTerms,
  parsePrincipalsConfig,
  resolvePrincipal,
} from "./access-control.js";
import { loadConfig } from "./config.js";
import { resolveOidcPrincipal } from "./oidc-auth.js";

/**
 * The protected-terms capability gates writes to the protected-term lists
 * (SCREEN_PROVIDER=protected-terms). It is separate from admin itself and
 * from the prompt and label capabilities. A non-admin can never hold it.
 */

describe("API_PRINCIPALS canManageProtectedTerms", () => {
  it("parses on an isAdmin entry and resolves onto the admin principal", () => {
    const principals = parsePrincipalsConfig(
      JSON.stringify([
        {
          token: "t",
          allowedSourceIds: [],
          isAdmin: true,
          canManageProtectedTerms: true,
        },
      ]),
    );
    const p = resolvePrincipal("t", [], principals);
    expect(p).toMatchObject({ kind: "admin", canManageProtectedTerms: true });
    expect(canManageProtectedTerms(p)).toBe(true);
  });

  it("refuses canManageProtectedTerms without isAdmin", () => {
    expect(() =>
      parsePrincipalsConfig(
        JSON.stringify([
          {
            token: "t",
            allowedSourceIds: ["s"],
            canManageProtectedTerms: true,
          },
        ]),
      ),
    ).toThrow(/canManageProtectedTerms requires isAdmin/);
  });

  it("refuses a non-boolean canManageProtectedTerms", () => {
    expect(() =>
      parsePrincipalsConfig(
        JSON.stringify([
          {
            token: "t",
            allowedSourceIds: [],
            isAdmin: true,
            canManageProtectedTerms: "yes",
          },
        ]),
      ),
    ).toThrow(/canManageProtectedTerms must be a boolean/);
  });

  it("an admin without the capability cannot manage protected terms", () => {
    const principals = parsePrincipalsConfig(
      JSON.stringify([{ token: "t", allowedSourceIds: [], isAdmin: true }]),
    );
    expect(canManageProtectedTerms(resolvePrincipal("t", [], principals))).toBe(
      false,
    );
  });

  it("the prompt capability does not imply the protected-terms capability", () => {
    const principals = parsePrincipalsConfig(
      JSON.stringify([
        {
          token: "t",
          allowedSourceIds: [],
          isAdmin: true,
          canManagePrompts: true,
        },
      ]),
    );
    expect(canManageProtectedTerms(resolvePrincipal("t", [], principals))).toBe(
      false,
    );
  });

  it("the label capability does not imply it, and it does not imply labels", () => {
    const principals = parsePrincipalsConfig(
      JSON.stringify([
        {
          token: "l",
          allowedSourceIds: [],
          isAdmin: true,
          canManageLabels: true,
        },
        {
          token: "p",
          allowedSourceIds: [],
          isAdmin: true,
          canManageProtectedTerms: true,
        },
      ]),
    );
    expect(canManageProtectedTerms(resolvePrincipal("l", [], principals))).toBe(
      false,
    );
    expect(resolvePrincipal("p", [], principals)).not.toHaveProperty(
      "canManageLabels",
    );
  });

  it("plain API_TOKENS admins never carry it", () => {
    expect(
      canManageProtectedTerms(resolvePrincipal("plain", ["plain"], [])),
    ).toBe(false);
  });

  it("a forged capability on a scoped principal is refused", () => {
    expect(
      canManageProtectedTerms({
        kind: "scoped",
        allowedSourceIds: [],
        canManageProtectedTerms: true,
      } as never),
    ).toBe(false);
    expect(canManageProtectedTerms(null)).toBe(false);
    expect(canManageProtectedTerms(undefined)).toBe(false);
  });
});

describe("OIDC protected-terms admin claims", () => {
  const config = {
    scopeMap: [{ claim: "g-staff", allowedSourceIds: ["s1"] }],
    adminClaims: ["g-admin"],
    protectedTermsAdminClaims: ["g-terms"],
  };

  it("grants the capability only to an admin carrying a label-admin claim", () => {
    expect(
      canManageProtectedTerms(
        resolveOidcPrincipal(["g-admin", "g-terms"], config),
      ),
    ).toBe(true);
    expect(
      canManageProtectedTerms(resolveOidcPrincipal(["g-admin"], config)),
    ).toBe(false);
    expect(
      canManageProtectedTerms(
        resolveOidcPrincipal(["g-staff", "g-terms"], config),
      ),
    ).toBe(false);
  });

  it("OIDC_PROTECTED_TERMS_ADMIN_CLAIMS is parsed from env", () => {
    const cfg = loadConfig({
      DATABASE_URL: "postgres://u:p@localhost:5432/db",
      EMBEDDING_PROVIDER: "gemini",
      API_TOKENS: "tok1",
      OIDC_ISSUER: "https://idp.example.com/",
      OIDC_AUDIENCE: "api://rag",
      OIDC_PROTECTED_TERMS_ADMIN_CLAIMS: "g-terms",
    } as NodeJS.ProcessEnv);
    expect(cfg.auth.oidc?.protectedTermsAdminClaims).toEqual(["g-terms"]);
  });

  it("OIDC_PROTECTED_TERMS_ADMIN_CLAIMS without OIDC fails boot", () => {
    expect(() =>
      loadConfig({
        DATABASE_URL: "postgres://u:p@localhost:5432/db",
        EMBEDDING_PROVIDER: "gemini",
        API_TOKENS: "tok1",
        OIDC_PROTECTED_TERMS_ADMIN_CLAIMS: "g-terms",
      } as NodeJS.ProcessEnv),
    ).toThrow(
      /OIDC_PROTECTED_TERMS_ADMIN_CLAIMS is set but OIDC is not configured/,
    );
  });
});
