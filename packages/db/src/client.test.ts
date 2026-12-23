import { describe, expect, it } from "vitest";
import { createDb, createReadOnlyDb, pgSslOption } from "./client.js";

const ENTRA = {
  kind: "entra" as const,
  scope: "https://ossrdbms-aad.database.windows.net/.default",
  managedIdentityClientId: "core-mi",
};
const fakeTokens = () => async () => "token";

describe("createDb connection fields", () => {
  it("builds the pool from discrete fields, never a connectionString", async () => {
    const { pool, close } = createDb("postgresql://u:p@db.example:6543/rag");
    expect(pool.options.connectionString).toBeUndefined();
    expect(pool.options).toMatchObject({
      host: "db.example",
      port: 6543,
      user: "u",
      password: "p",
      database: "rag",
    });
    await close();
  });

  it("passes the Entra token function as the password", async () => {
    const { pool, close } = createDb(
      "postgresql://id-rag-core@db.example/rag",
      {
        auth: ENTRA,
        tokenSource: fakeTokens,
      },
    );
    expect(typeof pool.options.password).toBe("function");
    await expect(
      (pool.options.password as () => Promise<string>)(),
    ).resolves.toBe("token");
    await close();
  });

  it("an explicit DATABASE_SSL applies unless the URL sets sslmode", async () => {
    const plain = createDb("postgresql://u:p@h/db", {
      ssl: { rejectUnauthorized: true },
    });
    expect(plain.pool.options.ssl).toEqual({ rejectUnauthorized: true });
    await plain.close();
  });

  it("the read-only pool uses the same fields and auth", async () => {
    const { pool, close } = createReadOnlyDb(
      "postgresql://id-rag-core@db.example/rag",
      { auth: ENTRA, tokenSource: fakeTokens },
    );
    expect(pool.options.connectionString).toBeUndefined();
    expect(typeof pool.options.password).toBe("function");
    expect(pool.options.options).toBe("-c default_transaction_read_only=on");
    await close();
  });
});

describe("pgSslOption", () => {
  it.each([undefined, "", "disable"])(
    "maps %j to no explicit TLS (a URL sslmode still applies)",
    (mode) => {
      expect(pgSslOption(mode)).toBeUndefined();
    },
  );

  it("maps require to TLS with certificate verification", () => {
    expect(pgSslOption("require")).toEqual({ rejectUnauthorized: true });
  });

  it("maps no-verify to TLS without certificate verification", () => {
    expect(pgSslOption("no-verify")).toEqual({ rejectUnauthorized: false });
  });

  // An unknown value used to fall through to "no TLS" silently, so a typo in
  // DATABASE_SSL disabled encryption without any error.
  it.each(["requre", "REQUIRE", "verify-full", "true"])(
    "throws on an invalid value %j instead of silently disabling TLS",
    (mode) => {
      expect(() => pgSslOption(mode)).toThrow(/DATABASE_SSL/);
      expect(() => pgSslOption(mode)).toThrow(/disable, require, no-verify/);
      // The hint for a server with a self-signed certificate.
      expect(() => pgSslOption(mode)).toThrow(/self-signed/);
    },
  );
});
