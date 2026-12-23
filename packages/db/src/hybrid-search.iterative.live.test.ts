import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import pg from "pg";
import { createDb, type Db } from "./client.js";
import { EMBEDDING_COLUMN_DIMENSIONS } from "./embedding-dimensions.js";
import type { IterativeScanMode } from "./hnsw.js";
import { hybridSearch } from "./hybrid-search.js";
import { appendPolicyVersion, createLabel } from "./labels.js";
import { applyMigrations } from "./migrate.js";
import { upsertDocument } from "./document-upsert.js";
import { createSource } from "./queries.js";

/**
 * DB-backed: whether a selective source filter starves the dense arm depends
 * on the planner choosing the HNSW index and on pgvector's iterative scan.
 * Skipped without TEST_DATABASE_URL; runs in a database of its own.
 *
 * Seeds 49 sources of 100 chunks plus a target source of 20 (4,920 chunks),
 * so a filter to the target passes ~0.4% of chunks. A plain HNSW scan stops
 * at ef_search tuples, and even hybridSearch's retry at the maximum pool
 * (ef_search 1000) sees only ~4 target chunks; an iterative scan keeps
 * walking until topK. A 2% filter is NOT enough to show the gap: the retry's
 * 1,000 tuples already hold ~20 matches.
 */
const URL = process.env.TEST_DATABASE_URL;
const maybe = URL ? describe : describe.skip;

const PROVIDER = "test";
const MODEL = "iterative-scan";
const FILLER_SOURCES = 49;
const FILLER_CHUNKS = 100;
const TARGET_CHUNKS = 20;

function randomVector(seed: number): number[] {
  // Deterministic pseudo-random unit-ish vector (mulberry32).
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296 - 0.5;
  };
  return Array.from({ length: EMBEDDING_COLUMN_DIMENSIONS }, next);
}

maybe("hybridSearch iterative HNSW scan (live Postgres)", () => {
  const dbName = `iterative_scan_live_${randomUUID().slice(0, 8)}`;
  let admin: pg.Client;
  let db: Db;
  let close: () => Promise<void>;
  let targetSourceId: string;
  let emptySourceId: string;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new globalThis.URL(URL!);
    url.pathname = `/${dbName}`;
    await applyMigrations(url.toString());
    // At this row count the planner may prefer a seq scan, which never
    // truncates. Production-sized corpora take the HNSW index, so force it.
    await admin.query(`ALTER DATABASE ${dbName} SET enable_seqscan = off`);
    ({ db, close } = createDb(url.toString()));

    // An unlabelled document is never served, so every seeded document gets
    // a label the current policy allows.
    const created = await createLabel(db, {
      name: "Open",
      rank: 0,
      externalId: null,
      exposeSourceUrl: false,
      description: null,
      createdBy: "tester",
    });
    if (created.status !== "ok") throw new Error("label: " + created.status);
    const labelId = created.label.id;
    await appendPolicyVersion(db, {
      allowedLabelIds: [labelId],
      identifierEscalationLabelId: labelId,
      termEscalationLabelId: labelId,
      actor: "tester",
      reason: "allow open",
    });

    let n = 0;
    for (let s = 0; s <= FILLER_SOURCES; s++) {
      const count = s === FILLER_SOURCES ? TARGET_CHUNKS : FILLER_CHUNKS;
      const sourceId = (
        await createSource(db, { kind: "custom", name: `s${s}`, config: {} })
      ).id;
      if (s === FILLER_SOURCES) targetSourceId = sourceId;
      const { id: documentId } = await upsertDocument(
        db,
        {
          sourceId,
          externalId: `doc-${s}`,
          title: `doc-${s}`,
          mimeType: "text/plain",
          contentHash: `doc-${s}`,
          metadata: {},
          markdown: "x",
          labelId,
          gateLabelIds: [labelId],
        },
        { neverAllowLabels: [] },
      );
      const rows = Array.from({ length: count }, (_, i) => {
        n += 1;
        return sql`(${documentId}::uuid, ${i}, ${`h${n}`}, ${`chunk ${n}`}, 2,
          ${"[" + randomVector(n).join(",") + "]"}::vector,
          ${PROVIDER}, ${MODEL})`;
      });
      await db.execute(sql`
        INSERT INTO chunks (document_id, ordinal, hash, text, token_count,
                            embedding, embedding_provider, embedding_model)
        VALUES ${sql.join(rows, sql`, `)}`);
    }
    emptySourceId = (
      await createSource(db, { kind: "custom", name: "empty", config: {} })
    ).id;
    // With a selective source filter the planner otherwise reads the target
    // document's chunks through the document_id indexes and sorts them
    // exactly, which never truncates. On a production-sized corpus it takes
    // the HNSW scan and filters afterwards — the plan this test is about — so
    // leave HNSW as the only index path to ordered chunks.
    await db.execute(sql`DROP INDEX chunks_document_idx`);
    await db.execute(sql`DROP INDEX chunks_document_ordinal_idx`);
    await db.execute(sql`ANALYZE chunks`);
  }, 120_000);

  afterAll(async () => {
    await close?.();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  const denseHits = async (
    sourceId: string,
    iterativeScan: IterativeScanMode,
  ) => {
    const results = await hybridSearch(db, {
      // No lexeme matches "zzqx", so every hit comes from the dense arm.
      query: "zzqx",
      queryEmbedding: randomVector(999_999),
      topK: 10,
      embeddingProvider: PROVIDER,
      embeddingModel: MODEL,
      enforcedSourceIds: [sourceId],
      aclPrincipals: null,
      neverAllowLabels: [],
      iterativeScan,
    });
    return results.length;
  };

  it("filtered dense arm still returns topK when under 1% of chunks pass the source filter", async () => {
    expect(await denseHits(targetSourceId, "strict_order")).toBe(10);
  });

  it("without the iterative scan the same query comes up short (the fixture exercises the HNSW plan)", async () => {
    expect(await denseHits(targetSourceId, "off")).toBeLessThan(10);
  });

  it("returns 0 rows for a source with no chunks", async () => {
    expect(await denseHits(emptySourceId, "strict_order")).toBe(0);
  });
});
