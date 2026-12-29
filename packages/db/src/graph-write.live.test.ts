import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { createGraphTestDb, type GraphTestDb } from "./graph-test-db.js";
import {
  replaceDocumentGraphRows,
  type DocumentGraphRows,
  type GraphEdgeInput,
  type GraphNodeInput,
} from "./graph-write.js";

/**
 * DB-backed: replacing one document's graph (spec §7, §9). Writes are one
 * transaction; documents that share nodes never block or deadlock each other.
 */
const URL = process.env.TEST_DATABASE_URL;
const maybe = URL ? describe : describe.skip;

const BUILD = { contentHash: "h1", engineVersion: "0.1.0" };
const node = (kind: string, key: string): GraphNodeInput => ({
  kind,
  key,
  displayName: key.slice(key.indexOf(":") + 1),
});
const ref = (n: GraphNodeInput) => ({ kind: n.kind, key: n.key });
const edge = (
  kind: string,
  src: GraphNodeInput,
  dst: GraphNodeInput,
): GraphEdgeInput => ({
  kind,
  src: ref(src),
  dst: ref(dst),
});
const evidenceFor = (
  target: { node: { kind: string; key: string } } | { edge: GraphEdgeInput },
  line = 1,
) => ({
  target,
  lineStart: line,
  lineEnd: line,
  section: null,
  chunkOrdinal: null,
  builder: "manifest",
  builderVersion: 1,
  confidence: null,
  detail: { version: "^18" },
});
/** A graph where every node and edge has one piece of evidence. */
const graphOf = (
  nodes: GraphNodeInput[],
  edges: GraphEdgeInput[],
): DocumentGraphRows => ({
  nodes,
  edges,
  evidence: [
    ...nodes.map((n) => evidenceFor({ node: ref(n) })),
    ...edges.map((e) => evidenceFor({ edge: e })),
  ],
});

function shuffle<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

