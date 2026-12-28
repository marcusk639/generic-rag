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
const U1 = "user:11111111-1111-1111-1111-111111111111";
const U2 = "user:22222222-2222-2222-2222-222222222222";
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
const graph = (nodes: Ref[], edges: EdgeIn[] = []): DocumentGraphRows => ({
  nodes: nodes.map((x) => ({ ...x, displayName: x.key })),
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
                gateLabelIds: [labelId],
              },
              { neverAllowLabels: [] },
            )
          ).id;
    await replaceDocumentGraphRows(db, id, g, BUILD);
    return id;
  };
  const hood = (v: GraphVisibility, from: Ref) =>
    visibleGraphNeighborhood(db, v, {
      from,
      direction: "both",
      maxHops: 3,
      limit: 500,
    });
  const missing = n("never-written-anywhere");

  /** Hidden: exactly what a missing item gives, from both reads. */
  async function expectHidden(v: GraphVisibility, ref: Ref) {
    expect(await findVisibleGraphNode(db, v, ref)).toBeNull();
    expect(await hood(v, ref)).toEqual(EMPTY);
    expect(await hood(v, missing)).toEqual(EMPTY);
  }
  async function expectVisible(v: GraphVisibility, ref: Ref) {
    expect((await findVisibleGraphNode(db, v, ref))?.key).toBe(ref.key);
    expect((await hood(v, ref)).nodes[0]?.key).toBe(ref.key);
  }
  const reachable = async (v: GraphVisibility, from: Ref) =>
    (await hood(v, from)).nodes.map((x) => x.key).sort();
  const citedDocs = async (v: GraphVisibility, ref: Ref) => {
    const found = (await findVisibleGraphNode(db, v, ref))!;
    const inHood = (await hood(v, ref)).nodes[0]!;
    expect(inHood.evidence).toEqual(found.evidence);
    expect(inHood.evidenceTotal).toBe(found.evidenceTotal);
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
    expect((await hood(a, shared)).edges).toEqual([]);
    expect(await reachable(b, shared)).toEqual([shared.key, onlyB.key].sort());
    expect((await hood(b, shared)).edges).toHaveLength(1);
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
    const scope = scoped([A, B]);

    const picked = await vis(scope, [A]);
    await expectHidden(picked, onlyBNode);
    expect((await citedDocs(picked, inB)).length).toBe(1);
    const whole = await vis(scope);
    await expectVisible(whole, onlyBNode);
    expect((await citedDocs(whole, inB)).length).toBe(2);

    const outside = await vis(scope, [C]);
    await expectHidden(outside, inA);
    await expectHidden(outside, onlyBNode);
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
    expect((await hood(a, both)).edges).toEqual([]);
    expect(await citedDocs(admin, both)).toEqual([docA, docB].sort());
    expect(await reachable(admin, both)).toEqual([both.key, target.key].sort());
    const edge = (await hood(admin, both)).edges[0]!;
    expect(edge.evidence.map((c) => c.documentId)).toEqual([docB]);
  });

  it("an inactive document's graph is hidden", async () => {
    const x = n("s4-inactive");
    const id = await doc(A, graph([x]));
    const a = await vis(scoped([A]));
    await expectVisible(a, x);
    await db.execute(
      sql`UPDATE documents SET lifecycle_status = 'withdrawn' WHERE id = ${id}`,
    );
    await expectHidden(a, x);
    await expectHidden(await vis(ADMIN_SCOPE), x);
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
    await doc(A, graph([x]), tight);
    await doc(A, graph([open]));
    const a = await vis(scoped([A]));
    await expectVisible(a, x);
    // A never-allow label hides it too, under the same policy.
    await expectHidden(await vis(scoped([A]), undefined, ["Tight"]), x);

    await policy([t.labelId]);
    await expectHidden(a, x);
    await expectHidden(await vis(ADMIN_SCOPE), x);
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
      const hidden = n(`s11-${tag}-hidden`);
      const beyond = n(`s11-${tag}-beyond`);
      const seen = n(`s11-${tag}-seen`);
      // Every edge and the other nodes come from an open document; only one
      // document, the one about to be hidden, supports `hidden`.
      await doc(A, {
        ...graph(
          [start, beyond, seen],
          [e(start, hidden), e(beyond, hidden), e(start, seen)],
        ),
        nodes: [start, hidden, beyond, seen].map((x) => ({
          ...x,
          displayName: x.key,
        })),
      });
      const hiddenDoc = await doc(A, graph([hidden]));
      expect(await reachable(caller, start), how).toEqual(
        [start, hidden, beyond, seen].map((x) => x.key).sort(),
      );

      await apply(hiddenDoc);
      await expectHidden(caller, hidden);
      expect(await reachable(caller, start), how).toEqual(
        [start.key, seen.key].sort(),
      );
      const tight = await visibleGraphNeighborhood(db, caller, {
        from: start,
        direction: "both",
        maxHops: 3,
        limit: 2,
      });
      expect(tight.truncated, how).toBe(false);
      const hiddenId = (
        await db.execute<{ id: string }>(
          sql`SELECT id FROM graph_nodes WHERE key = ${hidden.key}`,
        )
      ).rows[0]!.id;
      expect(
        tight.edges.flatMap((x) => [x.srcNodeId, x.dstNodeId]),
      ).not.toContain(hiddenId);
    }
  });

  it("an empty source scope sees nothing; admin sees everything", async () => {
    const x = n("s9-anything");
    await doc(B, graph([x]));
    const deny = await vis(DENY_ALL_SCOPE);
    await expectHidden(deny, x);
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
