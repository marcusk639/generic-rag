import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { Db } from "./client.js";
import {
  createGraphTestDb,
  failureCode,
  type GraphTestDb,
} from "./graph-test-db.js";

/**
 * DB-backed: the graph tables' own guarantees (spec §7). Evidence dies with
 * its document; a node or edge with evidence cannot be deleted under it.
 */
const URL = process.env.TEST_DATABASE_URL;
const maybe = URL ? describe : describe.skip;

maybe("graph tables (live Postgres)", () => {
  let t: GraphTestDb;
  let db: Db;
  let sourceId: string;

  const node = async (kind: string, key: string) =>
    (
      await db.execute<{ id: string }>(sql`
        INSERT INTO graph_nodes (kind, key, display_name)
        VALUES (${kind}, ${key}, ${key}) RETURNING id`)
    ).rows[0]!.id;
  const count = async (table: string, documentId: string) =>
    Number(
      (
        await db.execute<{ n: string }>(
          sql`SELECT count(*) AS n FROM ${sql.identifier(table)} WHERE document_id = ${documentId}`,
        )
      ).rows[0]!.n,
    );

  beforeAll(async () => {
    t = await createGraphTestDb(URL!, "graph_schema_live");
    db = t.db;
    sourceId = await t.addSource("schema");
  }, 60_000);

  afterAll(async () => {
    await t?.drop();
  });

  it("deleting a document removes its evidence and build state", async () => {
    const doc = await t.addDocument(sourceId, "deleted");
    const n = await node("package", "package:npm:deleted");
    await db.execute(sql`
      INSERT INTO graph_evidence (node_id, document_id, builder, builder_version)
      VALUES (${n}, ${doc}, 'manifest', 1)`);
    await db.execute(sql`
      INSERT INTO graph_build_state (document_id, content_hash, engine_version, status)
      VALUES (${doc}, 'h', '0.1.0', 'done')`);
    expect(await count("graph_evidence", doc)).toBe(1);

    await db.execute(sql`DELETE FROM documents WHERE id = ${doc}`);

    expect(await count("graph_evidence", doc)).toBe(0);
    expect(await count("graph_build_state", doc)).toBe(0);
    // The node itself stays: orphan cleanup removes it, not the cascade.
    const left = await db.execute(
      sql`SELECT 1 FROM graph_nodes WHERE id = ${n}`,
    );
    expect(left.rows).toHaveLength(1);
  });

  it("a node with evidence cannot be deleted", async () => {
    const doc = await t.addDocument(sourceId, "restrict-node");
    const n = await node("package", "package:npm:restrict");
    await db.execute(sql`
      INSERT INTO graph_evidence (node_id, document_id, builder, builder_version)
      VALUES (${n}, ${doc}, 'manifest', 1)`);
    expect(
      await failureCode(() =>
        db.execute(sql`DELETE FROM graph_nodes WHERE id = ${n}`),
      ),
    ).toBe("23503");
  });

  it("a node joined by an edge cannot be deleted, nor an edge with evidence", async () => {
    const doc = await t.addDocument(sourceId, "restrict-edge");
    const a = await node("repo", "repo:acme/a");
    const b = await node("package", "package:npm:b");
    const e = (
      await db.execute<{ id: string }>(sql`
        INSERT INTO graph_edges (src_node_id, dst_node_id, kind)
        VALUES (${a}, ${b}, 'depends_on') RETURNING id`)
    ).rows[0]!.id;
    expect(
      await failureCode(() =>
        db.execute(sql`DELETE FROM graph_nodes WHERE id = ${b}`),
      ),
    ).toBe("23503");
    await db.execute(sql`
      INSERT INTO graph_evidence (edge_id, document_id, builder, builder_version)
      VALUES (${e}, ${doc}, 'manifest', 1)`);
    expect(
      await failureCode(() =>
        db.execute(sql`DELETE FROM graph_edges WHERE id = ${e}`),
      ),
    ).toBe("23503");
  });

  it("evidence must target exactly one of a node or an edge", async () => {
    const doc = await t.addDocument(sourceId, "target");
    expect(
      await failureCode(() =>
        db.execute(sql`
          INSERT INTO graph_evidence (document_id, builder, builder_version)
          VALUES (${doc}, 'manifest', 1)`),
      ),
    ).toBe("23514");
  });

  it("an unknown confidence value is refused", async () => {
    const doc = await t.addDocument(sourceId, "confidence");
    const n = await node("package", "package:npm:confidence");
    expect(
      await failureCode(() =>
        db.execute(sql`
          INSERT INTO graph_evidence (node_id, document_id, builder, builder_version, confidence)
          VALUES (${n}, ${doc}, 'manifest', 1, 'sure')`),
      ),
    ).toBe("23514");
  });

  it("an unknown build status is refused", async () => {
    const doc = await t.addDocument(sourceId, "status");
    expect(
      await failureCode(() =>
        db.execute(sql`
          INSERT INTO graph_build_state (document_id, content_hash, engine_version, status)
          VALUES (${doc}, 'h', '0.1.0', 'maybe')`),
      ),
    ).toBe("23514");
  });
});
