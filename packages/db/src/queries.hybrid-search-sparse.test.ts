import { describe, expect, it } from "vitest";
import { hybridSearch } from "./queries.js";
import type { Db } from "./client.js";

/**
 * Regression guard for the sparse arm's OR semantics.
 *
 * The bug: `plainto_tsquery`/`websearch_to_tsquery` AND every lexeme together,
 * so one chunk had to contain EVERY content word of the question. Measured on a
 * representative SOP corpus, 5 of 15 realistic staff questions matched ZERO
 * chunks — hybrid search silently degraded to dense-only for exactly the
 * queries whose exact tokens (form numbers, work codes) the sparse arm exists
 * to catch. The fix rewrites the lexemes joined by `|`.
 *
 * The fix shipped without a test — it landed inside an unrelated
 * `feat(extraction)` commit, and the commit that advertised it changed only
 * comments. This file is that missing test.
 *
 * There is no live Postgres in this package (see `queries.access-control.test.ts`
 * for the same constraint), so the assertion is on the SQL this builds rather
 * than on rows returned. That is enough to catch the regression that matters:
 * a revert to `plainto_tsquery`, or dropping the `|` join. It deliberately does
 * NOT claim to verify Postgres' runtime behaviour — a DB-backed test asserting a
 * multi-word question returns a non-empty sparse arm is still worth adding.
 */

/** Recursively collect every literal string in a drizzle SQL object. */
function sqlText(node: unknown): string {
  if (node == null) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(sqlText).join(" ");
  if (typeof node === "object") {
    const o = node as Record<string, unknown>;
    if (Array.isArray(o.value) && o.value.every((v) => typeof v === "string")) {
      return (o.value as string[]).join(" ");
    }
    if (Array.isArray(o.queryChunks)) return sqlText(o.queryChunks);
    return "";
  }
  return "";
}

function capturingDb(captured: string[]): Db {
  const tx = {
    execute: async (q: unknown) => {
      captured.push(sqlText(q));
      return { rows: [] };
    },
  };
  return {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(tx),
    // The never-allow resolution reads the catalogue outside the transaction.
    execute: async (q: unknown) => {
      captured.push(sqlText(q));
      return { rows: CATALOGUE };
    },
  } as unknown as Db;
}

/** What the never-allow resolution reads from `sensitivity_labels`. */
const CATALOGUE = [
  { id: "00000000-0000-4000-8000-0000000005ec", name: "Secret" },
  { id: "00000000-0000-4000-8000-000000000ope", name: "Open" },
];

/** Strip `--` comments: the SQL explains the fix in prose that names the very
 * builders the negative assertions below look for. */
function stripComments(sql: string): string {
  return sql
    .split("\n")
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n");
}

/** The retrieval statement's SQL with comments stripped — what every assertion
 * here must run against. The SQL explains the fix in prose that names
 * `to_tsvector`, `quote_literal`, `NULLIF` and the no-match sentinel, so an
 * assertion against the raw text passes even after a full revert. */
function codeOf(captured: string[]): string {
  return stripComments(retrievalSql(captured));
}

/** The retrieval statement, as opposed to the `SET LOCAL` that precedes it. */
function retrievalSql(captured: string[]): string {
  const found = captured.find((s) => s.includes("WITH params"));
  if (!found) throw new Error("no retrieval query was issued");
  return found;
}

const baseOpts = {
  query: "how do I set up a new bookkeeping client",
  queryEmbedding: [0.1, 0.2, 0.3],
  topK: 8,
  embeddingProvider: "test-provider",
  embeddingModel: "test-model",
  enforcedSourceIds: null,
  aclPrincipals: null,
  neverAllowLabels: [],
};

