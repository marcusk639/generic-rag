import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { Db } from "./client.js";
import {
  findVisibleGraphNode,
  visibleGraphNeighborhood,
} from "./graph-read.js";
import { createGraphTestDb, type GraphTestDb } from "./graph-test-db.js";
import type { GraphVisibility } from "./graph-visibility.js";

/**
 * DB-backed volume test (spec §13). Gated by TEST_DATABASE_URL and
 * GRAPH_VOLUME_ROWS, the number of evidence rows to generate (1000000 for a
 * local run, 30000000 for the expected size). Checks that every graph read
 * uses indexes and reports latency; the spec sets no latency threshold.
 */
const URL = process.env.TEST_DATABASE_URL;
const ROWS = Number(process.env.GRAPH_VOLUME_ROWS ?? 0);
const maybe = URL && ROWS > 0 ? describe : describe.skip;

const SOURCES = 200;
const DOCS_PER_SOURCE = 1500;
const HUBS = 5;
const HUB_DEGREE = 5000;
const USERS = 100;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** `db`, but every query run in a read transaction is EXPLAINed first. */
function explaining(db: Db, plans: string[]): Db {
  const wrapTx = (tx: Tx) =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop === "execute")
          return async (q: SQL) => {
            const plan = await target.execute<{ "QUERY PLAN": string }>(
              sql`EXPLAIN ${q}`,
            );
            plans.push(plan.rows.map((r) => r["QUERY PLAN"]).join("\n"));
            return target.execute(q);
          };
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "transaction")
        return (fn: (tx: Tx) => Promise<unknown>, config?: unknown) =>
          target.transaction((tx) => fn(wrapTx(tx)), config as never);
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;

