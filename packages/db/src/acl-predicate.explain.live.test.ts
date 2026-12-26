import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import pg from "pg";
import { aclPredicate } from "./acl-enforcement.js";
import { createDb, type Db } from "./client.js";
import { applyMigrations } from "./migrate.js";
import { createSource } from "./queries.js";

/**
 * DB-backed: the JSON-array form of `aclPredicate` must still let Postgres
 * probe `document_acl_entries` through its primary key / principal index for a
 * caller with ~1,000 principals, not scan the table. Skipped without
 * TEST_DATABASE_URL; runs in a database of its own.
 */
const URL_ = process.env.TEST_DATABASE_URL;
const maybe = URL_ ? describe : describe.skip;

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  Plans?: PlanNode[];
};

function nodes(n: PlanNode): PlanNode[] {
  return [n, ...(n.Plans ?? []).flatMap(nodes)];
}

maybe("aclPredicate query plan (live Postgres)", () => {
  const dbName = `acl_explain_${randomUUID().slice(0, 8)}`;
  let admin: pg.Client;
  let db: Db;
  let close: () => Promise<void>;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: URL_ });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new globalThis.URL(URL_!);
    url.pathname = `/${dbName}`;
    await applyMigrations(url.toString());
    ({ db, close } = createDb(url.toString()));
    const sourceId = (
      await createSource(db, { kind: "sharepoint", name: "s", config: {} })
    ).id;
    // 20,000 document-mode documents, three entries each.
    await db.execute(sql`
      INSERT INTO documents (source_id, external_id, title, mime_type,
                             content_hash, metadata, markdown, acl_mode)
      SELECT ${sourceId}, 'd' || g, 't', 'text/plain', 'h' || g, '{}'::jsonb,
             'x', 'document'
      FROM generate_series(1, 20000) g`);
    await db.execute(sql`
      INSERT INTO document_acl_entries (document_id, principal)
      SELECT d.id, 'user:' || lpad((g * 7 + n)::text, 8, '0')
      FROM (SELECT id, row_number() OVER () AS g FROM documents) d,
           generate_series(1, 3) n`);
    await db.execute(sql`ANALYZE documents`);
    await db.execute(sql`ANALYZE document_acl_entries`);
  });

  afterAll(async () => {
    await close?.();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it("probes document_acl_entries through an index for 1,000 principals", async () => {
    const principals = Array.from(
      { length: 1000 },
      (_, i) => `user:${String(i * 13).padStart(8, "0")}`,
    );
    const result = await db.execute<{ "QUERY PLAN": PlanNode[] }>(
      sql`EXPLAIN (FORMAT JSON)
          SELECT doc.id FROM documents doc
          WHERE true ${aclPredicate(principals)}`,
    );
    const plan = result.rows[0]!["QUERY PLAN"][0] as unknown as {
      Plan: PlanNode;
    };
    const onEntries = nodes(plan.Plan).filter(
      (n) => n["Relation Name"] === "document_acl_entries",
    );
    expect(onEntries.length).toBeGreaterThan(0);
    for (const n of onEntries) {
      expect(n["Node Type"], JSON.stringify(plan.Plan)).not.toBe("Seq Scan");
      expect(n["Node Type"]).toMatch(/Index/);
    }
  });
});
