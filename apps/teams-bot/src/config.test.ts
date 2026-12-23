import { describe, expect, it } from "vitest";
import { BOT_ENV, loadBotConfig } from "./config.js";

const APP = "00000000-0000-0000-0000-00000000000a";
const TENANT = "00000000-0000-0000-0000-00000000000b";
const EDGE = "00000000-0000-0000-0000-00000000000c";

const BASE = {
  [BOT_ENV.clientId]: APP,
  [BOT_ENV.tenantId]: TENANT,
  AZURE_CLIENT_ID: EDGE,
  BOT_ENTRA_SSO_SCOPE: "api://botid-app-id/access_as_user",
  BOT_OAUTH_CONNECTION_NAME: "kb-bot-sso",
  INTERNAL_SCOPE_JWT_SECRET: "a".repeat(64),
  RAG_API_URL: "http://localhost:3000",
  DATABASE_URL: "postgres://rag:rag@localhost:5432/rag",
};

describe("loadBotConfig", () => {
  it("loads a valid env", () => {
    expect(loadBotConfig(BASE).ragApiUrl).toBe("http://localhost:3000");
  });
  it("throws naming the missing var", () => {
    const { RAG_API_URL: _omit, ...rest } = BASE;
    expect(() => loadBotConfig(rest)).toThrow(/RAG_API_URL/);
  });
  it("requires BOT_OAUTH_CONNECTION_NAME (the Azure Bot OAuth connection setting name)", () => {
    const { BOT_OAUTH_CONNECTION_NAME: _omit, ...rest } = BASE;
    expect(() => loadBotConfig(rest)).toThrow(/BOT_OAUTH_CONNECTION_NAME/);
  });
  it("rejects an INTERNAL_SCOPE_JWT_SECRET shorter than 64 chars", () => {
    expect(() =>
      loadBotConfig({ ...BASE, INTERNAL_SCOPE_JWT_SECRET: "a".repeat(63) }),
    ).toThrow(/64/);
  });

  it("requires the bot app id and tenant under the SDK's connection names", () => {
    const { [BOT_ENV.clientId]: _c, ...noClient } = BASE;
    expect(() => loadBotConfig(noClient)).toThrow(
      /connections__serviceConnection__settings__clientId/,
    );
    const { [BOT_ENV.tenantId]: _t, ...noTenant } = BASE;
    expect(() => loadBotConfig(noTenant)).toThrow(
      /connections__serviceConnection__settings__tenantId/,
    );
  });

  it("defaults to FederatedCredentials signed by the edge identity, with no app password", () => {
    const { connection } = loadBotConfig(BASE);
    expect(connection).toEqual({
      clientId: APP,
      tenantId: TENANT,
      authType: "FederatedCredentials",
      federatedClientId: EDGE,
      authorityEndpoint: `https://login.microsoftonline.com/${TENANT}`,
    });
    expect(connection).not.toHaveProperty("clientSecret");
  });

  it("an explicit federatedClientId wins over AZURE_CLIENT_ID", () => {
    const other = "00000000-0000-0000-0000-00000000000d";
    expect(
      loadBotConfig({ ...BASE, [BOT_ENV.federatedClientId]: other }).connection
        .federatedClientId,
    ).toBe(other);
  });

  it("FederatedCredentials without any managed identity client id fails loud", () => {
    const { AZURE_CLIENT_ID: _omit, ...rest } = BASE;
    expect(() => loadBotConfig(rest)).toThrow(/federatedClientId/);
  });

  it("refuses a client secret under FederatedCredentials", () => {
    expect(() =>
      loadBotConfig({ ...BASE, [BOT_ENV.clientSecret]: "pw" }),
    ).toThrow(/clientSecret: must be unset under FederatedCredentials/);
  });

  it("ClientSecret requires the secret and uses it", () => {
    const env = { ...BASE, [BOT_ENV.authType]: "ClientSecret" };
    expect(() => loadBotConfig(env)).toThrow(/clientSecret: is required/);
    const { connection } = loadBotConfig({
      ...env,
      [BOT_ENV.clientSecret]: "pw",
    });
    expect(connection.authType).toBe("ClientSecret");
    expect(connection.clientSecret).toBe("pw");
    expect(connection).not.toHaveProperty("federatedClientId");
  });

  it("refuses an auth type the bot does not support", () => {
    expect(() =>
      loadBotConfig({ ...BASE, [BOT_ENV.authType]: "Certificate" }),
    ).toThrow(/authType/);
  });

  it("Bot Framework endpoints and the authority come from the cloud profile", () => {
    const pub = loadBotConfig(BASE);
    expect(pub.azureCloud).toBe("public");
    expect(pub.botFramework.tokenService).toBe("https://api.botframework.com");
    const gov = loadBotConfig({ ...BASE, AZURE_CLOUD: "usgovernment" });
    expect(gov.connection.authorityEndpoint).toBe(
      `https://login.microsoftonline.us/${TENANT}`,
    );
    expect(gov.botFramework.scope).toBe("https://api.botframework.us");
    expect(() => loadBotConfig({ ...BASE, AZURE_CLOUD: "china" })).toThrow(
      /AZURE_CLOUD/,
    );
    expect(() => loadBotConfig({ ...BASE, M365_CLOUD: "nope" })).toThrow(
      /M365_CLOUD/,
    );
  });
});
