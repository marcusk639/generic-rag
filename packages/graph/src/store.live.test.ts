import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import type { DocumentGraph } from "@graphrag/engine";
import { ADMIN_SCOPE, type AuthorizationScope } from "@rag/core";
import {
  appendPolicyVersion,
  applyMigrations,
  createDb,
  createLabel,
  createSource,
  upsertDocument,
  type Db,
} from "@rag/db";
import { createGraphStore } from "./store.js";

/** DB-backed: the adapter round-trips a document graph through the engine interface. */
const URL = process.env.TEST_DATABASE_URL;
const maybe = URL ? describe : describe.skip;

maybe("createGraphStore (live Postgres)", () => {
  const dbName = `rag_graph_store_${randomUUID().slice(0, 8)}`;
  let admin: pg.Client;
  let db: Db;
  let close: () => Promise<void>;
  let sourceA: string;
  let sourceB: string;
  let documentId: string;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const u = new globalThis.URL(URL!);
    u.pathname = `/${dbName}`;
    await applyMigrations(u.toString());
    ({ db, close } = createDb(u.toString()));
    const label = await createLabel(db, {
      name: "Open",
      rank: 0,
      externalId: null,
      exposeSourceUrl: false,
      description: null,
      createdBy: "tester",
    });
    if (label.status !== "ok") throw new Error(label.status);
    await appendPolicyVersion(db, {
      allowedLabelIds: [label.label.id],
      identifierEscalationLabelId: label.label.id,
      termEscalationLabelId: label.label.id,
      actor: "tester",
      reason: "allow open",
    });
    sourceA = (
      await createSource(db, { kind: "sharepoint", name: "A", config: {} })
    ).id;
    sourceB = (
      await createSource(db, { kind: "sharepoint", name: "B", config: {} })
    ).id;
    documentId = (
      await upsertDocument(
        db,
        {
          sourceId: sourceA,
          externalId: "package.json",
          title: "package.json",
          mimeType: "application/json",
          contentHash: "h",
          metadata: {},
          markdown: "{}",
          labelId: label.label.id,
          gateLabelIds: [label.label.id],
        },
        { neverAllowLabels: [] },
      )
    ).id;
  }, 60_000);

  afterAll(async () => {
    await close?.();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin?.end();
  });

  it("round-trips a document graph through the engine interface", async () => {
    const store = createGraphStore(db, { neverAllowLabels: [] });
    const repo = { kind: "repo", key: "repo:acme/web" } as const;
    const pkg = { kind: "package", key: "package:npm:react" } as const;
    const dep = { kind: "depends_on", src: repo, dst: pkg } as const;
    const graph: DocumentGraph = {
      nodes: [repo, pkg],
      edges: [dep],
      evidence: [
        {
          target: { node: repo },
          location: { lineStart: 1 },
          builder: "manifest",
          builderVersion: 1,
        },
        {
          target: { node: pkg },
          location: { lineStart: 4, lineEnd: 4 },
          builder: "manifest",
          builderVersion: 1,
        },
        {
          target: { edge: dep },
          location: { lineStart: 4, lineEnd: 4, section: "dependencies" },
          builder: "manifest",
          builderVersion: 1,
          detail: { version: "^18.2.0" },
        },
      ],
    };
    await store.replaceDocumentGraph(documentId, graph, {
      contentHash: "h",
      engineVersion: "0.1.0",
    });

    const inA: AuthorizationScope = {
      enforcedSourceIds: [sourceA],
      aclPrincipals: [],
    };
    const found = await store.findNode(inA, repo);
    expect(found).toMatchObject({
      kind: "repo",
      key: repo.key,
      displayName: "acme/web",
      evidenceTotal: 1,
    });
    expect(found!.evidence).toEqual([
      {
        documentId,
        sourceId: sourceA,
        externalId: "package.json",
        location: { lineStart: 1 },
        builder: "manifest",
        detail: {},
      },
    ]);
    const hood = await store.neighborhood(inA, {
      from: repo,
      direction: "out",
      maxHops: 1,
    });
    expect(hood.truncated).toBe(false);
    expect(hood.nodes.map((n) => n.key)).toEqual([repo.key, pkg.key]);
    expect(hood.edges).toHaveLength(1);
    expect(hood.edges[0]).toMatchObject({
      kind: "depends_on",
      srcNodeId: found!.id,
      dstNodeId: hood.nodes[1]!.id,
      evidenceTotal: 1,
    });
    expect(hood.edges[0]!.evidence[0]).toMatchObject({
      location: { lineStart: 4, lineEnd: 4, section: "dependencies" },
      detail: { version: "^18.2.0" },
    });

    const inB: AuthorizationScope = {
      enforcedSourceIds: [sourceB],
      aclPrincipals: [],
    };
    expect(await store.findNode(inB, repo)).toBeNull();
    expect(
      await store.neighborhood(inB, {
        from: repo,
        direction: "both",
        maxHops: 3,
      }),
    ).toEqual({
      nodes: [],
      edges: [],
      truncated: false,
    });
    // An admin who picks another source sees nothing either.
    expect(await store.findNode(ADMIN_SCOPE, repo, [sourceB])).toBeNull();
    expect((await store.findNode(ADMIN_SCOPE, repo))!.key).toBe(repo.key);

    // Replacing the graph with nothing hides it; cleanup reclaims the rows.
    await store.replaceDocumentGraph(
      documentId,
      { nodes: [], edges: [], evidence: [] },
      {
        contentHash: "h2",
        engineVersion: "0.1.0",
      },
    );
    expect(await store.findNode(inA, repo)).toBeNull();
    expect(await store.deleteOrphans()).toEqual({ edges: 1, nodes: 2 });
  });
});
