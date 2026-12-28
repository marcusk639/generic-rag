import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { Db } from "./client.js";
import {
  findVisibleGraphNode,
  visibleGraphNeighborhood,
} from "./graph-read.js";
import { createGraphTestDb, type GraphTestDb } from "./graph-test-db.js";
import type { GraphVisibility } from "./graph-visibility.js";
import {
  replaceDocumentGraphRows,
  type DocumentGraphRows,
} from "./graph-write.js";

/**
 * DB-backed: permission-filtered graph reads (spec §10). A node is visible
 * through evidence from a readable document; an edge also needs both
 * endpoints visible; only readable citations are returned.
 */
const URL = process.env.TEST_DATABASE_URL;
const maybe = URL ? describe : describe.skip;

const BUILD = { contentHash: "h", engineVersion: "0.1.0" };
type Ref = { kind: string; key: string };
type EdgeIn = { kind: string; src: Ref; dst: Ref };
const n = (key: string) => ({
  kind: "package",
  key: `package:npm:${key}`,
  displayName: key,
});
const e = (kind: string, src: Ref, dst: Ref): EdgeIn => ({ kind, src, dst });
const ev = (target: { node: Ref } | { edge: EdgeIn }, line = 1) => ({
  target,
  lineStart: line,
  lineEnd: line,
  section: null,
  chunkOrdinal: null,
  builder: "manifest",
  builderVersion: 1,
  confidence: null,
  detail: { line },
});
/** Rows where every listed node and edge gets evidence unless `bare` names it. */
const rows = (
  nodes: Ref[],
  edges: EdgeIn[],
  bare: Ref[] = [],
): DocumentGraphRows => ({
  nodes: nodes.map((x) => ({ ...x, displayName: x.key })),
  edges,
  evidence: [
    ...nodes
      .filter((x) => !bare.some((b) => b.key === x.key))
      .map((x) => ev({ node: x })),
    ...edges.map((x) => ev({ edge: x })),
  ],
});
const keys = (r: { nodes: { key: string }[] }) =>
  r.nodes.map((x) => x.key).sort();

