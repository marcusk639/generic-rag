import { describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE, ComplianceError } from "@rag/core";
import { searchDocuments } from "./search.js";
import type { ServiceDeps } from "./deps.js";
import { ADMIN_CALLER } from "./ask.test-harness.js";

function deps(generator: unknown, search = vi.fn().mockResolvedValue([])) {
  return {
    deps: {
      db: {},
      queue: {},
      retriever: { search },
      generator,
      logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    } as unknown as ServiceDeps,
    search,
  };
}

describe("searchDocuments sensitive-data screening", () => {
  // Today's search-query wording, pinned exactly.
  const SSN_REFUSAL =
    "Sensitive data detected in the search query (patterns: SSN). " +
    "Remove personal identifiers from the query and search again.";

  for (const [label, generator] of [
    [
      "with a generator",
      { screen: vi.fn(async (_q: string, ctx: unknown) => ctx) },
    ],
    ["with no generator", null],
  ] as const) {
    it(`refuses an SSN query before it is embedded, ${label}, without asking the generator`, async () => {
      const { deps: d, search } = deps(generator);
      const err = await searchDocuments(
        { ...d, sensitivePolicy: "warn" } as ServiceDeps,
        { query: "SSN 123-45-6789" },
        8,
        ADMIN_SCOPE,
        ADMIN_CALLER,
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ComplianceError);
      expect((err as Error).message).toBe(SSN_REFUSAL);
      expect(String(err)).not.toContain("123-45-6789");
      expect(search).not.toHaveBeenCalled();
      if (generator) expect(generator.screen).not.toHaveBeenCalled();
    });
  }

  it("screens the query with the deps' policy and pattern sets", async () => {
    const query = "is the Form 1040 refund of $25,000 approved?";
    const blocked = deps(null);
    await expect(
      searchDocuments(
        {
          ...blocked.deps,
          sensitivePolicy: "block",
          sensitivePatternSets: ["us-identifiers", "us-tax"],
        } as ServiceDeps,
        { query },
        8,
        ADMIN_SCOPE,
        ADMIN_CALLER,
      ),
    ).rejects.toThrow(
      "Sensitive data detected in the search query (patterns: tax-form+amount). " +
        "Remove personal identifiers from the query and search again.",
    );
    expect(blocked.search).not.toHaveBeenCalled();

    // Same query under warn: searched, and the labels (never text) logged.
    const warned = deps(null);
    await searchDocuments(
      {
        ...warned.deps,
        sensitivePolicy: "warn",
        sensitivePatternSets: ["us-identifiers", "us-tax"],
      } as ServiceDeps,
      { query },
      8,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    expect(warned.search).toHaveBeenCalled();
    expect(warned.deps.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        patterns: ["tax-form+amount"],
        marker: "search.sensitive.warned",
      }),
      expect.any(String),
    );
    expect(
      JSON.stringify(
        (warned.deps.logger.warn as ReturnType<typeof vi.fn>).mock.calls,
      ),
    ).not.toContain("25,000");
  });

  it("falls back to block with the default sets when the deps lack the fields", async () => {
    // A cast double with no policy fields must still screen, never skip.
    const { deps: d, search } = deps(null);
    await expect(
      searchDocuments(
        d,
        { query: "SSN 123-45-6789" },
        8,
        ADMIN_SCOPE,
        ADMIN_CALLER,
      ),
    ).rejects.toBeInstanceOf(ComplianceError);
    expect(search).not.toHaveBeenCalled();
  });

  it("searches normally when the query passes screening", async () => {
    const { deps: d, search } = deps({ screen: vi.fn(async (_q, ctx) => ctx) });
    await searchDocuments(
      d,
      { query: "welcome letter" },
      8,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    expect(search).toHaveBeenCalled();
  });

  it("still searches in a deployment with no generator", async () => {
    const { deps: d, search } = deps(null);
    await searchDocuments(
      d,
      { query: "welcome letter" },
      8,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    expect(search).toHaveBeenCalled();
  });
});

function hit(id: string, documentId: string, text: string) {
  return {
    text,
    score: 1,
    denseScore: 0.8,
    sparseScore: 0,
    document: {
      id: documentId,
      title: `doc ${documentId}`,
      sourceId: "00000000-0000-0000-0000-000000000001",
      sourceKind: "sharepoint",
      hasOriginal: false,
      metadata: {},
    },
    chunk: { id, ordinal: 0, headingPath: [] },
  };
}

describe("searchDocuments duplicate collapse", () => {
  it("returns one copy of a passage indexed in several files and backfills to topK", async () => {
    const search = vi
      .fn()
      .mockResolvedValue([
        hit("c1", "d1", "# Copy A › Setup\nStep 1: open the client file."),
        hit("c2", "d2", "# Copy B › Setup\nStep 1: open the client file."),
        hit("c3", "d3", "# Other › Payroll\nRun payroll on Friday."),
      ]);
    const { deps: d } = deps(null, search);

    const results = await searchDocuments(
      d,
      { query: "client setup", topK: 2 },
      8,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );

    expect(results.map((r) => r.chunk.id)).toEqual(["c1", "c3"]);
    // Over-fetched so the collapsed slot can be backfilled.
    expect(search.mock.calls[0]![0].topK).toBeGreaterThan(2);
  });
});

describe("searchDocuments content screen", () => {
  const NAME = "Avery Quillfeather";
  const contentScreen = {
    namesEnabled: true,
    screen: async (t: string) =>
      t.includes(NAME)
        ? [{ category: "protected-term" as const, locator: "chars:0-18" }]
        : [],
  };

  it("refuses a query naming a client before it is embedded, even with no generator", async () => {
    const { deps: d, search } = deps(null);
    const withScreen = { ...d, contentScreen } as ServiceDeps;
    const err = await searchDocuments(
      withScreen,
      { query: `${NAME} onboarding` },
      8,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ComplianceError);
    expect((err as Error).message).toBe(
      "Protected content detected in the search query (content screen: protected-term). " +
        "Remove protected names and identifiers from the query and search again.",
    );
    expect(String(err)).not.toContain(NAME);
    expect(search).not.toHaveBeenCalled();
  });

  it("searches normally when the query is clean", async () => {
    const { deps: d, search } = deps(null);
    await searchDocuments(
      { ...d, contentScreen } as ServiceDeps,
      { query: "welcome letter" },
      8,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    expect(search).toHaveBeenCalled();
  });
});

describe("searchDocuments screens results", () => {
  const NAME = "Avery Quillfeather";
  const contentScreen = {
    namesEnabled: true,
    screen: async (t: string) =>
      t.includes(NAME)
        ? [{ category: "protected-term" as const, locator: "chars:0-18" }]
        : [],
  };
  const result = (id: string, text: string) => ({
    text,
    score: 1,
    denseScore: 1,
    sparseScore: 0,
    document: {
      id: `doc-${id}`,
      title: `SOP ${id}`,
      sourceId: "s",
      metadata: {},
    },
    chunk: { id, ordinal: 0, headingPath: [], documentId: `doc-${id}` },
  });

  it("drops a passage naming a client and keeps clean ones, logging categories only", async () => {
    const search = vi
      .fn()
      .mockResolvedValue([
        result("a", `Example: the ${NAME} onboarding`),
        result("b", "Open the onboarding template."),
      ]);
    const { deps: d } = deps(null, search);
    const withScreen = { ...d, contentScreen } as ServiceDeps;
    const out = await searchDocuments(
      withScreen,
      { query: "onboarding" },
      8,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    expect(out.map((r) => r.chunk.id)).toEqual(["b"]);
    expect(JSON.stringify(out)).not.toContain(NAME);
    expect(withScreen.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        dropped: 1,
        categories: ["protected-term"],
        marker: "search.client_screen.dropped",
      }),
      expect.any(String),
    );
    expect(
      JSON.stringify(
        (withScreen.logger.warn as ReturnType<typeof vi.fn>).mock.calls,
      ),
    ).not.toContain(NAME);
  });

  it("screens before the topK cut, so a dropped passage makes room for a clean one", async () => {
    const search = vi
      .fn()
      .mockResolvedValue([
        result("a", `${NAME} notes`),
        result("b", "Clean one."),
        result("c", "Clean two."),
      ]);
    const { deps: d } = deps(null, search);
    const out = await searchDocuments(
      { ...d, contentScreen } as ServiceDeps,
      { query: "x", topK: 2 },
      8,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    expect(out.map((r) => r.chunk.id)).toEqual(["b", "c"]);
  });

  it("drops a us-tax passage under block before the topK cut, so it frees its slot", async () => {
    const search = vi
      .fn()
      .mockResolvedValue([
        result("a", "The taxpayer owes $4,200 in penalties."),
        result("b", "Clean one."),
        result("c", "Clean two."),
      ]);
    const { deps: d } = deps(null, search);
    const out = await searchDocuments(
      {
        ...d,
        contentScreen,
        sensitivePolicy: "block",
        sensitivePatternSets: ["us-identifiers", "us-tax"],
      } as ServiceDeps,
      { query: "x", topK: 2 },
      8,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    expect(out.map((r) => r.chunk.id)).toEqual(["b", "c"]);
  });
});

describe("searchDocuments sensitive result screening", () => {
  const result = (id: string, text: string) => ({
    text,
    score: 1,
    denseScore: 1,
    sparseScore: 0,
    document: {
      id: `doc-${id}`,
      title: `SOP ${id}`,
      sourceId: "s",
      metadata: {},
    },
    chunk: { id, ordinal: 0, headingPath: [], documentId: `doc-${id}` },
  });

  it("drops an SSN passage with no content screen, logging labels only", async () => {
    const search = vi
      .fn()
      .mockResolvedValue([
        result("a", "Customer record on file: SSN 123-45-6789."),
        result("b", "Clean one."),
      ]);
    const { deps: d } = deps(null, search);
    const out = await searchDocuments(
      { ...d, sensitivePolicy: "warn" } as ServiceDeps,
      { query: "x" },
      8,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    expect(out.map((r) => r.chunk.id)).toEqual(["b"]);
    const calls = (d.logger.warn as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls).toEqual([
      [
        { dropped: 1, patterns: ["SSN"], marker: "search.sensitive.dropped" },
        expect.any(String),
      ],
    ]);
    expect(JSON.stringify(calls)).not.toContain("123-45-6789");
  });

  it("returns a us-tax passage under warn and logs its labels", async () => {
    const search = vi
      .fn()
      .mockResolvedValue([
        result("a", "The taxpayer owes $4,200 in penalties."),
      ]);
    const { deps: d } = deps(null, search);
    const out = await searchDocuments(
      {
        ...d,
        sensitivePolicy: "warn",
        sensitivePatternSets: ["us-identifiers", "us-tax"],
      } as ServiceDeps,
      { query: "x" },
      8,
      ADMIN_SCOPE,
      ADMIN_CALLER,
    );
    expect(out.map((r) => r.chunk.id)).toEqual(["a"]);
    expect(d.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        patterns: ["taxpayer+amount"],
        marker: "search.sensitive.warned",
      }),
      expect.any(String),
    );
  });

  it("returns no results when every passage is dropped, without throwing", async () => {
    const search = vi
      .fn()
      .mockResolvedValue([result("a", "SSN 123-45-6789 on file.")]);
    const { deps: d } = deps(null, search);
    await expect(
      searchDocuments(d, { query: "x" }, 8, ADMIN_SCOPE, ADMIN_CALLER),
    ).resolves.toEqual([]);
  });
});

describe("searchDocuments fails closed when screening throws", () => {
  function withRows(screen: () => never, results: unknown[]) {
    const rows: Array<Record<string, unknown>> = [];
    const search = vi.fn().mockResolvedValue(results);
    const { deps: d } = deps(null, search);
    const full = {
      ...d,
      db: {
        insert: () => ({
          values: async (row: Record<string, unknown>) => {
            rows.push(row);
          },
        }),
      },
      embedder: { name: "test", model: "test" },
      auditLogContent: "none",
      contentScreen: { namesEnabled: true, screen },
    } as unknown as ServiceDeps;
    return { deps: full, rows, search };
  }

  it("rejects and writes one error row when the content screen throws on the results", async () => {
    let calls = 0;
    const screen = (() => {
      // The query passes; the first result throws.
      if (calls++ === 0) return [];
      throw new Error("screen unavailable");
    }) as unknown as () => never;
    const { deps: d, rows } = withRows(screen, [
      {
        text: "Clean one.",
        score: 1,
        denseScore: 1,
        sparseScore: 0,
        document: { id: "d", title: "SOP", sourceId: "s", metadata: {} },
        chunk: { id: "c", ordinal: 0, headingPath: [] },
      },
    ]);
    await expect(
      searchDocuments(d, { query: "x" }, 8, ADMIN_SCOPE, ADMIN_CALLER),
    ).rejects.toThrow("screen unavailable");
    await new Promise((r) => setImmediate(r));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: "error", retrievedCount: 0 });
  });

  it("rejects and writes one error row when the content screen throws on the query", async () => {
    const {
      deps: d,
      rows,
      search,
    } = withRows(() => {
      throw new Error("screen unavailable");
    }, []);
    await expect(
      searchDocuments(d, { query: "x" }, 8, ADMIN_SCOPE, ADMIN_CALLER),
    ).rejects.toThrow("screen unavailable");
    await new Promise((r) => setImmediate(r));
    expect(search).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: "error" });
  });
});
