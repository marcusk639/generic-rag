import { describe, expect, it, vi } from "vitest";
import { AgentApplication } from "@microsoft/agents-hosting";
import {
  SSO_HANDLER_ID,
  SsoRequiredError,
  botAuthorization,
  createSsoTokenGetter,
  decodeOidFromJwt,
  resolveUserOid,
} from "./auth.js";
import { fakeJwt } from "./test-support.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- TurnContext not exercised directly; deps are injected
const ctx = {} as any;
const decodeOid = (jwt: string) => (jwt === "tok-with-oid" ? "oid-123" : null);

describe("resolveUserOid", () => {
  it("returns the oid from the token-service token", async () => {
    const deps = { getUserToken: async () => "tok-with-oid", decodeOid };
    expect(await resolveUserOid(ctx, deps)).toBe("oid-123");
  });
  it("fails closed (throws SsoRequiredError) when no token is returned", async () => {
    const deps = { getUserToken: async () => null, decodeOid };
    await expect(resolveUserOid(ctx, deps)).rejects.toBeInstanceOf(
      SsoRequiredError,
    );
  });
  it("fails closed when the token has no oid claim", async () => {
    const deps = { getUserToken: async () => "tok-no-oid", decodeOid };
    await expect(resolveUserOid(ctx, deps)).rejects.toBeInstanceOf(
      SsoRequiredError,
    );
  });
});

// ---------------------------------------------------------------------------
// Production wiring against a fake SDK `Authorization` in turnState — the slot
// `AgentApplication` fills for every routed turn (UserAuthorizationKey).
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- structural fake of the turn context
function contextWithAuthorization(authorization: unknown): any {
  return {
    turnState: new Map([
      [AgentApplication.UserAuthorizationKey, authorization],
    ]),
  };
}

describe("createSsoTokenGetter", () => {
  it("reads the user's token from the SDK's SSO handler", async () => {
    const getToken = vi.fn(async () => ({ token: "aad-jwt" }));
    const context = contextWithAuthorization({ getToken });
    expect(await createSsoTokenGetter()(context)).toBe("aad-jwt");
    expect(getToken).toHaveBeenCalledWith(context, SSO_HANDLER_ID);
  });
  it("returns null (fail closed) when the token service throws", async () => {
    const context = contextWithAuthorization({
      getToken: vi.fn(async () => {
        throw new Error("no token for user");
      }),
    });
    expect(await createSsoTokenGetter()(context)).toBeNull();
  });
  it("returns null when the user has no token", async () => {
    const context = contextWithAuthorization({
      getToken: vi.fn(async () => ({ token: undefined })),
    });
    expect(await createSsoTokenGetter()(context)).toBeNull();
  });
  it("returns null when the turn carries no user authorization", async () => {
    expect(
      await createSsoTokenGetter()({ turnState: new Map() } as never),
    ).toBeNull();
  });
});

describe("decodeOidFromJwt", () => {
  it("reads the oid claim", () => {
    expect(decodeOidFromJwt(fakeJwt({ oid: "oid-9" }))).toBe("oid-9");
  });
  it("returns null without an oid or for garbage", () => {
    expect(decodeOidFromJwt(fakeJwt({ upn: "a@b.c" }))).toBeNull();
    expect(decodeOidFromJwt(fakeJwt({ oid: "" }))).toBeNull();
    expect(decodeOidFromJwt("not-a-jwt")).toBeNull();
  });
});

describe("botAuthorization", () => {
  it("is one Azure Bot SSO handler on the OAuth connection setting, with SSO on", () => {
    expect(botAuthorization("kb-bot-sso")).toEqual({
      [SSO_HANDLER_ID]: expect.objectContaining({
        azureBotOAuthConnectionName: "kb-bot-sso",
        enableSso: true,
      }),
    });
  });
});