maybe("replaceDocumentGraphRows (live Postgres)", () => {
  let t: GraphTestDb;
  let db: Db;
  let sourceId: string;

  const scalar = async (q: ReturnType<typeof sql>) =>
    Number((await db.execute<{ n: string }>(q)).rows[0]!.n);
  const evidenceCount = (kind: string, key: string) =>
    scalar(sql`SELECT count(*) AS n FROM graph_evidence ge
      JOIN graph_nodes n ON n.id = ge.node_id WHERE n.kind = ${kind} AND n.key = ${key}`);
  const tableCount = (table: string) =>
    scalar(sql`SELECT count(*) AS n FROM ${sql.identifier(table)}`);

  const repo = (name: string) => node("repo", `repo:${name}`);
  const react = node("package", "package:npm:react");

  beforeAll(async () => {
    t = await createGraphTestDb(URL!, "graph_write_live");
    db = t.db;
    sourceId = await t.addSource("write");
  }, 60_000);

  afterAll(async () => {
    await t?.drop();
  });

  it("writes nodes, edges and evidence for a document", async () => {
    const doc = await t.addDocument(sourceId, "basic");
    const r = repo("acme/basic");
    await replaceDocumentGraphRows(
      db,
      doc,
      graphOf([r, react], [edge("depends_on", r, react)]),
      BUILD,
    );

    const rows = await db.execute<{
      n: string;
      detail: unknown;
      line_start: number;
    }>(sql`
      SELECT n.key AS n, ge.detail, ge.line_start FROM graph_evidence ge
      JOIN graph_nodes n ON n.id = ge.node_id
      WHERE ge.document_id = ${doc} ORDER BY n.key`);
    expect(rows.rows.map((x) => x.n)).toEqual([
      "package:npm:react",
      "repo:acme/basic",
    ]);
    expect(rows.rows[0]!.detail).toEqual({ version: "^18" });
    expect(rows.rows[0]!.line_start).toBe(1);
    const edges = await scalar(sql`SELECT count(*) AS n FROM graph_evidence
      WHERE document_id = ${doc} AND edge_id IS NOT NULL`);
    expect(edges).toBe(1);
    const name = await db.execute<{ display_name: string }>(
      sql`SELECT display_name FROM graph_nodes WHERE key = 'repo:acme/basic'`,
    );
    expect(name.rows[0]!.display_name).toBe("acme/basic");
  });

  it("rewriting a document replaces its evidence but keeps shared nodes", async () => {
    const d1 = await t.addDocument(sourceId, "share-1");
    const d2 = await t.addDocument(sourceId, "share-2");
    const shared = node("package", "package:npm:shared");
    await replaceDocumentGraphRows(
      db,
      d1,
      graphOf([repo("acme/s1"), shared], []),
      BUILD,
    );
    await replaceDocumentGraphRows(
      db,
      d2,
      graphOf([repo("acme/s2"), shared], []),
      BUILD,
    );
    expect(await evidenceCount("package", "package:npm:shared")).toBe(2);

    await replaceDocumentGraphRows(
      db,
      d1,
      graphOf([repo("acme/s1")], []),
      BUILD,
    );

    expect(await evidenceCount("package", "package:npm:shared")).toBe(1);
    const left = await scalar(sql`SELECT count(*) AS n FROM graph_evidence ge
      JOIN graph_nodes n ON n.id = ge.node_id
      WHERE n.key = 'package:npm:shared' AND ge.document_id = ${d2}`);
    expect(left).toBe(1);
  });

  it("writing the same graph twice is idempotent", async () => {
    const doc = await t.addDocument(sourceId, "twice");
    const r = repo("acme/twice");
    const g = graphOf([r, react], [edge("depends_on", r, react)]);
    await replaceDocumentGraphRows(db, doc, g, BUILD);
    const before = [
      await tableCount("graph_nodes"),
      await tableCount("graph_edges"),
      await tableCount("graph_evidence"),
    ];
    await replaceDocumentGraphRows(db, doc, g, BUILD);
    expect([
      await tableCount("graph_nodes"),
      await tableCount("graph_edges"),
      await tableCount("graph_evidence"),
    ]).toEqual(before);
  });

  it("records build state as done with the hash and engine version", async () => {
    const doc = await t.addDocument(sourceId, "state");
    await replaceDocumentGraphRows(db, doc, graphOf([repo("acme/state")], []), {
      contentHash: "abc",
      engineVersion: "9.9.9",
    });
    await replaceDocumentGraphRows(db, doc, graphOf([repo("acme/state")], []), {
      contentHash: "def",
      engineVersion: "9.9.9",
    });
    const s = await db.execute<{
      status: string;
      content_hash: string;
      engine_version: string;
    }>(
      sql`SELECT status, content_hash, engine_version FROM graph_build_state WHERE document_id = ${doc}`,
    );
    expect(s.rows).toEqual([
      { status: "done", content_hash: "def", engine_version: "9.9.9" },
    ]);
  });

  it("concurrent writes sharing nodes both commit", async () => {
    const shared = Array.from({ length: 50 }, (_, i) =>
      node("package", `package:npm:conc-${i}`),
    );
    const docs = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        t.addDocument(sourceId, `conc-${i}`),
      ),
    );
    await Promise.all(
      docs.map((doc, i) => {
        const r = repo(`acme/conc-${i}`);
        return replaceDocumentGraphRows(
          db,
          doc,
          graphOf(
            shuffle([r, ...shared]),
            shuffle(shared.map((p) => edge("depends_on", r, p))),
          ),
          BUILD,
        );
      }),
    );
    for (const p of shared) expect(await evidenceCount(p.kind, p.key)).toBe(20);
  });

  it("writes into an existing shared node don't wait for each other", async () => {
    const hub = repo("acme/hub");
    const seed = await t.addDocument(sourceId, "hub-seed");
    await replaceDocumentGraphRows(db, seed, graphOf([hub], []), BUILD);
    const [d1, d2] = [
      await t.addDocument(sourceId, "hub-1"),
      await t.addDocument(sourceId, "hub-2"),
    ];

    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let inside!: () => void;
    const reached = new Promise<void>((r) => (inside = r));
    const first = replaceDocumentGraphRows(
      db,
      d1,
      graphOf([hub, node("file", "file:acme/hub:a.ts")], []),
      BUILD,
      {
        testHooks: {
          afterEvidence: async () => {
            inside();
            await held;
          },
        },
      },
    );
    await reached;
    const second = replaceDocumentGraphRows(
      db,
      d2,
      graphOf([hub, node("file", "file:acme/hub:b.ts")], []),
      BUILD,
    );
    const outcome = await Promise.race([
      second.then(() => "committed"),
      new Promise((r) => setTimeout(() => r("blocked"), 2000)),
    ]);
    release();
    await first;
    await second;
    expect(outcome).toBe("committed");
    expect(await evidenceCount("repo", "repo:acme/hub")).toBe(3);
  });

  it("concurrent replaces of one document leave exactly one graph", async () => {
    const doc = await t.addDocument(sourceId, "raced");
    const a = node("file", "file:acme/race:a.ts");
    const b = node("file", "file:acme/race:b.ts");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let inside!: () => void;
    const reached = new Promise<void>((r) => (inside = r));
    const first = replaceDocumentGraphRows(
      db,
      doc,
      graphOf([a], []),
      { contentHash: "older", engineVersion: "0.1.0" },
      {
        testHooks: {
          afterEvidence: async () => {
            inside();
            await held;
          },
        },
      },
    );
    await reached;
    const second = replaceDocumentGraphRows(db, doc, graphOf([b], []), {
      contentHash: "newer",
      engineVersion: "0.1.0",
    });
    await new Promise((r) => setTimeout(r, 300));
    release();
    await Promise.all([first, second]);
    const keys = await db.execute<{ key: string }>(sql`
      SELECT n.key FROM graph_evidence ge JOIN graph_nodes n ON n.id = ge.node_id
      WHERE ge.document_id = ${doc} ORDER BY n.key`);
    expect(keys.rows.map((r) => r.key)).toEqual(["file:acme/race:b.ts"]);
    const state = await db.execute<{ content_hash: string }>(
      sql`SELECT content_hash FROM graph_build_state WHERE document_id = ${doc}`,
    );
    expect(state.rows.map((r) => r.content_hash)).toEqual(["newer"]);
  });

  it("a write retries when cleanup deleted a node it selected", async () => {
    const orphan = node("package", "package:npm:retry-orphan");
    // An orphan: a node with no evidence, which cleanup may delete at any time.
    await db.execute(sql`INSERT INTO graph_nodes (kind, key, display_name)
      VALUES (${orphan.kind}, ${orphan.key}, ${orphan.displayName})`);
    const doc = await t.addDocument(sourceId, "retry");
    const attempts: number[] = [];
    await replaceDocumentGraphRows(db, doc, graphOf([orphan], []), BUILD, {
      testHooks: {
        beforeEvidence: async (attempt) => {
          attempts.push(attempt);
          // Cleanup, on its own connection, deletes the node the write selected.
          if (attempt === 1)
            await db.execute(
              sql`DELETE FROM graph_nodes WHERE key = ${orphan.key}`,
            );
        },
      },
    });
    expect(attempts).toEqual([1, 2]);
    expect(await evidenceCount(orphan.kind, orphan.key)).toBe(1);
  });
});
