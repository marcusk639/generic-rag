import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DocumentGraph } from "@graphrag/engine";
import { ADMIN_SCOPE, type AuthorizationScope } from "@rag/core";
import type { Db, GraphVisibility } from "@rag/db";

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
