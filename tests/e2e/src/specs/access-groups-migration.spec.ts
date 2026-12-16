import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import {
  applyMigrations,
  createDb,
  groupRoutedGrantsForSource,
  resolveSharedSourceIdsForUsers,
  resolveSourceIdsForUser,
  type Db,
} from "@rag/db";
import { assertDestructiveTestTarget } from "../helpers/db.js";
import { env } from "../env.js";

/**
 * Migration 0025 renames the client-assignment tables to access groups. This
 * spec proves an EXISTING deployment keeps exactly the access it had:
 *
 *   1. a scratch database is migrated only up to 0024 (the last pre-rename
 *      migration), from a copy of the migrations folder with a truncated
 *      journal;
 *   2. it is seeded through the OLD table names, with active and revoked
 *      memberships, a duplicated source assignment, a group with no members,
 *      a member of a group with no sources, and direct grants;
 *   3. it is migrated to head with the production `applyMigrations`;
 *   4. every user's scope is asserted against the values the pre-rename code
 *      resolved for the same seed (captured by running the 0024-era
 *      `resolveSourceIdsForUser` before this change).
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);
const LAST_PRE_RENAME = "0024_audit_log_screened_out";

const S = (n: number) => `00000000-0000-0000-0000-00000000000${n}`;

const SEED = `
INSERT INTO sources (id, kind, name, config) VALUES
 ('${S(1)}','custom','s1','{}'), ('${S(2)}','custom','s2','{}'),
 ('${S(3)}','custom','s3','{}'), ('${S(4)}','custom','s4','{}'),
 ('${S(5)}','custom','s5','{}'), ('${S(6)}','custom','s6','{}');
INSERT INTO source_client_assignments (source_id, client_id) VALUES
 ('${S(1)}','acme'), ('${S(2)}','acme'), ('${S(2)}','acme'),
 ('${S(3)}','smithco'), ('${S(6)}','smithco'),
 ('${S(4)}','orphan-no-members');
INSERT INTO staff_client_assignments (user_id, client_id, granted_by, revoked_at) VALUES
 ('u1','acme','adm',NULL), ('u1','smithco','adm',now()),
 ('u2','smithco','adm',NULL), ('u2','acme','adm',NULL),
 ('u3','acme','adm',now()), ('u5','members-no-sources','adm',NULL);
INSERT INTO staff_source_assignments (user_id, source_id, granted_by, revoked_at) VALUES
 ('u3','${S(5)}','adm',NULL), ('u1','${S(5)}','adm',now()),
 ('u2','${S(1)}','adm',NULL);
`;

function scratchUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

describe("E2E: migration 0025 keeps every existing grant", () => {
  const dbName = `rag_upgrade_0025_${process.pid}`;
  const url = scratchUrl(env.databaseUrl, dbName);
  let admin: pg.Client;
  let workDir: string;
  let db: Db;
  let close: () => Promise<void>;
  let before: { members: unknown[]; sources: unknown[] };

  beforeAll(async () => {
    assertDestructiveTestTarget(env.databaseUrl);
    admin = new pg.Client({ connectionString: env.databaseUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);

    // 1. Migrate to 0024 only.
    workDir = await mkdtemp(join(tmpdir(), "rag-0025-"));
    await cp(MIGRATIONS, workDir, { recursive: true });
    const journalPath = join(workDir, "meta", "_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
      entries: { tag: string }[];
    };
    const cut = journal.entries.findIndex((e) => e.tag === LAST_PRE_RENAME);
    expect(cut).toBeGreaterThan(0);
    journal.entries = journal.entries.slice(0, cut + 1);
    await writeFile(journalPath, JSON.stringify(journal));

    const pool = new pg.Pool({ connectionString: url, max: 1 });
    try {
      await pool.query(await readFile(join(workDir, "0000_init.sql"), "utf8"));
      await migrate(drizzle(pool), { migrationsFolder: workDir });
      // 2. Seed through the pre-rename table names.
      await pool.query(SEED);
      const members = await pool.query(
        `SELECT id, user_id, client_id AS group_id, granted_at, granted_by, revoked_at
         FROM staff_client_assignments ORDER BY id`,
      );
      const sources = await pool.query(
        `SELECT id, source_id, client_id AS group_id, created_at AS granted_at
         FROM source_client_assignments ORDER BY id`,
      );
      before = { members: members.rows, sources: sources.rows };
    } finally {
      await pool.end();
    }

    // 3. Migrate to head exactly as production does.
    await applyMigrations(url);
    ({ db, close } = createDb(url, { max: 2 }));
  });

  afterAll(async () => {
    await close?.();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin?.end();
    if (workDir) await rm(workDir, { recursive: true, force: true });
  });

  it("resolves every user's scope exactly as before the rename", async () => {
    const scope = async (u: string) =>
      (await resolveSourceIdsForUser(db, u)).sort();
    expect(await scope("u1")).toEqual([S(1), S(2)]);
    expect(await scope("u2")).toEqual([S(1), S(2), S(3), S(6)]);
    expect(await scope("u3")).toEqual([S(5)]);
    expect(await scope("u4")).toEqual([]);
    expect(await scope("u5")).toEqual([]);

    const shared = async (us: string[]) =>
      (await resolveSharedSourceIdsForUsers(db, us)).sort();
    expect(await shared(["u1", "u2"])).toEqual([S(1), S(2)]);
    expect(await shared(["u2", "u3"])).toEqual([]);
    expect(await shared(["u4"])).toEqual([]);

    expect(await groupRoutedGrantsForSource(db, "u2", S(2))).toEqual(["acme"]);
    expect(await groupRoutedGrantsForSource(db, "u1", S(3))).toEqual([]);
    expect(await groupRoutedGrantsForSource(db, "u3", S(1))).toEqual([]);
  });

  it("keeps every row, id and timestamp; renames without drop/create", async () => {
    const pool = new pg.Pool({ connectionString: url, max: 1 });
    try {
      const members = await pool.query(
        `SELECT id, user_id, group_id, granted_at, granted_by, revoked_at
         FROM access_group_members ORDER BY id`,
      );
      expect(members.rows).toEqual(before.members);
      const sources = await pool.query(
        `SELECT id, source_id, group_id, granted_at
         FROM access_group_sources ORDER BY id`,
      );
      expect(sources.rows).toEqual(before.sources);

      // The duplicated (acme, s2) assignment survives as a row, with exactly
      // one copy left active.
      const dup = await pool.query(
        `SELECT count(*)::int AS total,
                count(*) FILTER (WHERE revoked_at IS NULL)::int AS active
         FROM access_group_sources WHERE group_id = 'acme' AND source_id = $1`,
        [S(2)],
      );
      expect(dup.rows[0]).toEqual({ total: 2, active: 1 });

      // Every distinct legacy client id became a group, named after itself.
      const groups = await pool.query(
        `SELECT id, name, created_by FROM access_groups ORDER BY id`,
      );
      expect(groups.rows.map((g) => g.id)).toEqual([
        "acme",
        "members-no-sources",
        "orphan-no-members",
        "smithco",
      ]);
      expect(groups.rows.every((g) => g.id === g.name)).toBe(true);

      const oldTables = await pool.query(
        `SELECT to_regclass('staff_client_assignments') AS a,
                to_regclass('source_client_assignments') AS b`,
      );
      expect(oldTables.rows[0]).toEqual({ a: null, b: null });

      // Membership in a group that does not exist is now refused.
      await expect(
        pool.query(
          `INSERT INTO access_group_members (user_id, group_id, granted_by)
           VALUES ('u9', 'never-created', 'adm')`,
        ),
      ).rejects.toThrow(/foreign key/);
    } finally {
      await pool.end();
    }
  });
});
