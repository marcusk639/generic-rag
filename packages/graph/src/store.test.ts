import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DocumentGraph } from "@graphrag/engine";
import { ADMIN_SCOPE, type AuthorizationScope } from "@rag/core";
import type {
  Db,
  GraphCitationRow,
  GraphEdgeRow,
  GraphNodeRow,
  GraphVisibility,
} from "@rag/db";

const calls: { fn: string; args: unknown[] }[] = [];
const VIS: GraphVisibility = {
  enforcedSourceIds: ["s"],
  aclPrincipals: [],
  excludedLabelIds: [],
};

vi.mock("@rag/db", () => ({
  resolveGraphVisibility: vi.fn(async (...args: unknown[]) => {
    calls.push({ fn: "resolveGraphVisibility", args });
    return VIS;
  }),
  replaceDocumentGraphRows: vi.fn(async (...args: unknown[]) => {
    calls.push({ fn: "replaceDocumentGraphRows", args });
  }),
  deleteGraphOrphans: vi.fn(async () => ({ edges: 0, nodes: 0 })),
  findVisibleGraphNode: vi.fn(async (...args: unknown[]) => {
    calls.push({ fn: "findVisibleGraphNode", args });
    return null;
  }),
  visibleGraphNeighborhood: vi.fn(async (...args: unknown[]) => {
    calls.push({ fn: "visibleGraphNeighborhood", args });
    return { nodes: [], edges: [], truncated: false };
  }),
}));

const { createGraphStore } = await import("./store.js");
const { InvalidDocumentGraphError } = await import("./errors.js");
const dbMod = await import("@rag/db");

/** A Db that fails on any use: the adapter must only reach it through @rag/db. */
const untouchable = new Proxy(
  {},
  {
    get: () => {
      throw new Error("the database was touched");
    },
  },
) as Db;
const store = createGraphStore(untouchable, { neverAllowLabels: ["Secret"] });
const BUILD = { contentHash: "h", engineVersion: "0.1.0" };
const repo = { kind: "repo", key: "repo:acme/web" } as const;
const pkg = { kind: "package", key: "package:npm:react" } as const;

beforeEach(() => {
  calls.length = 0;
});

