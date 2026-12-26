import { afterEach, describe, expect, it, vi } from "vitest";

const created = vi.hoisted(() => ({ opts: [] as unknown[] }));

vi.mock("@rag/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rag/db")>();
  return {
    ...actual, // the real pgSslOption, so validation is exercised
    createDb: (_url: string, opts: unknown) => {
      created.opts.push(opts);
      return { db: {}, close: async () => {} };
    },
  };
});

const { getWebDb } = await import("./db");

function reset(env: Record<string, string>) {
  delete (globalThis as { __ragWebDb?: unknown }).__ragWebDb;
  created.opts.length = 0;
  vi.stubEnv("DATABASE_URL", "postgres://u:p@h:5432/d");
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
}

afterEach(() => {
  vi.unstubAllEnvs();
  delete (globalThis as { __ragWebDb?: unknown }).__ragWebDb;
});

describe("getWebDb DATABASE_SSL handling", () => {
  it("passes a valid DATABASE_SSL through to the pool", () => {
    reset({ DATABASE_SSL: "no-verify" });
    getWebDb();
    expect(created.opts[0]).toMatchObject({
      max: 5,
      ssl: { rejectUnauthorized: false },
    });
  });

  // U4-SSL: an invalid value used to be cast through and silently mean "no
  // TLS". It must now fail closed on first use, with the DATABASE_SSL error.
  it("throws on an invalid DATABASE_SSL instead of connecting without TLS", () => {
    reset({ DATABASE_SSL: "requre" });
    expect(() => getWebDb()).toThrow(/invalid DATABASE_SSL/);
    expect(created.opts).toEqual([]);
  });
});

describe("getWebDb DATABASE_AUTH handling", () => {
  it("connects with the edge identity's Entra token when DATABASE_AUTH=entra", () => {
    reset({ DATABASE_AUTH: "entra", AZURE_CLIENT_ID: "edge-mi" });
    getWebDb();
    expect(created.opts[0]).toMatchObject({
      auth: {
        kind: "entra",
        scope: "https://ossrdbms-aad.database.windows.net/.default",
        managedIdentityClientId: "edge-mi",
      },
    });
  });

  it("defaults to password auth", () => {
    reset({});
    getWebDb();
    expect(created.opts[0]).toMatchObject({ auth: { kind: "password" } });
  });
});
