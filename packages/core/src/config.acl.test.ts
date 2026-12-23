import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const TENANT = "72f988bf-86f1-41af-91ab-2d7cd011db47";

const BASE_ENV = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  EMBEDDING_PROVIDER: "gemini",
  API_TOKENS: "tok1",
} as NodeJS.ProcessEnv;

const GRAPH_ENV = {
  ...BASE_ENV,
  MS_TENANT_ID: TENANT,
  MS_CLIENT_ID: "graph-app",
  MS_CLIENT_SECRET: "s",
} as NodeJS.ProcessEnv;

describe("loadConfig — per-document ACL enforcement (ACL_*)", () => {
  it("is off with a 300 s group cache by default", () => {
    expect(loadConfig({ ...BASE_ENV }).acl).toEqual({
      enabled: false,
      groupCacheSeconds: 300,
      refreshCron: "*/30 * * * *",
      refreshTz: "UTC",
    });
  });

  it("turns on with ACL_ENFORCEMENT=true and Graph credentials", () => {
    expect(
      loadConfig({
        ...GRAPH_ENV,
        ACL_ENFORCEMENT: "true",
        ACL_GROUP_CACHE_SECONDS: "900",
      }).acl,
    ).toMatchObject({ enabled: true, groupCacheSeconds: 900 });
  });

  it("refuses a value other than true or false", () => {
    expect(() => loadConfig({ ...GRAPH_ENV, ACL_ENFORCEMENT: "yes" })).toThrow(
      /ACL_ENFORCEMENT/,
    );
  });

  it("refuses a group cache longer than 900 s", () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, ACL_GROUP_CACHE_SECONDS: "901" }),
    ).toThrow();
  });

  it("refuses a group cache shorter than 30 s (MCP sessions are retired at that age)", () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, ACL_GROUP_CACHE_SECONDS: "29" }),
    ).toThrow();
  });

  it("refuses a non-integer group cache", () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, ACL_GROUP_CACHE_SECONDS: "1.5" }),
    ).toThrow();
  });

  it("refuses ACL_ENFORCEMENT=true without Microsoft Graph credentials", () => {
    expect(() => loadConfig({ ...BASE_ENV, ACL_ENFORCEMENT: "true" })).toThrow(
      /ACL_ENFORCEMENT=true requires Microsoft Graph credentials/,
    );
  });

  it("refuses ACL_ENFORCEMENT=true when MS_TENANT_ID is not a GUID", () => {
    expect(() =>
      loadConfig({
        ...GRAPH_ENV,
        MS_TENANT_ID: "contoso.onmicrosoft.com",
        ACL_ENFORCEMENT: "true",
      }),
    ).toThrow(/MS_TENANT_ID/);
  });

  it("reads the ACL refresh schedule from ACL_REFRESH_CRON and ACL_REFRESH_TZ", () => {
    expect(
      loadConfig({
        ...BASE_ENV,
        ACL_REFRESH_CRON: "0 */2 * * *",
        ACL_REFRESH_TZ: "Europe/Berlin",
      }).acl,
    ).toMatchObject({ refreshCron: "0 */2 * * *", refreshTz: "Europe/Berlin" });
  });

  it("treats an empty ACL_REFRESH_CRON as unset", () => {
    expect(
      loadConfig({ ...BASE_ENV, ACL_REFRESH_CRON: "" }).acl.refreshCron,
    ).toBe("*/30 * * * *");
  });

  it.each(["*/30 * * *", "* * * * * *", "every 30 minutes"])(
    "refuses ACL_REFRESH_CRON %j (not a 5-field crontab)",
    (cron) => {
      expect(() => loadConfig({ ...BASE_ENV, ACL_REFRESH_CRON: cron })).toThrow(
        /refreshCron/,
      );
    },
  );

  it("refuses an ACL_REFRESH_TZ that is not an IANA time zone", () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, ACL_REFRESH_TZ: "Mars/Olympus" }),
    ).toThrow(/refreshTz/);
  });
});