describe("hybridSearch — sparse arm uses OR semantics", () => {
  it("joins lexemes with | rather than ANDing them", async () => {
    const captured: string[] = [];
    await hybridSearch(capturingDb(captured), baseOpts);

    // The transaction issues `SET LOCAL hnsw.ef_search` first; the retrieval
    // CTE is the one that carries the tsquery.
    const code = codeOf(captured);

    // The OR join is the fix.
    expect(code).toContain("' | '");
    // The AND-semantics builders are what the fix replaced.
    expect(code).not.toContain("plainto_tsquery");
    expect(code).not.toContain("websearch_to_tsquery");
  });

  it("builds the tsquery from to_tsvector so the dictionary matches the index", async () => {
    // Splitting the raw string instead would stem and stop-word differently
    // from the indexed `chunks.tsv` column, so some lexemes could never match.
    const captured: string[] = [];
    await hybridSearch(capturingDb(captured), baseOpts);

    expect(codeOf(captured)).toContain("tsvector_to_array");
    expect(codeOf(captured)).toContain("to_tsvector");
  });

  it("quotes each lexeme so operator characters cannot be parsed as tsquery syntax", async () => {
    // `to_tsquery` parses its argument as tsquery SYNTAX. The question text is
    // untrusted end-user input from a Teams message, so an unquoted lexeme
    // carrying & | ! ( ) : would either be read as an operator or raise a
    // syntax error on input as ordinary as a pasted URL.
    const captured: string[] = [];
    await hybridSearch(capturingDb(captured), {
      ...baseOpts,
      query: "see https://example.com/a?b=1&c=2 for the AR & AP process",
    });

    expect(codeOf(captured)).toContain("quote_literal");
  });

  it("degrades to a deliberate no-match tsquery for an all-stop-word question", async () => {
    // `to_tsquery('')` raises a syntax error, which would fail the whole search
    // rather than letting dense retrieval answer it.
    const captured: string[] = [];
    await hybridSearch(capturingDb(captured), {
      ...baseOpts,
      query: "how do I do it",
    });

    expect(codeOf(captured)).toContain("NULLIF");
    expect(codeOf(captured)).toContain("zzzznomatchzzzz");
  });
});

describe("hybridSearch — the sensitivity-label boundary is mandatory and pre-truncation", () => {
  const LABEL_PREDICATE = /doc\.label_id\s+IN \(\s*SELECT l\.id/;

  it("filters on the current policy inside BOTH candidate CTEs and the final SELECT", async () => {
    const captured: string[] = [];
    await hybridSearch(capturingDb(captured), baseOpts);
    const code = codeOf(captured);
    const dense = code.slice(
      code.indexOf("dense_hits AS"),
      code.indexOf("sparse_hits AS"),
    );
    const sparse = code.slice(
      code.indexOf("sparse_hits AS"),
      code.indexOf("fused AS"),
    );
    const final = code.slice(code.indexOf("FROM fused f"));
    for (const [name, part] of [
      ["dense", dense],
      ["sparse", sparse],
      ["final", final],
    ] as const) {
      expect(part, name).toMatch(LABEL_PREDICATE);
      expect(part, name).toContain("doc.quarantined_at IS NULL");
      expect(part, name).toMatch(/doc\.gate_label_ids\s+<@ ARRAY\(/);
      expect(part, name).toContain(
        "a.policy_version = (SELECT max(version) FROM label_policy_versions)",
      );
      expect(part, name).toContain("l.retired_at IS NULL");
    }
  });

  it("resolves LABELS_NEVER_ALLOW names to ids with the shared normalization, and excludes by id", async () => {
    const captured: string[] = [];
    await hybridSearch(capturingDb(captured), {
      ...baseOpts,
      // Fullwidth form: NFKC folds it to "secret".
      neverAllowLabels: ["ＳＥＣＲＥＴ"],
    });
    const code = codeOf(captured);
    expect(code).toMatch(/l\.id NOT IN \(/);
    expect(code).toContain(CATALOGUE[0]!.id);
    expect(code).not.toContain(CATALOGUE[1]!.id);
    // No name comparison in SQL at all: one normalization, in JS.
    expect(code).not.toMatch(/\bl\.name\b/);
  });

  it("reads no catalogue when no ceiling is configured", async () => {
    const captured: string[] = [];
    await hybridSearch(capturingDb(captured), baseOpts);
    expect(captured.some((c) => c.includes("FROM sensitivity_labels`"))).toBe(
      false,
    );
    expect(captured.filter((c) => c.includes("SELECT id, name"))).toEqual([]);
  });

  it("exposes a source URL only when EVERY gate label allows it, and never with no gate labels", async () => {
    const captured: string[] = [];
    await hybridSearch(capturingDb(captured), baseOpts);
    expect(codeOf(captured)).toMatch(
      /lbl\s*\.expose_source_url\s+AND cardinality\(doc\.gate_label_ids\) > 0\s+AND NOT EXISTS \(\s*SELECT 1 FROM sensitivity_labels g\s+WHERE g\.id = ANY\(doc\.gate_label_ids\) AND NOT g\.expose_source_url/,
    );
  });

  it("applies to an unrestricted (admin) query too", async () => {
    const captured: string[] = [];
    await hybridSearch(capturingDb(captured), {
      ...baseOpts,
      enforcedSourceIds: null,
    });
    expect(codeOf(captured)).toMatch(LABEL_PREDICATE);
  });
});
