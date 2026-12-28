import { describe, expect, it } from "vitest";
import type { RetrievalResult } from "@rag/core";
import {
  buildCitations,
  filterCitationsToAnswer,
  buildPrompt,
  findInvalidCitations,
  groupContextByDocument,
} from "./prompt-context.js";

function chunk(
  docId: string,
  ordinal: number,
  score: number,
  text = `${docId} chunk ${ordinal}`,
): RetrievalResult {
  return {
    text,
    score,
    denseScore: score,
    sparseScore: 0,
    document: {
      id: docId,
      title: `Title ${docId}`,
      sourceId: "s",
      sourceKind: "sharepoint",
      url: `https://x/${docId}`,
      hasOriginal: true,
      metadata: {},
    },
    chunk: { id: `${docId}-c${ordinal}`, ordinal, headingPath: ["Steps"] },
  } as RetrievalResult;
}

// Retrieval order (by score): doc A step 3, doc B, doc A step 1, doc A step 2.
const RESULTS = [
  chunk("A", 3, 0.9),
  chunk("B", 0, 0.8),
  chunk("A", 1, 0.7),
  chunk("A", 2, 0.6),
];

describe("groupContextByDocument", () => {
  it("groups chunks by document, ordered by each document's best-ranked chunk", () => {
    const groups = groupContextByDocument(RESULTS);
    expect(groups.map((g) => g.document.id)).toEqual(["A", "B"]);
    expect(groups.map((g) => g.index)).toEqual([1, 2]);
  });

  it("orders a document's chunks in reading order, not score order", () => {
    const [a] = groupContextByDocument(RESULTS);
    expect(a?.chunks.map((c) => c.chunk.ordinal)).toEqual([1, 2, 3]);
  });

  it("drops a chunk that appears twice", () => {
    const groups = groupContextByDocument([...RESULTS, chunk("A", 1, 0.5)]);
    expect(groups[0]?.chunks).toHaveLength(3);
  });
});

describe("buildPrompt — one block per document", () => {
  it("emits a single <document> per source document with chunks in reading order", () => {
    const prompt = buildPrompt("how?", RESULTS);
    expect(prompt.match(/<document index=/g)).toHaveLength(2);
    const a = prompt.slice(
      prompt.indexOf('<document index="1"'),
      prompt.indexOf('<document index="2"'),
    );
    expect(a.indexOf("A chunk 1")).toBeLessThan(a.indexOf("A chunk 2"));
    expect(a.indexOf("A chunk 2")).toBeLessThan(a.indexOf("A chunk 3"));
  });

  it("marks a gap between non-adjacent chunks and not between adjacent ones", () => {
    const prompt = buildPrompt("how?", [
      chunk("A", 1, 0.9),
      chunk("A", 2, 0.8),
      chunk("A", 5, 0.7),
    ]);
    const body = prompt.slice(prompt.indexOf("A chunk 1"));
    expect(body.slice(0, body.indexOf("A chunk 2"))).not.toContain("[…]");
    expect(
      body.slice(body.indexOf("A chunk 2"), body.indexOf("A chunk 5")),
    ).toContain("[…]");
  });
});

describe("buildPrompt — source tagging for knowledge-base instructions", () => {
  const inSource = (r: RetrievalResult, sourceId: string): RetrievalResult => ({
    ...r,
    document: { ...r.document, sourceId },
  });
  const mixed = [
    inSource(chunk("A", 0, 0.9), "sp-1"),
    inSource(chunk("B", 0, 0.8), "gd-2"),
  ];

  it("adds no source= when there are no knowledge-base blocks (native prompt unchanged)", () => {
    expect(buildPrompt("q", mixed)).not.toContain("source=");
    expect(buildPrompt("q", mixed, { tagSources: false })).toBe(
      buildPrompt("q", mixed),
    );
  });

  it("tags every document with its own source when asked", () => {
    const prompt = buildPrompt("q", mixed, { tagSources: true });
    expect(prompt).toMatch(/<document index="1" source="sp-1" title="Title A"/);
    expect(prompt).toMatch(/<document index="2" source="gd-2" title="Title B"/);
  });

  it("escapes a source id like any other attribute", () => {
    const prompt = buildPrompt("q", [inSource(chunk("A", 0, 0.9), 'x" y')], {
      tagSources: true,
    });
    expect(prompt).toContain('source="x&quot; y"');
  });
});

