import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  delete process.env.M365_CLOUD;
});

async function issuer(cloud?: string): Promise<unknown> {
  vi.resetModules();
  process.env.AUTH_ENTRA_TENANT_ID = "tenant-1";
  process.env.AUTH_ENTRA_CLIENT_ID = "client";
  process.env.AUTH_ENTRA_CLIENT_SECRET = "secret";
  if (cloud) process.env.M365_CLOUD = cloud;
  const { authConfig } = await import("./auth");
  const provider = authConfig.providers[0] as {
    issuer?: string;
    options?: { issuer?: string };
  };
  return provider.options?.issuer ?? provider.issuer;
}

describe("authConfig — cloud profile", () => {
  it("issuer uses login.microsoftonline.us when M365_CLOUD=gcchigh", async () => {
    expect(await issuer("gcchigh")).toBe(
      "https://login.microsoftonline.us/tenant-1/v2.0",
    );
  });

  it("issuer uses login.microsoftonline.com by default", async () => {
    expect(await issuer()).toBe(
      "https://login.microsoftonline.com/tenant-1/v2.0",
    );
  });
});
