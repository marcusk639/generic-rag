import { describe, expect, it, vi } from "vitest";
import { graphEndpoints, loadConfig } from "@rag/core";

const connectors = vi.hoisted(() => ({
  createTokenProvider: vi.fn(() => async () => "t"),
  createGraphGroupResolver: vi.fn(() => ({ resolve: vi.fn() })),
}));
vi.mock("@rag/connectors/microsoft", () => connectors);

import { buildGroupResolver } from "./group-resolver.js";

const TENANT = "72f988bf-86f1-41af-91ab-2d7cd011db47";
const ENV = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  EMBEDDING_PROVIDER: "gemini",
  API_TOKENS: "tok1",
  MS_TENANT_ID: TENANT,
  MS_CLIENT_ID: "graph-app",
  MS_CLIENT_SECRET: "s",
} as NodeJS.ProcessEnv;

describe("buildGroupResolver", () => {
  it("is undefined while ACL_ENFORCEMENT is off", () => {
    expect(buildGroupResolver(loadConfig({ ...ENV }))).toBeUndefined();
    expect(connectors.createGraphGroupResolver).not.toHaveBeenCalled();
  });

  it("builds a Graph resolver for the configured cloud and cache", () => {
    const resolver = buildGroupResolver(
      loadConfig({
        ...ENV,
        ACL_ENFORCEMENT: "true",
        ACL_GROUP_CACHE_SECONDS: "120",
        M365_CLOUD: "gcchigh",
        AZURE_CLOUD: "usgovernment",
      }),
    );
    expect(resolver).toBeDefined();
    expect(connectors.createTokenProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        clientId: "graph-app",
        endpoints: graphEndpoints("gcchigh"),
      }),
    );
    expect(connectors.createGraphGroupResolver).toHaveBeenCalledWith(
      expect.any(Function),
      graphEndpoints("gcchigh"),
      { cacheSeconds: 120, tenantId: TENANT },
    );
  });
});