describe("buildCitations — one citation per document", () => {
  it("returns one entry per document, indexed to match the prompt blocks", () => {
    const citations = buildCitations(RESULTS);
    expect(citations.map((c) => [c.index, c.documentId])).toEqual([
      [1, "A"],
      [2, "B"],
    ]);
  });

  it("keeps every contributing chunk id (reading order), the best chunk, and the best score", () => {
    const [a] = buildCitations(RESULTS);
    expect(a?.chunkIds).toEqual(["A-c1", "A-c2", "A-c3"]);
    expect(a?.chunkId).toBe("A-c3");
    expect(a?.score).toBe(0.9);
    expect(a?.downloadable).toBe(true);
  });
});

describe("buildCitations — modified date", () => {
  it("carries the document's modified date (date only) when it is a valid ISO date", () => {
    const r = chunk("A", 0, 0.9);
    r.document.metadata = { modifiedAt: "2025-11-04T10:22:00Z" };
    expect(buildCitations([r])[0]?.modifiedAt).toBe("2025-11-04");
  });

  it("omits a missing or malformed date", () => {
    const r = chunk("A", 0, 0.9);
    r.document.metadata = { modifiedAt: "yesterday" };
    expect(buildCitations([r])[0]?.modifiedAt).toBeUndefined();
  });
});

describe("buildCitations — sensitivity label", () => {
  it("carries the document's label NAME when it has one", () => {
    const r = chunk("A", 0, 0.9);
    r.document.label = { id: "l1", name: "Internal", exposeSourceUrl: false };
    const c = buildCitations([r])[0];
    expect(c?.sensitivityLabel).toBe("Internal");
    // Only the name crosses: the id and the URL flag are internal.
    expect(JSON.stringify(c)).not.toContain("exposeSourceUrl");
  });

  /**
   * An absent label is the strictest case for URL exposure, so a display that
   * defaulted to some label name would invent a reassurance the data does not
   * support — absence must stay absent all the way out.
   */
  it("omits the label entirely when the document has none", () => {
    const r = chunk("A", 0, 0.9);
    expect("sensitivityLabel" in (buildCitations([r])[0] ?? {})).toBe(false);
  });

  it("ignores a legacy docClass left in stored metadata", () => {
    const r = chunk("A", 0, 0.9);
    r.document.metadata = { docClass: "A" } as never;
    const c = buildCitations([r])[0];
    expect(c).not.toHaveProperty("docClass");
    expect(c).not.toHaveProperty("sensitivityLabel");
  });
});

