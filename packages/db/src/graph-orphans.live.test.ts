import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { deleteGraphOrphans } from "./graph-orphans.js";
import { createGraphTestDb, type GraphTestDb } from "./graph-test-db.js";
import {
  replaceDocumentGraphRows,
  type DocumentGraphRows,
} from "./graph-write.js";

/**
 * DB-backed: orphan cleanup (spec §9). Removes nodes and edges nothing
 * supports any more, and never one a write in progress is attaching to.
 */
const URL = process.env.TEST_DATABASE_URL;
const maybe = URL ? describe : describe.skip;

const BUILD = { contentHash: "h", engineVersion: "0.1.0" };
type Ref = { kind: string; key: string };
const ev = (
  target: { node: Ref } | { edge: { kind: string; src: Ref; dst: Ref } },
) => ({
  target,
  lineStart: 1,
  lineEnd: 1,
  section: null,
  chunkOrdinal: null,
  builder: "manifest",
  builderVersion: 1,
  confidence: null,
  detail: {},
});
const n = (kind: string, key: string) => ({ kind, key, displayName: key });

maybe("deleteGraphOrphans (live Postgres)", () => {
  let t: GraphTestDb;
  let db: Db;
  let sourceId: string;

  const exists = async (key: string) =>
    (await db.execute(sql`SELECT 1 FROM graph_nodes WHERE key = ${key}`)).rows
      .length === 1;
  const edgeExists = async (srcKey: string, dstKey: string) =>
    (
      await db.execute(sql`SELECT 1 FROM graph_edges e
        JOIN graph_nodes s ON s.id = e.src_node_id JOIN graph_nodes d ON d.id = e.dst_node_id
        WHERE s.key = ${srcKey} AND d.key = ${dstKey}`)
    ).rows.length === 1;
  const insertNode = (key: string) =>
    db.execute(
      sql`INSERT INTO graph_nodes (kind, key, display_name) VALUES ('package', ${key}, ${key})`,
    );

  beforeAll(async () => {
    t = await createGraphTestDb(URL!, "graph_orphans_live");
    db = t.db;
    sourceId = await t.addSource("orphans");
  }, 60_000);

  afterAll(async () => {
    await t?.drop();
  });

  it("deletes edges and nodes with no evidence", async () => {
    await insertNode("package:npm:lonely-a");
    await insertNode("package:npm:lonely-b");
    await db.execute(sql`INSERT INTO graph_edges (src_node_id, dst_node_id, kind)
      SELECT a.id, b.id, 'depends_on' FROM graph_nodes a, graph_nodes b
      WHERE a.key = 'package:npm:lonely-a' AND b.key = 'package:npm:lonely-b'`);
    await deleteGraphOrphans(db);
    expect(
      await edgeExists("package:npm:lonely-a", "package:npm:lonely-b"),
    ).toBe(false);
    expect(await exists("package:npm:lonely-a")).toBe(false);
    expect(await exists("package:npm:lonely-b")).toBe(false);
  });

  it("keeps a node that still has evidence or an edge", async () => {
    const doc = await t.addDocument(sourceId, "keep");
    const r = n("repo", "repo:acme/keep");
    const p = n("package", "package:npm:keep");
    const e = { kind: "depends_on", src: r, dst: p };
    // `p` has no evidence of its own; only the edge's evidence keeps it.
    const g: DocumentGraphRows = {
      nodes: [r, p],
      edges: [e],
      evidence: [ev({ node: r }), ev({ edge: e })],
    };
    await replaceDocumentGraphRows(db, doc, g, BUILD);
    await deleteGraphOrphans(db);
    expect(await exists("repo:acme/keep")).toBe(true);
    expect(await exists("package:npm:keep")).toBe(true);
    expect(await edgeExists("repo:acme/keep", "package:npm:keep")).toBe(true);
  });

  it("deleting a document then cleaning up removes what only it supported", async () => {
    const gone = await t.addDocument(sourceId, "gone");
    const stays = await t.addDocument(sourceId, "stays");
    const shared = n("package", "package:npm:shared-gone");
    const only = n("repo", "repo:acme/only-gone");
    const e = { kind: "depends_on", src: only, dst: shared };
    await replaceDocumentGraphRows(
      db,
      gone,
      {
        nodes: [only, shared],
        edges: [e],
        evidence: [ev({ node: only }), ev({ node: shared }), ev({ edge: e })],
      },
      BUILD,
    );
    await replaceDocumentGraphRows(
      db,
      stays,
      { nodes: [shared], edges: [], evidence: [ev({ node: shared })] },
      BUILD,
    );

    await db.execute(sql`DELETE FROM documents WHERE id = ${gone}`);
    await deleteGraphOrphans(db);

    expect(await exists("repo:acme/only-gone")).toBe(false);
    expect(
      await edgeExists("repo:acme/only-gone", "package:npm:shared-gone"),
    ).toBe(false);
    expect(await exists("package:npm:shared-gone")).toBe(true);
  });

  it("cleanup never deletes a node a concurrent write is attaching to", async () => {
    // A write that has inserted evidence for an existing orphan and not yet
    // committed: cleanup must pass over the node without waiting for it.
    await insertNode("package:npm:race-hold");
    const doc = await t.addDocument(sourceId, "race-hold");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let inside!: () => void;
    const reached = new Promise<void>((r) => (inside = r));
    const node = n("package", "package:npm:race-hold");
    const write = replaceDocumentGraphRows(
      db,
      doc,
      { nodes: [node], edges: [], evidence: [ev({ node })] },
      BUILD,
      { testHooks: { afterEvidence: async () => (inside(), held) } },
    );
    await reached;
    const outcome = await Promise.race([
      deleteGraphOrphans(db).then(() => "finished"),
      new Promise((r) => setTimeout(() => r("blocked"), 2000)),
    ]);
    release();
    await write;
    expect(outcome).toBe("finished");
    expect(await exists("package:npm:race-hold")).toBe(true);
    const evidence = await db.execute(
      sql`SELECT 1 FROM graph_evidence WHERE document_id = ${doc}`,
    );
    expect(evidence.rows).toHaveLength(1);
  });

  it("a write still commits when cleanup deletes its node first", async () => {
    await insertNode("package:npm:race-first");
    const doc = await t.addDocument(sourceId, "race-first");
    const node = n("package", "package:npm:race-first");
    await replaceDocumentGraphRows(
      db,
      doc,
      { nodes: [node], edges: [], evidence: [ev({ node })] },
      BUILD,
      {
        testHooks: {
          beforeEvidence: async (attempt) => {
            if (attempt === 1) await deleteGraphOrphans(db);
          },
        },
      },
    );
    expect(await exists("package:npm:race-first")).toBe(true);
    const evidence = await db.execute(
      sql`SELECT 1 FROM graph_evidence WHERE document_id = ${doc}`,
    );
    expect(evidence.rows).toHaveLength(1);
  });

  it("returns the counts it deleted, across several batches", async () => {
    await deleteGraphOrphans(db);
    for (let i = 0; i < 5; i++) await insertNode(`package:npm:count-${i}`);
    await db.execute(sql`INSERT INTO graph_edges (src_node_id, dst_node_id, kind)
      SELECT a.id, b.id, 'depends_on' FROM graph_nodes a, graph_nodes b
      WHERE a.key = 'package:npm:count-0' AND b.key IN ('package:npm:count-1', 'package:npm:count-2')`);
    expect(await deleteGraphOrphans(db, { batchSize: 2 })).toEqual({
      edges: 2,
      nodes: 5,
    });
    expect(await deleteGraphOrphans(db)).toEqual({ edges: 0, nodes: 0 });
  });
});
