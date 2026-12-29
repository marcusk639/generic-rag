import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  ADMIN_SCOPE,
  DENY_ALL_SCOPE,
  type AuthorizationScope,
} from "@rag/core";
import type { Db } from "./client.js";
import { replaceDocumentAcl } from "./document-acl.js";
import { upsertDocument } from "./document-upsert.js";
import { deleteGraphOrphans } from "./graph-orphans.js";
import {
  findVisibleGraphNode,
  visibleGraphNeighborhood,
} from "./graph-read.js";
import { createGraphTestDb, type GraphTestDb } from "./graph-test-db.js";
import {
  resolveGraphVisibility,
  type GraphVisibility,
} from "./graph-visibility.js";
import {
  replaceDocumentGraphRows,
  type DocumentGraphRows,
} from "./graph-write.js";
import { appendPolicyVersion, createLabel } from "./labels.js";

/**
 * The leak test (spec §10, release blocker). For every permission filter
 * retrieval applies, a caller who may not read a document gets nothing that
 * only that document supports: no node, no edge, no citation, not even a
 * difference from a missing item. Each case pairs the forbidden caller with
 * one that can see the item, so a test can't pass by hiding everything.
 *
 * A failure here is a bug in graph-visibility.ts or graph-read.ts. Fix it
 * there, never here.
 */
const URL = process.env.TEST_DATABASE_URL;
const maybe = URL ? describe : describe.skip;