describe("createGraphStore", () => {
  it("rejects an invalid graph without touching the database", async () => {
    const bad: DocumentGraph = {
      nodes: [repo],
      edges: [{ kind: "depends_on", src: repo, dst: pkg }],
      evidence: [],
    };
    const err = await store
      .replaceDocumentGraph("d1", bad, BUILD)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidDocumentGraphError);
    expect(
      (err as InstanceType<typeof InvalidDocumentGraphError>).errors.length,
    ).toBeGreaterThan(0);
    expect(calls).toEqual([]);
  });

  it("display names come from the key, not the input", async () => {
    const graph = {
      nodes: [{ ...repo, displayName: "<script>evil</script>" }, pkg],
      edges: [{ kind: "depends_on", src: repo, dst: pkg }],
      evidence: [
        {
          target: { node: repo },
          location: { lineStart: 3 },
          builder: "manifest",
          builderVersion: 1,
        },
        {
          target: { node: pkg },
          location: {},
          builder: "manifest",
          builderVersion: 1,
          detail: { version: "^18" },
        },
        {
          target: { edge: { kind: "depends_on", src: repo, dst: pkg } },
          location: {
            lineStart: 3,
            lineEnd: 4,
            section: "deps",
            chunkOrdinal: 0,
          },
          builder: "manifest",
          builderVersion: 1,
          confidence: "exact",
        },
      ],
    } as DocumentGraph;
    await store.replaceDocumentGraph("d1", graph, BUILD);
    const call = calls.find((c) => c.fn === "replaceDocumentGraphRows")!;
    expect(call.args[0]).toBe(untouchable);
    expect(call.args[1]).toBe("d1");
    const rows = call.args[2] as {
      nodes: { key: string; displayName: string }[];
      evidence: unknown[];
    };
    expect(rows.nodes).toEqual([
      { kind: "repo", key: "repo:acme/web", displayName: "acme/web" },
      { kind: "package", key: "package:npm:react", displayName: "npm:react" },
    ]);
    expect(rows.evidence[0]).toEqual({
      target: { node: repo },
      lineStart: 3,
      lineEnd: null,
      section: null,
      chunkOrdinal: null,
      builder: "manifest",
      builderVersion: 1,
      confidence: null,
      detail: {},
    });
    expect(rows.evidence[1]).toMatchObject({ detail: { version: "^18" } });
    expect(rows.evidence[2]).toMatchObject({
      lineEnd: 4,
      section: "deps",
      chunkOrdinal: 0,
      confidence: "exact",
    });
    expect(call.args[3]).toEqual(BUILD);
  });

  it("neighborhood limit defaults to 100 and is clamped to 500", async () => {
    const q = { from: repo, direction: "out", maxHops: 1 } as const;
    await store.neighborhood(ADMIN_SCOPE, q);
    await store.neighborhood(ADMIN_SCOPE, { ...q, limit: 10_000 });
    await store.neighborhood(ADMIN_SCOPE, { ...q, limit: 7 });
    const limits = calls
      .filter((c) => c.fn === "visibleGraphNeighborhood")
      .map((c) => (c.args[2] as { limit: number }).limit);
    expect(limits).toEqual([100, 500, 7]);
  });

  it("source picks are passed through to visibility", async () => {
    const scope: AuthorizationScope = {
      enforcedSourceIds: ["a", "b"],
      aclPrincipals: ["user:x"],
    };
    await store.findNode(scope, repo, ["a"]);
    await store.neighborhood(scope, {
      from: repo,
      direction: "both",
      maxHops: 2,
      sourceIds: ["b"],
    });
    await store.findNode(scope, repo);
    const resolved = calls
      .filter((c) => c.fn === "resolveGraphVisibility")
      .map((c) => c.args.slice(1));
    expect(resolved).toEqual([
      [scope, ["Secret"], ["a"]],
      [scope, ["Secret"], ["b"]],
      [scope, ["Secret"], undefined],
    ]);
    // The resolved visibility is what the reads get.
    expect(
      calls
        .filter((c) => c.fn !== "resolveGraphVisibility")
        .every((c) => c.args[1] === VIS),
    ).toBe(true);
    const hood = calls.find((c) => c.fn === "visibleGraphNeighborhood")!
      .args[2];
    expect(hood).toEqual({
      from: repo,
      direction: "both",
      maxHops: 2,
      limit: 100,
    });
  });
});

