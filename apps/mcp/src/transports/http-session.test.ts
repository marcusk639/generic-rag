import { describe, expect, it } from "vitest";
import {
  DENY_ALL_SCOPE,
  StaticTokenAuthProvider,
  parsePrincipalsConfig,
  type Principal,
} from "@rag/core";
import { DENY_ALL_SESSION, resolveMcpSession } from "./http.js";

/**
 * The MCP HTTP transport binds each session to the scope AND consumer of the
 * credential that initialized it. stdio has no principal and binds no
 * consumer (see main.ts).
 */
const provider = new StaticTokenAuthProvider(
  ["plain-admin"],
  parsePrincipalsConfig(
    JSON.stringify([
      { token: "web-tok", allowedSourceIds: ["s1"], consumerId: "web" },
      { token: "bare-tok", allowedSourceIds: ["s2"] },
    ]),
  ),
);

describe("resolveMcpSession", () => {
  it("binds the principal's scope and consumer", async () => {
    await expect(
      resolveMcpSession(provider, "Bearer web-tok"),
    ).resolves.toEqual({
      scope: { enforcedSourceIds: ["s1"], aclPrincipals: [] },
      consumerId: "web",
      principal: expect.objectContaining({
        kind: "scoped",
        allowedSourceIds: ["s1"],
      }),
    });
  });

  it("binds no consumer for a principal without one", async () => {
    await expect(
      resolveMcpSession(provider, "Bearer bare-tok"),
    ).resolves.toMatchObject({ consumerId: null });
    await expect(
      resolveMcpSession(provider, "Bearer plain-admin"),
    ).resolves.toEqual({
      scope: { enforcedSourceIds: null, aclPrincipals: null },
      consumerId: null,
      principal: expect.objectContaining({ kind: "admin" }),
    });
  });

  it("keeps the principal's subject, so its audit rows name the user", async () => {
    const principal: Principal = {
      kind: "scoped",
      allowedSourceIds: ["s1"],
      subject: "aad-oid-1",
    };
    const session = await resolveMcpSession(
      { authenticate: async () => principal },
      "Bearer a-jwt",
    );
    expect(session.principal).toBe(principal);
  });

  it("fails closed: deny-all scope and no consumer for a bad credential", async () => {
    for (const header of [undefined, "", "Bearer nope", "Basic web-tok"]) {
      await expect(resolveMcpSession(provider, header)).resolves.toBe(
        DENY_ALL_SESSION,
      );
    }
    expect(DENY_ALL_SESSION.scope).toEqual(DENY_ALL_SCOPE);
    expect(DENY_ALL_SESSION.principal).toBeNull();
  });
});