describe("buildCitations — source URL label gate", () => {
  /**
   * Mirrors `packages/core/src/metadata-policy.url-label.test.ts` on the
   * citation path.
   *
   * `metadata.url` is the connector's link and embeds the folder path, often
   * named for customers — the same reason `metadata.path` is stripped.
   * `sanitizeRetrievalResult` withholds it unless the label allows it, but
   * citations are built from the RAW `RetrievalResult`, so without this gate
   * the link reached every surface that renders a citation (Teams as a
   * clickable OpenUrl action, MCP as printed text).
   */
  const SHAREPOINT_WEBURL =
    "https://example.sharepoint.com/sites/Ops/Shared%20Documents/Clients/Smith%20Family/2024/return.pdf";
  const CLIENT_PATH_SEGMENT = "Smith%20Family";

  function citationFor(label: unknown) {
    const r = chunk("A", 0, 0.9);
    r.document.url = SHAREPOINT_WEBURL;
    if (label !== undefined) r.document.label = label as never;
    return buildCitations([r])[0];
  }
  const OPEN = { id: "l1", name: "Open", exposeSourceUrl: true };
  const INTERNAL = { id: "l2", name: "Internal", exposeSourceUrl: false };

  /** Positive control: without it the absence checks below prove nothing. */
  it("keeps the source URL for a label that exposes it", () => {
    expect(citationFor(OPEN)?.url).toBe(SHAREPOINT_WEBURL);
  });

  it("omits the source URL for a label that does not", () => {
    expect("url" in (citationFor(INTERNAL) ?? {})).toBe(false);
  });

  /**
   * Rules out the plausible OVER-correction: dropping the CITATION instead of
   * the LINK would make every absence assertion pass while gutting the audit
   * trail citations exist to be.
   */
  it("still emits the citation for a non-exposing label, minus the link", () => {
    const c = citationFor(INTERNAL);
    expect(c?.index).toBe(1);
    expect(c?.documentId).toBe("A");
    expect(c?.title).toBe("Title A");
  });

  /** Key-name-independent leak check. */
  it("leaks the folder path segment nowhere in a non-exposing citation", () => {
    expect(JSON.stringify(citationFor(INTERNAL))).not.toContain(
      CLIENT_PATH_SEGMENT,
    );
  });

  it("omits the source URL when the document has no label", () => {
    expect("url" in (citationFor(undefined) ?? {})).toBe(false);
  });

  /** Fail CLOSED on anything but a literal `true` flag. */
  it("omits the source URL for a truthy-but-not-true flag", () => {
    for (const value of ["true", 1, ["true"], {}]) {
      expect(
        "url" in (citationFor({ ...OPEN, exposeSourceUrl: value }) ?? {}),
      ).toBe(false);
    }
  });
});

describe("findInvalidCitations — fabricated [N] detection", () => {
  // RESULTS yields two citations: [1] (doc A) and [2] (doc B).
  const citations = buildCitations(RESULTS);
  const invalid = (answer: string) => findInvalidCitations(answer, citations);

  it("reports nothing when every cited index was retrieved", () => {
    expect(invalid("A applies [1]; B applies [2].")).toEqual([]);
  });

  it("reports nothing for an answer with no citations", () => {
    expect(invalid("No brackets here.")).toEqual([]);
  });

  it("reports an index beyond the retrieved set", () => {
    expect(invalid("A applies [1], and so does something else [7].")).toEqual([
      7,
    ]);
  });

  it("reports the out-of-range tail of a grouped citation, sorted and deduplicated", () => {
    expect(invalid("See [1-4] and [4, 3].")).toEqual([3, 4]);
  });

  it("does not treat a bracketed year range as fabricated citations", () => {
    expect(invalid("Applies to tax years [2019-2024] per [1].")).toEqual([]);
  });

  it("does not treat a bracketed code number as a citation", () => {
    expect(invalid("Form [1040] instructions [2].")).toEqual([]);
  });
});

describe("citations inside inline code", () => {
  // The prompt asks for bracketed identifiers quoted from the documents to go
  // in backticks, so `[2]` there is document text, not a citation.
  const citations = buildCitations(RESULTS);

  it("does not attach a citation for an index that appears only inside backticks", () => {
    const kept = filterCitationsToAnswer(
      "Click the `[2]` button on the form [1].",
      citations,
    );
    expect(kept.map((c) => c.index)).toEqual([1]);
  });

  it("does not report a bracketed number inside backticks as fabricated", () => {
    expect(
      findInvalidCitations("Set the `Amount [7]` field [1].", citations),
    ).toEqual([]);
  });

  it("still counts a citation that follows a code span", () => {
    const kept = filterCitationsToAnswer("Use `HW-STD-LAPTOP` [2].", citations);
    expect(kept.map((c) => c.index)).toEqual([2]);
  });
});
