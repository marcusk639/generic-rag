import { afterEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

const tokens = vi.hoisted(() => ({
  creds: [] as { endpoints?: { authorityHost: string } }[],
  scopes: [] as string[],
}));
vi.mock("@rag/connectors/microsoft", () => ({
  createTokenProvider: (creds: { endpoints?: { authorityHost: string } }) => {
    tokens.creds.push(creds);
    return async (scope: string) => {
      tokens.scopes.push(scope);
      return "t";
    };
  },
}));

afterEach(() => {
  delete process.env.M365_CLOUD;
  delete process.env.AZURE_CLOUD;
  fetchMock.mockReset();
  tokens.creds.length = 0;
  tokens.scopes.length = 0;
});

async function freshClient(env: Record<string, string> = {}) {
  vi.resetModules();
  process.env.MS_TENANT_ID = "test-tenant";
  process.env.MS_CLIENT_ID = "test-client";
  process.env.MS_CLIENT_SECRET = "test-secret";
  Object.assign(process.env, env);
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify({ value: ["g"] })),
  );
  return import("./graph-client");
}

describe("graph-client — cloud profile", () => {
  it("checkMemberGroups posts to graph.microsoft.us", async () => {
    const { isUserInGroup } = await freshClient({ M365_CLOUD: "gcchigh" });
    await expect(isUserInGroup("oid-1", "g")).resolves.toBe(true);
    expect(tokens.creds[0]?.endpoints?.authorityHost).toBe(
      "https://login.microsoftonline.us",
    );
    expect(tokens.scopes).toEqual(["https://graph.microsoft.us/.default"]);
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "https://graph.microsoft.us/v1.0/users/oid-1/checkMemberGroups",
    );
  });

  it("defaults to commercial Graph", async () => {
    const { isUserInGroup } = await freshClient();
    await isUserInGroup("oid-1", "g");
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "https://graph.microsoft.com/v1.0/users/oid-1/checkMemberGroups",
    );
  });

  it("uses the Government federation audience when AZURE_CLOUD=usgovernment", async () => {
    const { isUserInGroup } = await freshClient({
      AZURE_CLOUD: "usgovernment",
      M365_CLOUD: "gcchigh",
    });
    await isUserInGroup("oid-1", "g");
    expect(tokens.creds[0]).toMatchObject({
      tokenExchangeAudience: "api://AzureADTokenExchangeUSGov",
    });
  });

  it("refuses an unknown M365_CLOUD", async () => {
    const { isUserInGroup } = await freshClient({ M365_CLOUD: "gov" });
    await expect(isUserInGroup("oid-1", "g")).rejects.toThrow(/M365_CLOUD/);
  });

  it("refuses an unknown AZURE_CLOUD", async () => {
    const { isUserInGroup } = await freshClient({ AZURE_CLOUD: "usgov" });
    await expect(isUserInGroup("oid-1", "g")).rejects.toThrow(/AZURE_CLOUD/);
  });
});