const BUILD = { contentHash: "h", engineVersion: "0.1.0" };
const EMPTY = { nodes: [], edges: [], truncated: false };
const DIRECTIONS = ["out", "in", "both"] as const;
const U1 = "user:11111111-1111-1111-1111-111111111111";
const U2 = "user:22222222-2222-2222-2222-222222222222";
const G = "group:33333333-3333-3333-3333-333333333333";
type Ref = { kind: string; key: string };
type EdgeIn = { kind: string; src: Ref; dst: Ref };
const n = (key: string): Ref => ({
  kind: "package",
  key: `package:npm:${key}`,
});
const e = (src: Ref, dst: Ref): EdgeIn => ({ kind: "depends_on", src, dst });
const ev = (target: { node: Ref } | { edge: EdgeIn }) => ({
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
/** Every node gets evidence except those in `bare`; every edge does. */
const graph = (
  nodes: Ref[],
  edges: EdgeIn[] = [],
  bare: Ref[] = [],
): DocumentGraphRows => ({
  nodes: [...nodes, ...bare].map((x) => ({ ...x, displayName: x.key })),
  edges,
  evidence: [
    ...nodes.map((x) => ev({ node: x })),
    ...edges.map((x) => ev({ edge: x })),
  ],
});

maybe("graph leak test (live Postgres)", () => {
  let t: GraphTestDb;
  let db: Db;
  let A: string;
  let B: string;
  let C: string;
  let docs = 0;

  const vis = (
    scope: AuthorizationScope,
    pick?: string[],
    neverAllow: string[] = [],
  ) => resolveGraphVisibility(db, scope, neverAllow, pick);
  const scoped = (
    sources: string[],
    principals: string[] | null = [],
  ): AuthorizationScope => ({
    enforcedSourceIds: sources,
    aclPrincipals: principals,
  });
  const doc = async (
    sourceId: string,
    g: DocumentGraphRows,
    labelId?: string,
    gateLabelIds?: string[],
  ) => {
    const externalId = `leak-${++docs}`;
    const id =
      labelId === undefined
        ? await t.addDocument(sourceId, externalId)
        : (
            await upsertDocument(
              db,
              {
                sourceId,
                externalId,
                title: externalId,
                mimeType: "text/plain",
                contentHash: externalId,
                metadata: {},
                markdown: "x",
                labelId,
                gateLabelIds: gateLabelIds ?? [labelId],
              },
              { neverAllowLabels: [] },
            )
          ).id;
    await replaceDocumentGraphRows(db, id, g, BUILD);
    return id;
  };
  const walk = (
    v: GraphVisibility,
    from: Ref,
    direction: (typeof DIRECTIONS)[number] = "both",
    limit = 500,
  ) => visibleGraphNeighborhood(db, v, { from, direction, maxHops: 3, limit });
  const missing = n("never-written-anywhere");

  /** Hidden: exactly what a missing item gives, from both reads, every direction. */
  async function expectHidden(v: GraphVisibility, ref: Ref) {
    expect(await findVisibleGraphNode(db, v, ref)).toBeNull();
    for (const direction of DIRECTIONS) {
      expect(await walk(v, ref, direction)).toEqual(EMPTY);
      expect(await walk(v, missing, direction)).toEqual(EMPTY);
    }
  }
  async function expectVisible(v: GraphVisibility, ref: Ref) {
    expect((await findVisibleGraphNode(db, v, ref))?.key).toBe(ref.key);
    expect((await walk(v, ref)).nodes[0]?.key).toBe(ref.key);
  }
  const reachable = async (
    v: GraphVisibility,
    from: Ref,
    direction: (typeof DIRECTIONS)[number] = "both",
  ) => (await walk(v, from, direction)).nodes.map((x) => x.key).sort();
  const citedDocs = async (v: GraphVisibility, ref: Ref) => {
    const found = (await findVisibleGraphNode(db, v, ref))!;
    const inWalk = (await walk(v, ref)).nodes[0]!;
    expect(inWalk.evidence).toEqual(found.evidence);
    expect(inWalk.evidenceTotal).toBe(found.evidenceTotal);
    return found.evidence.map((c) => c.documentId).sort();
  };

  beforeAll(async () => {
    t = await createGraphTestDb(URL!, "graph_leak_live");
    db = t.db;
    A = await t.addSource("A");
    B = await t.addSource("B");
    C = await t.addSource("C");
  }, 60_000);

  afterAll(async () => {
    await t?.drop();
  });

  it("a caller scoped to A gets nothing that only B supports", async () => {
    const shared = n("s1-shared");
    const onlyB = n("s1-only-b");
    const docA = await doc(A, graph([shared]));
    const docB = await doc(B, graph([shared, onlyB], [e(shared, onlyB)]));
    const a = await vis(scoped([A]));
    const b = await vis(scoped([B]));

    await expectHidden(a, onlyB);
    await expectVisible(b, onlyB);
    expect(await reachable(a, shared)).toEqual([shared.key]);
    expect((await walk(a, shared)).edges).toEqual([]);
    expect(await reachable(b, shared)).toEqual([shared.key, onlyB.key].sort());
    expect((await walk(b, shared)).edges).toHaveLength(1);
    expect(await citedDocs(a, shared)).toEqual([docA]);
    expect(await citedDocs(b, shared)).toEqual([docB]);
  });

  it("a caller who picks source A gets nothing from source B", async () => {
    const inA = n("s2-in-a");
    const inB = n("s2-in-b");
    await doc(A, graph([inA, inB], [e(inA, inB)]));
    await doc(B, graph([inB]));
    const onlyBNode = n("s2-only-b");
    await doc(B, graph([onlyBNode]));
    const inC = n("s2-in-c");
    await doc(C, graph([inC]));
    const scope = scoped([A, B]);

    const picked = await vis(scope, [A]);
    await expectHidden(picked, onlyBNode);
    expect((await citedDocs(picked, inB)).length).toBe(1);
    const whole = await vis(scope);
    await expectVisible(whole, onlyBNode);
    expect((await citedDocs(whole, inB)).length).toBe(2);

    // A pick outside the scope sees nothing, though the picked source has data.
    await expectVisible(await vis(scoped([C])), inC);
    const outside = await vis(scope, [C]);
    await expectHidden(outside, inC);
    await expectHidden(outside, inA);
    await expectHidden(outside, onlyBNode);
    await expectHidden(await vis(scoped([B]), [A]), inA);
    // A pick narrows an admin too.
    await expectHidden(await vis(ADMIN_SCOPE, [A]), onlyBNode);
    await expectVisible(await vis(ADMIN_SCOPE), onlyBNode);
  });

  it("a node in A and B shows A's caller only A's citations, and no edge only B supports", async () => {
    const both = n("s3-both");
    const target = n("s3-target");
    const docA = await doc(A, graph([both, target]));
    const docB = await doc(B, graph([both, target], [e(both, target)]));
    const a = await vis(scoped([A]));
    const admin = await vis(ADMIN_SCOPE);

    expect(await citedDocs(a, both)).toEqual([docA]);
    expect((await findVisibleGraphNode(db, a, both))!.evidenceTotal).toBe(1);
    expect(await reachable(a, both)).toEqual([both.key]);
    expect((await walk(a, both)).edges).toEqual([]);
    expect(await citedDocs(admin, both)).toEqual([docA, docB].sort());
    expect(await reachable(admin, both)).toEqual([both.key, target.key].sort());
    const edge = (await walk(admin, both)).edges[0]!;
    expect(edge.evidence.map((c) => c.documentId)).toEqual([docB]);
  });

  it("an edge supported by A and B shows A's caller only A's edge citations", async () => {
    const from = n("s3b-from");
    const to = n("s3b-to");
    const link = e(from, to);
    const docA = await doc(A, graph([from, to], [link]));
    const docB = await doc(B, graph([from, to], [link]));
    const a = await vis(scoped([A]));
    const admin = await vis(ADMIN_SCOPE);
    for (const direction of DIRECTIONS) {
      const start = direction === "in" ? to : from;
      const seen = (await walk(a, start, direction)).edges;
      expect(seen, direction).toHaveLength(1);
      expect(
        seen[0]!.evidence.map((c) => c.documentId),
        direction,
      ).toEqual([docA]);
      expect(seen[0]!.evidenceTotal, direction).toBe(1);
      const all = (await walk(admin, start, direction)).edges;
      expect(
        all[0]!.evidence.map((c) => c.documentId).sort(),
        direction,
      ).toEqual([docA, docB].sort());
      expect(all[0]!.evidenceTotal, direction).toBe(2);
    }
  });

  it("an inactive document's graph is hidden", async () => {
    const a = await vis(scoped([A]));
    for (const status of ["draft", "archived", "withdrawn"]) {
      const x = n(`s4-inactive-${status}`);
      const id = await doc(A, graph([x]));
      await expectVisible(a, x);
      await db.execute(
        sql`UPDATE documents SET lifecycle_status = ${status} WHERE id = ${id}`,
      );
      await expectHidden(a, x);
      await expectHidden(await vis(ADMIN_SCOPE), x);
    }
  });

  it("a quarantined document's graph is hidden", async () => {
    const x = n("s5-quarantined");
    const id = await doc(A, graph([x]));
    const a = await vis(scoped([A]));
    await expectVisible(a, x);
    await db.execute(
      sql`UPDATE documents SET quarantined_at = now() WHERE id = ${id}`,
    );
    await expectHidden(a, x);
    await expectHidden(await vis(ADMIN_SCOPE), x);
  });

  it("a label tightening hides the graph on the next read", async () => {
    const created = await createLabel(db, {
      name: "Tight",
      rank: 1,
      externalId: null,
      exposeSourceUrl: false,
      description: null,
      createdBy: "tester",
    });
    if (created.status !== "ok") throw new Error(created.status);
    const tight = created.label.id;
    const policy = (allowed: string[]) =>
      appendPolicyVersion(db, {
        allowedLabelIds: allowed,
        identifierEscalationLabelId: t.labelId,
        termEscalationLabelId: t.labelId,
        actor: "tester",
        reason: "leak test",
      });
    await policy([t.labelId, tight]);
    const x = n("s6-tight");
    const open = n("s6-open");
    const gated = n("s6-gated");
    await doc(A, graph([x]), tight);
    await doc(A, graph([open]));
    // Final label Open, but the ingest gate also required Tight.
    await doc(A, graph([gated]), t.labelId, [t.labelId, tight]);
    const a = await vis(scoped([A]));
    await expectVisible(a, x);
    await expectVisible(a, gated);
    // A never-allow label hides it too, under the same policy, admin included.
    await expectHidden(await vis(scoped([A]), undefined, ["Tight"]), x);
    await expectHidden(await vis(ADMIN_SCOPE, undefined, ["Tight"]), x);
    await expectHidden(await vis(ADMIN_SCOPE, undefined, ["Tight"]), gated);
    await expectVisible(await vis(ADMIN_SCOPE, undefined, ["Tight"]), open);

    await policy([t.labelId]);
    await expectHidden(a, x);
    await expectHidden(a, gated);
    await expectHidden(await vis(ADMIN_SCOPE), x);
    await expectHidden(await vis(ADMIN_SCOPE), gated);
    await expectVisible(a, open);
  });

  it("a document-mode ACL hides the graph from other users", async () => {
    const x = n("s7-acl");
    const id = await doc(A, graph([x]));
    await replaceDocumentAcl(db, id, { kind: "resolved", principals: [U1] });
    await expectVisible(await vis(scoped([A], [U1])), x);
    await expectHidden(await vis(scoped([A], [U2])), x);
    await expectHidden(await vis(scoped([A], [])), x);
    await expectVisible(await vis(ADMIN_SCOPE), x);

    const byGroup = n("s7-group");
    const groupDoc = await doc(A, graph([byGroup]));
    await replaceDocumentAcl(db, groupDoc, {
      kind: "resolved",
      principals: [G],
    });
    await expectVisible(await vis(scoped([A], [U2, G])), byGroup);
    await expectHidden(await vis(scoped([A], [U2])), byGroup);

    // An unreadable ACL fails closed: document mode with no entries.
    const unreadable = n("s7-unreadable");
    const unreadableDoc = await doc(A, graph([unreadable]));
    await replaceDocumentAcl(db, unreadableDoc, {
      kind: "unreadable",
      reason: "test",
    });
    await expectHidden(await vis(scoped([A], [U1])), unreadable);
    await expectHidden(await vis(scoped([A], [])), unreadable);
    await expectVisible(await vis(ADMIN_SCOPE), unreadable);
  });

  it("principals [] (a static token) sees only source-mode documents' graph", async () => {
    const shared = n("s8-shared");
    const restricted = n("s8-restricted");
    const sourceMode = await doc(A, graph([shared]));
    const documentMode = await doc(
      A,
      graph([shared, restricted], [e(shared, restricted)]),
    );
    await replaceDocumentAcl(db, documentMode, {
      kind: "resolved",
      principals: [U1],
    });
    const token = await vis(scoped([A], []));
    const user = await vis(scoped([A], [U1]));

    await expectHidden(token, restricted);
    expect(await reachable(token, shared)).toEqual([shared.key]);
    expect(await citedDocs(token, shared)).toEqual([sourceMode]);
    await expectVisible(user, restricted);
    expect(await reachable(user, shared)).toEqual(
      [shared.key, restricted.key].sort(),
    );
    expect(await citedDocs(user, shared)).toEqual(
      [sourceMode, documentMode].sort(),
    );
  });

  it("whatever hides a node, it is no path to others and never sets truncated", async () => {
    const hide: Record<string, (id: string) => Promise<unknown>> = {
      withdrawn: (id) =>
        db.execute(
          sql`UPDATE documents SET lifecycle_status = 'withdrawn' WHERE id = ${id}`,
        ),
      quarantined: (id) =>
        db.execute(
          sql`UPDATE documents SET quarantined_at = now() WHERE id = ${id}`,
        ),
      "document ACL": (id) =>
        replaceDocumentAcl(db, id, { kind: "resolved", principals: [U2] }),
      "other source": (id) =>
        db.execute(sql`UPDATE documents SET source_id = ${B} WHERE id = ${id}`),
    };
    const caller = await vis(scoped([A], [U1]));
    for (const [how, apply] of Object.entries(hide)) {
      const tag = how.replace(/\W/g, "-");
      const start = n(`s11-${tag}-start`);
      const seen = n(`s11-${tag}-seen`);
      // `hiddenDst` is the destination of its edges, `hiddenSrc` the source.
      const hiddenDst = n(`s11-${tag}-hidden-dst`);
      const beyond = n(`s11-${tag}-beyond`);
      const hiddenSrc = n(`s11-${tag}-hidden-src`);
      const before = n(`s11-${tag}-before`);
      // An open document supports every edge and the visible nodes; only the
      // document about to be hidden supports the two hidden nodes.
      await doc(
        A,
        graph(
          [start, seen, beyond, before],
          [
            e(start, hiddenDst),
            e(beyond, hiddenDst),
            e(start, seen),
            e(hiddenSrc, start),
            e(hiddenSrc, before),
          ],
          [hiddenDst, hiddenSrc],
        ),
      );
      const hiddenDoc = await doc(A, graph([hiddenDst, hiddenSrc]));
      expect(await reachable(caller, start), how).toEqual(
        [start, seen, hiddenDst, beyond, hiddenSrc, before]
          .map((x) => x.key)
          .sort(),
      );

      await apply(hiddenDoc);
      await expectHidden(caller, hiddenDst);
      await expectHidden(caller, hiddenSrc);
      expect(await reachable(caller, start), how).toEqual(
        [start.key, seen.key].sort(),
      );
      expect(await reachable(caller, start, "out"), how).toEqual(
        [start.key, seen.key].sort(),
      );
      expect(await reachable(caller, start, "in"), how).toEqual([start.key]);
      const tight = await walk(caller, start, "both", 2);
      expect(tight.truncated, how).toBe(false);
      expect((await walk(caller, start, "in", 1)).truncated, how).toBe(false);
      expect((await walk(caller, start, "out", 1)).truncated, how).toBe(true);
      const hiddenIds = (
        await db.execute<{ id: string }>(
          sql`SELECT id FROM graph_nodes WHERE key IN (${hiddenDst.key}, ${hiddenSrc.key})`,
        )
      ).rows.map((r) => r.id);
      expect(hiddenIds).toHaveLength(2);
      for (const direction of DIRECTIONS) {
        const ends = (await walk(caller, start, direction)).edges.flatMap(
          (x) => [x.srcNodeId, x.dstNodeId],
        );
        for (const id of hiddenIds)
          expect(ends, `${how} ${direction}`).not.toContain(id);
      }
    }
  });

  it("an empty source scope sees nothing; admin sees everything", async () => {
    const x = n("s9-anything");
    await doc(B, graph([x]));
    await expectHidden(await vis(DENY_ALL_SCOPE), x);
    await expectHidden(await vis(scoped([])), x);
    await expectHidden(await vis(ADMIN_SCOPE, []), x);
    await expectVisible(await vis(ADMIN_SCOPE), x);
  });

  it("a deleted document's graph is gone, and cleanup removes what only it supported", async () => {
    const only = n("s10-only");
    const shared = n("s10-shared");
    const gone = await doc(A, graph([only, shared], [e(only, shared)]));
    const stays = await doc(A, graph([shared]));
    const a = await vis(scoped([A]));
    await expectVisible(a, only);

    await db.execute(sql`DELETE FROM documents WHERE id = ${gone}`);
    await expectHidden(a, only);
    await expectHidden(await vis(ADMIN_SCOPE), only);
    expect(await citedDocs(a, shared)).toEqual([stays]);
    expect(await reachable(a, shared)).toEqual([shared.key]);

    await deleteGraphOrphans(db);
    const left = await db.execute(
      sql`SELECT key FROM graph_nodes WHERE key IN (${only.key}, ${shared.key})`,
    );
    expect(left.rows.map((r) => r.key)).toEqual([shared.key]);
    await expectVisible(a, shared);
  });
});
