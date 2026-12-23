import { afterEach, describe, expect, it, vi } from "vitest";
import { UserTokenClient } from "@microsoft/agents-hosting";
import { KbCloudAdapter, botAuthConfig } from "./adapter.js";
import { BOT_ENV, loadBotConfig } from "./config.js";

const APP = "00000000-0000-0000-0000-00000000000a";
const TENANT = "00000000-0000-0000-0000-00000000000b";
const EDGE = "00000000-0000-0000-0000-00000000000c";

const ENV = {
  [BOT_ENV.clientId]: APP,
  [BOT_ENV.tenantId]: TENANT,
  AZURE_CLIENT_ID: EDGE,
  BOT_ENTRA_SSO_SCOPE: "api://botid-x/access_as_user",
  BOT_OAUTH_CONNECTION_NAME: "kb-bot-sso",
  INTERNAL_SCOPE_JWT_SECRET: "a".repeat(64),
  RAG_API_URL: "http://localhost:3000",
  DATABASE_URL: "postgres://rag:rag@localhost:5432/rag",
};

afterEach(() => vi.restoreAllMocks());

describe("botAuthConfig", () => {
  it("is one FederatedCredentials connection signed by the edge identity, with no secret", () => {
    const auth = botAuthConfig(loadBotConfig(ENV));
    expect(auth.connectionsMap).toEqual([
      { serviceUrl: "*", connection: "serviceConnection" },
    ]);
    expect([...(auth.connections?.keys() ?? [])]).toEqual([
      "serviceConnection",
    ]);
    const conn = auth.connections?.get("serviceConnection");
    expect(conn).toMatchObject({
      clientId: APP,
      tenantId: TENANT,
      authType: "FederatedCredentials",
      federatedClientId: EDGE,
      authorityEndpoint: `https://login.microsoftonline.com/${TENANT}`,
      validateIssuer: true,
    });
    expect(conn?.clientSecret).toBeUndefined();
    // validateIssuer checks against the SDK's defaults for this tenant.
    expect(conn?.issuers).toEqual([
      "https://api.botframework.com",
      `https://sts.windows.net/${TENANT}/`,
      `https://login.microsoftonline.com/${TENANT}/v2.0`,
    ]);
    // authorizeJWT checks the audience against this client id.
    expect(auth.clientId).toBe(APP);
  });

  it("ignores connection settings in the environment: the validated config wins", () => {
    vi.stubEnv("TEST_MODE", "true");
    vi.stubEnv(BOT_ENV.clientId, "11111111-1111-1111-1111-111111111111");
    try {
      const conn = botAuthConfig(loadBotConfig(ENV)).connections?.get(
        "serviceConnection",
      );
      expect(conn?.clientId).toBe(APP);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

class Probe extends KbCloudAdapter {
  userTokenClient() {
    return this.createUserTokenClient({});
  }
}

describe("KbCloudAdapter", () => {
  it("takes the Bot Framework token service and scope from the cloud profile", async () => {
    const create = vi
      .spyOn(UserTokenClient, "createClientWithScope")
      .mockResolvedValue({} as UserTokenClient);
    const config = loadBotConfig({ ...ENV, AZURE_CLOUD: "usgovernment" });
    await new Probe(
      botAuthConfig(config),
      config.botFramework,
    ).userTokenClient();
    expect(create).toHaveBeenCalledWith(
      config.botFramework.tokenService,
      null,
      "https://api.botframework.us",
      undefined,
    );
  });
});
