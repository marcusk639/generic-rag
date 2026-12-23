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

/** A GCC High bot as the Government deploy configures it (E3). */
const GOV: Record<string, string> = {
  ...BASE,
  AZURE_CLOUD: "usgovernment",
  M365_CLOUD: "gcchigh",
  BOT_GOV_ACCEPTANCE: "true",
  [BOT_ENV.authType]: "ClientSecret",
  [BOT_ENV.clientSecret]: "test-only-secret",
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
      // The bare host: the SDK appends the tenant itself (and FIC does so
      // unconditionally, so a tenant here would be doubled).
      authorityEndpoint: "https://login.microsoftonline.com",
      scopes: ["https://api.botframework.com"],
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
    expect(pub.govAcceptance).toBe(false);
    expect(pub.botFramework).toEqual({
      channelService: null,
      scope: "https://api.botframework.com",
      tokenService: "https://api.botframework.com",
    });
    const gov = loadBotConfig(GOV);
    expect(gov.connection.authorityEndpoint).toBe(
      "https://login.microsoftonline.us",
    );
    expect(gov.connection.scopes).toEqual(["https://api.botframework.us"]);
    expect(gov.botFramework).toEqual({
      channelService: "https://botframework.azure.us",
      scope: "https://api.botframework.us",
      tokenService: "https://tokengcch.botframework.azure.us",
    });
    expect(gov.govAcceptance).toBe(true);
    expect(() => loadBotConfig({ ...BASE, AZURE_CLOUD: "china" })).toThrow(
      /AZURE_CLOUD/,
    );
    expect(() => loadBotConfig({ ...BASE, M365_CLOUD: "nope" })).toThrow(
      /M365_CLOUD/,
    );
  });

  describe("Government (GCC High, Task E3)", () => {
    it("refuses the bot in usgovernment without BOT_GOV_ACCEPTANCE=true", () => {
      const { BOT_GOV_ACCEPTANCE: _omit, ...unacknowledged } = GOV;
      expect(() => loadBotConfig(unacknowledged)).toThrow(
        /BOT_GOV_ACCEPTANCE: must be "true" in usgovernment/,
      );
      expect(() =>
        loadBotConfig({ ...GOV, BOT_GOV_ACCEPTANCE: "false" }),
      ).toThrow(/BOT_GOV_ACCEPTANCE/);
      expect(() =>
        loadBotConfig({ ...GOV, BOT_GOV_ACCEPTANCE: "yes" }),
      ).toThrow(/BOT_GOV_ACCEPTANCE/);
    });

    it("the acknowledgement is meaningless outside usgovernment, and refused there", () => {
      expect(() =>
        loadBotConfig({ ...BASE, BOT_GOV_ACCEPTANCE: "true" }),
      ).toThrow(/BOT_GOV_ACCEPTANCE: is only read in usgovernment/);
    });

    it("refuses FederatedCredentials in usgovernment (SDK 1.10.2 requests the commercial exchange audience)", () => {
      const {
        [BOT_ENV.authType]: _a,
        [BOT_ENV.clientSecret]: _s,
        ...federated
      } = GOV;
      expect(() => loadBotConfig(federated)).toThrow(
        /authType: FederatedCredentials is refused in usgovernment/,
      );
    });

    it.each(["commercial", "gcc", "dod"])(
      "refuses M365_CLOUD=%s with AZURE_CLOUD=usgovernment (only GCC High is wired)",
      (m365) => {
        expect(() => loadBotConfig({ ...GOV, M365_CLOUD: m365 })).toThrow(
          /M365_CLOUD: must be gcchigh/,
        );
      },
    );

    it.each(["gcchigh", "dod"])(
      "refuses a commercial bot for a %s tenant (Teams there needs an Azure Government bot)",
      (m365) => {
        expect(() => loadBotConfig({ ...BASE, M365_CLOUD: m365 })).toThrow(
          /M365_CLOUD: .* needs AZURE_CLOUD=usgovernment/,
        );
      },
    );

    it("refuses a TOKEN_SERVICE_ENDPOINT that differs from the profile (the bot never reads it)", () => {
      expect(() =>
        loadBotConfig({
          ...GOV,
          TOKEN_SERVICE_ENDPOINT: "https://api.botframework.com",
        }),
      ).toThrow(/TOKEN_SERVICE_ENDPOINT/);
      expect(
        loadBotConfig({
          ...GOV,
          TOKEN_SERVICE_ENDPOINT: "https://tokengcch.botframework.azure.us/",
        }).botFramework.tokenService,
      ).toBe("https://tokengcch.botframework.azure.us");
    });
  });

  describe("BOT_STATE_CONTAINER_URL", () => {
    const URL_PUBLIC = "https://stragx.blob.core.windows.net/teams-bot-state";

    it("unset means in-process state (local dev)", () => {
      expect(loadBotConfig(BASE).state).toBeNull();
    });

    it("set gives Blob state signed by the edge identity with the cloud's storage scope", () => {
      expect(
        loadBotConfig({ ...BASE, BOT_STATE_CONTAINER_URL: `${URL_PUBLIC}/` })
          .state,
      ).toEqual({
        containerUrl: URL_PUBLIC,
        containerName: "teams-bot-state",
        managedIdentityClientId: EDGE,
        storageScope: "https://storage.azure.com/.default",
      });
      const gov = loadBotConfig({
        ...GOV,
        BOT_STATE_CONTAINER_URL:
          "https://stragx.blob.core.usgovcloudapi.net/teams-bot-state",
      });
      expect(gov.state?.storageScope).toBe(
        "https://storage.usgovcloudapi.net/.default",
      );
    });

    it("requires AZURE_CLIENT_ID (the identity that reads and writes the state)", () => {
      const { AZURE_CLIENT_ID: _omit, ...rest } = BASE;
      expect(() =>
        loadBotConfig({
          ...rest,
          [BOT_ENV.authType]: "ClientSecret",
          [BOT_ENV.clientSecret]: "s",
          BOT_STATE_CONTAINER_URL: URL_PUBLIC,
        }),
      ).toThrow(/AZURE_CLIENT_ID/);
    });

    it.each([
      ["http://stragx.blob.core.windows.net/teams-bot-state", "plain http"],
      ["https://stragx.blob.core.windows.net", "no container"],
      [
        "https://stragx.blob.core.windows.net/a/b",
        "a blob path, not a container",
      ],
      ["https://stragx.blob.core.windows.net/c?sv=2024&sig=x", "a SAS query"],
      ["not a url", "not a URL"],
    ])("refuses %s (%s)", (value) => {
      expect(() =>
        loadBotConfig({ ...BASE, BOT_STATE_CONTAINER_URL: value }),
      ).toThrow(/BOT_STATE_CONTAINER_URL/);
    });
  });
});
