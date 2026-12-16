import { afterEach, describe, expect, it, vi } from "vitest";
import { managedIdentityToken } from "./azure-identity.js";

// No real `@azure/identity` call: the double records what the token source
// asked for and hands back a fixed token.
const identity = vi.hoisted(() => ({
  credentialArgs: [] as unknown[][],
  scopes: [] as unknown[],
  tokenCalls: 0,
}));
vi.mock("@azure/identity", () => ({
  ManagedIdentityCredential: class {
    constructor(...args: unknown[]) {
      identity.credentialArgs.push(args);
    }
  },
  getBearerTokenProvider: (_credential: unknown, scope: unknown) => {
    identity.scopes.push(scope);
    return async () => {
      identity.tokenCalls += 1;
      return "mi-token";
    };
  },
}));

afterEach(() => {
  identity.credentialArgs.length = 0;
  identity.scopes.length = 0;
  identity.tokenCalls = 0;
});

describe("managedIdentityToken", () => {
  it("requests the Cognitive Services scope", async () => {
    await expect(managedIdentityToken(undefined)()).resolves.toBe("mi-token");
    expect(identity.scopes).toEqual([
      "https://cognitiveservices.azure.com/.default",
    ]);
  });

  it("passes the client id through to a user-assigned credential", async () => {
    await managedIdentityToken("11111111-2222-3333-4444-555555555555")();
    expect(identity.credentialArgs).toEqual([
      [{ clientId: "11111111-2222-3333-4444-555555555555" }],
    ]);
  });

  it("builds a system-assigned credential when no client id is given", async () => {
    await managedIdentityToken(undefined)();
    expect(identity.credentialArgs).toEqual([[]]);
  });

  it("builds the credential lazily, once, and asks for a token per call", async () => {
    const getToken = managedIdentityToken(undefined);
    expect(identity.credentialArgs).toEqual([]);
    await getToken();
    await getToken();
    expect(identity.credentialArgs).toHaveLength(1);
    expect(identity.tokenCalls).toBe(2);
  });
});