maybe("graph volume (live Postgres)", () => {
  let t: GraphTestDb;
  let db: Db;
  let admin: GraphVisibility;
  let scoped: GraphVisibility;
  const nodeCount = Math.max(10_000, Math.floor(ROWS / 10));
  const edgeCount = Math.max(HUBS * HUB_DEGREE + 1000, Math.floor(ROWS / 4));
  const hub = { kind: "package", key: "package:npm:v1" };
  const typical = {
    kind: "package",
    key: `package:npm:v${HUBS + HUB_DEGREE + 17}`,
  };

  beforeAll(async () => {
    t = await createGraphTestDb(URL!, "graph_volume_live");
    db = t.db;
    const started = Date.now();
    const docs = SOURCES * DOCS_PER_SOURCE;
    await db.execute(sql`
      INSERT INTO sources (kind, name, config)
      SELECT 'sharepoint', 'vol-' || g, '{}'::jsonb FROM generate_series(1, ${SOURCES}) g`);
    await db.execute(sql`
      CREATE TABLE vol_docs AS
      SELECT row_number() OVER (ORDER BY s.name, g) AS ord, s.id AS source_id, g
      FROM sources s CROSS JOIN generate_series(1, ${DOCS_PER_SOURCE}) g
      WHERE s.name LIKE 'vol-%'`);
    await db.execute(sql`
      INSERT INTO documents (source_id, external_id, title, mime_type, content_hash, metadata,
        markdown, label_id, gate_label_ids, acl_mode)
      SELECT v.source_id, 'vol-' || v.ord, 't', 'text/plain', 'h', '{}'::jsonb, '',
        ${t.labelId}::uuid, ARRAY[${t.labelId}::uuid],
        (CASE WHEN v.ord % 2 = 0 THEN 'document' ELSE 'source' END)::acl_mode
      FROM vol_docs v`);
    await db.execute(sql`DROP TABLE vol_docs`);
    await db.execute(sql`
      CREATE TABLE vol_docs AS
      SELECT row_number() OVER (ORDER BY d.external_id) AS ord, d.id, d.acl_mode
      FROM documents d WHERE d.external_id LIKE 'vol-%'`);
    await db.execute(sql`ALTER TABLE vol_docs ADD PRIMARY KEY (ord)`);
    await db.execute(sql`
      INSERT INTO document_acl_entries (document_id, principal)
      SELECT v.id, 'user:' || md5('u' || (v.ord % ${USERS}))::uuid
      FROM vol_docs v WHERE v.acl_mode = 'document'`);

    await db.execute(sql`
      INSERT INTO graph_nodes (kind, key, display_name)
      SELECT 'package', 'package:npm:v' || g, 'v' || g FROM generate_series(1, ${nodeCount}) g`);
    await db.execute(sql`
      CREATE TABLE vol_nodes AS
      SELECT substring(key FROM 14)::int AS ord, id FROM graph_nodes WHERE key LIKE 'package:npm:v%'`);
    await db.execute(sql`ALTER TABLE vol_nodes ADD PRIMARY KEY (ord)`);
    // Hubs 1..HUBS each point at HUB_DEGREE nodes; the rest are spread out.
    await db.execute(sql`
      INSERT INTO graph_edges (src_node_id, dst_node_id, kind)
      SELECT s.id, d.id, 'depends_on'
      FROM generate_series(1, ${HUBS}) h
      CROSS JOIN generate_series(1, ${HUB_DEGREE}) k
      JOIN vol_nodes s ON s.ord = h
      JOIN vol_nodes d ON d.ord = ${HUBS} + k`);
    await db.execute(sql`
      INSERT INTO graph_edges (src_node_id, dst_node_id, kind)
      SELECT s.id, d.id, CASE WHEN g % 3 = 0 THEN 'calls' ELSE 'depends_on' END
      FROM generate_series(1, ${edgeCount - HUBS * HUB_DEGREE}) g
      JOIN vol_nodes s ON s.ord = ${HUBS} + 1 + (g % ${nodeCount - HUBS})
      JOIN vol_nodes d ON d.ord = ${HUBS} + 1 + ((g * 7919) % ${nodeCount - HUBS})
      WHERE s.id <> d.id
      ON CONFLICT DO NOTHING`);
    await db.execute(sql`
      CREATE TABLE vol_edges AS
      SELECT row_number() OVER (ORDER BY id) AS ord, id FROM graph_edges`);
    await db.execute(sql`ALTER TABLE vol_edges ADD PRIMARY KEY (ord)`);
    const edges = Number(
      (
        await db.execute<{ n: string }>(
          sql`SELECT count(*) AS n FROM vol_edges`,
        )
      ).rows[0]!.n,
    );

    const half = Math.floor(ROWS / 2);
    await db.execute(sql`
      INSERT INTO graph_evidence (node_id, document_id, line_start, line_end, builder, builder_version, detail)
      SELECT n.id, d.id, 1, 1, 'volume', 1, '{}'::jsonb
      FROM generate_series(0, ${half - 1}) g
      JOIN vol_nodes n ON n.ord = 1 + (g % ${nodeCount})
      JOIN vol_docs d ON d.ord = 1 + ((g * 31) % ${docs})`);
    await db.execute(sql`
      INSERT INTO graph_evidence (edge_id, document_id, line_start, line_end, builder, builder_version, detail)
      SELECT e.id, d.id, 1, 1, 'volume', 1, '{}'::jsonb
      FROM generate_series(0, ${ROWS - half - 1}) g
      JOIN vol_edges e ON e.ord = 1 + (g % ${edges})
      JOIN vol_docs d ON d.ord = 1 + ((g * 37) % ${docs})`);
    await db.execute(sql`ANALYZE`);

    // Ten sources, including ones whose source-mode documents support the
    // start nodes, so the scoped caller provably sees them.
    const someSources = await db.execute<{ id: string }>(sql`
      (SELECT DISTINCT d.source_id AS id FROM graph_evidence ge
        JOIN documents d ON d.id = ge.document_id
        JOIN graph_nodes n ON n.id = ge.node_id
        WHERE n.key IN (${hub.key}, ${typical.key}) AND d.acl_mode = 'source'
        LIMIT 4)
      UNION
      (SELECT id FROM sources WHERE name LIKE 'vol-%' ORDER BY name LIMIT 6)`);
    admin = {
      enforcedSourceIds: null,
      aclPrincipals: null,
      excludedLabelIds: [],
    };
    scoped = {
      enforcedSourceIds: someSources.rows.map((r) => r.id),
      aclPrincipals: [`user:${md5Uuid("u1")}`],
      excludedLabelIds: [],
    };
    console.log(
      JSON.stringify({
        level: 30,
        msg: "graph volume seeded",
        evidenceRows: ROWS,
        nodes: nodeCount,
        edges,
        documents: docs,
        seedMs: Date.now() - started,
      }),
    );
  }, 3_600_000);

  afterAll(async () => {
    await t?.drop();
  }, 600_000);

  const shapes = () =>
    [1, 2, 3].flatMap((maxHops) =>
      (
        [
          ["hub", hub],
          ["typical", typical],
        ] as const
      ).flatMap(([nodeName, from]) =>
        (
          [
            ["admin", admin],
            ["scoped", scoped],
          ] as const
        ).map(([caller, vis]) => ({
          name: `${maxHops} hop, ${nodeName}, ${caller}`,
          run: (d: Db) =>
            visibleGraphNeighborhood(d, vis, {
              from,
              direction: "both",
              maxHops: maxHops as 1 | 2 | 3,
              limit: 100,
            }),
        })),
      ),
    );

  it("neighborhood reads use indexes", async () => {
    const all = [
      ...shapes(),
      {
        name: "find node, hub, scoped",
        run: (d: Db) => findVisibleGraphNode(d, scoped, hub),
      },
      {
        name: "find node, typical, admin",
        run: (d: Db) => findVisibleGraphNode(d, admin, typical),
      },
    ];
    for (const shape of all) {
      const plans: string[] = [];
      const result = await shape.run(explaining(db, plans));
      expect(plans.length, shape.name).toBeGreaterThan(0);
      for (const plan of plans) {
        expect(plan, `${shape.name}\n${plan}`).not.toContain(
          "Seq Scan on graph_evidence",
        );
        expect(plan, `${shape.name}\n${plan}`).not.toContain(
          "Seq Scan on graph_edges",
        );
      }
      expect(result, shape.name).not.toBeNull();
      // The plans are of real work: the start node is visible to this caller.
      const first = result && "nodes" in result ? result.nodes[0] : result;
      expect(first?.key, shape.name).toMatch(/^package:npm:v/);
    }
    // The shapes found something, so the plans are of real work.
    expect(
      (
        await visibleGraphNeighborhood(db, admin, {
          from: hub,
          direction: "out",
          maxHops: 1,
          limit: 500,
        })
      ).truncated,
    ).toBe(true);
  }, 600_000);

  it("reports latency", async () => {
    for (const shape of shapes()) {
      const ms: number[] = [];
      for (let i = 0; i < 20; i++) {
        const started = performance.now();
        await shape.run(db);
        ms.push(performance.now() - started);
      }
      ms.sort((a, b) => a - b);
      console.log(
        JSON.stringify({
          level: 30,
          msg: "graph read latency",
          shape: shape.name,
          evidenceRows: ROWS,
          p50Ms: Math.round(percentile(ms, 50) * 10) / 10,
          p95Ms: Math.round(percentile(ms, 95) * 10) / 10,
        }),
      );
    }
  }, 3_600_000);
});

function md5Uuid(s: string): string {
  // Same value Postgres gives for md5(s)::uuid.
  const hex = createHash("md5").update(s).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
