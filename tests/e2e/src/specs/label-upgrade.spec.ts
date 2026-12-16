import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { sql } from "drizzle-orm";
import { ADMIN_SCOPE, sanitizeRetrievalResults } from "@rag/core";
import {
  applyMigrations,
  createDb,
  getCurrentPolicy,
  listLabels,
  type Db,
} from "@rag/db";
import { Retriever } from "@rag/rag";
import { FakeConnector, FakeEmbedder, plainTextDoc } from "@rag/test-fixtures";
import { assertDestructiveTestTarget } from "../helpers/db.js";
import { runOneIngestion } from "../helpers/ingestion.js";
import { env } from "../env.js";

/**
 * Migration 0026 replaces the A-D classes with sensitivity labels. An
 * EXISTING deployment must behave exactly as before:
 *
 *   1. a scratch database is migrated only to 0025 (the last pre-label
 *      migration) from a copy of the migrations folder with a truncated
 *      journal, and seeded through the OLD schema: sources of every
 *      data_class, documents stamped A and B (all the old gate ever let in)
 *      plus a pre-classification document with no stamp, each with a chunk;
 *   2. it is migrated to head with the production `applyMigrations`;
 *   3. the same documents are retrievable, URL exposure is unchanged (old
 *      rule: only class A), and new ingestion is admitted or refused exactly
 *      as the old rule did (general/sop/research admitted, client_confidential
 *      refused, an identifier hit refused).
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
const LAST_PRE_LABELS = "0025_access_groups";

const S = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const D = (n: number) => `00000000-0000-4000-8000-0000000000d${n}`;
const URL = (n: number) => `https://example.test/sites/ops/doc-${n}.docx`;
const QUERY = "harbour lighthouse maintenance rota";

/** [doc n, source n, stored docClass (undefined = never stamped)] */
const SEED_DOCS: [number, number, string | undefined][] = [
  [1, 1, "A"], // general
  [2, 2, "A"], // sop
  [3, 3, "B"], // research
  [4, 1, "B"], // general source, document stamped B
  [5, 1, undefined], // pre-classification document
];

function scratchUrl(base: string, name: string): string {
  const url = new globalThis.URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

async function migrateTo(url: string, lastTag: string, workDir: string) {
  await cp(MIGRATIONS, workDir, { recursive: true });
  const journalPath = join(workDir, "meta", "_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
    entries: { tag: string }[];
  };
  const cut = journal.entries.findIndex((e) => e.tag === lastTag);
  expect(cut).toBeGreaterThan(0);
  journal.entries = journal.entries.slice(0, cut + 1);
  await writeFile(journalPath, JSON.stringify(journal));
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await pool.query(await readFile(join(workDir, "0000_init.sql"), "utf8"));
    await migrate(drizzle(pool), { migrationsFolder: workDir });
  } finally {
    await pool.end();
  }
}

async function seedPre0026(url: string) {
  const embedder = new FakeEmbedder();
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await pool.query(`
      INSERT INTO sources (id, kind, name, config, data_class) VALUES
       ('${S(1)}','custom','general','{}','general'),
       ('${S(2)}','custom','sop','{}','sop'),
       ('${S(3)}','custom','research','{}','research'),
       ('${S(4)}','custom','confidential','{}','client_confidential')`);
    for (const [n, source, cls] of SEED_DOCS) {
      const metadata = { url: URL(n), ...(cls ? { docClass: cls } : {}) };
      await pool.query(
        `INSERT INTO documents (id, source_id, external_id, title, mime_type,
           content_hash, metadata, markdown)
         VALUES ($1, $2, $3, $4, 'text/plain', $5, $6::jsonb, $7)`,
        [D(n), S(source), `doc-${n}`, `doc ${n}`, `h${n}`, metadata, QUERY],
      );
      const text = `${QUERY} number ${n}`;
      const vector = (await embedder.embed(text)).vector;
      await pool.query(
        `INSERT INTO chunks (document_id, ordinal, hash, text, token_count,
           embedding, embedding_provider, embedding_model)
         VALUES ($1, 0, $2, $3, 8, $4::vector, $5, $6)`,
        [
          D(n),
          `c${n}`,
          text,
          `[${vector.join(",")}]`,
          embedder.name,
          embedder.model,
        ],
      );
    }
  } finally {
    await pool.end();
  }
}