describe("createGraphStore read mapping", () => {
  const cite = (over: Partial<GraphCitationRow> = {}): GraphCitationRow => ({
    documentId: "d1",
    sourceId: "s1",
    externalId: "package.json",
    lineStart: null,
    lineEnd: null,
    section: null,
    chunkOrdinal: null,
    builder: "manifest",
    confidence: null,
    detail: {},
    ...over,
  });
  const node = (
    id: string,
    kind: string,
    over: Partial<GraphNodeRow> = {},
  ): GraphNodeRow => ({
    id,
    kind,
    key: `${kind}:${id}`,
    displayName: id,
    evidence: [cite()],
    evidenceTotal: 1,
    ...over,
  });
  const edge = (
    id: string,
    kind: string,
    src: string,
    dst: string,
    over: Partial<GraphEdgeRow> = {},
  ): GraphEdgeRow => ({
    id,
    kind,
    srcNodeId: src,
    dstNodeId: dst,
    evidence: [cite()],
    evidenceTotal: 1,
    ...over,
  });
  const q = { from: repo, direction: "out", maxHops: 2 } as const;

  it("keeps known kinds, counts and truncation, and drops unknown kinds with their edges", async () => {
    const twenty = Array.from({ length: 20 }, () => cite());
    vi.mocked(dbMod.visibleGraphNeighborhood).mockResolvedValueOnce({
      nodes: [
        node("r", "repo", { evidence: twenty, evidenceTotal: 37 }),
        node("p", "package"),
        node("x", "hologram"),
      ],
      edges: [
        edge("e1", "depends_on", "r", "p", { evidenceTotal: 44 }),
        edge("e2", "depends_on", "r", "x"),
        edge("e3", "teleports_to", "r", "p"),
      ],
      truncated: true,
    });
    const hood = await store.neighborhood(ADMIN_SCOPE, q);
    expect(hood.truncated).toBe(true);
    expect(hood.nodes.map((n) => n.id)).toEqual(["r", "p"]);
    expect(hood.nodes[0]!.evidence).toHaveLength(20);
    expect(hood.nodes[0]!.evidenceTotal).toBe(37);
    expect(hood.edges.map((e) => e.id)).toEqual(["e1"]);
    expect(hood.edges[0]!.evidenceTotal).toBe(44);
  });

  it("a start node of an unknown kind reads as missing", async () => {
    vi.mocked(dbMod.visibleGraphNeighborhood).mockResolvedValueOnce({
      nodes: [node("x", "hologram"), node("p", "package")],
      edges: [edge("e1", "depends_on", "x", "p")],
      truncated: true,
    });
    expect(await store.neighborhood(ADMIN_SCOPE, q)).toEqual({
      nodes: [],
      edges: [],
      truncated: false,
    });
    vi.mocked(dbMod.findVisibleGraphNode).mockResolvedValueOnce(
      node("x", "hologram"),
    );
    expect(await store.findNode(ADMIN_SCOPE, repo)).toBeNull();
  });

  it("maps citations: null fields omitted, valid confidence kept, unknown confidence dropped", async () => {
    vi.mocked(dbMod.findVisibleGraphNode).mockResolvedValueOnce(
      node("r", "repo", {
        evidence: [
          cite({
            lineStart: 3,
            section: "deps",
            confidence: "exact",
            detail: { v: 1 },
          }),
          cite({ lineEnd: 9, chunkOrdinal: 0, confidence: "telepathic" }),
        ],
        evidenceTotal: 2,
      }),
    );
    const found = await store.findNode(ADMIN_SCOPE, repo);
    expect(found!.evidence).toEqual([
      {
        documentId: "d1",
        sourceId: "s1",
        externalId: "package.json",
        location: { lineStart: 3, section: "deps" },
        builder: "manifest",
        confidence: "exact",
        detail: { v: 1 },
      },
      {
        documentId: "d1",
        sourceId: "s1",
        externalId: "package.json",
        location: { lineEnd: 9, chunkOrdinal: 0 },
        builder: "manifest",
        detail: {},
      },
    ]);
  });

  it("passes the caller's edge kinds to the read", async () => {
    vi.mocked(dbMod.visibleGraphNeighborhood).mockClear();
    await store.neighborhood(ADMIN_SCOPE, { ...q, edgeKinds: ["depends_on"] });
    await store.neighborhood(ADMIN_SCOPE, { ...q, edgeKinds: [] });
    const passed = vi
      .mocked(dbMod.visibleGraphNeighborhood)
      .mock.calls.map((c) => c[2].edgeKinds);
    expect(passed).toEqual([["depends_on"], []]);
  });

  it("writes the builder version it is given", async () => {
    await store.replaceDocumentGraph(
      "d2",
      {
        nodes: [repo],
        edges: [],
        evidence: [
          {
            target: { node: repo },
            location: {},
            builder: "manifest",
            builderVersion: 2,
          },
        ],
      },
      BUILD,
    );
    const call = calls.find(
      (c) => c.fn === "replaceDocumentGraphRows" && c.args[1] === "d2",
    )!;
    expect(
      (call.args[2] as { evidence: { builderVersion: number }[] }).evidence[0]!
        .builderVersion,
    ).toBe(2);
  });
});
