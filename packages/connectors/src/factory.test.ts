import { describe, expect, it } from "vitest";
import type { Logger } from "pino";
import { graphEndpoints, ValidationError } from "@rag/core";
import { createConnector } from "./factory.js";

const noop = () => undefined;
const LOGGER = {
  info: noop,
  warn: noop,
  error: noop,
  debug: noop,
  child: () => LOGGER,
} as unknown as Logger;

const microsoft = (tenantId: string) => ({
  tenantId,
  clientId: "c",
  auth: { kind: "secret" as const, clientSecret: "s" },
  endpoints: graphEndpoints("commercial"),
  tokenExchangeAudience: "api://AzureADTokenExchange",
});

describe("createConnector (sharepoint permissions)", () => {
  it("passes the source's enforcePermissions through as readPermissions", () => {
    // The connector refuses permission reads without a GUID tenant, so the
    // refusal proves the flag reached it.
    expect(() =>
      createConnector(
        {
          id: "s1",
          kind: "sharepoint",
          config: { siteId: "x", enforcePermissions: true },
        },
        { microsoft: microsoft("contoso.onmicrosoft.com") },
        LOGGER,
      ),
    ).toThrow(ValidationError);
    expect(() =>
      createConnector(
        { id: "s1", kind: "sharepoint", config: { siteId: "x" } },
        { microsoft: microsoft("contoso.onmicrosoft.com") },
        LOGGER,
      ),
    ).not.toThrow();
  });

  it("builds an enforcing connector when the tenant is a GUID", () => {
    const connector = createConnector(
      {
        id: "s1",
        kind: "sharepoint",
        config: { siteId: "x", enforcePermissions: true },
      },
      { microsoft: microsoft("11111111-1111-4111-8111-111111111111") },
      LOGGER,
    );
    expect(typeof connector.readAcl).toBe("function");
  });
});
