import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Activity } from "@microsoft/agents-activity";
import {
  UserTokenClient,
  resolveAuthority,
  type AuthConfiguration,
  type ConnectorClient,
} from "@microsoft/agents-hosting";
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

/** A GCC High bot as the Government deploy configures it (E3). */
const GOV_ENV = {
  ...ENV,
  AZURE_CLOUD: "usgovernment",
  M365_CLOUD: "gcchigh",
  BOT_GOV_ACCEPTANCE: "true",
  [BOT_ENV.authType]: "ClientSecret",
  [BOT_ENV.clientSecret]: "test-only-secret",
};

/**
 * The `@azure/msal-node` instance the SDK itself loads, so a prototype spy
 * sees the SDK's real token requests (authority, scopes, MI resource).
 */
interface MsalApp {
  config: { auth: { authority: string } };
}
const sdkRequire = createRequire(
  createRequire(import.meta.url).resolve("@microsoft/agents-hosting"),
);
const msal = sdkRequire("@azure/msal-node") as {
  ConfidentialClientApplication: {
    prototype: {
      acquireTokenByClientCredential(
        this: MsalApp,
        request: { scopes: string[] },
      ): Promise<{ accessToken: string } | null>;
    };
  };
  ManagedIdentityApplication: {
    prototype: {
      acquireToken(request: {
        resource: string;
      }): Promise<{ accessToken: string }>;
    };
  };
};

/** Records each confidential-client token request the SDK makes. */
function spyTokenRequests(): Array<{ authority: string; scopes: string[] }> {
  const calls: Array<{ authority: string; scopes: string[] }> = [];
  vi.spyOn(
    msal.ConfidentialClientApplication.prototype,
    "acquireTokenByClientCredential",
  ).mockImplementation(async function (this: MsalApp, request) {
    calls.push({
      authority: this.config.auth.authority,
      scopes: request.scopes,
    });
    return { accessToken: "bot-framework-token" };
  });
  return calls;
}

afterEach(() => vi.restoreAllMocks());

function connection(auth: AuthConfiguration): AuthConfiguration {
  const conn = auth.connections?.get("serviceConnection");
  if (!conn) throw new Error("no serviceConnection");
  return conn;
}

describe("botAuthConfig", () => {
  it("is one FederatedCredentials connection signed by the edge identity, with no secret", () => {
    const auth = botAuthConfig(loadBotConfig(ENV));
    expect(auth.connectionsMap).toEqual([
      { serviceUrl: "*", connection: "serviceConnection" },
    ]);
    expect([...(auth.connections?.keys() ?? [])]).toEqual([
      "serviceConnection",
    ]);
    const conn = connection(auth);
    expect(conn).toMatchObject({
      clientId: APP,
      tenantId: TENANT,
      authType: "FederatedCredentials",
      federatedClientId: EDGE,
      authorityEndpoint: "https://login.microsoftonline.com",
      scopes: ["https://api.botframework.com"],
      validateIssuer: true,
    });
    expect(conn.clientSecret).toBeUndefined();
    // validateIssuer checks against the SDK's defaults for this tenant.
    expect(conn.issuers).toEqual([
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
      expect(connection(botAuthConfig(loadBotConfig(ENV))).clientId).toBe(APP);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("usgovernment sets AUTHORITY=https://login.microsoftonline.us/<tenant>, SCOPE=https://api.botframework.us and the Government issuers", () => {
    const conn = connection(botAuthConfig(loadBotConfig(GOV_ENV)));
    expect(conn.authorityEndpoint).toBe("https://login.microsoftonline.us");
    // The authority the SDK requests tokens from (and fetches keys from).
    expect(resolveAuthority(conn.authorityEndpoint, conn.tenantId)).toBe(
      `https://login.microsoftonline.us/${TENANT}`,
    );
    expect(conn.scopes).toEqual(["https://api.botframework.us"]);
    expect(conn.issuers).toEqual([
      "https://api.botframework.us",
      `https://sts.windows.net/${TENANT}/`,
      `https://login.microsoftonline.us/${TENANT}/v2.0`,
    ]);
  });
});

class Probe extends KbCloudAdapter {
  userTokenClient() {
    return this.createUserTokenClient({});
  }
  connector(identity: Record<string, unknown>): Promise<ConnectorClient> {
    return this.createConnectorClientWithIdentity(
      identity,
      Activity.fromObject({
        type: "message",
        channelId: "msteams",
        serviceUrl: "https://smba.infra.gov.teams.microsoft.us/amer/",
        conversation: { id: "c1" },
        from: { id: "u1" },
        recipient: { id: APP },
      }),
    );
  }
}

function probe(env: Record<string, string>): Probe {
  const config = loadBotConfig(env);
  return new Probe(botAuthConfig(config), config.botFramework);
}

describe("KbCloudAdapter", () => {
  it("usgovernment: the token service is the profile's (TOKEN_SERVICE_ENDPOINT) with the Government scope", async () => {
    const create = vi
      .spyOn(UserTokenClient, "createClientWithScope")
      .mockResolvedValue({} as UserTokenClient);
    await probe(GOV_ENV).userTokenClient();
    expect(create).toHaveBeenCalledWith(
      "https://tokengcch.botframework.azure.us",
      null,
      "https://api.botframework.us",
      undefined,
    );
  });

  it("a commercial bot keeps the SDK's commercial token service and scope", async () => {
    const create = vi
      .spyOn(UserTokenClient, "createClientWithScope")
      .mockResolvedValue({} as UserTokenClient);
    await probe(ENV).userTokenClient();
    expect(create).toHaveBeenCalledWith(
      "https://api.botframework.com",
      null,
      "https://api.botframework.com",
      undefined,
    );
  });

  it("usgovernment: replies to the channel use a token for api.botframework.us from the Government authority", async () => {
    const calls = spyTokenRequests();
    await probe(GOV_ENV).connector({ aud: APP });
    expect(calls).toEqual([
      {
        authority: `https://login.microsoftonline.us/${TENANT}`,
        scopes: ["https://api.botframework.us/.default"],
      },
    ]);
  });

  it("a commercial bot signs replies through the edge identity for api.botframework.com, authority not doubled", async () => {
    const calls = spyTokenRequests();
    const mi = vi
      .spyOn(msal.ManagedIdentityApplication.prototype, "acquireToken")
      .mockResolvedValue({ accessToken: "mi-assertion" });
    await probe(ENV).connector({ aud: APP });
    expect(calls).toEqual([
      {
        authority: `https://login.microsoftonline.com/${TENANT}`,
        scopes: ["https://api.botframework.com/.default"],
      },
    ]);
    // Agents SDK 1.10.2 always asks the managed identity for the COMMERCIAL
    // token-exchange audience (msalTokenProvider.js fetchExternalToken). A
    // Government app registration only trusts api://AzureADTokenExchangeUSGov,
    // which is why loadBotConfig refuses FederatedCredentials in usgovernment.
    // If an SDK bump changes this, revisit that refusal.
    expect(mi).toHaveBeenCalledWith(
      expect.objectContaining({ resource: "api://AzureADTokenExchange" }),
    );
  });

  it("a caller that names its app id keeps it as the reply scope", async () => {
    const calls = spyTokenRequests();
    const other = "00000000-0000-0000-0000-0000000000ff";
    await probe(GOV_ENV).connector({ aud: APP, azp: other });
    expect(calls[0]?.scopes).toEqual([`${other}/.default`]);
  });
});