maybe("graph reads (live Postgres)", () => {
  let t: GraphTestDb;
  let db: Db;
  let A: string;
  let B: string;
  let onlyA: GraphVisibility;
  const admin: GraphVisibility = {
    enforcedSourceIds: null,
    aclPrincipals: null,
    excludedLabelIds: [],
  };
  let docs = 0;
  const write = async (sourceId: string, g: DocumentGraphRows) => {
    const doc = await t.addDocument(sourceId, `doc-${++docs}`);
    await replaceDocumentGraphRows(db, doc, g, BUILD);
    return doc;
  };
  const hood = (
    vis: GraphVisibility,
    from: Ref,
    q: Partial<Parameters<typeof visibleGraphNeighborhood>[2]> = {},
  ) =>
    visibleGraphNeighborhood(db, vis, {
      from,
      direction: "out",
      maxHops: 1,
      limit: 100,
      ...q,
    });

  beforeAll(async () => {
    t = await createGraphTestDb(URL!, "graph_read_live");
    db = t.db;
    A = await t.addSource("A");
    B = await t.addSource("B");
    onlyA = {
      enforcedSourceIds: [A],
      aclPrincipals: null,
      excludedLabelIds: [],
    };
  }, 60_000);

  afterAll(async () => {
    await t?.drop();
  });

  it("finds a visible node with only visible citations", async () => {
    const x = n("visible-x");
    const docA = await write(A, rows([x], []));
    await write(B, rows([x], []));
    const found = await findVisibleGraphNode(db, onlyA, x);
    expect(found).not.toBeNull();
    expect(found!.displayName).toBe(x.key);
    expect(found!.evidenceTotal).toBe(1);
    expect(found!.evidence).toEqual([
      {
        documentId: docA,
        sourceId: A,
        externalId: expect.any(String),
        lineStart: 1,
        lineEnd: 1,
        section: null,
        chunkOrdinal: null,
        builder: "manifest",
        confidence: null,
        detail: { line: 1 },
      },
    ]);
    expect((await findVisibleGraphNode(db, admin, x))!.evidenceTotal).toBe(2);

    const onlyB = n("only-in-b");
    await write(B, rows([onlyB], []));
    expect(await findVisibleGraphNode(db, onlyA, onlyB)).toBeNull();
  });

  it("an edge whose only evidence was replaced is hidden before cleanup", async () => {
    const r = n("replaced-r");
    const p = n("replaced-p");
    const doc = await t.addDocument(A, "replaced");
    await replaceDocumentGraphRows(
      db,
      doc,
      rows([r, p], [e("depends_on", r, p)]),
      BUILD,
    );
    expect((await hood(onlyA, r)).edges).toHaveLength(1);

    await replaceDocumentGraphRows(db, doc, rows([r, p], []), BUILD);
    const still = await db.execute(sql`SELECT 1 FROM graph_edges ge
      JOIN graph_nodes s ON s.id = ge.src_node_id WHERE s.key = ${r.key}`);
    expect(still.rows).toHaveLength(1);
    const after = await hood(onlyA, r);
    expect(after.edges).toEqual([]);
    expect(keys(after)).toEqual([r.key]);
  });

  it("an edge to a node seen only in another source is hidden", async () => {
    const r = n("cross-r");
    const q = n("cross-q");
    const edge = e("depends_on", r, q);
    // Source A supports r and the edge; only source B supports q.
    await write(A, rows([r, q], [edge], [q]));
    await write(B, rows([q], []));

    const scoped = await hood(onlyA, r);
    expect(keys(scoped)).toEqual([r.key]);
    expect(scoped.edges).toEqual([]);
    const all = await hood(admin, r);
    expect(keys(all)).toEqual([r.key, q.key].sort());
    expect(all.edges).toHaveLength(1);
  });

  it("a hidden node is no path to others and takes no place in the limit", async () => {
    const r = n("path-r");
    const hidden = n("path-hidden");
    const beyond = n("path-beyond");
    const v = n("path-visible");
    // Source A supports r, v, beyond and every edge; only B supports `hidden`.
    await write(
      A,
      rows(
        [r, hidden, beyond, v],
        [e("calls", r, hidden), e("calls", hidden, beyond), e("calls", r, v)],
        [hidden],
      ),
    );
    await write(B, rows([hidden], []));

    const walked = await hood(onlyA, r, { maxHops: 2 });
    expect(keys(walked)).toEqual([r.key, v.key].sort());
    const tight = await hood(onlyA, r, { limit: 2 });
    expect(keys(tight)).toEqual([r.key, v.key].sort());
    expect(tight.truncated).toBe(false);

    // The same through an edge's source, walking inward.
    const into = n("path-into");
    const hiddenSrc = n("path-hidden-src");
    const before = n("path-before");
    const w = n("path-w");
    await write(
      A,
      rows(
        [into, hiddenSrc, before, w],
        [
          e("calls", hiddenSrc, into),
          e("calls", before, hiddenSrc),
          e("calls", w, into),
        ],
        [hiddenSrc],
      ),
    );
    await write(B, rows([hiddenSrc], []));
    expect(
      keys(await hood(onlyA, into, { direction: "in", maxHops: 2 })),
    ).toEqual([into.key, w.key].sort());
    const tightIn = await hood(onlyA, into, { direction: "in", limit: 2 });
    expect(keys(tightIn)).toEqual([into.key, w.key].sort());
    expect(tightIn.truncated).toBe(false);
  });

  it("cycles terminate without duplicates", async () => {
    const [a, b, c] = [n("cyc-a"), n("cyc-b"), n("cyc-c")];
    await write(
      A,
      rows([a, b, c], [e("calls", a, b), e("calls", b, c), e("calls", c, a)]),
    );
    for (const direction of ["out", "in", "both"] as const) {
      const r = await hood(onlyA, a, { maxHops: 3, direction });
      expect(r.nodes.map((x) => x.key).sort()).toEqual(
        [a.key, b.key, c.key].sort(),
      );
      expect(new Set(r.edges.map((x) => x.id)).size).toBe(3);
      expect(r.edges).toHaveLength(3);
      expect(r.truncated).toBe(false);
    }
  });

  it("respects maxHops and edge kinds and direction", async () => {
    const [s, t1, t2, t3, d, u] = [
      n("dir-s"),
      n("dir-t1"),
      n("dir-t2"),
      n("dir-t3"),
      n("dir-d"),
      n("dir-u"),
    ];
    await write(
      A,
      rows(
        [s, t1, t2, t3, d, u],
        [
          e("calls", s, t1),
          e("calls", t1, t2),
          e("calls", t2, t3),
          e("depends_on", s, d),
          e("calls", u, s),
        ],
      ),
    );
    expect(keys(await hood(onlyA, s))).toEqual(
      [s, t1, d].map((x) => x.key).sort(),
    );
    expect(
      keys(await hood(onlyA, s, { maxHops: 2, edgeKinds: ["calls"] })),
    ).toEqual([s, t1, t2].map((x) => x.key).sort());
    expect(
      keys(await hood(onlyA, s, { maxHops: 3, edgeKinds: ["calls"] })),
    ).toEqual([s, t1, t2, t3].map((x) => x.key).sort());
    expect(keys(await hood(onlyA, s, { direction: "in" }))).toEqual(
      [s, u].map((x) => x.key).sort(),
    );
    expect(keys(await hood(onlyA, s, { direction: "both" }))).toEqual(
      [s, t1, d, u].map((x) => x.key).sort(),
    );
    const onlyDeps = await hood(onlyA, s, { edgeKinds: ["depends_on"] });
    expect(keys(onlyDeps)).toEqual([s, d].map((x) => x.key).sort());
    expect(onlyDeps.edges.map((x) => x.kind)).toEqual(["depends_on"]);
    expect(keys(await hood(onlyA, s, { edgeKinds: [] }))).toEqual([s.key]);
  });

  it("hub neighborhoods truncate at the limit", async () => {
    const hub = n("hub");
    const spokes = Array.from({ length: 600 }, (_, i) =>
      n(`spoke-${String(i).padStart(3, "0")}`),
    );
    await write(
      A,
      rows(
        [hub, ...spokes],
        spokes.map((s) => e("depends_on", hub, s)),
      ),
    );

    const capped = await hood(onlyA, hub, { limit: 500 });
    expect(capped.nodes).toHaveLength(500);
    expect(capped.nodes[0]!.key).toBe(hub.key);
    expect(capped.truncated).toBe(true);
    const returned = new Set(capped.nodes.map((x) => x.id));
    for (const edge of capped.edges) {
      expect(returned.has(edge.srcNodeId) && returned.has(edge.dstNodeId)).toBe(
        true,
      );
    }
    expect(capped.edges).toHaveLength(499);

    expect((await hood(onlyA, hub, { limit: 10_000 })).nodes).toHaveLength(500);
    const one = await hood(onlyA, hub, { limit: 0 });
    expect(one.nodes.map((x) => x.key)).toEqual([hub.key]);
    expect(one.truncated).toBe(true);
    const all = await hood(onlyA, spokes[0]!, { direction: "in", limit: 500 });
    expect(all.truncated).toBe(false);
  });

  it("an invisible start node returns the same empty result as a missing one", async () => {
    const hidden = n("hidden-start");
    const other = n("hidden-neighbor");
    await write(B, rows([hidden, other], [e("depends_on", hidden, other)]));
    const missing = { kind: "package", key: "package:npm:never-written" };

    const forbidden = await hood(onlyA, hidden, {
      maxHops: 3,
      direction: "both",
    });
    const absent = await hood(onlyA, missing, {
      maxHops: 3,
      direction: "both",
    });
    expect(forbidden).toEqual({ nodes: [], edges: [], truncated: false });
    expect(absent).toEqual(forbidden);
    expect(await findVisibleGraphNode(db, onlyA, hidden)).toBeNull();
    expect(await findVisibleGraphNode(db, onlyA, missing)).toBeNull();
  });

  it("citations are capped at 20 with the total count", async () => {
    const popular = n("popular");
    const visibleDocs: string[] = [];
    for (let i = 0; i < 50; i++)
      visibleDocs.push(await write(A, rows([popular], [])));
    for (let i = 0; i < 10; i++) await write(B, rows([popular], []));

    const found = await findVisibleGraphNode(db, onlyA, popular);
    expect(found!.evidence).toHaveLength(20);
    expect(found!.evidenceTotal).toBe(50);
    expect(found!.evidence.every((c) => c.sourceId === A)).toBe(true);
    // Newest evidence first.
    expect(found!.evidence.map((c) => c.documentId)).toEqual(
      visibleDocs.slice(-20).reverse(),
    );
    expect(
      (await findVisibleGraphNode(db, admin, popular))!.evidenceTotal,
    ).toBe(60);

    const hoodNode = (await hood(onlyA, popular)).nodes[0]!;
    expect(hoodNode.evidence).toHaveLength(20);
    expect(hoodNode.evidenceTotal).toBe(50);
  });

  it("deny-all returns empty without touching the database", async () => {
    const throwing = new Proxy(db, {
      get: () => () => {
        throw new Error("the database was queried");
      },
    }) as Db;
    const denyAll: GraphVisibility = {
      enforcedSourceIds: [],
      aclPrincipals: [],
      excludedLabelIds: [],
    };
    const ref = n("anything");
    expect(await findVisibleGraphNode(throwing, denyAll, ref)).toBeNull();
    expect(
      await visibleGraphNeighborhood(throwing, denyAll, {
        from: ref,
        direction: "both",
        maxHops: 3,
        limit: 10,
      }),
    ).toEqual({ nodes: [], edges: [], truncated: false });
  });
});
