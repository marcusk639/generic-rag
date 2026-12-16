import { describe, expect, it } from "vitest";
import {
  canManageLabels,
  parsePrincipalsConfig,
  resolvePrincipal,
} from "./access-control.js";
import { loadConfig } from "./config.js";
import { resolveOidcPrincipal } from "./oidc-auth.js";

/**
 * The label-admin capability gates writes to the sensitivity-label catalogue
 * and policy. It is separate from admin itself and from `canManagePrompts`:
 * an admin without it may read nothing it could not read before and change
 * nothing about labels. A non-admin can never hold it.
 */

describe("API_PRINCIPALS canManageLabels", () => {
  it("parses on an isAdmin entry and resolves onto the admin principal", () => {
    const principals = parsePrincipalsConfig(
      JSON.stringify([
        {
          token: "t",
          allowedSourceIds: [],
          isAdmin: true,
          canManageLabels: true,
        },
      ]),
    );
    const p = resolvePrincipal("t", [], principals);
    expect(p).toMatchObject({ kind: "admin", canManageLabels: true });
    expect(canManageLabels(p)).toBe(true);
  });

  it("refuses canManageLabels without isAdmin", () => {
    expect(() =>
      parsePrincipalsConfig(
        JSON.stringify([
          { token: "t", allowedSourceIds: ["s"], canManageLabels: true },
        ]),
      ),
    ).toThrow(/canManageLabels requires isAdmin/);
  });

  it("refuses a non-boolean canManageLabels", () => {
    expect(() =>
      parsePrincipalsConfig(
        JSON.stringify([
          {
            token: "t",
            allowedSourceIds: [],
            isAdmin: true,
            canManageLabels: "yes",
          },
        ]),
      ),
    ).toThrow(/canManageLabels must be a boolean/);
  });

  it("an admin without the capability cannot manage labels", () => {
    const principals = parsePrincipalsConfig(
      JSON.stringify([{ token: "t", allowedSourceIds: [], isAdmin: true }]),
    );
    expect(canManageLabels(resolvePrincipal("t", [], principals))).toBe(false);
  });

  it("the prompt capability does not imply the label capability", () => {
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
    expect(canManageLabels(resolvePrincipal("t", [], principals))).toBe(false);
  });

  it("plain API_TOKENS admins never carry it", () => {
    expect(canManageLabels(resolvePrincipal("plain", ["plain"], []))).toBe(
      false,
    );
  });

  it("a forged capability on a scoped principal is refused", () => {
    expect(
      canManageLabels({
        kind: "scoped",
        allowedSourceIds: [],
        canManageLabels: true,
      } as never),
    ).toBe(false);
    expect(canManageLabels(null)).toBe(false);
    expect(canManageLabels(undefined)).toBe(false);
  });
});

describe("OIDC label-admin claims", () => {
  const config = {
    scopeMap: [{ claim: "g-staff", allowedSourceIds: ["s1"] }],
    adminClaims: ["g-admin"],
    labelAdminClaims: ["g-labels"],
  };

  it("grants the capability only to an admin carrying a label-admin claim", () => {
    expect(
      canManageLabels(resolveOidcPrincipal(["g-admin", "g-labels"], config)),
    ).toBe(true);
    expect(canManageLabels(resolveOidcPrincipal(["g-admin"], config))).toBe(
      false,
    );
    expect(
      canManageLabels(resolveOidcPrincipal(["g-staff", "g-labels"], config)),
    ).toBe(false);
  });

  it("OIDC_LABEL_ADMIN_CLAIMS is parsed from env", () => {
    const cfg = loadConfig({
      DATABASE_URL: "postgres://u:p@localhost:5432/db",
      EMBEDDING_PROVIDER: "gemini",
      API_TOKENS: "tok1",
      OIDC_ISSUER: "https://idp.example.com/",
      OIDC_AUDIENCE: "api://rag",
      OIDC_LABEL_ADMIN_CLAIMS: "g-labels",
    } as NodeJS.ProcessEnv);
    expect(cfg.auth.oidc?.labelAdminClaims).toEqual(["g-labels"]);
  });

  it("OIDC_LABEL_ADMIN_CLAIMS without OIDC fails boot", () => {
    expect(() =>
      loadConfig({
        DATABASE_URL: "postgres://u:p@localhost:5432/db",
        EMBEDDING_PROVIDER: "gemini",
        API_TOKENS: "tok1",
        OIDC_LABEL_ADMIN_CLAIMS: "g-labels",
      } as NodeJS.ProcessEnv),
    ).toThrow(/OIDC_LABEL_ADMIN_CLAIMS is set but OIDC is not configured/);
  });
});
