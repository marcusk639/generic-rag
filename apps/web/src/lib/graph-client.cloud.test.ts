import { afterEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

afterEach(() => {
  delete process.env.M365_CLOUD;
  fetchMock.mockReset();
});

async function freshClient(cloud?: string) {
  vi.resetModules();
  process.env.MS_TENANT_ID = "test-tenant";
  process.env.MS_CLIENT_ID = "test-client";
  process.env.MS_CLIENT_SECRET = "test-secret";
  if (cloud) process.env.M365_CLOUD = cloud;
  fetchMock
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: "t", expires_in: 3600 })),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify({ value: ["g"] })));
  return import("./graph-client");
}

describe("graph-client — cloud profile", () => {
  it("checkMemberGroups posts to graph.microsoft.us", async () => {
    const { isUserInGroup } = await freshClient("gcchigh");
    await expect(isUserInGroup("oid-1", "g")).resolves.toBe(true);
    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0]!;
    expect(tokenUrl).toBe(
      "https://login.microsoftonline.us/test-tenant/oauth2/v2.0/token",
    );
    expect(String((tokenInit as RequestInit).body)).toContain(
      encodeURIComponent("https://graph.microsoft.us/.default"),
    );
    expect(fetchMock.mock.calls[1]![0]).toBe(
      "https://graph.microsoft.us/v1.0/users/oid-1/checkMemberGroups",
    );
  });

  it("defaults to commercial Graph", async () => {
    const { isUserInGroup } = await freshClient();
    await isUserInGroup("oid-1", "g");
    expect(fetchMock.mock.calls[1]![0]).toBe(
      "https://graph.microsoft.com/v1.0/users/oid-1/checkMemberGroups",
    );
  });

  it("refuses an unknown M365_CLOUD", async () => {
    const { isUserInGroup } = await freshClient("gov");
    await expect(isUserInGroup("oid-1", "g")).rejects.toThrow(/M365_CLOUD/);
  });
});
