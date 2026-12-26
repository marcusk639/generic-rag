import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

// The shared Graph token provider (secret, certificate or managed identity)
// is tested in @rag/connectors; here it hands back a fixed token.
const tokens = vi.hoisted(() => ({
  creds: [] as unknown[],
  scopes: [] as string[],
}));
vi.mock("@rag/connectors/microsoft", () => ({
  createTokenProvider: (creds: unknown) => {
    tokens.creds.push(creds);
    return async (scope: string) => {
      tokens.scopes.push(scope);
      return "fake-graph-token";
    };
  },
}));

import { resolveOidByEmail, isUserInGroup } from "./graph-client";

beforeEach(() => {
  fetchMock.mockReset();
  tokens.creds.length = 0;
  tokens.scopes.length = 0;
  process.env.MS_TENANT_ID = "test-tenant";
  process.env.MS_CLIENT_ID = "test-client";
  process.env.MS_CLIENT_SECRET = "test-secret";
  delete process.env.MS_AUTH;
});

function respond(responseBody: unknown, responseStatus = 200) {
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify(responseBody), { status: responseStatus }),
  );
}

describe("resolveOidByEmail", () => {
  it("returns the user's oid when found", async () => {
    respond({ id: "aad-oid-123" });
    await expect(resolveOidByEmail("jane@firm.com")).resolves.toBe(
      "aad-oid-123",
    );
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({
      headers: { Authorization: "Bearer fake-graph-token" },
    });
  });

  it("returns null when the user is not found (404)", async () => {
    respond({ error: { message: "not found" } }, 404);
    await expect(resolveOidByEmail("nobody@firm.com")).resolves.toBeNull();
  });

  it("throws on unexpected error statuses", async () => {
    respond({ error: { message: "forbidden" } }, 403);
    await expect(resolveOidByEmail("jane@firm.com")).rejects.toThrow(
      "Graph user lookup failed: 403",
    );
  });
});

describe("isUserInGroup", () => {
  // Real Graph contract (verified against Microsoft's live v1.0 docs):
  // POST /users/{id}/checkMemberGroups with { groupIds: [...] } (max 20)
  // returns { value: string[] } — the subset of the requested groupIds the
  // user actually belongs to.

  it("returns true when checkMemberGroups reports the group in its value array", async () => {
    respond({ value: ["group-id-1"] });
    await expect(isUserInGroup("aad-oid-123", "group-id-1")).resolves.toBe(
      true,
    );
  });

  it("returns false when checkMemberGroups' value array omits the group", async () => {
    respond({ value: [] });
    await expect(isUserInGroup("aad-oid-123", "group-id-1")).resolves.toBe(
      false,
    );
  });

  it("sends a POST request with the single groupId in the request body", async () => {
    respond({ value: ["group-id-1"] });
    await isUserInGroup("aad-oid-123", "group-id-1");
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "https://graph.microsoft.com/v1.0/users/aad-oid-123/checkMemberGroups",
    );
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ groupIds: ["group-id-1"] }),
    });
  });

  it("throws on a non-ok response", async () => {
    respond({ error: { message: "bad request" } }, 400);
    await expect(isUserInGroup("aad-oid-123", "group-id-1")).rejects.toThrow(
      "Graph group membership check failed: 400",
    );
  });
});

describe("Graph credentials", () => {
  it("builds the shared provider from MS_* and asks for the Graph scope", async () => {
    respond({ id: "x" });
    await resolveOidByEmail("a@firm.com");
    expect(tokens.creds[0]).toMatchObject({
      tenantId: "test-tenant",
      clientId: "test-client",
      auth: { kind: "secret", clientSecret: "test-secret" },
      tokenExchangeAudience: "api://AzureADTokenExchange",
    });
    expect(tokens.scopes).toEqual(["https://graph.microsoft.com/.default"]);
  });

  it("uses managed identity without a secret", async () => {
    delete process.env.MS_CLIENT_SECRET;
    process.env.MS_AUTH = "managed-identity";
    process.env.MS_MANAGED_IDENTITY_CLIENT_ID = "core-mi";
    respond({ id: "x" });
    await resolveOidByEmail("a@firm.com");
    expect(tokens.creds[0]).toMatchObject({
      auth: { kind: "managed-identity", managedIdentityClientId: "core-mi" },
    });
    delete process.env.MS_MANAGED_IDENTITY_CLIENT_ID;
  });

  it("refuses to call Graph without credentials", async () => {
    delete process.env.MS_CLIENT_SECRET;
    await expect(resolveOidByEmail("a@firm.com")).rejects.toThrow(/MS_AUTH/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
