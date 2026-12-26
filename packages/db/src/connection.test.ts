import { describe, expect, it } from "vitest";
import pg from "pg";
import {
  databaseAuthFor,
  databaseAuthFromEnv,
  resolvePgConnection,
  type TokenSource,
} from "./connection.js";

describe("databaseAuthFromEnv", () => {
  it("defaults to password", () => {
    expect(databaseAuthFromEnv({})).toEqual({ kind: "password" });
  });

  it("reads DATABASE_AUTH, AZURE_CLOUD and AZURE_CLIENT_ID", () => {
    expect(
      databaseAuthFromEnv({
        DATABASE_AUTH: "entra",
        AZURE_CLOUD: "usgovernment",
        AZURE_CLIENT_ID: "edge-mi",
      }),
    ).toEqual({
      kind: "entra",
      scope: "https://ossrdbms-aad.database.usgovcloudapi.net/.default",
      managedIdentityClientId: "edge-mi",
    });
  });

  it.each([
    [{ DATABASE_AUTH: "aad" }, /DATABASE_AUTH/],
    [{ DATABASE_AUTH: "entra", AZURE_CLOUD: "usgov" }, /AZURE_CLOUD/],
  ])("refuses %j", (env, message) => {
    expect(() => databaseAuthFromEnv(env)).toThrow(message);
  });
});

describe("databaseAuthFor", () => {
  it("password needs nothing else", () => {
    expect(databaseAuthFor("password", "public", "mi")).toEqual({
      kind: "password",
    });
  });

  it("entra takes the cloud's Postgres scope and the workload identity", () => {
    expect(databaseAuthFor("entra", "usgovernment", "core-mi")).toEqual({
      kind: "entra",
      scope: "https://ossrdbms-aad.database.usgovcloudapi.net/.default",
      managedIdentityClientId: "core-mi",
    });
  });
});

const SCOPE = "https://ossrdbms-aad.database.windows.net/.default";

/** A fake managed-identity token source: counts calls, records scopes. */
function fakeTokens() {
  const calls: { clientId: string | undefined; scope: string }[] = [];
  let n = 0;
  const source: TokenSource = (clientId, scope) => async () => {
    calls.push({ clientId, scope });
    n += 1;
    return `token-${n}`;
  };
  return { source, calls };
}

describe("pg behaviour the design depends on", () => {
  it("pg discards a password function when connectionString is also set", () => {
    const client = new pg.Client({
      connectionString: "postgres://u@h/db",
      password: async () => "t",
    });
    expect(client.password).toBeNull();
  });
});

describe("resolvePgConnection", () => {
  it("resolvePgConnection never returns connectionString and maps user/host/port/database from the URL", () => {
    const c = resolvePgConnection(
      "postgresql://rag%40x:p%40ss@db.example:6543/rag",
      { kind: "password" },
    );
    expect(c).not.toHaveProperty("connectionString");
    expect(c).toMatchObject({
      host: "db.example",
      port: 6543,
      user: "rag@x",
      database: "rag",
      password: "p@ss",
    });
  });

  it("defaults the port to 5432", () => {
    expect(
      resolvePgConnection("postgresql://u:p@h/db", { kind: "password" }).port,
    ).toBe(5432);
  });

  it("keeps a URL sslmode as the TLS setting (it has always overridden DATABASE_SSL)", () => {
    const c = resolvePgConnection("postgresql://u:p@h/db?sslmode=no-verify", {
      kind: "password",
    });
    expect(c.ssl).toEqual({ rejectUnauthorized: false });
  });

  it("entra password callback requests the configured scope on every call", async () => {
    const tokens = fakeTokens();
    const c = resolvePgConnection(
      "postgresql://id-rag-core@db.example/rag",
      { kind: "entra", scope: SCOPE, managedIdentityClientId: "core-mi" },
      { tokenSource: tokens.source },
    );
    expect(typeof c.password).toBe("function");
    const password = c.password as () => Promise<string>;
    await expect(password()).resolves.toBe("token-1");
    await expect(password()).resolves.toBe("token-2");
    expect(tokens.calls).toEqual([
      { clientId: "core-mi", scope: SCOPE },
      { clientId: "core-mi", scope: SCOPE },
    ]);
    expect(c.user).toBe("id-rag-core");
  });

  it("entra refuses a DATABASE_URL that still carries a password", () => {
    expect(() =>
      resolvePgConnection(
        "postgresql://id-rag-core:leftover@db.example/rag",
        { kind: "entra", scope: SCOPE },
        { tokenSource: fakeTokens().source },
      ),
    ).toThrow(/DATABASE_AUTH=entra.*password/);
  });

  it("entra refuses a DATABASE_URL without a user (the Entra role name)", () => {
    expect(() =>
      resolvePgConnection(
        "postgresql://db.example/rag",
        { kind: "entra", scope: SCOPE },
        { tokenSource: fakeTokens().source },
      ),
    ).toThrow(/role/);
  });

  it("never echoes the URL in an error", () => {
    try {
      resolvePgConnection("not a url with secret-pass", { kind: "password" });
      expect.unreachable();
    } catch (err) {
      expect(String(err)).not.toContain("secret-pass");
    }
  });
});