describe("E2E: migration 0026 keeps an existing deployment's behaviour", () => {
  const dbName = `rag_upgrade_0026_${process.pid}`;
  const url = scratchUrl(env.databaseUrl, dbName);
  let admin: pg.Client;
  let workDir: string;
  let db: Db;
  let close: () => Promise<void>;

  beforeAll(async () => {
    assertDestructiveTestTarget(env.databaseUrl);
    admin = new pg.Client({ connectionString: env.databaseUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    workDir = await mkdtemp(join(tmpdir(), "rag-0026-"));
    await migrateTo(url, LAST_PRE_LABELS, workDir);
    await seedPre0026(url);
    await applyMigrations(url);
    ({ db, close } = createDb(url, { max: 2 }));
  });

  afterAll(async () => {
    await close?.();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin?.end();
    if (workDir) await rm(workDir, { recursive: true, force: true });
  });

  async function search() {
    const retriever = new Retriever(db, new FakeEmbedder(), {
      topK: 20,
      denseWeight: 0.7,
      sparseWeight: 0.3,
      neverAllowLabels: [],
    });
    return sanitizeRetrievalResults(
      await retriever.search({ query: QUERY, topK: 20 }, ADMIN_SCOPE),
    );
  }

  it("seeds the legacy catalogue and a policy equivalent to 'A and B indexed'", async () => {
    const labels = await listLabels(db, { includeRetired: true });
    expect(labels.map((l) => [l.name, l.exposeSourceUrl, l.createdBy])).toEqual(
      [
        ["legacy-a", true, "migration:0026"],
        ["legacy-b", false, "migration:0026"],
        ["legacy-c", false, "migration:0026"],
        ["legacy-d", false, "migration:0026"],
      ],
    );
    const id = (n: string) => labels.find((l) => l.name === n)!.id;
    const policy = await getCurrentPolicy(db);
    expect(policy).toMatchObject({
      version: 1,
      actor: "migration:0026",
      identifierEscalationLabelId: id("legacy-d"),
      termEscalationLabelId: id("legacy-c"),
    });
    expect([...policy!.allowedLabelIds].sort()).toEqual(
      [id("legacy-a"), id("legacy-b")].sort(),
    );
  });

  it("serves exactly the documents it served before", async () => {
    const ids = [...new Set((await search()).map((r) => r.document.id))].sort();
    expect(ids).toEqual(SEED_DOCS.map(([n]) => D(n)).sort());
  });

  it("exposes source URLs exactly as before: only for documents stamped A", async () => {
    const results = await search();
    for (const [n, , cls] of SEED_DOCS) {
      const r = results.find((x) => x.document.id === D(n))!;
      expect(r.document.url, `doc ${n}`).toBe(cls === "A" ? URL(n) : undefined);
      expect(r.document.metadata.url, `doc ${n}`).toBe(
        cls === "A" ? URL(n) : undefined,
      );
    }
  });

  it("admits and refuses new documents exactly as the old class gate did", async () => {
    const ingest = (source: number, id: string, text: string) =>
      runOneIngestion(
        db,
        S(source),
        new FakeConnector([plainTextDoc({ externalId: id, title: id, text })]),
      );
    const outcome = async (id: string) => {
      const r = await db.execute<{ action: string; doc_class: string }>(
        sql`SELECT action, doc_class FROM ingest_log WHERE external_id = ${id}`,
      );
      return r.rows[0];
    };
    await ingest(1, "new-general", "A plain operating note.");
    await ingest(2, "new-sop", "A plain procedure.");
    await ingest(3, "new-research", "A plain research memo.");
    await ingest(4, "new-confidential", "A plain customer letter.");
    await ingest(1, "new-ssn", "Payroll record SSN 123-45-6789.");

    expect(await outcome("new-general")).toEqual({
      action: "ingested",
      doc_class: "legacy-a",
    });
    expect(await outcome("new-sop")).toEqual({
      action: "ingested",
      doc_class: "legacy-a",
    });
    expect(await outcome("new-research")).toEqual({
      action: "ingested",
      doc_class: "legacy-b",
    });
    expect(await outcome("new-confidential")).toEqual({
      action: "blocked",
      doc_class: "legacy-d",
    });
    expect(await outcome("new-ssn")).toEqual({
      action: "blocked",
      doc_class: "legacy-d",
    });
  });
});

describe("E2E: migration 0026 on an empty database", () => {
  const dbName = `rag_fresh_0026_${process.pid}`;
  const url = scratchUrl(env.databaseUrl, dbName);
  let admin: pg.Client;
  let db: Db;
  let close: () => Promise<void>;

  beforeAll(async () => {
    assertDestructiveTestTarget(env.databaseUrl);
    admin = new pg.Client({ connectionString: env.databaseUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
    await applyMigrations(url);
    ({ db, close } = createDb(url, { max: 2 }));
  });

  afterAll(async () => {
    await close?.();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin?.end();
  });

  it("seeds no labels and no policy, so a new source indexes nothing", async () => {
    expect(await listLabels(db, { includeRetired: true })).toEqual([]);
    expect(await getCurrentPolicy(db)).toBeNull();
    const src = await db.execute<{ id: string }>(
      sql`INSERT INTO sources (kind, name, config) VALUES ('custom', 'fresh', '{}') RETURNING id`,
    );
    const result = await runOneIngestion(
      db,
      src.rows[0]!.id,
      new FakeConnector([
        plainTextDoc({ externalId: "x", title: "x", text: "Plain text." }),
      ]),
    );
    expect(result).toMatchObject({ chunksCreated: 0, documentsQuarantined: 1 });
    const docs = await db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM documents`,
    );
    expect(docs.rows[0]?.n).toBe("0");
  });
});
