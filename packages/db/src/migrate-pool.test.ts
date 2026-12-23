import { beforeEach, describe, expect, it, vi } from "vitest";

// Record the options the migration pool is built with; every query fails fast
// so applyMigrations rejects without a database.
const pools = vi.hoisted(() => ({ opts: [] as Record<string, unknown>[] }));

vi.mock("pg", () => {
  class Pool {
    constructor(opts: Record<string, unknown>) {
      pools.opts.push(opts);
    }
    async query(): Promise<never> {
      throw new Error("no database in this test");
    }
    async connect(): Promise<never> {
      throw new Error("no database in this test");
    }
    async end(): Promise<void> {}
  }
  return { default: { Pool }, Pool };
});

const { applyMigrations, main } = await import("./migrate.js");

const URL = "postgres://u:p@localhost:5432/db";
/** The discrete fields resolvePgConnection derives from URL. */
const FIELDS = {
  host: "localhost",
  port: 5432,
  user: "u",
  password: "p",
  database: "db",
};

describe("applyMigrations pool options", () => {
  beforeEach(() => {
    pools.opts.length = 0;
  });

  // U4-SSL: the migration pool (run as the worker's pre-deploy step) used to ignore
  // DATABASE_SSL even when the app pool honoured it.
  it("builds the pool with the given ssl option and the unchanged max of 2", async () => {
    await expect(
      applyMigrations(URL, { ssl: { rejectUnauthorized: false } }),
    ).rejects.toThrow(/no database/);
    expect(pools.opts).toEqual([
      { ...FIELDS, max: 2, ssl: { rejectUnauthorized: false } },
    ]);
  });

  // main() is what rag-worker's pre-deploy step runs; pin that it actually
  // reads DATABASE_SSL from the environment it is given.
  it("main passes DATABASE_SSL from the environment to the migration pool", async () => {
    await expect(
      main({ DATABASE_URL: URL, DATABASE_SSL: "no-verify" }),
    ).rejects.toThrow(/no database/);
    expect(pools.opts).toEqual([
      { ...FIELDS, max: 2, ssl: { rejectUnauthorized: false } },
    ]);
  });

  it("main rejects an invalid DATABASE_SSL before opening any pool", async () => {
    await expect(
      main({ DATABASE_URL: URL, DATABASE_SSL: "bogus" }),
    ).rejects.toThrow(/invalid DATABASE_SSL/);
    expect(pools.opts).toEqual([]);
  });

  it("keeps the one-argument call working with no ssl key (e2e callers)", async () => {
    await expect(applyMigrations(URL)).rejects.toThrow(/no database/);
    expect(pools.opts).toEqual([{ ...FIELDS, max: 2 }]);
    expect(pools.opts[0]).not.toHaveProperty("connectionString");
  });

  it("main with DATABASE_AUTH=entra connects with a token password and no URL password", async () => {
    await expect(
      main({
        DATABASE_URL: "postgres://id-rag-core@db.example:5432/rag",
        DATABASE_AUTH: "entra",
        AZURE_CLIENT_ID: "core-mi",
      }),
    ).rejects.toThrow(/no database/);
    expect(pools.opts[0]).toMatchObject({ user: "id-rag-core", max: 2 });
    expect(typeof pools.opts[0]?.password).toBe("function");
  });

  it("main rejects malformed DATABASE_ENTRA_ROLES before opening any pool", async () => {
    await expect(
      main({
        DATABASE_URL: "postgres://id-rag-core@db.example:5432/rag",
        DATABASE_AUTH: "entra",
        DATABASE_ENTRA_ROLES: '[{"name":"x"}]',
      }),
    ).rejects.toThrow(/DATABASE_ENTRA_ROLES/);
    expect(pools.opts).toEqual([]);
  });
});
